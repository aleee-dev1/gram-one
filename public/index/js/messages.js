/** Message bubbles, unified tool execution blocks and result rendering. **/

import { setToolPermission } from "./api.js";
import { state, $, domPurifyConfig, escapeHtml, scrollToBottom, getChatScopeKey } from "./state.js";
import { enhanceSelect } from "/js/select.js";
import { renderToolOutput } from "./tool-renderers.js";

const RESULT_LABELS = {
    code: "Source", status: "Result", list: "Files", keyvalue: "Details",
    matches: "Matches", terminal: "Output", search: "Results", article: "Article", text: "Output"
};

const PERMISSION_OPTIONS = [
    ["confirm", "Ask every time"],
    ["chat", "Allow for this chat"],
    ["project", "Allow for this project"],
    ["global", "Allow for all projects"]
];

// Remember the last expand/collapse choice for auto-executed tool boxes.
// Boxes that need confirmation always start expanded — a pending decision
// must never be hidden. Preference applies to all auto tool kinds.
const AUTO_EXPAND_KEY = "gram-one-tool-auto-expanded";
let autoExpand = true;
try { autoExpand = localStorage.getItem(AUTO_EXPAND_KEY) !== "false"; } catch { /* no storage */ }
function rememberAutoExpand(value) {
    autoExpand = value;
    try { localStorage.setItem(AUTO_EXPAND_KEY, String(value)); } catch { /* no storage */ }
}

const SERVER_LABELS = {
    native: "Built-in", "apt-mcp": "APT", "ssh-mcp": "SSH", "shell-mcp": "Shell",
    "fs-mcp": "Filesystem", "sysinfo-mcp": "System info", "coder-mcp": "Coder",
    "network-mcp": "Network", "web-mcp": "Web"
};
const TOOL_LABELS = {
    run: "Run command", search: "Web search", scrape: "Read webpage",
    install: "Install package", remove: "Remove package", update: "Update packages",
    read_file: "Read file", write_file: "Write file", delete_file: "Delete file",
    list_dir: "List directory"
};
const RISK_RE = /(shell|apt|ssh|delete|remove|write|edit|exec|coder|install)/i;

const GEAR_ICON = '<span class="icon icon-settings" aria-hidden="true"></span>';
const WARN_ICON = '<span class="icon icon-warning-sm" aria-hidden="true"></span>';
const CHEVRON = '<span class="icon icon-chevron-down tool-block-chevron" aria-hidden="true"></span>';

function wireCopyButton(button, value) {
    if (!button) return;
    button.addEventListener('click', async () => {
        try { await navigator.clipboard?.writeText(value); } catch { /* clipboard unavailable */ }
        button.textContent = "Copied";
        button.classList.add('is-copied');
        setTimeout(() => {
            button.textContent = "Copy";
            button.classList.remove('is-copied');
        }, 1500);
    });
}

function permissionContext() {
    return {
        chat_scope_key: getChatScopeKey(),
        project_id: state.activeProjectId
    };
}

function permissionOptions(level) {
    return PERMISSION_OPTIONS
        .map(([value, label]) => `<option value="${value}"${value === level ? " selected" : ""}>${label}</option>`)
        .join("");
}

function wirePermissionSelect(select, toolName, level, root) {
    enhanceSelect(select);
    let previous = level;
    select.addEventListener("change", async () => {
        const next = select.value;
        const errorEl = root.querySelector('.perm-error');
        try {
            await setToolPermission({ tool_name: toolName, level: next, ...permissionContext() });
            previous = next;
            if (errorEl) errorEl.classList.add('hidden');
        } catch (err) {
            select.value = previous;
            if (errorEl) {
                errorEl.textContent = err.message;
                errorEl.classList.remove('hidden');
            }
        }
    });
}

function titleCase(value) {
    return String(value).replace(/[._-]/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function humanizeTool(fullName) {
    const parts = String(fullName || "").split("__");
    const server = parts.shift() || "";
    const tool = parts.join("__");
    return {
        server: SERVER_LABELS[server] || titleCase(server.replace(/-mcp$/, "")),
        name: TOOL_LABELS[tool] || titleCase(tool),
        raw: fullName
    };
}

function toolRisk(fullName) {
    return RISK_RE.test(String(fullName || ""))
        ? "Runs on your system — check the arguments before allowing."
        : "";
}

function statusChip(kind, text) {
    const cls = { pending: "status-pending", running: "status-running", done: "status-done", error: "status-error", denied: "status-denied", auto: "status-auto" }[kind] || "";
    const spinner = kind === "running" ? '<span class="chip-spinner"></span>' : "";
    return `<span class="status-chip ${cls}">${spinner}${escapeHtml(text)}</span>`;
}

function parseArgs(value) {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return value; }
}

function prettyArgs(value) {
    const v = parseArgs(value);
    if (v == null || v === "") return "";
    return typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

function argsToGrid(value) {
    const v = parseArgs(value);
    if (v == null || v === "") return '<span class="tool-args-empty">No arguments</span>';
    if (typeof v !== "object" || Array.isArray(v)) {
        return `<div class="tool-args-row"><span class="tool-args-value">${escapeHtml(String(v))}</span></div>`;
    }
    const entries = Object.entries(v);
    if (!entries.length) return '<span class="tool-args-empty">No arguments</span>';
    return entries.map(([key, val]) => `
        <div class="tool-args-row">
            <span class="tool-args-key">${escapeHtml(key)}</span>
            <span class="tool-args-value">${escapeHtml(typeof val === "string" ? val : JSON.stringify(val))}</span>
        </div>`).join("");
}

function argsPreview(args) {
    const v = parseArgs(args);
    if (v == null || v === "") return "none";
    if (typeof v !== "object" || Array.isArray(v)) return String(v).slice(0, 60);
    const entries = Object.entries(v);
    if (!entries.length) return "none";
    return entries
        .map(([key, val]) => `${key}=${typeof val === "string" ? val : JSON.stringify(val)}`)
        .join(" · ")
        .slice(0, 90);
}

function asDisplay(value) {
    if (typeof value === "string") return value;
    if (value == null) return "";
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function resultBodyHtml(r) {
    return renderToolOutput(r);
}

function parseToolResult(content, toolNameRaw = "") {
    let p = null;
    try { p = typeof content === "string" ? JSON.parse(content) : content; } catch { /* plain text */ }

    // Typed envelope produced by tool.service for native tools (and forced
    // `text` for external ones).
    if (p && typeof p === "object" && typeof p.kind === "string") {
        const display = asDisplay(p.text ?? p.content ?? p.data);
        const denied = p.error === "User denied tool execution" || display === "User denied tool execution";
        const summary = p.kind === "search" && Array.isArray(p.data?.results)
            ? `${p.data.results.length} results`
            : display.slice(0, 140);
        return {
            success: p.success !== false && !denied,
            denied,
            kind: p.kind,
            data: p.data,
            text: p.text ?? display,
            meta: p.meta || {},
            display,
            summary
        };
    }

    // Legacy/plain results: denial sentinels, old tool messages, external
    // results saved before the envelope existed, and direct error paths.
    let success = true, denied = false;
    let display = typeof content === "string" ? content : asDisplay(content);
    let data = display, text = display, kind = "text";

    if (p && typeof p === "object") {
        if (p.error === "User denied tool execution" || display === "User denied tool execution") denied = true;
        success = p.success !== false && !denied;
        display = typeof p.content === "string" ? p.content : asDisplay(p.content);
        data = p.content;
        text = display;

        let resultsData = null;
        let rawParsed = typeof p.content === "string" ? null : p.content;
        if (typeof p.content === "string") {
            try { rawParsed = JSON.parse(p.content); } catch { /* not JSON */ }
        }
        if (rawParsed && typeof rawParsed === "object") {
            if (Array.isArray(rawParsed)) resultsData = rawParsed;
            else if (Array.isArray(rawParsed.results)) resultsData = rawParsed.results;
            else if (Array.isArray(rawParsed.data)) resultsData = rawParsed.data;
        }
        if (resultsData?.length && (resultsData[0].url || resultsData[0].link)
            && toolNameRaw.toLowerCase().includes("search")) {
            kind = "search";
            data = { results: resultsData };
        }
    }

    const summary = kind === "search" && Array.isArray(data?.results)
        ? `${data.results.length} results`
        : display.slice(0, 140);
    return { success, denied, kind, data, text, meta: {}, display, summary };
}

// ── message bubbles ───────────────────────────────────────────────────────────

export function appendMessage(role, content = "", options = null) {
    const wrap = document.createElement("div");
    wrap.className = "message";
    if (options?.messageId != null) wrap.dataset.messageId = options.messageId;

    let avatarHtml;
    if (role === 'user') {
        avatarHtml = '<span class="icon icon-user" aria-hidden="true"></span>';
    } else if (role === 'tool') {
        avatarHtml = '<span class="icon icon-settings" aria-hidden="true"></span>';
    } else {
        // Project chats run the agent loop; global chats are single-call
        // assistants. bot.svg is intentionally kept for future use.
        avatarHtml = `<span class="icon ${state.activeProjectId ? "icon-agent" : "icon-assistant"}" aria-hidden="true"></span>`;
    }

    wrap.innerHTML = `
        <div class="message-avatar avatar avatar-md ${role === 'tool' ? 'tool-avatar' : ''}">${avatarHtml}</div>
        <div class="message-content">
            <div class="message-bubble"></div>
            <div class="tools-container"></div>
        </div>`;

    const bubble = wrap.querySelector(".message-bubble");
    if (role === "assistant") bubble.innerHTML = DOMPurify.sanitize(marked.parse(content), domPurifyConfig);
    else if (role === "tool") renderToolResult(bubble, content, options?.tool_name);
    else bubble.textContent = content;

    const toolsContainer = wrap.querySelector(".tools-container");

    $("messages").appendChild(wrap);
    return { bubble, toolsContainer, contentWrap: wrap.querySelector(".message-content") };
}

/** Legacy standalone tool-result bubble (used for orphan results in history). */
export function renderToolResult(el, content, toolNameRaw = "") {
    const r = parseToolResult(content, toolNameRaw);
    const indicatorColor = r.success ? 'bg-status-success' : 'bg-status-error';
    const parts = String(toolNameRaw || "").split("__");
    const serverName = parts.length > 1 ? parts.shift() : "Unknown";
    const toolName = parts.length ? parts.join("__") : (toolNameRaw || "Unknown");
    const headerText = toolNameRaw ? `${escapeHtml(serverName)} / ${escapeHtml(toolName)}` : "Tool Result";
    const contentClass = r.kind === "search" ? "" : "hidden";
    const chevronClass = r.kind === "search" ? "rotated" : "";

    el.innerHTML = `
        <div class="tool-result">
            <div class="tool-result-header">
                <div class="tool-result-title">
                    <span class="status-dot ${indicatorColor}"></span>
                    ${headerText}
                </div>
                <div class="tool-result-header-actions">
                    <button type="button" class="tool-copy-btn" title="Copy result">Copy</button>
                    <span class="icon icon-chevron-down-sm tool-result-chevron ${chevronClass}" aria-hidden="true"></span>
                </div>
            </div>
            <div class="tool-result-content ${contentClass}">
                ${resultBodyHtml(r)}
            </div>
        </div>`;

    const legacyCopy = el.querySelector('.tool-copy-btn');
    if (legacyCopy) {
        legacyCopy.addEventListener('click', e => e.stopPropagation());
        wireCopyButton(legacyCopy, r.display);
    }

    const header = el.querySelector('.tool-result-header');
    const contentEl = el.querySelector('.tool-result-content');
    const chevron = header.querySelector('.icon');
    header.onclick = () => {
        contentEl.classList.toggle('hidden');
        chevron.classList.toggle('rotated');
    };
}

// ── unified tool execution block ──────────────────────────────────────────────

function createToolBlock(container, { tc, executed = false, approvalToken = null, level = "confirm", onResolved = null, auto = false, onDecide = null, showPermission = true, editable = false } = {}) {
    const name = tc?.function?.name || "unknown";
    const args = tc?.function?.arguments || "";
    const meta = humanizeTool(name);
    const risk = toolRisk(name);
    const startedAt = performance.now();

    const argsCollapsed = executed || auto;
    const wrap = document.createElement("div");
    wrap.className = "tool-block" + (risk ? " tool-block-warn" : "") + (auto ? " tool-block-auto" : "");
    wrap.innerHTML = `
        <button type="button" class="tool-block-head" aria-expanded="true">
            <span class="tool-block-icon">${GEAR_ICON}</span>
            <span class="tool-block-title">
                <span class="tool-block-server">${escapeHtml(meta.server)}</span>
                <span class="tool-block-dot">·</span>
                <span class="tool-block-name">${escapeHtml(meta.name)}</span>
            </span>
            <span class="tool-block-spacer"></span>
            ${risk ? `<span class="tool-block-risk-chip" title="${escapeHtml(risk)}">${WARN_ICON}<span>System tool</span></span>` : ''}
            <span class="tool-block-status" aria-live="polite"></span>
            ${CHEVRON}
        </button>
        <div class="tool-block-body">
            <div class="tool-args ${argsCollapsed ? "is-collapsed" : ""}">
                <button type="button" class="tool-args-toggle" aria-expanded="${!argsCollapsed}">
                    <span class="icon icon-chevron-right tool-args-caret" aria-hidden="true"></span>
                    <span class="tool-args-label">Arguments</span>
                    <span class="tool-args-preview">${escapeHtml(argsPreview(args))}</span>
                </button>
                <div class="tool-args-body ${argsCollapsed ? "hidden" : ""}">
                    <div class="tool-args-grid">${argsToGrid(args)}</div>
                    <button type="button" class="tool-block-raw-toggle">Raw JSON</button>
                    <pre class="tool-args-raw hidden">${escapeHtml(prettyArgs(args))}</pre>
                </div>
            </div>
            ${editable && !executed && !auto ? `
            <div class="tool-args-edit-wrap">
                <label class="tool-args-edit-label">Edit arguments (JSON)</label>
                <textarea class="tool-args-edit" rows="4" spellcheck="false">${escapeHtml(prettyArgs(args))}</textarea>
                <span class="tool-args-error hidden"></span>
            </div>` : ''}
            ${!executed && !auto ? `
            <div class="tool-block-controls">
                <button class="allow-btn btn-primary">Allow</button>
                <button class="deny-btn btn-ghost">Deny</button>
                ${showPermission ? `
                <span class="tool-inline-perm">
                    <label>Auto-run:</label>
                    <span class="select-wrapper">
                        <select class="tool-permission-select select" aria-label="Auto-execute permission">${permissionOptions(level)}</select>
                    </span>
                    <span class="perm-error hidden"></span>
                </span>` : ''}
            </div>` : ''}
            <div class="tool-block-result hidden"></div>
        </div>`;

    container.appendChild(wrap);

    const head = wrap.querySelector('.tool-block-head');
    const body = wrap.querySelector('.tool-block-body');
    const statusEl = wrap.querySelector('.tool-block-status');
    const resultEl = wrap.querySelector('.tool-block-result');
    const controlsEl = wrap.querySelector('.tool-block-controls');
    let expanded = auto ? autoExpand : true;
    let userToggled = false;

    if (!expanded) {
        body.classList.add('hidden');
        head.setAttribute('aria-expanded', 'false');
    }

    head.addEventListener('click', () => {
        expanded = !expanded;
        userToggled = true;
        body.classList.toggle('hidden', !expanded);
        head.setAttribute('aria-expanded', String(expanded));
        if (auto) rememberAutoExpand(expanded);
    });

    const argsToggle = wrap.querySelector('.tool-args-toggle');
    argsToggle.addEventListener('click', () => {
        const argsBody = wrap.querySelector('.tool-args-body');
        const nowCollapsed = !argsBody.classList.contains('hidden');
        argsBody.classList.toggle('hidden', nowCollapsed);
        argsToggle.closest('.tool-args').classList.toggle('is-collapsed', nowCollapsed);
        argsToggle.setAttribute('aria-expanded', String(!nowCollapsed));
    });

    wrap.querySelector('.tool-block-raw-toggle').addEventListener('click', () => {
        const grid = wrap.querySelector('.tool-args-grid');
        const raw = wrap.querySelector('.tool-args-raw');
        const showingRaw = !raw.classList.contains('hidden');
        raw.classList.toggle('hidden', showingRaw);
        grid.classList.toggle('hidden', !showingRaw);
        wrap.querySelector('.tool-block-raw-toggle').textContent = showingRaw ? "Raw JSON" : "Key / value";
    });

    function setStatus(kind, text) {
        statusEl.innerHTML = statusChip(kind, text);
    }

    function collapse() {
        if (userToggled || !expanded) return;
        expanded = false;
        body.classList.add('hidden');
        head.setAttribute('aria-expanded', 'false');
    }

    function setRunning() {
        setStatus("running", "Running");
    }

    function setResult(content) {
        const r = parseToolResult(content, name);
        const ms = Math.round(performance.now() - startedAt);
        const kind = r.denied ? "denied" : (r.success ? (auto ? "auto" : "done") : "error");
        const elapsed = ms > 0 ? ` · ${(ms / 1000).toFixed(1)}s` : "";
        const text = r.denied ? "Denied"
            : r.success ? (auto ? `Auto-allowed${elapsed}` : `Done${elapsed}`)
                : "Failed";
        setStatus(kind, text);
        // The decision is over — Allow / Deny and the permission dropdown no
        // longer apply to this call.
        controlsEl?.remove();
        resultEl.classList.remove('hidden');
        resultEl.innerHTML = `
            <div class="tr-result-head">
                <span class="tr-result-label">${RESULT_LABELS[r.kind] || "Result"}</span>
                <button type="button" class="tool-copy-btn" title="Copy result">Copy</button>
            </div>
            ${resultBodyHtml(r)}`;
        wireCopyButton(resultEl.querySelector('.tool-copy-btn'), r.display);
        // Keep detailed outputs visible; auto boxes follow the user's saved
        // preference and are never auto-collapsed.
        if (!auto && (r.kind === "status" || r.kind === "text")) setTimeout(collapse, 700);
    }

    if (auto) setStatus("auto", "Auto-allowed");
    else if (executed) setStatus("done", "Done");
    else setStatus("pending", "Needs approval");

    if (!executed && !auto) {
        if (showPermission) wirePermissionSelect(wrap.querySelector('.tool-permission-select'), name, level, wrap);
        const decide = (allowed) => {
            let editedArgs = null;
            if (allowed && editable) {
                const raw = wrap.querySelector('.tool-args-edit')?.value ?? '';
                try {
                    const parsed = JSON.parse(raw);
                    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                        throw new Error("Arguments must be a JSON object");
                    }
                    editedArgs = parsed;
                } catch (err) {
                    const errEl = wrap.querySelector('.tool-args-error');
                    if (errEl) {
                        errEl.textContent = err.message;
                        errEl.classList.remove('hidden');
                    }
                    return;
                }
            }
            if (allowed) setRunning();
            else setStatus("running", "Denying");
            const decision = { allowed, tc, block, wrap };
            if (editedArgs) decision.args = editedArgs;
            // Every pending block in the agent loop supplies onDecide.
            onDecide?.(decision);
        };
        wrap.querySelector('.allow-btn').onclick = () => decide(true);
        wrap.querySelector('.deny-btn').onclick = () => decide(false);
    }

    const block = { el: wrap, setStatus, setResult, setRunning, collapse };
    return block;
}

/** Pending call awaiting a decision. Returns a block handle. */
export function appendToolCallUI(container, tc, executed = false, approvalToken = null, level = "confirm", onResolved = null, onDecide = null, showPermission = true, editable = false) {
    return createToolBlock(container, { tc, executed, approvalToken, level, onResolved, onDecide, showPermission, editable });
}

/** Auto-executed call; pass the emitted call + the server result. */
export function appendAutoToolCallUI(container, tc, level = "confirm", result = null) {
    const block = createToolBlock(container, { tc, executed: true, level, auto: true });
    if (result != null) block.setResult(result);
    return block;
}
