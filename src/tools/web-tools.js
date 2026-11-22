// ── native web tools ─────────────────────────────────────────────────────────
// In-process replacements for the legacy web-mcp stdio server: keyword search
// with provider fallback and Tavily-based scraping. These are the ONLY native
// tools available in global chats (no project) — the gate in tool.service
// decides via NATIVE_WEB_TOOLS. Env vars are read directly from process.env;
// no per-server env allowlist needed anymore (native tools run in-process).

import { searchKeywords, scrape } from "../helpers/web-helper.js";

async function search({ keywords, maxResults = 5 }) {
    return searchKeywords(keywords, Math.min(Math.max(1, maxResults), 10));
}

async function scrapeUrl({ url, query, maxChunks = 3 }) {
    return scrape(url, { query, maxChunks: Math.min(Math.max(1, maxChunks), 5) });
}

const webTools = [
    {
        name: "search",
        description: "Search the internet for current information, webpages, articles, documentation, tutorials, blogs, forums, repositories, products, companies, services, and online resources using keyword queries. Returns relevant search results for web research, fact-checking, troubleshooting, source discovery, and information gathering.",
        inputSchema: {
            type: "object",
            properties: {
                keywords: { type: "string" },
                maxResults: {
                    type: "number",
                    minimum: 1,
                    maximum: 10
                }
            },
            required: ["keywords"]
        },
        execute: search
    },
    {
        name: "scrape",
        description: "Scrape a webpage URL and get a summary of its content. With an optional query, only the content chunks most relevant to that query are returned (a focused summary); without one, the main page content is returned in markdown, capped in length. Useful for reading articles, documentation, guides, and reference pages for content analysis, summarization, research, and question answering.",
        inputSchema: {
            type: "object",
            properties: {
                url: {
                    type: "string",
                    description: "The webpage URL to scrape"
                },
                query: {
                    type: "string",
                    description: "Optional: what you are looking for on the page. When given, the scrape returns a focused summary of the chunks most relevant to this query instead of the full page content."
                },
                maxChunks: {
                    type: "number",
                    minimum: 1,
                    maximum: 5,
                    description: "Only with query: how many relevant content chunks to return (default 3)"
                }
            },
            required: ["url"]
        },
        execute: scrapeUrl
    }
];

export default webTools;
