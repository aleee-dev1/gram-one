import { log } from "../logger.js";
import { NATIVE_SERVER, executeNativeTool } from "../tools/registry.js";

// ── connected-client registry ────────────────────────────────────────────────
// Shared map of live MCP client connections, keyed by server id. Everything
// that runs tools or talks to a server goes through here.

export const clients = {};

export function getClient(id) {
    return clients[id] || null;
}

export function registerClient(id, client) {
    clients[id] = client;
}

export function isConnected(id) {
    return !!clients[id];
}

export async function disconnectClient(id) {
    if (!clients[id]) return false;
    try {
        await clients[id].close();
    } catch (e) {
        log.error("mcp", `Error closing transport for ${id}: ${e.message}`);
    }
    delete clients[id];
    return true;
}

// ── tool access ──────────────────────────────────────────────────────────────

export async function getTools(allowedServers = null) {
    const allTools = [];

    for (const [serverName, client] of Object.entries(clients)) {
        if (allowedServers && !allowedServers.includes(serverName))
            continue;

        try {
            const res = await client.listTools();

            for (const tool of res.tools) {
                allTools.push({
                    type: "function",
                    function: {
                        name: `${serverName}__${tool.name}`,
                        description: tool.description,
                        parameters:
                            tool.inputSchema || {
                                type: "object",
                                properties: {}
                            }
                    }
                });
            }
        } catch (err) {
            log.error("mcp", `Failed to get tools for ${serverName}: ${err.message}`);
        }
    }

    return allTools;
}

export async function executeTool(serverName, toolName, args, ctx = {}) {
    // Native tools are plain in-process functions — no client, no transport.
    // ctx carries per-call context (e.g. the project path that scopes
    // filesystem tools).
    if (serverName === NATIVE_SERVER) {
        return executeNativeTool(toolName, args, ctx);
    }

    const client = getClient(serverName);

    if (!client)
        throw new Error(`Server ${serverName} not found`);

    return client.callTool({
        name: toolName,
        arguments: args
    });
}
