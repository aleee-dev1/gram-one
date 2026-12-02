/** The durable agent loop: all chats, with one tool call for global chats. **/

import { state, $, scrollToBottom } from "./state.js";
import {
    getAgentState,
    startAgentRun as apiStartRun,
    approveAgentTool,
    answerAgentQuestion,
    stopAgentRun
} from "./api.js";
import { appendMessage, appendAutoToolCallUI, appendToolCallUI } from "./messages.js";
import { createStreamingRenderer } from "./markdown.js";

const TERMINAL = new Set(["done", "error", "stopped"]);

let renderer = null;
let answerWrap = null;
let usage = null;
let runFinished = false;
let currentPlan = null;
// The one approval block still awaiting a decision, keyed by step index.
const approvalBlocks = new Map();

// ── plain-chat rendering ─────────────────────────────────────────────────────
// Agent output deliberately uses the same primitives as the assistant flow:
// an assistant message for text, and the shared tool blocks for tool calls.
// There is no plan card, progress line or agent-specific output widget.

function say(text) {
    appendMessage("assistant", String(text ?? ""));
    scrollToBottom();
}

/** A one-sentence intent shown above the tool call it introduces. */
function stepText(stepIndex, ev) {
    const step = currentPlan?.steps?.[stepIndex];
    const raw = String(ev?.description || step?.description || ev?.tool || "step").trim();
    const sentence = raw.charAt(0).toUpperCase() + raw.slice(1);
    return ev?.success === false ? `${sentence} (failed)` : sentence;
}

/** The final answer gets one ordinary assistant bubble, created lazily. */
function ensureAnswerBubble() {
    if (renderer) return;
    const { bubble, contentWrap } = appendMessage("assistant", "");
    bubble.classList.add("cursor");
    answerWrap = contentWrap;
    renderer = createStreamingRenderer(bubble);
    scrollToBottom();
}

function renderApproval(ev) {
    const runId = state.agentRun?.id;
    const convId = state.activeConvId;
    const tc = {
        id: ev.toolCallId || `agent-approval-${ev.stepIndex}`,
        function: { name: ev.tool || "unknown", arguments: JSON.stringify(ev.args || {}) }
    };
    // Same appendToolCallUI the assistant flow uses, in the same empty
    // assistant-message shell — including the Allow/Deny controls and the
    // auto-run permission dropdown.
    const { bubble, toolsContainer } = appendMessage("assistant", "");
    const block = appendToolCallUI(
        toolsContainer,
        tc,
        false,      // executed
        null,       // approval is handled by /agent/approve
        "confirm",
        null,       // onResolved (the run resumes itself)
        async ({ allowed, block: decided, args }) => {
            try {
                // Do not resolve the card here — step_result carries the real
                // outcome and finishes this exact block.
                await approveAgentTool(convId, { runId, allow: allowed, args });
            } catch (err) {
                say(`Could not approve the tool call: ${err.message}`);
                decided.setResult({ success: false, content: err.message });
                approvalBlocks.delete(ev.stepIndex);
            }
        },
        true,       // showPermission
        true        // editable arguments
    );
    approvalBlocks.set(ev.stepIndex, { block, bubble });
    scrollToBottom();
}

function renderQuestion(ev) {
    // The question itself is just an assistant message. The answer controls
    // sit underneath it without any card chrome.
    const { toolsContainer } = appendMessage("assistant", ev.question || "");
    const row = document.createElement("div");
    row.className = "agent-inline-input";

    const answer = async (value) => {
        if (!value?.trim()) return;
        const controls = row.querySelectorAll("button, input");
        controls.forEach(el => el.disabled = true);
        try {
            await answerAgentQuestion(state.activeConvId, {
                runId: state.agentRun?.id,
                answer: value.trim()
            });
        } catch (err) {
            say(`Could not send your answer: ${err.message}`);
            controls.forEach(el => el.disabled = false);
        }
    };

    (Array.isArray(ev.options) ? ev.options : []).forEach(option => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "agent-option";
        btn.textContent = option;
        btn.onclick = () => answer(option);
        row.appendChild(btn);
    });

    const input = document.createElement("input");
    input.className = "agent-input custom";
    input.placeholder = "Your own answer…";
    input.setAttribute("aria-label", "Your answer");
    input.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); answer(input.value); }
    };
    const send = document.createElement("button");
    send.type = "button";
    send.className = "agent-btn primary send";
    send.textContent = "Send";
    send.onclick = () => answer(input.value);
    row.append(input, send);

    toolsContainer.appendChild(row);
    scrollToBottom();
}

function finishRun(runId = null) {
    // A late event from an old stream must not tear down the current run.
    if (runId && state.agentRun?.id && String(runId) !== String(state.agentRun.id)) return;
    if (runFinished) return;
    runFinished = true;
    approvalBlocks.clear();
    renderer?.finish();
    if ($("messages")) $("messages").querySelectorAll(".cursor").forEach(el => el.classList.remove("cursor"));
    renderer = null;
    answerWrap = null;
    closeAgentStream();
    setBusy(false);
    state.abortController = null;
    scrollToBottom();
    $("user-input")?.focus();
    Promise.all([
        import("./projects.js").then(m => m.refreshProjectChats()),
        import("./conversations.js").then(m => m.loadConversations().then(m.updateActiveConvUI))
    ]).catch(() => { });
}

// ── stream lifecycle ─────────────────────────────────────────────────────────

export function closeAgentStream() {
    if (state.agentStream) {
        state.agentStream.close();
        state.agentStream = null;
    }
}

export function attachAgentStream(runId, after = 0) {
    closeAgentStream();
    state.agentSeq = after;
    const convId = state.activeConvId;
    const es = new EventSource(
        `/api/conversations/${convId}/agent/stream?runId=${encodeURIComponent(runId)}&after=${after}`
    );
    state.agentStream = es;

    const handlers = {
        // The chat was named from its first message. Update the header now and
        // refresh both title lists (global sidebar and project tabs); a reload
        // would pick it up anyway, but this keeps it live during the run.
        title: (ev) => {
            const title = String(ev?.title || "").trim();
            if (!title) return;
            if (ev.convId && String(ev.convId) !== String(state.activeConvId)) return;
            const header = $("chat-title");
            if (header) header.textContent = title;
            Promise.all([
                import("./conversations.js").then(m => m.loadConversations().then(() => m.updateActiveConvUI())),
                import("./projects.js").then(m => m.refreshProjectChats())
            ]).catch(() => { });
        },
        // Planning and per-step progress are intentionally not rendered.
        status: () => { },
        plan: (ev) => { currentPlan = ev.plan; },
        plan_update: (ev) => { currentPlan = ev.plan; },
        step: () => { },
        step_failed: () => { },
        step_retry: () => { },
        // Mid-run context compaction is invisible in the chat; the digest is
        // carried in the prompt, not shown as a message.
        compacted: () => { },
        // The failure breaker streams its explanation as a normal delta.
        circuit_breaker: () => { },
        step_result: (ev) => {
            const text = stepText(ev.stepIndex, ev);
            if (ev.kind === "ask_user") {
                say(text);
            } else if (ev.tool) {
                const entry = approvalBlocks.get(ev.stepIndex);
                if (entry) {
                    approvalBlocks.delete(ev.stepIndex);
                    entry.block.setResult(ev.result);
                    entry.bubble.textContent = text;
                } else {
                    const { toolsContainer } = appendMessage("assistant", text);
                    appendAutoToolCallUI(toolsContainer, {
                        id: `agent-step-${ev.stepIndex}`,
                        function: { name: ev.tool, arguments: JSON.stringify(ev.args || {}) }
                    }, "confirm", ev.result);
                }
            }
            scrollToBottom();
        },
        step_waiting: (ev) => renderQuestion(ev),
        approval_required: (ev) => renderApproval(ev),
        delta: (ev) => {
            ensureAnswerBubble();
            renderer.push(ev.content);
            scrollToBottom();
        },
        // A turn that streamed a preamble and then emitted tool calls: drop the
        // draft, because the intent line + tool block will render it instead.
        // Keep the same bubble/renderer: it now holds the final answer, and
        // token usage belongs on that bubble.
        draft_clear: () => renderer?.clear(),
        usage: (ev) => { usage = ev; },
        error: (ev) => {
            state.agentRun = { ...(state.agentRun || {}), status: "error" };
            say(`Agent error: ${ev.message}`);
            finishRun(runId);
        },
        stopped: () => {
            state.agentRun = { ...(state.agentRun || {}), status: "stopped" };
            say("Run stopped.");
            finishRun(runId);
        },
        done: () => {
            state.agentRun = { ...(state.agentRun || {}), status: "done" };
            finishRun(runId);
        }
    };

    for (const [type, handler] of Object.entries(handlers)) {
        es.addEventListener(type, (e) => {
            let ev;
            try { ev = JSON.parse(e.data); } catch { return; }
            // Ignore events from a stream that is no longer the active run.
            if (state.agentRun?.id && String(runId) !== String(state.agentRun.id)) return;
            // EventSource reconnects with the original `after`; drop replays.
            if (typeof ev.seq === "number") {
                if (ev.seq <= state.agentSeq) return;
                state.agentSeq = ev.seq;
            }
            // Never copy `ev.status` — a `step` event carries status:"done"
            // for a step, not for the run.
            handler(ev);
        });
    }

    es.onerror = () => {
        if (state.agentRun && TERMINAL.has(state.agentRun.status)) closeAgentStream();
    };
}

function setBusy(busy) {
    state.streaming = busy;
    $("messages").setAttribute("aria-busy", String(busy));
    $("send-btn").classList.toggle("streaming", busy);
    $("send-btn").querySelector(".send-icon").style.display = busy ? "none" : "block";
    $("send-btn").querySelector(".stop-icon").style.display = busy ? "block" : "none";
}

function ensureAbortController(getRunId = () => null, convId = null) {
    const controller = new AbortController();
    const targetConvId = convId ?? state.activeConvId;
    controller.signal.addEventListener("abort", () => {
        const runId = getRunId();
        const stopped = runId
            ? stopAgentRun(targetConvId, runId).catch(() => { })
            : Promise.resolve();
        stopped.finally(() => { if (state.streaming) finishRun(runId); });
    }, { once: true });
    state.abortController = controller;
    return controller;
}

// ── entry points ─────────────────────────────────────────────────────────────

export async function sendAgentMessage(text, model) {
    runFinished = false;
    currentPlan = null;
    usage = null;
    setBusy(true);
    ensureAbortController(() => state.agentRun?.id);
    const convId = state.activeConvId;
    try {
        const { runId } = await apiStartRun(convId, text, model);
        state.agentRun = { id: runId, status: "running" };
        appendMessage("user", text);
        scrollToBottom();
        attachAgentStream(runId, 0);
    } catch (err) {
        const hint = /404/.test(err.message)
            ? " — the server does not know this route yet; restart it so the new agent API is loaded."
            : "";
        say(`Could not start agent run: ${err.message}${hint}`);
        finishRun();
    }
}

/** Re-attach to a run after a reload or when opening its conversation. */
export async function restoreAgentContext(convId) {
    closeAgentStream();
    try {
        const data = await getAgentState(convId);
        state.agentRun = data.run;
        state.agentSeq = 0;
        currentPlan = data.run?.plan || null;
        usage = null;
        if (data.run && !TERMINAL.has(data.run.status)) {
            runFinished = false;
            setBusy(true);
            ensureAbortController(() => data.run.id, convId);
            attachAgentStream(data.run.id, 0);
        }
    } catch (err) {
        console.warn("Could not restore agent state:", err.message);
    }
}
