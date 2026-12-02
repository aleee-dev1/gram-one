// Token-aware compaction for long agent runs.
//
// The loop has no fixed turn/call limit any more: it stops when the model is
// done, three calls fail in a row, or the context window runs out. Compaction
// is the context-window brake. It keeps the newest messages, drops whole
// assistant(tool_calls)+tool-result blocks from the front, and carries their
// content forward as a short digest. The goal and the operating instructions
// are re-injected so a compacted context still knows what it is doing.

// Provider token counts are authoritative, but a cheap estimate is needed to
// decide *which* messages to drop before the next call. ~4 chars/token is the
// same approximation used by RAG gating.
const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;
const DIGEST_LINE_CHARS = 160;
const MAX_DIGEST_CHARS = 8000;
const MAX_DIGEST_LINES = 24;
const MAX_TEXT_CHARS = 12000;

/** Tokens held back for the model's answer (never spent on the prompt). */
export const RESERVE_OUTPUT_TOKENS = 2048;
/** Used when the provider/model has no reported context length. */
export const DEFAULT_CONTEXT_TOKENS = 32768;

/** Estimate the prompt cost of an API message list. */
export function estimateTokens(messages) {
    let tokens = 0;
    for (const m of messages || []) {
        tokens += MESSAGE_OVERHEAD_TOKENS;
        tokens += Math.ceil(String(m.content || "").length / CHARS_PER_TOKEN);
        if (m.tool_calls?.length) {
            tokens += Math.ceil(JSON.stringify(m.tool_calls).length / CHARS_PER_TOKEN);
        }
        if (m.role === "tool") tokens += Math.ceil(String(m.tool_name || "").length / CHARS_PER_TOKEN);
    }
    return tokens;
}

/**
 * Prompt budget: reported context minus a reserved output buffer. For small
 * windows the reserve is capped at a quarter of the context so the prompt
 * never collapses to almost nothing.
 */
export function tokenBudget(contextLength) {
    const ctx = Number(contextLength) > 0 ? Number(contextLength) : DEFAULT_CONTEXT_TOKENS;
    const reserve = Math.min(RESERVE_OUTPUT_TOKENS, Math.max(256, Math.floor(ctx * 0.25)));
    return Math.max(512, ctx - reserve);
}

function snippet(value, max = DIGEST_LINE_CHARS) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function toolText(content) {
    try {
        const parsed = JSON.parse(content);
        return String(parsed.text ?? parsed.content ?? "");
    } catch { return String(content || ""); }
}

/** Group an assistant tool-call message with all of its tool results. */
function blocksOf(messages) {
    const blocks = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === "assistant" && m.tool_calls?.length) {
            const block = [m];
            let j = i + 1;
            while (j < messages.length && messages[j].role === "tool") block.push(messages[j++]);
            blocks.push(block);
            i = j - 1;
        } else {
            blocks.push([m]);
        }
    }
    return blocks;
}

function digestLine(m) {
    if (m.role === "tool") {
        return `- ${m.tool_name || "tool"}: ${snippet(toolText(m.content))}`;
    }
    if (m.tool_calls?.length) {
        const names = m.tool_calls.map(tc => tc.function?.name || "tool").join(", ");
        return `- ${names}: ${snippet(m.content)}`;
    }
    return `- ${m.role}: ${snippet(m.content)}`;
}

function buildDigest(dropped, priorDigest) {
    const lines = priorDigest ? String(priorDigest).split("\n").filter(Boolean) : [];
    for (const m of dropped) {
        const line = digestLine(m);
        if (line) lines.push(line);
    }
    return lines.slice(-MAX_DIGEST_LINES).join("\n").slice(-MAX_DIGEST_CHARS);
}

function reinjection(goal, digest) {
    const parts = [
        "<compaction_notice>",
        "Earlier turns were compacted to fit the context window. Continue the original request.",
        "Keep following the active system instructions; use tools only when needed and, " +
            "once the task is done, answer without calling any more tools.",
        "</compaction_notice>"
    ];
    if (goal) parts.push(`<original_request>\n${snippet(goal, 2000)}\n</original_request>`);
    if (digest) parts.push(`<earlier_work>\n${digest}\n</earlier_work>`);
    return { role: "user", content: parts.join("\n") };
}

/**
 * Fits `messages` into `budget` estimated tokens.
 *
 * `force` compensates for a provider reporting more prompt tokens than our
 * estimate: it drops at least one older block even when the local estimate
 * says the messages fit. `digest` carries earlier compactions forward.
 *
 * @returns {{messages: Array, digest: string, compacted: boolean}}
 */
export function compactMessages(messages, budget, { goal = "", digest = "", force = false } = {}) {
    const blocks = blocksOf((messages || []).map(m => ({ ...m })));
    const kept = [];
    let keptTokens = 0;
    let cut = null;

    for (let i = blocks.length - 1; i >= 0; i--) {
        const cost = estimateTokens(blocks[i]);
        // Keep at least the newest block; never orphan a tool result.
        if (kept.length && (keptTokens + cost > budget || (force && i === blocks.length - 2))) {
            cut = i;
            break;
        }
        kept.unshift(...blocks[i]);
        keptTokens += cost;
    }

    const dropped = cut == null ? [] : blocks.slice(0, cut + 1).flat();
    let truncated = false;
    for (const m of kept) {
        if (typeof m.content !== "string" || m.content.length <= MAX_TEXT_CHARS) continue;
        m.content = m.role === "tool"
            ? JSON.stringify({ text: snippet(toolText(m.content), MAX_TEXT_CHARS), truncated: true })
            : snippet(m.content, MAX_TEXT_CHARS);
        truncated = true;
    }

    const nextDigest = dropped.length ? buildDigest(dropped, digest) : digest;
    if (!dropped.length && !truncated) return { messages, digest, compacted: false };
    return {
        messages: [reinjection(goal, nextDigest), ...kept],
        digest: nextDigest,
        compacted: true
    };
}
