/**
 * Shared option value generator & properties/lang insertion helpers
 * for tools/menus/create-option.mjs, tools/menus/edit-option.mjs, and tools/dimensions/sync-dim-options.mjs.
 */

const SAFE_MATH_NAMES = new Set([
    'i', 'n', 't',
    'abs', 'ceil', 'floor', 'round', 'pow', 'sqrt', 'cbrt',
    'exp', 'log', 'log2', 'log10', 'min', 'max', 'sin', 'cos', 'tan',
    'PI', 'E',
]);

export function detectEol(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

export function inferDecimals(...rawStrings) {
    let maxD = 0;
    for (const s of rawStrings) {
        if (s === undefined || s === null) continue;
        const m = String(s).trim().match(/\.(\d+)/);
        if (m && m[1].length > maxD) maxD = m[1].length;
    }
    return maxD;
}

export function formatNum(val, decimals) {
    if (!Number.isFinite(val)) throw new Error(`Generated non-finite value: ${val}`);
    const clean = Math.abs(val) < 1e-12 ? 0 : val;
    if (decimals === null || decimals === undefined) {
        const rounded = Number(clean.toFixed(6));
        return String(rounded);
    }
    return clean.toFixed(decimals);
}

/**
 * Generates discrete option value strings from one of:
 *   1. Explicit values (--values "0 1 2")
 *   2. Linear range (--start 0 --end 2 --step 0.05 [--decimals 2])
 *   3. Safe math formula (--formula "pow(2, i)" --count 7 [--start-i 1] [--decimals 0])
 */
export function generateOptionValues({ values, start, end, step, formula, count, startI = 0, decimals }) {
    const dec = decimals !== undefined && decimals !== '' && decimals !== null ? Number(decimals) : null;
    if (dec !== null && (!Number.isInteger(dec) || dec < 0 || dec > 6)) {
        throw new Error('--decimals must be an integer between 0 and 6.');
    }

    if (values !== undefined && String(values).trim() !== '') {
        const list = String(values).trim().split(/[\s,]+/).filter(Boolean);
        if (list.length < 2) throw new Error('--values must contain at least 2 values.');
        return list;
    }

    if (formula !== undefined && String(formula).trim() !== '') {
        const expr = String(formula).trim();
        const cnt = Number(count);
        const sI = Number(startI || 0);
        if (!Number.isInteger(cnt) || cnt < 2 || cnt > 256) {
            throw new Error('--formula requires --count between 2 and 256.');
        }
        if (!Number.isFinite(sI)) throw new Error('Invalid --start-i value.');
        if (/[^0-9A-Za-z_+\-*/%().,?:<>=!&|\s]/.test(expr)) {
            throw new Error(`Unsafe character in --formula: "${expr}"`);
        }
        const ids = expr.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
        for (const id of ids) {
            if (!SAFE_MATH_NAMES.has(id)) {
                throw new Error(`Unsupported identifier "${id}" in --formula. Allowed: i, n, t, pow, sqrt, min, max, round, floor, ceil, abs, exp, log, sin, cos, tan, PI, E.`);
            }
        }
        const fn = new Function(
            'i', 'n', 't',
            'const {abs,ceil,floor,round,pow,sqrt,cbrt,exp,log,log2,log10,min,max,sin,cos,tan,PI,E}=Math; return (' + expr + ');',
        );
        const out = [];
        for (let k = 0; k < cnt; k++) {
            const i = sI + k;
            const t = cnt > 1 ? k / (cnt - 1) : 0;
            const res = Number(fn(i, cnt, t));
            out.push(formatNum(res, dec));
        }
        return out;
    }

    if (start !== undefined && end !== undefined && step !== undefined) {
        const s = Number(start);
        const e = Number(end);
        const st = Number(step);
        if (!Number.isFinite(s) || !Number.isFinite(e) || !Number.isFinite(st) || st === 0) {
            throw new Error('--start, --end, and non-zero --step must be valid numbers.');
        }
        if ((e > s && st < 0) || (e < s && st > 0)) {
            throw new Error('--step sign does not move from --start toward --end.');
        }
        const autoDec = dec !== null ? dec : inferDecimals(start, end, step);
        const steps = Math.floor(Math.abs(e - s) / Math.abs(st) + 1e-9) + 1;
        if (steps < 2 || steps > 256) {
            throw new Error(`Linear range produces ${steps} values (must be between 2 and 256).`);
        }
        const out = [];
        for (let k = 0; k < steps; k++) {
            const v = s + st * k;
            if ((st > 0 && v > e + 1e-9) || (st < 0 && v < e - 1e-9)) break;
            out.push(formatNum(v, autoDec));
        }
        return out;
    }

    return null;
}

export function parseValueLabels(raw) {
    if (!raw || !String(raw).trim()) return [];
    const pairs = [];
    for (const part of String(raw).split(/[;,]+/)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq === -1) throw new Error(`Invalid --value-labels entry "${trimmed}" (use "val=Label,val2=Label2").`);
        pairs.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim()]);
    }
    return pairs;
}

export function checkColorTagBalance(str) {
    if (!str) return null;
    const opens = (str.match(/§[0-9a-f]/gi) || []).length;
    const resets = (str.match(/§r/gi) || []).length;
    if (opens !== resets) {
        return `Unbalanced § color tags (${opens} open vs ${resets} §r reset)`;
    }
    return null;
}

/**
 * Inserts an option token onto a screen in shaders.properties while respecting the 2x8 (16-slot) cap.
 * If the final slot on the screen is `<empty>`, replaces that trailing padding slot cleanly.
 */
export function insertIntoPropsScreen(propsText, screenId, token, eol, force = false) {
    const lines = propsText.split(/\r?\n/);
    const isRoot = !screenId || screenId === 'ROOT';
    const startRx = isRoot ? /^[ \t]*screen\s*=/ : new RegExp(`^[ \\t]*screen\\.${screenId}\\s*=`);
    const sIdx = lines.findIndex((l) => startRx.test(l));
    if (sIdx === -1) {
        throw new Error(`Screen "${isRoot ? 'screen' : 'screen.' + screenId}" not found in shaders/shaders.properties.`);
    }
    let eIdx = sIdx;
    while (eIdx + 1 < lines.length && /\\\s*$/.test(lines[eIdx])) eIdx++;

    const origBlock = lines.slice(sIdx, eIdx + 1).join(eol);
    const eqIdx = origBlock.indexOf('=');
    const lhs = origBlock.slice(0, eqIdx + 1);
    const rhsRaw = origBlock.slice(eqIdx + 1);
    const tokens = rhsRaw.replace(/\\\r?\n/g, ' ').trim().split(/\s+/).filter(Boolean);

    if (tokens.includes(token)) {
        throw new Error(`Option "${token}" is already present on ${isRoot ? 'screen' : 'screen.' + screenId}.`);
    }

    const colsMatch = propsText.match(new RegExp(`^[ \\t]*${isRoot ? 'screen' : 'screen\\.' + screenId}\\.columns\\s*=\\s*(\\d+)`, 'm'));
    const cols = colsMatch ? Number(colsMatch[1]) : 2;
    const maxSlots = cols * 8;

    const nextTokens = [...tokens];
    // Fill trailing <empty> slot cleanly if present (keeps 2-column rows balanced)
    if (nextTokens.length > 0 && nextTokens[nextTokens.length - 1] === '<empty>') {
        nextTokens[nextTokens.length - 1] = token;
    } else {
        nextTokens.push(token);
    }

    if (nextTokens.length > maxSlots && !force) {
        throw new Error(`Adding "${token}" to ${isRoot ? 'screen' : 'screen.' + screenId} exceeds ${cols}x8 (${maxSlots}-slot) Iris menu cap (${nextTokens.length} slots). Pick another screen or pass --force.`);
    }

    const baseIndent = (lines[sIdx].match(/^([ \t]*)/) || ['', ''])[1];
    const rowIndent = baseIndent + '    ';
    const rows = [];
    for (let i = 0; i < nextTokens.length; i += cols) {
        rows.push(rowIndent + nextTokens.slice(i, i + cols).join(' '));
    }
    const rebuilt = `${lhs.trimEnd()} \\${eol}${rows.join(` \\${eol}`)}`;
    return {
        text: propsText.replace(origBlock, rebuilt),
        slotCount: nextTokens.length,
        maxSlots,
    };
}

/**
 * Appends a token to the `sliders = ...` block in shaders.properties.
 * When anchorLinePrefix (e.g. "WORLD0_") is given, appends onto that specific continuation line.
 */
export function appendToSliders(propsText, token, eol, anchorLinePrefix = null) {
    const lines = propsText.split(/\r?\n/);
    const sIdx = lines.findIndex((l) => /^\s*sliders\s*=/.test(l));
    if (sIdx === -1) {
        // Create a new ## Sliders block at EOF if none exists yet
        const sep = propsText.endsWith(eol) ? '' : eol;
        return `${propsText}${sep}${eol}## Sliders${eol}sliders = \\${eol}    ${token}`;
    }
    let eIdx = sIdx;
    while (eIdx + 1 < lines.length && /\\\s*$/.test(lines[eIdx])) eIdx++;

    const sliderBlock = lines.slice(sIdx, eIdx + 1).join(eol);
    if (new RegExp(`\\b${token}\\b`).test(sliderBlock)) return propsText;

    if (anchorLinePrefix) {
        for (let i = sIdx; i <= eIdx; i++) {
            if (new RegExp(`\\b${anchorLinePrefix}[A-Z0-9_]+`).test(lines[i])) {
                const hadCont = /\\\s*$/.test(lines[i]);
                const base = lines[i].replace(/\s*\\\s*$/, '');
                lines[i] = `${base} ${token}${hadCont ? ' \\' : ''}`;
                return lines.join(eol);
            }
        }
    }

    // Append onto the last line of sliders = ...
    const lastLine = lines[eIdx];
    const indent = (lastLine.match(/^([ \t]*)/) || ['', '    '])[1] || '    ';
    if (lastLine.length > 100) {
        lines[eIdx] = `${lastLine.trimEnd()} \\`;
        lines.splice(eIdx + 1, 0, `${indent}${token}`);
    } else {
        lines[eIdx] = `${lastLine.trimEnd()} ${token}`;
    }
    return lines.join(eol);
}

/**
 * Inserts lines for a new option cleanly at the end of a screen's section in en_US.lang.
 */
export function insertIntoLangScreen(langText, screenId, entryLines, eol) {
    const lines = langText.split(/\r?\n/);
    let startIdx = -1;
    let baseIndent = '';
    if (screenId && screenId !== 'ROOT') {
        const rx = new RegExp(`^([ \\t]*)screen\\.${screenId}\\s*=`);
        for (let i = 0; i < lines.length; i++) {
            const m = lines[i].match(rx);
            if (m) {
                startIdx = i;
                baseIndent = m[1] + '    ';
                break;
            }
        }
    }

    if (startIdx === -1) {
        // Fallback: append cleanly at EOF
        const sep = lines[lines.length - 1].trim() === '' ? [] : [''];
        return [...lines, ...sep, ...entryLines].join(eol);
    }

    // Walk forward until the next screen.* header at same or shallower/sibling level
    let insertAt = startIdx + 1;
    let lastNonEmpty = startIdx;
    for (let i = startIdx + 1; i < lines.length; i++) {
        if (/^\s*screen\.[A-Za-z0-9_]+\s*=/.test(lines[i])) {
            break;
        }
        if (lines[i].trim() !== '') {
            lastNonEmpty = i;
            const indM = lines[i].match(/^([ \t]*)(?:option|value|prefix|suffix)\./);
            if (indM) baseIndent = indM[1];
        }
        insertAt = i + 1;
    }
    const targetIdx = lastNonEmpty + 1;
    const formatted = entryLines.map((l) => `${baseIndent}${l}`);
    lines.splice(targetIdx, 0, '', ...formatted);
    return lines.join(eol);
}
