import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

import { cleanTitle, fallbackTitle, DEFAULT_TITLE } from "../src/services/title.service.js";
import { silentLog } from "./helpers.js";

test("title: model output is unwrapped and bounded", () => {
    assert.equal(cleanTitle('"Fix the login bug"', "irrelevant"), "Fix the login bug");
    assert.equal(cleanTitle("Title: Add dark mode", "irrelevant"), "Add dark mode");
    assert.equal(cleanTitle("**Refactor the tool cache**\n", "irrelevant"), "Refactor the tool cache");
    assert.equal(cleanTitle("(none)", "Fix the parser crash"), "Fix the parser crash");
    assert.ok(cleanTitle("x".repeat(200), "fallback").length <= 60);
});

test("title: fallback derives a readable title from the message", () => {
    assert.equal(fallbackTitle("help me fix the login bug please"), "Help me fix the login bug");
    assert.equal(fallbackTitle("  "), DEFAULT_TITLE);
});

test("title: names a default-titled chat from its first message", async () => {
    const updated = [];
    const mod = await esmock("../src/services/title.service.js", {
        "../src/ai/chat.js": {
            streamChat: async function* () {
                yield { type: "delta", content: '"Fix the login bug"' };
            }
        },
        "../src/db/conversations.repo.js": {
            getConversation: async (id) => ({ id, title: DEFAULT_TITLE }),
            updateConversationTitle: async (id, title) => { updated.push([id, title]); }
        },
        "../src/logger.js": { log: silentLog }
    });

    const title = await mod.maybeGenerateTitle({ convId: 7, goal: "fix the login bug", model: "m" });
    assert.equal(title, "Fix the login bug");
    assert.deepEqual(updated, [[7, "Fix the login bug"]]);
});

test("title: a chat that already has a title is skipped", async () => {
    let calls = 0;
    const mod = await esmock("../src/services/title.service.js", {
        "../src/ai/chat.js": {
            streamChat: async function* () { calls++; yield { type: "delta", content: "ignored" }; }
        },
        "../src/db/conversations.repo.js": {
            getConversation: async () => ({ id: 1, title: "Existing title" }),
            updateConversationTitle: async () => { throw new Error("should not be called"); }
        },
        "../src/logger.js": { log: silentLog }
    });

    assert.equal(await mod.maybeGenerateTitle({ convId: 1, goal: "hello" }), null);
    assert.equal(calls, 0);
});

test("title: falls back when the provider is unavailable", async () => {
    const updated = [];
    const mod = await esmock("../src/services/title.service.js", {
        "../src/ai/chat.js": {
            streamChat: async function* () { throw new Error("no provider configured"); }
        },
        "../src/db/conversations.repo.js": {
            getConversation: async () => ({ id: 1, title: DEFAULT_TITLE }),
            updateConversationTitle: async (id, title) => { updated.push([id, title]); }
        },
        "../src/logger.js": { log: silentLog }
    });

    assert.equal(
        await mod.maybeGenerateTitle({ convId: 1, goal: "summarise the report" }),
        "Summarise the report"
    );
    assert.equal(updated.length, 1);
});

test("agent loop: emits a title event for a newly named chat", async () => {
    const events = [];
    const runs = new Map([[1, {
        id: 1, conversation_id: 1, status: "running", model: "m",
        goal: "fix the login bug", pending: null, error: null
    }]]);
    const titleCalls = [];

    const mod = await esmock("../src/services/agent-runner.service.js", {
        "../src/services/title.service.js": {
            DEFAULT_TITLE,
            maybeGenerateTitle: async (args) => { titleCalls.push(args); return "Fix the login bug"; }
        },
        "../src/ai/chat.js": {
            streamChat: async function* () { yield { type: "delta", content: "All done" }; }
        },
        "../src/ai/embeddings.js": { embedText: async () => null },
        "../src/db/conversations.repo.js": {
            getConversation: async () => ({ id: 1, title: DEFAULT_TITLE, project_id: null, profile_id: null })
        },
        "../src/db/messages.repo.js": {
            getMessages: async () => [{ id: 1, role: "user", content: "fix the login bug" }],
            saveMessage: async () => 2,
            storeMessageEmbedding: async () => {}
        },
        "../src/db/profiles.repo.js": { getProfile: async () => null },
        "../src/db/projects.repo.js": { getProject: async () => null },
        "../src/db/agent-runs.repo.js": {
            getRun: async (id) => runs.get(Number(id)) || null,
            updateRun: async (id, patch) => Object.assign(runs.get(Number(id)), patch),
            appendEvent: async (id, type, payload) => { events.push({ type, ...payload }); return events.length; },
            getActiveRuns: async () => [],
            getActiveRunsForConversation: async () => [],
            getLatestRunForConversation: async () => runs.get(1),
            getEventsAfter: async () => [],
            createRun: async () => 1
        },
        "../src/services/tool-cache.service.js": {
            getToolsCached: async () => [],
            rankStickyTools: async () => []
        },
        "../src/services/websearch.service.js": { getWebSearchTools: async () => [] },
        "../src/services/tool.service.js": { runToolCall: async () => ({ success: true }) },
        "../src/services/tool-permission.service.js": {
            contextForConversation: async () => ({}),
            getAutoAllowedToolNames: async () => new Set()
        },
        "../src/services/chat.service.js": { toApiMessages: (msgs) => msgs || [] },
        "../src/services/usage.service.js": { recordLlm: () => {} },
        "../src/services/memory.service.js": {
            buildMemoryContext: async () => "",
            injectMemoryTail: (msgs) => msgs,
            trimHistory: (msgs) => msgs,
            rememberFact: async () => null
        },
        "../src/logger.js": { log: silentLog }
    });

    mod.startRun(1);
    for (let i = 0; i < 200 && !events.some(e => e.type === "done"); i++) {
        await new Promise(r => setTimeout(r, 5));
    }

    assert.equal(titleCalls.length, 1);
    assert.equal(titleCalls[0].goal, "fix the login bug");
    assert.deepEqual(
        events.find(e => e.type === "title"),
        { type: "title", convId: 1, title: "Fix the login bug" }
    );
    assert.ok(events.some(e => e.type === "done"));
});
