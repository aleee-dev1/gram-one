/** Providers view: provider list, add/edit modal, model fetching, delete. **/

import { api, escapeHtml } from "./utils.js";
import { openDialog, closeDialog } from "../dialog.js";

let providers = [];
let editingProviderId = null;
let providerToDelete = null;
let fetchedModels = [];
// model_ids already stored in the DB for this provider — their rows must
// never be deleted or re-created on save, only enabled/disabled in place.
let existingModelIds = new Set();
let providersLoaded = false;

const providerList = document.getElementById("provider-list");
const providerEmptyState = document.getElementById("provider-empty-state");
const statusContainer = document.getElementById("status-container");
const addProviderBtn = document.getElementById("add-provider-btn");
const providerModal = document.getElementById("provider-modal");
const modalTitle = document.getElementById("modal-title");
const providerForm = document.getElementById("provider-form");
const providerIdInput = document.getElementById("provider-id");
const providerNameInput = document.getElementById("provider-name");
const providerBaseUrlInput = document.getElementById("provider-base-url");
const providerApiKeyEnvInput = document.getElementById("provider-api-key-env");
const fetchModelsBtn = document.getElementById("fetch-models-btn");
const fetchBtnText = document.getElementById("fetch-btn-text");
const fetchSpinner = document.getElementById("fetch-spinner");
const fetchRefreshIcon = document.getElementById("fetch-refresh-icon");
const modelsError = document.getElementById("models-error");
const modelsSuccess = document.getElementById("models-success");
const modelsLoading = document.getElementById("models-loading");
const modelsList = document.getElementById("settings-provider-models");
const noModels = document.getElementById("no-models");
const closeModalBtn = document.getElementById("close-modal-btn");
const cancelModalBtn = document.getElementById("cancel-modal-btn");
const saveModalBtn = document.getElementById("save-modal-btn");
const saveBtnText = document.getElementById("save-btn-text");
const deleteModal = document.getElementById("settings-delete-modal");
const deleteProviderName = document.getElementById("delete-provider-name");
const cancelDeleteBtn = document.getElementById("cancel-delete-btn");
const confirmDeleteBtn = document.getElementById("confirm-delete-btn");

/** Read-only access for other views (e.g. the embeddings provider dropdown). */
export function getProviders() {
    return providers;
}

/** Loads providers once; subsequent calls return the cached list. */
export async function ensureProvidersLoaded() {
    if (!providers.length) {
        try { providers = await api("/api/providers"); } catch { providers = []; }
    }
    return providers;
}

function showStatus(message, isError = false, isSuccess = false) {
    const statusIcon = isError ? "x-circle" : isSuccess ? "check" : "warning";
    statusContainer.innerHTML = `
        <div class="${isError ? 'error-box' : isSuccess ? 'success-box' : 'warning-box'} animate-fade-in" role="alert">
            <span class="icon icon-${statusIcon} status-box-icon" aria-hidden="true"></span>
            <div>${escapeHtml(message)}</div>
        </div>`;
    setTimeout(() => { statusContainer.innerHTML = ""; }, 5000);
}

export async function loadProviders() {
    try {
        providers = await api("/api/providers");
        providersLoaded = true;
        renderProviderList();
    } catch (err) {
        console.error("Failed to load providers:", err);
        showStatus("Failed to load providers: " + err.message, true);
    }
}

function renderProviderList() {
    providerList.innerHTML = "";

    if (!providers.length) {
        providerEmptyState.classList.remove("hidden");
        return;
    }

    providerEmptyState.classList.add("hidden");

    providers.forEach(provider => {
        const card = document.createElement("div");
        card.className = "provider-card panel";
        card.dataset.id = provider.id;

        const modelCount = provider.models?.length || 0;
        const enabledCount = provider.models?.filter(m => m.enabled).length || 0;

        card.innerHTML = `
            <div class="provider-card-header">
                <div class="provider-card-toggle" data-toggle="${provider.id}">
                    <span class="icon icon-chevron-down expand-icon" aria-hidden="true"></span>
                    <span class="card-title">${escapeHtml(provider.name)}</span>
                    <span class="badge badge-neutral">${enabledCount}/${modelCount} models</span>
                </div>
                <div class="card-actions">
                    <button class="icon-btn edit-provider" data-id="${provider.id}" aria-label="Edit provider" title="Edit">
                        <span class="icon icon-edit" aria-hidden="true"></span>
                    </button>
                    <button class="icon-btn delete-provider" data-id="${provider.id}" aria-label="Delete provider" title="Delete">
                        <span class="icon icon-trash" aria-hidden="true"></span>
                    </button>
                </div>
            </div>
            <div id="provider-details-${provider.id}" class="provider-details">
                <div class="provider-info-grid">
                    <div>
                        <p class="provider-info-label">Name</p>
                        <p class="provider-info-value">${escapeHtml(provider.name)}</p>
                    </div>
                    <div>
                        <p class="provider-info-label">Base URL</p>
                        <p class="provider-info-value truncate">${escapeHtml(provider.base_url)}</p>
                    </div>
                    <div>
                        <p class="provider-info-label">API Key Env Var</p>
                        <p class="provider-info-value">${escapeHtml(provider.api_key_env)}</p>
                    </div>
                    <div>
                        <p class="provider-info-label">Created</p>
                        <p class="provider-info-value">${provider.created_at ? new Date(provider.created_at * 1000).toLocaleString() : 'Unknown'}</p>
                    </div>
                </div>
                <div>
                    <p class="provider-info-label provider-models-label">Enabled Models (${enabledCount})</p>
                    <div class="badge-list">
                        ${(provider.models || []).filter(m => m.enabled).map(m =>
                            `<span class="badge badge-success">${escapeHtml(m.model_id)}</span>`
                        ).join('') || '<span class="provider-models-empty">None</span>'}
                    </div>
                </div>
            </div>
        `;

        // Toggle details
        const toggleEl = card.querySelector('[data-toggle]');
        const detailsEl = card.querySelector('.provider-details');
        const expandIcon = card.querySelector('.expand-icon');

        toggleEl.addEventListener('click', () => {
            const isOpen = detailsEl.classList.toggle('open');
            expandIcon.style.transform = isOpen ? 'rotate(180deg)' : 'rotate(0deg)';
        });

        // Edit button
        card.querySelector('.edit-provider').addEventListener('click', (e) => {
            e.stopPropagation();
            openProviderModal(provider.id);
        });

        // Delete button
        card.querySelector('.delete-provider').addEventListener('click', (e) => {
            e.stopPropagation();
            confirmProviderDelete(provider.id);
        });

        providerList.appendChild(card);
    });
}

/** --- PROVIDER MODAL --- **/
function resetProviderForm() {
    providerForm.reset();
    providerIdInput.value = "";
    fetchedModels = [];
    existingModelIds = new Set();
    modelsList.innerHTML = "";
    modelsList.classList.add("hidden");
    noModels.classList.remove("hidden");
    modelsError.classList.add("hidden");
    modelsSuccess.classList.add("hidden");
    modelsError.textContent = "";
    modelsSuccess.textContent = "";
    fetchModelsBtn.disabled = false;
    fetchBtnText.textContent = "Load Models";
    fetchSpinner.classList.add("hidden");
    fetchRefreshIcon.style.display = "";
    saveModalBtn.disabled = true;
    saveBtnText.textContent = "Save Provider";
}

export function openProviderModal(id = null) {
    editingProviderId = id;
    resetProviderForm();

    if (id) {
        modalTitle.textContent = "Edit Provider";
        saveBtnText.textContent = "Update Provider";
        const provider = providers.find(p => p.id == id);
        if (provider) {
            providerNameInput.value = provider.name;
            providerBaseUrlInput.value = provider.base_url;
            providerApiKeyEnvInput.value = provider.api_key_env;

            // Pre-populate models from the stored configuration: every DB
            // row is marked as existing (never re-added on save) and the
            // currently enabled ones render pre-selected.
            if (provider.models && provider.models.length > 0) {
                existingModelIds = new Set(provider.models.map(m => m.model_id));
                fetchedModels = provider.models.map(m => ({
                    id: m.model_id,
                    name: m.model_id,
                    context_length: m.context_length,
                    enabled: m.enabled === 1
                }));
                renderModelTags();
                saveModalBtn.disabled = false;
                const selectedCount = fetchedModels.filter(m => m.enabled).length;
                modelsSuccess.textContent = `${selectedCount} model(s) selected from previous configuration. Load Models to refresh the list from the provider.`;
                modelsSuccess.classList.remove("hidden");
            }
        }
    } else {
        modalTitle.textContent = "Add Provider";
        saveBtnText.textContent = "Save Provider";
    }

    openDialog(providerModal, { initialFocus: providerNameInput });
}

export function closeProviderModal() {
    closeDialog(providerModal);
    editingProviderId = null;
    resetProviderForm();
}

/** --- PROVIDER MODEL FETCHING --- **/
export async function fetchProviderModels() {
    const baseUrl = providerBaseUrlInput.value.trim();
    const apiKeyEnv = providerApiKeyEnvInput.value.trim();

    if (!baseUrl || !apiKeyEnv) {
        modelsError.textContent = "Please enter Base URL and API Key Environment Variable first";
        modelsError.classList.remove("hidden");
        return;
    }

    // Validate URL
    try {
        new URL(baseUrl);
    } catch {
        modelsError.textContent = "Invalid Base URL format";
        modelsError.classList.remove("hidden");
        return;
    }

    modelsError.classList.add("hidden");
    modelsSuccess.classList.add("hidden");
    modelsLoading.classList.remove("hidden");
    modelsList.classList.add("hidden");
    noModels.classList.add("hidden");
    fetchModelsBtn.disabled = true;
    fetchBtnText.textContent = "Loading...";
    fetchSpinner.classList.remove("hidden");
    fetchRefreshIcon.style.display = "none";

    try {
        let models;
        if (editingProviderId) {
            const res = await api(`/api/providers/${editingProviderId}/fetch-models`, 'POST');
            models = res.models;
        } else {
            // For new provider, test the connection without saving
            const testRes = await fetch('/api/test/provider-models', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ baseUrl, apiKeyEnv })
            });
            const testData = await testRes.json();
            if (!testRes.ok) throw new Error(testData.error || 'Failed to fetch models');
            models = testData.models;
        }

        if (!models || !models.length) {
            modelsError.textContent = "No models returned from provider";
            modelsError.classList.remove("hidden");
            return;
        }

        // Merge with the stored configuration: models already added to this
        // provider keep their enabled state and are tagged as existing so
        // saving never re-creates or overrides their DB rows.
        const storedProvider = editingProviderId ? providers.find(p => p.id == editingProviderId) : null;
        const storedModels = new Map((storedProvider?.models || []).map(m => [m.model_id, m]));
        existingModelIds = new Set(storedModels.keys());

        fetchedModels = models.map(m => {
            const stored = storedModels.get(m.id);
            return {
                id: m.id,
                name: m.name || m.id,
                context_length: m.context_length ?? stored?.context_length ?? null,
                enabled: stored ? stored.enabled === 1 : false
            };
        });

        // Keep any stored models the provider API no longer lists so their
        // rows are preserved (rendered after the fetched ones).
        for (const [modelId, stored] of storedModels) {
            if (!fetchedModels.some(m => m.id === modelId)) {
                fetchedModels.push({
                    id: modelId,
                    name: modelId,
                    context_length: stored.context_length,
                    enabled: stored.enabled === 1
                });
            }
        }

        renderModelTags();
        const selectedCount = fetchedModels.filter(m => m.enabled).length;
        modelsSuccess.textContent = `Loaded ${models.length} model(s). ${selectedCount} already selected from previous configuration. Click tags to toggle selection.`;
        modelsSuccess.classList.remove("hidden");
        saveModalBtn.disabled = false;

    } catch (err) {
        console.error("Fetch models error:", err);
        modelsError.textContent = err.message;
        modelsError.classList.remove("hidden");
        fetchedModels = [];
        modelsList.innerHTML = "";
        modelsList.classList.add("hidden");
        noModels.classList.remove("hidden");
        saveModalBtn.disabled = true;
    } finally {
        modelsLoading.classList.add("hidden");
        fetchModelsBtn.disabled = false;
        fetchBtnText.textContent = "Load Models";
        fetchSpinner.classList.add("hidden");
        fetchRefreshIcon.style.display = "";
    }
}

/** Renders fetched models as selectable tags. Multiple tags can be
    selected; models already stored for this provider start pre-selected
    (deselection only disables them — their DB rows are never recreated). */
function renderModelTags() {
    modelsList.innerHTML = "";

    if (!fetchedModels.length) {
        modelsList.classList.add("hidden");
        noModels.classList.remove("hidden");
        return;
    }

    noModels.classList.add("hidden");
    modelsList.classList.remove("hidden");

    fetchedModels.forEach((model, index) => {
        const tag = document.createElement("button");
        tag.type = "button";
        tag.className = "model-tag" +
            (model.enabled ? " model-tag-selected" : "") +
            (existingModelIds.has(model.id) ? " model-tag-existing" : "");
        tag.setAttribute("aria-pressed", model.enabled ? "true" : "false");
        tag.title = existingModelIds.has(model.id)
            ? "Already added — saved models keep their configuration"
            : "Click to select";
        tag.innerHTML = `
            <span class="icon icon-check-bold model-tag-check" style="${model.enabled ? '' : 'display:none;'}" aria-hidden="true"></span>
            <span>${escapeHtml(model.id)}</span>
        `;
        tag.addEventListener('click', () => {
            fetchedModels[index].enabled = !fetchedModels[index].enabled;
            tag.classList.toggle("model-tag-selected", fetchedModels[index].enabled);
            tag.setAttribute("aria-pressed", fetchedModels[index].enabled ? "true" : "false");
            tag.querySelector(".model-tag-check").style.display = fetchedModels[index].enabled ? "" : "none";
            updateSaveButtonState();
        });
        modelsList.appendChild(tag);
    });

    updateSaveButtonState();
}

function updateSaveButtonState() {
    const hasEnabled = fetchedModels.some(m => m.enabled);
    saveModalBtn.disabled = !hasEnabled;
}

/** --- SAVE PROVIDER --- **/
async function saveProvider(e) {
    e.preventDefault();

    const name = providerNameInput.value.trim();
    const baseUrl = providerBaseUrlInput.value.trim();
    const apiKeyEnv = providerApiKeyEnvInput.value.trim();
    const models = fetchedModels.filter(m => m.enabled).map(m => ({ model_id: m.id, enabled: true, context_length: m.context_length ?? null }));

    if (!name || !baseUrl || !apiKeyEnv) {
        showStatus("All fields are required", true);
        return;
    }

    if (!models.length) {
        showStatus("At least one model must be selected", true);
        return;
    }

    saveModalBtn.disabled = true;
    saveBtnText.textContent = editingProviderId ? "Updating..." : "Saving...";

    try {
        if (editingProviderId) {
            await api(`/api/providers/${editingProviderId}`, 'PUT', { name, baseUrl, apiKeyEnv, models });
            showStatus("Provider updated successfully!", false, true);
        } else {
            await api('/api/providers', 'POST', { name, baseUrl, apiKeyEnv, models });
            showStatus("Provider created successfully!", false, true);
        }

        closeProviderModal();
        await loadProviders();
    } catch (err) {
        console.error("Save provider error:", err);
        showStatus(err.message, true);
    } finally {
        saveModalBtn.disabled = false;
        saveBtnText.textContent = editingProviderId ? "Update Provider" : "Save Provider";
    }
}

/** --- DELETE PROVIDER --- **/
function confirmProviderDelete(id) {
    const provider = providers.find(p => p.id == id);
    if (!provider) return;

    providerToDelete = id;
    deleteProviderName.textContent = provider.name;
    openDialog(deleteModal, { initialFocus: cancelDeleteBtn }); // focus the safe action
}

export function closeProviderDeleteModal() {
    closeDialog(deleteModal);
    providerToDelete = null;
}

async function deleteProvider() {
    if (!providerToDelete) return;

    confirmDeleteBtn.disabled = true;
    confirmDeleteBtn.textContent = "Deleting...";

    try {
        await api(`/api/providers/${providerToDelete}`, 'DELETE');
        showStatus("Provider deleted successfully!", false, true);
        closeProviderDeleteModal();
        await loadProviders();
    } catch (err) {
        console.error("Delete provider error:", err);
        showStatus(err.message, true);
    } finally {
        confirmDeleteBtn.disabled = false;
        confirmDeleteBtn.textContent = "Delete";
    }
}

/** --- Provider event listeners --- **/
addProviderBtn.addEventListener("click", () => openProviderModal(null));
closeModalBtn.addEventListener("click", closeProviderModal);
cancelModalBtn.addEventListener("click", closeProviderModal);
providerModal.addEventListener("click", (e) => {
    if (e.target === providerModal) closeProviderModal();
});
deleteModal.addEventListener("click", (e) => {
    if (e.target === deleteModal) closeProviderDeleteModal();
});
fetchModelsBtn.addEventListener("click", fetchProviderModels);
providerForm.addEventListener("submit", saveProvider);
cancelDeleteBtn.addEventListener("click", closeProviderDeleteModal);
confirmDeleteBtn.addEventListener("click", deleteProvider);
// Escape handling comes from dialog.js (focus trap) on each dialog.
