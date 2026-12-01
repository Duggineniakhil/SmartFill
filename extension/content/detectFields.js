// SmartFill Content Script - Field Detection Engine
// Runs isolated in the webpage
const ALIASES = {
    full_name: ['full name', 'applicant name', 'your name', 'candidate name', 'name'],
    first_name: ['first name', 'given name', 'fname'],
    last_name: ['last name', 'family name', 'surname', 'lname'],
    email: ['email address', 'email', 'work email', 'personal email', 'e-mail'],
    phone: ['phone', 'mobile number', 'contact number', 'cell phone', 'phone number', 'tel', 'telephone'],
    address: ['address', 'street address', 'address line 1', 'home address', 'residential address'],
    city: ['city', 'town', 'municipality'],
    state: ['state', 'province', 'region', 'county'],
    country: ['country', 'nation'],
    postal_code: ['postal code', 'zip code', 'zip', 'post code', 'postcode'],
    linkedin: ['linkedin profile', 'linkedin url', 'linkedin'],
    github: ['github profile', 'github url', 'github'],
    portfolio: ['portfolio', 'personal website', 'website', 'blog url'],
    university: ['university', 'college', 'school', 'institution'],
    degree: ['degree', 'qualification', 'major', 'program of study'],
    graduation_year: ['graduation year', 'grad year', 'class of', 'year of graduation'],
    skills: ['skills', 'core competencies', 'technical skills', 'technologies'],
    resume: ['resume', 'cv', 'resume link', 'cv link', 'resume drive link', 'upload the resume', 'curriculum vitae'],
    cgpa: ['cgpa', 'gpa', 'grades', 'grade point average', 'gpa score'],
    company: ['company', 'company name', 'current company', 'employer', 'current employer', 'organization', 'organisation'],
    job_title: ['job title', 'current title', 'designation', 'current designation', 'current role'],
    experience_years: ['years of experience', 'total experience', 'work experience', 'experience', 'years experience'],
    date_of_birth: ['date of birth', 'dob', 'birth date', 'birthdate', 'birthday'],
    gender: ['gender', 'sex'],
    nationality: ['nationality', 'citizenship'],
    notice_period: ['notice period'],
    current_ctc: ['current ctc', 'current salary', 'current compensation'],
    expected_ctc: ['expected ctc', 'expected salary', 'salary expectation', 'expected compensation', 'desired salary'],
    address_line2: ['address line 2', 'apartment', 'apt', 'suite', 'flat number'],
    twitter: ['twitter', 'twitter profile', 'twitter handle', 'x profile'],
    leetcode: ['leetcode', 'leetcode profile'],
};
const FORBIDDEN = [
    'password', 'passwd', 'pwd', 'otp', 'one time', 'cvv', 'cvc', 'security code',
    'card number', 'credit card', 'ssn', 'social security', 'pin', 'verification code',
    'captcha', 'aadhaar', 'aadhar', 'passport number', 'account number', 'iban', 'routing number',
];
// Whole-word match so 'pin' doesn't block "Shipping Address" and 'otp' doesn't
// block "Footprint". Runs against the normalized hint blob (lowercase, single spaces).
const FORBIDDEN_RE = new RegExp(`\\b(?:${FORBIDDEN.map((k) => k.replace(/\s+/g, '\\s+')).join('|')})\\b`);
// Unambiguous keywords still match inside compact names/ids like "newpassword".
const FORBIDDEN_SUBSTRINGS = ['password', 'passwd'];
function normalize(s) {
    if (!s)
        return '';
    return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
const COMMON_PLACEHOLDERS = new Set([
    'your answer',
    'short answer',
    'paragraph answer',
    'select an option',
    'choose',
    'choose an option',
    'answer',
    'optional',
]);
function isCommonPlaceholder(text) {
    return COMMON_PLACEHOLDERS.has(normalize(text));
}
function addTextHint(target, text) {
    if (!text)
        return;
    if (isCommonPlaceholder(text))
        return;
    const candidate = text.trim();
    if (!candidate)
        return;
    const existing = target.label.split('\n').map(normalize);
    if (!existing.includes(normalize(candidate))) {
        target.label += (target.label ? '\n' : '') + candidate;
    }
}
function elementText(node) {
    return (node.innerText || node.textContent || '').trim();
}
function isForbidden(el, hints) {
    if (el.type === 'password')
        return true;
    // Split camelCase ("otpCode", "cardNumber") so whole-word matching sees the parts.
    const raw = [hints.label, hints.ariaLabel, hints.placeholder, hints.name, hints.id].join(' ');
    const blob = normalize(raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
    return FORBIDDEN_RE.test(blob) || FORBIDDEN_SUBSTRINGS.some((k) => blob.includes(k));
}
// Search, filter and jump-to boxes ("Find a repository…", "Filter feed",
// name="q") are page tools, not questions about the user: never fill or learn
// them. Only the field's own attributes are checked, not surrounding headings.
const SEARCH_WORDS = ['search', 'find', 'filter', 'jump', 'lookup', 'q', 'query'];
function isSearchLike(el, hints) {
    if (el.type === 'search')
        return true;
    const role = el.getAttribute('role');
    if (role === 'searchbox' || role === 'combobox')
        return true;
    if (el.closest('[role="search"], search'))
        return true;
    const own = [hints.ariaLabel, hints.placeholder, hints.name, hints.id].join(' ');
    if (normalize(own.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).split(' ').some((w) => SEARCH_WORDS.includes(w)))
        return true;
    // A short visible label like "Search", "Filter by name" or "Find customer".
    const label = normalize(hints.label.split('\n')[0] || '');
    return label.split(' ').length <= 4 && /^(search|filter|find|lookup|look up|quick search|jump to)\b/.test(label);
}
// Other places to type in. A country-code <select> beside a phone box, hidden
// inputs, buttons and option lists don't count.
const OTHER_FIELD_SEL = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]), textarea, [role="textbox"], [contenteditable="true"]';
function holdsOtherFields(container, el) {
    for (const other of Array.from(container.querySelectorAll(OTHER_FIELD_SEL))) {
        if (other !== el && !other.contains(el) && !el.contains(other))
            return true;
    }
    return false;
}
function fieldHints(el) {
    const hints = { label: '', placeholder: '', name: '', id: '', ariaLabel: '' };
    if (el.name)
        hints.name = el.name;
    if (el.id)
        hints.id = el.id;
    if (el.placeholder)
        hints.placeholder = el.placeholder;
    if (el.getAttribute && el.getAttribute('aria-label'))
        hints.ariaLabel = el.getAttribute('aria-label');
    try {
        if (el.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (lbl)
                addTextHint(hints, elementText(lbl));
        }
        const parentLabel = el.closest && el.closest('label');
        if (parentLabel)
            addTextHint(hints, elementText(parentLabel));
        const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
        if (labelledBy) {
            for (const id of labelledBy.split(/\s+/)) {
                const node = document.getElementById(id);
                if (node)
                    addTextHint(hints, elementText(node));
            }
        }
        const describedBy = el.getAttribute && el.getAttribute('aria-describedby');
        if (describedBy) {
            for (const id of describedBy.split(/\s+/)) {
                const node = document.getElementById(id);
                if (node)
                    addTextHint(hints, elementText(node));
            }
        }
        let container = el;
        for (let depth = 0; depth < 5 && container; depth += 1) {
            // A container that holds other fields too (a form row, a whole section)
            // has their labels as well: "Country" next to a LinkedIn box would make
            // the LinkedIn box look like a country. Stop below it.
            if (container !== el && holdsOtherFields(container, el))
                break;
            if (container !== el) {
                if (container.getAttribute('aria-labelledby')) {
                    for (const id of container.getAttribute('aria-labelledby').split(/\s+/)) {
                        const node = document.getElementById(id);
                        if (node)
                            addTextHint(hints, elementText(node));
                    }
                }
                if (container.getAttribute('aria-label')) {
                    addTextHint(hints, container.getAttribute('aria-label'));
                }
            }
            const heading = container.querySelector('[role="heading"], h1, h2, h3, h4, h5, h6, legend, .question-title, .freebirdFormviewerComponentsQuestionBaseTitle, .freebirdFormviewerComponentsQuestionBaseText, .M7eMe');
            if (heading)
                addTextHint(hints, elementText(heading));
            const childTexts = Array.from(container.querySelectorAll('label, legend, [role="heading"], [aria-level], .question-title, .freebirdFormviewerComponentsQuestionBaseTitle, .freebirdFormviewerComponentsQuestionBaseText, .M7eMe'));
            for (const node of childTexts) {
                addTextHint(hints, elementText(node));
            }
            // The nearest labelled container owns this field. Going higher can mix in
            // labels from sibling questions, which is common in Google Forms.
            if (heading || childTexts.length > 0)
                break;
            container = container.parentElement;
        }
    }
    catch {
        // Best-effort label extraction; inaccessible selectors should not block matching.
    }
    return hints;
}
// Aliases too generic to stand on their own. A bare "name" or "experience"
// qualified by a preceding word ("Father's Name", "Describe your experience")
// describes something else, so it only scores as a weak hint below the 0.75 autofill
// threshold. Keep this logic in sync with src/services/autofill/fieldMatcher.ts.
const GENERIC_ALIASES = new Set(['name', 'experience']);
const GENERIC_QUALIFIED_CONFIDENCE = 0.6;
const OWNER_ALIASES = new Set(['company', 'employer', 'organization', 'organisation']);
// Words that mean the field is about someone or something other than the user
// ("Previous Company", "Father's Name", "Emergency contact phone", "Company
// Address"). Unless the alias itself contains the word ("company name"), such a
// match is capped below the 0.75 autofill threshold so it is only suggested.
const OTHER_PARTY_WORDS = [
    'previous', 'former', 'past', 'father', 'mother', 'parent', 'guardian', 'spouse',
    'emergency', 'reference', 'referee', 'referrer', 'manager', 'supervisor', 'nominee',
    'company', 'employer', 'office',
];
function capForOtherParty(token, normalizedAlias, confidence) {
    const tokenWords = token.split(' ');
    const aliasWords = normalizedAlias.split(' ');
    const qualified = OTHER_PARTY_WORDS.some((w) => tokenWords.includes(w) && !aliasWords.includes(w));
    return qualified ? Math.min(confidence, GENERIC_QUALIFIED_CONFIDENCE) : confidence;
}
function escapeRegex(s) {
    return s.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
}
function wordMatchConfidence(token, normalizedAlias) {
    const escapedAlias = escapeRegex(normalizedAlias);
    if (!new RegExp(`\\b${escapedAlias}\\b`, 'i').test(token))
        return 0;
    if (GENERIC_ALIASES.has(normalizedAlias) && new RegExp(`\\S\\s+${escapedAlias}\\b`, 'i').test(token)) {
        return GENERIC_QUALIFIED_CONFIDENCE;
    }
    // "Company Address", "Employer Website": an attribute of the company, not its name.
    if (OWNER_ALIASES.has(normalizedAlias) && new RegExp(`\\b${escapedAlias}\\s+(?!name\\b)\\S`, 'i').test(token)) {
        return GENERIC_QUALIFIED_CONFIDENCE;
    }
    return 0.85;
}
function evaluateRules(inputTokens) {
    let bestMatch = { canonicalField: null, confidence: 0 };
    let bestAliasLength = 0;
    // Higher confidence wins; on a tie the longer (more specific) alias wins.
    const consider = (canonicalField, alias, confidence) => {
        const aliasLength = normalize(alias).length;
        if (confidence > bestMatch.confidence || (confidence === bestMatch.confidence && aliasLength > bestAliasLength)) {
            bestMatch = { canonicalField, confidence };
            bestAliasLength = aliasLength;
        }
    };
    for (const [canonicalField, aliases] of Object.entries(ALIASES)) {
        for (const alias of aliases) {
            const normalizedAlias = normalize(alias);
            for (const token of inputTokens) {
                if (!token)
                    continue;
                // 1. Exact match
                if (token === normalizedAlias) {
                    return { canonicalField, confidence: 0.95 };
                }
                // 2. Whole word match (e.g. "college" in "college name")
                const wordConfidence = wordMatchConfidence(token, normalizedAlias);
                if (wordConfidence > 0)
                    consider(canonicalField, alias, capForOtherParty(token, normalizedAlias, wordConfidence));
                // 3. Substring match fallback, only for reasonably long strings
                if (normalizedAlias.length > 3 && token.length > 3) {
                    if (token.includes(normalizedAlias) || normalizedAlias.includes(token)) {
                        const ratio = Math.min(token.length, normalizedAlias.length) / Math.max(token.length, normalizedAlias.length);
                        let confidence = 0.5 + (ratio * 0.3); // Base 0.5, max 0.8
                        if (GENERIC_ALIASES.has(normalizedAlias))
                            confidence = Math.min(confidence, GENERIC_QUALIFIED_CONFIDENCE);
                        consider(canonicalField, alias, capForOtherParty(token, normalizedAlias, confidence));
                    }
                }
            }
        }
    }
    return bestMatch;
}
function classify(el) {
    const hints = fieldHints(el);
    if (isForbidden(el, hints) || isSearchLike(el, hints)) {
        return { canonicalField: null, confidence: 0 };
    }
    const normalizedSources = {
        labels: hints.label.split('\n').map(normalize).filter(Boolean),
        ariaLabel: normalize(hints.ariaLabel),
        placeholder: normalize(hints.placeholder),
        name: normalize(hints.name),
        id: normalize(hints.id),
    };
    let result = evaluateRules([...normalizedSources.labels, normalizedSources.ariaLabel]);
    if (result.confidence >= 0.5)
        return result;
    result = evaluateRules([normalizedSources.placeholder]);
    if (result.confidence >= 0.5)
        return result;
    result = evaluateRules([normalizedSources.name, normalizedSources.id]);
    if (result.confidence >= 0.5)
        return result;
    return { canonicalField: null, confidence: 0 };
}
// ─── Custom fields ────────────────────────────────────────────────────────────
// Fields with no canonical type are remembered by their label text and only
// refilled where the same (or nearly the same) label appears again.
const CUSTOM_LABEL_MAX = 120;
// One-off or page-specific inputs that should never be remembered by label.
const CUSTOM_SKIP_WORDS = [
    'search', 'query', 'keyword', 'keywords', 'coupon', 'promo', 'voucher', 'message', 'comment',
    'comments', 'feedback', 'subject', 'note', 'notes', 'reply', 'captcha', 'code',
];
function customFieldKey(el) {
    const hints = fieldHints(el);
    if (isForbidden(el, hints) || isSearchLike(el, hints))
        return null;
    const candidates = [
        ...hints.label.split('\n'),
        isCommonPlaceholder(hints.ariaLabel) ? '' : hints.ariaLabel,
        isCommonPlaceholder(hints.placeholder) ? '' : hints.placeholder,
    ];
    const label = candidates.map((s) => s.replace(/\s*\*\s*$/, '').trim()).find(Boolean);
    if (!label || label.length > CUSTOM_LABEL_MAX)
        return null;
    const key = normalize(label).replace(/\s+required$/, '');
    if (key.length < 2 || /^\d+$/.test(key))
        return null;
    if (key.split(' ').some((w) => CUSTOM_SKIP_WORDS.includes(w)))
        return null;
    return { key, label };
}
// Token overlap (Jaccard) between two normalized labels, 0..1.
function labelSimilarity(a, b) {
    const ta = new Set(a.split(' '));
    const tb = new Set(b.split(' '));
    let shared = 0;
    for (const t of ta)
        if (tb.has(t))
            shared += 1;
    return shared / (ta.size + tb.size - shared);
}
// ─── Value checks ─────────────────────────────────────────────────────────────
// A last line of defence against learning (or filling) a value under the wrong
// field: an email that isn't an email, a country that is a URL.
const LOOKS_URL = /^(https?:\/\/|www\.)|\b(linkedin|github|leetcode|twitter|x)\.com\//i;
const LOOKS_EMAIL = /@/;
const PLAIN_TEXT_FIELDS = new Set([
    'full_name', 'first_name', 'last_name', 'city', 'state', 'country', 'nationality', 'gender',
    'university', 'degree', 'company', 'job_title', 'notice_period',
]);
const NAME_FIELDS = new Set(['full_name', 'first_name', 'last_name', 'city', 'state', 'country', 'nationality']);
function plausibleValue(field, raw) {
    const value = String(raw || '').trim();
    if (!value)
        return false;
    const digits = value.replace(/\D/g, '');
    switch (field) {
        case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
        case 'phone': return /^[+()\d\s.-]+$/.test(value) && digits.length >= 7 && digits.length <= 15;
        case 'linkedin': return /linkedin\.com\//i.test(value);
        case 'github': return /github\.com\//i.test(value) || /^[a-z\d-]{1,39}$/i.test(value);
        case 'leetcode': return /leetcode\.com\//i.test(value) || /^[\w-]{2,40}$/.test(value);
        case 'portfolio': return /^\S+\.\S+$/.test(value) && !LOOKS_EMAIL.test(value);
        case 'postal_code': return /^[a-z\d][a-z\d\s-]{1,9}$/i.test(value);
        case 'graduation_year': return /^(19|20)\d\d$/.test(value);
        case 'experience_years': {
            const n = parseFloat(value);
            return /^\d+(\.\d+)?\+?(\s*(years?|yrs?))?$/i.test(value) && n >= 0 && n <= 60;
        }
        case 'cgpa': {
            const n = parseFloat(value);
            return /^\d+(\.\d+)?(\s*\/\s*\d+(\.\d+)?)?%?$/.test(value) && n >= 0 && n <= 100;
        }
        case 'date_of_birth': return /\d/.test(value) && value.length <= 30;
    }
    if (PLAIN_TEXT_FIELDS.has(field) && (LOOKS_URL.test(value) || LOOKS_EMAIL.test(value)))
        return false;
    if (NAME_FIELDS.has(field) && (/\d/.test(value) || value.length > 80))
        return false;
    return value.length <= 500;
}
// Merge rather than replace: autofill, matchScore and tracker add to this object.
window.__SMARTFILL__ = Object.assign(window.__SMARTFILL__ || {}, { classify, isForbidden, fieldHints, customFieldKey, labelSimilarity, plausibleValue, ALIASES });
//# sourceMappingURL=detectFields.js.map