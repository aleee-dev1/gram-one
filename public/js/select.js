/**
 * Themed custom <select> replacement (shared by chat + settings pages).
 *
 * Wraps a native <select> in a button + floating menu that reuse the app's
 * `.select` and `.dropdown` styles. The native control stays in the DOM
 * (hidden) so existing code that reads/writes `.value`, `.disabled` or
 * listens for "change" keeps working without modification:
 *   - option clicks set select.value and dispatch a bubbled "change" event
 *   - programmatic .value / .disabled writes re-sync the trigger
 *   - innerHTML replacement of <option>s re-syncs via MutationObserver
 * Options with an empty value (placeholders like "Select a provider…")
 * render as disabled, muted items.
 **/

const CHEVRON = '<span class="icon icon-chevron-down select-chevron" aria-hidden="true"></span>';

const CHECK = '<span class="icon icon-check dropdown-check" aria-hidden="true"></span>';

export function enhanceSelect(select) {
    if (!select || select.__enhanced) return;
    select.__enhanced = true;

    // Hide the native control and drop the static arrow (the trigger draws its own).
    select.style.display = "none";
    select.parentElement?.querySelector(":scope > .select-arrow")?.remove();

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "select select-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.innerHTML = `<span class="select-label"></span>${CHEVRON}`;
    select.after(trigger);

    const label = trigger.querySelector(".select-label");
    let menu = null;

    function close() {
        if (!menu) return;
        menu.remove();
        menu = null;
        trigger.setAttribute("aria-expanded", "false");
        document.removeEventListener("click", onDocClick, true);
        document.removeEventListener("keydown", onDocKeydown, true);
        window.removeEventListener("scroll", close, true);
        window.removeEventListener("resize", close);
    }

    function onDocClick(e) {
        if (!menu) return;
        if (e.target.closest && (e.target.closest(".select-trigger") === trigger || menu.contains(e.target))) return;
        close();
    }

    function onDocKeydown(e) {
        if (e.key === "Escape") { e.stopPropagation(); close(); trigger.focus(); }
    }

    function open() {
        if (menu) return;

        menu = document.createElement("div");
        menu.className = "dropdown dropdown-scroll";
        menu.setAttribute("role", "listbox");
        menu.style.minWidth = trigger.offsetWidth + "px";
        menu.style.maxWidth = "360px";

        const options = [...select.options];
        if (!options.length) {
            const empty = document.createElement("div");
            empty.className = "dropdown-loading";
            empty.textContent = "No options";
            menu.appendChild(empty);
        }

        options.forEach(opt => {
            const disabled = opt.disabled || opt.value === "";
            const item = document.createElement("div");
            item.className = "dropdown-item"
                + (opt.selected ? " dropdown-item-active" : "")
                + (disabled ? " dropdown-item-disabled" : "");
            item.setAttribute("role", "option");
            item.setAttribute("aria-selected", String(opt.selected));

            const span = document.createElement("span");
            span.className = "dropdown-label";
            span.textContent = opt.textContent;
            item.appendChild(span);
            if (opt.selected && !disabled) item.insertAdjacentHTML("beforeend", CHECK);

            if (disabled) {
                item.setAttribute("aria-disabled", "true");
            } else {
                item.onclick = () => {
                    if (select.value !== opt.value) {
                        select.value = opt.value; // patched setter syncs the trigger
                        select.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                    close();
                };
            }
            menu.appendChild(item);
        });

        document.body.appendChild(menu);

        // Position below the trigger, flipping above when there is no room.
        const rect = menu.getBoundingClientRect();
        const anchor = trigger.getBoundingClientRect();
        const below = anchor.bottom + 4 + rect.height <= window.innerHeight;
        menu.style.left = Math.max(8, Math.min(anchor.left, window.innerWidth - rect.width - 8)) + "px";
        menu.style.top = below
            ? anchor.bottom + 4 + "px"
            : Math.max(8, anchor.top - rect.height - 4) + "px";

        trigger.setAttribute("aria-expanded", "true");
        document.addEventListener("click", onDocClick, true);
        document.addEventListener("keydown", onDocKeydown, true);
        window.addEventListener("scroll", close, true);
        window.addEventListener("resize", close);
    }

    trigger.onclick = (e) => {
        e.stopPropagation();
        menu ? close() : open();
    };

    function sync() {
        trigger.disabled = select.disabled;
        const sel = select.selectedOptions[0] || select.options[0];
        const text = sel ? sel.textContent : "";
        if (label.textContent !== text) label.textContent = text;
    }

    // Re-sync when other code sets .value or .disabled programmatically.
    const proto = HTMLSelectElement.prototype;
    for (const prop of ["value", "disabled"]) {
        const d = Object.getOwnPropertyDescriptor(proto, prop);
        Object.defineProperty(select, prop, {
            get() { return d.get.call(select); },
            set(v) { d.set.call(select, v); sync(); },
            configurable: true
        });
    }

    // Re-sync when options are rebuilt (e.g. model lists reloaded).
    new MutationObserver(sync).observe(select, { childList: true, subtree: true, characterData: true });
    select.__sync = sync;
    sync();
}

// form.reset() restores native values without firing "change" — re-sync
// every enhanced select inside the form once the reset has been applied.
document.addEventListener("reset", (e) => {
    requestAnimationFrame(() => {
        e.target.querySelectorAll("select").forEach(sel => sel.__sync?.());
    });
}, true);
