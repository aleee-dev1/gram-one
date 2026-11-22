// Shared test fakes. Kept dependency-free so they work in every test file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A chainable mock of the subset of Express' res object the app uses. */
export function makeRes() {
    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        typeValue: null,
        cookies: [],
        redirects: [],
        status(code) { this.statusCode = code; return this; },
        type(value) { this.typeValue = value; return this; },
        setHeader(key, value) { this.headers[key] = value; return this; },
        getHeader(key) { return this.headers[key]; },
        cookie(name, value, options) { this.cookies.push({ name, value, options }); return this; },
        redirect(url) { this.redirects.push(url); return this; },
        json(payload) { this.body = payload; return this; },
        send(payload) { this.body = payload; return this; },
        write() { return this; },
        end() { return this; },
        flushHeaders() { return this; }
    };
    return res;
}

/** A minimal Express req object; callers can override any field. */
export function makeReq(overrides = {}) {
    return {
        headers: {},
        query: {},
        body: {},
        params: {},
        originalUrl: "/",
        method: "GET",
        ...overrides
    };
}

/** Minimal fetch Response-like object for stubbing global fetch. */
export function fakeResponse(payload, status = 200) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => (typeof payload === "string" ? JSON.parse(payload) : payload),
        text: async () => text
    };
}

/** Snapshot/restore selected process.env keys. Returns a restore() function. */
export function guardEnv(keys) {
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    return () => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    };
}

/** A temp directory with a cleanup handle. */
export function tempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gram-one-fixture-"));
    return {
        dir,
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
    };
}

/** A silent logger stub (log.detail included) for esmock definitions. */
export const silentLog = {
    ok() {}, info() {}, warn() {}, error() {}, detail() {}
};

/** Drain an async generator into an array. */
export async function collect(iterable) {
    const out = [];
    for await (const item of iterable) out.push(item);
    return out;
}
