import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { log } from "./logger.js";
import { getPort } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const chromaPath = path.join(__dirname, "../data/chroma-db");
const pidFile = path.join(__dirname, "../data/chroma.pid");
const CHROMA_PORT = getPort("chroma");
const CHROMA_URL = `http://localhost:${CHROMA_PORT}`;

let managed = null; // currently managed child process
let serving = false; // true once a heartbeat confirms Chroma is answering
let handlersRegistered = false;

/** Live status for the Usage dashboard — no host process scan involved. */
export function getChromaStatus() {
    let pid = managed?.pid;
    if (!pid) {
        try { pid = parseInt(fs.readFileSync(pidFile, "utf8"), 10) || null; } catch { }
    }
    return {
        running: !!serving && (pid ? isAlive(pid) : true), // external instances have no pid file
        pid: pid || null,
        managed: !!managed
    };
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

// Best-effort check that a pid actually belongs to a chroma process,
// so we never kill an unrelated process whose pid got reused.
function looksLikeChroma(pid) {
    try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return cmdline.includes("chroma");
    } catch {
        return true; // no /proc available; trust the pid file we wrote
    }
}

function killGroup(pid, signal) {
    // Negative pid kills the whole process group (chroma + any children it spawned)
    try {
        process.kill(-pid, signal);
        return true;
    } catch {
        return false;
    }
}

function rmPidFile() {
    try { fs.rmSync(pidFile, { force: true }); } catch { }
}

async function sleep(ms) {
    await new Promise(r => setTimeout(r, ms));
}

// ── heartbeat check (works with chroma v1 and v2 API paths) ──────────────────

async function heartbeatOnce() {
    for (const endpoint of ["/api/v2/heartbeat", "/api/v1/heartbeat"]) {
        try {
            const r = await fetch(CHROMA_URL + endpoint, { signal: AbortSignal.timeout(1000) });
            if (r.ok) return true;
        } catch { }
    }
    return false;
}

async function waitForHeartbeat(attempts, delayMs) {
    for (let i = 0; i < attempts; i++) {
        if (await heartbeatOnce()) return true;
        await sleep(delayMs);
    }
    return false;
}

// ── stale instance cleanup (chroma orphaned by a previous crashed/killed run) ─

async function cleanupStaleInstance() {
    let pid = null;
    try {
        pid = parseInt(fs.readFileSync(pidFile, "utf8"), 10);
    } catch { }

    rmPidFile();

    if (!pid || !isAlive(pid) || !looksLikeChroma(pid)) return;

    log.detail("chroma", `killing leftover ChromaDB from a previous run (pid ${pid})...`);
    killGroup(pid, "SIGTERM");
    for (let i = 0; i < 20; i++) {
        if (!isAlive(pid)) return;
        await sleep(100);
    }

    log.detail("chroma", `leftover pid ${pid} ignored SIGTERM, force killing (SIGKILL)`);
    killGroup(pid, "SIGKILL");
    for (let i = 0; i < 20; i++) {
        if (!isAlive(pid)) return;
        await sleep(100);
    }
    log.warn("chroma", `could not confirm death of pid ${pid}`);
}

// ── shutdown ─────────────────────────────────────────────────────────────────

export function stopChroma({ force = false } = {}) {
    if (!managed) return;
    serving = false;
    const pid = managed.pid;
    log.detail("chroma", `stopping ChromaDB (pid ${pid}, ${force ? "SIGKILL" : "SIGTERM"})`);

    rmPidFile();
    killGroup(pid, force ? "SIGKILL" : "SIGTERM");

    if (!force) {
        // Escalate to SIGKILL if chroma does not exit after the grace period
        const escalate = () => {
            try {
                if (isAlive(pid)) killGroup(pid, "SIGKILL");
            } catch { }
        };
        const timer = setTimeout(escalate, 1500);
        timer.unref(); // don't keep the process alive just for the fallback
    }
    // `managed` is cleared by the child's own "exit" event once it actually dies
}

function registerShutdownHandlers() {
    if (handlersRegistered) return;
    handlersRegistered = true;

    const shutdown = () => {
        stopChroma(); // SIGTERM now...
        // ...leave a moment for a graceful exit; if chroma is still alive at
        // process exit, the "exit" handler below force-kills it.
        setTimeout(() => process.exit(0), 2000).unref();
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("SIGHUP", shutdown);

    // The "exit" handler must be synchronous: SIGKILL guarantees the child dies.
    process.on("exit", () => stopChroma({ force: true }));
}

// ── startup ──────────────────────────────────────────────────────────────────

export async function startChroma({ reuseExternal = true } = {}) {
    // 1. Reuse an already-running healthy chroma (the user's `npm run chroma`,
    //    or chroma owned by another instance of this app). A working instance
    //    is never killed — only orphans are.
    if (reuseExternal && await waitForHeartbeat(2, 300)) {
        serving = true;
        log.ok("chroma", `Reusing ${chromaPath} at ${CHROMA_PORT} (already running)`);
        return { managed: false };
    }

    // 2. No healthy chroma: kill any leftover orphan from a previous crashed run.
    await cleanupStaleInstance();
    await sleep(300);

    // 3. Spawn chroma in its own process group so we can kill the whole tree.
    const proc = spawn("chroma", ["run", "--path", chromaPath, "--port", String(CHROMA_PORT)], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true
    });
    managed = proc;
    let started = false; // set once the heartbeat succeeds

    // Chroma's own output is noisy — keep it in server.log only.
    proc.stdout.on("data", (data) => {
        const msg = data.toString().trim();
        if (msg) log.detail("chroma", msg);
    });
    proc.stderr.on("data", (data) => {
        const msg = data.toString().trim();
        if (msg) log.detail("chroma", msg);
    });
    proc.on("exit", (code, signal) => {
        log.detail("chroma", `exited with code ${code}${signal ? ` (${signal})` : ""}`);
        if (managed === proc) {
            managed = null;
            // Only announce a stop for an instance that was actually serving;
            // a process that died during startup is reported below instead.
            if (started) log.ok("chroma", `Stopped ${chromaPath} at ${CHROMA_PORT}`);
        }
    });
    proc.on("error", (err) => {
        log.error("chroma", `Could not start ${chromaPath} at ${CHROMA_PORT} — ${err.message}`);
        log.detail("chroma", `spawn/startup failed: ${err.message}`);
    });

    try { fs.writeFileSync(pidFile, String(proc.pid)); } catch (e) {
        log.warn("chroma", `could not write pid file: ${e.message}`);
    }

    registerShutdownHandlers();

    // 4. Wait until it is actually serving before handing control to initDb.
    const up = await waitForHeartbeat(60, 500);
    if (up) {
        started = true;
        serving = true;
        log.ok("chroma", `Started ${chromaPath} at ${CHROMA_PORT}`);
    } else {
        log.error("chroma", `Could not start ${chromaPath} at ${CHROMA_PORT}`);
    }

    return { managed: true, pid: proc.pid };
}
