#!/usr/bin/env node
/**
 * Shader Developer Toolkit — Option & Value Editor (tools/menus/edit-option.mjs)
 *
 * Inspects and atomically edits any existing shader option across:
 *   1. Its GLSL declaration (default value, toggle state, and discrete [v1 v2 ...] value list)
 *   2. shaders/shaders.properties (sliders = ... toggle + profile reference warning check)
 *   3. shaders/lang/en_US.lang (option label, comment, prefix, suffix, value.<OPT>.<V> labels)
 *
 * Supports syncing shared value lists / slider state across all dimensions (--sync-dims)
 * for per-dimension WORLD<tag>_<SUFFIX> options while preserving each dimension's own default.
 *
 * Safe dry-run by default! Pass --apply to write files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, loadPackConfig } from '../lib/pack-config.mjs';
import {
    detectEol,
    generateOptionValues,
    parseValueLabels,
    checkColorTagBalance,
    appendToSliders,
} from '../lib/option-utils.mjs';
import {
    parseLangEntriesMultiline,
    encodeLangValue,
    replaceLangKeyLines,
} from '../lib/mc-format.mjs';

function walkGlsl(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkGlsl(full, out);
        else if (/\.glsl$/i.test(e.name)) out.push(full);
    }
    return out;
}

function escapeRx(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findOptionDeclarationInFile(filePath, optName) {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const defRx = new RegExp(`^([ \\t]*)(\\/\\/[ \\t]*)?#define[ \\t]+${escapeRx(optName)}(?:[ \\t]+([^\\s/]+))?(.*)$`);
    const constRx = new RegExp(`^([ \\t]*)const[ \\t]+(int|float|bool)[ \\t]+${escapeRx(optName)}[ \\t]*=[ \\t]*([^;]+);(.*)$`);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const dm = line.match(defRx);
        if (dm) {
            const [, indent, commentPref, valTok, tail] = dm;
            const rangeM = tail.match(/\[([^\]]+)\]/);
            const values = rangeM ? rangeM[1].trim().split(/\s+/).filter(Boolean) : null;
            const isToggle = valTok === undefined;
            const isCommented = Boolean(commentPref);
            if (isToggle && !tail.includes('//')) continue;
            const desc = tail
                .replace(/\[[^\]]+\]/, '')
                .replace(/^\s*\/\/\s*/, '')
                .trim();
            return {
                filePath,
                lineIndex: i,
                lineNumber: i + 1,
                rawLine: line,
                indent,
                kind: isToggle ? 'toggle' : 'define',
                constType: null,
                defaultValue: isToggle ? (isCommented ? 'false' : 'true') : valTok,
                values: isToggle ? ['false', 'true'] : values,
                glslDesc: desc,
            };
        }
        const cm = line.match(constRx);
        if (cm) {
            const [, indent, ctype, valTok, tail] = cm;
            const rangeM = tail.match(/\[([^\]]+)\]/);
            const values = rangeM ? rangeM[1].trim().split(/\s+/).filter(Boolean) : null;
            const desc = tail
                .replace(/\[[^\]]+\]/, '')
                .replace(/^\s*\/\/\s*/, '')
                .trim();
            return {
                filePath,
                lineIndex: i,
                lineNumber: i + 1,
                rawLine: line,
                indent,
                kind: 'const',
                constType: ctype,
                defaultValue: valTok.trim(),
                values: values || (ctype === 'bool' ? ['false', 'true'] : null),
                glslDesc: desc,
            };
        }
    }
    return null;
}

export function inspectOption(rootDir, optName, cliFlags = {}) {
    const cfg = loadPackConfig(rootDir, cliFlags);
    const SHADERS = cfg.shadersDir;

    // Candidate GLSL files (prioritize settings.glsl, then lib/, world*/world.glsl, main/)
    const candidates = [];
    const settingsPath = path.join(SHADERS, 'lib', 'settings.glsl');
    if (fs.existsSync(settingsPath)) candidates.push(settingsPath);
    for (const w of cfg.worldDirs) {
        const wg = path.join(SHADERS, w, 'world.glsl');
        if (fs.existsSync(wg)) candidates.push(wg);
    }
    for (const f of walkGlsl(path.join(SHADERS, 'lib'))) {
        if (f !== settingsPath) candidates.push(f);
    }
    for (const f of walkGlsl(path.join(SHADERS, 'main'))) {
        candidates.push(f);
    }

    let decl = null;
    for (const f of candidates) {
        decl = findOptionDeclarationInFile(f, optName);
        if (decl) break;
    }
    if (!decl) return null;

    const relFile = path.relative(rootDir, decl.filePath).replace(/\\/g, '/');

    // Check if per-dimension WORLD<tag>_<SUFFIX> option
    const dimM = optName.match(/^(WORLDn?\d+)_([A-Z0-9_]+)$/);
    const isDimOption = Boolean(dimM);
    const dimPrefix = dimM ? dimM[1] : null;
    const dimSuffix = dimM ? dimM[2] : null;

    // Inspect shaders.properties (sliders + profile references)
    const propsPath = path.join(SHADERS, 'shaders.properties');
    let isSlider = false;
    const profileRefs = [];
    if (fs.existsSync(propsPath)) {
        const propsRaw = fs.readFileSync(propsPath, 'utf8');
        const unwrapped = propsRaw.replace(/\\\r?\n/g, ' ');
        for (const sm of unwrapped.matchAll(/^\s*sliders\s*=\s*(.+)$/gm)) {
            const toks = sm[1].trim().split(/\s+/);
            if (toks.includes(optName)) isSlider = true;
        }
        const optRx = new RegExp(`(?<![A-Za-z0-9_.])(!?)${escapeRx(optName)}(?::([^\\s\\\\]+))?(?![A-Za-z0-9_])`);
        for (const pm of unwrapped.matchAll(/^\s*profile\.([A-Za-z0-9_]+)\s*=\s*(.+)$/gm)) {
            const [, profName, rhs] = pm;
            const om = rhs.match(optRx);
            if (om) {
                profileRefs.push({
                    profile: profName,
                    value: om[2] !== undefined ? om[2] : (om[1] === '!' ? 'false' : 'true'),
                });
            }
        }
    }

    // Inspect en_US.lang
    const langPath = path.join(SHADERS, 'lang', 'en_US.lang');
    let label = '';
    let comment = '';
    let prefix = '';
    let suffix = '';
    const valueLabels = [];
    if (fs.existsSync(langPath)) {
        const parsedLang = parseLangEntriesMultiline(fs.readFileSync(langPath, 'utf8'));
        const valPref = `value.${optName}.`;
        for (const [k, entry] of parsedLang.entries) {
            const v = entry.value;
            if (k === `option.${optName}`) label = v;
            else if (k === `option.${optName}.comment`) comment = v;
            else if (k === `prefix.${optName}`) prefix = v;
            else if (k === `suffix.${optName}`) suffix = v;
            else if (k.startsWith(valPref)) valueLabels.push([k.slice(valPref.length), v]);
        }
    }

    return {
        name: optName,
        file: relFile,
        filePath: decl.filePath,
        line: decl.lineNumber,
        lineIndex: decl.lineIndex,
        indent: decl.indent,
        kind: decl.kind,
        constType: decl.constType,
        defaultValue: decl.defaultValue,
        values: decl.values,
        glslDesc: decl.glslDesc,
        isSlider,
        isDimOption,
        dimPrefix,
        dimSuffix,
        profileRefs,
        label,
        comment,
        prefix,
        suffix,
        valueLabels,
    };
}

function buildUpdatedGlslLine(decl, nextDefault, nextValues) {
    const descPart = decl.glslDesc ? ` ${decl.glslDesc}` : '';
    if (decl.kind === 'toggle') {
        const isOn = String(nextDefault).toLowerCase() !== 'false' && String(nextDefault) !== '0';
        const cmt = descPart ? ` //${descPart}` : ' //';
        return `${decl.indent}${isOn ? '' : '// '}#define ${decl.optName}${cmt}`;
    }
    const rangeStr = nextValues && nextValues.length > 0 ? ` [${nextValues.join(' ')}]` : '';
    const cmt = (descPart || rangeStr) ? ` //${descPart}${rangeStr}` : '';
    if (decl.kind === 'const') {
        return `${decl.indent}const ${decl.constType} ${decl.optName} = ${nextDefault};${cmt}`;
    }
    return `${decl.indent}#define ${decl.optName} ${nextDefault}${cmt}`;
}

function removeFromSliders(propsText, token, eol) {
    const lines = propsText.split(/\r?\n/);
    const sIdx = lines.findIndex((l) => /^\s*sliders\s*=/.test(l));
    if (sIdx === -1) return propsText;
    let eIdx = sIdx;
    while (eIdx + 1 < lines.length && /\\\s*$/.test(lines[eIdx])) eIdx++;

    const rx = new RegExp(`(?<![A-Za-z0-9_])${escapeRx(token)}(?![A-Za-z0-9_])`, 'g');
    let changed = false;
    for (let i = sIdx; i <= eIdx; i++) {
        if (!rx.test(lines[i])) continue;
        changed = true;
        const hadCont = /\\\s*$/.test(lines[i]);
        const ind = (lines[i].match(/^([ \t]*)/) || ['', ''])[1];
        const body = lines[i].replace(/\s*\\\s*$/, '').replace(rx, '').replace(/[ \t]{2,}/g, ' ').trim();
        if (!body || body === 'sliders =') {
            lines[i] = body === 'sliders =' ? `${ind}sliders =${hadCont ? ' \\' : ''}` : null;
        } else {
            lines[i] = `${ind}${body}${hadCont ? ' \\' : ''}`;
        }
    }
    if (!changed) return propsText;
    const filtered = lines.filter((l) => l !== null);
    // Clean dangling trailing backslash if last slider line was removed
    const newS = filtered.findIndex((l) => /^\s*sliders\s*=/.test(l));
    if (newS !== -1) {
        let newE = newS;
        while (newE + 1 < filtered.length && /\\\s*$/.test(filtered[newE])) newE++;
        if (newE < filtered.length && filtered[newE].trim() === '') {
            filtered[newE - 1] = filtered[newE - 1].replace(/\s*\\\s*$/, '');
        }
    }
    return filtered.join(eol);
}

function updateLangEntries(langText, optName, updates, eol) {
    const lines = langText.split(/\r?\n/);
    const anchorRx = new RegExp(`^([ \\t]*)option\\.${escapeRx(optName)}\\s*=`);
    let anchorIdx = lines.findIndex((l) => anchorRx.test(l));
    let indent = anchorIdx >= 0 ? (lines[anchorIdx].match(anchorRx)?.[1] || '') : '';

    const setOrInsertKey = (key, val) => {
        if (val === null) {
            replaceLangKeyLines(lines, key, null, indent);
            return;
        }
        const kRx = new RegExp(`^([ \\t]*)${escapeRx(key)}\\s*=.*$`);
        const existingIdx = lines.findIndex((l) => kRx.test(l));
        const useIndent = existingIdx >= 0 ? (lines[existingIdx].match(kRx)?.[1] || indent) : indent;
        const formatted = encodeLangValue(val, useIndent, eol);
        const rep = replaceLangKeyLines(lines, key, formatted, useIndent);
        if (rep.found) return;
        anchorIdx = lines.findIndex((l) => anchorRx.test(l));
        const newLines = `${indent}${key} = ${formatted}`.split(/\r?\n/);
        if (anchorIdx === -1) {
            lines.push(...newLines);
        } else {
            let ins = anchorIdx + 1;
            const famRx = new RegExp(`^\\s*(?:option|value|prefix|suffix)\\.${escapeRx(optName)}(?:\\.|\\s*=)`);
            while (ins < lines.length && (famRx.test(lines[ins]) || (ins > anchorIdx && /(?<!\\)\\[ \t]*$/.test(lines[ins - 1])))) ins++;
            lines.splice(ins, 0, ...newLines);
        }
    };

    if (updates.label !== undefined) setOrInsertKey(`option.${optName}`, updates.label);
    if (updates.comment !== undefined) setOrInsertKey(`option.${optName}.comment`, updates.comment === '' ? null : updates.comment);
    if (updates.prefix !== undefined) setOrInsertKey(`prefix.${optName}`, updates.prefix === '' ? null : updates.prefix);
    if (updates.suffix !== undefined) setOrInsertKey(`suffix.${optName}`, updates.suffix === '' ? null : updates.suffix);

    if (updates.valueLabels !== undefined) {
        // Replace existing value.<optName>.* entries cleanly
        const valKeyRx = new RegExp(`^\\s*value\\.${escapeRx(optName)}\\.`);
        for (let i = lines.length - 1; i >= 0; i--) {
            if (valKeyRx.test(lines[i])) lines.splice(i, 1);
        }
        for (const [vKey, vLbl] of updates.valueLabels) {
            setOrInsertKey(`value.${optName}.${vKey}`, vLbl);
        }
    }

    return lines.join(eol).replace(/[\r\n]+$/, '');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    const { flags, positional } = parseArgs(process.argv.slice(2));
    const optName = flags.inspect || positional[0];

    if (!optName || flags.help || flags.h) {
        console.log(`Usage:
  node tools/menus/edit-option.mjs --inspect <OPTION> [--json]
  node tools/menus/edit-option.mjs <OPTION> [edit options] [--apply]

Edit Options (all optional — only passed fields are changed):
  --default <val>          New default value (true/false for toggles, or a value in the list)
  --values "v1 v2 ..."     Replace allowed value list explicitly
  --start A --end B --step S [--decimals D]  Replace value list with linear range
  --formula "<expr>" --count N [--start-i K] [--decimals D]  Replace value list with math formula
  --slider <true|false>    Add or remove option from shaders.properties sliders
  --label "<Name>"         Update option.<OPT> display label in en_US.lang
  --comment "<Text>"       Update option.<OPT>.comment tooltip ("" to remove; checks § balance)
  --prefix "<Text>"        Update prefix.<OPT> ("" to remove)
  --suffix "<Text>"        Update suffix.<OPT> ("" to remove)
  --value-labels "0=Off,1=On"  Replace value.<OPT>.* labels in en_US.lang ("" to clear)
  --rename <NEW_OPT>       Atomically rename option ID across all GLSL, shaders.properties, and shaders/lang/*.lang
  --sync-dims              For WORLD<tag>_<SUFFIX>: sync value list, slider, labels, & rename across all dims
  --force                  Allow default outside value list
  --apply                  Write changes to disk (omit for safe dry-run)`);
        process.exit(optName ? 0 : 1);
    }

    const ROOT = process.cwd();
    const info = inspectOption(ROOT, optName, flags);
    if (!info) {
        console.error(`[ERROR] Option "${optName}" not found in shaders/lib/, shaders/main/, or shaders/world*/world.glsl.`);
        process.exit(1);
    }

    if (flags.inspect || flags.json) {
        if (flags.json) {
            console.log(JSON.stringify(info, null, 2));
        } else {
            console.log(`Option         : ${info.name} (${info.kind}${info.constType ? ' ' + info.constType : ''})`);
            console.log(`Declaration    : ${info.file}:${info.line}`);
            console.log(`Default        : ${info.defaultValue}`);
            console.log(`Values (${info.values ? info.values.length : 0})    : ${info.values ? '[' + info.values.join(' ') + ']' : '(none)'}`);
            console.log(`Slider         : ${info.isSlider ? 'Yes' : 'No'}`);
            if (info.isDimOption) console.log(`Dimension Opt  : prefix=${info.dimPrefix}, suffix=${info.dimSuffix}`);
            if (info.profileRefs.length) console.log(`Profile Refs   : ${info.profileRefs.map((p) => `${p.profile}:${p.value}`).join(', ')}`);
            console.log(`en_US Label    : ${info.label || '(missing)'}`);
            if (info.comment) console.log(`en_US Comment  : ${info.comment}`);
            if (info.prefix || info.suffix) console.log(`Prefix/Suffix  : prefix="${info.prefix}" suffix="${info.suffix}"`);
            if (info.valueLabels.length) console.log(`Value Labels   : ${info.valueLabels.map(([k, v]) => `${k}=${v}`).join(', ')}`);
        }
        process.exit(0);
    }

    const cfg = loadPackConfig(ROOT, flags);
    const apply = Boolean(flags.apply);
    const force = Boolean(flags.force);
    const syncDims = Boolean(flags['sync-dims']) && info.isDimOption;

    // 1. Resolve new value list (if any generator flag provided)
    const hasValGen = flags.values !== undefined || flags.start !== undefined || flags.formula !== undefined;
    let nextValues = info.values;
    if (hasValGen) {
        if (info.kind === 'toggle') {
            console.error(`[GUARD] "${optName}" is a boolean #define toggle — cannot assign a discrete value list.`);
            process.exit(1);
        }
        try {
            nextValues = generateOptionValues({
                values: flags.values,
                start: flags.start,
                end: flags.end,
                step: flags.step,
                formula: flags.formula,
                count: flags.count,
                startI: flags['start-i'],
                decimals: flags.decimals,
            });
        } catch (e) {
            console.error(`[ERROR] ${e.message}`);
            process.exit(1);
        }
    }

    // 2. Resolve new default value
    const nextDefault = flags.default !== undefined ? String(flags.default).trim() : info.defaultValue;
    if (info.kind === 'toggle') {
        const low = nextDefault.toLowerCase();
        if (!['true', 'false', '1', '0'].includes(low)) {
            console.error(`[ERROR] Toggle --default must be true or false (got "${nextDefault}").`);
            process.exit(1);
        }
    } else if (nextValues && nextValues.length > 0 && !nextValues.includes(nextDefault) && !force) {
        console.error(`[GUARD] Default value "${nextDefault}" is not in the allowed values list [${nextValues.slice(0, 8).join(' ')}${nextValues.length > 8 ? ' ...' : ''}]. Update --default or pass --force.`);
        process.exit(1);
    }

    // 3. Validate comment color tags & value labels
    if (flags.comment !== undefined) {
        const cErr = checkColorTagBalance(String(flags.comment));
        if (cErr) {
            console.error(`[GUARD] Invalid --comment: ${cErr}`);
            process.exit(1);
        }
    }
    let parsedVLabels;
    if (flags['value-labels'] !== undefined) {
        try {
            parsedVLabels = String(flags['value-labels']).trim() === '' ? [] : parseValueLabels(flags['value-labels']);
        } catch (e) {
            console.error(`[ERROR] ${e.message}`);
            process.exit(1);
        }
    }

    // 4. Validate optional --rename <NEW_OPT>
    const renameRaw = flags.rename !== undefined ? String(flags.rename).trim() : '';
    let isRename = false;
    let renameNewName = optName;
    let renameNewSuffix = info.dimSuffix;
    if (renameRaw && renameRaw !== optName) {
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(renameRaw)) {
            console.error(`[GUARD] Invalid --rename identifier "${renameRaw}". Use letters, digits, and underscores (starting with a letter).`);
            process.exit(1);
        }
        if (syncDims && info.isDimOption) {
            const mNew = renameRaw.match(/^WORLDn?\d+_([A-Z0-9_]+)$/);
            renameNewSuffix = mNew ? mNew[1] : renameRaw.replace(/^WORLD_/, '');
            if (renameNewSuffix === info.dimSuffix) {
                console.error(`[GUARD] New dimension option suffix "${renameNewSuffix}" matches current suffix.`);
                process.exit(1);
            }
            renameNewName = `${info.dimPrefix}_${renameNewSuffix}`;
            if (inspectOption(ROOT, renameNewName, flags)) {
                console.error(`[GUARD] Collision: option "${renameNewName}" already exists in GLSL.`);
                process.exit(1);
            }
        } else {
            renameNewName = renameRaw;
            if (inspectOption(ROOT, renameNewName, flags)) {
                console.error(`[GUARD] Collision: option "${renameNewName}" already exists in GLSL.`);
                process.exit(1);
            }
        }
        isRename = true;
    }

    // 5. Warn if profile.* in shaders.properties references a value removed from nextValues
    const warnings = [];
    if (hasValGen && nextValues && info.profileRefs.length > 0) {
        for (const pr of info.profileRefs) {
            if (!nextValues.includes(pr.value)) {
                warnings.push(`profile.${pr.profile} sets ${optName}:${pr.value}, which is not in the new value list!`);
            }
        }
    }

    // 6. Stage all writes in a map so value edits + --rename compose cleanly
    const stagedFiles = new Map(); // absPath -> { orig, content, notes: [] }
    const readStaged = (absPath) => {
        if (stagedFiles.has(absPath)) return stagedFiles.get(absPath).content;
        return fs.readFileSync(absPath, 'utf8');
    };
    const stageWrite = (absPath, nextContent, note) => {
        const orig = stagedFiles.has(absPath) ? stagedFiles.get(absPath).orig : fs.readFileSync(absPath, 'utf8');
        if (!stagedFiles.has(absPath)) stagedFiles.set(absPath, { orig, content: nextContent, notes: [note] });
        else {
            const rec = stagedFiles.get(absPath);
            rec.content = nextContent;
            rec.notes.push(note);
        }
    };

    const targetTargets = [];
    if (syncDims) {
        for (const w of cfg.worldDirs) {
            const wg = path.join(cfg.shadersDir, w, 'world.glsl');
            if (!fs.existsSync(wg)) continue;
            const rawW = fs.readFileSync(wg, 'utf8');
            const pm = rawW.match(/^\s*#define\s+WORLD_PREFIX\s+(WORLDn?\d+)\b/m);
            if (!pm) continue;
            const wOpt = `${pm[1]}_${info.dimSuffix}`;
            const wDecl = findOptionDeclarationInFile(wg, wOpt);
            if (!wDecl) continue;
            const useDef = wOpt === optName ? nextDefault : wDecl.defaultValue;
            if (hasValGen && nextValues && !nextValues.includes(useDef)) {
                warnings.push(`${path.relative(ROOT, wg).replace(/\\/g, '/')}: ${wOpt} keeps default "${useDef}", which is outside the new value list!`);
            }
            targetTargets.push({ optName: wOpt, prefix: pm[1], decl: { ...wDecl, optName: wOpt }, defVal: useDef, vals: nextValues });
        }
    } else {
        targetTargets.push({
            optName,
            prefix: info.dimPrefix,
            decl: { ...findOptionDeclarationInFile(info.filePath, optName), optName },
            defVal: nextDefault,
            vals: nextValues,
        });
    }

    for (const t of targetTargets) {
        const raw = readStaged(t.decl.filePath);
        const eol = detectEol(raw);
        const lines = raw.split(/\r?\n/);
        const newLine = buildUpdatedGlslLine(t.decl, t.defVal, t.vals);
        if (lines[t.decl.lineIndex] !== newLine) {
            lines[t.decl.lineIndex] = newLine;
            stageWrite(
                t.decl.filePath,
                lines.join(eol),
                `${t.optName}: ${t.decl.defaultValue} -> ${t.defVal}` + (hasValGen ? ` (${t.vals.length} values)` : ''),
            );
        }
    }

    // 7. Update shaders.properties sliders if --slider passed
    const propsPath = path.join(cfg.shadersDir, 'shaders.properties');
    if (flags.slider !== undefined && fs.existsSync(propsPath)) {
        const wantSlider = String(flags.slider).toLowerCase() !== 'false' && String(flags.slider) !== '0';
        const propsRaw = readStaged(propsPath);
        const propsEol = detectEol(propsRaw);
        let nextProps = propsRaw;
        const sliderTargets = syncDims ? targetTargets.map((t) => t.optName) : [optName];
        for (const tok of sliderTargets) {
            if (wantSlider) {
                const pref = syncDims ? `${tok.split('_')[0]}_` : null;
                nextProps = appendToSliders(nextProps, tok, propsEol, pref);
            } else {
                nextProps = removeFromSliders(nextProps, tok, propsEol);
            }
        }
        if (nextProps !== propsRaw) {
            stageWrite(propsPath, nextProps, `sliders: ${wantSlider ? 'add' : 'remove'} ${sliderTargets.length} token(s)`);
        }
    }

    // 8. Update en_US.lang if any text/label flags passed
    const hasLangEdits = flags.label !== undefined || flags.comment !== undefined || flags.prefix !== undefined || flags.suffix !== undefined || parsedVLabels !== undefined;
    const langPath = path.join(cfg.shadersDir, 'lang', 'en_US.lang');
    if (hasLangEdits && fs.existsSync(langPath)) {
        const langRaw = readStaged(langPath);
        const langEol = detectEol(langRaw);
        let nextLang = langRaw;
        nextLang = updateLangEntries(nextLang, optName, {
            label: flags.label !== undefined ? String(flags.label).trim() : undefined,
            comment: flags.comment !== undefined ? String(flags.comment).trim() : undefined,
            prefix: flags.prefix !== undefined ? String(flags.prefix) : undefined,
            suffix: flags.suffix !== undefined ? String(flags.suffix) : undefined,
            valueLabels: parsedVLabels,
        }, langEol);
        if (syncDims) {
            for (const t of targetTargets) {
                if (t.optName === optName) continue;
                nextLang = updateLangEntries(nextLang, t.optName, {
                    label: flags.label !== undefined ? String(flags.label).trim() : undefined,
                    prefix: flags.prefix !== undefined ? String(flags.prefix) : undefined,
                    suffix: flags.suffix !== undefined ? String(flags.suffix) : undefined,
                    valueLabels: parsedVLabels,
                }, langEol);
            }
        }
        if (nextLang !== langRaw) {
            stageWrite(langPath, nextLang, `en_US.lang updated (${syncDims ? targetTargets.length + ' dim(s)' : optName})`);
        }
    }

    // 9. Atomic --rename pass across all GLSL files, shaders.properties, and all shaders/lang/*.lang
    if (isRename) {
        const renamePairs = syncDims
            ? [
                ...targetTargets.map((t) => [t.optName, `${t.prefix}_${renameNewSuffix}`]),
                [`WORLD_${info.dimSuffix}`, `WORLD_${renameNewSuffix}`],
            ]
            : [[optName, renameNewName]];

        // 9a. All shader source files under shaders/
        const allShaderFiles = [];
        function walkAllShaders(dir) {
            if (!fs.existsSync(dir)) return;
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, e.name);
                if (e.isDirectory()) walkAllShaders(full);
                else if (/\.(glsl|vsh|fsh|gsh|csh|tcs|tes|vert|frag|comp)$/i.test(e.name)) allShaderFiles.push(full);
            }
        }
        walkAllShaders(cfg.shadersDir);
        for (const sf of allShaderFiles) {
            const cur = readStaged(sf);
            let next = cur;
            for (const [o, n] of renamePairs) {
                next = next.replace(new RegExp(`\\b${escapeRx(o)}\\b`, 'g'), n);
            }
            if (syncDims && sf.endsWith('worldResolver.glsl')) {
                next = next.replace(new RegExp(`W_SYM\\(_${escapeRx(info.dimSuffix)}\\)`, 'g'), `W_SYM(_${renameNewSuffix})`);
            }
            if (next !== cur) stageWrite(sf, next, `rename GLSL -> ${syncDims ? renameNewSuffix : renameNewName}`);
        }

        // 9b. shaders.properties
        if (fs.existsSync(propsPath)) {
            const cur = readStaged(propsPath);
            let next = cur;
            for (const [o, n] of renamePairs) {
                next = next.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRx(o)}(?![A-Za-z0-9_])`, 'g'), n);
            }
            if (next !== cur) stageWrite(propsPath, next, `rename properties -> ${syncDims ? renameNewSuffix : renameNewName}`);
        }

        // 9c. All shaders/lang/*.lang files (preserves all community translations!)
        const langDir = path.join(cfg.shadersDir, 'lang');
        if (fs.existsSync(langDir)) {
            const langFiles = fs.readdirSync(langDir).filter((f) => f.endsWith('.lang')).sort();
            for (const lf of langFiles) {
                const full = path.join(langDir, lf);
                const cur = readStaged(full);
                let next = cur;
                for (const [o, n] of renamePairs) {
                    next = next.replace(
                        new RegExp(`^([ \\t]*(?:#[ \\t]*)?(?:option|value|prefix|suffix)\\.)${escapeRx(o)}(\\.|\\s*=)`, 'gm'),
                        `$1${n}$2`,
                    );
                }
                if (next !== cur) stageWrite(full, next, `rename lang keys -> ${syncDims ? renameNewSuffix : renameNewName}`);
            }
        }
    }

    const plannedWrites = [...stagedFiles.entries()]
        .filter(([, rec]) => rec.content !== rec.orig)
        .map(([file, rec]) => ({
            file,
            rel: path.relative(ROOT, file).replace(/\\/g, '/'),
            desc: rec.notes.join('; '),
            content: rec.content,
        }));

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Edit Option: ${optName}${isRename ? ` -> ${renameNewName}` : ''}${syncDims ? ` (syncing ${targetTargets.length} dims)` : ''}`);
    console.log(`  Declaration : ${info.file}:${info.line} (${info.kind})`);
    console.log(`  Default     : ${info.defaultValue} -> ${nextDefault}`);
    if (hasValGen) console.log(`  Values      : ${info.values ? info.values.length : 0} -> ${nextValues.length} [${nextValues.slice(0, 6).join(' ')}${nextValues.length > 6 ? ' ... ' + nextValues[nextValues.length - 1] : ''}]`);
    if (flags.slider !== undefined) console.log(`  Slider      : ${info.isSlider} -> ${String(flags.slider).toLowerCase() !== 'false' && String(flags.slider) !== '0'}`);
    if (isRename) console.log(`  Rename ID   : ${optName} -> ${renameNewName}${syncDims ? ` (+ WORLD_${info.dimSuffix} -> WORLD_${renameNewSuffix})` : ''}`);

    if (warnings.length > 0) {
        console.log(`\nWarnings (${warnings.length}):`);
        for (const w of warnings) console.log(`  [WARN]  ${w}`);
    }

    if (plannedWrites.length === 0) {
        console.log('\nNo changes detected (option already matches requested settings).');
        process.exit(0);
    }

    console.log(`\nFiles to update (${plannedWrites.length}):`);
    for (const w of plannedWrites) {
        console.log(`  ${apply ? '[WRITE]' : '[PLAN] '} ${w.rel} (${w.desc})`);
        if (apply) fs.writeFileSync(w.file, w.content, 'utf8');
    }

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to save changes.');
    } else {
        console.log(`\nUpdated ${isRename ? renameNewName : optName}! Run "node tools/pack/validate-pack.mjs" to verify.`);
    }
}
