// Server-side agent runs.
//
// The loop is deliberately simple: one model call per turn, execute whatever
// tool calls it emits, feed the results back as messages, and stop when the
// model answers without calling a tool. There is no plan JSON, no step-index
// state machine and no separate "revise" or "finish" stages.
//
// What survives from the old design is the durable run/event log (so a reload
// can re-attach) and the approval gate at the point of tool execution.

import path from "node:path";
import { buildCandidates, streamChat } from "../ai/chat.js";
import { embedText } from "../ai/embeddings.js";
import { getConversation } from "../db/conversations.repo.js";
import { getMessages, saveMessage, storeMessageEmbedding } from "../db/messages.repo.js";
import { getProfile } from "../db/profiles.repo.js";
import { getProject } from "../db/projects.repo.js";
import {
    appendEvent,
    getActiveRuns,
    getRun,
    updateRun
} from "../db/agent-runs.repo.js";
import { compactMessages, estimateTokens, tokenBudget } from "./compaction.service.js";
import { rankStickyTools } from "./tool-cache.service.js";
import { getWebSearchTools } from "./websearch.service.js";
import { runToolCall } from "./tool.service.js";
import { contextForConversation, getAutoAllowedToolNames } from "./tool-permission.service.js";
import { toApiMessages } from "./chat.service.js";
import { recordLlm } from "./usage.service.js";
import { DEFAULT_TITLE, maybeGenerateTitle } from "./title.service.js";
import {
    buildMemoryContext,
    injectMemoryTail,
    rememberFact
} from "./memory.service.js";
import { log } from "../logger.js";

// A run is bounded by the model finishing, the context window (compaction)
// and three consecutive failed tool calls — not by an arbitrary turn count.
const FAILURE_BREAKER_LIMIT = 3;
const ASK_USER_TOOL = "agent__ask_user";
const REMEMBER_TOOL = "agent__remember";

const rememberDefinition = {
    type: "function",
    function: {
        name: REMEMBER_TOOL,
        description: "Save a durable fact about this project (or about global chats) so future conversations can recall it.",
        parameters: {
            type: "object",
            properties: { fact: { type: "string" } },
            required: ["fact"]
        }
    }
};

const askUserDefinition = {
    type: "function",
    function: {
        name: ASK_USER_TOOL,
        description: "Ask the user a question when you need a decision or clarification to continue. Offer 2-4 short options.",
        parameters: {
            type: "object",
            properties: {
                question: { type: "string" },
                options: { type: "array", items: { type: "string" } },
                description: { type: "string" }
            },
            required: ["question"]
        }
    }
};

// runId -> AbortController. A paused run has no active controller but still
// has a status row.
const controllers = new Map();

// Loop state that must survive a pause/resume (approval or ask_user): the
// failure count, the compaction digest and the last reported prompt size.
// Cleared when the run reaches a terminal status.
const runState = new Map();
function stateFor(runId) {
    let state = runState.get(runId);
    if (!state) {
        state = { failures: 0, digest: "", lastPromptTokens: 0, lastError: "" };
        runState.set(runId, state);
    }
    return state;
}
function resetRunState(runId) {
    runState.delete(runId);
}

export function hasActiveRun(runId) {
    return controllers.has(runId);
}

export function cancelRun(runId) {
    const controller = controllers.get(runId);
    if (controller) controller.abort();
}

function emit(runId, type, payload = {}) {
    if (["approval_required", "step_waiting", "circuit_breaker", "done", "error", "stopped"].includes(type)) {
        log.info("agent", `run ${runId}: ${type}${payload.tool ? ` (${payload.tool})` : ""}`);
    }
    return appendEvent(runId, type, payload);
}

async function setStatus(runId, status, extra = {}) {
    await updateRun(runId, { status, ...extra });
}

// ── context / helpers ────────────────────────────────────────────────────────

function messagesForGoal(history, goal) {
    const messages = toApiMessages(history);
    if (!goal) return messages;
    const alreadyPresent = messages.some(
        m => m.role === "user" && String(m.content).trim() === String(goal).trim()
    );
    return alreadyPresent ? messages : [...messages, { role: "user", content: goal }];
}

function compactArgs(args, max = 200) {
    try {
        const text = JSON.stringify(args || {});
        return text.length > max ? text.slice(0, max) + "…" : text;
    } catch { return "{}"; }
}

const filePath = (p, projectPath) =>
    path.isAbsolute(String(p)) ? path.normalize(String(p)) : path.resolve(projectPath || ".", String(p));
const xmlAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function toolResultText(message) {
    try {
        const parsed = JSON.parse(message.content || "{}");
        return String(parsed.text ?? parsed.content ?? "");
    } catch { return String(message.content || ""); }
}

/**
 * Reconstruct a snapshot of files already read/edited in this conversation.
 * Storing only a short excerpt forces the model to re-read a file just to get
 * an exact string for edit_file; storing the full text (and replaying edits)
 * lets it edit directly from the context it already has.
 */
function buildFileSnapshot(history, projectPath) {
    const calls = new Map();
    for (const m of history || []) {
        for (const tc of m.tool_calls || []) {
            if (tc?.id) calls.set(tc.id, { name: tc.function?.name || "", args: parseArgs(tc.function?.arguments) });
        }
    }
    const snapshot = new Map();
    for (const m of history || []) {
        if (m.role !== "tool") continue;
        const call = calls.get(m.tool_call_id) || { name: m.tool_name || "", args: {} };
        const name = call.name;
        const file = call.args?.path;
        if (!file) continue;
        const key = filePath(file, projectPath);
        if (/read_file|write_file/.test(name)) {
            snapshot.set(key, toolResultText(m));
        } else if (name === "edit_file" && snapshot.has(key)) {
            const { oldString, newString } = call.args;
            if (typeof oldString === "string") {
                snapshot.set(key, snapshot.get(key).replace(oldString, newString || ""));
            }
        }
    }
    return snapshot;
}

function applyCallToSnapshot(snapshot, name, args, projectPath, result) {
    if (result?.success === false || !args?.path) return;
    const key = filePath(args.path, projectPath);
    if (/write_file/.test(name)) {
        snapshot.set(key, args.content || "");
    } else if (/edit_file/.test(name) && snapshot.has(key) && typeof args.oldString === "string") {
        snapshot.set(key, snapshot.get(key).replace(args.oldString, args.newString || ""));
    }
}

function priorWorkContext(history, projectPath, snapshot) {
    const parts = [];
    const files = [...(snapshot?.entries() || [])].slice(-6);
    if (files.length) {
        parts.push("Full text already available for these files (use exact strings from here; " +
            "do NOT re-read them unless you know they changed outside this chat):\n" +
            files.map(([p, text]) =>
                `<file path="${xmlAttr(p)}">\n${String(text).slice(0, 8000)}\n</file>`
            ).join("\n"));
    }
    const writes = [];
    for (const m of history || []) {
        if (m.role === "assistant" || !m.tool_calls) continue;
        for (const tc of m.tool_calls) {
            const n = tc.function?.name || "";
            if (/write_file|edit_file|delete_file/.test(n)) {
                const args = parseArgs(tc.function?.arguments);
                if (args.path) writes.push(`- ${n} ${args.path}`);
            }
        }
    }
    if (writes.length) parts.push("Changes already made:\n" + writes.slice(-8).join("\n"));
    return parts.length ? `\n\n<previous_work>\n${parts.join("\n\n")}\n</previous_work>` : "";
}

const INTENT_VERBS = {
    read: "Reading", write: "Writing", edit: "Updating", update: "Updating",
    create: "Creating", add: "Adding", delete: "Deleting", remove: "Removing",
    check: "Checking", inspect: "Inspecting", search: "Searching", list: "Listing",
    run: "Running", install: "Installing", fetch: "Fetching", scrape: "Reading"
};

function describeCall(name, args) {
    const short = String(name || "tool").split("__").pop().replace(/_/g, " ");
    const words = short.split(" ");
    const verb = INTENT_VERBS[words[0]] || "Using";
    const target = args?.path ? String(args.path).split("/").pop() :
        args?.pattern ? args.pattern : words.slice(1).join(" ");
    return target ? `${verb} ${target}` : verb;
}

/**
 * A one-sentence intent to show ABOVE the tool call. Prefer the model's own
 * preamble ("Now I need to update server.js to handle student fields") and
 * turn it into present-progressive; fall back to a verb + target description.
 */
function intentFor(preamble, name, args) {
    let text = String(preamble || "").replace(/\s+/g, " ").trim();
    text = text.split(/(?<=[.!?])\s+/)[0].replace(/[:;]\s*$/, "").trim();
    text = text.replace(/^(now|next|first|then|okay|ok|alright|so)\s+/i, "");
    text = text.replace(/^(let me|i will|i'll|i need to|i'm going to|i am going to)\s+/i, "");
    const words = text.split(" ");
    if (words.length && INTENT_VERBS[words[0].toLowerCase()]) {
        words[0] = INTENT_VERBS[words[0].toLowerCase()];
        text = words.join(" ");
    }
    if (text.length > 8) {
        text = text.length > 150 ? text.slice(0, 147) + "…" : text;
        return text.charAt(0).toUpperCase() + text.slice(1);
    }
    return describeCall(name, args);
}

function parseArgs(value) {
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
    if (typeof value !== "string") return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
}

/** Providers sometimes print tool calls as text; never show that to the user. */
function cleanAnswer(text) {
    return String(text || "").replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").trim();
}

function fallbackSummary(history) {
    const lines = [];
    for (const m of [...(history || [])].reverse()) {
        if (m.role !== "tool" || !m.tool_name) continue;
        let text = "";
        try { text = String((JSON.parse(m.content || {}).text) || ""); } catch { /* ignore */ }
        lines.unshift(`- ${m.tool_name}: ${text.replace(/\s+/g, " ").slice(0, 120)}`);
        if (lines.length >= 5) break;
    }
    return lines.length ? `Done. Summary of actions:\n${lines.join("\n")}` : "Done.";
}

async function systemPromptFor(conv, project, profile, extra = "") {
    let prompt = "You are an AI assistant working autonomously on the user's project. " +
        "Use the available tools to accomplish the request, then answer the user directly. " +
        "Do not describe what you are about to do — do it. When the goal is achieved, reply " +
        "with the final answer and do not call any more tools.";
    if (profile?.system_prompt) {
        prompt += `\n\n<behavior_profile>\n${profile.system_prompt}\n</behavior_profile>`;
    }
    if (project) {
        const instructions = project.instructions?.trim()
            ? `\nCustom instructions:\n${project.instructions.trim()}\n`
            : "";
        prompt += `\n\n<project_context>\nWorking directory: ${project.path}\n${instructions}</project_context>`;
    }
    return prompt + extra;
}

/**
 * One model call. Accumulates text, usage and streamed tool-call fragments;
 * `onDelta` is used for the final answer so tokens appear as they arrive.
 */
async function collectModel({ messages, model, systemPrompt = null, tools = null, signal = null, onDelta = null }) {
    let text = "";
    let usage = null;
    const byIndex = new Map();

    for await (const chunk of streamChat(messages, model, systemPrompt, tools, { signal })) {
        if (signal?.aborted) break;
        if (chunk.type === "delta") {
            text += chunk.content;
            onDelta?.(chunk.content);
        } else if (chunk.type === "usage") {
            usage = chunk;
        } else if (chunk.type === "tool_calls") {
            for (const tc of chunk.tool_calls) {
                let acc = byIndex.get(tc.index);
                if (!acc) {
                    acc = { index: tc.index, id: tc.id, type: "function", function: { name: tc.function?.name || "", arguments: "" } };
                    byIndex.set(tc.index, acc);
                }
                if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
                if (tc.id) acc.id = tc.id;
                if (tc.function?.name) acc.function.name = tc.function.name;
            }
        }
    }

    return {
        text,
        usage,
        toolCalls: [...byIndex.values()].map(tc => ({
            id: tc.id || `agent-tc-${Date.now()}`,
            type: "function",
            function: tc.function
        }))
    };
}

async function emitUsage(runId, usage) {
    if (!usage) return;
    await emit(runId, "usage", {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        cached_tokens: usage.cached_tokens ?? null
    });
}

// ── tool execution ───────────────────────────────────────────────────────────

/** Save the assistant side, run the tool, persist the result and emit it. */
async function executeOne({ runId, run, call, turn, signal, denied = false, intent = null, snapshot = null, projectPath = null }) {
    if (signal?.aborted) return { paused: true };
    const name = call.function?.name || "unknown";
    const args = parseArgs(call.function?.arguments);
    const convId = run.conversation_id;

    // Persisted BEFORE the tool result so a reload pairs result with call.
    await saveMessage(convId, "assistant", "", 0, 0, {
        tool_calls: [{
            id: call.id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) }
        }]
    });
    const result = await runToolCall({
        convId,
        name,
        toolCallId: call.id,
        args: JSON.stringify(args),
        denied
    });
    if (snapshot) applyCallToSnapshot(snapshot, name, args, projectPath, result);
    await emit(runId, "step_result", {
        stepIndex: turn,
        tool: name,
        args,
        description: intent || describeCall(name, args),
        result,
        success: result?.success !== false
    });
    await emit(runId, "step", { stepIndex: turn, status: "done" });
    return { ok: true, result, denied };
}

/**
 * Execute a batch of tool calls in order, pausing on the first one that needs
 * a decision. `forceIndices` are calls the user has just approved/denied.
 * Consecutive failures are counted in `state` (when given) so they survive a
 * pause and trip an error after FAILURE_BREAKER_LIMIT of them.
 */
async function continueBatch({ runId, run, toolCalls, startIndex = 0, signal = null, forceIndices = new Set(), intent = null, snapshot = null, projectPath = null, state = null }) {
    const autoAllowed = await getAutoAllowedToolNames(await contextForConversation(run.conversation_id));
    const breaker = state || { failures: 0, lastError: "" };
    const noteResult = (success, detail) => {
        if (success === false) {
            breaker.failures += 1;
            breaker.lastError = String(detail || "").replace(/\s+/g, " ").slice(0, 200);
            return breaker.failures >= FAILURE_BREAKER_LIMIT;
        }
        breaker.failures = 0;
        breaker.lastError = "";
        return false;
    };
    const tripped = () => ({ tripped: true, failures: breaker.failures, lastError: breaker.lastError });

    for (let i = startIndex; i < toolCalls.length; i++) {
        if (signal?.aborted) return { paused: true, failures: breaker.failures };
        const call = toolCalls[i];
        const name = call.function?.name || "";
        const args = parseArgs(call.function?.arguments);

        if (name === REMEMBER_TOOL) {
            const conv = await getConversation(run.conversation_id);
            const fact = String(args.fact || "").trim();
            const saved = fact ? await rememberFact({ conv, fact }).catch(() => null) : null;
            await emit(runId, "step_result", {
                stepIndex: i,
                tool: name,
                args,
                description: "Saving a fact to memory",
                result: { success: !!saved, text: saved ? "Fact saved" : "Could not save fact" },
                success: !!saved
            });
            if (noteResult(!!saved, "Could not save fact")) return tripped();
            continue;
        }

        if (name === ASK_USER_TOOL) {
            await setStatus(runId, "awaiting_input", {
                pending: {
                    reason: "ask_user",
                    toolCalls,
                    index: i,
                    question: String(args.question || "How would you like to proceed?").slice(0, 600),
                    options: Array.isArray(args.options)
                        ? args.options.filter(o => typeof o === "string" && o.trim()).slice(0, 4)
                        : []
                }
            });
            await emit(runId, "step_waiting", {
                stepIndex: i,
                reason: "ask_user",
                question: String(args.question || ""),
                options: Array.isArray(args.options) ? args.options : [],
                customInput: true
            });
            return { paused: true, failures: breaker.failures };
        }

        if (!autoAllowed.has(name) && !forceIndices.has(i)) {
            await setStatus(runId, "awaiting_approval", {
                pending: { reason: "approval", toolCalls, index: i, call, intent }
            });
            await emit(runId, "approval_required", {
                stepIndex: i,
                toolCallId: call.id,
                tool: name,
                args
            });
            return { paused: true, failures: breaker.failures };
        }

        const outcome = await executeOne({ runId, run, call, turn: i, signal, intent, snapshot, projectPath });
        if (outcome.paused) return { paused: true, failures: breaker.failures };
        // A user's denial is a decision, not a model failure: don't count it.
        if (!outcome.denied && noteResult(outcome.result?.success,
            outcome.result?.text || outcome.result?.content)) return tripped();
    }
    return { ok: true, failures: breaker.failures };
}

// ── run driver ───────────────────────────────────────────────────────────────

const stillRunning = async (runId, signal) => {
    const current = await getRun(runId);
    return !!current && current.status === "running" && !signal?.aborted;
};

/** Persist and stream a final answer, then close the run. */
async function finishWithAnswer(runId, run, text, usage = null, signal = null) {
    if (!await stillRunning(runId, signal)) return false;
    const answerId = await saveMessage(run.conversation_id, "assistant", text,
        usage?.prompt_tokens ?? 0, usage?.completion_tokens ?? 0);
    if (answerId) {
        // Make the final answer retrievable by future chats, off the critical
        // path of the current response.
        void (async () => {
            const vector = await embedText(text);
            await storeMessageEmbedding(answerId, run.conversation_id, "assistant", text, vector);
        })().catch(err => log.warn("memory", `could not embed answer ${answerId}: ${err.message}`));
    }
    await emit(runId, "done", {});
    await setStatus(runId, "done", { pending: null });
    resetRunState(runId);
    return true;
}

/** Stop after three consecutive tool failures, explaining why in the chat. */
async function tripBreaker(runId, run, state, usage = null) {
    const detail = state.lastError ? `: ${state.lastError}` : "";
    const text = `I stopped after ${FAILURE_BREAKER_LIMIT} consecutive failed tool calls${detail}. ` +
        "Try a different approach or an explicit instruction.";
    state.failures = 0;
    state.lastError = "";
    await emit(runId, "circuit_breaker", { failures: FAILURE_BREAKER_LIMIT });
    await emit(runId, "delta", { content: text }).catch(() => { });
    await finishWithAnswer(runId, run, text, usage);
}

async function runLoop(runId, signal, { usage: priorUsage = null } = {}) {
    const run = await getRun(runId);
    if (!run || run.status !== "running") return;
    const conv = await getConversation(run.conversation_id);
    if (!conv) throw new Error("Conversation not found");

    // Project chats get the ranked tool set and a multi-step loop. Global chats
    // get only the web tools and a single tool call before the final answer.
    const isGlobal = !conv.project_id;
    // Project tools are picked per turn by rankStickyTools (which builds the
    // cache on first use); global chats keep their fixed set of web tools.
    const [project, profile, webTools] = await Promise.all([
        isGlobal ? Promise.resolve(null) : getProject(conv.project_id),
        conv.profile_id ? getProfile(conv.profile_id) : Promise.resolve(null),
        isGlobal ? getWebSearchTools() : Promise.resolve(null)
    ]);
    const history = await getMessages(run.conversation_id);
    const goal = run.goal || history.filter(m => m.role === "user").at(-1)?.content || "";
    const projectPath = project?.path || null;

    // The old single-step chat turn named each chat from its first message.
    // Restore that for the agent loop: name it once, off the critical path,
    // and stream the result so an open chat updates without a reload.
    if (conv.title === DEFAULT_TITLE) {
        void maybeGenerateTitle({ convId: conv.id, goal, model: run.model })
            .then(title => {
                if (title) emit(runId, "title", { convId: conv.id, title }).catch(() => { });
            })
            .catch(err => log.warn("title", `could not name chat ${conv.id}: ${err.message}`));
    }

    // One query embedding per user message. It drives scoped RAG and is also
    // stored on the goal message so future chats can find it.
    let queryEmbedding = null;
    try {
        queryEmbedding = await embedText(goal, { kind: "query" });
    } catch (err) {
        log.warn("memory", `query embedding unavailable: ${err.message}`);
    }
    const memoryTail = await buildMemoryContext({
        conv, goal, history, queryEmbedding, model: run.model
    }).catch(err => {
        log.warn("memory", `RAG context unavailable: ${err.message}`);
        return "";
    });

    // Reconstructed from the chat, then kept up to date as this run edits files.
    const snapshot = buildFileSnapshot(history, projectPath);
    const systemFor = (prior) => systemPromptFor(conv, project, profile,
        priorWorkContext(prior, projectPath, snapshot) +
        (isGlobal
            ? "\n\nThis is a global chat: you may make at most one tool call (web search/scrape). " +
              "Use it when you need live information, then answer the user from its result."
            : "\n\nThe <previous_work> block contains the full current text of files already read in this chat. " +
              "Use exact strings from it when editing and do NOT call read_file for those paths unless you have a " +
              "specific reason to believe they changed outside this chat."));

    // The selected model may report a context window; when it doesn't, a
    // conservative default keeps compaction working. The budget always holds
    // back a reserved output buffer so the model can still answer.
    let contextLength = null;
    try {
        const candidates = await buildCandidates(run.model);
        contextLength = candidates[0]?.contextLength ?? null;
    } catch (err) {
        log.warn("agent", `could not resolve context length: ${err.message}`);
    }
    const budget = tokenBudget(contextLength);
    const state = stateFor(runId);

    let usage = priorUsage;
    let totalCalls = 0;

    while (!signal?.aborted) {
        if (!await stillRunning(runId, signal)) return;

        const currentHistory = await getMessages(run.conversation_id);
        // Project runs have no turn/call cap: context pressure and the failure
        // breaker are the limits. Global chats keep their one-call rule.
        const canUseTools = isGlobal ? totalCalls === 0 : true;
        // Rank the project tools for this turn against the query embedding.
        // rankStickyTools unions in the conversation's sticky set and the tools
        // already called in this chat, so only genuinely new tools are added
        // and the serialized tool block stays byte-stable for prefix caching.
        let availableTools = null;
        if (canUseTools) {
            const ranked = isGlobal
                ? webTools
                : await rankStickyTools(queryEmbedding, conv.id, currentHistory);
            availableTools = isGlobal
                ? [...ranked, rememberDefinition]
                : [...ranked, askUserDefinition, rememberDefinition];
        }
        // Stream every delta to the UI as it arrives. On tool turns the draft
        // is cleared again and replaced by the intent line + tool block.
        let buffered = "";
        let streamed = false;

        // Fit the transcript into what's left of the budget after the system
        // prompt and tool definitions. The digest and goal are re-injected so
        // compaction never loses the task. A provider-reported prompt that
        // already exceeded the budget forces one block out once, even when
        // our local estimate says it fits.
        const fullMessages = messagesForGoal(currentHistory, goal);
        const systemPrompt = await systemFor(currentHistory);
        const fixedCost = estimateTokens([{ role: "system", content: systemPrompt }]) +
            Math.ceil(JSON.stringify(availableTools || []).length / 4);
        const promptBudget = Math.max(512, budget - fixedCost);
        const force = state.lastPromptTokens > budget;
        const compacted = compactMessages(fullMessages, promptBudget, {
            goal,
            digest: state.digest,
            force
        });
        state.digest = compacted.digest;
        if (force && compacted.compacted) state.lastPromptTokens = 0;
        if (compacted.compacted) {
            log.detail("agent", `run ${runId}: compacted context ` +
                `(${estimateTokens(fullMessages)} -> ${estimateTokens(compacted.messages)} est. tokens, budget ${promptBudget})`);
            await emit(runId, "compacted", {
                before: estimateTokens(fullMessages),
                after: estimateTokens(compacted.messages),
                budget: promptBudget
            }).catch(() => { });
        }
        const providerMessages = injectMemoryTail(compacted.messages, memoryTail);
        const modelResult = await collectModel({
            messages: providerMessages,
            model: run.model,
            systemPrompt,
            tools: availableTools,
            signal,
            onDelta: (content) => {
                buffered += content;
                streamed = true;
                emit(runId, "delta", { content }).catch(() => { });
            }
        });
        if (modelResult.usage) {
            const u = modelResult.usage;
            state.lastPromptTokens = Number(u.prompt_tokens) || 0;
            usage = usage
                ? {
                    prompt_tokens: (usage.prompt_tokens || 0) + (u.prompt_tokens || 0),
                    completion_tokens: (usage.completion_tokens || 0) + (u.completion_tokens || 0),
                    cached_tokens: u.cached_tokens ?? usage.cached_tokens ?? null
                }
                : u;
            await emitUsage(runId, usage).catch(() => { });
            void recordLlm({
                model: run.model,
                prompt: u.prompt_tokens || 0,
                completion: u.completion_tokens || 0,
                cached: u.cached_tokens || 0,
                conversationId: run.conversation_id,
                runId
            });
        }
        if (signal?.aborted || !await stillRunning(runId, signal)) return;

        if (!modelResult.toolCalls.length) {
            const answer = cleanAnswer(modelResult.text);
            // The answer was already streamed token by token. If the provider
            // emitted no text at all, send the fallback as a single delta.
            if (!streamed) {
                const fallback = cleanAnswer(modelResult.text) || fallbackSummary(currentHistory);
                if (fallback) await emit(runId, "delta", { content: fallback });
            }
            const finalText = answer || fallbackSummary(currentHistory);
            await finishWithAnswer(runId, run, finalText, usage, signal);
            return;
        }

        // Global chats may execute only one call; drop any extra calls the
        // model emitted so the next turn is forced to be the final answer.
        const toolCalls = isGlobal ? modelResult.toolCalls.slice(0, 1) : modelResult.toolCalls;

        // A streamed preamble is a draft, not the answer: drop it from the UI
        // and let the intent line + tool block represent this step instead.
        if (streamed) await emit(runId, "draft_clear", {}).catch(() => { });

        // The model's own preamble is the intent; it is not emitted as a chat
        // message — the step_result for each tool call carries it instead.
        const firstCall = toolCalls[0];
        const intent = intentFor(
            cleanAnswer(buffered),
            firstCall.function?.name,
            parseArgs(firstCall.function?.arguments)
        );
        totalCalls += toolCalls.length;
        const outcome = await continueBatch({
            runId, run, toolCalls, signal,
            intent, snapshot, projectPath, state
        });
        if (outcome.paused) return;
        if (outcome.tripped) {
            await tripBreaker(runId, run, state, usage);
            return;
        }
    }
}

/**
 * Re-adopt runs left `running` by a previous server process.
 */
export async function resumeActiveRuns() {
    for (const run of await getActiveRuns()) {
        if (hasActiveRun(run.id)) continue;
        log.info("agent", `resuming run ${run.id} after restart`);
        startRun(run.id);
    }
}

/**
 * Starts (or resumes) a run in the background. The caller gets the run id
 * immediately; events are streamed separately.
 */
export function startRun(runId, { signal = null } = {}) {
    const controller = signal ? null : new AbortController();
    const activeSignal = signal || controller.signal;
    if (controller) controllers.set(runId, controller);

    (async () => {
        try {
            await runLoop(runId, activeSignal);
        } catch (err) {
            if (!activeSignal.aborted) {
                log.error("agent", `run ${runId} failed: ${err.message}`);
                await emit(runId, "error", { message: err.message }).catch(() => { });
                await setStatus(runId, "error", { error: err.message }).catch(() => { });
                resetRunState(runId);
            }
        } finally {
            if (controller) controllers.delete(runId);
        }
    })();

    return runId;
}

/** User approved (and possibly edited) a pending tool call. */
export async function approveRun(runId, { allow = true, args = null } = {}) {
    const run = await getRun(runId);
    if (!run || run.status !== "awaiting_approval" || run.pending?.reason !== "approval") {
        return { ok: false, reason: "No tool call is awaiting approval." };
    }
    const pending = run.pending;
    const calls = pending.toolCalls.slice();
    const call = calls[pending.index];
    const name = call.function?.name || "unknown";
    const originalArgs = parseArgs(call.function?.arguments);
    await setStatus(runId, "running", { pending: null });

    if (!allow) {
        await executeOne({
            runId, run,
            call: { ...call, function: { ...call.function, arguments: JSON.stringify(originalArgs) } },
            turn: pending.index, signal: null, denied: true
        });
    } else {
        const finalArgs = (args && typeof args === "object" && !Array.isArray(args)) ? args : originalArgs;
        calls[pending.index] = {
            ...call,
            function: { ...call.function, arguments: JSON.stringify(finalArgs) }
        };
    }

    const state = stateFor(runId);
    const outcome = await continueBatch({
        runId, run, toolCalls: calls,
        startIndex: allow ? pending.index : pending.index + 1,
        signal: null,
        forceIndices: allow ? new Set([pending.index]) : new Set(),
        intent: pending.intent || null,
        state
    });
    if (outcome.paused) return { ok: true, paused: true };
    if (outcome.tripped) {
        await tripBreaker(runId, run, state);
        return { ok: true, stopped: true };
    }
    startRun(runId);
    return { ok: true };
}

/** User answered an ask_user step. */
export async function answerRun(runId, answer) {
    const run = await getRun(runId);
    if (!run || run.status !== "awaiting_input" || run.pending?.reason !== "ask_user") {
        return { ok: false, reason: "No question is awaiting an answer." };
    }
    const pending = run.pending;
    const text = String(answer ?? "").trim();
    await saveMessage(run.conversation_id, "user", text, 0, 0);
    await setStatus(runId, "running", { pending: null });
    await emit(runId, "step_result", {
        stepIndex: pending.index,
        kind: "ask_user",
        description: "User input recorded",
        answer: text,
        success: true
    });

    const state = stateFor(runId);
    const outcome = await continueBatch({
        runId, run, toolCalls: pending.toolCalls || [],
        startIndex: pending.index + 1, signal: null, state
    });
    if (outcome.paused) return { ok: true, paused: true };
    if (outcome.tripped) {
        await tripBreaker(runId, run, state);
        return { ok: true, stopped: true };
    }
    startRun(runId);
    return { ok: true };
}

export async function stopRun(runId) {
    const run = await getRun(runId);
    if (!run || ["done", "error", "stopped"].includes(run.status)) {
        return { ok: false, reason: "Run is not active." };
    }
    cancelRun(runId);
    await emit(runId, "stopped", {});
    await setStatus(runId, "stopped", { pending: null });
    resetRunState(runId);
    return { ok: true };
}
