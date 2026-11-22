/** Web view: web-search key env var names + rate limit. API keys are never stored. **/

const webForm = document.getElementById("webForm");
const rateLimitInput = document.getElementById("rateLimit");
const tavilyKeyEnvInput = document.getElementById("tavilyKeyEnv");
const exaKeyEnvInput = document.getElementById("exaKeyEnv");
const youKeyEnvInput = document.getElementById("youKeyEnv");
const saveWebBtn = document.getElementById("save-web-btn");
const webStatus = document.getElementById("web-status");

const KEY_ENV_DEFAULTS = {
    tavily: "TAVILY_API_KEY",
    exa: "EXA_API_KEY",
    you: "YOU_API_KEY"
};

export async function loadWebSettings() {
    try {
        const res = await fetch("/api/config");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const config = await res.json();

        rateLimitInput.value = config.rate_limit ?? "";
        tavilyKeyEnvInput.value = config.tavily_api_key_env || KEY_ENV_DEFAULTS.tavily;
        exaKeyEnvInput.value = config.exa_api_key_env || KEY_ENV_DEFAULTS.exa;
        youKeyEnvInput.value = config.you_api_key_env || KEY_ENV_DEFAULTS.you;
    } catch (err) {
        console.error("Could not load web settings", err);
    }
}

function showWebStatus(message, isError) {
    webStatus.textContent = message;
    webStatus.className = `panel settings-config-status ${isError ? "is-error" : "is-success"}`;
    webStatus.classList.remove("hidden");
}

webForm.addEventListener("submit", async (e) => {
    e.preventDefault();

    saveWebBtn.disabled = true;
    saveWebBtn.innerHTML = '<span class="icon icon-spinner spinner" aria-hidden="true"></span> Saving...';
    webStatus.classList.add("hidden");

    try {
        const res = await fetch("/api/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                rateLimit: parseInt(rateLimitInput.value) || 0,
                tavilyKeyEnv: tavilyKeyEnvInput.value.trim(),
                exaKeyEnv: exaKeyEnvInput.value.trim(),
                youKeyEnv: youKeyEnvInput.value.trim()
            })
        });

        const data = await res.json();
        if (res.ok && data.success) {
            showWebStatus("Web settings saved successfully!", false);
        } else {
            showWebStatus(`Error: ${data.error || "Failed to save settings"}`, true);
        }
    } catch (err) {
        showWebStatus(`Network error: ${err.message}`, true);
    } finally {
        saveWebBtn.disabled = false;
        saveWebBtn.textContent = "Save Web Settings";
    }
});
