import { all, get, run } from "./index.js";
import { deleteChatPermissions } from "./tool-permissions.repo.js";

export function createConversation(profileId, projectId = null) {
    return new Promise((res, rej) =>
        run(
            "INSERT INTO conversations (profile_id, project_id) VALUES (?, ?)",
            [profileId || null, projectId]
        ).then(result => res(result.lastID), rej)
    );
}

export async function getConversations(projectId = null) {
    if (projectId !== null) {
        return all(
            "SELECT id, title, profile_id, project_id, created_at, updated_at FROM conversations WHERE project_id = ? ORDER BY updated_at DESC",
            [projectId]
        );
    }
    return all("SELECT id, title, profile_id, project_id, created_at, updated_at FROM conversations WHERE project_id IS NULL ORDER BY updated_at DESC");
}

export async function getConversation(convId) {
    return get("SELECT id, title, profile_id, project_id, created_at, updated_at FROM conversations WHERE id = ?", [convId]);
}

export function updateConversationTitle(convId, title) {
    return run("UPDATE conversations SET title = ? WHERE id = ?", [title.trim() || "New Conversation", convId]);
}

export async function deleteConversation(convId) {
    await deleteChatPermissions(convId);
    return run("DELETE FROM conversations WHERE id = ?", [convId]);
}

// ── sticky per-conversation tool set (append-only) ───────────────────────────
// Rows cascade-delete with the conversation (foreign_keys = ON).

export async function getStickyToolNames(convId) {
    const rows = await all(
        "SELECT tool_name FROM conversation_tools WHERE conversation_id = ? ORDER BY tool_name ASC",
        [convId]
    );
    return rows.map(r => r.tool_name);
}

export function addStickyToolNames(convId, names) {
    if (!names?.length) return Promise.resolve();
    const placeholders = names.map(() => "(?, ?)").join(", ");
    const params = names.flatMap(n => [convId, n]);
    return run(
        `INSERT OR IGNORE INTO conversation_tools (conversation_id, tool_name) VALUES ${placeholders}`,
        params
    );
}
