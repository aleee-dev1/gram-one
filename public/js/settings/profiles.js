/** Profiles view: list, editor and CRUD. **/

import { escapeHtml } from "./utils.js";

let profiles = [];
let activeProfileId = null;
let editingProfileId = null;

const profileList = document.getElementById("settings-profile-list");
const editorArea = document.getElementById("editor-area");
const editorTitle = document.getElementById("editor-title");
const profileNameInput = document.getElementById("profile-name");
const profilePromptInput = document.getElementById("profile-prompt");
const newProfileBtn = document.getElementById("new-profile-btn");
const saveProfileBtn = document.getElementById("save-profile-btn");
const cancelProfileBtn = document.getElementById("cancel-profile-btn");
const closeEditorBtn = document.getElementById("close-editor-btn");

export async function loadProfiles() {
    const res = await fetch("/api/profiles");
    profiles = await res.json();
    renderProfileList();
}

function renderProfileList() {
    profileList.innerHTML = "";
    profiles.forEach(p => {
        const card = document.createElement("div");
        card.className = "profile-card panel";
        card.innerHTML = `
            <div class="profile-card-header">
                <div class="profile-card-main">
                    <div class="profile-card-title-row">
                        <span class="card-title">${escapeHtml(p.name)}</span>
                        ${p.id === activeProfileId ? '<span class="badge badge-active">Active</span>' : ''}
                    </div>
                    <p class="card-subtitle" title="${escapeHtml(p.system_prompt)}">${escapeHtml(p.system_prompt)}</p>
                </div>
                <div class="card-actions">
                    <button class="icon-btn edit-profile" data-id="${p.id}" aria-label="Edit profile" title="Edit">
                        <span class="icon icon-edit" aria-hidden="true"></span>
                    </button>
                    <button class="icon-btn delete-profile" data-id="${p.id}" aria-label="Delete profile" title="Delete">
                        <span class="icon icon-trash" aria-hidden="true"></span>
                    </button>
                </div>
            </div>
        `;
        card.querySelector(".edit-profile").addEventListener("click", () => openEditor(p.id));
        card.querySelector(".delete-profile").addEventListener("click", () => deleteProfile(p.id));
        profileList.appendChild(card);
    });

    if (!profiles.length) {
        profileList.innerHTML = '<div class="panel list-empty">No profiles yet. Create one to get started.</div>';
    }
}

function openEditor(id) {
    editingProfileId = id;
    const isNew = id === "new";

    if (isNew) {
        editorTitle.textContent = "New Profile";
        profileNameInput.value = "";
        profilePromptInput.value = "";
    } else {
        const profile = profiles.find(p => p.id === id);
        if (!profile) return;
        editorTitle.textContent = `Editing: ${profile.name}`;
        profileNameInput.value = profile.name;
        profilePromptInput.value = profile.system_prompt;
    }

    editorArea.classList.remove("hidden");
    profileNameInput.focus();
    window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
}

function closeEditor() {
    editorArea.classList.add("hidden");
    editingProfileId = null;
}

newProfileBtn.addEventListener("click", () => openEditor("new"));
cancelProfileBtn.addEventListener("click", closeEditor);
closeEditorBtn.addEventListener("click", closeEditor);

saveProfileBtn.addEventListener("click", async () => {
    const name = profileNameInput.value.trim();
    const systemPrompt = profilePromptInput.value.trim();
    if (!name || !systemPrompt) { alert("Name and System Prompt are required"); return; }

    if (editingProfileId === "new") {
        const res = await fetch("/api/profiles", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, systemPrompt })
        });
        const data = await res.json();
        editingProfileId = data.id;
    } else {
        await fetch(`/api/profiles/${editingProfileId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, systemPrompt })
        });
    }

    closeEditor();
    await loadProfiles();
});

async function deleteProfile(id) {
    if (!confirm("Delete this profile?")) return;
    await fetch(`/api/profiles/${id}`, { method: "DELETE" });
    if (activeProfileId === id) activeProfileId = null;
    if (editingProfileId === id) closeEditor();
    await loadProfiles();
}
