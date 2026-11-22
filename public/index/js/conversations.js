/** Conversation list, selection and new-conversation state. **/

import { api } from "./api.js";
import { state, $, escapeHtml, scrollToBottom, updateActiveConvUI, updateProjectChatTabsUI, saveUIState } from "./state.js";
import { renderProfiles } from "./profiles.js";
import { appendMessage, appendToolCallUI } from "./messages.js";
import { openDialog, closeDialog } from "/js/dialog.js";
import { showChat } from "/js/settings/index.js";
import { closeAgentStream, restoreAgentContext } from "./agent.js";

// Sidebar chats list: global (non-project) conversations only. Project chats
// live in the tab bar at the top of the chat area, never here.
export async function loadConversations() {
    try {
        const convos = await api("/api/conversations");
        const list = $("conv-list");
        if (!list) {
            console.error("conv-list element not found!");
            return convos;
        }
        list.innerHTML = "";
        [...convos].reverse().forEach(renderConvItem);
        return convos;
    } catch (err) {
        console.error("Failed to load conversations:", err);
        return [];
    }
}

export function renderConvItem(c) {
    const el = document.createElement("div");
    el.className = `conv-item ${c.id === state.activeConvId ? 'conv-item-active' : ''}`;
    el.dataset.id = c.id;
    el.innerHTML = `<span class="conv-title">${escapeHtml(c.title || "New Conversation")}</span>`;

    const del = document.createElement("button");
    del.className = "conv-delete";
    del.setAttribute("aria-label", "Delete conversation");
    del.innerHTML = '<span class="icon icon-trash" aria-hidden="true"></span>';
    del.onclick = async (e) => {
        e.stopPropagation();
        if (await confirmDelete()) {
            // Deleting the open chat mid-stream: stop the stream first so the
            // server turn can't write into a deleted conversation.
            if (state.activeConvId === c.id && state.streaming) state.abortController?.abort();
            await api(`/api/conversations/${c.id}`, 'DELETE');
            if (state.activeConvId === c.id) setNewState();
            el.remove();
        }
    };
    el.appendChild(del);
    el.onclick = () => {
        if (state.streaming) return;
        // Picking a chat always lands on the chat view, even when a settings
        // view (Profiles/Web/Embeddings/…) is currently shown on the right.
        showChat();
        selectConversation(c.id, c.title, c.profile_id, c.mcp_servers);
    };
    $("conv-list").prepend(el);
}

export async function selectConversation(id, title, profileId, mcpServers, focusMessageId = null) {
    // Never clear the transcript while a run is streaming into it. This also
    // protects against a slow boot restore landing after the first message.
    if (state.streaming) return;
    try {
        state.activeConvId = id;
        saveUIState();
        setComposerEnabled(true);
        $("chat-title").textContent = title || "New Conversation";
        toggleChatUI(true);

        // Close mobile drawer + backdrop
        const sidebar = $("sidebar");
        const backdrop = $("sidebar-backdrop");
        sidebar.classList.remove("mobile-open");
        backdrop.classList.remove("visible");

        $("profile-dropdown-btn").disabled = true;
        if (profileId) {
            state.selectedProfileId = profileId;
            const p = state.profilesData.find(x => x.id == profileId);
            if (p) $("profile-dropdown-label").textContent = p.name;
            renderProfiles();
        }

        updateActiveConvUI();
        updateProjectChatTabsUI();

        $("messages").innerHTML = "";
        const msgs = await api(`/api/conversations/${id}/messages`);
        const pendingToolBlocks = new Map();
        msgs.forEach(m => {
            // Pair a stored tool result with the call that produced it so the
            // transcript shows one unified block instead of two cards.
            if (m.role === "tool" && pendingToolBlocks.has(m.tool_call_id)) {
                const block = pendingToolBlocks.get(m.tool_call_id);
                pendingToolBlocks.delete(m.tool_call_id);
                block.setResult(m.content);
                return;
            }
            const { toolsContainer } = appendMessage(m.role, m.content, {
                prompt_tokens: m.prompt_tokens,
                completion_tokens: m.completion_tokens,
                tool_name: m.tool_name,
                messageId: m.id
            });
            (m.tool_calls || []).forEach(tc => {
                const block = appendToolCallUI(toolsContainer, tc, true);
                pendingToolBlocks.set(tc.id, block);
            });
        });

        // Jump to a specific message (e.g. opened from search results)…
        const target = focusMessageId != null
            ? $("messages").querySelector(`[data-message-id="${focusMessageId}"]`)
            : null;
        if (target) {
            target.scrollIntoView({ block: "center" });
            target.classList.add("message-flash");
            setTimeout(() => target.classList.remove("message-flash"), 2000);
        } else {
            // …otherwise land at the newest message as usual.
            scrollToBottom();
        }

        // Restore agent mode and re-attach to any active run. If a run is
        // still going, its replay replaces the transcript rendered above.
        if (state.activeProjectId) restoreAgentContext(id);
    } catch (err) {
        console.error("selectConversation error:", err);
    }
}

// Enable/disable the composer. Disabled on the Projects tab while no
// project is selected; everything else (new chat, project chat) enables it.
function setComposerEnabled(enabled) {
    $("user-input").disabled = !enabled;
    $("send-btn").disabled = !enabled;
}

// Projects tab with no project selected yet: reset the chat area and keep
// the composer disabled until a project is picked. selectProject /
// setNewState / selectConversation re-enable it afterwards.
export function setProjectIdleState() {
    // A slow boot restore must not tear down a run the user already started.
    if (state.streaming) return;
    closeAgentStream();
    state.activeConvId = null;
    saveUIState();
    $("chat-title").textContent = "";
    $("messages").innerHTML = "";
    $("profile-dropdown-btn").disabled = true;
    toggleChatUI(false);
    setComposerEnabled(false);
}

export function setNewState({ fresh = false } = {}) {
    // Same protection as selectConversation: never reset the UI (which closes
    // the SSE stream and clears #messages) while a turn is streaming into it.
    if (state.streaming) return;
    closeAgentStream();
    // A new chat has no conversation id yet, but "this chat" permissions can
    // already be set from the MCP drawer. Give it a stable temporary key that
    // is transferred to the real id when the first message is sent. `fresh`
    // forces a new key for an explicit "New Chat" action; other callers reuse
    // the current one (including the boot restore).
    if (fresh || !state.tempChatId || state.tempChatProjectId !== state.activeProjectId) {
        state.tempChatId = `tmp_${crypto.randomUUID()}`;
        state.tempChatProjectId = state.activeProjectId;
    }
    state.activeConvId = "new";
    saveUIState();
    setComposerEnabled(true);
    $("chat-title").textContent = "New Conversation";
    $("messages").innerHTML = "";
    toggleChatUI(false);
    $("profile-dropdown-btn").disabled = false;

    updateActiveConvUI();
}

// ── composer tool buttons ────────────────────────────────────────────────────
// Project chats get the MCP button. Global chats always have the web tools
// available, so there is no toggle to manage.
function updateComposerTools() {
    $("mcp-btn").classList.toggle("hidden", !state.activeProjectId);
}

export function toggleChatUI(isChatting) {
    // The chat header shows the conversation title for normal chats; when a
    // project is active the tab bar at the top replaces it, so hide it.
    $("chat-header").classList.toggle("hidden", !isChatting || !!state.activeProjectId);
    $("messages").classList.toggle("hidden", !isChatting);
    $("empty-state").classList.toggle("hidden", isChatting);
    $("chat-area").classList.toggle("justify-center", !isChatting);
    updateComposerTools();
}

export function confirmDelete() {
    return new Promise(res => {
        openDialog($("delete-modal"), { initialFocus: $("cancel-delete") }); // focus the safe action
        const done = (val) => { closeDialog($("delete-modal")); res(val); };
        $("confirm-delete").onclick = () => done(true);
        $("cancel-delete").onclick = () => done(false);
    });
}
