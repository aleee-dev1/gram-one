import crypto from "crypto";
import { run, get } from "./db/index.js";
import { authTokenDays } from "./config.js";
import { log } from "./logger.js";

// ── how auth works ───────────────────────────────────────────────────────────
// Every server run generates a fresh *bootstrap* token, persisted to the
// auth_tokens table (replacing the previous one) and printed as a URL:
//
//     http://localhost:<port>/?token=<bootstrap token>
//
// Opening that URL exchanges it for a *session* token: a row in auth_tokens
// valid for `auth_token_days` (config.json), cached in the browser as an
// httpOnly cookie. Sessions survive server restarts — the printed URL token
// of a later run is irrelevant to a browser that already holds a valid one.

const SESSION_COOKIE = "gram_one_session";
const TOKEN_TTL_MS = authTokenDays * 24 * 60 * 60 * 1000;

function randomToken() {
    return crypto.randomBytes(32).toString("hex");
}

function safeEqual(candidate, expected) {
    if (typeof candidate !== "string" || candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
}

function getCookie(req, name) {
    const header = req.headers.cookie;
    if (!header) return null;
    for (const part of header.split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
    }
    return null;
}

// ── bootstrap token ──────────────────────────────────────────────────────────

let currentBootstrapToken = null;

// Generates the token for this run, synchronously (so the startup URL prints
// right away), and persists it to the DB in the background — the in-memory
// copy is what requests are validated against.
export function createBootstrapToken() {
    currentBootstrapToken = randomToken();
    (async () => {
        try {
            // DB helpers self-initialize; one bootstrap token per run.
            await run("DELETE FROM auth_tokens WHERE kind = 'bootstrap'");
            await run(
                "INSERT INTO auth_tokens (token, kind, created_at, expires_at) VALUES (?, 'bootstrap', ?, ?)",
                [currentBootstrapToken, Date.now(), Date.now() + TOKEN_TTL_MS]
            );
        } catch (err) {
            log.error("auth", `Could not persist bootstrap token: ${err.message}`);
        }
    })();
    return currentBootstrapToken;
}

// ── session tokens ───────────────────────────────────────────────────────────

async function createSession() {
    const token = randomToken();
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    // Opportunistic cleanup of expired sessions.
    try {
        await run("DELETE FROM auth_tokens WHERE kind = 'session' AND expires_at <= ?", [Date.now()]);
    } catch (err) {
        log.warn("auth", `Could not clean up expired sessions: ${err.message}`);
    }
    await run(
        "INSERT INTO auth_tokens (token, kind, created_at, expires_at) VALUES (?, 'session', ?, ?)",
        [token, Date.now(), expiresAt]
    );
    return { token, expiresAt };
}

async function isSessionValid(token) {
    if (!token) return false;
    const row = await get("SELECT expires_at FROM auth_tokens WHERE token = ? AND kind = 'session'", [token]);
    return !!row && row.expires_at > Date.now();
}

// ── middleware ───────────────────────────────────────────────────────────────

export async function authMiddleware(req, res, next) {
    try {
        // 1) Cached browser session — enough on its own.
        if (await isSessionValid(getCookie(req, SESSION_COOKIE))) return next();

        // 2) Bootstrap token in the URL → exchange it for a session, cache
        //    the session in a cookie, and strip the token from the URL.
        if (currentBootstrapToken && safeEqual(req.query.token, currentBootstrapToken)) {
            const session = await createSession();
            res.cookie(SESSION_COOKIE, session.token, {
                httpOnly: true,
                sameSite: "lax",
                path: "/",
                maxAge: TOKEN_TTL_MS
            });
            const url = new URL(req.originalUrl, "http://localhost");
            url.searchParams.delete("token");
            return res.redirect(url.pathname + url.search);
        }

        res.status(401).type("html").send(
            `<!doctype html><html><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#888"><p>Unauthorized &mdash; open the URL printed in the server log to sign in.</p></body></html>`
        );
    } catch (err) {
        log.error("auth", `Auth check failed: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
}
