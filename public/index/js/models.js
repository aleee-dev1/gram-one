/** Models drawer: model selection with priority + per-model req/min limits,
 *  multi-model fallback toggle. MCP server data lives in mcp.js. **/

import { api } from "./api.js";
import { state, $, escapeHtml } from "./state.js";
import { openDialog, closeDialog } from "/js/dialog.js";

// Draft being edited in the popup: { multi, rows: [{provider_id, provider_name, model_id, req_per_min, checked}] }
let draft = null;

export async function loadModels() {
    try {
        const data = await api("/api/models");
        state.modelsData = data.models || [];
    } catch {
        state.modelsData = [];
    }
    await loadModelSelection();
}

async function loadModelSelection() {
    try {
        const sel = await api("/api/model-selection");
        state.modelSelection = { multi: !!sel.multi, models: sel.models || [] };
    } catch {
        state.modelSelection = { multi: false, models: [] };
    }

    // First run: adopt the previously saved single model from localStorage.
    if (!state.modelSelection.models.length) {
        const saved = localStorage.getItem("selectedModel");
        const m = state.modelsData.find(x => x.id === saved);
        if (m) {
            state.modelSelection.models = [{ provider_id: m.provider_id, model_id: m.id, req_per_min: 0 }];
        }
    }
    updateModelsButton();
}

function updateModelsButton() {
    const label = $("models-btn-label");
    if (!label) return;
    const count = state.modelSelection.models.length;
    label.textContent = count > 1 ? `Models (${count})` : "Models";
}

// Primary (highest-priority) model id sent with each chat turn.
export function getPrimaryModel() {
    return state.modelSelection.models[0]?.model_id || "";
}

export function initModelsModal() {
    $("models-btn").onclick = () => !state.streaming && openModelsModal();
    $("models-close").onclick = closeModelsModal;
    $("models-cancel").onclick = closeModelsModal;
    $("models-save").onclick = saveModelSelection;

    // Click on the dimmed area outside the drawer closes it; Escape and
    // the focus trap are handled by dialog.js.
    $("models-drawer").onclick = (e) => {
        if (e.target === $("models-drawer")) closeModelsModal();
    };
    $("models-multi-toggle").onchange = (e) => {
        draft.multi = e.target.checked;
        // Leaving multi mode keeps only the top-priority selection.
        if (!draft.multi) {
            const first = draft.rows.findIndex(r => r.checked);
            draft.rows.forEach((r, i) => r.checked = i === first);
        }
        renderModelsRows();
    };
}

function closeModelsModal() {
    closeDialog($("models-drawer"));
}

// Builds the editable draft from state: checked/saved models first (in saved
// priority order), then every available model alphabetically.
function buildDraft() {
    draft = { multi: state.modelSelection.multi, rows: [] };

    for (const m of state.modelSelection.models) {
        const info = state.modelsData.find(x => x.id === m.model_id && String(x.provider_id) === String(m.provider_id))
            || state.modelsData.find(x => x.id === m.model_id);
        draft.rows.push({
            provider_id: m.provider_id ?? info?.provider_id ?? "",
            provider_name: info?.provider_name || "",
            model_id: m.model_id,
            req_per_min: m.req_per_min || 0,
            // API-reported context wins; otherwise keep a manual value from
            // the saved selection
            context_length: info?.context_length ?? m.context_length ?? null,
            checked: true
        });
    }
    for (const m of state.modelsData) {
        if (draft.rows.some(r => r.model_id === m.id && String(r.provider_id) === String(m.provider_id))) continue;
        draft.rows.push({
            provider_id: m.provider_id,
            provider_name: m.provider_name || "",
            model_id: m.id,
            req_per_min: 0,
            context_length: m.context_length ?? null,
            checked: false
        });
    }
}

async function openModelsModal() {
    openDialog($("models-drawer"));

    // Data is preloaded at page init, so this normally renders instantly.
    // Only if the open races ahead of the initial load do we fetch first.
    if (!state.modelsData.length) {
        $("models-list").innerHTML = '<div class="models-empty">Loading models...</div>';
        await loadModels();
    }

    buildDraft();
    $("models-multi-toggle").checked = draft.multi;
    renderModelsRows();
}

function renderModelsRows() {
    const multi = draft.multi;
    const list = $("models-list");

    if (!draft.rows.length) {
        list.innerHTML = '<div class="models-empty">No models available — enable models on a provider in Settings.</div>';
        return;
    }

    list.innerHTML = draft.rows.map((r, i) => `
        <div class="models-row" data-index="${i}">
            <label class="models-check" title="Select model">
                <input type="checkbox" class="models-check-input" data-index="${i}" ${r.checked ? "checked" : ""}>
            </label>
            <div class="models-row-name">
                <span class="models-row-model">${escapeHtml(r.model_id)}</span>
                ${r.provider_name ? `<span class="models-row-provider">${escapeHtml(r.provider_name)}</span>` : ""}
            </div>
            <input type="number" class="field models-rpm" data-index="${i}" min="0"
                placeholder="∞" title="Requests per minute (0 or empty = no limit)"
                value="${r.req_per_min || ""}" ${r.checked ? "" : "disabled"}>
            <input type="number" class="field models-ctx" data-index="${i}" min="1"
                placeholder="${r.context_length != null ? "" : "context"}" title="Context length in tokens${r.context_length != null ? " (reported by the provider)" : " (manual, tokens)"}"
                value="${r.context_length ?? ""}" ${r.context_length != null ? "disabled" : ""} ${r.checked ? "" : "disabled"}>
            <div class="models-priority ${multi ? '' : 'hidden'}">
                <button type="button" class="models-move" data-dir="up" data-index="${i}" ${i === 0 ? "disabled" : ""} aria-label="Move up">
                    <span class="icon icon-chevron-up" aria-hidden="true"></span>
                </button>
                <button type="button" class="models-move" data-dir="down" data-index="${i}" ${i === draft.rows.length - 1 ? "disabled" : ""} aria-label="Move down">
                    <span class="icon icon-chevron-down" aria-hidden="true"></span>
                </button>
            </div>
        </div>
    `).join("");

    list.querySelectorAll(".models-move").forEach(btn => {
        btn.onclick = () => moveRow(+btn.dataset.index, btn.dataset.dir === "up" ? -1 : 1);
    });

    list.querySelectorAll(".models-check-input").forEach(cb => {
        cb.onchange = () => {
            const row = draft.rows[+cb.dataset.index];
            row.checked = cb.checked;
            // Single mode: checking one unchecks the rest.
            if (!draft.multi && cb.checked) {
                draft.rows.forEach(r => { if (r !== row) r.checked = false; });
            }
            renderModelsRows();
        };
    });

    list.querySelectorAll(".models-rpm").forEach(inp => {
        inp.oninput = () => { draft.rows[+inp.dataset.index].req_per_min = parseInt(inp.value) || 0; };
    });

    list.querySelectorAll(".models-ctx").forEach(inp => {
        inp.oninput = () => {
            const v = parseInt(inp.value);
            draft.rows[+inp.dataset.index].context_length = v > 0 ? v : null;
        };
    });
}

function moveRow(index, dir) {
    const target = index + dir;
    if (target < 0 || target >= draft.rows.length) return;
    [draft.rows[index], draft.rows[target]] = [draft.rows[target], draft.rows[index]];
    renderModelsRows();
}

async function saveModelSelection() {
    const models = draft.rows
        .filter(r => r.checked)
        .map(r => ({
            provider_id: r.provider_id,
            model_id: r.model_id,
            req_per_min: r.req_per_min,
            context_length: r.context_length
        }));

    if (!models.length) {
        alert("Select at least one model.");
        return;
    }

    const btn = $("models-save");
    btn.disabled = true;
    try {
        const saved = await api("/api/model-selection", "POST", { multi: draft.multi, models });
        state.modelSelection = { multi: !!saved.multi, models: saved.models || models };
        updateModelsButton();
        closeModelsModal();
    } catch (e) {
        alert("Failed to save model selection: " + (e.message || e));
    } finally {
        btn.disabled = false;
    }
}
