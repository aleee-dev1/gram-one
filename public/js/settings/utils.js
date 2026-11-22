/** Shared helpers used by every settings module. **/

/** --- API HELPER (shared) --- **/
export const api = async (url, method = 'GET', body = null) => {
    const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : null
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return res.headers.get('Content-Type')?.includes('application/json') ? res.json() : res;
};

export function escapeHtml(s) {
    if (!s) return "";
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
