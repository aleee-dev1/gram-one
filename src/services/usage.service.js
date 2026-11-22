/**
 * Usage collector + dashboard queries.
 *
 * Design rules (same spirit as logger.js):
 *  - recording is fire-and-forget; a failure here must never break a chat
 *    turn, a tool call or an embedding request;
 *  - nothing is collected until startUsageCollector() runs after initDb;
 *  - toggles gate writes, not display — old history stays visible when a
 *    collector is switched off.
 */

import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { get, DATA_DIR, DB_PATH } from "../db/index.js";
import * as repo from "../db/usage.repo.js";
import { logFile, log } from "../logger.js";
import { getProviders } from "../db/providers.repo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const DAY = 86400;
const SAMPLE_INTERVAL_MS = 60_000;

let flags = null;
let sessionId = null;
let sampler = null;
let started = false;

// ── toggles ─────────────────────────────────────────────────────────────────

export function isEnabled(metric) {
    if (!flags?.master) return false;
    if (!metric || metric === "master") return true;
    return flags.metrics[metric] !== false;
}

async function refreshFlags() {
    flags = await repo.getUsageSettings();
}

export async function getUsageSettings() {
    const settings = await repo.getUsageSettings();
    return { ...settings, retentionDays: await repo.getRetentionDays() };
}

export async function updateUsageSettings({ master, metrics, retentionDays } = {}) {
    const updates = { ...(metrics || {}) };
    if (typeof master === "boolean") updates.master = master;
    await repo.setUsageSettings(updates);
    if (retentionDays != null) {
        await repo.setRetentionDays(retentionDays);
        await repo.pruneUsage(await repo.getRetentionDays());
    }
    await refreshFlags();
    await reconcileUptime();
    return getUsageSettings();
}

/** Uptime logging can be stopped/started like any other collector. */
async function reconcileUptime() {
    if (isEnabled("uptime")) {
        if (!sessionId) sessionId = await repo.openSession();
    } else if (sessionId) {
        await repo.closeSession(sessionId, true);
        sessionId = null;
    }
}

// ── recorders (guarded: never throw into the caller) ────────────────────────

function guarded(fn) {
    return async (...args) => {
        try { return await fn(...args); } catch { /* usage logging is best-effort */ }
    };
}

async function modelOwner(model) {
    if (!model) return { provider: null, model: null };
    try {
        let row = await get(`
            SELECT p.name AS provider FROM selected_models sm
              LEFT JOIN providers p ON p.id = sm.provider_id
             WHERE sm.model_id = ? ORDER BY sm.priority ASC LIMIT 1
        `, [model]);
        if (!row?.provider) {
            row = await get(`
                SELECT p.name AS provider FROM provider_models pm
                  JOIN providers p ON p.id = pm.provider_id
                 WHERE pm.model_id = ? LIMIT 1
            `, [model]);
        }
        return { provider: row?.provider || null, model };
    } catch {
        return { provider: null, model };
    }
}

export const recordLlm = guarded(async ({ model, prompt = 0, completion = 0, cached = 0, conversationId = null, runId = null }) => {
    if (!isEnabled("llm_tokens")) return;
    const owner = await modelOwner(model);
    await repo.recordToken({
        kind: "llm", ...owner, prompt, completion, cached, conversationId, runId
    });
});

export const recordEmbedding = guarded(async ({ provider = null, model = null, prompt = 0, total = 0 }) => {
    if (!isEnabled("embedding_tokens")) return;
    await repo.recordToken({
        kind: "embedding", provider, model, prompt, total, conversationId: null, runId: null
    });
});

export const recordToolCall = guarded(async ({ server, tool, success, denied, durationMs, conversationId = null, runId = null }) => {
    if (!isEnabled("tools")) return;
    await repo.recordToolCall({ server, tool, success, denied, durationMs, conversationId, runId });
});

// ── storage / file counts ───────────────────────────────────────────────────

async function fileSize(file) {
    try { return (await fsp.stat(file)).size; } catch { return 0; }
}

async function dirSize(dir) {
    let total = 0;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += await dirSize(full);
        else if (entry.isFile()) total += await fileSize(full);
    }
    return total;
}

// Deliberately excludes node_modules, .git and data — those are reported as
// sizes in the Storage card, not as "app files".
async function countAppFiles() {
    let files = 0;
    let folders = 0;
    async function walk(dir) {
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                folders++;
                await walk(path.join(dir, entry.name));
            } else if (entry.isFile()) {
                files++;
            }
        }
    }
    for (const dir of ["src", "public", "tests"]) await walk(path.join(ROOT, dir));
    try {
        for (const entry of await fsp.readdir(ROOT, { withFileTypes: true })) {
            if (entry.isFile()) files++;
        }
    } catch { /* root read failed — keep whatever we counted */ }
    return { files, folders };
}

async function rootFilesSize() {
    let total = 0;
    try {
        for (const entry of await fsp.readdir(ROOT, { withFileTypes: true })) {
            if (entry.isFile()) total += await fileSize(path.join(ROOT, entry.name));
        }
    } catch { /* ignore */ }
    return total;
}

async function sampleStorage() {
    const sizes = {
        "storage.main_db": await fileSize(DB_PATH),
        "storage.main_db_wal": await fileSize(DB_PATH + "-wal"),
        "storage.main_db_shm": await fileSize(DB_PATH + "-shm"),
        "storage.chroma_db": await dirSize(path.join(DATA_DIR, "chroma-db")),
        "storage.server_log": await fileSize(logFile),
        "storage.node_modules": await dirSize(path.join(ROOT, "node_modules")),
        "storage.src": await dirSize(path.join(ROOT, "src")),
        "storage.public": await dirSize(path.join(ROOT, "public")),
        "storage.git": await dirSize(path.join(ROOT, ".git")),
        "storage.tests": await dirSize(path.join(ROOT, "tests")),
        "storage.data": await dirSize(DATA_DIR)
    };
    sizes["storage.total"] = sizes["storage.data"] + sizes["storage.node_modules"] +
        sizes["storage.src"] + sizes["storage.public"] + sizes["storage.git"] +
        sizes["storage.tests"] + await rootFilesSize();

    const counts = await countAppFiles();
    for (const [metric, value] of Object.entries(sizes)) await repo.recordSample(metric, value);
    await repo.recordSample("app.files", counts.files);
    await repo.recordSample("app.folders", counts.folders);
}

// ── live app status (only components we own — no host process scan) ────────

export async function getAppStatus() {
    // Dynamic imports here avoid an embeddings → usage → mcp → embeddings cycle.
    const [{ getChromaStatus }, { getLlamaServerStatus }, { getMcpServers }, { getNativeToolDefs }] = await Promise.all([
        import("../chroma.js"),
        import("../ai/llama-server.js"),
        import("../mcp/manager.js"),
        import("../tools/registry.js")
    ]);

    const [chroma, llama, servers, session] = await Promise.all([
        Promise.resolve().then(getChromaStatus),
        Promise.resolve().then(getLlamaServerStatus),
        getMcpServers(),
        sessionId ? get("SELECT started_at FROM uptime_sessions WHERE id = ?", [sessionId]) : Promise.resolve(null)
    ]);

    const components = [
        {
            id: "server", name: "Web server", type: "core", running: true,
            pid: process.pid, since: session?.started_at ?? null, detail: "Node.js / Express"
        },
        {
            id: "chroma", name: "ChromaDB", type: "dependency",
            running: chroma.running, pid: chroma.pid, detail: chroma.managed ? "managed child process" : "external / reused"
        },
        {
            id: "llama-server", name: "llama-server", type: "optional",
            running: llama.running, pid: llama.pid,
            detail: llama.modelPath ? `${llama.modelPath}${llama.port ? ` :${llama.port}` : ""}` : "not configured"
        }
    ];

    for (const server of servers) {
        if (server.id === "native") continue; // added below with its tool count
        components.push({
            id: server.id,
            name: server.name || server.id,
            type: server.isCustom ? "mcp-custom" : "mcp",
            running: !!server.isConnected,
            enabled: !!server.enabled,
            detail: server.type === "stdio" ? "stdio child process" : (server.type || "mcp server")
        });
    }

    components.push({
        id: "native", name: "Native tools", type: "native", running: true,
        detail: `${getNativeToolDefs().length} tools in-process`
    });

    return components;
}

async function sampleActivity() {
    if (!isEnabled("activity")) return;
    try {
        const [messages, conversations, runs] = await Promise.all([
            get("SELECT COUNT(*) AS count FROM messages"),
            get("SELECT COUNT(*) AS count FROM conversations"),
            get("SELECT COUNT(*) AS count FROM agent_runs")
        ]);
        await repo.recordSample("activity.messages", messages?.count || 0);
        await repo.recordSample("activity.conversations", conversations?.count || 0);
        await repo.recordSample("activity.agent_runs", runs?.count || 0);
    } catch { /* best-effort */ }
}

async function sampleAppStatus() {
    if (!isEnabled("app_status")) return;
    try {
        const components = await getAppStatus();
        await repo.recordSample("status.components", components.filter(c => c.running).length, { components });
    } catch { /* status sampling is best-effort */ }
}

// ── lifecycle ───────────────────────────────────────────────────────────────

function registerShutdown() {
    let closed = false;
    const close = () => {
        if (closed || !sessionId) return;
        closed = true;
        try { void repo.closeSession(sessionId, true); } catch { }
    };
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, close);
    // No `exit` handler: async DB writes kicked off from it race with process
    // teardown (and with test fixtures deleting the DB). A session left open
    // by SIGKILL or a plain exit is reconciled at the next boot instead.
}

export async function startUsageCollector() {
    if (started) return;
    started = true;
    try {
        await refreshFlags();
        await reconcileUptime();
        await repo.pruneUsage(await repo.getRetentionDays());
        await sampleStorage();
        await sampleActivity();
        await sampleAppStatus();

        let ticks = 0;
        sampler = setInterval(() => {
            ticks++;
            void (async () => {
                try {
                    if (sessionId) await repo.heartbeatSession(sessionId);
                    // Storage/file scans are cheap but not free — every 5th
                    // tick (5 min) is plenty for daily/weekly graphs.
                    if (ticks % 5 !== 0) return;
                    if (isEnabled("storage")) await sampleStorage();
                    await sampleActivity();
                    await sampleAppStatus();
                } catch { /* keep the timer alive */ }
            })();
        }, SAMPLE_INTERVAL_MS);
        sampler.unref?.();

        registerShutdown();
        log.ok("usage", "usage collector started");
    } catch (err) {
        log.warn("usage", `collector failed to start: ${err.message}`);
    }
}

export async function clearUsageHistory() {
    await Promise.all([
        repo.runDelete("usage_tokens"),
        repo.runDelete("usage_tool_calls"),
        repo.runDelete("usage_samples"),
        repo.runDelete("uptime_sessions")
    ]);
    sessionId = null; // rows were just deleted; open a fresh one if enabled
    await reconcileUptime();
    await sampleStorage();
    await sampleActivity();
    await sampleAppStatus();
}

// ── dashboard queries ───────────────────────────────────────────────────────

function parseDate(value) {
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const ms = new Date(`${value}T00:00:00`).getTime();
        return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    }
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function resolveWindow(range, from, to) {
    const now = Math.floor(Date.now() / 1000);
    switch (range) {
        case "daily": return { from: now - 7 * DAY, to: now, bucket: "day" };
        case "weekly": return { from: now - 84 * DAY, to: now, bucket: "week" };
        case "monthly": return { from: now - 365 * DAY, to: now, bucket: "month" };
        case "custom": {
            const f = parseDate(from);
            const t = parseDate(to);
            if (f == null || t == null || f > t) return resolveWindow("all");
            return { from: f, to: t + DAY - 1, bucket: (t - f) / DAY <= 62 ? "day" : "month" };
        }
        default: return { from: 0, to: now, bucket: "month" };
    }
}

function totals(series, keys) {
    const out = { calls: 0 };
    for (const key of keys) out[key] = 0;
    for (const row of series) {
        out.calls += Number(row.calls || 0);
        for (const key of keys) {
            if (key !== "calls") out[key] += Number(row[key] || 0);
        }
    }
    return out;
}

async function safe(promise, fallback) {
    try { return await promise; } catch { return fallback; }
}

async function tokenCard(kind, window, provider, model) {
    const opts = { kind, provider, model, from: window.from, to: window.to };
    const [series, breakdown, options] = await Promise.all([
        safe(repo.getTokenSeries(opts, window.bucket), []),
        safe(repo.getTokenBreakdown(opts), []),
        safe(repo.getTokenOptions(kind), [])
    ]);
    return {
        series,
        breakdown,
        options,
        totals: totals(series, ["prompt_tokens", "completion_tokens", "cached_tokens", "total_tokens"])
    };
}

async function activityCard(window) {
    const [summary, series] = await Promise.all([
        safe(repo.getActivitySummary(window.from, window.to), { messages: [], conversations: { count: 0 }, runs: [] }),
        safe(repo.getActivitySeries(window.from, window.to, window.bucket), { messages: [], conversations: [], runs: [] })
    ]);
    const count = rows => rows.reduce((sum, r) => sum + Number(r.count || 0), 0);
    const messages = summary.messages.reduce((obj, r) => ({ ...obj, [r.role]: r.count }), {});
    const runs = summary.runs.reduce((obj, r) => ({ ...obj, [r.status]: r.count }), {});
    return {
        summary: {
            messages: count(summary.messages),
            byRole: messages,
            conversations: Number(summary.conversations?.count || 0),
            agentRuns: count(summary.runs),
            byStatus: runs
        },
        series: {
            messages: series.messages,
            conversations: series.conversations,
            runs: series.runs
        }
    };
}

async function toolsCard(window, server, tool) {
    const opts = { server, tool, from: window.from, to: window.to };
    const [series, breakdown, options] = await Promise.all([
        safe(repo.getToolSeries(opts, window.bucket), []),
        safe(repo.getToolBreakdown(opts), []),
        safe(repo.getToolOptions(), [])
    ]);
    return {
        series,
        breakdown,
        options,
        totals: totals(series, ["calls", "succeeded", "failed", "denied"])
    };
}

async function storageCard(window) {
    const [latest, samples] = await Promise.all([
        safe(repo.getLatestSamples(), []),
        safe(repo.getSampleSeries("storage.total", window.from, window.to), [])
    ]);
    const sizes = {};
    let files = 0;
    let folders = 0;
    for (const row of latest) {
        if (row.metric === "app.files") files = Number(row.value) || 0;
        else if (row.metric === "app.folders") folders = Number(row.value) || 0;
        else sizes[row.metric] = Number(row.value) || 0;
    }
    return { sizes, files, folders, series: samples };
}

async function uptimeCard(window) {
    const [aggregate, sessions, series] = await Promise.all([
        safe(repo.getSessionAggregates(), {}),
        safe(repo.listSessions(30), []),
        safe(repo.getUptimeSeries(window.from, window.to, window.bucket), [])
    ]);
    const current = sessions.find(s => s.ended_at == null) || null;
    return {
        sessions,
        current,
        series,
        totals: {
            sessions: Number(aggregate.sessions || 0),
            totalSeconds: Number(aggregate.closed_seconds || 0) + (current ? Math.floor(Date.now() / 1000) - current.started_at : 0),
            avgSeconds: Number(aggregate.avg_seconds || 0),
            clean: Number(aggregate.clean_count || 0),
            crashes: Number(aggregate.crash_count || 0)
        }
    };
}

export async function getUsageOverview({
    range = "all", from, to,
    provider = "all", model = "all",
    embeddingProvider = null, embeddingModel = null,
    server = "all", tool = "all"
} = {}) {
    const window = resolveWindow(range, from, to);
    const [uptime, llm, embedding, activity, tools, storage, components, statusSeries] = await Promise.all([
        uptimeCard(window),
        tokenCard("llm", window, provider, model),
        tokenCard("embedding", window, embeddingProvider ?? provider, embeddingModel ?? model),
        activityCard(window),
        toolsCard(window, server, tool),
        storageCard(window),
        safe(getAppStatus(), []),
        safe(repo.getSampleSeries("status.components", window.from, window.to), [])
    ]);
    return {
        window: { range, from: window.from, to: window.to, bucket: window.bucket },
        cards: {
            uptime,
            llm_tokens: llm,
            embedding_tokens: embedding,
            activity,
            tools,
            storage,
            app_status: { components, series: statusSeries }
        }
    };
}

export async function getUsageFilters() {
    const [configProviders, llmObserved, embObserved, toolObserved] = await Promise.all([
        safe(getProviders(), []),
        safe(repo.getTokenOptions("llm"), []),
        safe(repo.getTokenOptions("embedding"), []),
        safe(repo.getToolOptions(), [])
    ]);

    const providers = new Map();
    for (const provider of configProviders) {
        providers.set(provider.name, new Set((provider.models || []).filter(m => m.enabled).map(m => m.model_id)));
    }
    for (const row of llmObserved) {
        const name = row.provider || "unknown";
        if (!providers.has(name)) providers.set(name, new Set());
        if (row.model) providers.get(name).add(row.model);
    }

    const embeddingProviders = new Map();
    for (const row of embObserved) {
        const name = row.provider || "selfhost / unknown";
        if (!embeddingProviders.has(name)) embeddingProviders.set(name, new Set());
        if (row.model) embeddingProviders.get(name).add(row.model);
    }

    const tools = new Map();
    for (const row of toolObserved) {
        if (!tools.has(row.server)) tools.set(row.server, new Set());
        if (row.tool) tools.get(row.server).add(row.tool);
    }
    const [{ getMcpServers }, { getNativeToolDefs }] = await Promise.all([
        import("../mcp/manager.js"), import("../tools/registry.js")
    ]);
    for (const server of await safe(getMcpServers(), [])) {
        if (server.id === "native") continue;
        if (!tools.has(server.id)) tools.set(server.id, new Set());
    }
    for (const def of getNativeToolDefs()) {
        if (!tools.has("native")) tools.set("native", new Set());
        tools.get("native").add(def.name);
    }

    const toList = map => [...map.entries()].map(([name, models]) => ({ name, models: [...models].sort() }));
    return {
        llm: toList(providers),
        embedding: toList(embeddingProviders),
        tools: [...tools.entries()].map(([server, names]) => ({ server, tools: [...names].sort() }))
    };
}
