/**
 * Shared Minecraft § color/formatting definitions and multi-line .lang value helpers.
 *
 * Iris loads .lang files via Java Properties semantics:
 *   - `\n` inside a value inserts an actual newline in tooltips.
 *   - A trailing `\` at the end of a physical line continues the value onto the next
 *     indented line in the file (stripping leading indentation on the continuation line).
 *
 * Normalizing multi-line tooltips to `\n\` + physical newline + matching indentation
 * makes tooltips BOTH visually multi-line in source files AND multi-line in Iris!
 */

export const MC_COLORS = [
    { code: '0', name: 'Black',       light: '#1f2328', dark: '#6e7681' },
    { code: '1', name: 'Dark Blue',   light: '#0000aa', dark: '#4d7dff' },
    { code: '2', name: 'Dark Green',  light: '#1a7f37', dark: '#2ea043' },
    { code: '3', name: 'Dark Aqua',   light: '#008b8b', dark: '#2dd4bf' },
    { code: '4', name: 'Dark Red',    light: '#aa0000', dark: '#f85149' },
    { code: '5', name: 'Dark Purple', light: '#8b2fc9', dark: '#c084fc' },
    { code: '6', name: 'Gold',        light: '#b4690e', dark: '#f59e0b' },
    { code: '7', name: 'Gray',        light: '#6e7781', dark: '#adbac7' },
    { code: '8', name: 'Dark Gray',   light: '#57606a', dark: '#768390' },
    { code: '9', name: 'Blue',        light: '#2563eb', dark: '#60a5fa' },
    { code: 'a', name: 'Green',       light: '#2da44e', dark: '#55ff55' },
    { code: 'b', name: 'Aqua',        light: '#0997b3', dark: '#55ffff' },
    { code: 'c', name: 'Red',         light: '#d1242f', dark: '#ff5555' },
    { code: 'd', name: 'Magenta',     light: '#9a4dff', dark: '#ff55ff' },
    { code: 'e', name: 'Yellow',      light: '#b8860b', dark: '#ffff55' },
    { code: 'f', name: 'White',       light: '#424a53', dark: '#ffffff' },
];

export const MC_FORMATS = [
    { code: 'l', name: 'Bold' },
    { code: 'o', name: 'Italic' },
    { code: 'n', name: 'Underline' },
    { code: 'm', name: 'Strike' },
    { code: 'k', name: 'Obfuscated' },
    { code: 'r', name: 'Reset' },
];

const MC_COLOR_SET = new Set(MC_COLORS.map((c) => c.code));
const MC_STYLE_FORMAT_SET = new Set(MC_FORMATS.filter((f) => f.code !== 'r').map((f) => f.code));

/**
 * Analyzes all Minecraft § formatting sequences (§0-§f colors, §k-§o formats, §r reset).
 *
 * Follows Minecraft's real text-rendering semantics:
 *  - A color code (§0-§f) starts a new styled span (in Minecraft, colors reset active formats,
 *    so starting a new color while a span is still open without §r counts as unclosed).
 *  - A format code (§k-§o) opens a span if none is active, or stacks onto the current open span
 *    (e.g. `§c§lText§r` is one balanced span closed by a single `§r`).
 *  - Any `§` not followed by [0-9a-fk-or] (including dangling EOF `§`) is flagged as invalid.
 */
export function analyzeMcFormatting(val) {
    const text = String(val ?? '');
    const colors = [];
    const formats = [];
    const codes = [];
    const invalidCodes = [];
    let active = false;
    let spanCount = 0;
    let resetCount = 0;
    let unclosedSpans = 0;
    let strayResets = 0;

    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '§') continue;
        if (i + 1 >= text.length) {
            invalidCodes.push('§(EOF)');
            continue;
        }
        const ch = text[i + 1].toLowerCase();
        i++;
        if (ch === 'r') {
            resetCount++;
            if (!active) strayResets++;
            else active = false;
        } else if (MC_COLOR_SET.has(ch)) {
            const tag = `§${ch}`;
            colors.push(tag);
            codes.push(tag);
            if (active) unclosedSpans++;
            active = true;
            spanCount++;
        } else if (MC_STYLE_FORMAT_SET.has(ch)) {
            const tag = `§${ch}`;
            formats.push(tag);
            codes.push(tag);
            if (!active) {
                active = true;
                spanCount++;
            }
        } else {
            invalidCodes.push(`§${text[i]}`);
        }
    }
    if (active) unclosedSpans++;

    const balanced = invalidCodes.length === 0 && unclosedSpans === 0 && strayResets === 0;
    return {
        colors,
        formats,
        codes,
        invalidCodes,
        spanCount,
        resetCount,
        unclosedSpans,
        strayResets,
        balanced,
    };
}

/**
 * Validates a translated string's § color and format codes against the authoritative source string.
 * Returns { ok: boolean, expected: string[], errors: string[] }.
 */
export function compareMcFormatting(srcVal, targetVal, sourceLabel = 'en_US.lang') {
    const sInfo = analyzeMcFormatting(srcVal);
    const tInfo = analyzeMcFormatting(targetVal);
    const errors = [];

    if (tInfo.invalidCodes.length > 0) {
        errors.push(`invalid § code(s): [${tInfo.invalidCodes.join(', ')}]`);
    }
    if (tInfo.unclosedSpans > 0 || tInfo.strayResets > 0) {
        errors.push(`unbalanced § tags (${tInfo.spanCount} styled span(s) vs ${tInfo.resetCount} §r)`);
    }
    const sSorted = [...sInfo.codes].sort().join(',');
    const tSorted = [...tInfo.codes].sort().join(',');
    if (sSorted !== tSorted) {
        errors.push(`§ tag mismatch vs ${sourceLabel} (expected [${sSorted || 'none'}], found [${tSorted || 'none'}])`);
    }

    return {
        ok: errors.length === 0,
        expected: sInfo.codes,
        errors,
    };
}

/**
 * Normalizes a multi-line tooltip/text string into canonical single-type Iris .lang format.
 * Single-line strings remain untouched. Multi-line strings (containing real newlines or literal `\n`)
 * are formatted with `\n\` + EOL + continuation indent so they visually wrap cleanly in .lang files
 * while rendering as real line breaks in Iris.
 */
export function encodeLangValue(rawText, indent = '', eol = '\n') {
    if (rawText === undefined || rawText === null) return '';
    const normalized = String(rawText)
        .replace(/\r\n/g, '\n')
        .replace(/\\n\\\n[ \t]*/g, '\n')
        .replace(/\\\n[ \t]*/g, '\n')
        .replace(/\\n/g, '\n')
        .trim();
    if (!normalized.includes('\n')) return normalized;
    const contIndent = `${indent}    `;
    const parts = normalized.split('\n');
    return parts.join(`\\n\\${eol}${contIndent}`);
}

/**
 * Decodes a raw .lang value (possibly containing `\n` or `\` line continuations)
 * into real `\n`-separated text for comfortable multi-line editing in a text editor.
 */
export function decodeLangValue(rawVal) {
    if (rawVal === undefined || rawVal === null) return '';
    return String(rawVal)
        .replace(/\\n\\\r?\n[ \t]*/g, '\n')
        .replace(/\\\r?\n[ \t]*/g, '\n')
        .replace(/\\n/g, '\n');
}

/**
 * Parses a .lang file while properly joining `\` continuation lines.
 * Returns { eol, lines, format, entries: Map<key, { indent, value, rawValue, line, endLine, isTodo }> }.
 */
export function parseLangEntriesMultiline(rawText) {
    const clean = String(rawText || '').replace(/^\uFEFF/, '');
    const eol = clean.includes('\r\n') ? '\r\n' : '\n';
    const lines = clean.split(/\r?\n/);
    let format = null;
    const entries = new Map();
    let prevWasTodo = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const vm = line.match(/^\s*##\s*Language\s+format\s+(v\d+(?:\.\d+)*(?:\.[ib])?)/i);
        if (vm && !format) format = vm[1];
        if (/^\s*#\s*TODO\b/i.test(line)) {
            prevWasTodo = true;
            continue;
        }
        const km = line.match(/^([ \t]*)([A-Za-z0-9_.-]+)\s*=(.*)$/);
        if (km) {
            const indent = km[1];
            const key = km[2];
            let rawVal = km[3].replace(/^ /, '');
            let endIdx = i;
            // Join trailing backslash continuation lines (unescaped `\`)
            while (/(?<!\\)\\[ \t]*$/.test(rawVal) && endIdx + 1 < lines.length) {
                endIdx++;
                const nextPart = lines[endIdx].replace(/^[ \t]+/, '');
                rawVal = rawVal.replace(/\\[ \t]*$/, '') + nextPart;
            }
            entries.set(key, {
                indent,
                value: decodeLangValue(rawVal),
                rawValue: rawVal,
                line: i + 1,
                endLine: endIdx + 1,
                isTodo: prevWasTodo,
            });
            i = endIdx;
            prevWasTodo = false;
        } else if (line.trim() !== '') {
            prevWasTodo = false;
        }
    }
    return { eol, lines, format, entries };
}

/**
 * Replaces or removes a key (including any existing `\` continuation lines) in a lines[] array.
 * Returns { found: boolean, index: number }.
 */
export function replaceLangKeyLines(lines, key, formattedValue, defaultIndent = '') {
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`^([ \\t]*)${esc}\\s*=(.*)$`);
    const idx = lines.findIndex((l) => rx.test(l));
    if (idx === -1) return { found: false, index: -1 };
    const m = lines[idx].match(rx);
    const indent = m ? m[1] : defaultIndent;
    let endIdx = idx;
    while (/(?<!\\)\\[ \t]*$/.test(lines[endIdx]) && endIdx + 1 < lines.length) endIdx++;
    if (formattedValue === null) {
        lines.splice(idx, endIdx - idx + 1);
        return { found: true, index: idx };
    }
    const newLines = `${indent}${key} = ${formattedValue}`.split(/\r?\n/);
    lines.splice(idx, endIdx - idx + 1, ...newLines);
    return { found: true, index: idx };
}
