import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Browser modules import shared helpers as "/js/...". Map those to public/js
// so the same source can be imported under Node for this integration test.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("/js/")) {
        const url = new URL(specifier.slice(1), ${JSON.stringify(pathToFileURL(root + "/public/").href)}).href;
        return nextResolve(url, context);
    }
    return nextResolve(specifier, context);
}
`));

function reply(data) {
    return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => data,
        text: async () => JSON.stringify(data)
    };
}

// A settings view must not swallow chat/project selection: clicking an item in
// the sidebar list brings the chat view back, without needing the Chats /
// Projects tabs. See the folder-picker/nav fixes.
test("picking a chat or project from the sidebar leaves the settings view", async () => {
    const html = fs.readFileSync(path.join(root, "public/index/index.html"), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/", runScripts: "outside-only" });
    const win = dom.window;
    const doc = win.document;

    global.window = win;
    global.document = doc;
    global.localStorage = win.localStorage;
    global.HTMLElement = win.HTMLElement;
    global.matchMedia = win.matchMedia || (() => ({ matches: false, addListener() {} }));
    global.fetch = async url => {
        if (url.includes("/messages")) return reply([]);
        if (url.includes("/chats")) return reply([]);
        if (url.includes("/api/profiles")) return reply([]);
        if (url.includes("/api/providers")) return reply([]);
        if (url.includes("/api/config")) return reply({ rate_limit: 0 });
        if (url.includes("/api/embeddings")) return reply({ configured: false });
        return reply([]);
    };

    const { initSettings } = await import("../public/js/settings/index.js");
    const { state } = await import("../public/index/js/state.js");
    const { renderConvItem } = await import("../public/index/js/conversations.js");
    const { renderProjectsList } = await import("../public/index/js/projects.js");

    initSettings();
    const chat = doc.getElementById("chat-area");
    const settings = doc.getElementById("settings-area");
    const tick = () => new Promise(r => setImmediate(r));

    // Open a bottom settings item: right panel switches away from chat.
    doc.querySelector('[data-settings-tab="profiles"]').click();
    await tick();
    assert.equal(settings.classList.contains("hidden"), false);
    assert.equal(chat.classList.contains("hidden"), true);
    assert.match(win.location.search, /view=settings&tab=profiles/);

    // Clicking a chat in the sidebar must return to the chat view.
    renderConvItem({ id: 1, title: "A chat", profile_id: null, mcp_servers: [] });
    doc.querySelector("#conv-list .conv-item").click();
    await tick();
    assert.equal(chat.classList.contains("hidden"), false, "chat shown after picking a conversation");
    assert.equal(settings.classList.contains("hidden"), true, "settings closed after picking a conversation");
    assert.equal(win.location.search.includes("view=settings"), false);
    assert.equal(doc.querySelector('[data-settings-tab="profiles"]').classList.contains("active"), false);

    // Same for a project: open settings again, then pick a project.
    doc.querySelector('[data-settings-tab="profiles"]').click();
    await tick();
    assert.equal(settings.classList.contains("hidden"), false);
    state.projectsData = [{ id: 9, name: "A project", path: "/tmp/project" }];
    renderProjectsList();
    doc.querySelector("#projects-list .project-item").click();
    await tick();
    assert.equal(chat.classList.contains("hidden"), false, "chat shown after picking a project");
    assert.equal(settings.classList.contains("hidden"), true, "settings closed after picking a project");
    assert.equal(win.location.search.includes("view=settings"), false);

    await tick();
    dom.window.close();
});
