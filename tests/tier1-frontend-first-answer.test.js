import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Browser modules import shared helpers as "/js/...". Map those to public/js
// so the same source can be imported under Node.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("/js/")) {
        const url = new URL(specifier.slice(1), ${JSON.stringify(pathToFileURL(root + "/public/").href)}).href;
        return nextResolve(url, context);
    }
    return nextResolve(specifier, context);
}
`));

const reply = data => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => data,
    text: async () => JSON.stringify(data)
});

function setupDom() {
    const html = fs.readFileSync(path.join(root, "public/index/index.html"), "utf8");
    const dom = new JSDOM(html, { url: "http://localhost/", runScripts: "outside-only" });
    const win = dom.window;
    global.window = win;
    global.document = win.document;
    global.localStorage = win.localStorage;
    global.HTMLElement = win.HTMLElement;
    global.matchMedia = win.matchMedia || (() => ({ matches: false, addListener() { } }));
    Object.defineProperty(globalThis, "crypto", {
        value: { randomUUID: () => "tmp-test" }, configurable: true, writable: true
    });

    // Markdown vendor globals + rAF are not loaded in jsdom; tiny stubs keep
    // the streaming renderer working for this DOM-level test.
    global.marked = { lexer: () => [], parse: t => t, setOptions() { }, use() { } };
    global.hljs = { getLanguage: () => null, highlight: t => ({ value: t }) };
    global.DOMPurify = { sanitize: h => h };
    global.requestAnimationFrame = fn => { fn(); return 1; };
    global.cancelAnimationFrame = () => { };

    const streams = [];
    class FakeEventSource {
        constructor(url) { this.url = url; this.listeners = {}; streams.push(this); }
        addEventListener(type, fn) { this.listeners[type] = fn; }
        close() { this.closed = true; }
        emit(type, data) { this.listeners[type]?.({ data: JSON.stringify(data) }); }
    }
    global.EventSource = FakeEventSource;
    win.EventSource = FakeEventSource;

    global.fetch = async (url, options = {}) => {
        const method = options.method || "GET";
        if (String(url).endsWith("/api/conversations") && method === "POST") return reply({ id: 42 });
        if (String(url).includes("/agent/start")) return reply({ runId: 7 });
        if (String(url).includes("/agent/stream")) return reply({});
        if (String(url).endsWith("/api/conversations")) return reply([]);
        if (String(url).includes("/messages")) return reply([]);
        return reply([]);
    };

    return { dom, win, doc: win.document, streams };
}

test("first message in a new global chat is visible without a refresh", async () => {
    const { dom, doc, streams } = setupDom();
    try {
        const { setNewState } = await import("../public/index/js/conversations.js");
        const { sendMessage } = await import("../public/index/js/streaming.js");

        // New Chat hides the transcript in favour of the empty state.
        setNewState();
        assert.equal(doc.getElementById("messages").classList.contains("hidden"), true);
        assert.equal(doc.getElementById("empty-state").classList.contains("hidden"), false);

        doc.getElementById("user-input").value = "hello";
        await sendMessage();

        // Sending must switch back to the transcript, otherwise the answer is
        // rendered into a hidden container and only shows after a refresh.
        assert.equal(doc.getElementById("messages").classList.contains("hidden"), false,
            "transcript is shown on the first send");
        assert.equal(doc.getElementById("empty-state").classList.contains("hidden"), true);

        assert.equal(streams.length, 1, "one agent stream attached");
        assert.equal(streams[0].closed, undefined, "stream stays open");

        // The streamed answer really lands in the visible transcript.
        streams[0].emit("delta", { seq: 1, type: "delta", content: "Hi there" });
        assert.match(doc.getElementById("messages").textContent, /Hi there/);
        streams[0].emit("done", { seq: 2, type: "done" });
    } finally {
        dom.window.close();
    }
});

test("a slow boot restore cannot wipe a run the user already started", async () => {
    const { dom, doc } = setupDom();
    try {
        const { state } = await import("../public/index/js/state.js");
        const { setNewState, setProjectIdleState } = await import("../public/index/js/conversations.js");

        setNewState();
        state.streaming = true;
        doc.getElementById("messages").innerHTML = '<div class="live-answer">in progress</div>';

        // These are exactly the calls a late boot restore can make.
        setNewState();
        setProjectIdleState();

        assert.equal(state.activeConvId, "new", "new-chat context preserved while streaming");
        assert.equal(doc.getElementById("messages").textContent, "in progress", "transcript preserved");
        assert.equal(state.agentStream, null, "no stream to close in this unit-level check");
    } finally {
        dom.window.close();
    }
});
