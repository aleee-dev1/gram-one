/** Shared chat state, DOM helpers and formatting utils. **/

export const state = {
    activeConvId: null,
    streaming: false,
    abortController: null,
    profilesData: [],
    modelsData: [],
    modelSelection: { multi: false, models: [] },
    mcpServersData: [],
    selectedProfileId: "",
    // Project state
    activeProjectId: null,
    projectsData: [],
    projectChats: [],
    sidebarTab: "chats", // "chats" | "projects"
    // Chat-scoped permission key. While the composer is in the "new" state
    // (no conversation row yet) permissions are stored under a temporary key,
    // migrated to the real conversation id on the first send.
    tempChatId: null,
    tempChatProjectId: null,
    agentRun: null,        // latest run state for the open chat
    agentSeq: 0,           // last rendered event seq (for SSE replay)
    agentStream: null,     // active EventSource
    agentAbortController: null // wired to the Stop button for active runs
};

// ── persisted UI selection (localStorage) ────────────────────────────────────
// Remembers which sidebar tab was active and, within it, the selected chat
// (and project for the Projects tab) so a reload lands where the user left
// off. chatId is null for the "new chat" state.
const UI_STATE_KEY = "gram-one-ui";

export function saveUIState() {
    try {
        localStorage.setItem(UI_STATE_KEY, JSON.stringify({
            tab: state.sidebarTab,
            projectId: state.activeProjectId,
            chatId: state.activeConvId === "new" ? null : state.activeConvId,
            tempChatId: state.activeConvId === "new" ? state.tempChatId : null,
            tempProjectId: state.activeConvId === "new" ? state.tempChatProjectId : null
        }));
    } catch { /* storage unavailable — persistence is best-effort */ }
}

export function loadUIState() {
    try {
        const s = JSON.parse(localStorage.getItem(UI_STATE_KEY));
        return s && typeof s === "object" ? s : {};
    } catch {
        return {};
    }
}

/**
 * Stable identifier for "this chat", including a not-yet-created chat.
 * Returns null only when no chat context is open at all.
 */
export function getChatScopeKey() {
    if (state.activeConvId === "new") return state.tempChatId;
    if (state.activeConvId == null) return null;
    return String(state.activeConvId);
}

export const $ = (id) => document.getElementById(id);

export const domPurifyConfig = { ADD_TAGS: ['i'], ADD_ATTR: ['class', 'onclick', 'data-id'] };

// Entities are built by concatenation so no editor/tool can collapse them
// back into the characters they are meant to replace. (A no-op escape here
// makes every tool result render as live HTML.)
const ENT_AMP = "&" + "amp;";
const ENT_LT = "&" + "lt;";
const ENT_GT = "&" + "gt;";
const ENT_QUOT = "&" + "quot;";
const ENT_APOS = "&#" + "39;";

export const escapeHtml = (s) => String(s ?? "")
    .replace(/&/g, ENT_AMP)
    .replace(/</g, ENT_LT)
    .replace(/>/g, ENT_GT)
    .replace(/"/g, ENT_QUOT)
    .replace(/'/g, ENT_APOS);

export const scrollToBottom = () => $("messages").scrollTop = $("messages").scrollHeight;

export function updateActiveConvUI() {
    document.querySelectorAll(".conv-item").forEach(el =>
        el.classList.toggle("active", Number(el.dataset.id) === state.activeConvId));
}

export function updateProjectChatTabsUI() {
    document.querySelectorAll(".chat-tab").forEach(el =>
        el.classList.toggle("active", Number(el.dataset.convId) === state.activeConvId));
}