// Durable state for server-side agent runs.
//
// A run keeps executing independently of the HTTP connection that started it,
// so a page reload never loses work: the UI re-attaches by reading the run and
// replaying events after the last sequence number it saw.

import { all, get, run } from "./index.js";

const JSON_FIELDS = new Set(["plan", "pending"]);

function rowToRun(row) {
    if (!row) return null;
    return {
        id: row.id,
        conversation_id: row.conversation_id,
        status: row.status,
        model: row.model,
        goal: row.goal,
        plan: row.plan_json ? JSON.parse(row.plan_json) : null,
        stepIndex: row.step_index,
        pending: row.pending_json ? JSON.parse(row.pending_json) : null,
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

export async function createRun(conversationId, { model = null, goal = null } = {}) {
    const result = await run(
        `INSERT INTO agent_runs (conversation_id, status, model, goal) VALUES (?, 'running', ?, ?)`,
        [conversationId, model, goal]
    );
    return result.lastID;
}

export async function getRun(runId) {
    return rowToRun(await get("SELECT * FROM agent_runs WHERE id = ?", [runId]));
}

export async function getLatestRunForConversation(conversationId) {
    return rowToRun(await get(
        "SELECT * FROM agent_runs WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
        [conversationId]
    ));
}

/** All runs that still need a driver (used on boot and before deleting a chat). */
export async function getActiveRuns() {
    const rows = await all("SELECT * FROM agent_runs WHERE status = 'running' ORDER BY id ASC");
    return rows.map(rowToRun);
}

export async function getActiveRunsForConversation(conversationId) {
    const rows = await all(
        `SELECT * FROM agent_runs WHERE conversation_id = ?
         AND status IN ('running', 'awaiting_approval', 'awaiting_input') ORDER BY id ASC`,
        [conversationId]
    );
    return rows.map(rowToRun);
}

const ALLOWED_FIELDS = new Set(["status", "model", "goal", "plan", "stepIndex", "pending", "error"]);
const COLUMN_FOR = {
    status: "status",
    model: "model",
    goal: "goal",
    plan: "plan_json",
    stepIndex: "step_index",
    pending: "pending_json",
    error: "error"
};

export async function updateRun(runId, patch = {}) {
    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(patch)) {
        if (!ALLOWED_FIELDS.has(key)) continue;
        sets.push(`${COLUMN_FOR[key]} = ?`);
        params.push(JSON_FIELDS.has(key) ? JSON.stringify(value) : (value ?? null));
    }
    if (!sets.length) return;
    sets.push("updated_at = unixepoch()");
    params.push(runId);
    await run(`UPDATE agent_runs SET ${sets.join(", ")} WHERE id = ?`, params);
}

/**
 * Appends an event with a per-run monotonic sequence. The INSERT ... SELECT
 * computes the next seq inside SQLite so two writers (the runner and a route
 * handling a stop click) can never hand out the same number.
 */
// Writes must be strictly ordered: `MAX(seq)+1` is computed at execution time,
// so queued-but-not-yet-run INSERTs can otherwise assign seqs out of emission
// order (and a replaying client sees garbled text). Serialize them here.
let eventWrites = Promise.resolve();

export async function appendEvent(runId, type, payload = {}) {
    const write = eventWrites.then(() => run(
        `INSERT INTO agent_events (run_id, seq, type, payload)
         SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ? FROM agent_events WHERE run_id = ?`,
        [runId, type, JSON.stringify(payload), runId]
    ));
    eventWrites = write.catch(() => { });
    const result = await write;
    return result.lastID;
}

export async function getEventsAfter(runId, after = 0) {
    const rows = await all(
        "SELECT seq, type, payload, created_at FROM agent_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC",
        [runId, after]
    );
    return rows.map(r => ({ seq: r.seq, type: r.type, payload: JSON.parse(r.payload), createdAt: r.created_at }));
}
