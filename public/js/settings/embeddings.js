/** Embeddings view: self-host/external config, status, re-index banner. **/

import { api, escapeHtml } from "./utils.js";
import { getProviders, ensureProvidersLoaded } from "./providers.js";

const embStatusBox = document.getElementById("embeddings-status");
const embModeSelfhostBtn = document.getElementById("emb-mode-selfhost");
const embModeExternalBtn = document.getElementById("emb-mode-external");
const embSelfhostPanel = document.getElementById("emb-selfhost-panel");
const embExternalPanel = document.getElementById("emb-external-panel");
const embLlamaCommandInput = document.getElementById("emb-llama-command");
const embModelPathInput = document.getElementById("emb-model-path");
const embSelfhostRunBtn = document.getElementById("emb-selfhost-run");
const embSelfhostResult = document.getElementById("emb-selfhost-result");
const embProviderSelect = document.getElementById("emb-provider");
const embModelSelect = document.getElementById("emb-model");
const embExternalRunBtn = document.getElementById("emb-external-run");
const embExternalResult = document.getElementById("emb-external-result");
const embChangedBanner = document.getElementById("emb-changed-banner");
const embChangedWarning = document.getElementById("emb-changed-warning");
const embChangedSuccess = document.getElementById("emb-changed-success");
const embChangedSuccessText = document.getElementById("emb-changed-success-text");
const embIndexedModelSpans = [
    document.getElementById("emb-indexed-model"),
    document.getElementById("emb-indexed-model-2")
];
const embReindexBtn = document.getElementById("emb-reindex-btn");
const embReindexDetails = document.getElementById("emb-reindex-details");
const embReindexProgress = document.getElementById("emb-reindex-progress");
const embReindexProgressFill = document.getElementById("emb-reindex-progress-fill");
const embReindexProgressLabel = document.getElementById("emb-reindex-progress-label");
const embReindexProgressCount = document.getElementById("emb-reindex-progress-count");
const embReindexError = document.getElementById("emb-reindex-error");
const embModelsOnlyInput = document.getElementById("emb-models-only");

let embActiveMode = null;
// Full status from the last status fetch — used to detect "same model
// selected" so Test & Save / Run & Check can be blocked.
let embCurrent = null;
let embFetchedModels = [];

function showEmbeddingResult(container, result) {
    const state = result.success ? "success" : result.alreadyUsing ? "warning" : "error";
    const cls = state === "success" ? "success-box" : state === "warning" ? "warning-box" : "error-box";
    const icon = state === "success"
        ? '<polyline points="20 6 9 17 4 12"></polyline>'
        : state === "warning"
            ? '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>'
            : '<circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line>';
    const statusIcon = state === "success" ? "check" : state === "warning" ? "warning" : "x-circle";
    container.innerHTML = `
        <div class="${cls} animate-fade-in" role="status">
            <span class="icon icon-${statusIcon} status-box-icon" aria-hidden="true"></span>
            <div>${escapeHtml(result.message || result.error || '')}</div>
        </div>`;
    if (result.success) renderEmbeddingsStatus();
}

// Disables the Test & Save button while the selected provider + model match
// the currently saved external config (backend enforces the same rule).
function refreshExternalRunState() {
    const same = !!(embCurrent?.mode === "external" && embCurrent.external &&
        embProviderSelect.value == embCurrent.external.providerId &&
        embModelSelect.value === embCurrent.external.model);
    embExternalRunBtn.disabled = !embModelSelect.value || same;
    embExternalRunBtn.title = same ? "Already using this model" : "";
}

// Disables Run & Check while the entered command + model path match the
// currently saved self-host config.
function refreshSelfhostRunState() {
    const same = !!(embCurrent?.mode === "selfhost" && embCurrent.selfhost &&
        embLlamaCommandInput.value.trim() === (embCurrent.selfhost.command || "").trim() &&
        embModelPathInput.value.trim() === (embCurrent.selfhost.modelPath || "").trim());
    embSelfhostRunBtn.disabled = same;
    embSelfhostRunBtn.title = same ? "Already using this model" : "";
}

function setEmbeddingModeUi(mode) {
    embActiveMode = mode;
    const selfActive = mode === "selfhost";
    embModeSelfhostBtn.className = selfActive ? "btn-primary" : "btn-secondary";
    embModeExternalBtn.className = selfActive ? "btn-secondary" : "btn-primary";
    embSelfhostPanel.classList.toggle("hidden", !selfActive);
    embExternalPanel.classList.toggle("hidden", selfActive);
}

embModeSelfhostBtn.addEventListener("click", () => setEmbeddingModeUi("selfhost"));
embModeExternalBtn.addEventListener("click", () => setEmbeddingModeUi("external"));

// Self-host mode stores the .gguf path as the model identifier — show only
// the file name so the banner stays readable.
function shortModelName(model) {
    if (!model) return "";
    return String(model).split("/").pop();
}

export async function renderEmbeddingsStatus() {
    try {
        const status = await api("/api/embeddings");
        embCurrent = status;
        refreshExternalRunState();
        refreshSelfhostRunState();
        if (!status.configured) {
            embStatusBox.innerHTML = `
                <div class="emb-status-empty">
                    <span class="status-dot status-disconnected"></span>
                    <span>No embedding backend configured yet — RAG memory and tool selection are disabled. Pick Self Host or External below.</span>
                </div>`;
            embChangedBanner.classList.add("hidden");
            return;
        }

        // "Model changed" banner: stored data was indexed with a different
        // model than the currently configured one.
        updateEmbeddingBanner(status);

        const modeLabel = status.mode === "selfhost" ? "Self Host" : "External";
        let llamaLine = "";
        if (status.mode === "selfhost") {
            llamaLine = status.llama.ready
                ? `<span class="badge badge-success">llama-server running on :${escapeHtml(status.llama.port)}</span>`
                : status.llama.running
                    ? `<span class="badge badge-warning">llama-server loading on :${escapeHtml(status.llama.port)}</span>`
                    : `<span class="badge badge-error">llama-server not running</span>`;
        } else if (status.external) {
            const p = getProviders().find(x => x.id == status.external.providerId);
            llamaLine = `<span class="badge badge-info">${escapeHtml(p ? p.name : `provider #${status.external.providerId}`)} · ${escapeHtml(status.external.model)}</span>`;
        }

        embStatusBox.innerHTML = `
            <div class="emb-status-row">
                <span class="badge badge-active">${modeLabel}</span>
                ${llamaLine}
                ${status.dims ? `<span class="badge badge-neutral">${status.dims} dims</span>` : ''}
            </div>`;
    } catch (err) {
        embStatusBox.innerHTML = `<span class="status-text is-error">Failed to load embedding status: ${escapeHtml(err.message)}</span>`;
    }
}

export async function loadEmbeddingsSettings() {
    try {
        const status = await api("/api/embeddings");
        if (status.selfhost) {
            embLlamaCommandInput.value = status.selfhost.command || "";
            embModelPathInput.value = status.selfhost.modelPath || "";
        }
        setEmbeddingModeUi(status.mode || "selfhost");
        await renderEmbeddingsStatus();
        await populateEmbeddingProviders(status.external?.providerId);
        refreshSelfhostRunState();
    } catch (err) {
        embStatusBox.innerHTML = `<span class="status-text is-error">Failed to load embeddings config: ${escapeHtml(err.message)}</span>`;
    }
}

async function populateEmbeddingProviders(selectedId) {
    const providers = await ensureProvidersLoaded();
    embProviderSelect.innerHTML = '<option value="">Select a provider...</option>' +
        providers.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    if (selectedId) embProviderSelect.value = String(selectedId);
    await populateEmbeddingModels();
}

async function populateEmbeddingModels() {
    const providerId = embProviderSelect.value;
    embFetchedModels = [];
    embExternalRunBtn.disabled = true;
    embModelSelect.disabled = true;
    embModelSelect.innerHTML = '<option value="">Select a provider first</option>';
    if (!providerId) return;

    embModelSelect.innerHTML = '<option value="">Loading models...</option>';
    try {
        const res = await api(`/api/providers/${providerId}/fetch-models`, 'POST');
        embFetchedModels = res.models || [];
        renderEmbeddingModelOptions();
    } catch (err) {
        embModelSelect.innerHTML = `<option value="">Failed to load models: ${escapeHtml(err.message)}</option>`;
    }
}

// Renders the model dropdown from the cached fetch, filtered by the
// "Embedding models only" checkbox (names containing "embed").
function renderEmbeddingModelOptions() {
    const embedOnly = embModelsOnlyInput.checked;
    // Embedding-capable models first when showing all
    const sorted = [...embFetchedModels].sort((a, b) =>
        (b.id.toLowerCase().includes('embed') ? 1 : 0) - (a.id.toLowerCase().includes('embed') ? 1 : 0));
    const models = embedOnly ? sorted.filter(m => m.id.toLowerCase().includes('embed')) : sorted;

    if (!models.length) {
        embModelSelect.innerHTML = `<option value="">${embedOnly
            ? 'No embedding models found — uncheck the filter to see all models'
            : 'No models returned from provider'}</option>`;
        embModelSelect.disabled = true;
        embExternalRunBtn.disabled = true;
        return;
    }

    embModelSelect.innerHTML = '<option value="">Select a model...</option>' +
        models.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.id)}</option>`).join('');
    embModelSelect.disabled = false;
    refreshExternalRunState();
}

embProviderSelect.addEventListener("change", populateEmbeddingModels);
embModelsOnlyInput.addEventListener("change", renderEmbeddingModelOptions);
embModelSelect.addEventListener("change", refreshExternalRunState);
embLlamaCommandInput.addEventListener("input", refreshSelfhostRunState);
embModelPathInput.addEventListener("input", refreshSelfhostRunState);

embSelfhostRunBtn.addEventListener("click", async () => {
    embSelfhostRunBtn.disabled = true;
    embSelfhostRunBtn.innerHTML = '<span class="icon icon-spinner spinner" aria-hidden="true"></span> <span>Starting llama-server & checking...</span>';
    embSelfhostResult.innerHTML = `
        <div class="warning-box animate-fade-in">
            <span class="icon icon-spinner spinner status-box-icon" aria-hidden="true"></span>
            <div>Checking model path, starting llama-server and testing an embedding request. Model loading can take up to a minute...</div>
        </div>`;

    try {
        const result = await api("/api/embeddings/selfhost", 'POST', {
            command: embLlamaCommandInput.value.trim(),
            modelPath: embModelPathInput.value.trim()
        });
        showEmbeddingResult(embSelfhostResult, result);
    } catch (err) {
        showEmbeddingResult(embSelfhostResult, { success: false, error: err.message });
    } finally {
        embSelfhostRunBtn.disabled = false;
        refreshSelfhostRunState();
        embSelfhostRunBtn.innerHTML = '<span class="icon icon-play" aria-hidden="true"></span> <span>Run &amp; Check</span>';
    }
});

embExternalRunBtn.addEventListener("click", async () => {
    embExternalRunBtn.disabled = true;
    const original = embExternalRunBtn.innerHTML;
    embExternalRunBtn.innerHTML = '<span class="icon icon-spinner spinner" aria-hidden="true"></span> <span>Testing...</span>';

    try {
        const result = await api("/api/embeddings/external", 'POST', {
            providerId: embProviderSelect.value,
            model: embModelSelect.value
        });
        showEmbeddingResult(embExternalResult, result);
    } catch (err) {
        showEmbeddingResult(embExternalResult, { success: false, error: err.message });
    } finally {
        embExternalRunBtn.innerHTML = original;
        refreshExternalRunState();
    }
});

// --- Re-index (inline in the "model changed" banner) ---

// The re-index itself runs on the server, so it keeps going across page
// refreshes; the banner re-attaches to the live progress on load.
let reindexPollTimer = null;
let reindexFinishedMessage = null;
let reindexUiRunning = false;

function setBannerProgress(p) {
    const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
    embReindexProgressFill.style.width = pct + "%";
    embReindexProgressCount.textContent = `${p.done} / ${p.total}`;
    embReindexProgressLabel.textContent = p.label || "Indexing...";
}

async function loadReindexDetails() {
    embReindexDetails.textContent = "Counting items to index...";
    try {
        const summary = await api("/api/embeddings/reindex/summary");
        if (!summary.total) {
            embReindexDetails.textContent = "Nothing to index (no tools or messages found).";
            return;
        }
        embReindexDetails.textContent = `Will re-index ${summary.total} items: ${summary.tools} MCP tools, ${summary.messages} messages.`;
    } catch (err) {
        embReindexDetails.textContent = `Failed to load counts: ${escapeHtml(err.message)}`;
    }
}

function enterReindexRunningUi(initialProgress) {
    reindexUiRunning = true;
    embReindexBtn.disabled = true;
    embReindexError.classList.add("hidden");
    setBannerProgress(initialProgress);
    embReindexProgress.classList.remove("hidden");
    pollReindexProgress();
}

// If a re-index is running on the server (e.g. page was refreshed mid-run),
// attach the banner UI to the live progress.
async function syncReindexProgress() {
    if (reindexUiRunning) return;
    try {
        const p = await api("/api/embeddings/reindex/progress");
        if (p.running) enterReindexRunningUi(p);
    } catch { /* status endpoint hiccup — banner stays in its idle state */ }
}

function pollReindexProgress() {
    const tick = async () => {
        try {
            const p = await api("/api/embeddings/reindex/progress");
            setBannerProgress(p);

            if (p.running) {
                reindexPollTimer = setTimeout(tick, 500);
                return;
            }

            reindexUiRunning = false;
            embReindexBtn.disabled = false;
            embReindexProgress.classList.add("hidden");

            if (p.error) {
                embReindexError.innerHTML = `Re-index failed: ${escapeHtml(p.error)}${p.done ? ` (${p.done} of ${p.total} items were re-indexed — you can retry)` : ""}`;
                embReindexError.classList.remove("hidden");
            } else {
                // Show the completion message once; the warning is resolved
                // (indexed-with now matches the current model), so the next
                // status render hides the banner entirely.
                reindexFinishedMessage = p.success || `Re-indexed ${p.done} items. Semantic search is up to date.`;
                await renderEmbeddingsStatus();
            }
        } catch {
            // Transient network error — keep polling.
            reindexPollTimer = setTimeout(tick, 1000);
        }
    };
    tick();
}

function updateEmbeddingBanner(status) {
    if (status?.needsReindex && status.indexedWith) {
        const name = shortModelName(status.indexedWith.model);
        embIndexedModelSpans.forEach(el => { if (el) el.textContent = name; });
        embChangedWarning.classList.remove("hidden");
        embChangedSuccess.classList.add("hidden");
        embChangedBanner.classList.remove("hidden");

        if (!reindexUiRunning) {
            loadReindexDetails();
            syncReindexProgress();
        }
    } else if (reindexFinishedMessage && !reindexUiRunning) {
        embChangedWarning.classList.add("hidden");
        embReindexError.classList.add("hidden");
        embReindexProgress.classList.add("hidden");
        embChangedSuccessText.textContent = reindexFinishedMessage;
        embChangedSuccess.classList.remove("hidden");
        embChangedBanner.classList.remove("hidden");
        reindexFinishedMessage = null;
    } else {
        embChangedBanner.classList.add("hidden");
    }
}

embReindexBtn.addEventListener("click", async () => {
    if (reindexUiRunning) return;
    embReindexBtn.disabled = true;
    embReindexError.classList.add("hidden");

    try {
        const res = await api("/api/embeddings/reindex", 'POST');
        if (!res.started) {
            embReindexError.textContent = res.error || "Could not start re-index";
            embReindexError.classList.remove("hidden");
            embReindexBtn.disabled = false;
            return;
        }
        enterReindexRunningUi({ done: 0, total: res.total || 0, label: "Counting items to index..." });
    } catch (err) {
        embReindexError.textContent = err.message;
        embReindexError.classList.remove("hidden");
        embReindexBtn.disabled = false;
    }
});
