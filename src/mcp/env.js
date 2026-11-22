import { getMcpServerMeta } from "../db/mcp.repo.js";
import { log } from "../logger.js";

// ── per-server env allowlist ─────────────────────────────────────────────────
// The parent process env is NEVER passed wholesale to spawned MCP servers.
// Each server receives a minimal OS baseline plus exactly the env vars
// explicitly allow-listed for it (comma-separated names stored in
// mcp_servers_meta.allowed_env — values always come from process.env).

// Minimal baseline every spawned server gets, regardless of its allowlist —
// without these, node/stdio spawning itself would break.
const BASE_ENV_KEYS = [
    "PATH", "HOME", "TMPDIR", "TEMP", "TMP",
    "LANG", "LC_ALL", "TERM",
    "APPDATA", "SYSTEMROOT", "COMSPEC", "PROGRAMFILES", "USERPROFILE"
];

// Validates a single env var NAME (allow-lists store names, never values).
export function isValidEnvName(name) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

// Parses a comma-separated env var name list. Names must be valid env var
// identifiers — anything else is rejected so a stray value can't be injected.
export function parseAllowedEnv(raw) {
    if (raw == null) return [];
    const rawList = Array.isArray(raw) ? raw : String(raw).split(",");
    const names = [];
    for (const entry of rawList) {
        const name = String(entry).trim();
        if (!name) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            log.warn("mcp", `Ignoring invalid env var name: ${name}`);
            continue;
        }
        if (!names.includes(name)) names.push(name);
    }
    return names;
}

export function buildServerEnv(allowedEnv) {
    const env = {};
    for (const key of BASE_ENV_KEYS) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    for (const name of allowedEnv) {
        if (process.env[name] !== undefined) {
            env[name] = process.env[name];
        } else {
            log.detail("mcp", `Env var ${name} is allow-listed but not set in the app environment, skipping`);
        }
    }
    return env;
}

export async function getAllowedEnvFor(serverName) {
    const meta = await getMcpServerMeta(serverName);
    return parseAllowedEnv(meta?.allowed_env);
}
