/** MCP drawer: server list, enable/disable, env allowlist, remove, add-server form. **/

import { api, getToolPermissions, setToolPermission } from "./api.js";
import { state, $, escapeHtml, getChatScopeKey } from "./state.js";
import { enhanceSelect } from "/js/select.js";
import { openDialog, closeDialog } from "/js/dialog.js";

const PERMISSION_OPTIONS = [
    ["confirm", "Ask every time"],
    ["chat", "Allow for this chat"],
    ["project", "Allow for this project"],
    ["global", "Allow for all projects"]
];

const mcpList = document.getElementById("mcp-list");

// Active category filter: "all" | "legacy" | "extended"
let mcpFilter = "all";

export async function loadMcpServers() {
    try {
        state.mcpServersData = await api("/api/mcp-servers");
    } catch {
        state.mcpServersData = [];
    }
    renderMcpList();
}

function renderMcpList() {
    const servers = state.mcpServersData.filter(s => mcpFilter === "all" || (s.category || "extended") === mcpFilter);

    if (!servers.length) {
        const label = mcpFilter === "all" ? "" : ` ${mcpFilter}`;
        mcpList.innerHTML = `<div class="panel list-empty">No${label} MCP servers found.</div>`;
        return;
    }

    mcpList.innerHTML = servers.map(s => {
        const category = s.category || "extended";
        const badge = category === "native"
            ? `<span class="badge badge-info">Native</span>`
            : `<span class="badge badge-info">Extended</span>`;

        // Custom (user-added) servers also carry their transport type.
        const transportBadge = s.isCustom
            ? (s.type === 'url'
                ? `<span class="badge badge-neutral">URL</span>`
                : `<span class="badge badge-neutral">STDIO</span>`)
            : '';

        // Native tools are built-in (no command/URL) and always on: they run
        // in-process, so there is nothing to spawn or remove. Available in
        // full inside project chats; global chats stay web-only.
        const subtitle = s.type === 'native'
            ? `Built-in · scoped to the project path · all available in project chats, web-only in global chats`
            : s.type === 'url'
                ? `URL: ${escapeHtml(s.url || '')}${s.authEnv ? ` · Auth env: ${escapeHtml(s.authEnv)}` : ''}`
                : `Cmd: ${escapeHtml(s.command || '')} ${escapeHtml(Array.isArray(s.args) ? s.args.join(' ') : (s.args || ''))}`;

        const statusDot = s.isConnected
            ? `<span class="status-dot status-connected" title="Connected"></span>`
            : `<span class="status-dot status-disconnected" title="Disconnected"></span>`;

        const statusText = s.isConnected ? "Connected" : "Disconnected";

        // Env allowlist is only relevant for servers spawned locally
        // (built-in / stdio). Remote URL servers and native tools have no
        // local process.
        const envButton = s.type === 'url' || s.type === 'native' ? '' : `
                    <button type="button" class="icon-btn env-toggle-btn" data-id="${s.id}" aria-label="Environment variables" title="Env variables">ENV</button>`;

        const envBlock = s.type === 'url' || s.type === 'native' ? '' : `
            <div class="mcp-card-env hidden" id="mcp-env-panel-${s.id}">
                <div class="mcp-env-row">
                    <input type="text" id="mcp-env-${s.id}" class="field field-mono" placeholder="Allowed ENV variables, separated by comma" value="${escapeHtml(s.allowedEnv || '')}">
                    <button type="button" class="icon-btn save-mcp-env" data-id="${s.id}" aria-label="Save env vars" title="Save env vars">
                        <span class="icon icon-check" aria-hidden="true"></span>
                    </button>
                </div>
                <div class="mcp-env-error hidden" id="mcp-env-error-${s.id}"></div>
            </div>`;

        const toolsPanel = `
            <div class="mcp-tools-panel hidden" id="mcp-tools-panel-${s.id}">
                <div class="mcp-tools-content" id="mcp-tools-content-${s.id}"></div>
            </div>`;

        return `
        <div class="panel mcp-card" data-id="${s.id}">
            <div class="mcp-card-header">
                <div class="mcp-card-main">
                    <div class="mcp-card-meta">
                        <button type="button" class="icon-btn mcp-expand-btn" data-id="${s.id}" aria-label="Show tools" aria-expanded="false" title="Show tools">
                            <span class="icon icon-chevron-right mcp-expand-chevron" aria-hidden="true"></span>
                        </button>
                        <span class="card-title">${escapeHtml(s.name)}</span>
                        ${badge}
                        ${transportBadge}
                        ${statusDot}
                        <span class="mcp-card-status">${statusText}</span>
                    </div>
                    <div class="card-subtitle card-subtitle-mono">${subtitle}</div>
                </div>
                <div class="mcp-card-actions">
                    ${s.isCustom ? `
                    <button type="button" class="icon-btn delete-mcp" data-id="${s.id}" aria-label="Remove server" title="Remove">
                        <span class="icon icon-trash" aria-hidden="true"></span>
                    </button>` : ''}
                    ${envButton}
                    ${s.type === 'native' ? `
                    <label class="toggle" title="Built-in — always available">
                        <input type="checkbox" class="mcp-toggle" value="${s.id}" checked disabled>
                        <span class="toggle-track"></span>
                        <span class="toggle-thumb"></span>
                    </label>` : `
                    <label class="toggle" title="${s.enabled ? "Disable" : "Enable"}">
                        <input type="checkbox" class="mcp-toggle" value="${s.id}" ${s.enabled ? 'checked' : ''}>
                        <span class="toggle-track"></span>
                        <span class="toggle-thumb"></span>
                    </label>`}
                </div>
            </div>
            ${envBlock}
            ${toolsPanel}
        </div>`;
    }).join('');

    // Attach toggle listeners
    mcpList.querySelectorAll(".mcp-toggle").forEach(input => {
        input.addEventListener("change", () => toggleMcpServer(input.value, input.checked));
    });

    // Attach delete listeners
    mcpList.querySelectorAll(".delete-mcp").forEach(btn => {
        btn.addEventListener("click", () => deleteMcpServer(btn.dataset.id));
    });

    // Attach env panel / save listeners
    mcpList.querySelectorAll(".env-toggle-btn").forEach(btn => {
        btn.addEventListener("click", () => toggleMcpEnvPanel(btn.dataset.id));
    });
    mcpList.querySelectorAll(".save-mcp-env").forEach(btn => {
        btn.addEventListener("click", () => saveMcpEnv(btn.dataset.id));
    });

    // Attach tools expand listeners
    mcpList.querySelectorAll(".mcp-expand-btn").forEach(btn => {
        btn.addEventListener("click", () => toggleMcpTools(btn.dataset.id));
    });
}

// ── Tools expansion ──────────────────────────────────────────────────────────

// Renders a tool's input schema as a call signature, e.g.
// searchKeywords(keywords, limit?) — "?" marks optional parameters.
function formatToolSignature(tool) {
    const schema = tool.parameters && typeof tool.parameters === "object" ? tool.parameters : {};
    const props = schema.properties && typeof schema.properties === "object" ? Object.keys(schema.properties) : [];
    const required = Array.isArray(schema.required) ? schema.required : [];
    const args = props.map(p => required.includes(p) ? p : `${p}?`).join(", ");
    return `${tool.name}(${args})`;
}

function renderTools(id, tools, levels = {}) {
    const content = document.getElementById(`mcp-tools-content-${id}`);
    if (!content) return;

    if (!tools.length) {
        content.innerHTML = '<div class="mcp-tools-empty">No tools indexed for this server.</div>';
        return;
    }

    // Make it explicit what "this chat" and "this project" refer to.
    const project = state.projectsData.find(p => p.id === state.activeProjectId);
    const chatLabel = state.activeConvId === "new"
        ? "new chat (not created yet)"
        : state.activeConvId == null
            ? "no chat open"
            : (state.projectChats.find(c => c.id === state.activeConvId)?.title || `chat ${state.activeConvId}`);
    const contextLine = `<div class="mcp-tools-context">Current context: <strong>${escapeHtml(project?.name || "no project")}</strong> · <strong>${escapeHtml(chatLabel)}</strong></div>`;

    const optionsFor = (fullName) => {
        const level = levels[fullName] || "confirm";
        return PERMISSION_OPTIONS
            .map(([value, label]) => `<option value="${value}"${value === level ? " selected" : ""}>${label}</option>`)
            .join("");
    };

    content.innerHTML = contextLine + tools.map((t, index) => `
        <div class="mcp-tool-row">
            <div class="mcp-tool-main">
                <div class="mcp-tool-sig">${escapeHtml(formatToolSignature(t))}</div>
                ${t.description ? `<div class="mcp-tool-desc">${escapeHtml(t.description)}</div>` : ''}
            </div>
            <div class="mcp-tool-perm">
                <div class="select-wrapper">
                    <select class="tool-permission-select select" data-index="${index}" aria-label="Auto-run permission for ${escapeHtml(t.name)}">${optionsFor(`${id}__${t.name}`)}</select>
                </div>
                <span class="perm-error hidden"></span>
            </div>
        </div>
    `).join('');

    content.querySelectorAll('.tool-permission-select').forEach(select => {
        enhanceSelect(select);
        const toolName = `${id}__${tools[Number(select.dataset.index)].name}`;
        let previous = select.value;
        select.addEventListener("change", async () => {
            const next = select.value;
            const errorEl = select.closest('.mcp-tool-perm').querySelector('.perm-error');
            try {
                await setToolPermission({
                    tool_name: toolName,
                    level: next,
                    chat_scope_key: getChatScopeKey(),
                    project_id: state.activeProjectId
                });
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
    });
}

async function toggleMcpTools(id) {
    const panel = document.getElementById(`mcp-tools-panel-${id}`);
    const btn = mcpList.querySelector(`.mcp-expand-btn[data-id="${CSS.escape(id)}"]`);
    if (!panel) return;

    const willShow = panel.classList.contains("hidden");
    panel.classList.toggle("hidden", !willShow);
    if (btn) {
        btn.setAttribute("aria-expanded", String(willShow));
        btn.classList.toggle("icon-btn-active", willShow);
        btn.title = willShow ? "Hide tools" : "Show tools";
    }
    if (!willShow) return;

    const content = document.getElementById(`mcp-tools-content-${id}`);
    if (!content) return;

    // Fetch fresh tools on every expand so re-indexed servers stay current.
    content.innerHTML = '<div class="mcp-tools-empty">Loading tools...</div>';
    try {
        const [tools, permissionData] = await Promise.all([
            api(`/api/mcp-servers/${encodeURIComponent(id)}/tools`),
            getToolPermissions({
                chat_scope_key: getChatScopeKey(),
                project_id: state.activeProjectId
            })
        ]);
        renderTools(id, tools, permissionData.levels || {});
    } catch (e) {
        console.error("Failed to load MCP tools", e);
        content.innerHTML = '<div class="mcp-tools-empty mcp-tools-error">Failed to load tools</div>';
    }
}

async function toggleMcpServer(id, checked) {
    try {
        const data = await api(`/api/mcp-servers/${encodeURIComponent(id)}/toggle`, "PUT", { enabled: checked });
        if (data.ok === false) {
            throw new Error(data.error || "Failed to toggle MCP server");
        }
        // Refresh so the connected/disconnected status reflects the toggle.
        await loadMcpServers();
    } catch (e) {
        console.error("Failed to toggle MCP server", e);
        // Revert checkbox on error
        const input = mcpList.querySelector(`.mcp-toggle[value="${CSS.escape(id)}"]`);
        if (input) input.checked = !checked;
        alert("Failed to toggle MCP server: " + e.message);
    }
}

function toggleMcpEnvPanel(id) {
    const panel = document.getElementById(`mcp-env-panel-${id}`);
    if (!panel) return;
    const btn = mcpList.querySelector(`.env-toggle-btn[data-id="${CSS.escape(id)}"]`);
    const willShow = panel.classList.contains("hidden");
    panel.classList.toggle("hidden", !willShow);
    if (btn) btn.classList.toggle("icon-btn-active", willShow);
    if (willShow) document.getElementById(`mcp-env-${id}`)?.focus();
}

async function saveMcpEnv(id) {
    const input = document.getElementById(`mcp-env-${id}`);
    if (!input) return;
    const errorEl = document.getElementById(`mcp-env-error-${id}`);
    if (errorEl) {
        errorEl.textContent = "";
        errorEl.classList.add("hidden");
    }
    try {
        const data = await api(`/api/mcp-servers/${encodeURIComponent(id)}/env`, "PUT", { env: input.value.trim() });
        if (data.ok === false) {
            throw new Error(data.error || "Failed to save env vars");
        }
        // Success — reload collapses the panel and refreshes the
        // connected/disconnected status in case the server restarted.
        await loadMcpServers();
    } catch (e) {
        console.error("Failed to save MCP env vars", e);
        if (errorEl) {
            errorEl.textContent = e.message;
            errorEl.classList.remove("hidden");
        }
    }
}

async function deleteMcpServer(id) {
    if (!confirm("Are you sure you want to remove this extended MCP server?")) return;
    try {
        await api(`/api/mcp-servers/custom/${id}`, "DELETE");
        await loadMcpServers();
    } catch (e) {
        console.error("Failed to delete MCP server", e);
        alert("Failed to remove server: " + (e.message || e));
    }
}

// --- Add MCP Server form ---

const toggleAddMcpBtn = $("toggle-add-mcp-btn");
const addMcpFormCard = $("add-mcp-form-card");
const closeAddMcpBtn = $("close-add-mcp-btn");
const cancelAddMcpBtn = $("cancel-add-mcp-btn");
const addMcpForm = $("add-mcp-form");
const mcpTypeSelect = $("mcp-type-select");
const mcpStdioGroup = $("mcp-stdio-group");
const mcpUrlGroup = $("mcp-url-group");
const mcpFormError = $("mcp-form-error");

function resetAddMcpForm() {
    addMcpForm.reset();
    mcpFormError.classList.add("hidden");
    mcpFormError.textContent = "";
    mcpStdioGroup.classList.remove("hidden");
    mcpUrlGroup.classList.add("hidden");
}

export function initMcpModal() {
    $("mcp-btn").onclick = () => !state.streaming && openMcpModal();
    $("mcp-close").onclick = closeMcpModal;

    // Click on the dimmed area outside the drawer closes it; Escape and
    // the focus trap are handled by dialog.js.
    $("mcp-drawer").onclick = (e) => {
        if (e.target === $("mcp-drawer")) closeMcpModal();
    };

    // Category filter tags
    $("mcp-filter-row").querySelectorAll(".mcp-filter-chip").forEach(chip => {
        chip.addEventListener("click", () => {
            mcpFilter = chip.dataset.filter;
            $("mcp-filter-row").querySelectorAll(".mcp-filter-chip")
                .forEach(c => c.classList.toggle("active", c === chip));
            renderMcpList();
        });
    });

    enhanceSelect(mcpTypeSelect);

    mcpTypeSelect.addEventListener("change", () => {
        if (mcpTypeSelect.value === "url") {
            mcpStdioGroup.classList.add("hidden");
            mcpUrlGroup.classList.remove("hidden");
        } else {
            mcpUrlGroup.classList.add("hidden");
            mcpStdioGroup.classList.remove("hidden");
        }
    });

    toggleAddMcpBtn.addEventListener("click", () => {
        const isHidden = addMcpFormCard.classList.contains("hidden");
        if (isHidden) {
            resetAddMcpForm();
            addMcpFormCard.classList.remove("hidden");
        } else {
            addMcpFormCard.classList.add("hidden");
        }
    });

    closeAddMcpBtn.addEventListener("click", () => {
        addMcpFormCard.classList.add("hidden");
    });

    cancelAddMcpBtn.addEventListener("click", () => {
        addMcpFormCard.classList.add("hidden");
    });

    addMcpForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        mcpFormError.classList.add("hidden");

        const saveBtn = $("save-add-mcp-btn");
        const originalBtnHtml = saveBtn.innerHTML;
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<span class="icon icon-spinner spinner" aria-hidden="true"></span> Connecting...';

        const name = $("mcp-name-input").value.trim();
        const type = mcpTypeSelect.value;
        const command = $("mcp-command-input").value.trim();
        const args = $("mcp-args-input").value.trim();
        const url = $("mcp-url-input").value.trim();
        const authEnv = $("mcp-auth-env-input").value.trim();

        try {
            const data = await api("/api/mcp-servers/custom", "POST", { name, type, command, args, url, authEnv });
            if (!data.ok) {
                throw new Error(data.error || "Failed to add MCP server");
            }

            resetAddMcpForm();
            addMcpFormCard.classList.add("hidden");
            await loadMcpServers();
        } catch (err) {
            mcpFormError.textContent = err.message;
            mcpFormError.classList.remove("hidden");
        } finally {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml;
        }
    });
}

async function openMcpModal() {
    openDialog($("mcp-drawer"));

    // Data is preloaded at page init, so this normally renders instantly
    // from state. Only if the open races ahead of the initial load do we
    // fetch first. Mutations inside the drawer refresh explicitly.
    if (state.mcpServersData.length) {
        renderMcpList();
    } else {
        await loadMcpServers();
    }
}

function closeMcpModal() {
    closeDialog($("mcp-drawer"));
}
