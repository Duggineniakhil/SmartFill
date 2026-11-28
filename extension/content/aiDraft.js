// SmartFill content script - AI-drafted answers to custom questions.
// Finds unanswered questions — free text, dropdowns (native, React Select,
// Workday and other ARIA comboboxes), radio groups and checkbox groups — asks the background worker to answer them from the user's
// CV and the job description, and fills them in outlined amber for review.
// Never submits, never ticks consent boxes, never answers demographic
// (equal-opportunity) questions.
"use strict";
(function () {
    const sf = window.__SMARTFILL__;
    if (!sf || sf.ai)
        return;
    const AI_TITLE = "Drafted by AI from your CV — read and edit it before submitting";
    const BUTTON_CLASS = "smartfill-ai-draft";
    const TEXT_TYPES = new Set(["", "text"]);
    const MAX_OPTIONS = 80;
    // Single-line inputs only count when the label reads like a question.
    const QUESTION_LABEL = /\?\s*$|^(why|how|what|describe|tell us|explain|share|please (describe|explain|tell|share)|briefly|in a few)/i;
    // Left for the user, always: self-identification and legal attestations.
    const SENSITIVE = /\b(gender|sex|race|racial|ethnic|ethnicity|hispanic|latin[oax]|veteran|disabilit|sexual orientation|lgbt|transgender|pronoun|religio|marital|pregnan|date of birth|age range|criminal|convict|felony|self[- ]identif|eeo|equal (employment )?opportunit|voluntary)\b/i;
    const CONSENT = /\b(i (agree|consent|acknowledge|certify|confirm|understand|accept|attest)|privacy (policy|notice)|terms (and|&) conditions|terms of (use|service)|gdpr|data processing|by (checking|ticking|submitting))\b/i;
    const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const stripLabel = (s) => clean(s).replace(/\s*\*\s*$/, "").replace(/\s*\(?required\)?\s*$/i, "").trim();
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    // Text from an upload box ("Akhil_Resume.pdf Clear", "Attach Dropbox") is
    // never a question.
    const FILE_TEXT = /\.(pdf|docx?|rtf|txt|odt|pages|png|jpe?g)\b|\b(attach|upload|drag (and|&) drop|dropbox|google drive|enter manually|browse files?)\b/i;
    const skipLabel = (label) => !label || label.length < 3 || label.length > 400 || SENSITIVE.test(label) || CONSENT.test(label) || FILE_TEXT.test(label);
    // ─── Is this a job application? ───────────────────────────────────────────────
    // Drafting is only offered on job applications: not on GitHub, mail, chat or
    // any other site with a text box.
    // Sites that are never job applications (their own careers pages aside).
    const NOT_JOB_HOSTS = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|stackoverflow\.com|stackexchange\.com|reddit\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|youtube\.com|mail\.google\.com|outlook\.live\.com|outlook\.office\.com|notion\.so|slack\.com|discord\.com|chatgpt\.com|claude\.ai|gemini\.google\.com|web\.whatsapp\.com|wikipedia\.org|medium\.com|vercel\.com|netlify\.com|npmjs\.com|leetcode\.com|kaggle\.com)$/i;
    const APPLICANT_FIELDS = new Set(["full_name", "first_name", "last_name", "email", "phone", "linkedin", "resume"]);
    // False once the extension has been reloaded or updated under this page.
    const alive = () => { try {
        return Boolean(chrome.runtime?.id);
    }
    catch {
        return false;
    } };
    let contextCache = null;
    function onApplication() {
        const now = Date.now();
        if (contextCache && contextCache.url === location.href && now - contextCache.at < 3000)
            return contextCache.value;
        const value = computeOnApplication();
        contextCache = { url: location.href, at: now, value };
        return value;
    }
    function computeOnApplication() {
        if (NOT_JOB_HOSTS.test(location.hostname) && !/\b(careers?|jobs?)\b/i.test(location.pathname))
            return false;
        try {
            if (sf.tracker?.isJobPage(document, location.href))
                return true;
        }
        catch { /* fall through */ }
        // A form that asks for a CV, or for several of the applicant's details.
        const file = document.querySelector('input[type="file"]');
        if (file && /\b(resume|résumé|cv|curriculum vitae)\b/i.test(clean(file.closest("form, section, div")?.textContent).slice(0, 2000)))
            return true;
        let details = 0;
        for (const el of Array.from(document.querySelectorAll("input, textarea, select"))) {
            const { canonicalField, confidence } = sf.classify(el);
            if (canonicalField && confidence >= 0.75 && APPLICANT_FIELDS.has(canonicalField) && ++details >= 3)
                return true;
        }
        return false;
    }
    // Page chrome and comment boxes aren't part of an application.
    const OUTSIDE_FORM = 'nav, header, footer, [role="search"], search, [role="navigation"], [role="banner"], [role="dialog"][aria-label*="comment" i]';
    // Answers only the applicant can give, or that are profile details, not
    // questions for the AI: contact details, links, dates, money, IDs.
    const NOT_FOR_AI = /\b(address|street|city|zip|postal|pin ?code|phone|mobile|e-?mail|url|link|website|portfolio|github|linkedin|twitter|username|user name|password|search|filter|coupon|promo|captcha|signature|initials|date|dob|birth|salary|ctc|compensation|pay|notice period|start date|reference|referr(al|er|ed)|employee (id|number)|national id|pan|aadhaar|passport|visa|sponsor(ship)?)s?\b/i;
    // Wording of questions that want a written answer.
    const WRITTEN_ANSWER = /\b(cover letter|motivation|why|describe|tell us|explain|about (yourself|you)|summary|additional (information|info|comments)|anything else|achievement|accomplish|project|challenge|interest(ed)? in|strengths?|weakness|example|share|walk us through|what makes you|how would you|how do you|what would you)\b/i;
    // Does this text box ask a question the AI should answer?
    function isQuestion(label, long) {
        if (NOT_FOR_AI.test(label) && !/^(why|describe|tell us|explain|how|what)\b/i.test(label))
            return false;
        if (QUESTION_LABEL.test(label) || WRITTEN_ANSWER.test(label))
            return true;
        // A long box with a long label ("Please provide any further details about…").
        return long && label.length >= 25 && /\s/.test(label);
    }
    function shown(el) {
        const r = el.getBoundingClientRect();
        return r.width > 0 || r.height > 0;
    }
    // ─── Free text ────────────────────────────────────────────────────────────────
    function textTargets() {
        const out = [];
        for (const el of Array.from(document.querySelectorAll("textarea, input"))) {
            if (el instanceof HTMLInputElement && !TEXT_TYPES.has(el.type))
                continue;
            const control = el;
            if (control.disabled || control.readOnly)
                continue;
            if (!(sf.fields?.visible(el) ?? true) || sf.fields?.value(el))
                continue;
            const { canonicalField, confidence } = sf.classify(el);
            // Name, email, phone and other profile fields are autofill's job.
            if (canonicalField && confidence >= 0.5)
                continue;
            const key = sf.customFieldKey(el);
            if (!key)
                continue;
            const label = stripLabel(key.label);
            const isTextarea = el instanceof HTMLTextAreaElement;
            if (el.closest(OUTSIDE_FORM) || skipLabel(label) || !isQuestion(label, isTextarea))
                continue;
            const max = el.maxLength;
            const maxLength = max && max > 0 && max < 100000 ? max : undefined;
            out.push({
                q: { label, kind: isTextarea || (maxLength ?? 0) > 200 ? "long" : "short", maxLength },
                markEl: el,
                textEl: el,
                answered: () => Boolean(sf.fields?.value(el)),
                apply: (a) => Boolean(a.answer) && Boolean(sf.fields?.setValue(el, a.answer)),
            });
        }
        return out;
    }
    // ─── Dropdowns ────────────────────────────────────────────────────────────────
    // "Select…", "-- Choose --" and empty-value options are placeholders.
    const PLACEHOLDER = /^(select|choose|pick one|please select|please choose|none selected|-{2,}|—)/i;
    const isPlaceholder = (o) => o.value === "" || !clean(o.text) || PLACEHOLDER.test(clean(o.text));
    function realOptions(select) {
        return Array.from(select.options).filter((o) => !o.disabled && !isPlaceholder(o));
    }
    function selectAnswered(select) {
        const opt = select.selectedOptions[0];
        return Boolean(opt) && !isPlaceholder(opt);
    }
    function selectTargets() {
        const out = [];
        for (const select of Array.from(document.querySelectorAll("select"))) {
            // A profile dropdown (country, experience) that is still empty is one
            // autofill couldn't answer, so the AI may try it from the CV.
            if (select.disabled || select.multiple || !shown(select) || selectAnswered(select))
                continue;
            const key = sf.customFieldKey(select);
            const label = stripLabel(key?.label || "");
            if (skipLabel(label))
                continue;
            const options = realOptions(select).map((o) => clean(o.text));
            if (options.length < 2 || options.length > MAX_OPTIONS)
                continue;
            out.push({
                q: { label, kind: "single", options },
                markEl: select,
                answered: () => selectAnswered(select),
                apply: (a) => Boolean(a.choices[0]) && Boolean(sf.fields?.setValue(select, a.choices[0])),
            });
        }
        return out;
    }
    function itemText(el) {
        if (el instanceof HTMLInputElement) {
            const byFor = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
            const wrap = el.closest("label");
            const text = clean(byFor?.textContent) || clean(wrap?.textContent) || clean(el.getAttribute("aria-label"));
            if (text)
                return text;
            const next = el.nextSibling;
            return clean(next?.textContent) || clean(el.value);
        }
        return clean(el.getAttribute("aria-label")) || clean(el.getAttribute("data-value")) || clean(el.textContent);
    }
    const isChecked = (el) => el instanceof HTMLInputElement ? el.checked : el.getAttribute("aria-checked") === "true";
    function commonAncestor(els) {
        let node = els[0].parentElement;
        while (node && !els.every((e) => node.contains(e)))
            node = node.parentElement;
        return node || document.body;
    }
    // The group's question: an ARIA name, a <legend>, a Google Forms heading, or
    // the nearest text block before the first option.
    function groupLabel(container, first) {
        const labelledBy = container.getAttribute("aria-labelledby");
        if (labelledBy) {
            const t = labelledBy.split(/\s+/).map((id) => clean(document.getElementById(id)?.textContent)).join(" ");
            if (clean(t))
                return stripLabel(t);
        }
        if (container.getAttribute("aria-label"))
            return stripLabel(container.getAttribute("aria-label"));
        const legend = first.closest("fieldset")?.querySelector("legend");
        if (legend && clean(legend.textContent))
            return stripLabel(legend.textContent);
        const heading = first.closest('[role="listitem"]')?.querySelector('[role="heading"]');
        if (heading && clean(heading.textContent))
            return stripLabel(heading.textContent);
        for (let scope = container, depth = 0; scope && depth < 3; scope = scope.parentElement, depth++) {
            const stopAt = first.closest("label") || first;
            const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
            let last = null;
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                // Stop at the first option.
                if (stopAt.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING || stopAt.contains(n))
                    break;
                // Button captions ("Clear", "Remove") and upload boxes aren't labels.
                if (n.parentElement?.closest('button, [role="button"], [role="listbox"]'))
                    continue;
                if (clean(n.textContent).replace(/\*/g, "").length >= 2)
                    last = n;
            }
            if (last) {
                const block = last.parentElement?.closest("label, legend, p, h1, h2, h3, h4, h5, h6, [role=heading], div, span");
                const text = stripLabel(block && block !== scope ? block.textContent || "" : last.textContent || "");
                if (text.length >= 3)
                    return text;
            }
        }
        return "";
    }
    function groups() {
        const buckets = new Map();
        const add = (key, el, multi) => {
            const b = buckets.get(key) || { items: [], multi };
            b.items.push(el);
            buckets.set(key, b);
        };
        for (const el of Array.from(document.querySelectorAll('input[type="radio"], input[type="checkbox"]'))) {
            if (el.disabled)
                continue;
            const multi = el.type === "checkbox";
            const scope = el.form ? `form${Array.from(document.forms).indexOf(el.form)}` : "doc";
            if (el.name)
                add(`${scope}:${el.type}:${el.name}`, el, multi);
            else
                add(el.closest("fieldset, [role=group], [role=radiogroup]") || el.parentElement.parentElement || el, el, multi);
        }
        for (const el of Array.from(document.querySelectorAll('[role="radio"], [role="checkbox"]'))) {
            if (el instanceof HTMLInputElement || el.getAttribute("aria-disabled") === "true")
                continue;
            const multi = el.getAttribute("role") === "checkbox";
            const root = el.closest(multi ? '[role="group"], [role="list"], fieldset' : '[role="radiogroup"]')
                || el.parentElement?.parentElement || el;
            add(root, el, multi);
        }
        const out = [];
        for (const { items, multi } of buckets.values()) {
            // A lone checkbox is a consent or yes/no tick: never the AI's call.
            if (items.length < 2 || items.length > MAX_OPTIONS)
                continue;
            const container = commonAncestor(items);
            if (!shown(container))
                continue;
            out.push({ items: items.map((el) => ({ el, text: itemText(el), checked: () => isChecked(el) })), multi, container });
        }
        return out;
    }
    function groupTargets() {
        const out = [];
        for (const g of groups()) {
            if (g.items.some((i) => i.checked()))
                continue;
            const label = groupLabel(g.container, g.items[0].el);
            if (skipLabel(label))
                continue;
            const options = g.items.map((i) => i.text).filter(Boolean);
            if (options.length !== g.items.length || g.items.some((i) => CONSENT.test(i.text)))
                continue;
            out.push({
                q: { label, kind: g.multi ? "multi" : "single", options },
                markEl: g.container,
                answered: () => g.items.some((i) => i.checked()),
                apply: (a) => {
                    let picked = 0;
                    for (const choice of a.choices) {
                        const item = g.items.find((i) => norm(i.text) === norm(choice));
                        if (!item)
                            continue;
                        if (!item.checked())
                            item.el.click();
                        if (item.checked())
                            picked++;
                    }
                    return picked > 0;
                },
            });
        }
        return out;
    }
    // ─── Custom dropdowns: React Select, Workday, other ARIA comboboxes ─────────
    const TRIGGER_SEL = 'input[role="combobox"], [role="combobox"]:not(input):not(select), [aria-haspopup="listbox"]:not(input):not(select)';
    const EMPTY_DISPLAY = /^(select|choose|pick|search|type to search|start typing|please select|please choose|select one|-{2,}|—)/i;
    const NOT_A_QUESTION = /\b(search|filter|sort|language|locale|currency|results per page)\b/i;
    const OPTION_NOISE = /^(no options|no results|loading|searching|type to search|start typing)/i;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    async function until(get, ms = 1500) {
        const end = Date.now() + ms;
        for (;;) {
            const v = get();
            if (v)
                return v;
            if (Date.now() > end)
                return null;
            await wait(50);
        }
    }
    function key(el, k, code) {
        el.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k, keyCode: code, which: code, bubbles: true, cancelable: true }));
    }
    function press(el) {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
            const Ctor = type.startsWith("pointer") && typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
            el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button: 0 }));
        }
        el.click();
    }
    // The visible box around the trigger (React Select's "control").
    function controlOf(el) {
        if (!(el instanceof HTMLInputElement))
            return el;
        return el.closest('[class*="control"]') || el.closest('[class*="container"]') || el.parentElement || el;
    }
    function displayText(el) {
        const box = controlOf(el);
        let text = "";
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const parent = n.parentElement;
            if (parent?.closest('[class*="placeholder"], [class*="a11y"], [aria-live], [role="listbox"]'))
                continue;
            text += ` ${n.textContent}`;
        }
        return clean(text);
    }
    const customAnswered = (el) => {
        const t = displayText(el);
        return Boolean(t) && !EMPTY_DISPLAY.test(t);
    };
    function customLabel(el) {
        const self = new Set([el.id, el.getAttribute("aria-describedby")].filter(Boolean));
        const byIds = (attr) => (el.getAttribute(attr) || "").split(/\s+/)
            .filter((id) => id && !self.has(id))
            .map((id) => clean(document.getElementById(id)?.textContent)).join(" ");
        // Workday appends the button text and "Required": "Are you…? Select One Required".
        const strip = (t) => {
            let out = clean(t);
            for (let prev = ""; prev !== out;) {
                prev = out;
                out = out.replace(/\s*(select one|select\s*\.{0,3}|choose one|required|\*)\s*$/i, "").trim();
            }
            return stripLabel(out);
        };
        const candidates = [
            byIds("aria-labelledby"),
            clean(el.getAttribute("aria-label")),
            el.id ? clean(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent) : "",
        ];
        for (const c of candidates) {
            const t = strip(c);
            if (t.length >= 3 && !EMPTY_DISPLAY.test(t))
                return t;
        }
        const box = controlOf(el).closest('[class*="container"]') || controlOf(el);
        return strip(groupLabel(box.parentElement || box, box));
    }
    function listboxFor(el, before) {
        for (const attr of ["aria-controls", "aria-owns"]) {
            const id = el.getAttribute(attr);
            const node = id ? document.getElementById(id) : null;
            if (node && shown(node))
                return node;
        }
        const box = controlOf(el).closest('[class*="container"]') || controlOf(el).parentElement;
        const inside = box?.querySelector('[role="listbox"], [class*="menu"]');
        if (inside && shown(inside))
            return inside;
        const fresh = Array.from(document.querySelectorAll('[role="listbox"]')).filter((l) => !before.has(l) && shown(l));
        return fresh[fresh.length - 1] || null;
    }
    function optionEls(list) {
        let els = Array.from(list.querySelectorAll('[role="option"]'));
        if (!els.length) {
            els = Array.from(list.querySelectorAll('[class*="option"]'))
                .filter((o) => !o.querySelector('[class*="option"]'));
        }
        return els.filter((o) => o.getAttribute("aria-disabled") !== "true");
    }
    const optionText = (o) => clean(o.getAttribute("data-automation-label")) || clean(o.getAttribute("aria-label")) || clean(o.textContent);
    async function openMenu(el) {
        const before = new Set(Array.from(document.querySelectorAll('[role="listbox"]')));
        if (el instanceof HTMLInputElement) {
            el.focus();
            key(el, "ArrowDown", 40);
        }
        else {
            press(el);
        }
        let list = await until(() => listboxFor(el, before), 1200);
        if (!list) {
            // Some widgets only open on a mouse press on their box.
            controlOf(el).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
            list = await until(() => listboxFor(el, before), 800);
        }
        // Options can render a moment after the list itself.
        if (list)
            await until(() => optionEls(list).length > 0, 600);
        return list;
    }
    async function closeMenu(el, list) {
        if (!list || !list.isConnected || !shown(list))
            return;
        key(el, "Escape", 27);
        if (list.isConnected && shown(list))
            key(list, "Escape", 27);
        await wait(60);
        if (!(el instanceof HTMLInputElement) && list.isConnected && shown(list))
            press(el);
        if (el instanceof HTMLInputElement)
            el.blur();
    }
    // One menu at a time, whoever asks.
    let queue = Promise.resolve();
    function serial(job) {
        const next = queue.then(job, job);
        queue = next.catch(() => { });
        return next;
    }
    function customTargets() {
        const out = [];
        const seen = new Set();
        for (const el of Array.from(document.querySelectorAll(TRIGGER_SEL))) {
            // Innermost trigger only (a combobox wrapper around a combobox input).
            if (el.querySelector(TRIGGER_SEL) || seen.has(el))
                continue;
            if (el.disabled || el.getAttribute("aria-disabled") === "true")
                continue;
            if (el.closest('[role="search"], search, nav, header'))
                continue;
            const box = controlOf(el);
            if (!shown(box) || customAnswered(el))
                continue;
            const label = customLabel(el);
            if (skipLabel(label) || NOT_A_QUESTION.test(label))
                continue;
            seen.add(el);
            const q = { label, kind: "single", options: [] };
            out.push({
                q,
                markEl: box,
                answered: () => customAnswered(el),
                prepare: () => serial(async () => {
                    const list = await openMenu(el);
                    if (!list)
                        return "Couldn't open this dropdown.";
                    const options = optionEls(list).map(optionText).filter((t) => t && !OPTION_NOISE.test(t));
                    if (list.getAttribute("aria-multiselectable") === "true")
                        q.kind = "multi";
                    await closeMenu(el, list);
                    if (!options.length)
                        return "This dropdown only shows options as you type, so it was left for you.";
                    if (options.length > MAX_OPTIONS)
                        return "This dropdown has too many options to choose from.";
                    q.options = Array.from(new Set(options));
                    return null;
                }),
                apply: (a) => serial(async () => {
                    let picked = 0;
                    for (const choice of a.choices) {
                        const list = await openMenu(el);
                        if (!list)
                            break;
                        const option = optionEls(list).find((o) => norm(optionText(o)) === norm(choice));
                        if (!option) {
                            await closeMenu(el, list);
                            continue;
                        }
                        option.scrollIntoView?.({ block: "nearest" });
                        press(option);
                        if (await until(() => customAnswered(el), 800))
                            picked++;
                        await closeMenu(el, list);
                        if (q.kind !== "multi")
                            break;
                    }
                    if (el instanceof HTMLInputElement)
                        el.blur();
                    return picked > 0;
                }),
            });
        }
        return out;
    }
    function allTargets() {
        if (!onApplication())
            return [];
        return [...textTargets(), ...selectTargets(), ...groupTargets(), ...customTargets()];
    }
    // ─── Asking and applying ──────────────────────────────────────────────────────
    function jobContext(override) {
        const tracker = sf.tracker;
        if (!tracker)
            return Promise.resolve({ text: override || "" });
        const job = tracker.extractJob(document, location.href);
        const isJob = tracker.isJobPage(document, location.href);
        const base = isJob ? { title: job.title, company: job.company, location: job.location } : {};
        if (override)
            return Promise.resolve({ ...base, text: override });
        return tracker.jobText(isJob ? job.key : "").then((text) => ({ ...base, text }));
    }
    function ask(message) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage({ type: "SMARTFILL_AI", ...message }, (res) => {
                    void chrome.runtime.lastError; // read, so Chrome doesn't log it
                    resolve(res || { ok: false, error: "No reply from SmartFill. Reload the page and try again." });
                });
            }
            catch {
                resolve({ ok: false, error: "SmartFill was updated. Reload the page and try again." });
            }
        });
    }
    async function draft(all, jobText) {
        const result = { total: all.length, drafted: 0, skipped: [] };
        if (!all.length)
            return result;
        const targets = [];
        for (const t of all) {
            const problem = t.prepare ? await t.prepare() : null;
            if (problem)
                result.skipped.push({ label: t.q.label, note: problem });
            else
                targets.push(t);
        }
        if (!targets.length)
            return result;
        const questions = targets.map((t, i) => ({ id: `q${i + 1}`, ...t.q }));
        const res = await ask({ task: "answers", job: await jobContext(jobText), questions });
        if (!res.ok)
            return { ...result, error: String(res.error || "AI request failed."), code: String(res.code || "") };
        const answers = (res.answers || []);
        for (const [i, t] of targets.entries()) {
            const a = answers.find((x) => x.id === questions[i].id);
            const hasAnswer = Boolean(a && (a.answer || a.choices?.length));
            // Leave it alone if the user answered it while we waited.
            if (!a || !hasAnswer || t.answered()) {
                result.skipped.push({
                    label: t.q.label,
                    note: a?.note || (hasAnswer ? "You'd already answered it." : "Not enough in your CV to answer this."),
                });
                continue;
            }
            if (await t.apply({ ...a, choices: a.choices || [] })) {
                t.markEl.dataset.smartfillAi = "1";
                sf.fields?.mark(t.markEl, "review", AI_TITLE);
                result.drafted++;
            }
            else {
                result.skipped.push({ label: t.q.label, note: "Couldn't apply the AI's answer to this field." });
            }
        }
        return result;
    }
    // ─── Per-field "✦ Draft" button on long questions ───────────────────────────
    let aiReady = false;
    // Remove functions of the Draft buttons on the page.
    const buttons = new Set();
    function refreshReady() {
        return new Promise((resolve) => {
            if (!alive()) {
                aiReady = false;
                resolve();
                return;
            }
            try {
                chrome.storage.local.get(["smartfill_ai", "smartfill_resume", "enabled"], (d) => {
                    const s = d.smartfill_ai || {};
                    const key = s.geminiKey?.trim() || s.groqKey?.trim();
                    aiReady = d.enabled !== false && Boolean(key && d.smartfill_resume?.text?.trim());
                    resolve();
                });
            }
            catch {
                aiReady = false;
                resolve();
            }
        });
    }
    function addButton(target) {
        const el = target.textEl;
        if (el.dataset.smartfillAiButton === "1")
            return;
        el.dataset.smartfillAiButton = "1";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = BUTTON_CLASS;
        btn.textContent = "✦ Draft";
        btn.title = "SmartFill: draft an answer from your CV with AI";
        // "all:initial" first, so the page's own button styles can't reshape it.
        btn.style.cssText = `
      all:initial;box-sizing:border-box;display:inline-flex;align-items:center;margin:0;
      position:absolute;z-index:2147483647;pointer-events:auto;background:#a78bfa;color:#000;border:none;
      border-radius:6px;padding:3px 8px;font:600 12px/1.3 system-ui,sans-serif;white-space:nowrap;cursor:pointer;
      box-shadow:0 2px 8px rgba(167,139,250,.5);
    `;
        document.body.appendChild(btn);
        const position = () => {
            if (!el.isConnected || sf.fields?.value(el)) {
                cleanup();
                return;
            }
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) {
                btn.style.display = "none";
                return;
            }
            btn.style.display = "inline-flex";
            btn.style.top = `${window.scrollY + r.bottom - 28}px`;
            btn.style.left = `${window.scrollX + r.right - btn.offsetWidth - 6}px`;
        };
        const cleanup = () => {
            btn.remove();
            window.removeEventListener("scroll", position, true);
            window.removeEventListener("resize", position);
            el.removeEventListener("input", onInput);
            delete el.dataset.smartfillAiButton;
            buttons.delete(cleanup);
        };
        buttons.add(cleanup);
        const onInput = () => { if (sf.fields?.value(el))
            cleanup(); };
        btn.addEventListener("click", async (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            btn.disabled = true;
            btn.textContent = "Drafting…";
            const out = await draft([target]);
            if (out.drafted) {
                cleanup();
                return;
            }
            btn.disabled = false;
            btn.textContent = "✦ Draft";
            btn.title = out.error || out.skipped[0]?.note || "Couldn't draft an answer.";
            btn.style.background = "#fca5a5";
        });
        el.addEventListener("input", onInput);
        window.addEventListener("scroll", position, true);
        window.addEventListener("resize", position);
        position();
    }
    function scan() {
        if (!aiReady || !alive())
            return;
        // Not (or no longer, after a route change) an application: no buttons.
        if (!onApplication()) {
            for (const remove of Array.from(buttons))
                remove();
            return;
        }
        for (const t of textTargets()) {
            // Only long questions get a button; a suggestion badge takes priority.
            if (t.q.kind !== "long" || !t.textEl || t.textEl.dataset.smartfill === "1")
                continue;
            addButton(t);
        }
    }
    // At most one scan every 600 ms, even on pages that never stop changing.
    // After the extension is reloaded or updated this copy is cut off from it:
    // stop quietly instead of throwing on every page change.
    let timer = null;
    const observer = new MutationObserver((records) => {
        // Ignore our own Draft buttons coming and going.
        if (records.every((r) => Array.from(r.addedNodes).concat(Array.from(r.removedNodes))
            .every((n) => n.classList?.contains(BUTTON_CLASS))))
            return;
        schedule();
    });
    const schedule = () => {
        if (!alive()) {
            observer.disconnect();
            return;
        }
        if (timer)
            return;
        timer = setTimeout(() => { timer = null; try {
            scan();
        }
        catch { /* never break the page */ } }, 600);
    };
    window.addEventListener("hashchange", schedule);
    window.addEventListener("popstate", schedule);
    refreshReady().then(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    chrome.storage.onChanged?.addListener((changes, area) => {
        if (area === "local" && (changes.smartfill_ai || changes.smartfill_resume || changes.enabled))
            refreshReady().then(schedule);
    });
    sf.ai = {
        // Called by the popup's "Draft answers" in every frame of the tab.
        draftAll: (jobText) => draft(allTargets(), jobText),
        questions: () => allTargets().map((t, i) => ({ id: `q${i + 1}`, ...t.q })),
    };
})();
//# sourceMappingURL=aiDraft.js.map