// web-helper.js — search + scrape providers, native fetch, Node.js ESM
// Only the env-var *names* are stored (Settings → Web); the keys themselves
// are resolved from process.env at call time, so no secret ever reaches the DB.
// Defaults keep working for existing setups that never touched those fields.

import { getConfig, WEB_KEY_ENV_DEFAULTS } from "../db/config.repo.js";

// ── env-var names (not keys) ─────────────────────────────────────────────────

async function webEnvNames() {
    const config = await getConfig().catch(() => null);
    return {
        tavily: config?.tavily_api_key_env?.trim() || WEB_KEY_ENV_DEFAULTS.tavily,
        exa: config?.exa_api_key_env?.trim() || WEB_KEY_ENV_DEFAULTS.exa,
        you: config?.you_api_key_env?.trim() || WEB_KEY_ENV_DEFAULTS.you
    };
}

// ── search providers ─────────────────────────────────────────────────────────

export async function searchTavily(query, { maxResults = 5, envName = WEB_KEY_ENV_DEFAULTS.tavily } = {}) {
    const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            api_key: process.env[envName],
            query,
            search_depth: "basic",
            max_results: maxResults,
        }),
    });

    if (!res.ok) throw new Error(`Tavily ${res.status}: ${await res.text()}`);
    return res.json();
}

export async function searchExa(query, { numResults = 5, envName = WEB_KEY_ENV_DEFAULTS.exa } = {}) {
    const res = await fetch("https://api.exa.ai/search", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-api-key": process.env[envName],
        },
        body: JSON.stringify({
            query,
            type: "auto",
            numResults,
            contents: {
                highlights: true
            }
        }),
    });

    if (!res.ok) throw new Error(`Exa ${res.status}: ${await res.text()}`);
    return res.json();
}

export async function searchYou(query, { count = 5, envName = WEB_KEY_ENV_DEFAULTS.you } = {}) {
    const res = await fetch("https://ydc-index.io/v1/search", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-API-Key": process.env[envName],
        },
        body: JSON.stringify({ query, count, "extraction": { "extraction_mode": "highlights" } }),
    });

    if (!res.ok) throw new Error(`You.com ${res.status}: ${await res.text()}`);
    return res.json();
}

// ── normalized search with fallback chain ────────────────────────────────────
// Flow: Tavily → Exa → You. If one provider fails (missing key, quota,
// network error, ...), the next one is tried.

function searchProviders(env) {
    return [
        {
            name: "tavily",
            envName: env.tavily,
            hasKey: () => !!process.env[env.tavily],
            run: (query, maxResults) => searchTavily(query, { maxResults, envName: env.tavily }),
            normalize: (data, maxResults) =>
                (data.results || []).slice(0, maxResults).map(r => ({
                    title: r.title || "",
                    url: r.url,
                    snippet: r.content || ""
                }))
        },
        {
            name: "exa",
            envName: env.exa,
            hasKey: () => !!process.env[env.exa],
            run: (query, maxResults) => searchExa(query, { numResults: maxResults, envName: env.exa }),
            normalize: (data, maxResults) =>
                (data.results || []).slice(0, maxResults).map(r => ({
                    title: r.title || "",
                    url: r.url,
                    snippet: (r.highlights || []).join(" ... ") || r.text || ""
                }))
        },
        {
            name: "you",
            envName: env.you,
            hasKey: () => !!process.env[env.you],
            run: (query, maxResults) => searchYou(query, { count: maxResults, envName: env.you }),
            normalize: (data, maxResults) =>
                (data.hits || []).slice(0, maxResults).map(h => ({
                    title: h.title || "",
                    url: h.url,
                    snippet: (h.snippets || []).join(" ... ")
                }))
        }
    ];
}

export async function searchKeywords(keywords, maxResults = 5) {
    if (!keywords?.trim()) throw new Error("Empty search query");

    const env = await webEnvNames();
    const errors = [];

    for (const provider of searchProviders(env)) {
        if (!provider.hasKey()) {
            errors.push(`${provider.name}: ${provider.envName} not set`);
            continue;
        }

        try {
            const raw = await provider.run(keywords, maxResults);
            const results = provider.normalize(raw, maxResults);

            if (!results.length) {
                errors.push(`${provider.name}: no results`);
                continue;
            }

            return { source: provider.name, results };
        } catch (err) {
            errors.push(`${provider.name}: ${err.message}`);
        }
    }

    throw new Error(`All search providers failed — ${errors.join(" | ")}`);
}

// ── scrape (Tavily Extract only) ─────────────────────────────────────────────

/**
 * Scrapes a webpage with Tavily Extract.
 *
 * With a `query`, Tavily reranks the page's content chunks against that query
 * and returns the most relevant ones — a focused summary of the page.
 * Without a `query`, the full page content is returned, capped at
 * `maxLength` characters.
 */
export async function scrape(url, { query, maxChunks = 3, maxLength = 6000, extractDepth = "basic" } = {}) {
    if (!url?.trim()) throw new Error("Missing URL");

    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    } catch {
        throw new Error(`Invalid URL: ${url}`);
    }
    if (!/^https?:$/.test(parsedUrl.protocol)) {
        throw new Error(`Only http(s) URLs are supported: ${url}`);
    }

    const env = await webEnvNames();
    if (!process.env[env.tavily]) {
        throw new Error(`${env.tavily} not set`);
    }

    const body = {
        api_key: process.env[env.tavily],
        urls: [url],
        extract_depth: extractDepth,
        format: "markdown"
    };

    // Rerank content chunks against the query for a focused summary
    if (query?.trim()) {
        body.query = query.trim();
        body.chunks_per_source = Math.min(Math.max(maxChunks, 1), 5);
    }

    const res = await fetch("https://api.tavily.com/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`Tavily ${res.status}: ${text}`);
    }

    const data = await res.json();

    // Tavily returns 200 even when the URL fails — check both arrays
    const result = data.results?.[0];
    if (!result?.raw_content) {
        const failed = data.failed_results?.[0];
        throw new Error(failed?.error || "No content extracted from URL");
    }

    let content = result.raw_content;
    if (content.length > maxLength) {
        content = content.slice(0, maxLength) + ` ... [truncated, ${result.raw_content.length} chars total]`;
    }

    return {
        url: result.url || url,
        query: body.query || null,
        content
    };
}
