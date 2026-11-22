// Server-side tool-call approval gate.
//
// Legacy approval gate from the removed single-step chat flow. Kept for
// reference/future use: the agent loop handles approvals through its durable
// run state and /agent/approve instead.

import { isDeepStrictEqual } from "node:util";
import crypto from "node:crypto";

const APPROVAL_TTL_MS = 15 * 60 * 1000;
const DENIAL_SENTINEL = "User denied tool execution";

/** key: conversation id + NUL + tool call id */
const pending = new Map();

const keyOf = (convId, toolCallId) => `${convId}\u0000${toolCallId}`;

function parseArgs(value) {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return value; }
}

function isDenial(value) {
    const parsed = parseArgs(value);
    return !!parsed && typeof parsed === "object" && parsed.error === DENIAL_SENTINEL;
}

function purgeExpired(now = Date.now()) {
    for (const [key, entry] of pending) {
        if (entry.expiresAt <= now) pending.delete(key);
    }
}

/**
 * Register the tool calls a turn just emitted as awaiting a user decision.
 * Returns a one-time token that travels in the SSE `tool_calls` event to the
 * client that owns the stream — a plain HTTP caller with just the session
 * cookie cannot guess it.
 */
export function queueToolCalls(convId, toolCalls = []) {
    purgeExpired();
    const token = crypto.randomBytes(16).toString("hex");
    const expiresAt = Date.now() + APPROVAL_TTL_MS;
    let registered = false;
    for (const tc of toolCalls) {
        if (!tc?.id) continue;
        pending.set(keyOf(convId, tc.id), {
            name: tc.function?.name || "",
            args: tc.function?.arguments ?? "",
            expiresAt,
            token
        });
        registered = true;
    }
    return registered ? token : null;
}

/**
 * Consume a pending approval for one tool call.
 *
 * Returns { ok: true } when the call was emitted by the model and the caller
 * kept the proposed name/arguments (or sent the UI's denial sentinel). The
 * entry is consumed on first use — one decision per emitted call.
 */
export function consumeApproval(convId, toolCallId, name, args, token) {
    purgeExpired();
    const entry = pending.get(keyOf(convId, toolCallId));
    if (!entry) {
        return { ok: false, reason: "No pending tool call for this conversation." };
    }
    if (!token || token !== entry.token) {
        // Do not consume on a bad token — a guesser must not be able to burn
        // the real UI's approval.
        return { ok: false, reason: "Invalid approval token." };
    }
    pending.delete(keyOf(convId, toolCallId));

    if (entry.name !== name) {
        return { ok: false, reason: "Tool name does not match the pending call." };
    }
    if (!isDenial(args) && !isDeepStrictEqual(parseArgs(entry.args), parseArgs(args))) {
        return { ok: false, reason: "Tool arguments were changed after the call was emitted." };
    }
    return { ok: true };
}

/** Drop pending approvals when a conversation is deleted. */
export function clearPendingForConversation(convId) {
    const prefix = `${convId}\u0000`;
    for (const key of pending.keys()) {
        if (key.startsWith(prefix)) pending.delete(key);
    }
}

/** Diagnostic helper (tests / future UI indicator). */
export function pendingCount() {
    purgeExpired();
    return pending.size;
}
