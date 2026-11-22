import { embedText } from "../ai/embeddings.js";
import { cosine } from "../db/index.js";
import { getAllSearchableMessages } from "../db/messages.repo.js";
import { log } from "../logger.js";

// ── message search ───────────────────────────────────────────────────────────
// Keyword + semantic search over every user/assistant message. Each hit is
// scored: cosine similarity (0..1) when embeddings are available, plus a
// boost for exact keyword matches, so a message matching both ranks first.

const SEMANTIC_THRESHOLD = 0.4;
const KEYWORD_BOOST = 0.25;
const SNIPPET_LEN = 200;

export async function searchMessages(query, limit = 10) {
    const q = query.trim();
    if (!q) return [];

    const rows = await getAllSearchableMessages();
    if (!rows.length) return [];

    // Semantic scoring is best-effort: without a configured embedding model
    // the search degrades to keyword-only.
    let queryEmbedding = null;
    try {
        queryEmbedding = await embedText(q, { kind: "query" });
    } catch (err) {
        log.warn("search", `semantic search unavailable: ${err.message}`);
    }

    const lower = q.toLowerCase();
    const scored = [];

    for (const row of rows) {
        const keywordHit = row.content.toLowerCase().includes(lower);

        let semanticScore = 0;
        if (queryEmbedding && Array.isArray(row.embedding) && row.embedding.length === queryEmbedding.length) {
            semanticScore = Math.max(0, cosine(queryEmbedding, row.embedding));
        }

        if (!keywordHit && semanticScore < SEMANTIC_THRESHOLD) continue;

        scored.push({
            id: row.id,
            conversation_id: row.conversation_id,
            conversation_title: row.conversation_title || "New Conversation",
            role: row.role,
            snippet: makeSnippet(row.content, lower, queryEmbedding ? semanticScore : 0),
            created_at: row.created_at,
            score: semanticScore + (keywordHit ? KEYWORD_BOOST : 0)
        });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
}

// ~200-char window centred on the first keyword match, else the start of
// the content. Whitespace is collapsed for compact display.
function makeSnippet(content, lowerQuery, semanticScore) {
    let text = String(content).replace(/\s+/g, " ").trim();
    if (text.length <= SNIPPET_LEN) return text;

    const idx = lowerQuery ? text.toLowerCase().indexOf(lowerQuery) : -1;
    if (idx === -1) return text.slice(0, SNIPPET_LEN - 1) + "…";

    const start = Math.max(0, idx - Math.floor((SNIPPET_LEN - 1) / 2));
    const end = Math.min(text.length, start + SNIPPET_LEN - 1);
    return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}
