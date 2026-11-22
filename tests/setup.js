// Global test setup, loaded via `--import` before every test file is evaluated.
//
// Two problems this solves:
//   1. ESM imports are hoisted, so a test file cannot set DB_PATH before
//      src/db/index.js evaluates (it mkdirSync()s and opens the connection at
//      import time). `--import` runs first, so env vars set here win.
//   2. initDb() polls Chroma up to 30x1s before giving up. A tiny fake HTTP
//      server answering heartbeat on the configured chroma port keeps DB tests
//      fast, and its failure to answer collection calls is swallowed by initDb
//      exactly as a real Chroma outage would be.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Per-process temp DB so parallel test files never share state.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gram-one-test-"));
process.env.DB_PATH = path.join(tmp, "main.db");

// Deterministic RAG gating regardless of the developer's shell environment.
process.env.RAG_MIN_TOKENS = "6000";

// Keep the real logger from writing into the project's data/ dir during tests.
fs.mkdirSync(path.join(tmp, "logs"), { recursive: true });

let chromaPort = 3001;
try {
    const config = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));
    chromaPort = Number(config?.ports?.chroma) || chromaPort;
} catch { /* use default */ }

const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    // Heartbeat shape expected by the chromadb SDK; harmless for other paths.
    res.end(JSON.stringify({ "nanosecond heartbeat": Date.now() * 1e6 }));
});
server.unref();
server.on("error", () => { /* a real Chroma may already be listening — fine */ });
server.listen(chromaPort, "127.0.0.1");

process.on("exit", () => {
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
