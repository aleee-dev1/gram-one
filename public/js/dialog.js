/**
 * dialog.js — shared modal/drawer helper.
 * Provides: focus moved into the dialog on open, Tab focus trap,
 * Escape to close, background made inert, and focus restored on close.
 * Dialogs can be stacked (e.g. the folder picker opened from the New Project
 * modal): closing the top one restores the one beneath it.
 * Usage: openDialog(el, { initialFocus }) / closeDialog(el).
 */

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), ' +
    'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Bottom-first stack of open dialogs. Each entry: { el, lastActive, trap }.
const stack = [];

function focusables(el) {
    return [...el.querySelectorAll(FOCUSABLE)].filter(n => n.offsetParent !== null);
}

// Make everything outside `exceptEl` inert, clearing stale flags first. A
// hidden dialog that was open at some point keeps its `inert` attribute after
// it is closed — without the clearing pass, re-opening it (e.g. the folder
// picker from inside the New Project modal) leaves it visible but completely
// non-interactive. With no dialog open, all inert flags are simply removed.
function setBackgroundInert(exceptEl) {
    document.querySelectorAll("body > [inert]").forEach(node => node.removeAttribute("inert"));
    if (!exceptEl) return;
    document.querySelectorAll("body > *").forEach(node => {
        if (node !== exceptEl) node.setAttribute("inert", "");
    });
}

export function openDialog(el, { initialFocus } = {}) {
    if (!el || stack.some(entry => entry.el === el)) return;

    const lastActive = document.activeElement;
    const trap = (e) => {
        if (e.key === "Escape") {
            e.preventDefault();
            closeDialog(el);
            return;
        }
        if (e.key !== "Tab") return;
        const items = focusables(el);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    };

    stack.push({ el, lastActive, trap });
    el.classList.remove("hidden");
    setBackgroundInert(el); // also clears any stale inert on el itself

    const target = initialFocus || focusables(el)[0] || el;
    target?.focus?.();
    el.addEventListener("keydown", trap);
}

export function closeDialog(el) {
    if (!el) return;
    const idx = stack.findIndex(entry => entry.el === el);
    if (idx === -1) {
        el.classList.add("hidden");
        el.removeAttribute("inert");
        return;
    }

    const [entry] = stack.splice(idx, 1);
    el.classList.add("hidden");
    el.removeEventListener("keydown", entry.trap);

    const parent = stack[stack.length - 1]?.el || null;
    setBackgroundInert(parent); // re-inert the background for the dialog beneath

    // Return focus to whatever opened this dialog (e.g. the Browse button),
    // or to the page when nothing is open anymore.
    entry.lastActive?.focus?.();
}
