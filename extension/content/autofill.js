// SmartFill content script - capture + autofill
"use strict";
(function () {
    // The popup may inject this file again into a tab that already has it.
    if (window.__SMARTFILL__.fillNow)
        return;
    const { classify, customFieldKey, labelSimilarity, plausibleValue } = window.__SMARTFILL__;
    // Profile values that don't fit their field ("9" as an email, a LinkedIn
    // link as the country) were learned from a mislabelled field: drop them.
    function cleanFields(fields = {}) {
        return Object.fromEntries(Object.entries(fields).filter(([k, v]) => plausibleValue(k, v)));
    }
    // Confidence thresholds (see classify() in detectFields.ts):
    // >= AUTOFILL_THRESHOLD: filled silently (if auto-fill is on), filled by
    //   "Fill this page", and captured into the profile on submit.
    // >= SUGGEST_THRESHOLD: only offered via the one-click "SF" badge.
    const AUTOFILL_THRESHOLD = 0.75;
    const SUGGEST_THRESHOLD = 0.5;
    // Custom fields (no canonical type) are remembered by label. An identical
    // label refills automatically; a label sharing this much of its words with a
    // stored one is only suggested via the badge.
    const CUSTOM_SIMILAR_THRESHOLD = 0.75;
    const CUSTOM_VALUE_MAX = 500;
    const CUSTOM_MAX_ENTRIES = 200;
    const INPUT_SEL = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [role="textbox"], [contenteditable="true"]';
    function allFields(root = document) {
        return Array.from(root.querySelectorAll(INPUT_SEL)).filter((el) => {
            const control = el;
            if (control.disabled)
                return false;
            if ("readOnly" in control && control.readOnly)
                return false;
            if (el.type === "hidden")
                return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
    }
    // ─── Is this a form about the user? ─────────────────────────────────────────
    // SmartFill only fills and learns in forms that ask about the user: at least
    // two fields it recognises (name, email, phone, …). A lone "name" box in a
    // product search or filter bar is left alone.
    const PAGE_TOOLS = 'nav, header, [role="search"], search, [role="toolbar"], [role="navigation"], [role="banner"], [role="menu"]';
    // The form a field belongs to: its <form>, else the smallest box around it
    // that holds a few fields.
    function formOf(el) {
        const form = el.closest('form, [role="form"]');
        if (form)
            return form;
        // Without a <form>: the nearest box (up to four levels) with other fields
        // in it. A field with no neighbours stands alone; the whole page isn't
        // its form.
        let box = el.parentElement;
        for (let depth = 0; box && box !== document.body && depth < 4; depth++, box = box.parentElement) {
            if (allFields(box).length >= 2)
                return box;
        }
        // A simple page with no <form> at all is one form.
        if (!document.querySelector('form, [role="form"]'))
            return document.body;
        return el.parentElement || el;
    }
    function knownFieldsIn(root) {
        const kinds = new Set();
        for (const f of allFields(root)) {
            const { canonicalField, confidence } = classify(f);
            if (canonicalField && confidence >= AUTOFILL_THRESHOLD)
                kinds.add(canonicalField);
        }
        return kinds.size;
    }
    // Forms about something else: business apps (POS, CRM, admin panels) have
    // "Add client" and "New product" forms that look just like a personal one.
    const OTHER_SUBJECT = /\b(products?|items?|sku|barcodes?|inventory|stock|catalog(ue)?|customers?|clients?|suppliers?|vendors?|invoices?|bills?|billing|orders?|employees?|staff|patients?|students?|leads?|repositor(y|ies)|tickets?|warehouses?)\b/i;
    function subjectText(root) {
        const bits = [location.pathname.replace(/[/_-]+/g, " "), document.title];
        for (const h of Array.from(root.querySelectorAll('h1, h2, h3, h4, legend, [role="heading"], button, [type="submit"]')).slice(0, 30)) {
            bits.push(h.innerText || h.textContent || h.value || "");
        }
        return bits.join(" ");
    }
    // Values that check themselves (an email must look like an email), so a
    // single one of them is safe to fill or learn on its own.
    const SELF_CHECKING = new Set(["email", "phone", "linkedin", "github", "leetcode", "portfolio", "twitter"]);
    function formInfo(root) {
        return {
            other: OTHER_SUBJECT.test(subjectText(root)),
            known: knownFieldsIn(root),
            // A <form>, or Google Forms-style question blocks.
            real: root.closest('form, [role="form"]') !== null
                || root.querySelector('[role="listitem"] [role="heading"]') !== null
                || (root.matches('[role="listitem"]') && root.querySelector('[role="heading"]') !== null),
        };
    }
    // May SmartFill fill or learn a field of this kind in this form?
    function allowedIn(info, kind) {
        if (info.other)
            return false;
        if (info.known >= 2)
            return true;
        // One recognised field: a self-checking value, a remembered custom
        // question, or anything inside a real form.
        return info.real || !kind || SELF_CHECKING.has(kind);
    }
    function aboutUser(el, cache) {
        if (el.closest(PAGE_TOOLS))
            return false;
        const root = formOf(el);
        if (!cache.has(root))
            cache.set(root, formInfo(root));
        const { canonicalField, confidence } = classify(el);
        return allowedIn(cache.get(root), canonicalField && confidence >= SUGGEST_THRESHOLD ? canonicalField : null);
    }
    function fieldValue(el) {
        if (el instanceof HTMLSelectElement) {
            // A placeholder option ("Select…", value "") counts as empty. Store the
            // visible text so the value can be matched against other sites' options.
            const opt = el.selectedOptions[0];
            return opt && opt.value ? String(opt.text || opt.value).trim() : "";
        }
        if ("value" in el)
            return String(el.value || "").trim();
        return String(el.innerText || el.textContent || "").trim();
    }
    function getProfileValue(allFields, key) {
        const profileFields = cleanFields(allFields);
        if (profileFields[key])
            return profileFields[key];
        const synonyms = {
            university: ["college", "school"],
            postal_code: ["zip", "zip_code"],
            cgpa: ["gpa"],
        };
        const list = synonyms[key] || [];
        for (const syn of list) {
            if (profileFields[syn])
                return profileFields[syn];
        }
        // Derive name parts when only the other form was learned.
        const full = profileFields.full_name?.trim();
        if (key === "first_name" && full)
            return full.split(/\s+/)[0];
        if (key === "last_name" && full && /\s/.test(full))
            return full.split(/\s+/).slice(1).join(" ");
        if (key === "full_name" && profileFields.first_name) {
            return [profileFields.first_name, profileFields.last_name].filter(Boolean).join(" ");
        }
        return undefined;
    }
    function captureFrom(root) {
        // Read the values synchronously: by the time storage answers, a submit may
        // have navigated away or a single-page app may have cleared the form.
        const collected = {};
        const customCollected = {};
        const fields = allFields(root);
        // Custom fields are only learned from real forms: not from single-input
        // search boxes, and not from login forms (anything with a password field).
        const learnCustom = fields.length >= 2 && !root.querySelector('input[type="password"]');
        for (const el of fields) {
            const val = fieldValue(el);
            if (!val || el.closest(PAGE_TOOLS))
                continue;
            const { canonicalField, confidence } = classify(el);
            if (canonicalField && confidence >= AUTOFILL_THRESHOLD) {
                if (plausibleValue(canonicalField, val))
                    collected[canonicalField] = val;
                continue;
            }
            if (!learnCustom || val.length > CUSTOM_VALUE_MAX)
                continue;
            const custom = customFieldKey(el);
            if (custom)
                customCollected[custom.key] = { label: custom.label, value: val };
        }
        // Profile details are only learned from forms about the user (two or more
        // of them), never from a lone box such as a product search.
        const info = formInfo(root);
        if (info.other)
            return;
        for (const k of Object.keys(collected))
            if (!allowedIn(info, k))
                delete collected[k];
        if (Object.keys(collected).length === 0 && Object.keys(customCollected).length === 0)
            return;
        chrome.storage.local.get(["smartfill_settings", "smartfill_profile", "enabled"], (data) => {
            const settings = data.smartfill_settings || {};
            // Respect the global enabled toggle from the popup
            if (data.enabled === false)
                return;
            if (settings.autoSaveEnabled === false)
                return;
            const now = new Date().toISOString();
            const existingProfile = data.smartfill_profile || { fields: {} };
            const mergedFields = cleanFields({ ...existingProfile.fields, ...collected });
            const mergedCustom = { ...(existingProfile.custom || {}) };
            for (const [key, entry] of Object.entries(customCollected)) {
                mergedCustom[key] = { ...entry, updated_at: now };
            }
            // Keep the most recently used entries if the list grows too long.
            const customEntries = Object.entries(mergedCustom)
                .sort((a, b) => b[1].updated_at.localeCompare(a[1].updated_at))
                .slice(0, CUSTOM_MAX_ENTRIES);
            const mergedProfile = {
                ...existingProfile,
                fields: mergedFields,
                custom: Object.fromEntries(customEntries),
                updated_at: now,
            };
            chrome.storage.local.set({ smartfill_profile: mergedProfile });
        });
    }
    document.addEventListener("submit", (e) => {
        try {
            if (e.target instanceof Element)
                captureFrom(e.target);
        }
        catch {
            // Ignore pages that block field inspection during submit.
        }
    }, true);
    // Google Forms and many single-page apps submit from a scripted button and
    // never fire a native submit event, so also learn when a submit-like control
    // is clicked. Forms with a real submit button are captured twice with the
    // same values, which is harmless.
    const SUBMIT_TEXT = /^(submit|send|apply|apply now|next|continue|save|save and continue|register|sign up|finish|done)$/i;
    const FORMLESS_SUBMIT_TEXT = /^(submit|send|apply|apply now|register|sign up|finish)$/i;
    document.addEventListener("click", (e) => {
        try {
            const target = e.target instanceof Element ? e.target : null;
            const control = target?.closest('button, input[type="submit"], [role="button"]');
            if (!control)
                return;
            // Real submit buttons inside a <form> are handled by the submit listener.
            if (control.type === "submit" && control.closest("form"))
                return;
            const text = control instanceof HTMLInputElement
                ? control.value
                : control.innerText || control.textContent || control.getAttribute("aria-label") || "";
            if (!SUBMIT_TEXT.test(text.trim()))
                return;
            const form = control.closest("form");
            if (form) {
                captureFrom(form);
                return;
            }
            // Outside a <form>, "Next", "Save" or "Done" are usually pagination or
            // page tools (GitHub's feed, dashboards), so only clear submit wording
            // counts, and only the nearest section holding fields is read, never the
            // whole page.
            if (!FORMLESS_SUBMIT_TEXT.test(text.trim()))
                return;
            let section = control.parentElement;
            while (section && section !== document.body && allFields(section).length === 0) {
                section = section.parentElement;
            }
            if (section)
                captureFrom(section);
        }
        catch {
            // Never let learning break the page's own click handling.
        }
    }, true);
    const STATUS_COLORS = {
        filled: "#22c55e",
        review: "#f59e0b",
        missing: "#ef4444",
    };
    const STATUS_TITLES = {
        filled: "SmartFill filled this — check it before submitting",
        review: "SmartFill isn't sure — review this field",
        missing: "SmartFill has nothing saved for this field",
    };
    function markField(el, status, title) {
        if (el.dataset.smartfillStatus === status && !title)
            return;
        if (el.dataset.smartfillStatus === undefined) {
            el.dataset.smartfillOutline = el.style.getPropertyValue("outline");
            el.dataset.smartfillOutlineOffset = el.style.getPropertyValue("outline-offset");
            // Clear the mark when the user edits the field; ignore SmartFill's own
            // synthetic input events, which are not trusted.
            el.addEventListener("input", onUserEdit, true);
        }
        el.dataset.smartfillStatus = status;
        el.style.setProperty("outline", `2px solid ${STATUS_COLORS[status]}`, "important");
        el.style.setProperty("outline-offset", "1px", "important");
        // Explain the colour on hover, without overwriting the page's own tooltip.
        if (!el.title || el.dataset.smartfillTitle === "1") {
            el.title = title || STATUS_TITLES[status];
            el.dataset.smartfillTitle = "1";
        }
    }
    function unmarkField(el) {
        if (el.dataset.smartfillStatus === undefined)
            return;
        el.removeEventListener("input", onUserEdit, true);
        el.style.removeProperty("outline");
        el.style.removeProperty("outline-offset");
        if (el.dataset.smartfillOutline)
            el.style.setProperty("outline", el.dataset.smartfillOutline);
        if (el.dataset.smartfillOutlineOffset)
            el.style.setProperty("outline-offset", el.dataset.smartfillOutlineOffset);
        delete el.dataset.smartfillStatus;
        delete el.dataset.smartfillOutline;
        delete el.dataset.smartfillOutlineOffset;
        if (el.dataset.smartfillTitle === "1") {
            el.removeAttribute("title");
            delete el.dataset.smartfillTitle;
        }
    }
    function onUserEdit(e) {
        if (!e.isTrusted)
            return;
        const el = e.currentTarget;
        // A "missing" field only clears once something is actually typed in.
        if (el.dataset.smartfillStatus === "missing" && !fieldValue(el))
            return;
        unmarkField(el);
    }
    function isRequired(el) {
        return el.required === true || el.getAttribute("aria-required") === "true";
    }
    function hasHelpedHere() {
        return document.querySelector('[data-smartfill-status="filled"], [data-smartfill-status="review"]') !== null;
    }
    // Marks empty fields SmartFill recognises (or the page requires) but has no
    // value for, but only once it has filled or suggested something on the page,
    // so unrelated sites are never painted red.
    function markMissing(candidates) {
        if (!hasHelpedHere())
            return;
        for (const el of candidates) {
            if (!el.isConnected || fieldValue(el) || el.dataset.smartfillStatus)
                continue;
            markField(el, "missing");
        }
    }
    function isMissingCandidate(el) {
        const { canonicalField, confidence } = classify(el);
        if (canonicalField && confidence >= AUTOFILL_THRESHOLD)
            return true;
        // Required fields count too, unless classify() rejected them as
        // forbidden (passwords, card numbers) or search boxes.
        return isRequired(el) && customFieldKey(el) !== null;
    }
    const BADGE_CLASS = "smartfill-badge";
    function makeBadge(el, value) {
        if (el.dataset.smartfill === "1")
            return;
        el.dataset.smartfill = "1";
        const wrap = document.createElement("div");
        wrap.style.position = "absolute";
        wrap.style.zIndex = "2147483647";
        wrap.style.pointerEvents = "none";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = BADGE_CLASS;
        btn.textContent = "SF";
        btn.title = `SmartFill: fill "${value}"`;
        // "all:initial" first, so the page's own button styles (padding, margins,
        // fonts) can't reshape the badge.
        btn.style.cssText = `
      all:initial;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;
      margin:0;padding:0;pointer-events:auto;background:#22d3ee;color:#000;border:none;border-radius:6px;
      width:22px;height:22px;font:700 11px/1 system-ui,sans-serif;letter-spacing:0;cursor:pointer;
      box-shadow:0 2px 8px rgba(34,211,238,.5);
    `;
        btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const applied = setNativeValue(el, value);
            cleanup();
            el.dataset.smartfillFilled = "1";
            if (applied)
                markField(el, "filled");
        });
        wrap.appendChild(btn);
        document.body.appendChild(wrap);
        markField(el, "review");
        const ro = new ResizeObserver(position);
        function cleanup() {
            wrap.remove();
            ro.disconnect();
            window.removeEventListener("scroll", position, true);
            window.removeEventListener("resize", position);
        }
        function position() {
            // Single-page apps remove fields without notice; drop the orphaned badge.
            if (!el.isConnected) {
                cleanup();
                return;
            }
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) {
                wrap.style.display = "none";
                return;
            }
            wrap.style.display = "block";
            wrap.style.top = window.scrollY + r.top + (r.height - 22) / 2 + "px";
            wrap.style.left = window.scrollX + r.right - 28 + "px";
        }
        position();
        try {
            ro.observe(el);
        }
        catch {
            // Some detached elements cannot be observed.
        }
        window.addEventListener("scroll", position, true);
        window.addEventListener("resize", position);
        el.addEventListener("input", () => { if (fieldValue(el))
            cleanup(); }, { once: true });
    }
    function normalizeOption(s) {
        return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    }
    // Pick the option whose text or value matches the stored value: exact first,
    // then a whole-word containment ("India" ~ "India (+91)"). Never guesses.
    function findOption(select, value) {
        const want = normalizeOption(value);
        if (!want)
            return undefined;
        const options = Array.from(select.options).filter((o) => o.value !== "" && !o.disabled);
        const exact = options.find((o) => normalizeOption(o.text) === want || normalizeOption(o.value) === want);
        if (exact)
            return exact;
        return options.find((o) => {
            const text = normalizeOption(o.text);
            return text.length > 1 && (` ${text} `.includes(` ${want} `) || ` ${want} `.includes(` ${text} `));
        });
    }
    // Returns false when the value could not be applied (no matching <option>).
    function setNativeValue(el, value) {
        if (el instanceof HTMLSelectElement) {
            const option = findOption(el, value);
            if (!option)
                return false;
            value = option.value;
        }
        if (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || el.getAttribute('role') === 'textbox') {
            el.focus();
            el.innerText = value;
            el.textContent = value;
            el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "v" }));
            el.dispatchEvent(new KeyboardEvent("keypress", { bubbles: true, key: "v" }));
            el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "v" }));
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            el.blur();
            return true;
        }
        const control = el;
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype
            : el.tagName === "SELECT" ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter)
            setter.call(control, value);
        else
            control.value = value;
        // Typed inputs (date, number, email) silently reject values in the wrong
        // format; leave those alone instead of firing events on an empty field.
        if (control.value === "" && value !== "")
            return false;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
    }
    // Decides what to put in a field: a confident canonical match first, then an
    // exact custom-label match, then weaker suggestions (badge only).
    function resolveFill(el, profile) {
        const fields = profile.fields || {};
        const custom = profile.custom || {};
        const { canonicalField, confidence } = classify(el);
        if (canonicalField && confidence >= AUTOFILL_THRESHOLD) {
            const value = getProfileValue(fields, canonicalField);
            if (value)
                return { value, strong: true };
        }
        const key = Object.keys(custom).length > 0 ? customFieldKey(el) : null;
        if (key && custom[key.key])
            return { value: custom[key.key].value, strong: true };
        if (canonicalField && confidence >= SUGGEST_THRESHOLD) {
            const value = getProfileValue(fields, canonicalField);
            if (value)
                return { value, strong: false };
        }
        if (key) {
            let best = null;
            let bestScore = CUSTOM_SIMILAR_THRESHOLD;
            for (const [storedKey, entry] of Object.entries(custom)) {
                const score = labelSimilarity(key.key, storedKey);
                if (score >= bestScore) {
                    best = entry;
                    bestScore = score;
                }
            }
            if (best)
                return { value: best.value, strong: false };
        }
        return null;
    }
    function scan() {
        chrome.storage.local.get(["smartfill_profile", "smartfill_settings", "enabled"], (data) => {
            const profile = data.smartfill_profile || {};
            const settings = data.smartfill_settings || { autoFillEnabled: true };
            // Respect the global enabled toggle from the popup
            if (data.enabled === false)
                return;
            const fields = allFields();
            const missing = [];
            const forms = new Map();
            for (const el of fields) {
                if (!aboutUser(el, forms))
                    continue;
                if (fieldValue(el)) {
                    // Typed or pasted in without a trusted input event (some editors).
                    if (el.dataset.smartfillStatus === "missing")
                        unmarkField(el);
                    continue;
                }
                if (el.dataset.smartfill === "1") {
                    // Some frameworks re-render and wipe a value SmartFill set. The user
                    // clearing it removes the outline, so only refill while it's still
                    // marked as filled, and only a few times.
                    const tries = Number(el.dataset.smartfillTries || "1");
                    if (el.dataset.smartfillStatus !== "filled" || tries >= 3)
                        continue;
                    el.dataset.smartfillTries = String(tries + 1);
                }
                const fill = resolveFill(el, profile);
                if (!fill) {
                    if (isMissingCandidate(el))
                        missing.push(el);
                    continue;
                }
                const { value } = fill;
                if (fill.strong) {
                    if (settings.autoFillEnabled) {
                        markField(el, setNativeValue(el, value) ? "filled" : "review");
                        el.dataset.smartfill = "1";
                    }
                }
                else if (!(el instanceof HTMLSelectElement) || findOption(el, value)) {
                    makeBadge(el, value);
                }
            }
            markMissing(missing);
        });
    }
    // At most one scan every 300 ms, however busy the page is. (Waiting for the
    // page to go quiet meant busy single-page apps were never scanned at all.)
    // After the extension is reloaded or updated, this copy is cut off from it:
    // stop quietly instead of throwing "Extension context invalidated" on every
    // page change.
    const alive = () => { try {
        return Boolean(chrome.runtime?.id);
    }
    catch {
        return false;
    } };
    let scanTimer = null;
    function scheduleScan() {
        if (!alive()) {
            obs?.disconnect();
            return;
        }
        if (scanTimer)
            return;
        scanTimer = setTimeout(() => {
            scanTimer = null;
            try {
                if (alive())
                    scan();
            }
            catch { /* never break the page */ }
        }, 300);
    }
    // Ignore SmartFill's own badges and style changes that don't involve fields
    // (animations, carousels), so busy pages aren't rescanned all the time.
    const relevant = (r) => {
        const t = r.target;
        if (t.nodeType !== 1 || t.closest?.(`.${BADGE_CLASS}, .smartfill-ai-draft`))
            return false;
        if (r.type === "childList") {
            return Array.from(r.addedNodes).some((n) => n.nodeType === 1
                && !n.classList.contains("smartfill-ai-draft") && !n.querySelector?.(`.${BADGE_CLASS}`));
        }
        return t.matches(INPUT_SEL) ? !t.dataset.smartfillStatus : t.querySelector(INPUT_SEL) !== null;
    };
    const obs = new MutationObserver((records) => { if (records.some(relevant))
        scheduleScan(); });
    // Steps of multi-page forms are often shown by toggling a class or style.
    obs.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden"],
    });
    scheduleScan();
    // Single-page apps change route without reloading.
    window.addEventListener("hashchange", () => { scheduleScan(); burst(); });
    window.addEventListener("popstate", () => { scheduleScan(); burst(); });
    // A field that appeared without any DOM change (an animation finishing).
    document.addEventListener("focusin", (e) => {
        const el = e.target;
        if (el?.matches?.(INPUT_SEL) && !fieldValue(el))
            scheduleScan();
    }, true);
    // Profile edits in the popup, and newly learned values, apply right away.
    chrome.storage.onChanged?.addListener((changes, area) => {
        if (area === "local" && (changes.smartfill_profile || changes.smartfill_settings || changes.enabled))
            scheduleScan();
    });
    // Look again a few times after load and after each route change, for forms
    // that render late without touching the DOM in ways we observe.
    function burst() {
        for (const ms of [1000, 2500, 5000, 10000])
            setTimeout(scheduleScan, ms);
    }
    burst();
    // Clean values learned from mislabelled fields before this fix, once.
    if (window === window.top) {
        chrome.storage.local.get(["smartfill_profile"], (data) => {
            const profile = data.smartfill_profile;
            if (!profile?.fields)
                return;
            const fields = cleanFields(profile.fields);
            if (Object.keys(fields).length !== Object.keys(profile.fields).length) {
                chrome.storage.local.set({ smartfill_profile: { ...profile, fields } });
            }
        });
    }
    // "Fill this page": fills every empty field matched at AUTOFILL_THRESHOLD
    // or above (or by an exact custom label), even when silent auto-fill is off. It writes the whole page with
    // no per-field review, so it uses the same bar as silent auto-fill; weaker
    // matches keep their "SF" badge for one-click confirmation.
    function fillNow() {
        return new Promise((resolve) => {
            chrome.storage.local.get(["smartfill_profile", "enabled"], (data) => {
                if (data.enabled === false) {
                    resolve({ filled: 0, disabled: true });
                    return;
                }
                const profile = data.smartfill_profile || {};
                let filled = 0;
                const missing = [];
                const forms = new Map();
                for (const el of allFields()) {
                    if (fieldValue(el) || !aboutUser(el, forms))
                        continue;
                    const fill = resolveFill(el, profile);
                    if (!fill) {
                        if (isMissingCandidate(el))
                            missing.push(el);
                        continue;
                    }
                    if (!fill.strong)
                        continue;
                    try {
                        if (setNativeValue(el, fill.value)) {
                            el.dataset.smartfill = "1";
                            markField(el, "filled");
                            filled++;
                        }
                        else {
                            markField(el, "review");
                        }
                    }
                    catch {
                        // Continue filling other matched fields if one element rejects updates.
                    }
                }
                markMissing(missing);
                resolve({ filled });
            });
        });
    }
    // The popup calls fillNow() in every frame via chrome.scripting and sums the
    // counts; the message is kept for callers that only target the top frame.
    window.__SMARTFILL__.fillNow = fillNow;
    // Shared with aiDraft.ts so drafted answers get the same value handling and
    // the same outlines.
    window.__SMARTFILL__.fields = {
        setValue: setNativeValue,
        mark: markField,
        value: fieldValue,
        visible: (el) => allFields(el.parentElement || document).includes(el),
    };
    chrome.runtime.onMessage.addListener((msg, _sender, send) => {
        if (window !== window.top)
            return;
        if (typeof msg === "object" && msg !== null && "type" in msg && msg.type === "SMARTFILL_FILL_NOW") {
            fillNow().then(send);
            return true;
        }
    });
})();
//# sourceMappingURL=autofill.js.map