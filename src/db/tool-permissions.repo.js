// Persistent, per-tool auto-execution permissions.
//
// Each tool has at most one grant row; the row's scope is the level at which
// that tool may run without the Allow/Deny confirmation:
//   chat    → scope_key = conversation id, or "tmp_<uuid>" for a new chat
//             that has not been materialized into a conversation yet
//   project → scope_key = project id
//   global  → scope_key = "0"
// No row at all means "confirm every time" — the secure default.

import { all, get, run, transaction } from "./index.js";

const SELECT = "SELECT tool_name, scope, scope_key, project_id, created_at FROM tool_permissions";

export function listToolPermissions() {
    return all(`${SELECT} ORDER BY tool_name ASC`);
}

export function getToolPermission(toolName) {
    return get(`${SELECT} WHERE tool_name = ?`, [toolName]);
}

/** Replace whatever grant this tool currently has (single-source-of-truth). */
export async function setToolPermission(toolName, scope, scopeKey, projectId = null) {
    // Replace-and-insert must be atomic; two concurrent scope changes used to
    // be able to leave two grants for the same tool.
    return transaction(async () => {
        await run("DELETE FROM tool_permissions WHERE tool_name = ?", [toolName]);
        return run(
            "INSERT INTO tool_permissions (tool_name, scope, scope_key, project_id) VALUES (?, ?, ?, ?)",
            [toolName, scope, String(scopeKey), projectId]
        );
    });
}

/** "No auto execute" — remove the grant entirely. */
export function clearToolPermission(toolName) {
    return run("DELETE FROM tool_permissions WHERE tool_name = ?", [toolName]);
}

/** Hand chat-scoped grants over from a temporary new-chat key to a real conv. */
export function migrateTempPermissions(tempKey, convId, projectId) {
    return run(
        "UPDATE tool_permissions SET scope_key = ?, project_id = ? WHERE scope = 'chat' AND scope_key = ?",
        [String(convId), projectId, tempKey]
    );
}

export function deleteChatPermissions(convId) {
    return run("DELETE FROM tool_permissions WHERE scope = 'chat' AND scope_key = ?", [String(convId)]);
}

export function deleteProjectPermissions(projectId) {
    return run(
        "DELETE FROM tool_permissions WHERE (scope = 'project' AND scope_key = ?) OR (scope = 'chat' AND project_id = ?)",
        [String(projectId), projectId]
    );
}

export function deleteToolPermissionsForNames(names = []) {
    if (!names.length) return Promise.resolve();
    const placeholders = names.map(() => "?").join(", ");
    return run(`DELETE FROM tool_permissions WHERE tool_name IN (${placeholders})`, names);
}

/** Drop never-materialized new-chat grants once they are old enough to be stale. */
export function pruneTempPermissions(maxAgeMs) {
    const cutoff = Math.floor(Date.now() / 1000) - Math.floor(maxAgeMs / 1000);
    return run(
        "DELETE FROM tool_permissions WHERE scope = 'chat' AND scope_key LIKE 'tmp_%' AND created_at < ?",
        [cutoff]
    );
}
