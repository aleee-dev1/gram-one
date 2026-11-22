import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import esmock from "esmock";

import { tempDir, guardEnv, silentLog } from "./helpers.js";

import { isValidEnvName, parseAllowedEnv, buildServerEnv } from "../src/mcp/env.js";
import fsTools from "../src/tools/fs-tools.js";
import shellTools from "../src/tools/shell-tools.js";

const fsTool = name => fsTools.find(t => t.name === name).execute;
const shell = shellTools[0].execute;

// ── env allowlist (security control) ──────────────────────────────────────────

test("isValidEnvName: only valid shell identifiers", () => {
    for (const name of ["PATH", "MY_KEY", "_X", "A1"]) assert.equal(isValidEnvName(name), true);
    for (const name of ["1A", "A-B", "A=1", "", "A B", "$(id)", "A;B"]) {
        assert.equal(isValidEnvName(name), false);
    }
});

test("parseAllowedEnv: null/array/comma-string, rejects invalid, dedupes", () => {
    assert.deepEqual(parseAllowedEnv(null), []);
    assert.deepEqual(parseAllowedEnv([" A ", "B", "A", "", "BAD=1"]), ["A", "B"]);
    assert.deepEqual(parseAllowedEnv("FOO, BAR,FOO,,9BAD"), ["FOO", "BAR"]);
});

test("buildServerEnv: baseline + allowlist, never leaks the parent env", () => {
    const restore = guardEnv(["GRAM_SECRET", "PATH", "HOME"]);
    try {
        process.env.GRAM_SECRET = "topsecret";
        process.env.GRAM_ALLOWED = "allowed-value";
        delete process.env.GRAM_OTHER;
        process.env.GRAM_OTHER = "should-not-leak";

        const env = buildServerEnv(["GRAM_ALLOWED", "GRAM_MISSING", "BAD=1"]);
        assert.equal(env.GRAM_ALLOWED, "allowed-value");
        assert.equal(env.GRAM_SECRET, undefined, "unrelated secret must not leak");
        assert.equal(env.GRAM_OTHER, undefined);
        assert.equal(env.GRAM_MISSING, undefined);
        if (process.env.PATH !== undefined) assert.equal(env.PATH, process.env.PATH);
    } finally {
        restore();
    }
});

// ── filesystem containment ────────────────────────────────────────────────────

test("fs tools: relative traversal and absolute outside paths are refused", async () => {
    const { dir, cleanup } = tempDir();
    const outside = path.join(path.dirname(dir), "gram-one-outside-" + path.basename(dir) + ".txt");
    fs.writeFileSync(outside, "secret");
    try {
        const ctx = { projectPath: dir };
        for (const bad of ["../" + path.basename(outside), outside, "../../etc/passwd"]) {
            await assert.rejects(fsTool("read_file")({ path: bad }, ctx), /Access denied/);
        }
    } finally {
        cleanup();
        try { fs.unlinkSync(outside); } catch { /* ignore */ }
    }
});

test("fs tools: symlink escape is refused for read, write and delete", async () => {
    const { dir, cleanup } = tempDir();
    const outside = path.join(path.dirname(dir), "gram-one-outside-" + path.basename(dir) + ".txt");
    fs.writeFileSync(outside, "secret");
    try {
        const ctx = { projectPath: dir };
        fs.symlinkSync(outside, path.join(dir, "escape.txt"));
        await assert.rejects(fsTool("read_file")({ path: "escape.txt" }, ctx), /Access denied/);
        await assert.rejects(fsTool("write_file")({ path: "escape.txt", content: "pwned" }, ctx), /Access denied/);
        await assert.rejects(fsTool("delete_file")({ path: "escape.txt" }, ctx), /Access denied/);
        assert.equal(fs.readFileSync(outside, "utf8"), "secret", "outside file untouched");
    } finally {
        cleanup();
        try { fs.unlinkSync(outside); } catch { /* ignore */ }
    }
});

test("fs tools: sibling-prefix confusion is refused, in-root writes work", async () => {
    const { dir, cleanup } = tempDir();
    const sibling = dir + "-evil";
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "file.txt"), "evil");
    try {
        const ctx = { projectPath: dir };
        await assert.rejects(
            fsTool("read_file")({ path: path.join(sibling, "file.txt") }, ctx),
            /Access denied/
        );
        await fsTool("write_file")({ path: "nested/new.txt", content: "ok" }, ctx);
        assert.equal(fs.readFileSync(path.join(dir, "nested/new.txt"), "utf8"), "ok");
    } finally {
        cleanup();
        fs.rmSync(sibling, { recursive: true, force: true });
    }
});

test("fs tools: edit_file enforces uniqueness and replaceAll", async () => {
    const { dir, cleanup } = tempDir();
    try {
        const ctx = { projectPath: dir };
        const file = path.join(dir, "a.txt");
        fs.writeFileSync(file, "foo bar foo");
        await assert.rejects(
            fsTool("edit_file")({ path: "a.txt", oldString: "foo", newString: "baz" }, ctx),
            /found 2 times/
        );
        await assert.rejects(
            fsTool("edit_file")({ path: "a.txt", oldString: "missing", newString: "baz" }, ctx),
            /not found/
        );
        await fsTool("edit_file")({ path: "a.txt", oldString: "bar", newString: "qux" }, ctx);
        assert.equal(fs.readFileSync(file, "utf8"), "foo qux foo");
        await fsTool("edit_file")({ path: "a.txt", oldString: "foo", newString: "baz", replaceAll: true }, ctx);
        assert.equal(fs.readFileSync(file, "utf8"), "baz qux baz");
    } finally {
        cleanup();
    }
});

test("destructive tools refuse the project root itself (path '.')", async () => {
    const { dir, cleanup } = tempDir();
    try {
        const ctx = { projectPath: dir };
        fs.writeFileSync(path.join(dir, "keep.txt"), "x");
        await assert.rejects(fsTool("delete_directory")({ path: "." }, ctx), /project root directory itself/);
        await assert.rejects(fsTool("delete_file")({ path: "." }, ctx), /project root directory itself/);
        await assert.rejects(fsTool("delete_directory")({ path: fs.realpathSync(dir) }, ctx), /project root directory itself/);
        assert.equal(fs.existsSync(path.join(dir, "keep.txt")), true, "project contents survive");

        // Nested directories remain deletable.
        fs.mkdirSync(path.join(dir, "sub"));
        await fsTool("delete_directory")({ path: "sub" }, ctx);
        assert.equal(fs.existsSync(path.join(dir, "sub")), false);
    } finally {
        cleanup();
    }
});

// ── shell tool ────────────────────────────────────────────────────────────────

test("shell tool: requires cmd and a configured project path", async () => {
    await assert.rejects(shell({}, { projectPath: "/tmp" }), /cmd is required/);
    await assert.rejects(shell({ cmd: "pwd" }, {}), /project chats with a configured path/);
});

test("shell tool: runs in cwd, reports non-zero exit, caps output", async () => {
    const { dir, cleanup } = tempDir();
    try {
        const ctx = { projectPath: fs.realpathSync(dir) };

        const ok = await shell({ cmd: "pwd" }, ctx);
        assert.equal(ok.success, true);
        assert.equal(ok.content.exitCode, 0);
        assert.equal(ok.content.stdout.trim(), ctx.projectPath);

        const fail = await shell({ cmd: "exit 7" }, ctx);
        assert.equal(fail.success, false);
        assert.equal(fail.content.exitCode, 7);

        const big = await shell({ cmd: "head -c 70000 /dev/zero | tr '\\0' 'x'" }, ctx);
        assert.equal(big.success, true);
        assert.ok(big.content.stdout.endsWith(" ... [truncated]"));
        assert.ok(big.content.stdout.length <= 65536 + 20);

        const escape = await shell({ cmd: "pwd && cd / && pwd" }, ctx);
        assert.equal(escape.success, true, "KNOWN GAP: cwd is not a sandbox");
        assert.match(escape.content.stdout, /\n\//);
    } finally {
        cleanup();
    }
});

// ── tool.service: dispatch, denial and result normalization ───────────────────

async function loadToolService({ conv = {}, project = null, exec = async () => ({}) } = {}) {
    const saved = [];
    const execCalls = [];
    const log = { ...silentLog };
    const mod = await esmock("../src/services/tool.service.js", {
        "../src/db/messages.repo.js": {
            saveMessage: async (...args) => { saved.push(args); return 1; }
        },
        "../src/db/conversations.repo.js": {
            getConversation: async () => conv
        },
        "../src/db/projects.repo.js": {
            getProject: async () => project
        },
        "../src/mcp/manager.js": {
            executeTool: async (...args) => { execCalls.push(args); return exec(...args); }
        },
        "../src/tools/registry.js": {
            NATIVE_SERVER: "native",
            NATIVE_WEB_TOOLS: new Set(["search", "scrape"])
        },
        "../src/logger.js": { log }
    });
    return { ...mod, saved, execCalls };
}

test("runToolCall: denial sentinel blocks execution and persists a denial", async () => {
    const svc = await loadToolService({ conv: { project_id: 1 }, project: { path: "/proj" } });
    const result = await svc.runToolCall({
        convId: 9, name: "native__run", toolCallId: "tc1",
        args: '{"error":"User denied tool execution"}'
    });
    assert.deepEqual(result, { success: false, content: "User denied tool execution" });
    assert.equal(svc.execCalls.length, 0);
    assert.equal(svc.saved.length, 1);
    assert.deepEqual(svc.saved[0].slice(0, 4), [9, "tool", JSON.stringify(result), 0]);
    assert.deepEqual(svc.saved[0][5], { tool_call_id: "tc1", tool_name: "native__run" });
});

test("runToolCall: global chats block non-web tools but allow native web tools", async () => {
    const denied = await loadToolService({ conv: {} });
    const r1 = await denied.runToolCall({ convId: 1, name: "native__run", args: {} });
    assert.equal(r1.success, false);
    assert.match(r1.content, /only available in project chats/);
    assert.equal(denied.execCalls.length, 0);

    const allowed = await loadToolService({ conv: {}, exec: async () => ({ content: "web result" }) });
    const r2 = await allowed.runToolCall({ convId: 1, name: "native__search", args: { keywords: "x" } });
    assert.equal(r2.success, true);
    assert.equal(allowed.execCalls.length, 1);
    assert.deepEqual(allowed.execCalls[0], ["native", "search", { keywords: "x" }, {}]);
});

test("runToolCall: project path is passed as native tool context", async () => {
    const svc = await loadToolService({ conv: { project_id: 3 }, project: { path: "/proj" } });
    await svc.runToolCall({ convId: 1, name: "native__read_file", args: '{"path":"a.txt"}' });
    assert.deepEqual(svc.execCalls[0][3], { projectPath: "/proj" });
    assert.deepEqual(svc.execCalls[0][2], { path: "a.txt" }, "JSON-string args are parsed");
});

test("runToolCall: normalizeToolResult handles MCP text wrappers and error flags", async () => {
    const env = (success, content, data, text) => ({ success, content, kind: "text", data, text, meta: {} });
    const cases = [
        [{ content: [{ type: "text", text: '{"success":false,"content":"boom"}' }] }, env(false, "boom", "boom", "boom")],
        [{ isError: true, content: "bad" }, env(false, "bad", "bad", "bad")],
        [{ content: { lines: [1, 2] } }, env(true, { lines: [1, 2] }, { lines: [1, 2] }, '{"lines":[1,2]}')],
        [{ content: [{ type: "text", text: "plain text" }] }, env(true, "plain text", "plain text", "plain text")],
        [{ error: "oops" }, env(false, "oops", "oops", "oops")]
    ];
    for (const [raw, expected] of cases) {
        const svc = await loadToolService({ conv: { project_id: 1 }, project: { path: "/p" }, exec: async () => raw });
        const result = await svc.runToolCall({ convId: 1, name: "native__run", args: {} });
        assert.deepEqual(result, expected);
    }
});

test("runToolCall: hard execute errors are saved then rethrown", async () => {
    const svc = await loadToolService({
        conv: { project_id: 1 },
        project: { path: "/p" },
        exec: async () => { throw new Error("kaboom"); }
    });
    await assert.rejects(
        svc.runToolCall({ convId: 1, name: "native__run", toolCallId: "tc", args: {} }),
        /kaboom/
    );
    assert.deepEqual(JSON.parse(svc.saved[0][2]), { success: false, content: "kaboom" });
});
