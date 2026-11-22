import sqlite3 from "sqlite3";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { ChromaClient } from "chromadb";
import { log } from "../logger.js";
import { getPort } from "../config.js";

const chromaClient = new ChromaClient({ host: "localhost", port: getPort("chroma") });
let messagesCollection;

// The app computes embeddings itself and always passes them explicitly
// (add/query/upsert all include `embeddings` / `queryEmbeddings`). Providing a
// no-op embedding function stops the SDK from falling back to its
// DefaultEmbeddingFunction, which requires @chroma-core/default-embed and
// prints a warning when it is missing. `generate` is never called; if it ever
// is, fail loudly instead of silently producing garbage vectors.
const appManagedEmbeddingFunction = {
    name: "app-managed",
    getConfig: () => ({}),
    validateConfig: () => { },
    generate: async () => {
        throw new Error("Embeddings are managed by the app — pass `embeddings`/`queryEmbeddings` explicitly.");
    }
};

// ChromaDB SDK quirk: collections created before the app supplied its own
// embedding function have `embedding_function: { name: "default" }` stored
// server-side. Whenever the SDK deserializes such a collection's schema it
// tries to load @chroma-core/default-embed and console.warns when the package
// is missing — even though we always pass `embeddings`/`queryEmbeddings`
// explicitly and the embedding function is never actually used. Silence
// exactly that one warning around collection creation.
async function getOrCreateCollectionQuietly(options) {
    const originalWarn = console.warn;
    console.warn = (msg, ...rest) => {
        if (typeof msg === "string" && msg.includes("DefaultEmbeddingFunction")) return;
        originalWarn.call(console, msg, ...rest);
    };
    try {
        return await chromaClient.getOrCreateCollection(options);
    } finally {
        console.warn = originalWarn;
    }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = process.env.DB_PATH || path.join(__dirname, "../../data/main.db");
export const DATA_DIR = path.dirname(DB_PATH);
fs.mkdirSync(DATA_DIR, { recursive: true });

// Master switch + one entry per Usage dashboard card. Seeded on init with
// every collector enabled; the UI can toggle them individually afterwards.
export const USAGE_METRICS = [
    "master", "uptime", "llm_tokens", "embedding_tokens", "activity",
    "tools", "storage", "app_status"
];

let db;

let initPromise = null;

async function waitForChroma(maxAttempts = 30, delayMs = 1000) {
    for (let i = 0; i < maxAttempts; i++) {
        try {
            await chromaClient.heartbeat();
            return true;
        } catch {
            await new Promise(r => setTimeout(r, delayMs));
        }
    }
    throw new Error("ChromaDB not ready after " + maxAttempts + " attempts");
}

export async function initDb() {
    if (db) return db;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        // Open SQLite first so we can read the embedding config before
        // picking which Chroma collection to use (its name is dimension-aware).
        await new Promise((resolve, reject) => {
            db = new sqlite3.Database(DB_PATH, err => {
                if (err) return reject(err);
                db.serialize(() => {
                    db.run("PRAGMA journal_mode = WAL");
                    db.run("PRAGMA foreign_keys = ON");

                    db.run(`
                        CREATE TABLE IF NOT EXISTS profiles (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            name TEXT NOT NULL,
                            system_prompt TEXT NOT NULL,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    db.run(`
                        CREATE TABLE IF NOT EXISTS projects (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            name TEXT NOT NULL,
                            path TEXT NOT NULL UNIQUE,
                            instructions TEXT,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    db.run(`
                        CREATE TABLE IF NOT EXISTS conversations (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            title TEXT NOT NULL DEFAULT 'New Conversation',
                            profile_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
                            project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    db.run(`CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id)`);

                    // Migration: add project_id column to existing conversations table (without REFERENCES in ALTER TABLE)
                    db.run("ALTER TABLE conversations ADD COLUMN project_id INTEGER", () => {});

                    // Per-chat mode for project chats: 0 = assistant (current
                    // single-step flow), 1 = agent (server-side plan/step loop).
                    db.run("ALTER TABLE conversations ADD COLUMN agent_mode INTEGER NOT NULL DEFAULT 0", () => {});

                    // Migration: custom per-project instructions (edit-project modal)
                    db.run("ALTER TABLE projects ADD COLUMN instructions TEXT", () => {});

                    db.run("ALTER TABLE conversations DROP COLUMN mcp_servers", () => {});

                    db.run(`
                        CREATE TABLE IF NOT EXISTS messages (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                            role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool')),
                            content TEXT NOT NULL,
                            tool_calls TEXT,
                            tool_call_id TEXT,
                            tool_name TEXT,
                            prompt_tokens INTEGER NOT NULL DEFAULT 0,
                            completion_tokens INTEGER NOT NULL DEFAULT 0,
                            embedding TEXT,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    db.run(`CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id)`);

                    // Memory: a rolling summary of the older part of each chat
                    // (STM compaction) and distilled facts scoped to a project
                    // or to global chats (LTM-semantic).
                    db.run(`
                        CREATE TABLE IF NOT EXISTS conversation_memories (
                            conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
                            summary TEXT NOT NULL,
                            up_to_message_id INTEGER,
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);
                    db.run(`
                        CREATE TABLE IF NOT EXISTS memories (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            scope TEXT NOT NULL CHECK(scope IN ('project', 'global')),
                            scope_key TEXT NOT NULL,
                            content TEXT NOT NULL,
                            embedding TEXT,
                            source_conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);
                    db.run(`CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_key)`);

                    db.run(`
                        CREATE TABLE IF NOT EXISTS mcp_servers_meta (
                            server_name TEXT PRIMARY KEY,
                            shasum TEXT,
                            enabled INTEGER DEFAULT 1
                        )
                    `);

                    db.run("ALTER TABLE mcp_servers_meta ADD COLUMN enabled INTEGER DEFAULT 1", () => {});
                    // Comma-separated env var NAMES a server may access at
                    // spawn time (values always come from process.env).
                    db.run("ALTER TABLE mcp_servers_meta ADD COLUMN allowed_env TEXT", () => {});

                    db.run(`
                        CREATE TABLE IF NOT EXISTS custom_mcp_servers (
                            id TEXT PRIMARY KEY,
                            name TEXT NOT NULL,
                            type TEXT NOT NULL,
                            command TEXT,
                            args TEXT,
                            url TEXT,
                            auth_env TEXT,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    // Name (not value) of the env var holding the auth token
                    // for URL (HTTP / SSE) servers. Values are never stored —
                    // they are read from process.env at connect time.
                    db.run("ALTER TABLE custom_mcp_servers ADD COLUMN auth_env TEXT", () => {});

                    db.run(`
                        CREATE TABLE IF NOT EXISTS mcp_tools (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            server_name TEXT,
                            tool_name TEXT,
                            description TEXT,
                            parameters TEXT,
                            embedding TEXT,
                            UNIQUE(server_name, tool_name)
                        )
                    `);

                    // Sticky per-conversation tool set (append-only). Persists
                    // which tools were relevant/called so the serialized tool
                    // block stays byte-identical between turns (prefix
                    // caching) across server restarts.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS conversation_tools (
                            conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                            tool_name TEXT NOT NULL,
                            PRIMARY KEY (conversation_id, tool_name)
                        )
                    `);

                    // Persistent per-tool auto-execution permissions. Exactly one
                    // row per fully-qualified tool name — the row's scope is the
                    // level at which that tool may run without confirmation:
                    //   chat    → scope_key = conversation id, or "tmp_<uuid>"
                    //             for a new chat that has not been created yet
                    //   project → scope_key = project id
                    //   global  → scope_key = "0"
                    // No row means "confirm every time" (the default).
                    db.run(`
                        CREATE TABLE IF NOT EXISTS tool_permissions (
                            tool_name   TEXT NOT NULL,
                            scope       TEXT NOT NULL CHECK(scope IN ('chat', 'project', 'global')),
                            scope_key   TEXT NOT NULL,
                            project_id  INTEGER,
                            created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
                            PRIMARY KEY (tool_name, scope, scope_key)
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_tool_permissions_scope ON tool_permissions(scope, scope_key)");
                    // A tool may have at most one grant. Older versions wrote
                    // one row per scope without enforcing it, so repair those
                    // rows before adding the constraint that prevents it.
                    db.run(`DELETE FROM tool_permissions WHERE rowid NOT IN
                            (SELECT MIN(rowid) FROM tool_permissions GROUP BY tool_name)`);
                    db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_permissions_tool ON tool_permissions(tool_name)");

                    // Durable agent runs. A run outlives the HTTP request that
                    // started it and any page reload: its state lives here, and
                    // its event log is replayable by the SSE stream so the UI
                    // can re-attach after a reload. terminal statuses:
                    // done | error | stopped; paused statuses:
                    // awaiting_approval | awaiting_input.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS agent_runs (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                            status TEXT NOT NULL CHECK(status IN ('running','awaiting_approval','awaiting_input','done','error','stopped')),
                            model TEXT,
                            goal TEXT,
                            plan_json TEXT,
                            step_index INTEGER NOT NULL DEFAULT 0,
                            pending_json TEXT,
                            error TEXT,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_agent_runs_conv ON agent_runs(conversation_id, id)");
                    db.run(`
                        CREATE TABLE IF NOT EXISTS agent_events (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
                            seq INTEGER NOT NULL,
                            type TEXT NOT NULL,
                            payload TEXT NOT NULL,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                            UNIQUE(run_id, seq)
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_agent_events_run ON agent_events(run_id, seq)");

                    // Auth: the per-run bootstrap token (kind='bootstrap',
                    // replaced on every server start) and browser session
                    // tokens (kind='session', created when the bootstrap URL
                    // is opened). Timestamps in ms.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS auth_tokens (
                            token TEXT PRIMARY KEY,
                            kind TEXT NOT NULL CHECK (kind IN ('bootstrap', 'session')),
                            created_at INTEGER NOT NULL,
                            expires_at INTEGER NOT NULL
                        )
                    `);

                    db.run(`
                        CREATE TABLE IF NOT EXISTS config (
                            id INTEGER PRIMARY KEY CHECK (id = 1),
                            base_url TEXT NOT NULL,
                            rate_limit INTEGER DEFAULT 0,
                            tavily_api_key_env TEXT,
                            exa_api_key_env TEXT,
                            you_api_key_env TEXT
                        )
                    `);

                    // Seed the single config row BEFORE the backfill UPDATEs
                    // below — otherwise those UPDATEs run against an empty
                    // table on a fresh DB and leave the env-name columns NULL.
                    db.run("INSERT OR IGNORE INTO config (id, base_url) VALUES (1, 'https://api.mistral.ai')");

                    // API keys are never stored — the config holds only the
                    // *names* of the env vars that hold them, resolved from
                    // process.env at call time. Drop legacy plaintext key
                    // columns and the retired DDG/SearxNG search-engine
                    // settings (web search now uses Tavily → Exa → You).
                    db.run("ALTER TABLE config DROP COLUMN api_key", () => {});
                    db.run("ALTER TABLE config DROP COLUMN tavily_api_key", () => {});
                    db.run("ALTER TABLE config DROP COLUMN search_engine", () => {});
                    db.run("ALTER TABLE config DROP COLUMN searxng_base_url", () => {});
                    db.run("ALTER TABLE config DROP COLUMN searxng_port", () => {});
                    db.run("ALTER TABLE config ADD COLUMN rate_limit INTEGER DEFAULT 0", () => {});
                    db.run("ALTER TABLE config ADD COLUMN tavily_api_key_env TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN exa_api_key_env TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN you_api_key_env TEXT", () => {});
                    db.run("UPDATE config SET tavily_api_key_env = 'TAVILY_API_KEY' WHERE tavily_api_key_env IS NULL", () => {});
                    db.run("UPDATE config SET exa_api_key_env = 'EXA_API_KEY' WHERE exa_api_key_env IS NULL", () => {});
                    db.run("UPDATE config SET you_api_key_env = 'YOU_API_KEY' WHERE you_api_key_env IS NULL", () => {});

                    // Embedding settings
                    db.run("ALTER TABLE config ADD COLUMN embedding_mode TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_model TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_provider_id INTEGER", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_llama_command TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_llama_model_path TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_port TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN embedding_dims INTEGER", () => {});
                    // Model (identifier) + dims the stored embeddings were last
                    // (re)indexed with — used to detect "model changed" in the UI.
                    db.run("ALTER TABLE config ADD COLUMN indexed_with_model TEXT", () => {});
                    db.run("ALTER TABLE config ADD COLUMN indexed_with_dims INTEGER", () => {});

                    // Providers table for multiple OpenAI-compatible providers
                    db.run(`
                        CREATE TABLE IF NOT EXISTS providers (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            name TEXT NOT NULL UNIQUE,
                            base_url TEXT NOT NULL,
                            api_key_env TEXT NOT NULL,
                            created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    // Provider models table (context_length from the provider
                    // API when reported, null otherwise)
                    db.run(`
                        CREATE TABLE IF NOT EXISTS provider_models (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            provider_id INTEGER NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
                            model_id TEXT NOT NULL,
                            enabled INTEGER NOT NULL DEFAULT 1,
                            context_length INTEGER,
                            UNIQUE(provider_id, model_id)
                        )
                    `);
                    db.run("ALTER TABLE provider_models ADD COLUMN context_length INTEGER", () => {});

                    // Multi-model fallback toggle on the config row
                    db.run("ALTER TABLE config ADD COLUMN model_multi INTEGER DEFAULT 0", () => {});

                    // Selected models (priority order): chat candidates with an
                    // optional per-model req/min limit (0 = unlimited) and an
                    // optional manual context length (null = use provider value)
                    db.run(`
                        CREATE TABLE IF NOT EXISTS selected_models (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            provider_id INTEGER REFERENCES providers(id) ON DELETE CASCADE,
                            model_id TEXT NOT NULL,
                            req_per_min INTEGER NOT NULL DEFAULT 0,
                            context_length INTEGER,
                            priority INTEGER NOT NULL DEFAULT 0,
                            UNIQUE(provider_id, model_id)
                        )
                    `);
                    db.run("ALTER TABLE selected_models ADD COLUMN context_length INTEGER", () => {});

                    // ── usage dashboard ─────────────────────────────────────────────
                    // Master + per-metric logging switches. Rows are seeded below
                    // so a fresh database starts with every collector enabled.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS usage_settings (
                            metric TEXT PRIMARY KEY,
                            enabled INTEGER NOT NULL DEFAULT 1,
                            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
                        )
                    `);

                    // One row per server run. The sampler refreshes `last_seen`,
                    // so a crashed run can be closed at its last heartbeat
                    // instead of being left open forever. Timestamps are Unix
                    // seconds, like the rest of this schema (not ms).
                    db.run(`
                        CREATE TABLE IF NOT EXISTS uptime_sessions (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            started_at INTEGER NOT NULL,
                            ended_at INTEGER,
                            last_seen INTEGER NOT NULL,
                            clean INTEGER NOT NULL DEFAULT 0
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_uptime_sessions_start ON uptime_sessions(started_at)");

                    // Token usage for chat (llm) and embedding calls. Kept
                    // separate from messages so it survives message deletion
                    // and can be attributed to a provider/model.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS usage_tokens (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            ts INTEGER NOT NULL DEFAULT (unixepoch()),
                            kind TEXT NOT NULL CHECK(kind IN ('llm', 'embedding')),
                            provider TEXT,
                            model TEXT,
                            prompt_tokens INTEGER NOT NULL DEFAULT 0,
                            completion_tokens INTEGER NOT NULL DEFAULT 0,
                            cached_tokens INTEGER NOT NULL DEFAULT 0,
                            total_tokens INTEGER NOT NULL DEFAULT 0,
                            conversation_id INTEGER,
                            run_id INTEGER
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_usage_tokens_ts_kind ON usage_tokens(ts, kind)");
                    db.run("CREATE INDEX IF NOT EXISTS idx_usage_tokens_model ON usage_tokens(model, ts)");

                    // Tool / MCP calls. `server` is 'native' for in-process
                    // tools, otherwise the MCP server name.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS usage_tool_calls (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            ts INTEGER NOT NULL DEFAULT (unixepoch()),
                            server TEXT NOT NULL,
                            tool TEXT NOT NULL,
                            success INTEGER NOT NULL DEFAULT 1,
                            denied INTEGER NOT NULL DEFAULT 0,
                            duration_ms INTEGER,
                            conversation_id INTEGER,
                            run_id INTEGER
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_ts ON usage_tool_calls(ts)");
                    db.run("CREATE INDEX IF NOT EXISTS idx_usage_tool_calls_tool ON usage_tool_calls(server, tool, ts)");

                    // Generic time series for storage sizes and file counts.
                    db.run(`
                        CREATE TABLE IF NOT EXISTS usage_samples (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            metric TEXT NOT NULL,
                            ts INTEGER NOT NULL DEFAULT (unixepoch()),
                            value REAL NOT NULL,
                            meta TEXT
                        )
                    `);
                    db.run("CREATE INDEX IF NOT EXISTS idx_usage_samples_metric_ts ON usage_samples(metric, ts)");

                    // How long token/tool/sample history is kept. Sessions and
                    // toggle state are never pruned.
                    db.run("ALTER TABLE config ADD COLUMN usage_retention_days INTEGER DEFAULT 90", () => {});
                    for (const metric of USAGE_METRICS) {
                        db.run("INSERT OR IGNORE INTO usage_settings (metric, enabled) VALUES (?, 1)", [metric]);
                    }

                    db.run("INSERT OR IGNORE INTO profiles (id, name, system_prompt) VALUES (1, 'Mr Daniel', 'You are a helpful assistant')", resolve);
                });
            });
        });

        // Pick the Chroma collection based on the configured embedding dimensions,
        // so switching embedding models never mixes vectors of different sizes.
        let dims = null;
        try {
            const row = await get("SELECT embedding_dims FROM config WHERE id = 1");
            dims = row?.embedding_dims ?? null;
        } catch { }

        try {
            await waitForChroma();
            messagesCollection = await getOrCreateCollectionQuietly({
                name: collectionNameForDims(dims),
                metadata: { "hnsw:space": "cosine" },
                embeddingFunction: appManagedEmbeddingFunction
            });
        } catch (e) {
            log.error("db", `ChromaDB init error: ${e.message}`);
            log.detail("db", e.stack || e.message);
        }

        return db;
    })();

    return initPromise;
}

// The legacy collection ("messages", 1024-dim mistral-embed) keeps its name so
// historical vectors stay usable; any other dimension gets its own collection.
export function collectionNameForDims(dims) {
    if (!dims || dims === 1024) return "messages";
    return `messages_${dims}`;
}

// Re-connects the messages collection after the embedding config changes.
export async function refreshMessagesCollection() {
    let dims = null;
    try {
        const row = await get("SELECT embedding_dims FROM config WHERE id = 1");
        dims = row?.embedding_dims ?? null;
    } catch { }
    try {
        await waitForChroma();
        messagesCollection = await getOrCreateCollectionQuietly({
            name: collectionNameForDims(dims),
            metadata: { "hnsw:space": "cosine" },
            embeddingFunction: appManagedEmbeddingFunction
        });
        log.detail("chroma", `messages collection: ${collectionNameForDims(dims)}`);
    } catch (e) {
        log.error("db", `ChromaDB collection refresh error: ${e.message}`);
        log.detail("db", e.stack || e.message);
    }
}

// Drops and re-creates the current messages collection (same name — it is
// dimension-scoped). Used by the full re-index so stale vectors left by a
// previous embedding model with the same dimensions are purged.
export async function resetMessagesCollection() {
    let dims = null;
    try {
        const row = await get("SELECT embedding_dims FROM config WHERE id = 1");
        dims = row?.embedding_dims ?? null;
    } catch { }
    try {
        await waitForChroma();
        await chromaClient.deleteCollection({ name: collectionNameForDims(dims) });
    } catch (e) {
        // Collection may not exist yet — it gets (re)created below.
    }
    return refreshMessagesCollection();
}

async function ensureDb() {
    if (!db) {
        await initDb();
    }
}

// ── helpers ──────────────────────────────────────────────────────────────────

export async function run(sql, params = []) {
    await ensureDb();
    return new Promise((res, rej) =>
        db.run(sql, params, function (err) { err ? rej(err) : res(this); })
    );
}

export async function all(sql, params = []) {
    await ensureDb();
    return new Promise((res, rej) =>
        db.all(sql, params, (err, rows) => err ? rej(err) : res(rows))
    );
}

export async function get(sql, params = []) {
    await ensureDb();
    return new Promise((res, rej) =>
        db.get(sql, params, (err, row) => err ? rej(err) : res(row))
    );
}

/** Serialized read-modify-write on the shared connection. */
export async function transaction(fn) {
    await run("BEGIN");
    try {
        const result = await fn();
        await run("COMMIT");
        return result;
    } catch (err) {
        await run("ROLLBACK").catch(() => { });
        throw err;
    }
}

export function getMessagesCollection() {
    return messagesCollection;
}

export function cosine(a, b) {
    const dot = a.reduce((s, v, i) => s + v * b[i], 0);
    const mag = v => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return dot / (mag(a) * mag(b));
}
