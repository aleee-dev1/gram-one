#!/usr/bin/env node

import os from "os";
import fs from "fs";
import { execFile } from "child_process";
import util from "util";
import readline from "readline";

const execFileAsync = util.promisify(execFile);

const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");
const res  = (id, result) => send({ jsonrpc: "2.0", id, result });

function ok(data)    { return { success: true,  content: data }; }
function err(msg)    { return { success: false, content: msg }; }
function text(obj)   { return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] }; }

// Every command is spawned with an argument array — no shell, so tool args can
// never be interpreted as shell metacharacters. The builders below additionally
// validate/allowlist values, which also blocks argument injection (a value
// starting with `-` being read as an option).
async function run(cmd, args = []) {
    try {
        const { stdout, stderr } = await execFileAsync(cmd, args, { maxBuffer: 1024 * 1024 * 20 });
        return { success: true, content: { stdout: stdout?.trim(), stderr: stderr?.trim() || "" } };
    } catch (e) {
        return { success: false, content: { stdout: e.stdout?.trim() || "", stderr: e.stderr?.trim() || e.message } };
    }
}

// ── input validation (pure, exported for tests) ───────────────────────────────

export const ALLOWED_SORT_FIELDS = new Set([
    "%cpu", "%mem", "pid", "user", "etime", "state", "comm", "args", "start_time"
]);
const ALLOWED_ACTIONS = new Set(["start", "stop", "restart", "enable", "disable"]);
const ALLOWED_PRIORITIES = new Set([
    "emerg", "alert", "crit", "err", "warning", "notice", "info", "debug",
    "0", "1", "2", "3", "4", "5", "6", "7"
]);
// systemd unit names: letters/digits/_ first, then safe separators. Critically
// disallows leading '-' (option injection), spaces and shell metacharacters.
const UNIT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@:\\-]*$/;
// Relative ("-2h", "yesterday") or absolute dates. No quotes, newlines or ';'.
const SINCE_RE = /^-?[A-Za-z0-9][A-Za-z0-9 _:+,\-./]*$/;

export function isValidUnit(unit) {
    return typeof unit === "string" && UNIT_RE.test(unit);
}
export function isValidPriority(priority) {
    return typeof priority === "string" && ALLOWED_PRIORITIES.has(priority);
}
export function isValidSince(since) {
    return typeof since === "string" && SINCE_RE.test(since);
}
export function clampInt(value, min, max, fallback) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

export function buildProcessesCommand(args = {}) {
    const sort = args.sort ?? "%cpu";
    if (!ALLOWED_SORT_FIELDS.has(sort)) return { error: `invalid sort field: ${sort}` };
    const limit = clampInt(args.limit ?? 20, 1, 200, 20);
    const search = typeof args.search === "string" ? args.search.slice(0, 200) : undefined;
    return {
        cmd: "ps",
        args: ["-eo", "pid,user,%cpu,%mem,etime,state,comm,args", `--sort=-${sort}`],
        limit,
        search
    };
}

export function buildServicesCommand(args = {}) {
    if (args.action || args.unit) {
        if (!ALLOWED_ACTIONS.has(args.action)) return { error: "invalid action" };
        if (!isValidUnit(args.unit)) return { error: "invalid unit" };
        return { cmd: "sudo", args: ["systemctl", args.action, args.unit] };
    }
    return {
        cmd: "systemctl",
        args: ["list-units", "--type=service", "--all", "--no-pager", "--plain", "--no-legend"]
    };
}

export function buildLogsCommand(args = {}) {
    const cmdArgs = ["--output=json"];
    if (args.unit) {
        if (!isValidUnit(args.unit)) return { error: "invalid unit" };
        cmdArgs.push(`-u=${args.unit}`);
    }
    if (args.priority) {
        if (!isValidPriority(args.priority)) return { error: "invalid priority" };
        cmdArgs.push(`-p=${args.priority}`);
    }
    if (args.since) {
        if (!isValidSince(args.since)) return { error: "invalid since" };
        cmdArgs.push(`--since=${args.since}`);
    }
    cmdArgs.push("-n", String(clampInt(args.lines ?? 50, 1, 1000, 50)));
    if (args.follow) cmdArgs.push("-f");
    return { cmd: "journalctl", args: cmdArgs };
}

// ── business logic ────────────────────────────────────────────────────────────

async function systemInfo() {
    try {
        const distro = fs.readFileSync("/etc/os-release", "utf8")
            .split("\n")
            .find(l => l.startsWith("PRETTY_NAME="))
            ?.split("=")[1]
            ?.replace(/"/g, "");

        const virt = await run("systemd-detect-virt");
        const disk = await run("df", ["-h", "/", "--output=size,used,avail,pcent"]);
        const lines = (disk.content.stdout || "").trim().split("\n");
        const parts = (lines.at(-1) || "").split(/\s+/);

        return ok({
            hostname: os.hostname(),
            distro: distro || "unknown",
            kernel: os.release(),
            uptime: os.uptime(),
            cpu: { model: os.cpus()?.[0]?.model, cores: os.cpus().length },
            memory: { total: os.totalmem(), free: os.freemem() },
            disk: { raw: parts },
            virtualization: virt.content.stdout || "none",
            container: fs.existsSync("/.dockerenv")
        });
    } catch (e) {
        return err(e.message);
    }
}

async function systemMetrics() {
    try {
        const load = os.loadavg();
        const net = await run("ip", ["-json", "addr"]);
        return ok({
            cpu: { load_1m: load[0], load_5m: load[1], load_15m: load[2] },
            memory: { total: os.totalmem(), free: os.freemem(), used: os.totalmem() - os.freemem() },
            network: net.success ? JSON.parse(net.content.stdout || "[]") : []
        });
    } catch (e) {
        return err(e.message);
    }
}

async function systemProcesses(args) {
    try {
        const built = buildProcessesCommand(args);
        if (built.error) return err(built.error);
        const r = await run(built.cmd, built.args);
        if (!r.success) return r;

        let parsed = r.content.stdout.split("\n").slice(1).map(l => {
            const p = l.trim().split(/\s+/, 8);
            return { pid: +p[0], user: p[1], cpu: +p[2], mem: +p[3], time: p[4], state: p[5], command: p[6], args: p[7] };
        });
        if (built.search) parsed = parsed.filter(x => JSON.stringify(x).toLowerCase().includes(built.search.toLowerCase()));
        return ok(parsed.slice(0, built.limit));
    } catch (e) {
        return err(e.message);
    }
}

async function systemServices(args) {
    try {
        const built = buildServicesCommand(args);
        if (built.error) return err(built.error);
        const r = await run(built.cmd, built.args);
        if (!r.success) return r;
        if (args?.action) return r;

        const services = r.content.stdout.split("\n").filter(Boolean).map(l => {
            const p = l.trim().split(/\s+/, 5);
            return { unit: p[0], load: p[1], active: p[2], sub: p[3], desc: p[4] };
        });
        return ok(services);
    } catch (e) {
        return err(e.message);
    }
}

async function systemLogs(args) {
    try {
        const built = buildLogsCommand(args);
        if (built.error) return err(built.error);
        const r = await run(built.cmd, built.args);
        if (!r.success) return r;

        const logs = r.content.stdout.split("\n").filter(Boolean)
            .map(l => { try { return JSON.parse(l); } catch { return null; } })
            .filter(Boolean);
        return ok(logs);
    } catch (e) {
        return err(e.message);
    }
}

// ── tools ─────────────────────────────────────────────────────────────────────

const TOOLS = {
    "system.info": {
        description: "Get system information (hostname, distro, kernel, CPU, memory, disk, virtualization)",
        inputSchema: { type: "object", properties: {}, required: [] },
        handler: () => systemInfo()
    },
    "system.metrics": {
        description: "Get live system metrics (CPU load, memory, network interfaces)",
        inputSchema: { type: "object", properties: {}, required: [] },
        handler: () => systemMetrics()
    },
    "system.processes": {
        description: "List running processes with optional filtering and sorting",
        inputSchema: {
            type: "object",
            properties: {
                search: { type: "string" },
                sort:   { type: "string" },
                limit:  { type: "number" }
            },
            required: []
        },
        handler: args => systemProcesses(args)
    },
    "system.services": {
        description: "List systemd services or manage a unit (start/stop/restart/enable/disable)",
        inputSchema: {
            type: "object",
            properties: {
                action: { type: "string" },
                unit:   { type: "string" }
            },
            required: []
        },
        handler: args => systemServices(args)
    },
    "system.logs": {
        description: "Read journald logs with optional filters",
        inputSchema: {
            type: "object",
            properties: {
                unit:     { type: "string" },
                priority: { type: "string" },
                since:    { type: "string" },
                lines:    { type: "number" },
                follow:   { type: "boolean" }
            },
            required: []
        },
        handler: args => systemLogs(args)
    }
};

// ── MCP stdio transport ───────────────────────────────────────────────────────

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on("line", async line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    const { id, method, params } = msg;

    if (method === "initialize") {
        return res(id, {
            protocolVersion: "2024-11-05",
            serverInfo: { name: "linux-sysadmin-mcp", version: "1.1.0" },
            capabilities: { tools: {} }
        });
    }

    if (method === "notifications/initialized") return;

    if (method === "tools/list") {
        return res(id, {
            tools: Object.entries(TOOLS).map(([name, t]) => ({
                name,
                description: t.description,
                inputSchema: t.inputSchema
            }))
        });
    }

    if (method === "tools/call") {
        const { name, arguments: args = {} } = params;
        const tool = TOOLS[name];
        if (!tool) return res(id, text(err("unknown tool")));
        try {
            return res(id, text(await tool.handler(args)));
        } catch (e) {
            return res(id, text(err(e.message)));
        }
    }

    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
