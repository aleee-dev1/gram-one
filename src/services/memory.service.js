// Memory for the agent loop: STM (current chat), LTM-episodic (other chats in
// the same scope) and LTM-semantic (distilled facts). RAG is scoped: project
// chats only see other chats of their project, global chats only see other
// global chats.

import { embedText } from "../ai/embeddings.js";
import { streamChat } from "../ai/chat.js";
import { cosine } from "../db/index.js";
import {
    getConversationMemory,
    saveConversationMemory,
    listMemories,
    saveMemoryFact
} from "../db/memory.repo.js";
import { getRelevantScopeMessages, storeMessageEmbedding } from "../db/messages.repo.js";
import { log } from "../logger.js";

const STM_WINDOW = 24;
const LTM_TOP_K = 6;
const FACT_TOP_K = 4;
const SNIPPET_CHARS = 420;

export function scopeFor(conversation) {
    if (!conversation?.project_id) return { scope: "global", scopeKey: "0", projectId: null };
    return {
        scope: "project",
        scopeKey: String(conversation.project_id),
        projectId: conversation.project_id
    };
}

/** Safe trim: never cut into a tool result or orphan its assistant call. */
export function trimHistory(messages, max = STM_WINDOW) {
    if (!messages || messages.length <= max) return messages || [];
    let cut = messages.length - max;
    while (cut > 0 && messages[cut]?.role === "tool") cut--;
    // If an assistant tool_calls row starts just before the cut, keep it too.
    while (cut > 0 && messages[cut - 1]?.role === "assistant" && messages[cut - 1]?.tool_calls?.length) cut--;
    return messages.slice(cut);
}

function snippet(text) {
    const value = String(text || "").replace(/\s+/g, " ").trim();
    return value.length > SNIPPET_CHARS ? value.slice(0, SNIPPET_CHARS) + "…" : value;
}

async function collectText(messages, model, systemPrompt) {
    let text = "";
    for await (const chunk of streamChat(messages, model, systemPrompt, null, {})) {
        if (chunk?.type === "delta") text += chunk.content || "";
    }
    return text;
}

/**
 * Background STM compaction: summarize messages older than the STM window and
 * remember how far the summary reaches. Never blocks the current turn.
 */
export function maybeSummarize({ conv, history, model }) {
    void (async () => {
        try {
            const older = history.slice(0, Math.max(0, history.length - STM_WINDOW));
            if (older.length < 6) return;
            const lastOldId = [...older].reverse().find(m => m.id != null)?.id;
            if (lastOldId == null) return;
            const existing = await getConversationMemory(conv.id);
            if (existing?.up_to_message_id >= lastOldId) return;

            const transcript = older
                .filter(m => (m.role === "user" || m.role === "assistant") &&
                    (m.content?.trim() || m.tool_calls?.length))
                .map(m => `[${m.role}]: ${snippet(m.content || (m.tool_calls ? "(tool call)" : ""))}`)
                .join("\n");
            if (!transcript) return;

            const summary = await collectText(
                [{ role: "user", content: `Summarize the earlier part of this conversation for a future assistant.\n\n${transcript}` }],
                model,
                "Write a concise factual summary. Keep decisions, conclusions and concrete details; omit chit-chat."
            );
            if (summary.trim()) await saveConversationMemory(conv.id, summary.trim(), lastOldId);
        } catch (err) {
            log.warn("memory", `STM summary failed for chat ${conv.id}: ${err.message}`);
        }
    })();
}

async function relevantFacts(scope, queryEmbedding) {
    const facts = await listMemories(scope.scope, scope.scopeKey);
    if (!facts.length) return [];
    if (!queryEmbedding?.length) return facts.slice(0, FACT_TOP_K);

    const now = Date.now();
    return facts
        .map(f => {
            let score = 0;
            if (f.embedding?.length === queryEmbedding.length) {
                score = Math.max(0, cosine(queryEmbedding, f.embedding));
            }
            const ageDays = Math.max(0, (now - Number(f.created_at) * 1000) / 86_400_000);
            return { ...f, score: score * Math.exp(-ageDays / 30) };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, FACT_TOP_K);
}

/** Save a distilled fact to the active scope. */
export async function rememberFact({ conv, fact, embedding = null }) {
    const scope = scopeFor(conv);
    const content = String(fact || "").trim().slice(0, 1200);
    if (!content) return null;
    const vector = embedding?.length ? embedding : await embedText(content).catch(() => null);
    return saveMemoryFact({
        scope: scope.scope,
        scopeKey: scope.scopeKey,
        content,
        embedding: vector,
        sourceConversationId: conv.id
    });
}

/**
 * Build the RAG tail for this run and make sure the current user message has
 * an embedding so future chats can find it.
 */
export async function buildMemoryContext({ conv, goal, history, queryEmbedding, model }) {
    const scope = scopeFor(conv);

    // Store the goal message's embedding using the query vector we already
    // computed — one embedding call per user message, no extra latency.
    const goalRow = [...history].reverse().find(m =>
        m.role === "user" && String(m.content).trim() === String(goal).trim()
    );
    if (goalRow && !goalRow.embedding) {
        void storeMessageEmbedding(goalRow.id, conv.id, "user", goalRow.content, queryEmbedding).catch(err =>
            log.warn("memory", `could not embed message ${goalRow.id}: ${err.message}`)
        );
    }

    maybeSummarize({ conv, history, model });

    const [summary, episodic, facts] = await Promise.all([
        getConversationMemory(conv.id).catch(() => null),
        getRelevantScopeMessages(conv.id, scope.projectId, queryEmbedding, LTM_TOP_K).catch(() => []),
        relevantFacts(scope, queryEmbedding).catch(() => [])
    ]);

    const parts = [];
    if (summary?.summary) {
        parts.push(`<conversation_summary>\n${summary.summary}\n</conversation_summary>`);
    }
    if (episodic.length) {
        parts.push(`<relevant_chats scope="${scope.scope}">\n` + episodic.map(r =>
            `- [${r.title || "Chat ${r.conversation_id}"}] ${r.role}: ${snippet(r.content)}`
        ).join("\n") + "\n</relevant_chats>");
    }
    if (facts.length) {
        parts.push(`<remembered_facts>\n` + facts.map(f => `- ${snippet(f.content)}`).join("\n") + "\n</remembered_facts>");
    }
    return parts.length ? `<relevant_memory>\n${parts.join("\n\n")}\n</relevant_memory>` : "";
}

/** Append retrieved context to the LAST user message, preserving tool order. */
export function injectMemoryTail(messages, tail) {
    if (!tail) return messages;
    const copy = messages.map(m => ({ ...m }));
    for (let i = copy.length - 1; i >= 0; i--) {
        if (copy[i].role === "user") {
            copy[i].content = `${copy[i].content || ""}\n\n${tail}`;
            return copy;
        }
    }
    return copy;
}
