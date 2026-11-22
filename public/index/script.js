/**
 * Chat UI entry point.
 *
 * Module layout (public/index/js/):
 *   state.js        — shared state object + DOM/format helpers
 *   api.js          — fetch wrapper
 *   markdown.js     — marked/highlight.js setup
 *   profiles.js     — profile dropdown
 *   models.js       — model selection modal
 *   mcp.js          — MCP servers modal (list, toggle, add/remove)
 *   conversations.js— sidebar list, selection, new-chat state
 *   messages.js     — message bubbles, tool results, tool-call approval
 *   streaming.js    — send + SSE stream consumption
 *   events.js       — global event wiring, theme/sidebar init
 *   search.js       — message search modal (keyword/semantic, debounced)
 **/

import { $, state, loadUIState } from "./js/state.js";
import { setupMarked } from "./js/markdown.js";
import { initTheme, initEvents, switchSidebarTab } from "./js/events.js";
import { initSearch } from "./js/search.js";
import { loadModels, initModelsModal } from "./js/models.js";
import { loadMcpServers, initMcpModal } from "./js/mcp.js";
import { loadProfiles } from "./js/profiles.js";
import { loadConversations, selectConversation, setNewState, setProjectIdleState } from "./js/conversations.js";
import { selectProject } from "./js/projects.js";
import { initSettings } from "/js/settings/index.js";

setupMarked();
initTheme();
initEvents();
initSearch();
initModelsModal();
initMcpModal();
initSettings();

(async () => {
    try {
        const h = new Date().getHours();
        const greeting = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
        $("greeting-text").textContent = greeting;

        // Warm the data caches up front so the Models/MCP drawers are
        // instant whenever they're opened.
        await Promise.all([loadModels(), loadMcpServers(), loadProfiles()]);

        // If the user already started a chat while the caches were loading,
        // do not restore the saved chat on top of the live run — that would
        // clear the transcript and make the reply appear only after a refresh.
        const userTookOver = () => state.streaming || state.activeConvId != null;
        if (userTookOver()) return;

        // Restore the last UI selection (sidebar tab, project, chat) so a
        // reload lands where the user left off.
        const saved = loadUIState();
        const convos = await loadConversations();

        // Loading the conversation list is a second async gap. The user may
        // have clicked "New Chat" and sent the first prompt while it was in
        // flight; restoring now would close that run's stream and wipe the
        // transcript, so the answer would only show up after a refresh.
        if (userTookOver()) return;

        // Restore a new chat's temporary permission key so "this chat" grants
        // set from the MCP drawer survive a reload before the first message.
        state.tempChatId = saved.tempChatId || null;
        state.tempChatProjectId = saved.tempProjectId || null;

        const openFallbackChat = () => {
            if (convos.length) selectConversation(convos[0].id, convos[0].title, convos[0].profile_id, convos[0].mcp_servers);
            else setNewState();
        };

        if (saved.tab === "projects") {
            // Switches the sidebar panels and loads the projects list.
            await switchSidebarTab("projects");
            const project = state.projectsData.find(p => p.id === saved.projectId);
            if (project) {
                await selectProject(project.id);
                const chat = state.projectChats.find(c => c.id === saved.chatId);
                if (chat) await selectConversation(chat.id, chat.title, chat.profile_id);
                else setNewState();
            } else {
                setProjectIdleState();
            }
        } else if (saved.chatId) {
            const c = convos.find(x => x.id === saved.chatId);
            if (c) await selectConversation(c.id, c.title, c.profile_id, c.mcp_servers);
            else openFallbackChat();
        } else {
            openFallbackChat();
        }
    } catch (err) {
        console.error("Init error:", err);
    }
})();
