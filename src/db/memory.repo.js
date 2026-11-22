// Durable memory state: STM summaries and LTM facts.

import { all, get, run } from "./index.js";

export async function getConversationMemory(conversationId) {
    return get(
        "SELECT conversation_id, summary, up_to_message_id, updated_at FROM conversation_memories WHERE conversation_id = ?",
        [conversationId]
    );
}

export async function saveConversationMemory(conversationId, summary, upToMessageId = null) {
    await run(
        `INSERT INTO conversation_memories (conversation_id, summary, up_to_message_id, updated_at)
         VALUES (?, ?, ?, unixepoch())
         ON CONFLICT(conversation_id) DO UPDATE SET
             summary = excluded.summary,
             up_to_message_id = excluded.up_to_message_id,
             updated_at = unixepoch()`,
        [conversationId, summary, upToMessageId]
    );
}

export async function saveMemoryFact({ scope, scopeKey, content, embedding = null, sourceConversationId = null }) {
    const result = await run(
        `INSERT INTO memories (scope, scope_key, content, embedding, source_conversation_id)
         VALUES (?, ?, ?, ?, ?)`,
        [scope, String(scopeKey), content, embedding ? JSON.stringify(embedding) : null, sourceConversationId]
    );
    return result.lastID;
}

export async function listMemories(scope, scopeKey) {
    const rows = await all(
        `SELECT id, scope, scope_key, content, embedding, source_conversation_id, created_at
         FROM memories WHERE scope = ? AND scope_key = ? ORDER BY id DESC`,
        [scope, String(scopeKey)]
    );
    return rows.map(r => {
        if (r.embedding) r.embedding = JSON.parse(r.embedding);
        return r;
    });
}
