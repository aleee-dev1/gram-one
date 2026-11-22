// ── manager facade ───────────────────────────────────────────────────────────
// The MCP subsystem is split into focused modules; this file only re-exports
// the public surface so existing imports (`../mcp/manager.js`) keep working.
//
//   registry.js   — shared connected-client map + tool access (getTools,
//                   executeTool)
//   env.js        — per-server env-var allowlist
//   transports.js — stdio / URL (SSE + StreamableHTTP) connections
//   tools.js      — tool indexing / re-indexing / counting
//   servers.js    — server lifecycle: boot, enable/disable, env updates,
//                   custom server add/remove, listing

export { clients, getClient, registerClient, disconnectClient, isConnected, getTools, executeTool } from "./registry.js";
export { parseAllowedEnv, buildServerEnv, getAllowedEnvFor } from "./env.js";
export { connectStdio, connectUrl } from "./transports.js";
export { indexTools, reindexAllTools, countAllTools, withTimeout } from "./tools.js";
export {
    startServer,
    stopServer,
    initMcp,
    setServerEnabled,
    updateServerEnv,
    addCustomServer,
    removeCustomServer,
    getMcpServers,
    getServerTools
} from "./servers.js";
