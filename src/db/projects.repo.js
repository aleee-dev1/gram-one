import { all, get, run } from "./index.js";
import { deleteProjectPermissions } from "./tool-permissions.repo.js";

export async function createProject(name, path) {
    return new Promise((res, rej) =>
        run(
            "INSERT INTO projects (name, path) VALUES (?, ?)",
            [name.trim(), path.trim()]
        ).then(result => res(result.lastID), rej)
    );
}

export async function getProjects() {
    return all(`
        SELECT
            p.id,
            p.name,
            p.path,
            p.instructions,
            p.created_at,
            p.updated_at,
            COUNT(c.id) AS chat_count
        FROM projects p
        LEFT JOIN conversations c ON c.project_id = p.id
        GROUP BY p.id
        ORDER BY p.updated_at DESC
    `);
}

export async function getProject(id) {
    return get("SELECT id, name, path, instructions, created_at, updated_at FROM projects WHERE id = ?", [id]);
}

export async function updateProject(id, { name, path, instructions }) {
    const updates = [];
    const params = [];
    if (name !== undefined) {
        updates.push("name = ?");
        params.push(name.trim());
    }
    if (path !== undefined) {
        updates.push("path = ?");
        params.push(path.trim());
    }
    if (instructions !== undefined) {
        updates.push("instructions = ?");
        // Empty string clears the instructions.
        params.push(instructions.trim() || null);
    }
    if (!updates.length) return Promise.resolve();
    updates.push("updated_at = unixepoch()");
    params.push(id);
    return run(`UPDATE projects SET ${updates.join(", ")} WHERE id = ?`, params);
}

export async function deleteProject(id) {
    await deleteProjectPermissions(id);
    return run("DELETE FROM projects WHERE id = ?", [id]);
}

export async function getProjectChats(projectId) {
    // Oldest first so new chats appear as the LAST tab (browser-style).
    return all(
        "SELECT id, title, profile_id, created_at, updated_at FROM conversations WHERE project_id = ? ORDER BY created_at ASC, id ASC",
        [projectId]
    );
}

export async function createProjectChat(projectId, profileId) {
    return new Promise((res, rej) =>
        run(
            "INSERT INTO conversations (project_id, profile_id) VALUES (?, ?)",
            [projectId, profileId || null]
        ).then(result => res(result.lastID), rej)
    );
}