import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

import { silentLog } from "./helpers.js";

const TOOL = "native__read_file";
const ASK_USER = "agent__ask_user";

function toolCallChunks(name, args, id = "tc-1") {
    return [{
        type: "tool_calls",
        tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }]
    }];
}

const ANSWER_CHUNKS = [
    { type: "delta", content: "Final answer" },
    { type: "usage", prompt_tokens: 10, completion_tokens: 5, cached_tokens: 2 }
];

async function loadAgent({
    autoAllowed = [TOOL],
    script = null,
    toolResults = [{ success: true, content: "ok", text: "ok" }],
    history = [],
    projectId = 2,
    rankedTools = [{ type: "function", function: { name: TOOL, description: "read", parameters: {} } }]
} = {}) {
    const calls = { streamChat: [], runToolCall: [], saveMessage: [], rankStickyTools: [] };
    const runs = new Map();
    const events = [];

    const repo = {
        appendEvent: async (id, type, payload) => {
            events.push({ seq: events.length + 1, run_id: id, type, payload });
            return events.length;
        },
        createRun: async (convId, { model, goal }) => {
            const id = 1;
            runs.set(id, {
                id, conversation_id: convId, status: "running", model, goal,
                pending: null, error: null
            });
            return id;
        },
        getActiveRuns: async () => [...runs.values()].filter(r => r.status === "running"),
        getRun: async (id) => {
            const r = runs.get(Number(id));
            return r ? structuredClone(r) : null;
        },
        getLatestRunForConversation: async (convId) => {
            const r = [...runs.values()].find(r => r.conversation_id === convId);
            return r ? structuredClone(r) : null;
        },
        getEventsAfter: async (id, after) => events.filter(e => e.run_id === id && e.seq > after),
        updateRun: async (id, patch) => {
            const r = runs.get(Number(id));
            if (r) Object.assign(r, structuredClone(patch));
        }
    };

    const defaultScript = (n) => n === 1
        ? toolCallChunks(TOOL, { path: "a.txt" })
        : ANSWER_CHUNKS;

    const mod = await esmock("../src/services/agent-runner.service.js", {
        "../src/ai/chat.js": {
            streamChat: async function* (messages, model, systemPrompt, tools, opts) {
                calls.streamChat.push({ messages, model, systemPrompt, tools });
                const chunks = (script || defaultScript)(calls.streamChat.length);
                for (const chunk of chunks || ANSWER_CHUNKS) yield chunk;
            }
        },
        "../src/db/conversations.repo.js": {
            getConversation: async () => ({ id: 1, project_id: projectId, profile_id: null })
        },
        "../src/db/messages.repo.js": {
            getMessages: async () => history,
            saveMessage: async (...args) => { calls.saveMessage.push(args); }
        },
        "../src/db/profiles.repo.js": { getProfile: async () => null },
        "../src/db/projects.repo.js": { getProject: async () => ({ path: "/proj", instructions: "" }) },
        "../src/db/agent-runs.repo.js": repo,
        "../src/services/tool-cache.service.js": {
            getToolsCached: async () => rankedTools,
            rankStickyTools: async (...args) => {
                calls.rankStickyTools.push(args);
                return rankedTools;
            }
        },
        "../src/services/tool.service.js": {
            runToolCall: async (args) => {
                calls.runToolCall.push(args);
                return toolResults[Math.min(calls.runToolCall.length - 1, toolResults.length - 1)];
            }
        },
        "../src/services/tool-permission.service.js": {
            contextForConversation: async () => ({}),
            getAutoAllowedToolNames: async () => new Set(autoAllowed)
        },
        "../src/services/websearch.service.js": {
            getWebSearchTools: async () => [{ type: "function", function: { name: "web__search", description: "search", parameters: {} } }]
        },
        "../src/services/chat.service.js": {
            toApiMessages: (msgs) => (msgs || []).map(m => ({ role: m.role, content: m.content || "" }))
        },
        "../src/logger.js": { log: silentLog }
    });

    await repo.createRun(1, { model: "m", goal: "do it" });
    return { ...mod, calls, runs, repo, events };
}

async function waitFor(runs, status, tries = 200) {
    for (let i = 0; i < tries; i++) {
        if (runs.get(1)?.status === status) return runs.get(1);
        await new Promise(r => setTimeout(r, 5));
    }
    return runs.get(1);
}

test("agent loop: emits a tool call, executes it, then answers", async () => {
    const agent = await loadAgent();
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 1);
    assert.deepEqual(JSON.parse(agent.calls.runToolCall[0].args), { path: "a.txt" });
    assert.ok(agent.calls.saveMessage.some(m => m[1] === "assistant" && m[2] === "Final answer"));

    const types = agent.events.map(e => e.type);
    for (const t of ["step_result", "delta", "usage", "done"]) {
        assert.ok(types.includes(t), `missing event ${t}`);
    }
    const result = agent.events.find(e => e.type === "step_result");
    assert.equal(result.payload.description, "Reading a.txt");

    const callRow = agent.calls.saveMessage.find(m => m[1] === "assistant" && m[5]?.tool_calls);
    assert.equal(callRow[5].tool_calls[0].id, agent.calls.runToolCall[0].toolCallId);
});

test("agent loop: the model's preamble becomes the intent above a tool call", async () => {
    const agent = await loadAgent({
        script: (n) => n === 1
            ? [
                { type: "delta", content: "Now I need to update the server.js to handle the new student fields:" },
                ...toolCallChunks(TOOL, { path: "server.js" })
            ]
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    await waitFor(agent.runs, "done");
    const result = agent.events.find(e => e.type === "step_result");
    assert.equal(result.payload.description,
        "Updating the server.js to handle the new student fields");
    assert.ok(agent.events.some(e => e.type === "delta" &&
        /Now I need to/.test(e.payload.content || "")), "tokens stream live");
    assert.ok(agent.events.some(e => e.type === "draft_clear"),
        "the streamed preamble is cleared before the intent line");
});

test("agent loop: an unapproved tool pauses and resumes with edited arguments", async () => {
    const agent = await loadAgent({ autoAllowed: [] });
    agent.startRun(1);
    const paused = await waitFor(agent.runs, "awaiting_approval");
    assert.equal(paused.pending.reason, "approval");
    assert.equal(agent.calls.runToolCall.length, 0);

    const result = await agent.approveRun(1, { allow: true, args: { path: "edited.txt" } });
    assert.equal(result.ok, true);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.deepEqual(JSON.parse(agent.calls.runToolCall[0].args), { path: "edited.txt" });
});

test("agent loop: denying a tool records the denial and continues", async () => {
    const agent = await loadAgent({ autoAllowed: [] });
    agent.startRun(1);
    await waitFor(agent.runs, "awaiting_approval");
    await agent.approveRun(1, { allow: false });
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 1);
    assert.equal(agent.calls.runToolCall[0].denied, true);
});

test("agent loop: an ask_user tool pauses and resumes after the answer", async () => {
    const agent = await loadAgent({
        script: (n) => n === 1
            ? toolCallChunks(ASK_USER, { question: "Which colour?", options: ["Red", "Blue"] })
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    const paused = await waitFor(agent.runs, "awaiting_input");
    assert.equal(paused.pending.reason, "ask_user");
    assert.deepEqual(paused.pending.options, ["Red", "Blue"]);

    await agent.answerRun(1, "Blue");
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.ok(agent.calls.saveMessage.some(m => m[1] === "user" && m[2] === "Blue"));
    assert.equal(agent.calls.runToolCall.length, 0, "ask_user must not call a real tool");
});

test("agent loop: the final answer is streamed token by token", async () => {
    const agent = await loadAgent({
        script: (n) => n === 1
            ? toolCallChunks(TOOL, { path: "a.txt" })
            : [
                { type: "delta", content: "Hello" },
                { type: "delta", content: " world" },
                { type: "usage", prompt_tokens: 1, completion_tokens: 1 }
            ]
    });
    agent.startRun(1);
    await waitFor(agent.runs, "done");
    const deltas = agent.events.filter(e => e.type === "delta").map(e => e.payload.content);
    assert.deepEqual(deltas, ["Hello", " world"]);
    assert.ok(agent.calls.saveMessage.some(m => m[1] === "assistant" && m[2] === "Hello world"));
});

test("agent loop: project tools come from rankStickyTools on every tool turn", async () => {
    const RANKED = "native__grep";
    const agent = await loadAgent({
        autoAllowed: [RANKED],
        rankedTools: [{ type: "function", function: { name: RANKED, description: "grep", parameters: {} } }],
        script: (n) => n === 1
            ? toolCallChunks(RANKED, { pattern: "x" })
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.rankStickyTools.length, 2, "one ranking per tool-eligible turn");
    for (const [embedding, convId, priorMessages] of agent.calls.rankStickyTools) {
        assert.equal(convId, 1, "conversation id passed for the sticky set");
        assert.deepEqual(priorMessages, [], "history read this turn is passed in");
        assert.ok(embedding === null || Array.isArray(embedding), "query embedding passed in");
    }
    const names = agent.calls.streamChat[0].tools.map(t => t.function.name);
    assert.deepEqual(names, [RANKED, ASK_USER, "agent__remember"]);
});

test("agent loop: project runs keep using tools past the old turn and call caps", async () => {
    const agent = await loadAgent({
        script: (n) => n <= 13
            ? toolCallChunks(TOOL, { path: `f${n}.txt` }, `tc-${n}`)
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done", 600);
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 13);
    assert.equal(agent.calls.streamChat.length, 14);
});

test("agent loop: three consecutive tool failures trip the breaker", async () => {
    const agent = await loadAgent({
        toolResults: [{ success: false, content: "boom" }],
        script: () => toolCallChunks(TOOL, { path: "a.txt" })
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 3, "no calls after the breaker trips");
    assert.equal(agent.calls.streamChat.length, 3, "no further model turns");
    assert.ok(agent.events.some(e => e.type === "circuit_breaker"));
    assert.ok(agent.calls.saveMessage.some(m =>
        m[1] === "assistant" && /3 consecutive failed tool calls/.test(m[2])),
        "the reason is recorded as the final answer");
});

test("agent loop: user denials do not count as breaker failures", async () => {
    const agent = await loadAgent({
        autoAllowed: [],
        script: (n) => n <= 3
            ? toolCallChunks(TOOL, { path: "a.txt" }, `tc-${n}`)
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    for (let i = 0; i < 3; i++) {
        const paused = await waitFor(agent.runs, "awaiting_approval");
        assert.equal(paused.pending.reason, "approval");
        await agent.approveRun(1, { allow: false });
    }
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 3);
    assert.ok(!agent.events.some(e => e.type === "circuit_breaker"));
});

test("agent loop: a full context is compacted with the goal re-injected", async () => {
    const history = [
        { role: "user", content: "do it" },
        ...Array.from({ length: 20 }, (_, i) => ({
            role: "assistant", content: `older turn ${i} ` + "x".repeat(9000)
        }))
    ];
    const agent = await loadAgent({ history });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.ok(agent.events.some(e => e.type === "compacted"), "compaction is observable");
    const first = agent.calls.streamChat[0].messages;
    assert.ok(first.some(m => m.role === "user" && /<compaction_notice>/.test(m.content || "")));
    assert.ok(first.some(m => m.role === "user" &&
        /<original_request>[\s\S]*do it/.test(m.content || "")), "the goal survives compaction");
});

test("agent loop: a global chat makes one web tool call then answers", async () => {
    const WEB = "web__search";
    const agent = await loadAgent({
        projectId: null,
        autoAllowed: [WEB],
        script: (n) => n === 1
            ? toolCallChunks(WEB, { query: "gram one documentation" }, "web-tc")
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 1);
    const names = agent.calls.streamChat[0].tools.map(t => t.function.name);
    assert.deepEqual(names, [WEB, "agent__remember"], "global chat gets web tools plus memory");
    assert.equal(agent.calls.streamChat[1].tools, null, "the answer turn has no tools");
    assert.equal(agent.calls.rankStickyTools.length, 0, "global chats do not rank project tools");
});

test("agent loop: stop emits stopped and no done", async () => {
    const agent = await loadAgent({ autoAllowed: [] });
    agent.startRun(1);
    await waitFor(agent.runs, "awaiting_approval");
    const result = await agent.stopRun(1);
    assert.equal(result.ok, true);
    assert.equal(agent.runs.get(1).status, "stopped");
    assert.ok(agent.events.some(e => e.type === "stopped"));
    assert.ok(!agent.events.some(e => e.type === "done"));
});

test("agent loop: events are replayable by sequence after a reload", async () => {
    const agent = await loadAgent();
    agent.startRun(1);
    await waitFor(agent.runs, "done");
    const all = await agent.repo.getEventsAfter(1, 0);
    assert.ok(all.length >= 5);
    assert.ok(all.every((e, i) => e.seq === i + 1));
    const tail = await agent.repo.getEventsAfter(1, all.length - 1);
    assert.equal(tail.length, 1);
    assert.equal(tail[0].type, "done");
});

test("agent loop: prior work digest is included in the system prompt", async () => {
    const agent = await loadAgent({
        history: [
            { role: "assistant", content: "", tool_calls: [{ id: "old", function: { name: TOOL, arguments: '{"path":"already.txt"}' } }] },
            { role: "tool", content: JSON.stringify({ text: "earlier contents" }), tool_call_id: "old", tool_name: TOOL }
        ]
    });
    agent.startRun(1);
    await waitFor(agent.runs, "done");
    const prompt = agent.calls.streamChat[0]?.systemPrompt || "";
    assert.match(prompt, /<previous_work>/);
    assert.match(prompt, /already\.txt/);
    assert.match(prompt, /earlier contents/);
});

test("agent loop: an edit updates the in-context file snapshot for later turns", async () => {
    const EDIT = "native__edit_file";
    const agent = await loadAgent({
        autoAllowed: [EDIT],
        history: [
            { role: "assistant", content: "", tool_calls: [{ id: "old", function: { name: TOOL, arguments: '{"path":"public/index.html"}' } }] },
            { role: "tool", content: JSON.stringify({ text: "OLD TITLE" }), tool_call_id: "old", tool_name: TOOL }
        ],
        script: (n) => n === 1
            ? toolCallChunks(EDIT, { path: "public/index.html", oldString: "OLD TITLE", newString: "NEW TITLE" }, "tc-edit")
            : ANSWER_CHUNKS
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    const firstPrompt = agent.calls.streamChat[0]?.systemPrompt || "";
    const secondPrompt = agent.calls.streamChat[1]?.systemPrompt || "";
    assert.match(firstPrompt, /OLD TITLE/);
    assert.match(secondPrompt, /NEW TITLE/);
    assert.doesNotMatch(secondPrompt, /OLD TITLE/);
});

test("agent loop: a tool error is fed back and the model can retry on its own", async () => {
    let answerSeen = false;
    const agent = await loadAgent({
        toolResults: [{ success: false, content: "not found" }, { success: true, content: "ok" }],
        script: (n) => {
            if (n === 1) return toolCallChunks(TOOL, { path: "a.txt" }, "tc-1");
            if (n === 2) return toolCallChunks(TOOL, { path: "b.txt" }, "tc-2");
            answerSeen = true;
            return ANSWER_CHUNKS;
        }
    });
    agent.startRun(1);
    const done = await waitFor(agent.runs, "done");
    assert.equal(done.status, "done");
    assert.equal(agent.calls.runToolCall.length, 2);
    assert.equal(answerSeen, true);
    assert.deepEqual(JSON.parse(agent.calls.runToolCall[1].args), { path: "b.txt" });
});
