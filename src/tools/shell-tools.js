// ── native shell tool ────────────────────────────────────────────────────────
// In-process replacement for the legacy shell-mcp stdio server. Commands run
// with the project's set path as working directory (refused outside project
// chats, same as the filesystem tools). Reports exit code and both streams
// with output capped so a single call can never flood the LLM context.

import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);

const TIMEOUT_MS = 20000;
const MAX_BUFFER = 2 * 1024 * 1024;
const MAX_STREAM_CHARS = 65536;

function cap(text) {
    return text.length > MAX_STREAM_CHARS
        ? text.slice(0, MAX_STREAM_CHARS) + " ... [truncated]"
        : text;
}

async function run({ cmd }, ctx) {
    if (!cmd?.trim()) throw new Error("cmd is required");
    if (!ctx?.projectPath) {
        throw new Error("Shell commands are only available in project chats with a configured path.");
    }

    try {
        const { stdout, stderr } = await execAsync(cmd, {
            cwd: ctx.projectPath,
            timeout: TIMEOUT_MS,
            maxBuffer: MAX_BUFFER,
            shell: "/bin/bash"
        });
        return {
            success: true,
            content: { exitCode: 0, stdout: cap(stdout || ""), stderr: cap(stderr || "") }
        };
    } catch (e) {
        // Non-zero exit, timeout or maxBuffer blowup — the streams captured so
        // far are still the useful part, so they go back to the model.
        return {
            success: false,
            content: {
                exitCode: e.code ?? 1,
                stdout: cap(e.stdout || ""),
                stderr: cap(e.stderr || e.message || "")
            }
        };
    }
}

const shellTools = [
    {
        name: "run",
        description: "Execute a shell command in the project directory (Linux, bash). Supports file management, process control, package installation, system diagnostics, networking, development tools, scripting, and automation workflows. Returns exit code, stdout and stderr. Output is capped; prefer targeted commands over dumping large files.",
        inputSchema: {
            type: "object",
            properties: {
                cmd: { type: "string", description: "The shell command to execute" }
            },
            required: ["cmd"]
        },
        execute: run
    }
];

export default shellTools;
