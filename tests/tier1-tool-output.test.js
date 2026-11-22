import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import esmock from "esmock";

import { describeNative, typedEnvelope, TYPED_RESULT } from "../src/tools/results.js";
import { executeNativeTool } from "../src/tools/registry.js";
import { tempDir, silentLog } from "./helpers.js";

const EXPECTED = {
    read_file: "code",
    write_file: "status", append_file: "status", edit_file: "status", delete_file: "status",
    move_file: "status", copy_file: "status", create_directory: "status", delete_directory: "status",
    list_directory: "list", search_files: "list", glob: "list",
    stat: "keyvalue", grep: "matches", run: "terminal",
    search: "search", scrape: "article"
};

test("every native tool has a renderer kind", () => {
    for (const [name, kind] of Object.entries(EXPECTED)) {
        const d = describeNative(name, "payload", {}, true);
        assert.equal(d.kind, kind, `${name} → ${kind}`);
        assert.equal(typeof d.text, "string", `${name} has agent text`);
        assert.ok(d.meta.tool === name, `${name} carries its name in meta`);
    }
    assert.equal(Object.keys(EXPECTED).length, 17);
});

test("stat is structured for the UI and compact for the model", () => {
    const d = describeNative("stat", {
        size: 2048, isFile: true, isDirectory: false,
        created: "2026-01-01T00:00:00.000Z", modified: "2026-01-02T00:00:00.000Z",
        accessed: "2026-01-03T00:00:00.000Z", mode: "644"
    }, { path: "index.html" }, true);

    assert.equal(d.kind, "keyvalue");
    assert.equal(d.data.size, 2048);
    assert.equal(d.meta.humanSize, "2.0 KB");
    assert.match(d.text, /size=2048/);
    assert.match(d.text, /isFile=true/);
    assert.doesNotMatch(d.text, /\{|\}/, "no JSON braces in the agent-facing text");
});

test("grep output keeps file:line: text lines", () => {
    const d = describeNative("grep", {
        matches: [{ file: "src/a.js", hits: [{ line: 12, text: "  const match = 1;" }] }]
    }, { pattern: "match" }, true);
    assert.equal(d.kind, "matches");
    assert.match(d.text, /src\/a\.js:12: const match = 1;/);
    assert.equal(d.data.pattern, "match");
});

test("executeNativeTool produces typed envelopes from real handlers", async () => {
    const { dir, cleanup } = tempDir();
    try {
        const html = '<!DOCTYPE html>\n<html><body>Hello</body></html>\n';
        await fs.writeFile(`${dir}/page.html`, html, "utf8");
        const ctx = { projectPath: await fs.realpath(dir) };

        const code = await executeNativeTool("read_file", { path: "page.html" }, ctx);
        assert.equal(code[TYPED_RESULT], true);
        assert.equal(code.success, true);
        assert.equal(code.kind, "code");
        assert.equal(code.data.path, "page.html");
        assert.match(code.data.text, /<body>Hello<\/body>/);
        assert.equal(code.text, code.data.text);

        const stat = await executeNativeTool("stat", { path: "page.html" }, ctx);
        assert.equal(stat.kind, "keyvalue");
        assert.match(stat.text, /size=/);

        const listing = await executeNativeTool("list_directory", { path: "." }, ctx);
        assert.equal(listing.kind, "list");
        assert.ok(listing.data.entries.some(e => e.name === "page.html"));

        const written = await executeNativeTool("write_file", { path: "new.txt", content: "hi" }, ctx);
        assert.equal(written.kind, "status");
        assert.equal(written.text, "File written");
    } finally {
        cleanup();
    }
});

test("normalized typed results keep kind/data/text and expose text as content", async () => {
    const envelope = typedEnvelope(describeNative("stat", { size: 10, isFile: true }, {}, true), true);
    const svc = await esmock("../src/services/tool.service.js", {
        "../src/db/messages.repo.js": { saveMessage: async () => 1 },
        "../src/db/conversations.repo.js": { getConversation: async () => ({ project_id: 1 }) },
        "../src/db/projects.repo.js": { getProject: async () => ({ path: "/p" }) },
        "../src/mcp/manager.js": { executeTool: async () => envelope },
        "../src/tools/registry.js": { NATIVE_SERVER: "native", NATIVE_WEB_TOOLS: new Set() },
        "../src/logger.js": { log: silentLog }
    });

    const result = await svc.runToolCall({ convId: 1, name: "native__stat", args: {} });
    assert.equal(result.kind, "keyvalue");
    assert.equal(result.data.size, 10);
    assert.equal(result.text, envelope.text);
    assert.equal(result.content, envelope.text, "legacy content channel mirrors agent text");
});
