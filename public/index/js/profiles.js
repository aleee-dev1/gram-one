/** Profile dropdown: load, render, select. **/

import { api } from "./api.js";
import { state, $, escapeHtml } from "./state.js";

export async function loadProfiles() {
    try {
        state.profilesData = await api("/api/profiles");
        if (state.profilesData.length) {
            state.selectedProfileId = state.profilesData[0].id;
            $("profile-dropdown-label").textContent = state.profilesData[0].name;
            renderProfiles();
        }
    } catch (e) { $("profile-list").innerHTML = '<div class="dropdown-error">Failed to load</div>'; }
}

export function renderProfiles() {
    $("profile-list").innerHTML = state.profilesData.map(p => `
        <div class="dropdown-item ${p.id == state.selectedProfileId ? 'dropdown-item-active' : ''}" role="option" tabindex="-1" aria-selected="${p.id == state.selectedProfileId}" onclick="selectProfile('${p.id}', '${escapeHtml(p.name)}')">
            <span class="dropdown-label">${escapeHtml(p.name)}</span>
            ${p.id == state.selectedProfileId ? '<span class="icon icon-check dropdown-check" aria-hidden="true"></span>' : ''}
        </div>`).join('');
}

// Called from the generated onclick attribute above.
window.selectProfile = (id, name) => {
    state.selectedProfileId = id;
    $("profile-dropdown-label").textContent = name;
    renderProfiles();
    $("profile-dropdown-menu").classList.add("hidden");
};
