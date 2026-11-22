import { all, cosine, get, run } from "./index.js";
import { deleteToolPermissionsForNames } from "./tool-permissions.repo.js";
import { log } from "../logger.js";

export async function getMcpServerMeta(serverName) {
    return get("SELECT shasum, enabled, allowed_env FROM mcp_servers_meta WHERE server_name = ?", [serverName]);
}

export async function getMcpServersMeta() {
    return all("SELECT server_name, enabled, allowed_env FROM mcp_servers_meta");
}

/** Look up an indexed tool by its fully-qualified "server__tool" name. */
export async function getToolByFullName(fullName) {
    if (typeof fullName !== "string") return null;
    const sep = fullName.indexOf("__");
    if (sep <= 0 || sep === fullName.length - 2) return null;
    return get(
        "SELECT server_name, tool_name FROM mcp_tools WHERE server_name = ? AND tool_name = ?",
        [fullName.slice(0, sep), fullName.slice(sep + 2)]
    );
}

/** Fully-qualified names of every tool belonging to one server. */
export async function getFullToolNamesForServer(serverName) {
    const rows = await all("SELECT tool_name FROM mcp_tools WHERE server_name = ?", [serverName]);
    return rows.map(r => `${serverName}__${r.tool_name}`);
}

export async function updateMcpServerMeta(serverName, shasum) {
    return run("INSERT INTO mcp_servers_meta (server_name, shasum) VALUES (?, ?) ON CONFLICT(server_name) DO UPDATE SET shasum = excluded.shasum", [serverName, shasum]);
}

export function setMcpServerEnabled(serverName, enabled) {
    // Upsert so servers that have no meta row yet (never indexed) can still
    // be toggled from the frontend.
    return run(
        "INSERT INTO mcp_servers_meta (server_name, enabled) VALUES (?, ?) ON CONFLICT(server_name) DO UPDATE SET enabled = excluded.enabled",
        [serverName, enabled ? 1 : 0]
    );
}

export function updateMcpServerEnv(serverName, allowedEnv) {
    // Stores the comma-separated NAMES of env vars the server may access.
    // Values are never stored — they are read from process.env at spawn time.
    return run(
        "INSERT INTO mcp_servers_meta (server_name, allowed_env) VALUES (?, ?) ON CONFLICT(server_name) DO UPDATE SET allowed_env = excluded.allowed_env",
        [serverName, allowedEnv]
    );
}

// Creates the meta row as enabled only when absent — never overrides an
// existing row, so user toggles are respected. Used by servers whose tools
// are indexed without a live client (native tools).
export function ensureMcpServerEnabled(serverName) {
    return run(
        "INSERT INTO mcp_servers_meta (server_name, enabled) VALUES (?, 1) ON CONFLICT(server_name) DO NOTHING",
        [serverName]
    );
}

export async function getEnabledMcpServers() {
    const rows = await all("SELECT server_name FROM mcp_servers_meta WHERE enabled = 1");
    return rows.map(r => r.server_name);
}

export async function clearMcpTools(serverName) {
    return run("DELETE FROM mcp_tools WHERE server_name = ?", [serverName]);
}

// Indexed tools of one server, for display in the MCP modal. The embedding
// column is not needed in the UI; parameters is a JSON-stringified schema.
export async function getMcpToolsForServer(serverName) {
    const rows = await all("SELECT tool_name, description, parameters FROM mcp_tools WHERE server_name = ? ORDER BY tool_name ASC", [serverName]);
    return rows.map(r => ({
        name: r.tool_name,
        description: r.description || "",
        parameters: safeParse(r.parameters)
    }));
}

function safeParse(json) {
    if (!json) return null;
    try { return JSON.parse(json); } catch (_) { return null; }
}

export async function getCustomMcpServers() {
    return all("SELECT id, name, type, command, args, url, auth_env, created_at FROM custom_mcp_servers ORDER BY created_at ASC");
}

export async function addCustomMcpServer({ id, name, type, command, args, url, authEnv }) {
    return run(
        "INSERT INTO custom_mcp_servers (id, name, type, command, args, url, auth_env) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, name, type, command || null, args || null, url || null, authEnv || null]
    );
}

export async function deleteCustomMcpServer(id) {
    await deleteToolPermissionsForNames(await getFullToolNamesForServer(id));
    await run("DELETE FROM custom_mcp_servers WHERE id = ?", [id]);
    await run("DELETE FROM mcp_servers_meta WHERE server_name = ?", [id]);
    return run("DELETE FROM mcp_tools WHERE server_name = ?", [id]);
}

export async function saveMcpTool(serverName, toolName, description, parameters, embedding) {
    return run(
        "INSERT INTO mcp_tools (server_name, tool_name, description, parameters, embedding) VALUES (?, ?, ?, ?, ?)",
        [serverName, toolName, description, JSON.stringify(parameters), JSON.stringify(embedding)]
    );
}

export async function getTopTools(queryEmbedding, allowedServers, topK = 5) {
    const rows = await all("SELECT server_name, tool_name, description, parameters, embedding FROM mcp_tools");
    const parsed = rows
        .map(r => ({ ...r, embedding: JSON.parse(r.embedding) }))
        // Skip tools without embeddings or with stale (mismatched-dimension)
        // vectors from a previous embedding model
        .filter(r => Array.isArray(r.embedding) && (!queryEmbedding || r.embedding.length === queryEmbedding.length));
    const filtered = allowedServers ? parsed.filter(r => allowedServers.includes(r.server_name)) : parsed;
    if (!queryEmbedding) return filtered.slice(0, topK).map(r => ({
        type: "function",
        function: { name: `${r.server_name}__${r.tool_name}`, description: r.description, parameters: JSON.parse(r.parameters) }
    }));
    const threshold = 0.60;
    const scored = filtered
        .map(r => ({
            ...r,
            score: cosine(queryEmbedding, r.embedding)
        }))
        .filter(r => r.score >= threshold)
        .sort((a, b) => b.score - a.score);

    const ranking = scored.slice(0, 20)
        .map(t => `${t.score.toFixed(2)}  ${t.server_name}__${t.tool_name}`)
        .join("\n");
    // Tool-ranking details go to server.log only.
    log.detail("mcp", `\nTool ranking:\n${ranking}`);

    const top = scored.slice(0, topK);

    return top.map(r => ({
        type: "function",
        function: {
            name: `${r.server_name}__${r.tool_name}`,
            description: r.description,
            parameters: JSON.parse(r.parameters)
        }
    }));
}
