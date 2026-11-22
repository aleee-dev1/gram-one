/** Minimal fetch wrapper: throws on non-OK, parses JSON responses. **/

export const api = async (url, method = 'GET', body = null, signal = null) => {
    const res = await fetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : null,
        signal
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return res.headers.get('Content-Type')?.includes('application/json') ? res.json() : res;
};

// Projects API
export const getProjects = () => api('/api/projects');
export const createProject = (name, path) => api('/api/projects', 'POST', { name, path });
export const getProject = (id) => api(`/api/projects/${id}`);
export const updateProject = (id, data) => api(`/api/projects/${id}`, 'PUT', data);
export const deleteProject = (id) => api(`/api/projects/${id}`, 'DELETE');
export const getProjectChats = (id) => api(`/api/projects/${id}/chats`);
export const createProjectChat = (projectId, profileId) => api(`/api/projects/${projectId}/chats`, 'POST', { profile_id: profileId });
export const browseDirs = (path = '', signal = null) => api(`/api/projects/browse?path=${encodeURIComponent(path)}`, 'GET', null, signal);

// Agent mode (project chats)
export const getAgentState = (convId) => api(`/api/conversations/${convId}/agent/state`);
export const startAgentRun = (convId, message, model) =>
    api(`/api/conversations/${convId}/agent/start`, 'POST', { message, model });
export const approveAgentTool = (convId, data) =>
    api(`/api/conversations/${convId}/agent/approve`, 'POST', data);
export const answerAgentQuestion = (convId, data) =>
    api(`/api/conversations/${convId}/agent/answer`, 'POST', data);
export const stopAgentRun = (convId, runId) =>
    api(`/api/conversations/${convId}/agent/stop`, 'POST', { runId });

// Tool permissions
export const getToolPermissions = ({ conversation_id, project_id, chat_scope_key } = {}) => {
    const q = new URLSearchParams();
    if (conversation_id != null) q.set("conversation_id", conversation_id);
    if (project_id != null) q.set("project_id", project_id);
    if (chat_scope_key != null) q.set("chat_scope_key", chat_scope_key);
    return api(`/api/tool-permissions?${q.toString()}`);
};
export const setToolPermission = (data) => api('/api/tool-permissions', 'PUT', data);

// Usage dashboard
export const getUsageSettings = () => api('/api/usage/settings');
export const updateUsageSettings = (data) => api('/api/usage/settings', 'PUT', data);
export const getUsageFilters = () => api('/api/usage/filters');
export const getUsageOverview = (params = {}) =>
    api(`/api/usage/overview?${new URLSearchParams(params).toString()}`);
export const clearUsageData = () => api('/api/usage', 'DELETE', { confirm: true });
