import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("old /settings URL is a redirect to the single-page deep link", () => {
    const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
    assert.match(server, /app\.get\("\/settings".*redirect\("\/\?view=settings"\)/);
    assert.equal(server.includes("public/settings"), false, "no separate settings page is served");
    assert.equal(fs.existsSync(path.join(root, "public/settings")), false);
});
