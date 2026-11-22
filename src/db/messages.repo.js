import { all, get, getMessagesCollection, run } from "./index.js";
import { log } from "../logger.js";

export async function getMessages(convId) {
    const rows = await all(
        `SELECT id, role, content, tool_calls, tool_call_id, tool_name, prompt_tokens, completion_tokens, embedding, created_at
         FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC`,
        [convId]
    );
    return rows.map(r => {
        if (r.tool_calls) r.tool_calls = JSON.parse(r.tool_calls);
        if (r.embedding) r.embedding = JSON.parse(r.embedding);
        return r;
    });
}

async function messageMetadata(convId, role) {
    const conv = await get("SELECT project_id FROM conversations WHERE id = ?", [convId]);
    return {
        conversation_id: Number(convId),
        role,
        created_at: Date.now(),
        project_id: Number(conv?.project_id || 0)
    };
}

export async function saveMessage(convId, role, content, promptTokens, completionTokens, extra = {}) {
    const tool_calls = extra.tool_calls ? JSON.stringify(extra.tool_calls) : null;
    const embedding = extra.embedding ? JSON.stringify(extra.embedding) : null;
    const result = await run(
        `INSERT INTO messages (conversation_id, role, content, tool_calls, tool_call_id, tool_name, prompt_tokens, completion_tokens, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [convId, role, content || "", tool_calls, extra.tool_call_id || null, extra.tool_name || null,
            promptTokens || 0, completionTokens || 0, embedding]
    );
    await run("UPDATE conversations SET updated_at = unixepoch() WHERE id = ?", [convId]);

    const collection = getMessagesCollection();
    if (extra.embedding && collection) {
        try {
            await collection.add({
                ids: [result.lastID.toString()],
                embeddings: [extra.embedding],
                metadatas: [await messageMetadata(convId, role)],
                documents: [content || ""]
            });
        } catch (e) {
            log.error("chroma", `Chroma DB add error: ${e.message}`);
        }
    }

    return result.lastID;
}

/** Attach a computed embedding to a message that was saved without one. */
export async function storeMessageEmbedding(messageId, convId, role, content, embedding) {
    if (!messageId || !embedding?.length) return false;
    await run("UPDATE messages SET embedding = ? WHERE id = ?", [JSON.stringify(embedding), messageId]);
    const collection = getMessagesCollection();
    if (collection) {
        try {
            await collection.upsert({
                ids: [String(messageId)],
                embeddings: [embedding],
                metadatas: [await messageMetadata(convId, role)],
                documents: [content || ""]
            });
        } catch (e) {
            log.warn("chroma", `Chroma upsert failed for message ${messageId}: ${e.message}`);
        }
    }
    return true;
}

// ── global search ────────────────────────────────────────────────────────────

// All user/assistant messages joined with their conversation title — the
// dataset the keyword/semantic message search runs over.
export async function getAllSearchableMessages() {
    const rows = await all(
        `SELECT m.id, m.conversation_id, m.role, m.content, m.embedding, m.created_at,
                c.title AS conversation_title
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE m.role IN ('user', 'assistant')
         ORDER BY m.created_at DESC, m.id DESC`
    );
    return rows.map(r => {
        if (r.embedding) r.embedding = JSON.parse(r.embedding);
        return r;
    });
}

// ── RAG: messages ─────────────────────────────────────────────────────────────

export async function getRelevantMessages(convId, queryEmbedding, topK = 5, recentK = 3) {
    const recentRows = await all(
        `SELECT id FROM messages 
         WHERE conversation_id = ? AND role IN ('user', 'assistant') 
         ORDER BY created_at DESC, id DESC LIMIT ?`,
        [convId, recentK]
    );
    const recentIds = new Set(recentRows.map(r => r.id.toString()));

    let topSimilar = [];
    const collection = getMessagesCollection();
    if (collection) {
        try {
            const results = await collection.query({
                queryEmbeddings: [queryEmbedding],
                nResults: topK + recentK,
                where: {
                    "$and": [
                        { "conversation_id": { "$eq": Number(convId) } },
                        { "role": { "$in": ["user", "assistant"] } }
                    ]
                }
            });
            if (results.ids && results.ids[0]) {
                const ids = results.ids[0];
                const metadatas = results.metadatas[0];
                const documents = results.documents[0];

                for (let i = 0; i < ids.length; i++) {
                    if (!recentIds.has(ids[i])) {
                        topSimilar.push({
                            id: parseInt(ids[i]),
                            role: metadatas[i].role,
                            content: documents[i]
                        });
                        if (topSimilar.length >= topK) break;
                    }
                }
            }
        } catch (e) {
            log.error("chroma", `Chroma query error: ${e.message}`);
        }
    }
    return topSimilar;
}

/**
 * Relevant messages from OTHER chats in the same scope. Project chats only see
 * other chats of their project; global chats only see other global chats.
 * Chroma proposes candidates, but SQLite re-checks the scope before anything
 * is returned — vector metadata alone is never trusted for isolation.
 */
export async function getRelevantScopeMessages(convId, projectId, queryEmbedding, topK = 6) {
    const collection = getMessagesCollection();
    if (!collection || !queryEmbedding?.length) return [];
    try {
        const results = await collection.query({
            queryEmbeddings: [queryEmbedding],
            nResults: Math.max(40, topK * 8),
            where: { role: { "$in": ["user", "assistant"] } }
        });
        const ids = results.ids?.[0] || [];
        if (!ids.length) return [];
        const distances = results.distances?.[0] || [];
        const numericIds = ids.map(id => Number(id)).filter(Number.isFinite);
        if (!numericIds.length) return [];
        const placeholders = numericIds.map(() => "?").join(", ");
        const rows = await all(
            `SELECT m.id, m.role, m.content, m.conversation_id, m.created_at, c.title, c.project_id
             FROM messages m JOIN conversations c ON c.id = m.conversation_id
             WHERE m.id IN (${placeholders}) AND m.role IN ('user', 'assistant')`,
            numericIds
        );
        const inScope = rows.filter(r => {
            if (Number(r.conversation_id) === Number(convId)) return false;
            return projectId == null ? r.project_id == null : Number(r.project_id) === Number(projectId);
        });
        const seen = new Set();
        return inScope
            .map(r => {
                const index = ids.indexOf(String(r.id));
                const distance = index >= 0 ? distances[index] : null;
                return {
                    ...r,
                    score: Number.isFinite(distance) ? 1 / (1 + Math.max(0, distance)) : 0
                };
            })
            .sort((a, b) => b.score - a.score || b.created_at - a.created_at)
            .filter(r => {
                const key = `${r.conversation_id}:${r.role}:${String(r.content).slice(0, 120)}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return !!r.content?.trim();
            })
            .slice(0, topK);
    } catch (e) {
        log.warn("chroma", `Chroma scoped query failed: ${e.message}`);
        return [];
    }
}
