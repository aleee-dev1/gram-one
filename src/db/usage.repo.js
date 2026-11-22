/** Persistence for the Usage dashboard. All timestamps are Unix seconds. */

import { all, get, run, transaction, USAGE_METRICS } from "./index.js";

// Range buckets are fixed identifiers, never user text — safe to inline.
const BUCKET_FORMATS = {
    day: "%Y-%m-%d",
    week: "%Y-W%W",
    month: "%Y-%m"
};

function bucketSql(bucket, column = "ts") {
    return `strftime('${BUCKET_FORMATS[bucket] || BUCKET_FORMATS.day}', ${column}, 'unixepoch', 'localtime')`;
}

// ── toggles ─────────────────────────────────────────────────────────────────

export async function getUsageSettings() {
    const rows = await all("SELECT metric, enabled FROM usage_settings");
    const byMetric = Object.fromEntries(rows.map(r => [r.metric, !!r.enabled]));
    const metrics = {};
    for (const metric of USAGE_METRICS) {
        // A DB created by an older build may be missing a row — treat it as on.
        metrics[metric] = byMetric[metric] !== false;
    }
    return { master: metrics.master, metrics };
}

export async function setUsageSettings(updates) {
    await transaction(async () => {
        for (const [metric, enabled] of Object.entries(updates || {})) {
            if (!USAGE_METRICS.includes(metric)) continue;
            await run(
                `INSERT INTO usage_settings (metric, enabled, updated_at) VALUES (?, ?, unixepoch())
                 ON CONFLICT(metric) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
                [metric, enabled ? 1 : 0]
            );
        }
    });
    return getUsageSettings();
}

export async function getRetentionDays() {
    const row = await get("SELECT usage_retention_days FROM config WHERE id = 1");
    return Number(row?.usage_retention_days) || 90;
}

export async function setRetentionDays(days) {
    const n = Math.max(1, Math.min(3650, Math.floor(Number(days)) || 90));
    await run("UPDATE config SET usage_retention_days = ? WHERE id = 1", [n]);
    return n;
}

export async function pruneUsage(retentionDays) {
    const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400;
    for (const table of ["usage_tokens", "usage_tool_calls", "usage_samples"]) {
        await run(`DELETE FROM ${table} WHERE ts < ?`, [cutoff]);
    }
}

const CLEARABLE = new Set(["usage_tokens", "usage_tool_calls", "usage_samples", "uptime_sessions"]);

/** Used by the "Clear usage data" action. Table names are allowlisted. */
export async function runDelete(table) {
    if (!CLEARABLE.has(table)) throw new Error(`unknown usage table: ${table}`);
    await run(`DELETE FROM ${table}`);
}

// ── recorders ───────────────────────────────────────────────────────────────

export function recordToken({ kind, provider, model, prompt = 0, completion = 0, cached = 0, total = null, conversationId = null, runId = null }) {
    return run(
        `INSERT INTO usage_tokens
            (kind, provider, model, prompt_tokens, completion_tokens, cached_tokens, total_tokens, conversation_id, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [kind, provider || null, model || null, prompt | 0, completion | 0, cached | 0,
            total == null ? (prompt | 0) + (completion | 0) : total | 0, conversationId, runId]
    );
}

export function recordToolCall({ server, tool, success = true, denied = false, durationMs = null, conversationId = null, runId = null }) {
    return run(
        `INSERT INTO usage_tool_calls
            (server, tool, success, denied, duration_ms, conversation_id, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [server || "unknown", tool || "unknown", success ? 1 : 0, denied ? 1 : 0,
            durationMs == null ? null : Math.round(durationMs), conversationId, runId]
    );
}

export function recordSample(metric, value, meta = null) {
    return run(
        "INSERT INTO usage_samples (metric, value, meta) VALUES (?, ?, ?)",
        [metric, Number(value) || 0, meta ? JSON.stringify(meta) : null]
    );
}

// ── uptime sessions ─────────────────────────────────────────────────────────

const STALE_AFTER_SECONDS = 5 * 60;

export async function openSession() {
    const now = Math.floor(Date.now() / 1000);
    // A run that stopped heartbeating (crash / SIGKILL) is closed at its last
    // known-live timestamp rather than being left open forever.
    await run(
        `UPDATE uptime_sessions
            SET ended_at = last_seen, clean = 0
          WHERE ended_at IS NULL AND last_seen < ?`,
        [now - STALE_AFTER_SECONDS]
    );
    const result = await run(
        "INSERT INTO uptime_sessions (started_at, last_seen) VALUES (?, ?)",
        [now, now]
    );
    return result.lastID;
}

export function heartbeatSession(id) {
    return run("UPDATE uptime_sessions SET last_seen = ? WHERE id = ? AND ended_at IS NULL",
        [Math.floor(Date.now() / 1000), id]);
}

export function closeSession(id, clean = true) {
    return run(
        "UPDATE uptime_sessions SET ended_at = ?, last_seen = ?, clean = ? WHERE id = ? AND ended_at IS NULL",
        [Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), clean ? 1 : 0, id]
    );
}

export function listSessions(limit = 50) {
    return all("SELECT * FROM uptime_sessions ORDER BY started_at DESC LIMIT ?", [Math.min(Math.max(limit, 1), 500)]);
}

export function getSessionAggregates() {
    return get(`
        SELECT COUNT(*) AS sessions,
               COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN ended_at - started_at ELSE 0 END), 0) AS closed_seconds,
               COALESCE(AVG(CASE WHEN ended_at IS NOT NULL THEN ended_at - started_at END), 0) AS avg_seconds,
               COALESCE(SUM(CASE WHEN clean = 1 THEN 1 ELSE 0 END), 0) AS clean_count,
               COALESCE(SUM(CASE WHEN clean = 0 AND ended_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS crash_count
          FROM uptime_sessions
    `);
}

export function getUptimeSeries(from, to, bucket = "day") {
    return all(`
        SELECT ${bucketSql(bucket, "started_at")} AS bucket,
               SUM(COALESCE(ended_at, last_seen) - started_at) AS seconds,
               COUNT(*) AS sessions
          FROM uptime_sessions
         WHERE started_at >= ? AND started_at <= ?
         GROUP BY bucket ORDER BY bucket ASC
    `, [from, to]);
}

// ── token series / filters ──────────────────────────────────────────────────

function tokenWhere({ kind, provider, model, from, to }) {
    const where = ["ts >= ?", "ts <= ?", "kind = ?"];
    const params = [from, to, kind];
    if (provider && provider !== "all") { where.push("provider = ?"); params.push(provider); }
    if (model && model !== "all") { where.push("model = ?"); params.push(model); }
    return { sql: where.join(" AND "), params };
}

export function getTokenSeries(opts, bucket = "day") {
    const { sql, params } = tokenWhere(opts);
    return all(`
        SELECT ${bucketSql(bucket)} AS bucket,
               SUM(prompt_tokens) AS prompt_tokens,
               SUM(completion_tokens) AS completion_tokens,
               SUM(cached_tokens) AS cached_tokens,
               SUM(total_tokens) AS total_tokens,
               COUNT(*) AS calls
          FROM usage_tokens
         WHERE ${sql}
         GROUP BY bucket ORDER BY bucket ASC
    `, params);
}

export function getTokenBreakdown(opts) {
    const { sql, params } = tokenWhere({ ...opts, provider: "all", model: "all" });
    return all(`
        SELECT provider, model,
               SUM(prompt_tokens) AS prompt_tokens,
               SUM(completion_tokens) AS completion_tokens,
               SUM(cached_tokens) AS cached_tokens,
               SUM(total_tokens) AS total_tokens,
               COUNT(*) AS calls
          FROM usage_tokens
         WHERE ${sql}
         GROUP BY provider, model
         ORDER BY total_tokens DESC
    `, params);
}

export function getTokenOptions(kind) {
    return all(`
        SELECT DISTINCT provider, model FROM usage_tokens
         WHERE kind = ? AND (provider IS NOT NULL OR model IS NOT NULL)
         ORDER BY provider ASC, model ASC
    `, [kind]);
}

// ── tool series / filters ───────────────────────────────────────────────────

function toolWhere({ server, tool, from, to }) {
    const where = ["ts >= ?", "ts <= ?"];
    const params = [from, to];
    if (server && server !== "all") { where.push("server = ?"); params.push(server); }
    if (tool && tool !== "all") { where.push("tool = ?"); params.push(tool); }
    return { sql: where.join(" AND "), params };
}

export function getToolSeries(opts, bucket = "day") {
    const { sql, params } = toolWhere(opts);
    return all(`
        SELECT ${bucketSql(bucket)} AS bucket,
               COUNT(*) AS calls,
               COALESCE(SUM(success), 0) AS succeeded,
               COALESCE(SUM(CASE WHEN success = 0 AND denied = 1 THEN 1 ELSE 0 END), 0) AS denied,
               COALESCE(SUM(CASE WHEN success = 0 AND denied = 0 THEN 1 ELSE 0 END), 0) AS failed,
               AVG(duration_ms) AS avg_duration_ms
          FROM usage_tool_calls
         WHERE ${sql}
         GROUP BY bucket ORDER BY bucket ASC
    `, params);
}

export function getToolBreakdown(opts) {
    const { sql, params } = toolWhere({ ...opts, server: "all", tool: "all" });
    return all(`
        SELECT server, tool, COUNT(*) AS calls,
               COALESCE(SUM(success), 0) AS succeeded,
               COALESCE(SUM(CASE WHEN success = 0 AND denied = 1 THEN 1 ELSE 0 END), 0) AS denied,
               COALESCE(SUM(CASE WHEN success = 0 AND denied = 0 THEN 1 ELSE 0 END), 0) AS failed
          FROM usage_tool_calls
         WHERE ${sql}
         GROUP BY server, tool ORDER BY calls DESC
    `, params);
}

export function getToolOptions() {
    return all(`
        SELECT DISTINCT server, tool FROM usage_tool_calls
         ORDER BY server ASC, tool ASC
    `);
}

// ── activity (derived from existing tables) ─────────────────────────────────

export function getActivitySummary(from, to) {
    return Promise.all([
        all("SELECT role, COUNT(*) AS count FROM messages WHERE created_at >= ? AND created_at <= ? GROUP BY role", [from, to]),
        get("SELECT COUNT(*) AS count FROM conversations WHERE created_at >= ? AND created_at <= ?", [from, to]),
        all("SELECT status, COUNT(*) AS count FROM agent_runs WHERE created_at >= ? AND created_at <= ? GROUP BY status", [from, to])
    ]).then(([messages, conversations, runs]) => ({ messages, conversations, runs }));
}

export function getActivitySeries(from, to, bucket = "day") {
    return Promise.all([
        all(`
            SELECT ${bucketSql(bucket)} AS bucket, role, COUNT(*) AS count
              FROM messages WHERE created_at >= ? AND created_at <= ?
             GROUP BY bucket, role ORDER BY bucket ASC
        `, [from, to]),
        all(`
            SELECT ${bucketSql(bucket)} AS bucket, COUNT(*) AS count
              FROM conversations WHERE created_at >= ? AND created_at <= ?
             GROUP BY bucket ORDER BY bucket ASC
        `, [from, to]),
        all(`
            SELECT ${bucketSql(bucket)} AS bucket, status, COUNT(*) AS count
              FROM agent_runs WHERE created_at >= ? AND created_at <= ?
             GROUP BY bucket, status ORDER BY bucket ASC
        `, [from, to])
    ]).then(([messages, conversations, runs]) => ({ messages, conversations, runs }));
}

// ── sampled storage / file counts ───────────────────────────────────────────

export function getLatestSamples() {
    return all(`
        SELECT metric, value, ts FROM usage_samples
         WHERE id IN (SELECT MAX(id) FROM usage_samples GROUP BY metric)
    `);
}

export function getSampleSeries(metric, from, to) {
    return all(`
        SELECT ${bucketSql()} AS bucket, AVG(value) AS value
          FROM usage_samples
         WHERE metric = ? AND ts >= ? AND ts <= ?
         GROUP BY bucket ORDER BY bucket ASC
    `, [metric, from, to]);
}
