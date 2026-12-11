#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Global Setting Creator (tools/menus/create-option.mjs)
 *
 * Atomically creates a new global shader setting across:
 *   1. shaders/lib/settings.glsl (or custom --file) — #define or const declaration with [v1 v2 ...]
 *   2. shaders/shaders.properties — adds option to target --screen (enforcing 2x8 cap) + optional sliders
 *   3. shaders/lang/en_US.lang — adds option.<NAME>, .comment, value.<NAME>.*, prefix/suffix
 *
 * Supports boolean toggles, explicit value lists, linear ranges (--start/--end/--step),
 * and safe mathematical formulas (--formula "pow(2, i)" --count 7 --start-i 1).
 *
 * Safe dry-run by default! Pass --apply to write files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, loadPackConfig } from '../lib/pack-config.mjs';
import {
    detectEol,
    generateOptionValues,
    parseValueLabels,
    checkColorTagBalance,
    insertIntoPropsScreen,
    appendToSliders,
    insertIntoLangScreen,
} from '../lib/option-utils.mjs';
import { encodeLangValue } from '../lib/mc-format.mjs';

const { flags, positional } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h || positional.length === 0) {
    console.log(`Usage:
  node tools/menus/create-option.mjs <OPTION_NAME> --screen <SCREEN> [options] [--apply]

Value Modes (pick one; default is boolean toggle):
  --type toggle                                   #define OPT (or // #define OPT if --default false)
  --values "0 1 2"                                Explicit discrete values
  --start 0 --end 2 --step 0.05 [--decimals 2]    Linear stepped range
  --formula "pow(2, i)" --count 7 [--start-i 1]   Math formula (vars: i, n, t; funcs: pow, sqrt, round...)

Options:
  --screen <ID>              Target screen in shaders.properties (e.g. POST, LIGHTING, ROOT)
  --default <val>            Default value (toggle: true|false; value: must be in generated list)
  --slider                   Register option in shaders.properties "sliders = ..."
  --label "<Text>"           Display name in en_US.lang (default: humanized OPTION_NAME)
  --comment "<Text>"         Tooltip comment in en_US.lang (checked for balanced § color tags)
  --value-labels "0=Off,1=On" Value labels for en_US.lang (value.<OPT>.<v> = <Label>)
  --prefix "<Text>"          Optional prefix.<OPT> in en_US.lang
  --suffix "<Text>"          Optional suffix.<OPT> in en_US.lang
  --const <int|float|bool>   Emit "const <type> name = val;" instead of "#define"
  --file <relPath>           Target GLSL file (default: shaders/lib/settings.glsl)
  --section "<Heading>"      Optional section heading inside settings.glsl (e.g. "Lighting", "Camera")
  --force                    Bypass duplicate / 2x8 screen cap guards
  --apply                    Write changes to disk (omit for safe dry-run)`);
    process.exit(0);
}

const cfg = loadPackConfig(process.cwd(), flags);
const SHADERS = cfg.shadersDir;
const apply = Boolean(flags.apply);
const force = Boolean(flags.force);

const optName = String(positional[0]).trim();
if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(optName)) {
    console.error(`Error: Invalid option name "${optName}".`);
    process.exit(1);
}

const targetScreen = String(flags.screen || 'ROOT').trim().replace(/^screen\./, '');
const constType = flags.const ? String(flags.const).trim() : null;
if (constType && !['int', 'float', 'bool'].includes(constType)) {
    console.error('Error: --const must be int, float, or bool.');
    process.exit(1);
}

let values = null;
const isToggle = flags.type === 'toggle' || (!flags.values && flags.start === undefined && !flags.formula);
if (!isToggle) {
    try {
        values = generateOptionValues({
            values: flags.values,
            start: flags.start,
            end: flags.end,
            step: flags.step,
            formula: flags.formula,
            count: flags.count,
            startI: flags['start-i'] ?? 0,
            decimals: flags.decimals,
        });
    } catch (e) {
        console.error(`Error generating values: ${e.message}`);
        process.exit(1);
    }
    if (!values || values.length < 2) {
        console.error('Error: Provide --type toggle, --values, --start/--end/--step, or --formula/--count.');
        process.exit(1);
    }
}

let defaultVal;
if (isToggle) {
    const rawDef = String(flags.default ?? 'true').toLowerCase();
    if (rawDef !== 'true' && rawDef !== 'false' && rawDef !== '1' && rawDef !== '0') {
        console.error('Error: Toggle --default must be true or false.');
        process.exit(1);
    }
    defaultVal = rawDef === 'true' || rawDef === '1' ? 'true' : 'false';
} else {
    defaultVal = flags.default !== undefined ? String(flags.default).trim() : values[0];
    if (!values.includes(defaultVal)) {
        // Check numeric equivalence (e.g. "1" vs "1.00")
        const numMatch = values.find((v) => !Number.isNaN(Number(v)) && Number(v) === Number(defaultVal));
        if (numMatch) {
            defaultVal = numMatch;
        } else {
            console.error(`[GUARD] Default value "${defaultVal}" is not in generated values [${values.slice(0, 8).join(' ')}${values.length > 8 ? ' ... ' + values[values.length - 1] : ''}].`);
            process.exit(1);
        }
    }
}

const isSlider = Boolean(flags.slider);
if (isSlider && isToggle) {
    console.error('[GUARD] Cannot mark a boolean toggle as --slider (sliders require discrete values).');
    process.exit(1);
}

const humanLabel = optName.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const label = flags.label ? String(flags.label).trim() : humanLabel;
const comment = flags.comment ? String(flags.comment).trim() : '';
const prefix = flags.prefix !== undefined ? String(flags.prefix) : null;
const suffix = flags.suffix !== undefined ? String(flags.suffix) : null;

const colorErr = checkColorTagBalance(comment);
if (colorErr) {
    console.error(`[GUARD] Invalid --comment: ${colorErr}`);
    process.exit(1);
}

let valueLabels = [];
try {
    valueLabels = parseValueLabels(flags['value-labels']);
} catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
}

const glslPath = flags.file
    ? path.resolve(cfg.rootDir, String(flags.file))
    : path.join(SHADERS, 'lib/settings.glsl');
const propsPath = path.join(SHADERS, 'shaders.properties');
const langPath = path.join(SHADERS, 'lang/en_US.lang');

if (!fs.existsSync(glslPath)) {
    console.error(`Error: Target GLSL file not found: ${glslPath}`);
    process.exit(1);
}
if (!fs.existsSync(propsPath)) {
    console.error(`Error: shaders.properties not found: ${propsPath}`);
    process.exit(1);
}
if (!fs.existsSync(langPath)) {
    console.error(`Error: en_US.lang not found: ${langPath}`);
    process.exit(1);
}

// 1. Build GLSL declaration line
const glslRaw = fs.readFileSync(glslPath, 'utf8');
const glslEol = detectEol(glslRaw);
const dupGlslRx = new RegExp(`(?:^|\\n)\\s*(?:\\/\\/\\s*)?(?:#define\\s+${optName}\\b|const\\s+(?:int|float|bool)\\s+${optName}\\b)`);
if (dupGlslRx.test(glslRaw) && !force) {
    console.error(`[GUARD] Option "${optName}" is already declared in ${path.relative(cfg.rootDir, glslPath).replace(/\\/g, '/')}.`);
    process.exit(1);
}

let declLine;
const descInline = (comment || label).replace(/§[0-9a-frlomn k]/gi, '').replace(/\r?\n/g, ' ').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
if (constType) {
    const valPart = constType === 'bool' ? defaultVal : defaultVal;
    declLine = `const ${constType} ${optName} = ${valPart}; // ${descInline}${values ? ` [${values.join(' ')}]` : ''}`;
} else if (isToggle) {
    declLine = `${defaultVal === 'false' ? '// ' : ''}#define ${optName} // ${descInline}`;
} else {
    declLine = `#define ${optName} ${defaultVal} // ${descInline} [${values.join(' ')}]`;
}

// Insert into GLSL file (under matching /// --- /// Section /// --- /// heading if found, else before Precalculated constants / EOF)
const glslLines = glslRaw.split(/\r?\n/);
let glslInsertAt = glslLines.length;
const sectionHint = flags.section ? String(flags.section).trim() : (targetScreen !== 'ROOT' ? targetScreen.replace(/_/g, ' ') : '');
if (sectionHint) {
    const secRx = new RegExp(`^\\/\\/\\/.*${sectionHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
    const secIdx = glslLines.findIndex((l) => secRx.test(l));
    if (secIdx !== -1) {
        let lastNonEmpty = secIdx;
        for (let i = secIdx + 1; i < glslLines.length; i++) {
            if (/^\/\/\/\s*-+/.test(glslLines[i])) break;
            if (glslLines[i].trim() !== '') lastNonEmpty = i;
        }
        glslInsertAt = lastNonEmpty + 1;
    }
}
if (glslInsertAt === glslLines.length) {
    const precalcIdx = glslLines.findIndex((l) => /Precalculated constants|Feature macros/i.test(l));
    if (precalcIdx !== -1) {
        let idx = precalcIdx;
        while (idx > 0 && glslLines[idx - 1].trim() === '') idx--;
        glslInsertAt = idx;
    }
}
glslLines.splice(glslInsertAt, 0, declLine);
const nextGlsl = glslLines.join(glslEol).replace(/[\r\n]+$/, '') + (cfg.trailingNewline ? glslEol : '');

// 2. Update shaders.properties (screen + optional sliders)
const propsRaw = fs.readFileSync(propsPath, 'utf8');
const propsEol = detectEol(propsRaw);
let propsResult;
try {
    propsResult = insertIntoPropsScreen(propsRaw, targetScreen, optName, propsEol, force);
} catch (e) {
    console.error(`[GUARD] ${e.message}`);
    process.exit(1);
}
let nextProps = propsResult.text;
if (isSlider) {
    nextProps = appendToSliders(nextProps, optName, propsEol);
}

// 3. Update en_US.lang
const langRaw = fs.readFileSync(langPath, 'utf8');
const langEol = detectEol(langRaw);
if (new RegExp(`^\\s*option\\.${optName}\\s*=`, 'm').test(langRaw) && !force) {
    console.error(`[GUARD] option.${optName} already exists in shaders/lang/en_US.lang.`);
    process.exit(1);
}
const langEntries = [`option.${optName} = ${label}`];
if (comment) langEntries.push(`option.${optName}.comment = ${encodeLangValue(comment, '    ', langEol)}`);
if (prefix !== null) langEntries.push(`prefix.${optName} = ${prefix}`);
if (suffix !== null) langEntries.push(`suffix.${optName} = ${suffix}`);
for (const [v, lbl] of valueLabels) {
    langEntries.push(`value.${optName}.${v} = ${lbl}`);
}
const nextLang = insertIntoLangScreen(langRaw, targetScreen, langEntries, langEol).replace(/[\r\n]+$/, '');

console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Create Global Setting: ${optName}`);
console.log(`  Type           : ${constType ? `const ${constType}` : (isToggle ? 'boolean toggle (#define)' : `discrete #define (${values.length} values)`)}`);
console.log(`  Default        : ${defaultVal}${isSlider ? ' | Slider: yes' : ''}`);
if (values) {
    const preview = values.length <= 12 ? values.join(' ') : `${values.slice(0, 6).join(' ')} ... ${values.slice(-4).join(' ')} (${values.length} total)`;
    console.log(`  Values         : [${preview}]`);
}
console.log(`  1. GLSL        : ${path.relative(cfg.rootDir, glslPath).replace(/\\/g, '/')}:${glslInsertAt + 1}`);
console.log(`     + ${declLine}`);
console.log(`  2. Properties  : screen${targetScreen === 'ROOT' ? '' : '.' + targetScreen} (${propsResult.slotCount}/${propsResult.maxSlots} slots)${isSlider ? ' + sliders' : ''}`);
console.log(`  3. en_US.lang  : +${langEntries.length} key(s) under ${targetScreen}`);
for (const l of langEntries) console.log(`     + ${l}`);

if (!apply) {
    console.log('\n[DRY RUN] No files modified. Re-run with --apply to create the setting.');
    process.exit(0);
}

fs.writeFileSync(glslPath, nextGlsl, 'utf8');
fs.writeFileSync(propsPath, nextProps, 'utf8');
fs.writeFileSync(langPath, nextLang, 'utf8');
console.log(`\nCreated global setting ${optName}! Run "node tools/pack/validate-pack.mjs" to verify.`);
