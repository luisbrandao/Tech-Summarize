// Patch engine for Tech-Summarize: parse the model's edit blocks, locate them in the stored summary,
// apply them, and render diffs for review.
//
// Pure module on purpose — no SillyTavern imports and no DOM access — so it can be exercised with
// plain `node` (the extension itself has no test harness).

// --- Edit block parsing ---

const OPEN_SEARCH = /^\s*<{4,}\s*SEARCH\s*$/i;
const DIVIDER = /^\s*={4,}\s*$/;
const CLOSE_REPLACE = /^\s*>{4,}\s*REPLACE\s*$/i;
const OPEN_REWRITE = /^\s*<{4,}\s*REWRITE\s*$/i;
const CLOSE_END = /^\s*>{4,}\s*END\s*$/i;
const NO_CHANGES = /^\s*NO[_ ]CHANGES\.?\s*$/i;

/**
 * @typedef {object} Edit
 * @property {'replace'|'append'|'rewrite'} type
 * @property {string} search Text to find (empty for append/rewrite)
 * @property {string} replace Replacement text (empty = delete)
 */

/**
 * Parse edit blocks out of a model response. Anything outside the blocks (commentary, code fences)
 * is ignored.
 *
 *   <<<<<<< SEARCH        a block with an empty SEARCH appends to the end
 *   old text
 *   =======
 *   new text              empty = delete
 *   >>>>>>> REPLACE
 *
 *   <<<<<<< REWRITE       replaces the whole summary
 *   full text
 *   >>>>>>> END
 *
 *   NO_CHANGES            on a line of its own
 *
 * @param {string} text Model response
 * @returns {{edits: Edit[], errors: string[], noChanges: boolean}}
 */
export function parseEdits(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const edits = [];
    const errors = [];
    let noChanges = false;
    let state = null;
    let buffer = [];
    let search = '';

    const abandon = () => {
        if (state) errors.push('An edit block was not closed before the next one started; it was ignored.');
    };

    for (const line of lines) {
        if (OPEN_SEARCH.test(line)) {
            abandon();
            state = 'search';
            buffer = [];
            continue;
        }
        if (OPEN_REWRITE.test(line)) {
            abandon();
            state = 'rewrite';
            buffer = [];
            continue;
        }
        if (state === 'search' && DIVIDER.test(line)) {
            search = buffer.join('\n');
            state = 'replace';
            buffer = [];
            continue;
        }
        if (state === 'replace' && CLOSE_REPLACE.test(line)) {
            const replace = buffer.join('\n');
            if (search.trim()) edits.push({ type: 'replace', search, replace });
            else if (replace.trim()) edits.push({ type: 'append', search: '', replace });
            state = null;
            continue;
        }
        if (state === 'rewrite' && (CLOSE_END.test(line) || CLOSE_REPLACE.test(line))) {
            edits.push({ type: 'rewrite', search: '', replace: buffer.join('\n') });
            state = null;
            continue;
        }
        if (state) {
            buffer.push(line);
        } else if (NO_CHANGES.test(line)) {
            noChanges = true;
        }
    }

    if (state) errors.push('The last edit block was never closed (the response may have been cut off); it was ignored.');
    return { edits, errors, noChanges };
}

// --- Locating edits in the original text ---

function findAll(haystack, needle) {
    const found = [];
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
        found.push(at);
    }
    return found;
}

const QUOTE_SINGLE = '[\'‘’‛`´]';
const QUOTE_DOUBLE = '["“”„«»]';
const DASHES = '[-‐‑‒–—−]';

/**
 * Regex matching `search` while forgiving the things models get wrong when copying text: whitespace
 * runs (indentation, wrapped lines, trailing spaces) and typographic quotes/dashes.
 */
function tolerantPattern(search) {
    const tokens = search.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const source = tokens.map((token) => Array.from(token).map((ch) => {
        if (/['‘’‛`´]/.test(ch)) return QUOTE_SINGLE;
        if (/["“”„«»]/.test(ch)) return QUOTE_DOUBLE;
        if (/[-‐‑‒–—−]/.test(ch)) return DASHES;
        return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('')).join('\\s+');
    return new RegExp(source, 'gu');
}

/**
 * @typedef {object} ResolvedEdit
 * @property {'replace'|'append'|'rewrite'} type
 * @property {number} start Range start in the original text
 * @property {number} end Range end (exclusive) in the original text
 * @property {string} oldText Text being replaced
 * @property {string} newText Text replacing it
 * @property {boolean} fuzzy True when located by the tolerant matcher rather than verbatim
 */

/**
 * @typedef {object} FailedEdit
 * @property {Edit} edit
 * @property {'not-found'|'ambiguous'|'overlap'} reason
 * @property {number} [count] How many places matched (ambiguous)
 */

/**
 * Resolve edits to non-overlapping ranges of the ORIGINAL text. Resolving every edit against the
 * original (rather than applying them one after another) is what lets the review UI accept or
 * reject each edit independently, and lets a repair turn add edits to the ones already accepted.
 *
 * @param {string} original Text the edits target
 * @param {Edit[]} edits Parsed edits, in the order the model emitted them
 * @param {ResolvedEdit[]} existing Edits already accepted in earlier turns (for overlap checks)
 * @returns {{resolved: ResolvedEdit[], failed: FailedEdit[], rewrite: boolean}} `rewrite` means
 *   the batch replaces the whole text: `resolved` holds that single edit and supersedes `existing`.
 */
export function locateEdits(original, edits, existing = []) {
    const rewrites = edits.filter((e) => e.type === 'rewrite');
    if (rewrites.length) {
        const last = rewrites[rewrites.length - 1];
        const newText = last.replace.trim();
        const resolved = newText === original.trim() ? [] : [{
            type: 'rewrite', start: 0, end: original.length, oldText: original, newText, fuzzy: false,
        }];
        return { resolved, failed: [], rewrite: true };
    }

    const resolved = [];
    const failed = [];
    const taken = existing.slice();

    for (const edit of edits) {
        let candidate = null;

        if (edit.type === 'append') {
            const glue = original && !original.endsWith('\n') ? '\n' : '';
            candidate = {
                type: 'append', start: original.length, end: original.length,
                oldText: '', newText: glue + edit.replace, fuzzy: false,
            };
        } else {
            if (edit.search === edit.replace) continue;
            let start = -1;
            let end = -1;
            let newText = edit.replace;
            let fuzzy = false;

            const exact = findAll(original, edit.search);
            if (exact.length === 1) {
                start = exact[0];
                end = start + edit.search.length;
            } else if (exact.length > 1) {
                failed.push({ edit, reason: 'ambiguous', count: exact.length });
                continue;
            } else {
                const pattern = tolerantPattern(edit.search);
                const matches = pattern ? Array.from(original.matchAll(pattern)) : [];
                if (matches.length !== 1) {
                    failed.push(matches.length
                        ? { edit, reason: 'ambiguous', count: matches.length }
                        : { edit, reason: 'not-found' });
                    continue;
                }
                start = matches[0].index;
                end = start + matches[0][0].length;
                fuzzy = true;
                // The tolerant match covers first-token..last-token only, so the original keeps its
                // own surrounding whitespace; drop the same outer whitespace from the replacement.
                const lead = edit.search.match(/^\s*/)[0];
                const trail = edit.search.match(/\s*$/)[0];
                if (lead && newText.startsWith(lead)) newText = newText.slice(lead.length);
                if (trail && newText.endsWith(trail)) newText = newText.slice(0, newText.length - trail.length);
            }

            // Deleting whole lines: take one line break with them, so no blank line is left behind.
            if (newText === '') {
                const atLineStart = start === 0 || original[start - 1] === '\n';
                const atLineEnd = end === original.length || original[end] === '\n';
                if (atLineStart && atLineEnd) {
                    if (end < original.length) end += 1;
                    else if (start > 0) start -= 1;
                }
            }

            candidate = { type: 'replace', start, end, oldText: original.slice(start, end), newText, fuzzy };
            if (candidate.oldText === candidate.newText) continue;
        }

        if (taken.some((other) => candidate.start < other.end && other.start < candidate.end)) {
            failed.push({ edit, reason: 'overlap' });
            continue;
        }
        taken.push(candidate);
        resolved.push(candidate);
    }

    return { resolved, failed, rewrite: false };
}

/**
 * Apply resolved, non-overlapping edits to the text they were resolved against.
 * @param {string} original
 * @param {ResolvedEdit[]} edits
 * @returns {string}
 */
export function applyEdits(original, edits) {
    // Stable sort keeps the emission order of several appends, which all sit at the same position.
    const ordered = edits.map((edit, order) => ({ edit, order }))
        .sort((a, b) => a.edit.start - b.edit.start || a.order - b.order);
    let result = '';
    let cursor = 0;
    for (const { edit } of ordered) {
        result += original.slice(cursor, edit.start) + edit.newText;
        cursor = edit.end;
    }
    return result + original.slice(cursor);
}

/**
 * Feedback for a repair turn: tells the model which edits failed and why, so it can re-emit them.
 * @param {FailedEdit[]} failed
 * @param {string[]} parseErrors
 * @returns {string}
 */
export function describeFailures(failed, parseErrors = []) {
    const parts = ['Some of your edits could not be applied to the current summary. The summary itself is unchanged.'];
    for (const error of parseErrors) parts.push(`- Format problem: ${error}`);
    failed.forEach((failure, i) => {
        const why = failure.reason === 'not-found'
            ? 'its SEARCH text does not appear in the current summary'
            : failure.reason === 'ambiguous'
                ? `its SEARCH text matches ${failure.count} places; it must match exactly one (add a neighbouring line to make it unique)`
                : 'it overlaps another edit; merge the two into a single block';
        parts.push(`- Failed edit ${i + 1}: ${why}.\n<<<<<<< SEARCH\n${failure.edit.search}\n=======\n${failure.edit.replace}\n>>>>>>> REPLACE`);
    });
    if (!failed.length && !parseErrors.length) {
        parts.push('- No edit blocks were found in your reply.');
    }
    parts.push('Reply with corrected edit blocks for these failed edits ONLY, in the same format. Copy each SEARCH character-for-character from the current summary. Do not repeat edits that were not listed here. If none of them is needed after all, reply with exactly: NO_CHANGES');
    return parts.join('\n\n');
}

// --- Diff ---

const LCS_CELL_LIMIT = 4_000_000;

/**
 * Diff two token sequences. Returns runs of `eq` / `del` / `add`. Common prefix and suffix are
 * peeled off first; if what remains is too large for the LCS table it is reported as one
 * delete-all/add-all change, which is coarse but always correct.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {{type: 'eq'|'del'|'add', value: string}[]}
 */
export function diffSequences(a, b) {
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    let suffix = 0;
    while (suffix < a.length - prefix && suffix < b.length - prefix
        && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

    const out = [];
    for (let i = 0; i < prefix; i++) out.push({ type: 'eq', value: a[i] });

    const n = a.length - prefix - suffix;
    const m = b.length - prefix - suffix;
    if (n && m && (n + 1) * (m + 1) <= LCS_CELL_LIMIT) {
        const width = m + 1;
        const table = new Uint32Array((n + 1) * width);
        for (let i = n - 1; i >= 0; i--) {
            for (let j = m - 1; j >= 0; j--) {
                table[i * width + j] = a[prefix + i] === b[prefix + j]
                    ? table[(i + 1) * width + j + 1] + 1
                    : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
            }
        }
        let i = 0;
        let j = 0;
        while (i < n && j < m) {
            if (a[prefix + i] === b[prefix + j]) {
                out.push({ type: 'eq', value: a[prefix + i] });
                i++;
                j++;
            } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
                out.push({ type: 'del', value: a[prefix + i++] });
            } else {
                out.push({ type: 'add', value: b[prefix + j++] });
            }
        }
        while (i < n) out.push({ type: 'del', value: a[prefix + i++] });
        while (j < m) out.push({ type: 'add', value: b[prefix + j++] });
    } else {
        for (let i = 0; i < n; i++) out.push({ type: 'del', value: a[prefix + i] });
        for (let j = 0; j < m; j++) out.push({ type: 'add', value: b[prefix + j] });
    }

    for (let i = a.length - suffix; i < a.length; i++) out.push({ type: 'eq', value: a[i] });
    return out;
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const splitLines = (text) => (text === '' ? [] : String(text).replace(/\r\n?/g, '\n').split('\n'));
const splitWords = (line) => line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];

/**
 * Word-level highlight for a changed line pair. Falls back to plain escaped text when the two
 * lines share too little for the highlight to mean anything.
 */
function inlineDiff(oldLine, newLine) {
    const ops = diffSequences(splitWords(oldLine), splitWords(newLine));
    const shared = ops.filter((op) => op.type === 'eq' && op.value.trim()).length;
    const total = ops.filter((op) => op.value.trim()).length;
    if (!total || shared / total < 0.25) {
        return { oldHtml: escapeHtml(oldLine), newHtml: escapeHtml(newLine) };
    }
    let oldHtml = '';
    let newHtml = '';
    for (const op of ops) {
        const html = escapeHtml(op.value);
        if (op.type === 'eq') {
            oldHtml += html;
            newHtml += html;
        } else if (op.type === 'del') {
            oldHtml += `<span class="ts_diff_word">${html}</span>`;
        } else {
            newHtml += `<span class="ts_diff_word">${html}</span>`;
        }
    }
    return { oldHtml, newHtml };
}

const row = (kind, prefix, html) =>
    `<div class="ts_diff_line ts_diff_${kind}"><span class="ts_diff_pfx">${prefix}</span><span class="ts_diff_txt">${html || ' '}</span></div>`;

/**
 * Render a unified, line-based diff as HTML (all text escaped). Long unchanged stretches are
 * collapsed to `context` lines around each change.
 * @param {string} oldText
 * @param {string} newText
 * @param {number} context Unchanged lines kept around a change
 * @returns {string} HTML
 */
export function renderDiffHtml(oldText, newText, context = 2) {
    const ops = diffSequences(splitLines(oldText), splitLines(newText));
    if (!ops.some((op) => op.type !== 'eq')) {
        return '<div class="ts_diff"><div class="ts_diff_line ts_diff_skip">No changes</div></div>';
    }

    const rows = [];
    let i = 0;
    while (i < ops.length) {
        if (ops[i].type === 'eq') {
            let end = i;
            while (end < ops.length && ops[end].type === 'eq') end++;
            const run = ops.slice(i, end);
            const head = i === 0 ? 0 : context;
            const tail = end === ops.length ? 0 : context;
            if (run.length > head + tail + 1) {
                run.slice(0, head).forEach((op) => rows.push(row('ctx', ' ', escapeHtml(op.value))));
                const hidden = run.length - head - tail;
                rows.push(`<div class="ts_diff_line ts_diff_skip">⋯ ${hidden} unchanged line${hidden === 1 ? '' : 's'} ⋯</div>`);
                run.slice(run.length - tail).forEach((op) => rows.push(row('ctx', ' ', escapeHtml(op.value))));
            } else {
                run.forEach((op) => rows.push(row('ctx', ' ', escapeHtml(op.value))));
            }
            i = end;
            continue;
        }

        // A change run: every del/add up to the next unchanged line, whatever order they came in.
        const removed = [];
        const added = [];
        while (i < ops.length && ops[i].type !== 'eq') {
            (ops[i].type === 'del' ? removed : added).push(ops[i].value);
            i++;
        }
        const paired = Math.min(removed.length, added.length);
        const oldRows = [];
        const newRows = [];
        for (let k = 0; k < removed.length; k++) {
            if (k < paired) {
                const { oldHtml, newHtml } = inlineDiff(removed[k], added[k]);
                oldRows.push(row('rem', '-', oldHtml));
                newRows.push(row('add', '+', newHtml));
            } else {
                oldRows.push(row('rem', '-', escapeHtml(removed[k])));
            }
        }
        for (let k = paired; k < added.length; k++) newRows.push(row('add', '+', escapeHtml(added[k])));
        rows.push(...oldRows, ...newRows);
    }

    return `<div class="ts_diff">${rows.join('')}</div>`;
}

/**
 * Before/after text for showing one edit on its own: the edit's range widened to whole lines, so a
 * mid-line change is displayed with the rest of its line as context.
 * @param {string} original
 * @param {ResolvedEdit} edit
 * @returns {{oldText: string, newText: string, line: number}} `line` is the 1-based first line
 */
export function editPreview(original, edit) {
    if (edit.type === 'rewrite') {
        return { oldText: original, newText: edit.newText, line: 1 };
    }
    const lineStart = original.lastIndexOf('\n', edit.start - 1) + 1;
    // An edit ending right after a line break already covers whole lines; don't pull in the next one.
    const endsOnBreak = edit.end > edit.start && original[edit.end - 1] === '\n';
    let lineEnd = endsOnBreak ? edit.end : original.indexOf('\n', edit.end);
    if (lineEnd === -1) lineEnd = original.length;
    const strip = (text) => text.replace(/\n$/, '');
    return {
        oldText: strip(original.slice(lineStart, lineEnd)),
        newText: strip(original.slice(lineStart, edit.start) + edit.newText + original.slice(edit.end, lineEnd)),
        line: original.slice(0, edit.start).split('\n').length,
    };
}

// --- Events log structure ---

// A day heading is a line that is bold from end to end ("**2022-05-01 (Monday)**") or a markdown
// heading ("## Day 3").
const DAY_HEADING = /^[ \t]*(?:\*\*[^*\n]+\*\*|#{1,4}[ \t]+\S.*?)[ \t]*$/gm;

/**
 * Split an events log into its days. Each day is the text under one heading, up to the next
 * heading (or a closing tag / the end of the log), with surrounding blank lines left outside the
 * range so replacing a day's body keeps the log's spacing.
 * @param {string} text Events log
 * @returns {{heading: string, start: number, end: number, body: string}[]} `start`/`end` delimit
 *   the day's body in `text`
 */
export function splitLogDays(text) {
    const source = String(text ?? '');
    const headings = Array.from(source.matchAll(DAY_HEADING));
    const closing = source.search(/\n[ \t]*<\/[A-Za-z_][\w-]*>\s*$/);
    const limit = closing === -1 ? source.length : closing;

    return headings.map((match, i) => {
        let start = match.index + match[0].length;
        let end = i + 1 < headings.length ? headings[i + 1].index : limit;
        if (end < start) end = start;
        while (start < end && /\s/.test(source[start])) start++;
        while (end > start && /\s/.test(source[end - 1])) end--;
        return { heading: match[0].trim().replace(/^\*\*|\*\*$/g, '').replace(/^#+\s*/, ''), start, end, body: source.slice(start, end) };
    });
}
