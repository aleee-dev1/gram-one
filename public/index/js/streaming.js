/** Sending messages. Both project chats and global chats use the agent loop. **/

import { api } from "./api.js";
import { state, $, saveUIState, updateActiveConvUI } from "./state.js";
import { renderConvItem, toggleChatUI } from "./conversations.js";
import { getPrimaryModel } from "./models.js";
import { sendAgentMessage } from "./agent.js";

export async function sendMessage({ text = "" } = {}) {
    text = $("user-input").value.trim();
    if (!text) return;
    $("user-input").value = "";
    autoResize();

    // A send can beat the boot restore on a fresh page load, when no chat has
    // been selected yet. Treat that as a new chat instead of posting to a
    // null conversation id.
    if (state.activeConvId === "new" || state.activeConvId == null) {
        const body = { profile_id: state.selectedProfileId };
        if (state.activeProjectId) body.project_id = state.activeProjectId;
        // Hand "this chat" permissions set before the chat existed over to its
        // real conversation id.
        if (state.tempChatId) body.chat_scope_key = state.tempChatId;
        const { id } = await api("/api/conversations", "POST", body);
        state.activeConvId = id;
        state.tempChatId = null;
        state.tempChatProjectId = null;
        saveUIState();

        if (!state.activeProjectId) {
            renderConvItem({ id, title: "New Conversation", profile_id: state.selectedProfileId });
        } else {
            const { refreshProjectChats } = await import("./projects.js");
            await refreshProjectChats();
        }
        // setNewState() hid the transcript in favour of the empty state.
        // The first message is now on its way, so show the chat area again —
        // otherwise the answer renders into a hidden #messages container and
        // only becomes visible after a full page refresh.
        toggleChatUI(true);
        $("chat-title").textContent = "New Conversation";
        updateActiveConvUI();
    }

    // Project chats get a full multi-step loop; global chats are capped to a
    // single tool call server-side (web tools only).
    await sendAgentMessage(text, getPrimaryModel());
}

export function autoResize() {
    const ta = $("user-input");
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
}
