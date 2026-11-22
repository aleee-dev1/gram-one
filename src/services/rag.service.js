import { getRelevantMessages } from "../db/messages.repo.js";

// RAG is skipped for short histories: retrieval rarely adds context the
// recent window doesn't already contain, and skipping it keeps
// total_pre_model under the 50 ms budget (plan §3). Override with
// RAG_MIN_TOKENS env var if needed.
const RAG_MIN_TOKENS = Number(process.env.RAG_MIN_TOKENS) || 6000;

// Trivial follow-ups ("ok", "continue", …) never gain from retrieval.
const TRIVIAL_MESSAGE_RE = /^(ok|okay|k|yes|no|yep|nope|thanks|thank you|ty|continue|go on|go ahead|next|done|sure|cool|nice)[.!,]?$/i;

/**
 * Decides whether RAG retrieval should run this turn.
 *
 * NOTE: getRelevantMessages is scoped to the current conversation (Chroma
 * `where` filter on conversation_id), which is what makes the token
 * threshold a valid skip condition. If it ever searches across
 * conversations, RAG must always run instead of consulting this check.
 */
export function shouldRag(priorMessages, message) {
    if (!message?.trim()) return false;

    const trimmed = message.trim();
    if (trimmed.split(/\s+/).length < 3) return false;      // < 3 words
    if (TRIVIAL_MESSAGE_RE.test(trimmed)) return false;     // "ok", "continue", …

    // Estimated history size (~4 chars/token).
    const estTokens = priorMessages.reduce(
        (sum, m) => sum + Math.ceil((m.content || "").length / 4), 0);

    return estTokens >= RAG_MIN_TOKENS;
}

/**
 * Builds the RAG context block from relevant past messages in the same
 * conversation, using an already-computed query embedding.
 *
 * @returns {Promise<string>} formatted context ("" when nothing found)
 */
export async function getRagContext(convId, queryEmbedding) {
    if (!queryEmbedding) return "";

    const relevantMessages = await getRelevantMessages(convId, queryEmbedding);
    if (!relevantMessages.length) return "";

    return "Relevant conversation context:\n" +
        relevantMessages.map(r => `[${r.role}]: ${r.content}`).join("\n");
}
