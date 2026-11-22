import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { log } from "../logger.js";
import { getPort } from "../config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pidFile = path.join(__dirname, "../../data/llama-server.pid");

let managed = null;
let handlersRegistered = false;
let lastStderrLines = [];
// What the currently tracked llama-server is serving, for the status lines.
let serving = null; // { modelPath, port }

export function llamaUrl(port) {
    return `http://localhost:${port}`;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function looksLikeLlamaServer(pid) {
    try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        return cmdline.includes("llama");
    } catch {
        return true; // no /proc available; trust the pid file we wrote
    }
}

function killGroup(pid, signal) {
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

function readPidFile() {
    try {
        return parseInt(fs.readFileSync(pidFile, "utf8"), 10) || null;
    } catch {
        return null;
    }
}

/** Live status for the Usage dashboard — only data the app owns. */
export function getLlamaServerStatus() {
    let pid = managed?.pid ?? readPidFile();
    if (pid && !isAlive(pid)) pid = null;
    return {
        running: !!serving && (pid ? isAlive(pid) : true), // reused external server has no pid
        pid: pid || null,
        managed: !!managed,
        modelPath: serving?.modelPath || null,
        port: serving?.port ? String(serving.port) : null
    };
}

/** Checks the llama-server /health endpoint. 200 = ready, 503 = model still loading. */
export async function isLlamaServerUp(port, timeoutMs = 1000) {
    try {
        const r = await fetch(`${llamaUrl(port)}/health`, { signal: AbortSignal.timeout(timeoutMs) });
        if (r.ok) return { up: true, ready: true };
        if (r.status === 503) return { up: true, ready: false };
        return { up: false, ready: false };
    } catch {
        return { up: false, ready: false };
    }
}

export async function waitForLlamaServer(port, { attempts = 120, delayMs = 500 } = {}) {
    for (let i = 0; i < attempts; i++) {
        const status = await isLlamaServerUp(port);
        if (status.ready) return { ready: true };
        await sleep(delayMs);
    }
    return { ready: false };
}

// ── shutdown ─────────────────────────────────────────────────────────────────

export function stopLlamaServer({ force = false } = {}) {
    // Prefer the process we spawned in this run; fall back to the pid file so
    // a server that was reused from a previous app run can be stopped too.
    const pid = managed?.pid ?? readPidFile();
    if (!pid) return false;
    log.detail("llama-server", `stopping (pid ${pid}, ${force ? "SIGKILL" : "SIGTERM"})`);

    if (serving) {
        log.ok("llama-server", `Stopped serving ${serving.modelPath} for embeddings`);
        serving = null;
    }

    managed = null;
    rmPidFile();
    killGroup(pid, force ? "SIGKILL" : "SIGTERM");

    if (!force) {
        const escalate = () => {
            try {
                if (isAlive(pid)) killGroup(pid, "SIGKILL");
            } catch { }
        };
        const timer = setTimeout(escalate, 1500);
        timer.unref();
    }

    return true;
}

function registerShutdownHandlers() {
    if (handlersRegistered) return;
    handlersRegistered = true;

    const shutdown = () => {
        stopLlamaServer();
        setTimeout(() => process.exit(0), 2000).unref();
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("SIGHUP", shutdown);
    process.on("exit", () => stopLlamaServer({ force: true }));
}

// ── stale instance cleanup (orphaned by a previous crashed run) ──────────────

async function cleanupStaleInstance() {
    const pid = readPidFile();
    rmPidFile();
    if (!pid || !isAlive(pid) || !looksLikeLlamaServer(pid)) return;

    log.detail("llama-server", `killing leftover llama-server from a previous run (pid ${pid})...`);
    killGroup(pid, "SIGTERM");
    for (let i = 0; i < 20; i++) {
        if (!isAlive(pid)) return;
        await sleep(100);
    }
    killGroup(pid, "SIGKILL");
    for (let i = 0; i < 20; i++) {
        if (!isAlive(pid)) return;
        await sleep(100);
    }
}

// ── startup ──────────────────────────────────────────────────────────────────

/**
 * Spawns `llama-server --embeddings --pooling mean -m <modelPath> --port <port>`
 * and waits until it is serving. If a healthy server is already running on the
 * port (started manually or by a previous test), it is reused.
 *
 * @returns {{ reused: boolean, pid: number, ready: boolean, error?: string }}
 */
export async function startLlamaServer({ command, modelPath, port = getPort("llama-server") }) {
    // Reuse a healthy llama-server on the port (started manually, or owned by
    // another instance of this app). Only orphans get cleaned up.
    const existing = await isLlamaServerUp(port);
    if (existing.ready) {
        serving = { modelPath, port };
        log.ok("llama-server", `Serving ${modelPath} for embeddings (reused existing instance)`);
        return { reused: true, pid: readPidFile(), ready: true };
    }
    if (existing.up) {
        // someone else's llama-server is loading on this port — wait for it
        log.detail("llama-server", "a llama-server is already loading on this port, waiting for it");
        const wait = await waitForLlamaServer(port, { attempts: 60, delayMs: 1000 });
        if (wait.ready) {
            serving = { modelPath, port };
            log.ok("llama-server", `Serving ${modelPath} for embeddings (reused existing instance)`);
        }
        return { reused: true, pid: readPidFile(), ready: wait.ready, error: wait.ready ? undefined : "A llama-server is already running on this port but did not become ready in time" };
    }

    await cleanupStaleInstance();
    lastStderrLines = [];
    const proc = spawn(command, [
        "-m", modelPath,
        "--embeddings",
        "--pooling", "mean",
        "--port", String(port)
    ], {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true
    });
    managed = proc;

    // llama-server's own stderr is noisy — keep it in server.log only.
    proc.stderr.on("data", (data) => {
        for (const line of data.toString().split("\n")) {
            const msg = line.trim();
            if (!msg) continue;
            lastStderrLines.push(msg);
            if (lastStderrLines.length > 15) lastStderrLines.shift();
            log.detail("llama-server", msg);
        }
    });
    proc.on("exit", (code, signal) => {
        log.detail("llama-server", `exited with code ${code}${signal ? ` (${signal})` : ""}`);
        if (managed === proc) managed = null;
    });
    proc.on("error", (err) => {
        lastStderrLines.push(err.message);
        log.error("llama-server", `Could not start serving ${modelPath} for embeddings — ${err.message}`);
    });

    try { fs.writeFileSync(pidFile, String(proc.pid)); } catch { }

    registerShutdownHandlers();

    const wait = await waitForLlamaServer(port, { attempts: 120, delayMs: 500 });

    if (!wait.ready) {
        const stillRunning = isAlive(proc.pid);
        let error = stillRunning
            ? "llama-server started but did not become ready within 60s"
            : `llama-server exited during startup`;
        const stderr = lastStderrLines.slice(-5).join(" | ");
        if (stderr) error += ` — ${stderr}`;
        log.error("llama-server", `Could not start serving ${modelPath} for embeddings`);
        log.detail("llama-server", error);
        return { reused: false, pid: proc.pid, ready: false, error };
    }

    serving = { modelPath, port };
    log.ok("llama-server", `Started serving ${modelPath} for embeddings`);

    return { reused: false, pid: proc.pid, ready: true };
}
