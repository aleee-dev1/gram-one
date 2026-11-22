import { all, get, run } from "./index.js";

export function getProfiles() {
    return all("SELECT id, name, system_prompt, created_at FROM profiles ORDER BY name ASC");
}

export function getProfile(id) {
    return get("SELECT id, name, system_prompt, created_at FROM profiles WHERE id = ?", [id]);
}

export function createProfile(name, systemPrompt) {
    return new Promise((res, rej) =>
        run("INSERT INTO profiles (name, system_prompt) VALUES (?, ?)", [name, systemPrompt]).then(result => res(result.lastID), rej)
    );
}

export function updateProfile(id, name, systemPrompt) {
    return run("UPDATE profiles SET name = ?, system_prompt = ? WHERE id = ?", [name, systemPrompt, id]);
}

export function deleteProfile(id) {
    return run("DELETE FROM profiles WHERE id = ?", [id]);
}
