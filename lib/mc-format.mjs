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
