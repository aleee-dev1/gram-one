import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import {
    getMcpServerMeta,
    getMcpServersMeta,
    updateMcpServerEnv,
    getEnabledMcpServers,
    getCustomMcpServers,
    addCustomMcpServer,
    deleteCustomMcpServer,
    setMcpServerEnabled,
    getMcpToolsForServer
} from "../db/mcp.repo.js";
import { log } from "../logger.js";
import { clients, registerClient, disconnectClient, isConnected } from "./registry.js";
import { connectStdio, connectUrl } from "./transports.js";
import { getAllowedEnvFor, parseAllowedEnv, isValidEnvName } from "./env.js";
import { indexTools, countAllTools } from "./tools.js";
import { refreshToolCache } from "../services/tool-cache.service.js";
import { NATIVE_SERVER, indexNativeTools } from "../tools/registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpDir = path.join(__dirname, "servers");

// ── server definitions ───────────────────────────────────────────────────────
// Built-in servers are the .js files under src/mcp/servers (the former
// "legacy" stdio pack was replaced by the in-process native tools in
// src/tools), custom servers come from the custom_mcp_servers table.

const CATEGORIES = ["extended"];

// Enumerates built-in server ids from disk, mapped to their category
// (the subdirectory the server file lives in — now only "extended").
async function listBuiltins() {
    const byCategory = new Map();
    for (const category of CATEGORIES) {
        try {
            const files = await fs.readdir(path.join(mcpDir, category));
            for (const file of files) {
                if (file.endsWith(".js")) byCategory.set(file.replace(".js", ""), category);
            }
        } catch (err) {
            if (err.code !== "ENOENT") throw err;
        }
    }
    return byCategory;
}

// Resolves how a server is spawned. hashSource matches what was historically
// hashed so existing shasums keep working.
async function getServerDefinition(id) {
    const custom = (await getCustomMcpServers()).find(s => s.id === id);
    if (custom) {
        if (custom.type === "url") {
            return {
                type: "url",
                url: custom.url,
                authEnv: custom.auth_env || null,
                hashSource: JSON.stringify({ type: "url", url: custom.url })
            };
        }

        let parsedArgs = [];
        if (custom.args) {
            try { parsedArgs = JSON.parse(custom.args); } catch (_) { parsedArgs = [custom.args]; }
        }

        let hashSource = JSON.stringify({ type: "stdio", command: custom.command, args: parsedArgs });
        if (parsedArgs.length > 0) {
            try {
                hashSource += await fs.readFile(parsedArgs[0], "utf8");
            } catch (_) { }
        }

        return { type: "stdio", command: custom.command, args: parsedArgs, hashSource };
    }

    for (const category of CATEGORIES) {
        const serverPath = path.join(mcpDir, category, `${id}.js`);
        try {
            const content = await fs.readFile(serverPath, "utf8");
            return { type: "stdio", command: "node", args: [serverPath], hashSource: content };
        } catch (err) {
            if (err.code !== "ENOENT") throw err;
        }
    }

    return null;
}

// ── start / stop ─────────────────────────────────────────────────────────────

// Resolves the bearer token for a URL server from process.env using the
// env var NAME stored in the DB. Only the name is persisted — never the
// value. Returns undefined so the connection is attempted without auth
// when no name is configured.
function resolveAuthToken(id, authEnv) {
    if (!authEnv) return undefined;

    const token = process.env[authEnv];
    if (!token) {
        log.warn("mcp", `Auth env var ${authEnv} for MCP server '${id}' is not set or empty, connecting without auth`);
        return undefined;
    }
    return token;
}

// Spawns/connects a server and (re)indexes its tools. Env access is
// restricted to the server's allow-listed env vars.
export async function startServer(id) {
    const def = await getServerDefinition(id);
    if (!def) throw new Error(`No MCP server definition found for '${id}'`);

    let client;
    if (def.type === "url") {
        client = await connectUrl(id, def.url, resolveAuthToken(id, def.authEnv));
    } else {
        client = await connectStdio(id, def.command, def.args, await getAllowedEnvFor(id));
    }
    registerClient(id, client);

    const hash = crypto.createHash("sha256").update(def.hashSource).digest("hex");
    await indexTools(id, client, hash);

    // Tool list may have changed (first index or re-index) → refresh cache.
    void refreshToolCache(`server ${id} indexed`);

    return client;
}

export async function stopServer(id) {
    const stopped = await disconnectClient(id);
    if (stopped) void refreshToolCache(`server ${id} stopped`);
    return stopped;
}

// ── boot ─────────────────────────────────────────────────────────────────────

export async function initMcp() {
    let loadedServers = 0;

    try {
        // Only servers switched on from the frontend get spawned. Servers
        // without a meta row yet (never seen before) default to enabled.
        const metaMap = new Map((await getMcpServersMeta()).map(r => [r.server_name, r]));
        const isEnabled = id => {
            const row = metaMap.get(id);
            return !row || row.enabled !== 0;
        };

        // Built-in servers
        for (const category of CATEGORIES) {
            const categoryDir = path.join(mcpDir, category);

            let files = [];

            try {
                files = await fs.readdir(categoryDir);
            } catch (err) {
                if (err.code !== "ENOENT") throw err;
                continue;
            }

            for (const file of files) {
                if (!file.endsWith(".js")) continue;

                const serverName = file.replace(".js", "");

                if (!isEnabled(serverName)) {
                    log.detail("mcp", `Skipping disabled MCP server: ${serverName}`);
                    continue;
                }

                log.detail("mcp", `Loading ${category}/${file}`);

                try {
                    await startServer(serverName);
                    loadedServers++;
                } catch (err) {
                    log.error("mcp", `Could not load ${serverName} mcp server`);
                    log.detail("mcp", `${serverName}: ${err.message}`);
                }
            }
        }

        // Native (in-process) tools — no client to spawn. Definitions are
        // indexed straight from the registry (hash-skipped when unchanged).
        try {
            const nativeCount = await indexNativeTools();
            if (nativeCount > 0) {
                log.detail("mcp", `Indexed ${nativeCount} native tools`);
            }
        } catch (err) {
            log.error("mcp", "Could not index native tools");
            log.detail("mcp", `native: ${err.stack || err.message}`);
        }

        // Custom MCP servers from SQLite DB — same rule: only enabled ones.
        const customServers = await getCustomMcpServers();
        for (const server of customServers) {
            if (!isEnabled(server.id)) {
                log.detail("mcp", `Skipping disabled custom MCP server: ${server.name}`);
                continue;
            }

            try {
                log.detail("mcp", `Loading custom MCP server: ${server.name} (${server.type})`);
                await startServer(server.id);
                loadedServers++;
            } catch (err) {
                log.error("mcp", `Could not load ${server.name} mcp server`);
                log.detail("mcp", `${server.name}: ${err.message}`);
            }
        }
    } catch (err) {
        log.error("mcp", "Error loading MCP servers");
        log.detail("mcp", err.stack || err.message);
    }

    // Minimal console summary — names/tools live in server.log.
    // Native tools have no client, so they are counted from the DB.
    const nativeToolCount = (await getMcpToolsForServer(NATIVE_SERVER)).length;
    const toolCount = (await countAllTools()) + nativeToolCount;
    log.ok("mcp", `Loaded ${loadedServers} mcp servers with ${toolCount} tools`);

    // Warm the tool cache used by the chat hot path (plan §2: load all
    // enabled mcp_tools at startup).
    await refreshToolCache("startup");

    return { loadedServers, toolCount };
}

// ── enable / disable (applied live) ──────────────────────────────────────────

// Enables/disables a server and applies it immediately: disabling disconnects
// a running client, enabling spawns and indexes it (boot only spawns enabled
// servers, so the toggle would otherwise do nothing until restart).
export async function setServerEnabled(id, enabled) {
    await setMcpServerEnabled(id, enabled);

    // The enabled set changed → the tool cache must refresh regardless of
    // whether a client was connected (tool rows may persist in the DB even
    // for servers that are not running).
    void refreshToolCache(`server ${id} ${enabled ? "enabled" : "disabled"}`);

    // Native tools have no process to start or stop — indexing happens at
    // boot; the cache refresh above applies the toggle immediately.
    if (id === NATIVE_SERVER) {
        return { ok: true, isConnected: true };
    }

    if (!enabled) {
        await stopServer(id);
        if (!isConnected(id)) log.detail("mcp", `Disconnected disabled MCP server: ${id}`);
        return { ok: true, isConnected: false };
    }

    if (isConnected(id)) return { ok: true, isConnected: true };

    try {
        await startServer(id);
        return { ok: true, isConnected: true };
    } catch (err) {
        log.error("mcp", `Could not load ${id} mcp server`);
        log.detail("mcp", `${id}: ${err.message}`);
        return { ok: false, isConnected: false, error: err.message };
    }
}

// Updates a server's env-var allowlist (comma-separated NAMES, values are
// never stored). If the server is currently running it is restarted so the
// new allowlist takes effect immediately.
export async function updateServerEnv(id, rawEnv) {
    const allowed = parseAllowedEnv(rawEnv);
    const allowedEnv = allowed.join(",");
    await updateMcpServerEnv(id, allowedEnv);

    if (!isConnected(id)) return { ok: true, allowedEnv, reconnected: false };

    await stopServer(id);
    try {
        await startServer(id);
        return { ok: true, allowedEnv, reconnected: true };
    } catch (err) {
        log.error("mcp", `Could not restart ${id} after env update`);
        log.detail("mcp", `${id}: ${err.message}`);
        return { ok: false, allowedEnv, reconnected: false, error: err.message };
    }
}

// ── custom servers ───────────────────────────────────────────────────────────

export async function addCustomServer({ name, type, command, args, url, authEnv }) {
    if (!name) throw new Error("Server name is required");
    if (type !== "stdio" && type !== "url") throw new Error("Type must be stdio or url");

    const id = name.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-");
    if (!id) throw new Error("Invalid server name");

    if (isConnected(id)) {
        throw new Error(`Server '${name}' is already active or registered`);
    }

    let parsedArgs = [];
    if (type === "stdio") {
        if (!command) throw new Error("Command is required for stdio server");
        if (typeof args === "string") {
            try {
                parsedArgs = JSON.parse(args);
                if (!Array.isArray(parsedArgs)) parsedArgs = args.trim().split(/\s+/).filter(Boolean);
            } catch (_) {
                parsedArgs = args.trim().split(/\s+/).filter(Boolean);
            }
        } else if (Array.isArray(args)) {
            parsedArgs = args;
        }
    } else if (type === "url") {
        if (!url) throw new Error("URL is required for URL server");

        // The user supplies the env var NAME holding the auth token; the
        // value is resolved from process.env at connect time and never
        // stored. Empty input means the server is registered without auth.
        if (authEnv) {
            authEnv = String(authEnv).trim();
            if (!authEnv) {
                authEnv = null;
            } else {
                if (!isValidEnvName(authEnv)) throw new Error(`Invalid env var name '${authEnv}'`);
                if (!process.env[authEnv]) {
                    throw new Error(`Environment variable ${authEnv} not set or empty`);
                }
            }
        } else {
            authEnv = null;
        }
    }

    let client;

    if (type === "url") {
        client = await connectUrl(id, url, resolveAuthToken(id, authEnv));
    } else {
        client = await connectStdio(id, command, parsedArgs, await getAllowedEnvFor(id));
    }
    registerClient(id, client);

    await addCustomMcpServer({
        id,
        name,
        type,
        command: command || null,
        args: JSON.stringify(parsedArgs),
        url: url || null,
        authEnv: type === "url" ? (authEnv || null) : null
    });

    await setMcpServerEnabled(id, true);

    // New server + fresh tool rows → warm the cache with them.
    void refreshToolCache(`custom server ${id} added`);

    return {
        id,
        name,
        type,
        command,
        args: parsedArgs,
        url,
        authEnv: type === "url" ? (authEnv || null) : null,
        enabled: true,
        isCustom: true,
        isConnected: true
    };
}

export async function removeCustomServer(id) {
    await stopServer(id);
    await deleteCustomMcpServer(id);
    // deleteCustomMcpServer removed the tool rows; also covers the case
    // where the server had no live client (stopServer wouldn't refresh).
    void refreshToolCache(`custom server ${id} removed`);
    return { ok: true };
}

// Tools indexed for a server (from mcp_tools), for display in the MCP modal.
export async function getServerTools(id) {
    return getMcpToolsForServer(id);
}

// ── listing ──────────────────────────────────────────────────────────────────

export async function getMcpServers() {
    const enabledServers = await getEnabledMcpServers();
    const customServers = await getCustomMcpServers();
    const metaMap = new Map((await getMcpServersMeta()).map(r => [r.server_name, r]));
    const customMap = new Map(customServers.map(s => [s.id, s]));

    // Enumerate built-in servers from disk as well, so disabled ones (which
    // are not spawned at boot) still show up in the list and can be enabled.
    const builtinCategories = await listBuiltins();

    const allIds = new Set([NATIVE_SERVER, ...builtinCategories.keys(), ...Object.keys(clients), ...customServers.map(s => s.id)]);

    const result = [];
    for (const id of allIds) {
        // The native pack is a built-in listing, not a spawned server: always
        // connected, no command/URL, toggleable but not removable.
        if (id === NATIVE_SERVER) {
            result.push({
                id,
                name: "Native Tools",
                type: "native",
                category: "native",
                command: null,
                args: null,
                url: null,
                authEnv: null,
                enabled: enabledServers.includes(id),
                isCustom: false,
                isConnected: true,
                allowedEnv: metaMap.get(id)?.allowed_env || ""
            });
            continue;
        }

        const custom = customMap.get(id);
        const name = custom ? custom.name : id.split("-").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
        const type = custom ? custom.type : "stdio";
        const isCustom = !!custom;
        const command = custom ? custom.command : null;
        let args = custom ? custom.args : null;
        if (args && typeof args === "string") {
            try { args = JSON.parse(args); } catch (_) {}
        }
        const url = custom ? custom.url : null;
        const meta = metaMap.get(id);

        // User-added servers count as "extended"; the only remaining built-in
        // category is "extended" (native is handled above).
        const category = isCustom ? "extended" : (builtinCategories.get(id) || "extended");

        result.push({
            id,
            name,
            type,
            category,
            command,
            args,
            url,
            authEnv: custom ? (custom.auth_env || null) : null,
            enabled: enabledServers.includes(id),
            isCustom,
            isConnected: isConnected(id),
            allowedEnv: meta?.allowed_env || ""
        });
    }

    return result;
}
