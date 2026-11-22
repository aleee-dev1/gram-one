import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
    createProject,
    deleteProject,
    getProject,
    getProjectChats,
    getProjects,
    updateProject,
    createProjectChat
} from "../db/projects.repo.js";

const router = express.Router();

router.get("/projects", async (req, res) => {
    try {
        const projects = await getProjects();
        res.json(projects);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/projects", async (req, res) => {
    try {
        const { name, path } = req.body || {};
        if (!name?.trim() || !path?.trim()) {
            return res.status(400).json({ error: "Name and path are required" });
        }
        const id = await createProject(name.trim(), path.trim());
        res.json({ id });
    } catch (err) {
        if (err.message?.includes("UNIQUE constraint failed")) {
            return res.status(409).json({ error: "A project with this path already exists" });
        }
        res.status(500).json({ error: err.message });
    }
});

// Directory listing for the New Project "Browse" picker.
// NOTE: must be registered before /projects/:id so "browse" isn't read as an id.
//
// The app runs as the local user, so the picker is deliberately sandboxed to
// that user's home directory: no path above home can be listed, and symlinks
// that point outside home are rejected (after realpath resolution). Only
// subdirectories are ever returned — never files.
router.get("/projects/browse", async (req, res) => {
    try {
        const home = await fs.realpath(os.homedir());
        const requested = req.query.path?.toString() || home;
        const p = await fs.realpath(path.resolve(requested));

        // path.relative yields ".."-prefixed or absolute paths for anything
        // outside home. Both spellings are checked so this holds on any OS.
        const rel = path.relative(home, p);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            return res.status(400).json({ error: "Folder is outside your home directory" });
        }

        const entries = await fs.readdir(p, { withFileTypes: true });
        const dirs = entries
            .filter(e => e.isDirectory() && !e.name.startsWith("."))
            .map(e => e.name)
            .sort((a, b) => a.localeCompare(b));
        const parent = path.dirname(p);
        res.json({ path: p, parent: rel === "" ? null : parent, dirs });
    } catch {
        // Don't echo internal paths / system error messages to the browser.
        res.status(400).json({ error: "Invalid folder" });
    }
});

router.get("/projects/:id", async (req, res) => {
    try {
        const project = await getProject(req.params.id);
        if (!project) return res.status(404).json({ error: "Project not found" });
        res.json(project);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put("/projects/:id", async (req, res) => {
    try {
        const { name, path, instructions } = req.body || {};
        if (!name?.trim() && !path?.trim() && instructions === undefined) {
            return res.status(400).json({ error: "Nothing to update" });
        }
        await updateProject(req.params.id, { name, path, instructions });
        res.json({ ok: true });
    } catch (err) {
        if (err.message?.includes("UNIQUE constraint failed")) {
            return res.status(409).json({ error: "A project with this path already exists" });
        }
        res.status(500).json({ error: err.message });
    }
});

router.delete("/projects/:id", async (req, res) => {
    try {
        await deleteProject(req.params.id);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/projects/:id/chats", async (req, res) => {
    try {
        const chats = await getProjectChats(req.params.id);
        res.json(chats);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post("/projects/:id/chats", async (req, res) => {
    try {
        const { profile_id } = req.body || {};
        const id = await createProjectChat(req.params.id, profile_id);
        res.json({ id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;