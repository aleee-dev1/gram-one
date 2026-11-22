import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, "../config.json");

// ── service ports ────────────────────────────────────────────────────────────
// Every service the app runs gets a port from config.json (`ports` section).
// Services without an explicit entry fall back to BASE_PORT + their position
// in SERVICE_ORDER, so adding a new service to the end of that list makes it
// automatically claim the next port in the sequence.

const BASE_PORT = 3000;

/** Allocation order — the position decides the fallback port (3000, 3001, ...). */
const SERVICE_ORDER = ["server", "chroma", "llama-server"];

function readPorts() {
    const defaults = Object.fromEntries(SERVICE_ORDER.map((name, i) => [name, BASE_PORT + i]));
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        return { ...defaults, ...(raw.ports || {}) };
    } catch {
        return defaults;
    }
}

export const ports = readPorts();

// ── auth session lifetime ────────────────────────────────────────────────────
// config.json: "auth_token_days": <n> — how long a browser session stays
// valid after opening the token URL printed at server startup.

const DEFAULT_TOKEN_DAYS = 7;

function readAuthTokenDays() {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        const days = Number(raw.auth_token_days);
        return Number.isFinite(days) && days > 0 ? days : DEFAULT_TOKEN_DAYS;
    } catch {
        return DEFAULT_TOKEN_DAYS;
    }
}

export const authTokenDays = readAuthTokenDays();

/**
 * Returns the port for a service. Known services come from config.json (or the
 * default sequence); anything else gets the first port after the highest one
 * already allocated, so future services slot in behind the existing ones.
 */
export function getPort(service) {
    if (!(service in ports)) {
        const highest = Math.max(BASE_PORT - 1, ...Object.values(ports));
        ports[service] = highest + 1;
    }
    return ports[service];
}
