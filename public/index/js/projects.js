/** Projects: sidebar list, chat tab bar, project CRUD, folder picker. **/

import { state, $, escapeHtml, saveUIState } from "./state.js";
import { api, getProjects, createProject, deleteProject, getProjectChats, updateProject, browseDirs } from "./api.js";
import { selectConversation, setNewState, confirmDelete } from "./conversations.js";
import { openDialog, closeDialog } from "/js/dialog.js";
import { showChat } from "/js/settings/index.js";

// Load all projects and render them in the sidebar.
export async function loadProjects() {
    try {
        state.projectsData = await getProjects();
        renderProjectsList();
    } catch (err) {
        console.error("Failed to load projects:", err);
    }
}

// Render the project list in the sidebar.
export function renderProjectsList() {
    const list = $("projects-list");
    if (!list) return;

    if (!state.projectsData.length) {
        list.innerHTML = '<div class="project-empty">No projects yet. Click "New Project" to create one.</div>';
        return;
    }

    list.innerHTML = "";
    for (const p of state.projectsData) {
        const el = document.createElement("div");
        el.className = `project-item ${p.id === state.activeProjectId ? "active" : ""}`;
        el.innerHTML = `
            <span class="project-name">${escapeHtml(p.name)}</span>
            <button class="project-delete" aria-label="Delete project" title="Delete project">
                <span class="icon icon-trash" aria-hidden="true"></span>
            </button>
        `;

        el.onclick = async () => {
            // Switching projects mid-run would orphan the active agent stream.
            if (state.streaming) return;
            // Picking a project always lands on the chat view, even when a
            // settings view is currently shown on the right.
            showChat();
            await selectProject(p.id);
            if (state.projectChats.length) {
                const first = state.projectChats[0];
                await selectConversation(first.id, first.title, first.profile_id);
            } else {
                setNewState();
            }
        };

        el.querySelector(".project-delete").onclick = async (e) => {
            e.stopPropagation();
            if (confirm(`Delete project "${p.name}"? Its chats will become regular chats.`)) {
                await deleteProject(p.id);
                if (state.activeProjectId === p.id) exitProject();
                await loadProjects();
            }
        };

        list.appendChild(el);
    }
}

// Leave the current project: forget it and hide its tab bar.
export function exitProject() {
    state.activeProjectId = null;
    state.projectChats = [];
    hideChatTabBar();
    saveUIState();
}

// Select a project: load its chats into the tab bar at the top of the chat
// area. The caller decides which chat (if any) to open.
export async function selectProject(projectId) {
    state.activeProjectId = projectId;
    renderProjectsList();
    showChatTabBar();

    try {
        state.projectChats = await getProjectChats(projectId);
    } catch (err) {
        console.error("Failed to load project chats:", err);
        state.projectChats = [];
    }
    renderChatTabs();
    saveUIState();
}

// Create a project from the modal, then open it (empty, in "new chat" state
// that stays inside the project).
export async function handleCreateProject(name, path) {
    showChat(); // leave any settings view before opening the new project
    const id = await createProject(name, path);
    await loadProjects();
    await selectProject(id);
    setNewState();
    return id;
}

// ── edit project (folder icon in the project tab bar) ────────────────────────

export function openEditProjectModal() {
    const project = state.projectsData.find(p => p.id === state.activeProjectId);
    if (!project) return;
    $("project-edit-name-input").value = project.name;
    $("project-edit-path-input").value = project.path;
    $("project-edit-instructions-input").value = project.instructions || "";
    $("project-edit-save").disabled = true;
    openDialog($("edit-project-modal"), { initialFocus: $("project-edit-name-input") });
}

export function closeEditProjectModal() {
    closeDialog($("edit-project-modal"));
}

export function validateEditProjectForm() {
    $("project-edit-save").disabled =
        !$("project-edit-name-input").value.trim() || !$("project-edit-path-input").value.trim();
}

export async function handleSaveProjectEdit() {
    const project = state.projectsData.find(p => p.id === state.activeProjectId);
    if (!project) return;
    await updateProject(project.id, {
        name: $("project-edit-name-input").value,
        path: $("project-edit-path-input").value,
        instructions: $("project-edit-instructions-input").value
    });
    closeEditProjectModal();
    await loadProjects();
}

// "+" in the tab bar: show the new-chat state inside the project (greeting,
// profile selection enabled). Like global new chats, the conversation is
// only created on the first send — streaming.js then adds it to the tabs.
export function createNewProjectChat() {
    if (!state.activeProjectId) return;
    setNewState({ fresh: true });
    $("user-input").focus();
}

// Reload the active project's chats and re-render the tab bar (keeps titles
// current after a send).
export async function refreshProjectChats() {
    if (!state.activeProjectId) return;
    try {
        state.projectChats = await getProjectChats(state.activeProjectId);
        renderChatTabs();
    } catch (err) {
        console.error("Failed to refresh project chats:", err);
    }
}

// Render the browser-like chat tabs for the active project.
export function renderChatTabs() {
    const container = $("chat-tabs");
    if (!container) return;

    container.innerHTML = "";
    for (const chat of state.projectChats) {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.className = `chat-tab ${chat.id === state.activeConvId ? "active" : ""}`;
        tab.dataset.convId = chat.id;
        tab.role = "tab";
        tab.setAttribute("aria-selected", chat.id === state.activeConvId);
        tab.innerHTML = `
            <span class="chat-tab-title">${escapeHtml(chat.title || "New Conversation")}</span>
            <span class="chat-tab-close" aria-label="Close chat" title="Close chat">×</span>
        `;

        tab.onclick = (e) => {
            if (e.target.closest(".chat-tab-close")) return;
            // The sidebar chat list has the same guard: switching chats while
            // streaming detaches the DOM the events render into.
            if (state.streaming) return;
            selectConversation(chat.id, chat.title, chat.profile_id);
        };

        tab.querySelector(".chat-tab-close").onclick = async (e) => {
            e.stopPropagation();
            await closeProjectChat(chat.id);
        };

        container.appendChild(tab);
    }
}

// Delete one of the project's chats (with confirmation) and update the tabs.
async function closeProjectChat(convId) {
    if (!(await confirmDelete())) return;
    // Deleting the open chat mid-stream: stop the stream first so the server
    // turn can't write into a deleted conversation.
    if (state.activeConvId === convId && state.streaming) state.abortController?.abort();
    try {
        await api(`/api/conversations/${convId}`, "DELETE");
        state.projectChats = state.projectChats.filter(c => c.id !== convId);
        renderChatTabs();
        if (state.activeConvId === convId) {
            if (state.projectChats.length) {
                const first = state.projectChats[0];
                await selectConversation(first.id, first.title, first.profile_id);
            } else {
                setNewState();
            }
        }
    } catch (err) {
        console.error("Failed to delete conversation:", err);
    }
}

export function showChatTabBar() {
    const tabBar = $("chat-tab-bar");
    if (tabBar) tabBar.classList.remove("hidden");
}

export function hideChatTabBar() {
    const tabBar = $("chat-tab-bar");
    if (tabBar) tabBar.classList.add("hidden");
}

// ── folder picker (backs the Browse button in the New Project modal) ────────

let pickerPath = null;        // directory currently listed
let pickerParent = null;      // parent of pickerPath (null at the filesystem root)
let pickerTargetId = "project-path-input"; // input the chosen folder goes into

export async function openDirPicker(targetId = "project-path-input") {
    pickerTargetId = targetId;
    openDialog($("dir-picker-modal"), { initialFocus: $("dir-picker-select") });
    await loadDirListing("");
}

export function closeDirPicker() {
    closeDialog($("dir-picker-modal"));
}

export function dirPickerGoUp() {
    if (pickerParent) loadDirListing(pickerParent);
}

// Put the chosen folder into the target path field (New Project or Edit
// Project modal, whichever opened the picker) and re-run its validation.
export function dirPickerChoose() {
    if (pickerPath) {
        const input = $(pickerTargetId);
        input.value = pickerPath;
        input.dispatchEvent(new Event("input"));
    }
    closeDirPicker();
}

async function loadDirListing(path) {
    const list = $("dir-picker-list");
    // A stalled request must never leave the picker stuck on "Loading…".
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const data = await browseDirs(path, controller.signal);
        pickerPath = data.path;
        pickerParent = data.parent;
        $("dir-picker-path").textContent = data.path;
        $("dir-picker-up").disabled = !data.parent;
        list.innerHTML = "";
        if (!data.dirs.length) {
            list.innerHTML = '<div class="dir-picker-empty">No subdirectories here.</div>';
            return;
        }
        for (const name of data.dirs) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "dir-picker-row";
            row.textContent = name;
            row.onclick = () => loadDirListing(`${data.path}/${name}`);
            list.appendChild(row);
        }
    } catch (err) {
        const message = err.name === "AbortError"
            ? "Timed out loading folders. Please try again."
            : err.message;
        list.innerHTML = `<div class="dir-picker-empty">${escapeHtml(message)}</div>`;
    } finally {
        clearTimeout(timeout);
    }
}
