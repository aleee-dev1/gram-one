import { all } from "../db/index.js";
import { getEnabledMcpServers } from "../db/mcp.repo.js";
import { getStickyToolNames, addStickyToolNames } from "../db/conversations.repo.js";
import { log } from "../logger.js";

// ── in-memory MCP tool cache (plan §2) ───────────────────────────────────────
// All enabled mcp_tools rows, with embeddings held as L2-normalized
// Float32Arrays so ranking is a plain dot product. Rebuilt into a fresh Map
// and swapped atomically on every refresh — readers never see a half-built
// cache. Refreshed on: MCP server add/remove, enable/disable, (re)connect,
// tool list change (re-index) and embedding model/dimension change.

// Similarity floor used to prefer only genuinely relevant tools. It is a
// *preference*, not a gate: `rankToolsByEmbedding` always falls back to the
// best-scoring tools when nothing clears it, so a project chat is never left
// with no tools to call (which makes the model emit tool calls as plain text).
const RANK_THRESHOLD = 0.35;   // codestral-embed scores cluster around 0.2-0.6
const RANK_FLOOR = 3;          // minimum tools offered even for weak matches
const RANK_TOP_K = 5;

/**
 * Recursively serializes an object with sorted keys so identical tool
 * definitions always produce identical JSON bytes — required for
 * provider-side prefix caching of the tool block.
 */
export function stableStringify(value) {
    if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
    if (value && typeof value === "object") {
        return "{" + Object.keys(value).sort()
            .map(k => JSON.stringify(k) + ":" + stableStringify(value[k]))
            .join(",") + "}";
    }
    return JSON.stringify(value);
}

/** L2-normalizes a numeric vector into a Float32Array. */
export function l2normalize(vec) {
    const out = new Float32Array(vec.length);
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (norm === 0) return out;
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
    return out;
}

// { version, tools: Map<key, {key, serverName, toolName, description, parameters, vec}>, dims }
let cache = { version: 0, tools: new Map(), dims: null };
let initialized = false;   // set once a refresh succeeded (even if empty)
let refreshPromise = null;

async function buildCache() {
    const [enabledServers, rows] = await Promise.all([
        getEnabledMcpServers(),
        all("SELECT server_name, tool_name, description, parameters, embedding FROM mcp_tools")
    ]);

    const enabled = new Set(enabledServers);
    const tools = new Map();
    let dims = null;

    for (const r of rows) {
        if (!enabled.has(r.server_name)) continue;

        let parameters;
        try {
            parameters = JSON.parse(r.parameters);
        } catch {
            parameters = { type: "object", properties: {} };
        }
        // Round-trip through stableStringify so the in-memory object has
        // sorted key insertion order → JSON.stringify of the request body
        // (and therefore the tool block bytes) is deterministic per tool.
        parameters = JSON.parse(stableStringify(parameters));

        const key = `${r.server_name}__${r.tool_name}`;
        let vec = null;
        try {
            const raw = JSON.parse(r.embedding);
            if (Array.isArray(raw) && raw.length) {
                vec = l2normalize(raw);
                dims ??= raw.length;
            }
        } catch { /* tool without (valid) embedding: rankable never, sendable always */ }

        tools.set(key, {
            key,
            serverName: r.server_name,
            toolName: r.tool_name,
            description: r.description || "",
            parameters,
            vec
        });
    }

    cache = { version: cache.version + 1, tools, dims };
    return cache;
}

/**
 * Rebuilds the tool cache from the DB and swaps it in atomically.
 * Serializes concurrent refreshes and never rejects — a failed rebuild keeps
 * the previous cache and is only logged.
 */
export function refreshToolCache(reason = "manual") {
    refreshPromise ??= buildCache()
        .then(c => {
            initialized = true;
            log.detail("mcp", `tool cache v${c.version} rebuilt (${c.tools.size} tools, ${reason})`);
            return c;
        })
        .catch(err => {
            log.error("mcp", `tool cache refresh failed (${reason}): ${err.message}`);
        })
        .finally(() => { refreshPromise = null; });
    return refreshPromise;
}

function toApiTool(t) {
    // Fixed key order — part of the deterministic tool-block contract.
    return {
        type: "function",
        function: {
            name: t.key,
            description: t.description,
            parameters: t.parameters
        }
    };
}

/** All enabled tools as API tool objects, sorted by full name. */
export function listEnabledTools() {
    return [...cache.tools.values()]
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(toApiTool);
}

/**
 * Returns the enabled tool list from the in-memory cache, building it once
 * if this is the first call after boot.
 */
export async function getToolsCached() {
    if (!initialized) await refreshToolCache("cold start");
    return listEnabledTools();
}

/**
 * Ranks enabled tools against a query embedding via dot product over
 * L2-normalized vectors (plan §2). Returns full tool objects, top-K first.
 */
export function rankToolsByEmbedding(queryEmbedding, topK = RANK_TOP_K) {
    if (!queryEmbedding?.length) return [];
    const q = l2normalize(queryEmbedding);

    const scored = [];
    for (const t of cache.tools.values()) {
        // Skip tools without embeddings or with stale (mismatched-dimension)
        // vectors left by a previous embedding model.
        if (!t.vec || t.vec.length !== q.length) continue;
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * t.vec[i];
        scored.push({ key: t.key, score: dot });
    }
    scored.sort((a, b) => b.score - a.score);

    // Ranking details go to server.log only.
    log.detail("mcp", `\nTool ranking:\n${scored.slice(0, 20).map(s => `${s.score.toFixed(2)}  ${s.key}`).join("\n")}`);

    // Prefer relevant tools, but never let the absolute threshold produce an
    // empty set — without any `tools` in the request the model can't emit a
    // structured tool call and falls back to printing e.g. <function=...> as
    // ordinary text. If too few tools clear the floor, offer the best matches
    // instead so tool calling keeps working.
    const passing = scored.filter(s => s.score >= RANK_THRESHOLD);
    const pool = passing.length >= RANK_FLOOR ? passing : scored;
    const chosen = new Set(pool.slice(0, topK).map(s => s.key));
    return listEnabledTools().filter(t => chosen.has(t.function.name));
}

// ── sticky per-conversation tool set (plan §2) ───────────────────────────────
// Append-only Set<toolName> per conversation, kept in memory AND persisted
// (conversation_tools table) so it survives restarts. Each turn:
//   set ∪= newTopK ∪ toolsAlreadyCalledInThisConversation — never shrinks
// mid-conversation, which keeps the serialized tool block stable between
// turns (byte-identical unless a new tool joins) for prefix caching.

function collectCalledToolNames(priorMessages) {
    const called = [];
    for (const m of priorMessages) {
        if (m.tool_calls) {
            for (const tc of m.tool_calls) {
                if (tc.function?.name) called.push(tc.function.name);
            }
        }
        if (m.tool_name) called.push(m.tool_name);
    }
    return called;
}

/**
 * Picks the tools to send this turn:
 *   sticky set ∪ top-K ranking ∪ tools already called in this conversation,
 * filtered down to tools that still exist (stale names from removed/disabled
 * servers are never sent — but also never removed from the persisted set).
 *
 * @param {number[]|null} queryEmbedding - null when the embed was skipped
 * @param {number} convId
 * @param {Array} priorMessages - history read this turn (for called tools)
 * @returns {Promise<Array>} API tool objects sorted by name
 */
export async function rankStickyTools(queryEmbedding, convId, priorMessages) {
    // getToolsCached builds the cache on first use, so ranking is safe to call
    // as the sole entry point for a turn's tools (no separate warm-up needed).
    const all = await getToolsCached();
    const byName = new Map(all.map(t => [t.function.name, t]));
    const exists = name => byName.has(name);

    // 1) persisted sticky set (filtered to tools that still exist)
    const stickyNames = await getStickyToolNames(convId);
    const sticky = new Set(stickyNames);
    const union = new Set();
    for (const name of stickyNames) {
        if (exists(name)) union.add(name);
    }

    // 2) top-K from the dot product (skipped when no query embedding)
    if (queryEmbedding) {
        for (const t of rankToolsByEmbedding(queryEmbedding, RANK_TOP_K)) {
            union.add(t.function.name);
        }
    } else {
        // Embeddings are a ranking aid, not a capability gate. If the
        // embedding backend is down, still expose tools so the model can use
        // structured tool calls instead of emitting them as plain text.
        for (const t of all.slice(0, RANK_TOP_K)) union.add(t.function.name);
    }

    // 3) tools already called in this conversation
    for (const name of collectCalledToolNames(priorMessages)) {
        if (exists(name)) union.add(name);
    }

    // Persist new additions without blocking the turn (fire-and-forget).
    const fresh = [...union].filter(name => !sticky.has(name));
    if (fresh.length) {
        addStickyToolNames(convId, fresh).catch(err =>
            log.warn("mcp", `sticky tool persist failed for conv ${convId}: ${err.message}`));
    }

    return all.filter(t => union.has(t.function.name));
}
