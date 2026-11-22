import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// ── structured server logging ────────────────────────────────────────────────
//
// - Console shows only the minimal status lines (ok/warn/error/info).
//   Colors are applied to the `[tag]` prefix only; the message itself is
//   plain console output.
// - server.log always receives the full log (including verbose `detail`
//   output, raw subprocess output and stacks) with a timestamp, no colors.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const logFile = path.join(__dirname, "../data/server.log");

const colorEnabled = !!process.stdout.isTTY && process.env.NO_COLOR !== "1";
const ANSI = {
    red: "\x1b[31m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    reset: "\x1b[0m"
};

let stream = null;
function fileStream() {
    if (!stream) {
        stream = fs.createWriteStream(logFile, { flags: "a" });
        // Never crash the server over logging failures.
        stream.on("error", () => { });
    }
    return stream;
}

function timestamp() {
    return new Date().toISOString();
}

function prefix(tag, color) {
    if (color && colorEnabled) return `${ANSI[color]}[${tag}]${ANSI.reset}`;
    return `[${tag}]`;
}

function stringify(msg) {
    return typeof msg === "string" ? msg : JSON.stringify(msg);
}

function toFile(tag, msg) {
    try {
        fileStream().write(`[${timestamp()}] [${tag}] ${stringify(msg)}\n`);
    } catch { }
}

function emit(tag, msg, color = null) {
    const text = stringify(msg);
    console.log(`${prefix(tag, color)} ${text}`);
    toFile(tag, text);
}

export const log = {
    /** Success / key status line — green prefix on console. */
    ok: (tag, msg) => emit(tag, msg, "green"),
    /** Neutral status line — plain prefix on console. */
    info: (tag, msg) => emit(tag, msg),
    /** Warning — yellow prefix on console. */
    warn: (tag, msg) => emit(tag, msg, "yellow"),
    /** Failure — red prefix on console. */
    error: (tag, msg) => emit(tag, msg, "red"),
    /** Verbose output: goes to server.log only, never to the console. */
    detail: (tag, msg) => toFile(tag, msg)
};
