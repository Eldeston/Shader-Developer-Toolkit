#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Dynamic Per-Dimension Option Auditor & Creator
 *
 * Dynamically discovers every shaders/world-X/world.glsl folder on disk (no hardcoded world list!).
 *
 * Usage:
 *   node tools/dimensions/sync-dim-options.mjs --audit
 *   node tools/dimensions/sync-dim-options.mjs --add-option MY_FLAG --subscreen FLAGS --values "0 1" --default 0 --label "My flag" --comment "Enables my feature in {dim}." [--apply]
 *   node tools/dimensions/sync-dim-options.mjs --add-option FOG_HEIGHT --subscreen BASIC --start 0.00 --end 1.00 --step 0.05 --default 0.50 --slider --label "Fog height" --comment "Fog height in {dim}." [--apply]
 *   node tools/dimensions/sync-dim-options.mjs --add-option STAR_SCALE --subscreen BASIC --formula "pow(2, i)" --start-i 0 --count 5 --default 1 --slider --label "Star scale" [--apply]
 *   node tools/dimensions/sync-dim-options.mjs --scaffold-option MY_FLAG ...   # Print copy-paste snippets only
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, loadPackConfig } from '../lib/pack-config.mjs';
import { encodeLangValue } from '../lib/mc-format.mjs';
import {
    detectEol,
    generateOptionValues,
    parseValueLabels,
    checkColorTagBalance,
    insertIntoPropsScreen,
    appendToSliders,
    insertIntoLangScreen,
} from '../lib/option-utils.mjs';

const { flags } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
    console.log(`Usage:
  node tools/dimensions/sync-dim-options.mjs --audit
  node tools/dimensions/sync-dim-options.mjs --add-option <SUFFIX> [options] [--apply]
  node tools/dimensions/sync-dim-options.mjs --scaffold-option <SUFFIX> [options]

Value Modes (default: 0 1 flag):
  --values "0 1 2"                                Explicit discrete values
  --start 0 --end 1 --step 0.05 [--decimals 2]    Linear stepped range
  --formula "pow(2, i)" --count 6 [--start-i 0]   Math formula (vars: i, n, t; funcs: pow, sqrt, round...)

Options:
  --subscreen <NAME>         Target DIM*_<SUBSCREEN> in shaders.properties (default: FLAGS for 0/1, else BASIC)
  --default <val>            Default value (must be in generated values list)
  --slider                   Add WORLD<tag>_<SUFFIX> to every dimension's sliders line
  --label "<Text>"           Display label in en_US.lang
  --comment "<Text>"         Tooltip template in en_US.lang (use {dim} for dimension phrase)
  --value-labels "0=Off,1=On" Custom value labels (auto 0=Off,1=On for 0/1 flags)
  --prefix "<Text>"          Optional prefix.<OPT>
  --suffix "<Text>"          Optional suffix.<OPT>
  --force                    Bypass duplicate / 2x8 screen cap guards
  --apply                    Write changes across worldResolver.glsl, all world.glsl, shaders.properties, en_US.lang`);
    process.exit(0);
}

const cfg = loadPackConfig(process.cwd(), flags);
const SHADERS = cfg.shadersDir;

const langPath = path.join(SHADERS, 'lang/en_US.lang');
const propsPath = path.join(SHADERS, 'shaders.properties');
const resolverPath = path.join(SHADERS, 'lib/dimension/worldResolver.glsl');
const langText = fs.existsSync(langPath) ? fs.readFileSync(langPath, 'utf8') : '';

// Dynamically discover all dimension folders, their prefixes, DIM tags, and friendly "in <dim>" phrases
const dimMeta = [];
for (const folder of cfg.worldDirs) {
    const wgPath = path.join(SHADERS, folder, 'world.glsl');
    if (!fs.existsSync(wgPath)) continue;
    const wgText = fs.readFileSync(wgPath, 'utf8');
    const prefMatch = wgText.match(/^#define\s+WORLD_PREFIX\s+([A-Za-z0-9_]+)/m);
    const idMatch = wgText.match(/^#define\s+WORLD_ID\s+(-?\d+)/m);
    if (!prefMatch) continue;
    const prefix = prefMatch[1];
    const id = idMatch ? idMatch[1] : folder.replace('world', '');
    const dimTag = prefix.replace(/^WORLD/i, '');
    const phraseMatch =
        langText.match(new RegExp(`^\\s*option\\.${prefix}_CLOUDS\\.comment\\s*=\\s*Clouds in (.+?)\\.\\s*$`, 'm')) ||
        langText.match(new RegExp(`^\\s*option\\.${prefix}_SKYBOX\\.comment\\s*=.*?in (.+?)\\.\\s*$`, 'm'));
    const screenName = langText.match(new RegExp(`^\\s*screen\\.DIM${dimTag}\\s*=\\s*(.+?)\\s*$`, 'm'))?.[1]?.replace(/\s*settings\s*$/i, '') || `dimension ${id}`;
    const dimName = phraseMatch ? phraseMatch[1] : `the ${screenName}`;
    dimMeta.push({ folder, id, prefix, dimTag, dimName, wgPath });
}

function resolveOptionSpec(rawSuffix) {
    const suffix = String(rawSuffix).trim().toUpperCase().replace(/^WORLD_?/, '');
    if (!/^[A-Z][A-Z0-9_]*$/.test(suffix)) {
        throw new Error(`Invalid option suffix "${rawSuffix}". Use SCREAMING_CASE (e.g. FOG_HEIGHT or CUSTOM_FLAG).`);
    }
    let values = generateOptionValues({
        values: flags.values ?? flags.range,
        start: flags.start,
        end: flags.end,
        step: flags.step,
        formula: flags.formula,
        count: flags.count,
        startI: flags['start-i'] ?? 0,
        decimals: flags.decimals,
    });
    if (!values) values = ['0', '1'];

    let defVal = flags.default !== undefined ? String(flags.default).trim() : values[0];
    if (!values.includes(defVal)) {
        const numMatch = values.find((v) => !Number.isNaN(Number(v)) && Number(v) === Number(defVal));
        if (numMatch) defVal = numMatch;
        else throw new Error(`Default "${defVal}" is not in generated values [${values.slice(0, 8).join(' ')}${values.length > 8 ? ' ...' : ''}].`);
    }

    const isBoolFlag = values.length === 2 && values[0] === '0' && values[1] === '1';
    const subscreen = String(flags.subscreen || (isBoolFlag ? 'FLAGS' : 'BASIC')).trim().toUpperCase().replace(/^DIM[A-Za-z0-9]+_/, '');
    const humanLabel = suffix.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    const label = flags.label ? String(flags.label).trim() : humanLabel;
    const comment = flags.comment ? String(flags.comment).trim() : `${label} in {dim}.`;
    const colorErr = checkColorTagBalance(comment);
    if (colorErr) throw new Error(`Invalid --comment: ${colorErr}`);

    let valueLabels = parseValueLabels(flags['value-labels']);
    if (valueLabels.length === 0 && isBoolFlag) {
        valueLabels = [['0', 'Off'], ['1', 'On']];
    }

    const isSlider = Boolean(flags.slider);
    const prefix = flags.prefix !== undefined ? String(flags.prefix) : null;
    const suffixTxt = flags.suffix !== undefined ? String(flags.suffix) : null;
    return { suffix, values, defVal, isBoolFlag, subscreen, label, comment, valueLabels, isSlider, prefix, suffixTxt };
}

// ============================================================================
// MODE 1: --scaffold-option (print snippets only)
// ============================================================================
if (flags['scaffold-option']) {
    let spec;
    try { spec = resolveOptionSpec(flags['scaffold-option']); }
    catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }

    console.log(`=== 1. shaders/lib/dimension/worldResolver.glsl ===`);
    console.log(`#define WORLD_${spec.suffix} W_SYM(_${spec.suffix})\n`);

    console.log(`=== 2. shaders/world*/world.glsl (${dimMeta.length} discovered dimensions) ===`);
    for (const d of dimMeta) {
        console.log(`[${d.folder}/world.glsl] #define ${d.prefix}_${spec.suffix} ${spec.defVal} // ${spec.label} [${spec.values.join(' ')}]`);
    }

    console.log(`\n=== 3. shaders/shaders.properties (DIM*_${spec.subscreen}${spec.isSlider ? ' + sliders' : ''}) ===`);
    console.log(dimMeta.map((d) => `${d.prefix}_${spec.suffix}`).join(' '));

    console.log(`\n=== 4. shaders/lang/en_US.lang ===`);
    for (const d of dimMeta) {
        const c = spec.comment.replace(/\{dim\}/g, d.dimName);
        console.log(`option.${d.prefix}_${spec.suffix} = ${spec.label}`);
        console.log(`option.${d.prefix}_${spec.suffix}.comment = ${c}`);
        if (spec.prefix !== null) console.log(`prefix.${d.prefix}_${spec.suffix} = ${spec.prefix}`);
        if (spec.suffixTxt !== null) console.log(`suffix.${d.prefix}_${spec.suffix} = ${spec.suffixTxt}`);
        for (const [v, lbl] of spec.valueLabels) {
            console.log(`value.${d.prefix}_${spec.suffix}.${v} = ${lbl}`);
        }
        console.log('');
    }
    process.exit(0);
}

// ============================================================================
// MODE 2: --add-option <SUFFIX> [--apply] (atomic multi-file writer)
// ============================================================================
if (flags['add-option']) {
    const apply = Boolean(flags.apply);
    const force = Boolean(flags.force);
    let spec;
    try { spec = resolveOptionSpec(flags['add-option']); }
    catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }

    if (!fs.existsSync(resolverPath)) {
        console.error(`Error: Missing resolver file ${resolverPath}`);
        process.exit(1);
    }
    if (dimMeta.length === 0) {
        console.error('Error: No shaders/world*/world.glsl dimension folders found.');
        process.exit(1);
    }

    // 1. Update worldResolver.glsl
    const resRaw = fs.readFileSync(resolverPath, 'utf8');
    const resEol = detectEol(resRaw);
    const resLine = `#define WORLD_${spec.suffix} W_SYM(_${spec.suffix})`;
    if (new RegExp(`^#define\\s+WORLD_${spec.suffix}\\b`, 'm').test(resRaw) && !force) {
        console.error(`[GUARD] WORLD_${spec.suffix} already exists in shaders/lib/dimension/worldResolver.glsl.`);
        process.exit(1);
    }
    const resLines = resRaw.split(/\r?\n/);
    let resInsertAt = resLines.length;
    const resSecRx = spec.subscreen === 'FLAGS' ? /Shader Flags|World Flags/i : (spec.subscreen === 'BASIC' ? /Basic Config/i : null);
    if (resSecRx) {
        const sIdx = resLines.findIndex((l) => resSecRx.test(l));
        if (sIdx !== -1) {
            let lastNonEmpty = sIdx;
            for (let i = sIdx + 1; i < resLines.length; i++) {
                if (/^\/\*\s*-+/.test(resLines[i])) break;
                if (resLines[i].trim() !== '') lastNonEmpty = i;
            }
            resInsertAt = lastNonEmpty + 1;
        }
    }
    resLines.splice(resInsertAt, 0, resLine);
    const nextResolver = resLines.join(resEol).replace(/[\r\n]+$/, '') + (cfg.trailingNewline ? resEol : '');

    // 2. Prepare updates for every world*/world.glsl
    const worldWrites = [];
    for (const d of dimMeta) {
        const wgRaw = fs.readFileSync(d.wgPath, 'utf8');
        const wgEol = detectEol(wgRaw);
        const optSym = `${d.prefix}_${spec.suffix}`;
        if (new RegExp(`^#define\\s+${optSym}\\b`, 'm').test(wgRaw) && !force) {
            console.error(`[GUARD] ${optSym} already exists in ${d.folder}/world.glsl.`);
            process.exit(1);
        }
        const wgLine = `#define ${optSym} ${spec.defVal} // ${spec.label} [${spec.values.join(' ')}]`;
        const wgLines = wgRaw.split(/\r?\n/);
        let wgInsertAt = wgLines.length;
        const wgSecRx = spec.subscreen === 'FLAGS' ? /Shader flags|World flags/i : (spec.subscreen === 'BASIC' ? /Basic config/i : null);
        if (wgSecRx) {
            const sIdx = wgLines.findIndex((l) => wgSecRx.test(l));
            if (sIdx !== -1) {
                let lastNonEmpty = sIdx;
                for (let i = sIdx + 1; i < wgLines.length; i++) {
                    if (/^\/\*\s*-+/.test(wgLines[i])) break;
                    if (wgLines[i].trim() !== '') lastNonEmpty = i;
                }
                wgInsertAt = lastNonEmpty + 1;
            }
        }
        wgLines.splice(wgInsertAt, 0, wgLine);
        const nextWg = wgLines.join(wgEol).replace(/[\r\n]+$/, '') + (cfg.trailingNewline ? wgEol : '');
        worldWrites.push({ d, optSym, wgLine, nextWg });
    }

    // 3. Update shaders.properties (every DIM<tag>_<SUBSCREEN> + optional sliders)
    let nextProps = fs.readFileSync(propsPath, 'utf8');
    const propsEol = detectEol(nextProps);
    const screenSummary = [];
    for (const d of dimMeta) {
        const scrId = `DIM${d.dimTag}_${spec.subscreen}`;
        const optSym = `${d.prefix}_${spec.suffix}`;
        try {
            const r = insertIntoPropsScreen(nextProps, scrId, optSym, propsEol, force);
            nextProps = r.text;
            screenSummary.push(`${scrId}(${r.slotCount}/${r.maxSlots})`);
        } catch (e) {
            console.error(`[GUARD] ${e.message}`);
            process.exit(1);
        }
        if (spec.isSlider) {
            nextProps = appendToSliders(nextProps, optSym, propsEol, `${d.prefix}_`);
        }
    }

    // 4. Update en_US.lang for every dimension
    let nextLang = fs.readFileSync(langPath, 'utf8');
    const langEol = detectEol(nextLang);
    let totalLangKeys = 0;
    for (const d of dimMeta) {
        const optSym = `${d.prefix}_${spec.suffix}`;
        if (new RegExp(`^\\s*option\\.${optSym}\\s*=`, 'm').test(nextLang) && !force) {
            console.error(`[GUARD] option.${optSym} already exists in shaders/lang/en_US.lang.`);
            process.exit(1);
        }
        const entries = [
            `option.${optSym} = ${spec.label}`,
            `option.${optSym}.comment = ${encodeLangValue(spec.comment.replace(/\{dim\}/g, d.dimName), '    ', langEol)}`,
        ];
        if (spec.prefix !== null) entries.push(`prefix.${optSym} = ${spec.prefix}`);
        if (spec.suffixTxt !== null) entries.push(`suffix.${optSym} = ${spec.suffixTxt}`);
        for (const [v, lbl] of spec.valueLabels) {
            entries.push(`value.${optSym}.${v} = ${lbl}`);
        }
        const anchorScr = `DIM${d.dimTag}_${spec.subscreen}`;
        nextLang = insertIntoLangScreen(nextLang, anchorScr, entries, langEol);
        totalLangKeys += entries.length;
    }
    nextLang = nextLang.replace(/[\r\n]+$/, '');

    const valPreview = spec.values.length <= 12
        ? spec.values.join(' ')
        : `${spec.values.slice(0, 6).join(' ')} ... ${spec.values.slice(-4).join(' ')} (${spec.values.length} total)`;
    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Create Per-Dimension Option: WORLD_${spec.suffix}`);
    console.log(`  Default / Values : ${spec.defVal} | [${valPreview}]${spec.isSlider ? ' | Slider: yes' : ''}`);
    console.log(`  1. Resolver      : shaders/lib/dimension/worldResolver.glsl -> ${resLine}`);
    console.log(`  2. world.glsl    : ${worldWrites.length} dimension(s) (${dimMeta.map((d) => d.folder).join(', ')})`);
    console.log(`  3. Properties    : ${screenSummary.join(', ')}${spec.isSlider ? ' + sliders' : ''}`);
    console.log(`  4. en_US.lang    : +${totalLangKeys} key(s) across ${dimMeta.length} dimension(s)`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to write all files.');
        process.exit(0);
    }

    fs.writeFileSync(resolverPath, nextResolver, 'utf8');
    for (const w of worldWrites) fs.writeFileSync(w.d.wgPath, w.nextWg, 'utf8');
    fs.writeFileSync(propsPath, nextProps, 'utf8');
    fs.writeFileSync(langPath, nextLang, 'utf8');
    console.log(`\nCreated per-dimension option WORLD_${spec.suffix} across ${dimMeta.length} dimensions! Run "node tools/pack/validate-pack.mjs" to verify.`);
    process.exit(0);
}

// ============================================================================
// DEFAULT MODE: --audit
// ============================================================================
const resolverText = fs.readFileSync(resolverPath, 'utf8');
const suffixes = [...resolverText.matchAll(/^#define\s+WORLD_([A-Z0-9_]+)\s+W_SYM\(_([A-Z0-9_]+)\)/gm)].map((m) => m[2]);
const propsText = fs.readFileSync(propsPath, 'utf8');

let issues = 0;
for (const d of dimMeta) {
    const wgText = fs.readFileSync(d.wgPath, 'utf8');
    let missingGlsl = 0;
    let missingProps = 0;
    let missingLang = 0;

    for (const s of suffixes) {
        const full = `${d.prefix}_${s}`;
        if (!new RegExp(`^#define\\s+${full}\\b`, 'm').test(wgText)) {
            console.error(`  [MISSING world.glsl] ${d.folder}: ${full}`);
            missingGlsl++;
            issues++;
        }
        if (!new RegExp(`\\b${full}\\b`).test(propsText)) {
            console.error(`  [MISSING shaders.properties] ${full}`);
            missingProps++;
            issues++;
        }
        if (!new RegExp(`^\\s*option\\.${full}\\s*=`, 'm').test(langText)) {
            console.error(`  [MISSING en_US.lang] option.${full}`);
            missingLang++;
            issues++;
        }
    }
    console.log(`${d.folder.padEnd(9)} (${d.prefix.padEnd(8)}): ${suffixes.length} options | missing glsl=${missingGlsl}, props=${missingProps}, lang=${missingLang}`);
}

console.log(`\nTotal: ${dimMeta.length} dimensions x ${suffixes.length} options = ${dimMeta.length * suffixes.length} options | ${issues} issue(s).`);
process.exit(issues > 0 ? 1 : 0);
