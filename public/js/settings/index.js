/**
 * Settings UI for the single-page app.
 *
 * Settings items in the sidebar footer navigate directly to their views.
 * View modules are imported lazily on first use and their load
 * function is re-run on every visit so the data stays fresh.
 */

const TABS = ["profiles", "providers", "web", "embeddings", "usage"];

const HEADINGS = {
    profiles: "Profiles",
    providers: "Providers",
    web: "Web",
    embeddings: "Embeddings",
    usage: "Usage"
};

const MODULE_LOADERS = {
    profiles: () => import("./profiles.js"),
    providers: () => import("./providers.js"),
    web: () => import("./config.js"),
    embeddings: () => import("./embeddings.js"),
    usage: () => import("./usage.js")
};

const ENTRY_POINTS = {
    profiles: "loadProfiles",
    providers: "loadProviders",
    web: "loadWebSettings",
    embeddings: "loadEmbeddingsSettings",
    usage: "loadUsage"
};

const modules = Object.create(null);
let currentView = "chat";
let currentTab = null;

const byId = id => document.getElementById(id);

function setHeader(tab) {
    byId("settings-title").textContent = HEADINGS[tab];
}

function updateUrl(tab) {
    const url = new URL(window.location.href);
    if (tab) {
        url.searchParams.set("view", "settings");
        url.searchParams.set("tab", tab);
    } else {
        url.searchParams.delete("view");
        url.searchParams.delete("tab");
    }
    window.history.pushState({}, "", url);
}

async function loadTab(tab) {
    try {
        if (!modules[tab]) {
            modules[tab] = await MODULE_LOADERS[tab]();
            if (tab === "embeddings") {
                // The custom selects are initialized once, when the view first loads.
                const { enhanceSelect } = await import("../select.js");
                for (const id of ["emb-provider", "emb-model"]) {
                    const el = byId(id);
                    if (el) enhanceSelect(el);
                }
            }
        }
        await modules[tab][ENTRY_POINTS[tab]]();
    } catch (err) {
        console.error(`Failed to load settings view "${tab}"`, err);
    }
}

export function showSettings(tab = "profiles", { push = true } = {}) {
    if (!TABS.includes(tab)) tab = "profiles";

    const changed = currentView !== "settings" || currentTab !== tab;
    currentView = "settings";
    currentTab = tab;
    setHeader(tab);

    byId("chat-area").classList.add("hidden");
    byId("settings-area").classList.remove("hidden");

    document.querySelectorAll(".settings-nav-item").forEach(item =>
        item.classList.toggle("active", item.dataset.settingsTab === tab));

    TABS.forEach(name => byId(`view-${name}`).classList.toggle("hidden", name !== tab));

    if (changed && push) updateUrl(tab);
    if (changed) loadTab(tab);
}

export function showChat({ push = true } = {}) {
    const changed = currentView !== "chat";
    currentView = "chat";
    currentTab = null;

    byId("settings-area").classList.add("hidden");
    byId("chat-area").classList.remove("hidden");
    document.querySelectorAll(".settings-nav-item").forEach(item => item.classList.remove("active"));

    if (changed && push) updateUrl(null);
}

function restoreFromUrl() {
    const params = new URL(window.location.href).searchParams;
    if (params.get("view") === "settings") {
        showSettings(params.get("tab") || "profiles", { push: false });
    } else {
        showChat({ push: false });
    }
}

function closeMobileDrawer() {
    const sidebar = byId("sidebar");
    if (!sidebar.classList.contains("mobile-open")) return;
    sidebar.classList.remove("mobile-open");
    byId("sidebar-backdrop").classList.remove("visible");
}

export function initSettings() {
    document.querySelectorAll(".settings-nav-item").forEach(item =>
        item.addEventListener("click", () => {
            showSettings(item.dataset.settingsTab);
            closeMobileDrawer();
        }));

    // The chat/project sidebar tabs return to the chat view.
    ["tab-chats", "tab-projects"].forEach(id =>
        byId(id).addEventListener("click", () => showChat()));

    window.addEventListener("popstate", restoreFromUrl);
    restoreFromUrl();
}
