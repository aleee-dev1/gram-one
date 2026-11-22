/** Renderers for native tool output envelopes. External tools use `text`. **/

import { escapeHtml } from "./state.js";

const DENIAL = "User denied tool execution";

function textOf(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function note(text) {
    return text ? `<span class="tr-note">${escapeHtml(text)}</span>` : "";
}

function empty(text) {
    return `<div class="tr-surface tr-empty">${escapeHtml(text || "No output")}</div>`;
}

// read_file already prefixes every line with "   1: ". Strip that so the
// renderer's own gutter is the single source of line numbers.
function stripLineNumbers(source) {
    return source.split("\n").map(line => line.replace(/^\s*\d+:\s?/, "")).join("\n");
}

const DIR_ICON = '<span class="icon icon-folder-closed" aria-hidden="true"></span>';
const FILE_ICON = '<span class="icon icon-file" aria-hidden="true"></span>';

function entryInfo(entry) {
    if (typeof entry === "string") {
        const dir = entry.endsWith("/");
        return { name: dir ? entry.slice(0, -1) : entry, dir };
    }
    return { name: String(entry?.name ?? ""), dir: entry?.type === "directory" };
}

// 1. read_file — line-numbered source with path / language header.
function code(data, text) {
    const d = data && typeof data === "object" ? data : { text: data };
    const src = stripLineNumbers(typeof d.text === "string" ? d.text : textOf(d.text));
    const path = d.path || "";
    const ext = path.includes(".") ? path.split(".").pop().toLowerCase() : "";
    const lines = src.split("\n").map((line, i) =>
        `<span class="tr-line"><span class="tr-line-no">${i + 1}</span><span class="tr-line-text">${escapeHtml(line)}</span></span>`
    ).join("");
    return `<div class="tr-surface tr-code">
        <div class="tr-code-head"><span class="tr-code-path">${escapeHtml(path || "source")}</span>${note(d.truncated ? "truncated — use offset to continue" : "")}<span class="tr-lang">${escapeHtml(ext)}</span></div>
        <pre class="tr-code-body tr-scrollable">${lines}</pre>
    </div>`;
}

// 2. mutating fs tools — one-line status with the affected path.
function status(data, text, meta, ctx) {
    const d = data && typeof data === "object" ? data : {};
    const message = d.message || text || "";
    const path = d.path || d.source || d.destination || "";
    const failed = ctx?.success === false || message === DENIAL;
    return `<div class="tr-surface tr-status ${failed ? "tr-status-failed" : ""}">
        <span class="tr-status-mark">${failed ? "✕" : "✓"}</span>
        <span class="tr-status-msg">${escapeHtml(message)}</span>
        ${path ? `<span class="tr-status-path">${escapeHtml(path)}</span>` : ""}
    </div>`;
}

// 3. list_directory / search_files / glob.
function list(data, text) {
    const d = data && typeof data === "object" ? data : { entries: Array.isArray(data) ? data : [] };
    const entries = Array.isArray(d.entries) ? d.entries : [];
    if (!entries.length) return empty(text || "No entries");

    const label = d.pattern || d.path || "Files";
    const infos = entries.map(entryInfo);
    const dirs = infos.filter(i => i.dir).length;
    const files = infos.length - dirs;
    const count = `${infos.length} ${infos.length === 1 ? "item" : "items"} · ${dirs} dir${dirs === 1 ? "" : "s"} · ${files} file${files === 1 ? "" : "s"}`;

    return `<div class="tr-surface tr-list">
        <div class="tr-list-head">
            <span class="tr-list-label">${escapeHtml(label)}</span>
            <span class="tr-count">${escapeHtml(count)}</span>
        </div>
        <div class="tr-list-grid tr-scrollable">${infos.map(info => `
            <div class="tr-list-item">
                <span class="tr-list-icon ${info.dir ? "dir" : "file"}">${info.dir ? DIR_ICON : FILE_ICON}</span>
                <span class="tr-list-name">${escapeHtml(info.name)}</span>
            </div>`).join("")}</div>
    </div>`;
}

// 4. stat — key/value card with humanized size and dates.
function keyvalue(data, text, meta) {
    const d = data && typeof data === "object" ? data : {};
    const rows = Object.entries(d).map(([key, value]) => {
        let shown = value;
        if (key === "size") shown = `${value} B${meta?.humanSize ? ` (${meta.humanSize})` : ""}`;
        else if (/created|modified|accessed/i.test(key)) {
            try { shown = new Date(value).toLocaleString(); } catch { /* keep raw */ }
        }
        return `<div class="tr-kv-row"><span class="tr-kv-key">${escapeHtml(key)}</span><span class="tr-kv-val">${escapeHtml(String(shown))}</span></div>`;
    }).join("");
    if (!rows) return empty(text || "No details");
    return `<div class="tr-surface tr-kv">${rows}</div>`;
}

function highlight(line, pattern) {
    const safe = escapeHtml(line);
    if (!pattern) return safe;
    const needle = escapeHtml(pattern);
    if (!needle) return safe;
    const lowered = safe.toLowerCase();
    const target = needle.toLowerCase();
    let out = "", from = 0, idx;
    while ((idx = lowered.indexOf(target, from)) !== -1) {
        out += safe.slice(from, idx) + "<mark>" + safe.slice(idx, idx + needle.length) + "</mark>";
        from = idx + needle.length;
    }
    return out + safe.slice(from);
}

// 5. grep — file groups with matching lines.
function matches(data, text) {
    const d = data && typeof data === "object" ? data : {};
    const groups = Array.isArray(d.matches) ? d.matches : [];
    if (!groups.length) return empty(text || "No matches");
    return `<div class="tr-surface tr-matches tr-scrollable">${groups.map(group => `
        <div class="tr-match-group">
            <div class="tr-match-file">${escapeHtml(group.file || "")}</div>
            ${(group.hits || []).map(hit => `<div class="tr-match-hit"><span class="tr-match-line">${hit.line}</span><code>${highlight(hit.text || "", d.pattern)}</code></div>`).join("")}
        </div>`).join("")}${d.truncated ? `<div class="tr-truncated">${note("results truncated")}</div>` : ""}</div>`;
}

// 6. shell run — exit code + labelled stdout / stderr streams.
function terminal(data, text, meta) {
    const d = data && typeof data === "object" ? data : {};
    const code = d.exitCode ?? meta?.exitCode ?? 0;
    const stdout = d.stdout || "";
    const stderr = d.stderr || "";
    return `<div class="tr-surface tr-term">
        <div class="tr-term-head"><span class="tr-term-label">Terminal</span><span class="tr-term-exit ${Number(code) === 0 ? "ok" : "bad"}">exit ${escapeHtml(String(code))}</span></div>
        <div class="tr-stream-label">stdout</div>
        <pre class="tr-term-stream tr-scrollable">${escapeHtml(stdout || "(empty)")}</pre>
        ${stderr ? `<div class="tr-stream-label tr-stream-err">stderr</div><pre class="tr-term-stream tr-term-err tr-scrollable">${escapeHtml(stderr)}</pre>` : ""}
    </div>`;
}

// 7. web search — result cards with domain + favicon.
function search(data, text) {
    const d = data && typeof data === "object" ? data : {};
    const results = Array.isArray(d.results) ? d.results : [];
    if (!results.length) return empty(text || "No results");
    const metaRow = `${d.source ? `via ${escapeHtml(d.source)}` : ""}${d.source ? " · " : ""}${results.length} ${results.length === 1 ? "result" : "results"}`;
    return `<div class="tr-surface tr-search">
        <div class="tr-search-meta">${metaRow}</div>
        ${results.map(r => {
            const url = r.url || "";
            let domain = "";
            try { domain = new URL(url).hostname.replace(/^www\./, ""); } catch { /* not a URL */ }
            return `<div class="tr-search-card">
                <div class="tr-search-title">
                    ${domain ? `<img src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=32" class="tr-search-favicon" alt="" />` : ""}
                    <a href="${escapeHtml(url || "#")}" target="_blank" rel="noopener">${escapeHtml(r.title || url || "Result")}</a>
                </div>
                ${domain ? `<div class="tr-search-domain">${escapeHtml(domain)}</div>` : ""}
                <div class="tr-search-snippet">${escapeHtml(r.snippet || "")}</div>
            </div>`;
        }).join("")}</div>`;
}

// 8. scrape — sanitized markdown article with source link.
function article(data, text) {
    const d = data && typeof data === "object" ? data : { content: text };
    let body;
    try {
        body = DOMPurify.sanitize(marked.parse(d.content || ""));
    } catch {
        body = `<pre class="tr-raw">${escapeHtml(d.content || "")}</pre>`;
    }
    return `<div class="tr-surface tr-article">
        <div class="tr-article-head"><a href="${escapeHtml(d.url || "#")}" target="_blank" rel="noopener">${escapeHtml(d.url || "Source")}</a>${d.query ? note(`query: ${d.query}`) : ""}</div>
        <div class="tr-article-body tr-scrollable">${body}</div>
    </div>`;
}

// Generic fallback — every external tool and any unrecognized payload.
function raw(data, text) {
    const value = text || textOf(data);
    return `<div class="tr-surface tr-raw-surface"><pre class="tr-raw tr-scrollable">${escapeHtml(value)}</pre></div>`;
}

const RENDERERS = { code, status, list, keyvalue, matches, terminal, search, article };

export const RENDERER_KINDS = Object.keys(RENDERERS);

export function renderToolOutput(result) {
    const kind = result?.kind;
    const renderer = RENDERERS[kind] || raw;
    return renderer(result?.data, result?.text, result?.meta || {}, result);
}
