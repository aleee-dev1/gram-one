/** Message search modal: 1s-debounced keyword/semantic search, results
    open the conversation the message belongs to. **/

import { api } from "./api.js";
import { $, escapeHtml } from "./state.js";
import { selectConversation } from "./conversations.js";
import { openDialog, closeDialog } from "/js/dialog.js";
import { showChat } from "/js/settings/index.js";

const DEBOUNCE_MS = 1000;

let debounceTimer = null;
let searchSeq = 0;   // guards against stale responses after rapid edits

export function initSearch() {
    $("search-btn").onclick = openSearchModal;
    $("search-close").onclick = closeSearchModal;

    // Click on the dimmed overlay closes the modal; Escape and the
    // focus trap are handled by dialog.js.
    $("search-modal").onclick = (e) => {
        if (e.target === $("search-modal")) closeSearchModal();
    };

    $("search-input").addEventListener("input", onSearchInput);
    $("search-input").addEventListener("keydown", (e) => {
        // Enter skips the debounce and searches immediately.
        if (e.key === "Enter") {
            e.preventDefault();
            clearTimeout(debounceTimer);
            runSearch($("search-input").value.trim());
        }
    });

    $("search-results").onclick = (e) => {
        const item = e.target.closest(".search-result-item");
        if (!item) return;
        const convId = Number(item.dataset.convId);
        if (!convId) return;
        closeSearchModal();
        showChat(); // a result always opens in the chat view
        selectConversation(convId, item.dataset.convTitle, null, null, item.dataset.messageId || null);
    };
}

function openSearchModal() {
    openDialog($("search-modal"), { initialFocus: $("search-input") });
    const input = $("search-input");
    input.value = "";
    showHint("Type to search across all conversations.");
}

function closeSearchModal() {
    closeDialog($("search-modal"));
    clearTimeout(debounceTimer);
    searchSeq++; // invalidate any in-flight request
}

function onSearchInput() {
    const q = $("search-input").value.trim();
    clearTimeout(debounceTimer);
    if (!q) {
        searchSeq++;
        showHint("Type to search across all conversations.");
        return;
    }
    showHint("Searching…");
    debounceTimer = setTimeout(() => runSearch(q), DEBOUNCE_MS);
}

async function runSearch(q) {
    if (!q) return;
    const seq = ++searchSeq;
    try {
        const { results } = await api(`/api/search?q=${encodeURIComponent(q)}`);
        if (seq !== searchSeq) return; // a newer search superseded this one
        renderResults(results);
    } catch (err) {
        if (seq !== searchSeq) return;
        showHint(`Search failed: ${err.message}`);
    }
}

function renderResults(results) {
    const container = $("search-results");
    if (!results || !results.length) {
        showHint("No matching messages.");
        return;
    }
    container.innerHTML = results.map(r => `
        <button type="button" class="search-result-item" data-conv-id="${r.conversation_id}" data-message-id="${r.id}" data-conv-title="${escapeHtml(r.conversation_title || "New Conversation")}">
            <div class="search-result-top">
                <span class="badge ${r.role === 'user' ? 'badge-neutral' : 'badge-info'}">${escapeHtml(r.role)}</span>
                <span class="search-result-conv">${escapeHtml(r.conversation_title || "New Conversation")}</span>
            </div>
            <div class="search-result-snippet">${escapeHtml(r.snippet)}</div>
            <div class="search-result-meta">${new Date(r.created_at * 1000).toLocaleString()}</div>
        </button>`).join('');
}

function showHint(text) {
    $("search-results").innerHTML = `<div class="search-empty">${escapeHtml(text)}</div>`;
}
