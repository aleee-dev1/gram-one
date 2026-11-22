import test from "node:test";
import assert from "node:assert/strict";
import esmock from "esmock";

import { makeReq, makeRes, silentLog } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Load a fresh auth module (fresh in-memory bootstrap token) with a fake DB.
async function loadAuth({ days = 7, getError = null, failPersist = false } = {}) {
    const state = { tokens: [] };
    const calls = { run: [], get: [] };
    const errorLogs = [];
    const log = { ...silentLog, error: (...args) => errorLogs.push(args) };

    const db = {
        run: async (sql, params = []) => {
            calls.run.push({ sql, params });
            if (failPersist && sql.startsWith("INSERT")) throw new Error("disk full");
            if (sql.startsWith("DELETE FROM auth_tokens WHERE kind = 'bootstrap'")) {
                state.tokens = state.tokens.filter(t => t.kind !== "bootstrap");
            } else if (sql.startsWith("DELETE FROM auth_tokens WHERE kind = 'session'")) {
                state.tokens = state.tokens.filter(t => !(t.kind === "session" && t.expires_at <= params[0]));
            } else if (sql.startsWith("INSERT INTO auth_tokens")) {
                const kind = sql.includes("'bootstrap'") ? "bootstrap" : "session";
                state.tokens.push({ token: params[0], kind, created_at: params[1], expires_at: params[2] });
            }
            return { changes: 1 };
        },
        get: async (sql, params = []) => {
            calls.get.push({ sql, params });
            if (getError) throw getError;
            if (sql.includes("kind = 'session'")) {
                const row = state.tokens.find(t => t.kind === "session" && t.token === params[0]);
                return row ? { expires_at: row.expires_at } : undefined;
            }
            return undefined;
        }
    };

    const mod = await esmock("../src/auth.js", {
        "../src/db/index.js": db,
        "../src/config.js": { authTokenDays: days },
        "../src/logger.js": { log }
    });
    return { ...mod, state, calls, log, errorLogs };
}

const flush = () => new Promise(r => setImmediate(r));

// ── token generation / persistence ────────────────────────────────────────────

test("createBootstrapToken: 64-char hex, unique per run, TTL from config", async () => {
    const auth = await loadAuth({ days: 3 });
    const a = auth.createBootstrapToken();
    await flush(); // let the first token finish persisting before replacing it
    const b = auth.createBootstrapToken();
    await flush();

    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, b);

    const boots = auth.state.tokens.filter(t => t.kind === "bootstrap");
    assert.equal(boots.length, 1, "only one bootstrap token is kept");
    assert.equal(boots[0].token, b, "new bootstrap replaces the old one");
    assert.equal(boots[0].expires_at - boots[0].created_at, 3 * DAY_MS);
    assert.ok(auth.calls.run.some(c => c.sql.includes("kind = 'bootstrap'") && c.sql.startsWith("DELETE")));
});

test("createBootstrapToken: async DB failure is non-fatal", async () => {
    const auth = await loadAuth({ failPersist: true });
    const token = auth.createBootstrapToken();
    await flush();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(auth.errorLogs.length >= 1, "persistence failure is logged, not thrown");
});

// ── timing-safe comparison ────────────────────────────────────────────────────

test("bootstrap query token: rejects non-string, wrong-length and near-miss", async () => {
    const auth = await loadAuth();
    const token = auth.createBootstrapToken();

    const nearMiss = token.slice(0, -1) + (token.endsWith("f") ? "0" : "f");
    for (const bad of [[token], 123, token.slice(0, -1), nearMiss, token + "0"]) {
        let nextCalled = false;
        const res = makeRes();
        await auth.authMiddleware(makeReq({ query: { token: bad } }), res, () => { nextCalled = true; });
        assert.equal(nextCalled, false, `must reject token ${String(bad).slice(0, 20)}`);
        assert.equal(res.statusCode, 401);
    }
});

test("bootstrap query token: exact match exchanges for a session", async () => {
    const auth = await loadAuth();
    const token = auth.createBootstrapToken();

    let nextCalled = false;
    const res = makeRes();
    const req = makeReq({ originalUrl: "/?token=" + token + "&x=1", query: { token } });
    await auth.authMiddleware(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false, "redirects instead of calling next");
    assert.equal(res.cookies.length, 1);
    assert.equal(res.cookies[0].name, "gram_one_session");
    assert.deepEqual(
        { httpOnly: res.cookies[0].options.httpOnly, sameSite: res.cookies[0].options.sameSite, path: res.cookies[0].options.path, maxAge: res.cookies[0].options.maxAge },
        { httpOnly: true, sameSite: "lax", path: "/", maxAge: 7 * DAY_MS }
    );
    assert.deepEqual(res.redirects, ["/?x=1"], "token stripped, other params kept");

    const session = auth.state.tokens.find(t => t.kind === "session");
    assert.ok(session);
    assert.equal(session.token, res.cookies[0].value);
    assert.equal(session.expires_at - session.created_at, 7 * DAY_MS);
});

// ── session validation ────────────────────────────────────────────────────────

test("valid session cookie calls next() and does no bootstrap work", async () => {
    const auth = await loadAuth();
    auth.createBootstrapToken();
    const sessionToken = "a".repeat(64);
    auth.state.tokens.push({
        token: sessionToken, kind: "session",
        created_at: Date.now(), expires_at: Date.now() + DAY_MS
    });

    let nextCalled = false;
    const res = makeRes();
    await auth.authMiddleware(
        makeReq({ headers: { cookie: `foo=bar; gram_one_session = ${sessionToken}` } }),
        res,
        () => { nextCalled = true; }
    );
    assert.equal(nextCalled, true);
    assert.equal(res.cookies.length, 0);
});

test("expired session and bootstrap-kind-as-cookie are rejected with 401 HTML", async () => {
    const auth = await loadAuth();
    const expired = "b".repeat(64);
    auth.state.tokens.push({ token: expired, kind: "session", created_at: 1, expires_at: Date.now() - 1 });
    const bootstrap = auth.createBootstrapToken();

    for (const token of [expired, bootstrap]) {
        const res = makeRes();
        let nextCalled = false;
        await auth.authMiddleware(
            makeReq({ headers: { cookie: `gram_one_session=${token}` } }),
            res,
            () => { nextCalled = true; }
        );
        assert.equal(nextCalled, false);
        assert.equal(res.statusCode, 401);
        assert.equal(res.typeValue, "html");
        assert.match(res.body, /Unauthorized/);
    }
});

test("missing token returns 401; DB failure returns 500 JSON", async () => {
    const plain = await loadAuth();
    const res1 = makeRes();
    await plain.authMiddleware(makeReq(), res1, () => {});
    assert.equal(res1.statusCode, 401);

    const broken = await loadAuth({ getError: new Error("db down") });
    const res2 = makeRes();
    // A cookie is required: isSessionValid() short-circuits on a missing token
    // before touching the DB.
    await broken.authMiddleware(
        makeReq({ headers: { cookie: `gram_one_session=${"c".repeat(64)}` } }),
        res2,
        () => {}
    );
    assert.equal(res2.statusCode, 500);
    assert.deepEqual(res2.body, { error: "db down" });
});

test("createSession purges expired sessions before inserting", async () => {
    const auth = await loadAuth();
    auth.createBootstrapToken();
    auth.state.tokens.push({ token: "old".repeat(20), kind: "session", created_at: 1, expires_at: Date.now() - 5000 });

    const token = auth.createBootstrapToken();
    let nextCalled = false;
    await auth.authMiddleware(makeReq({ query: { token } }), makeRes(), () => { nextCalled = true; });
    await flush();

    assert.ok(auth.calls.run.some(c => c.sql.includes("kind = 'session' AND expires_at <= ?")));
    assert.equal(auth.state.tokens.some(t => t.expires_at < Date.now() && t.kind === "session"), false);
    assert.equal(auth.state.tokens.filter(t => t.kind === "session").length, 1);
});
