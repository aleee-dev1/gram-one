/**
 * Usage dashboard view — a grid of independent, filterable metric cards.
 * Each card has its own logging toggle; the toolbar has the master switch,
 * a global range picker and the destructive "clear" action.
 */

import { openDialog, closeDialog } from "../dialog.js";
import {
    getUsageSettings, updateUsageSettings, getUsageFilters,
    getUsageOverview, clearUsageData
} from "../../index/js/api.js";
import {
    stackedBars, lineChart, formatNumber, formatBytes,
    formatDuration, formatClock
} from "./usage-charts.js";

const byId = id => document.getElementById(id);

let settings = null;
let filters = null;
let overview = null;
let range = "all";
let from = "";
let to = "";
let llmProvider = "all";
let llmModel = "all";
let embProvider = "all";
let embModel = "all";
let toolServer = "all";
let toolName = "all";
let loading = false;
let bound = false;

const esc = value => String(value ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const COLORS = {
    primary: "var(--text-secondary)",
    info: "var(--status-info)",
    success: "var(--status-success)",
    warning: "var(--status-warning)",
    error: "var(--status-error)"
};

// ── small render helpers ────────────────────────────────────────────────────

function stat(label, value, hint = "") {
    return `<div class="usage-stat"><span class="usage-stat-label">${esc(label)}</span>` +
        `<strong class="usage-stat-value">${esc(value)}</strong>` +
        (hint ? `<span class="usage-stat-hint">${esc(hint)}</span>` : "") + `</div>`;
}

function stats(items) {
    return `<div class="usage-stats">${items.map(i => stat(i[0], i[1], i[2])).join("")}</div>`;
}

function selectHtml(name, label, current, options) {
    return `<label class="usage-filter"><span>${esc(label)}</span>` +
        `<select class="field field-sm" data-usage-filter="${name}">` +
        options.map(o => `<option value="${esc(o.value)}"${o.value === current ? " selected" : ""}>${esc(o.label)}</option>`).join("") +
        `</select></label>`;
}

function cardShell(metric, title, subtitle, body) {
    const enabled = settings?.metrics?.[metric] !== false;
    const disabled = settings?.master ? "" : " disabled";
    return `<section class="usage-card panel" data-card="${metric}">` +
        `<header class="usage-card-header"><div class="usage-card-heading">` +
        `<h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div>` +
        `<label class="usage-card-toggle" title="${enabled ? "Stop logging" : "Start logging"} ${esc(title)}">` +
        `<span class="toggle"><input type="checkbox" class="usage-card-toggle-input" data-metric="${metric}"${enabled ? " checked" : ""}${disabled}>` +
        `<span class="toggle-track"></span><span class="toggle-thumb"></span></span></label></header>` +
        `<div class="usage-card-body">${body}</div></section>`;
}

function pill(running, onText = "Running", offText = "Stopped") {
    return `<span class="usage-pill ${running ? "is-on" : "is-off"}">${running ? onText : offText}</span>`;
}

function localTime(seconds) {
    if (!seconds) return "—";
    try { return new Date(Number(seconds) * 1000).toLocaleString(); } catch { return "—"; }
}

function table(headers, rows, empty = "No data in this range") {
    if (!rows.length) return `<div class="usage-chart-empty">${esc(empty)}</div>`;
    return `<div class="usage-table-wrap"><table class="usage-table"><thead><tr>` +
        headers.map(h => `<th>${esc(h)}</th>`).join("") + `</tr></thead><tbody>` +
        rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("") +
        `</tbody></table></div>`;
}

// ── card renderers ──────────────────────────────────────────────────────────

function statusCard(data) {
    const components = data?.components || [];
    const rows = components.map(c => [
        `<span class="usage-component-name">${esc(c.name)}</span>`,
        `<span class="usage-tag">${esc(c.type)}</span>`,
        pill(c.running),
        c.pid ? esc(c.pid) : "—",
        c.since ? esc(localTime(c.since)) : "—",
        `<span class="usage-detail">${esc(c.detail || "")}</span>`
    ]);
    const graph = lineChart(data?.series || [], "value", {
        color: COLORS.success, format: formatNumber, height: 100,
        emptyLabel: "Component history appears after the first sample"
    });
    const body = stats([
        ["Components", components.length],
        ["Running", components.filter(c => c.running).length],
        ["Stopped", components.filter(c => !c.running).length]
    ]) + graph + table(["Component", "Type", "Status", "PID", "Since", "Detail"], rows);
    return cardShell("app_status", "App status", "Only components the app owns — no host process scan", body);
}

function uptimeCard(data) {
    const t = data?.totals || {};
    const current = data?.current;
    const now = Math.floor(Date.now() / 1000);
    const currentSeconds = current ? now - current.started_at : 0;
    const rows = (data?.sessions || []).slice(0, 12).map(s => {
        const seconds = (s.ended_at || now) - s.started_at;
        return [
            esc(localTime(s.started_at)),
            s.ended_at ? esc(localTime(s.ended_at)) : pill(true, "Running", "Running"),
            `<strong>${esc(formatClock(seconds))}</strong>`,
            s.ended_at ? pill(!!s.clean, "Clean", "Crash") : "—"
        ];
    });
    const body = stats([
        ["Current session", formatClock(currentSeconds)],
        ["Total uptime", formatClock(t.totalSeconds)],
        ["Sessions", formatNumber(t.sessions)],
        ["Average", formatClock(t.avgSeconds)],
        ["Crashes", formatNumber(t.crashes)]
    ]) + lineChart(data?.series || [], "seconds", {
        color: COLORS.info, format: formatDuration, emptyLabel: "No uptime history yet"
    }) + table(["Started", "Ended", "Duration", "Exit"], rows, "No sessions yet");
    return cardShell("uptime", "Uptime & sessions", "Every server run, logged with hours and minutes", body);
}

function providerOptions(list, current, allLabel) {
    const options = [{ value: "all", label: allLabel }];
    for (const provider of list || []) options.push({ value: provider.name, label: provider.name });
    return options;
}

function modelOptions(list, currentProvider, current, allLabel) {
    const options = [{ value: "all", label: allLabel }];
    const seen = new Set();
    for (const provider of list || []) {
        if (currentProvider !== "all" && provider.name !== currentProvider) continue;
        for (const model of provider.models || []) {
            if (seen.has(model)) continue;
            seen.add(model);
            options.push({
                value: model,
                label: currentProvider === "all" ? `${provider.name} / ${model}` : model
            });
        }
    }
    return options;
}

function tokenCard(metric, data, kind) {
    const isLlm = kind === "llm";
    const providerList = isLlm ? filters?.llm : filters?.embedding;
    const provider = isLlm ? llmProvider : embProvider;
    const model = isLlm ? llmModel : embModel;
    const providerFilter = isLlm ? "llm-provider" : "emb-provider";
    const modelFilter = isLlm ? "llm-model" : "emb-model";
    const controls = `<div class="usage-filters">` +
        selectHtml(providerFilter, "Provider", provider, providerOptions(providerList, provider, "All providers")) +
        selectHtml(modelFilter, "Model", model, modelOptions(providerList, provider, model, "All models")) +
        `</div>`;

    const totals = data?.totals || {};
    const keys = [
        { key: "prompt_tokens", label: "Prompt", color: COLORS.info },
        { key: "completion_tokens", label: "Completion", color: COLORS.primary }
    ];
    if (isLlm) keys.push({ key: "cached_tokens", label: "Cached", color: COLORS.success });

    const breakdownRows = (data?.breakdown || []).slice(0, 10).map(row => [
        esc(row.provider || "unknown"),
        esc(row.model || "unknown"),
        `<strong>${esc(formatNumber(row.total_tokens))}</strong>`,
        esc(formatNumber(row.prompt_tokens)),
        esc(formatNumber(row.completion_tokens)),
        esc(formatNumber(row.calls))
    ]);

    const note = !isLlm && (data?.options || []).some(o => /selfhost/i.test(o.provider || ""))
        ? `<p class="usage-note">Local embedding servers often report no token counts — their calls are still recorded with zero tokens.</p>`
        : "";

    const body = controls + stats([
        ["Total tokens", formatNumber(totals.total_tokens)],
        ["Prompt", formatNumber(totals.prompt_tokens)],
        ["Completion", formatNumber(totals.completion_tokens)],
        ["Cached", formatNumber(totals.cached_tokens)],
        ["Calls", formatNumber(totals.calls)]
    ]) + stackedBars(data?.series || [], keys, { format: formatNumber }) + note +
        table(["Provider", "Model", "Tokens", "Prompt", "Completion", "Calls"], breakdownRows);

    return cardShell(metric, isLlm ? "LLM tokens" : "Embedding tokens",
        isLlm ? "Prompt · completion · cached, per provider and model" : "Embedding calls and tokens, per backend and model", body);
}

function mergeActivity(series) {
    const rows = new Map();
    for (const [key, entries] of Object.entries(series || {})) {
        for (const entry of entries || []) {
            if (!rows.has(entry.bucket)) {
                rows.set(entry.bucket, { bucket: entry.bucket, messages: 0, conversations: 0, runs: 0 });
            }
            rows.get(entry.bucket)[key] = Number(entry.count) || 0;
        }
    }
    return [...rows.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
}

function activityCard(data) {
    const s = data?.summary || {};
    const byRole = s.byRole || {};
    const byStatus = s.byStatus || {};
    const merged = mergeActivity(data?.series);
    const body = stats([
        ["Messages", formatNumber(s.messages), `${formatNumber(byRole.user || 0)} user · ${formatNumber(byRole.assistant || 0)} assistant`],
        ["Conversations", formatNumber(s.conversations)],
        ["Agent runs", formatNumber(s.agentRuns), `${formatNumber(byStatus.done || 0)} done · ${formatNumber(byStatus.error || 0)} error`]
    ]) + stackedBars(merged, [
        { key: "messages", label: "Messages", color: COLORS.info },
        { key: "conversations", label: "Conversations", color: COLORS.success },
        { key: "runs", label: "Agent runs", color: COLORS.warning }
    ], { format: formatNumber });
    return cardShell("activity", "Activity", "Messages, conversations and agent runs", body);
}

function toolServerOptions() {
    const options = [{ value: "all", label: "All servers" }];
    for (const server of filters?.tools || []) options.push({ value: server.server, label: server.server });
    return options;
}

function toolNameOptions() {
    const options = [{ value: "all", label: "All tools" }];
    const seen = new Set();
    for (const server of filters?.tools || []) {
        if (toolServer !== "all" && server.server !== toolServer) continue;
        for (const name of server.tools || []) {
            if (seen.has(name)) continue;
            seen.add(name);
            options.push({
                value: name,
                label: toolServer === "all" ? `${server.server} / ${name}` : name
            });
        }
    }
    return options;
}

function toolsCard(data) {
    const totals = data?.totals || {};
    const avgDuration = (data?.series || []).filter(r => r.avg_duration_ms != null);
    const mean = avgDuration.length
        ? avgDuration.reduce((sum, r) => sum + Number(r.avg_duration_ms), 0) / avgDuration.length
        : 0;
    const controls = `<div class="usage-filters">` +
        selectHtml("tool-server", "Server", toolServer, toolServerOptions()) +
        selectHtml("tool-name", "Tool", toolName, toolNameOptions()) +
        `</div>`;
    const rows = (data?.breakdown || []).slice(0, 10).map(row => [
        esc(row.server), esc(row.tool),
        `<strong>${esc(formatNumber(row.calls))}</strong>`,
        esc(formatNumber(row.succeeded)),
        esc(formatNumber(row.failed)),
        esc(formatNumber(row.denied))
    ]);
    const body = controls + stats([
        ["Total calls", formatNumber(totals.calls)],
        ["Succeeded", formatNumber(totals.succeeded)],
        ["Failed", formatNumber(totals.failed)],
        ["Denied", formatNumber(totals.denied)],
        ["Avg time", `${Math.round(mean)} ms`]
    ]) + stackedBars(data?.series || [], [
        { key: "succeeded", label: "Succeeded", color: COLORS.success },
        { key: "failed", label: "Failed", color: COLORS.error },
        { key: "denied", label: "Denied", color: COLORS.warning }
    ], { format: formatNumber }) + table(["Server", "Tool", "Calls", "OK", "Failed", "Denied"], rows);
    return cardShell("tools", "Tool & MCP calls", "Native tools and MCP servers, down to a single tool", body);
}

function storageCard(data) {
    const sizes = data?.sizes || {};
    const total = sizes["storage.total"] || 0;
    const rows = [
        ["Main database", "storage.main_db"],
        ["Database WAL", "storage.main_db_wal"],
        ["Database SHM", "storage.main_db_shm"],
        ["ChromaDB", "storage.chroma_db"],
        ["Server log", "storage.server_log"],
        ["node_modules", "storage.node_modules"],
        ["Source (src)", "storage.src"],
        ["Public assets", "storage.public"],
        ["Tests", "storage.tests"],
        [".git", "storage.git"],
        ["Data directory", "storage.data"]
    ].map(([label, key]) => {
        const value = sizes[key] || 0;
        const pct = total ? (value / total) * 100 : 0;
        return [esc(label),
            `<div class="usage-size-cell"><span>${esc(formatBytes(value))}</span>` +
            `<span class="usage-size-track"><span class="usage-size-fill" style="width:${pct.toFixed(1)}%"></span></span></div>`];
    });
    const body = stats([
        ["Total app storage", formatBytes(total)],
        ["App files", formatNumber(data?.files)],
        ["App folders", formatNumber(data?.folders)],
        ["Retention", `${settings?.retentionDays ?? 90} days`]
    ]) + lineChart(data?.series || [], "value", {
        color: COLORS.info, format: formatBytes, emptyLabel: "Storage history appears after the first sample"
    }) + table(["Location", "Size"], rows) +
        `<p class="usage-note">File counts cover src, public, tests and root files — node_modules, .git and data are reported as sizes instead.</p>`;
    return cardShell("storage", "Storage", "Where the app's disk space goes", body);
}

function renderLiveBar() {
    const bar = byId("usage-live-bar");
    if (!bar || !overview) return;
    const status = overview.cards.app_status?.components || [];
    const t = overview.cards.uptime?.totals || {};
    const tokens = overview.cards.llm_tokens?.totals || {};
    bar.innerHTML =
        `<span class="usage-live-item"><span class="usage-live-dot"></span>` +
        `${status.filter(c => c.running).length}/${status.length} components online</span>` +
        `<span class="usage-live-item">Session ${esc(formatClock(t.totalSeconds))} recorded</span>` +
        `<span class="usage-live-item">${esc(formatNumber(tokens.total_tokens))} LLM tokens</span>` +
        `<span class="usage-live-item usage-live-updated">Range: ${esc(overview.window?.range || "all")}</span>`;
}

function render() {
    if (!overview || !settings) return;
    const cards = overview.cards || {};
    byId("usage-grid").innerHTML = [
        statusCard(cards.app_status || {}),
        uptimeCard(cards.uptime || {}),
        tokenCard("llm_tokens", cards.llm_tokens || {}, "llm"),
        tokenCard("embedding_tokens", cards.embedding_tokens || {}, "embedding"),
        activityCard(cards.activity || {}),
        toolsCard(cards.tools || {}),
        storageCard(cards.storage || {})
    ].join("");

    const master = byId("usage-master-toggle");
    master.checked = !!settings.master;
    byId("usage-master-hint").textContent = settings.master ? "Recording is active" : "All usage logging is paused";
    byId("view-usage").classList.toggle("usage-paused", !settings.master);
}

// ── data loading ────────────────────────────────────────────────────────────

function requestParams() {
    const params = {
        range,
        provider: llmProvider, model: llmModel,
        embeddingProvider: embProvider, embeddingModel: embModel,
        server: toolServer, tool: toolName
    };
    if (range === "custom") {
        params.from = from;
        params.to = to;
    }
    return params;
}

async function load() {
    if (loading) return;
    loading = true;
    byId("usage-refresh").disabled = true;
    try {
        const [s, f] = await Promise.all([getUsageSettings(), getUsageFilters()]);
        settings = s;
        filters = f;
        overview = await getUsageOverview(requestParams());
        render();
        renderLiveBar();
    } catch (err) {
        console.error("Failed to load usage", err);
        byId("usage-grid").innerHTML = `<div class="panel settings-config-status is-error">Could not load usage: ${esc(err.message)}</div>`;
    } finally {
        loading = false;
        byId("usage-refresh").disabled = false;
    }
}

function todayString(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
}

async function setMetric(metric, enabled) {
    try {
        settings = await updateUsageSettings({ metrics: { [metric]: enabled } });
        render();
        renderLiveBar();
    } catch (err) {
        console.error("Failed to update usage toggle", err);
        await load();
    }
}

// ── events ──────────────────────────────────────────────────────────────────

function bind() {
    if (bound) return;
    bound = true;

    byId("usage-master-toggle").addEventListener("change", async e => {
        try {
            settings = await updateUsageSettings({ master: e.target.checked });
            render();
            renderLiveBar();
        } catch (err) {
            console.error("Failed to update master usage toggle", err);
            await load();
        }
    });

    byId("usage-grid").addEventListener("change", async e => {
        const target = e.target;
        if (target.matches(".usage-card-toggle-input")) {
            await setMetric(target.dataset.metric, target.checked);
            return;
        }
        if (!target.matches("select[data-usage-filter]")) return;
        switch (target.dataset.usageFilter) {
            case "llm-provider": llmProvider = target.value; llmModel = "all"; break;
            case "llm-model": llmModel = target.value; break;
            case "emb-provider": embProvider = target.value; embModel = "all"; break;
            case "emb-model": embModel = target.value; break;
            case "tool-server": toolServer = target.value; toolName = "all"; break;
            case "tool-name": toolName = target.value; break;
            default: return;
        }
        await load();
    });

    byId("usage-range").addEventListener("change", e => {
        range = e.target.value;
        byId("usage-custom-range").classList.toggle("hidden", range !== "custom");
        if (range === "custom") {
            from = from || todayString(-7);
            to = to || todayString();
            byId("usage-from").value = from;
            byId("usage-to").value = to;
        }
        void load();
    });

    byId("usage-custom-apply").addEventListener("click", () => {
        from = byId("usage-from").value;
        to = byId("usage-to").value;
        void load();
    });

    byId("usage-refresh").addEventListener("click", () => void load());

    const modal = byId("usage-clear-modal");
    byId("usage-clear").addEventListener("click", () => openDialog(modal));
    byId("usage-clear-cancel").addEventListener("click", () => closeDialog(modal));
    byId("usage-clear-confirm").addEventListener("click", async e => {
        e.target.disabled = true;
        try {
            await clearUsageData();
            closeDialog(modal);
            await load();
        } catch (err) {
            console.error("Failed to clear usage data", err);
        } finally {
            e.target.disabled = false;
        }
    });

    // Poll only while the view is visible.
    setInterval(() => {
        if (!byId("view-usage")?.classList.contains("hidden")) void load();
    }, 15000);
}

export async function loadUsage() {
    if (!bound) bind();
    await load();
}
