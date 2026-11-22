/** Global event wiring: sidebar, theme, dropdown, send/copy, composer. **/

import { state, $, saveUIState } from "./state.js";
import { sendMessage, autoResize } from "./streaming.js";
import { openDialog, closeDialog } from "/js/dialog.js";
import { showChat } from "/js/settings/index.js";
import {
    loadProjects, createNewProjectChat, exitProject,
    openEditProjectModal, closeEditProjectModal, validateEditProjectForm, handleSaveProjectEdit,
    openDirPicker, closeDirPicker, dirPickerGoUp, dirPickerChoose
} from "./projects.js";
import { setNewState, setProjectIdleState, loadConversations } from "./conversations.js";

// Applies persisted sidebar/theme preferences before first paint of the chat.
// The theme itself is set by the inline bootstrap script in <head>; here we
// only sync the toggle icons with the resolved state.
export function initTheme() {
    if (localStorage.getItem("sidebar-collapsed") === "true") $("sidebar").classList.add("collapsed");
    updateThemeIcons(document.documentElement.dataset.theme !== "light");
}

function updateThemeIcons(isDark) {
    const sun = document.querySelector("#theme-toggle .icon-sun");
    const moon = document.querySelector("#theme-toggle .icon-moon");
    if (sun && moon) {
        sun.style.display = isDark ? "block" : "none";
        moon.style.display = isDark ? "none" : "block";
    }
}

export function switchSidebarTab(tab) {
    state.sidebarTab = tab;
    const tabs = {
        chats: { tabEl: $("tab-chats"), panelEl: $("panel-chats") },
        projects: { tabEl: $("tab-projects"), panelEl: $("panel-projects") }
    };

    Object.entries(tabs).forEach(([key, { tabEl, panelEl }]) => {
        const isActive = key === tab;
        tabEl.classList.toggle("active", isActive);
        tabEl.setAttribute("aria-selected", isActive);
        panelEl.classList.toggle("hidden", !isActive);
    });

    // The list area swaps content: chats list on Chats, projects list on
    // Projects — they are never shown together.
    $("conv-list").classList.toggle("hidden", tab === "projects");
    $("projects-list").classList.toggle("hidden", tab === "chats");

    saveUIState();

    if (tab === "projects") {
        // No project is selected on this view yet: reset the chat area and
        // disable the composer until a project is picked. Skip the reset
        // mid-stream so the running turn stays visible.
        if (!state.streaming) {
            exitProject();
            setProjectIdleState();
        }
        return loadProjects();
    } else {
        // Leaving the projects view exits any project context and lands on
        // a normal new-chat UI with an enabled composer. While streaming,
        // keep the context so the run's events still have a place to render.
        if (!state.streaming) {
            exitProject();
            setNewState();
        }
        return loadConversations();
    }
}

function openNewProjectModal() {
    const modal = $("new-project-modal");
    const nameInput = $("project-name-input");
    const pathInput = $("project-path-input");
    const createBtn = $("new-project-create");

    // Reset form
    nameInput.value = "";
    pathInput.value = "";
    createBtn.disabled = true;

    openDialog(modal, { initialFocus: nameInput });
}

function closeNewProjectModal() {
    closeDialog($("new-project-modal"));
}

function validateProjectForm() {
    const nameInput = $("project-name-input");
    const pathInput = $("project-path-input");
    const createBtn = $("new-project-create");
    createBtn.disabled = !nameInput.value.trim() || !pathInput.value.trim();
}

export function initEvents() {
    const sidebar = $("sidebar");
    const backdrop = $("sidebar-backdrop");

    const isMobile = () => matchMedia("(max-width: 768px)").matches;

    function toggleMobileSidebar(open) {
        if (open === undefined) open = !sidebar.classList.contains("mobile-open");
        sidebar.classList.toggle("mobile-open", open);
        backdrop.classList.toggle("visible", open);
    }

    // Sidebar toggle button (in sidebar header) - works on both desktop and mobile
    $("sidebar-toggle").onclick = () => {
        if (isMobile()) {
            toggleMobileSidebar();
            return;
        }
        sidebar.classList.toggle("collapsed");
        localStorage.setItem("sidebar-collapsed", sidebar.classList.contains("collapsed"));
    };

    // Floating mobile menu button (in chat area) - only visible on mobile
    $("mobile-menu-btn").onclick = () => toggleMobileSidebar();

    // Click backdrop closes the mobile drawer
    backdrop.onclick = () => toggleMobileSidebar(false);

    // Click outside the sidebar closes the mobile drawer
    document.addEventListener("click", (e) => {
        if (!isMobile() || !sidebar.classList.contains("mobile-open")) return;
        if (!e.target.closest("#sidebar") && !e.target.closest("#sidebar-toggle") && !e.target.closest("#mobile-menu-btn")) {
            toggleMobileSidebar(false);
        }
    });

    $("theme-toggle").onclick = () => {
        const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
        document.documentElement.dataset.theme = next;
        localStorage.setItem("theme", next);
        updateThemeIcons(next === "dark");
    };

    $("profile-dropdown-btn").onclick = (e) => {
        e.stopPropagation();
        const expanded = $("profile-dropdown-menu").classList.toggle("hidden");
        $("profile-dropdown-btn").setAttribute("aria-expanded", !expanded);
    };

    // Keyboard support for the profile dropdown: Enter/Space opens and
    // arrows move between options; Escape collapses back to the button.
    $("profile-dropdown-btn").addEventListener("keydown", (e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        const menu = $("profile-dropdown-menu");
        const wasHidden = menu.classList.contains("hidden");
        if (wasHidden) {
            menu.classList.remove("hidden");
            $("profile-dropdown-btn").setAttribute("aria-expanded", "true");
        }
        const items = [...menu.querySelectorAll('[role="option"]')];
        if (!items.length) return;
        (e.key === "ArrowUp" ? items[items.length - 1] : items[0])?.focus();
    });

    $("profile-dropdown-menu").addEventListener("keydown", (e) => {
        const items = [...$("profile-dropdown-menu").querySelectorAll('[role="option"]')];
        const idx = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown") {
            e.preventDefault();
            items[Math.min(idx + 1, items.length - 1)]?.focus();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            items[Math.max(idx - 1, 0)]?.focus();
        } else if (e.key === "Escape") {
            $("profile-dropdown-menu").classList.add("hidden");
            $("profile-dropdown-btn").setAttribute("aria-expanded", "false");
            $("profile-dropdown-btn").focus();
        } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            document.activeElement?.click();
        }
    });

    document.onclick = (e) => {
        if (!e.target.closest('#profile-dropdown-btn') && !e.target.closest('#profile-dropdown-menu')) {
            $("profile-dropdown-menu").classList.add("hidden");
            $("profile-dropdown-btn").setAttribute("aria-expanded", "false");
        }
    };

    // Sidebar tabs: Chats / Projects
    $("tab-chats").onclick = () => switchSidebarTab("chats");
    $("tab-projects").onclick = () => switchSidebarTab("projects");

    // New Chat button (in Chats panel) — always a global (non-project) chat.
    $("new-chat-btn").onclick = () => {
        if (state.streaming) return;
        showChat(); // starting a chat always leaves any settings view
        exitProject();
        setNewState({ fresh: true });
        $("user-input").focus();
        const sidebar = $("sidebar");
        if (sidebar.classList.contains("mobile-open")) {
            sidebar.classList.remove("mobile-open");
        }
    };

    // New Project button (in Projects panel) - opens modal
    $("new-project-btn").onclick = () => {
        if (state.streaming) return;
        showChat(); // creating a project belongs to the chat view
        openNewProjectModal();
        const sidebar = $("sidebar");
        if (sidebar.classList.contains("mobile-open")) {
            sidebar.classList.remove("mobile-open");
        }
    };

    // New Project Modal handlers
    $("new-project-modal-close").onclick = closeNewProjectModal;
    $("new-project-cancel").onclick = closeNewProjectModal;

    // Project form validation (name + path)
    $("project-name-input").oninput = validateProjectForm;
    $("project-path-input").oninput = validateProjectForm;

    // Browse button opens the server-side folder picker.
    $("project-path-browse").onclick = () => openDirPicker();

    // Folder picker modal
    $("dir-picker-close").onclick = closeDirPicker;
    $("dir-picker-cancel").onclick = closeDirPicker;
    $("dir-picker-up").onclick = () => dirPickerGoUp();
    $("dir-picker-select").onclick = dirPickerChoose;

    // Create Project button - now actually creates the project
    $("new-project-create").onclick = async () => {
        const name = $("project-name-input").value.trim();
        const path = $("project-path-input").value.trim();
        if (!name || !path) return;

        const btn = $("new-project-create");
        const originalText = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span class="icon icon-spinner-dashed spinner" style="animation: spin 1s linear infinite;" aria-hidden="true"></span> Creating...';

        try {
            const { handleCreateProject } = await import("./projects.js");
            await handleCreateProject(name, path);
            closeNewProjectModal();
        } catch (err) {
            alert(`Failed to create project: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.innerHTML = originalText;
        }
    };

    // New Chat Tab button (in chat tab bar): creates a chat inside the
    // active project and opens it as a new tab.
    $("new-chat-tab-btn").onclick = () => {
        if (state.streaming) return;
        createNewProjectChat();
    };

    // Folder icon (left of the tab bar): edit the active project.
    $("project-settings-btn").onclick = () => {
        if (state.streaming || !state.activeProjectId) return;
        openEditProjectModal();
    };

    // Edit Project Modal handlers
    $("edit-project-modal-close").onclick = closeEditProjectModal;
    $("project-edit-cancel").onclick = closeEditProjectModal;
    $("project-edit-name-input").oninput = validateEditProjectForm;
    $("project-edit-path-input").oninput = validateEditProjectForm;
    $("project-edit-path-browse").onclick = () => openDirPicker("project-edit-path-input");
    $("project-edit-save").onclick = async () => {
        const btn = $("project-edit-save");
        const originalText = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Saving...";
        try {
            await handleSaveProjectEdit();
        } catch (err) {
            alert(`Failed to update project: ${err.message}`);
        } finally {
            btn.disabled = false;
            btn.textContent = originalText;
        }
    };

    // Web Search chip (global chats): enables web-mcp tools for this chat.
    $("send-btn").onclick = () => state.streaming ? state.abortController?.abort() : sendMessage();
    $("user-input").oninput = autoResize;
    $("user-input").onkeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            state.streaming ? state.abortController?.abort() : sendMessage();
        }
    };

    // Copy Code logic
    $("messages").onclick = async (e) => {
        const btn = e.target.closest('.copy-btn');
        if (!btn) return;
        const code = btn.closest('.code-wrapper').querySelector('code').textContent;
        await navigator.clipboard.writeText(code);
        btn.classList.add('flashed');
        setTimeout(() => btn.classList.remove('flashed'), 2000);
    };
}