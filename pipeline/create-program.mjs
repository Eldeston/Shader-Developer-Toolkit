#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Universal Program Scaffolder
 *
 * Scaffolds ANY Iris or modded shader program without hardcoding specific mods:
 *   - Data-driven presets via tools/pack.config.json ("programPresets")
 *   - Full CLI overrides for any niche mod (--stages, --no-version, --root, --subdir,
 *     --define, --template <kind|file>, --entry "<signature>", --preset, --rendertargets)
 *
 * Safe dry-run by default! Pass --apply to write files.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
    parseArgs,
    loadPackConfig,
    parseGlslVersion,
    resolveProgramProfile,
    resolveGlslForProgram,
    getMainIncludePath,
    getWrapperDefines,
    renderWrapperSource,
    renderMainSource,
    renderFlatStageSource,
} from '../lib/pack-config.mjs';
import { parseStrictGlslSpec } from '../lib/glsl-spec.mjs';

const { flags, positional } = parseArgs(process.argv.slice(2));
const cfg = loadPackConfig(process.cwd(), flags);

if (flags['list-presets']) {
    console.log('Configured programPresets (in tools/pack.config.json):');
    for (const p of cfg.programPresets) {
        const stages = (p.stages || ['vsh', 'fsh']).join(',');
        const extra = [
            p.mainSubdir ? `subdir=${p.mainSubdir}` : null,
            p.omitVersion ? 'no-#version' : null,
            p.rootLevel ? 'root-level' : null,
            p.template ? `template=${p.template}` : null,
        ].filter(Boolean).join(', ');
        console.log(`  - ${p.name.padEnd(22)} match=${(p.match || '*').padEnd(28)} stages=[${stages}]${extra ? ` (${extra})` : ''}`);
    }
    process.exit(0);
}

const programName = positional[0];
if (!programName || flags.help || flags.h) {
    console.log(`Usage:
  node tools/pipeline/create-program.mjs <programName> [options]
  node tools/pipeline/create-program.mjs --list-presets

Options:
  --apply                 Write files to disk (omit for safe dry-run)
  --overwrite             Allow overwriting existing files
  --kind <type>           Program kind: auto | gbuffer | deferred | shadow | compute | custom
  --preset <name>         Use a named preset from pack.config.json (see --list-presets)
  --stages <exts>         Any comma-separated extensions (e.g. vsh,fsh | glsl | csh | vsh,gsh,fsh | json)
  --glsl "<ver>"          Base GLSL version (e.g. "330 compatibility", "460 core")
  --no-version            Omit #version header (for mods that inject/prepend their own)
  --force-glsl            Ignore pack.config.json / Iris / preset GLSL overrides
  --root                  Place files directly in root shaders/ instead of world*/ folders
  --subdir <path>         Subfolder under shaders/main/ (e.g. modded, modded/mymod, or "" for root main/)
  --define <P1,P2=N>      Program property #define(s) (bare flags or KEY=VALUE integers)
  --template <kind|file>  Built-in (fullscreen|gbuffer|shadow|compute|custom_entry|minimal|json) or path to template file
  --entry "<signature>"   Custom GLSL entry point (e.g. "void myMod_shade(inout vec4 color)")
  --rendertargets <list>  RENDERTARGETS list for fragment shaders (default: 0,1,2,3 for gbuffer; 0 for deferred/shadow)
  --layout <mode>         Override layout: wrapper-main | flat
  --shaders-dir <dir>     Override shaders directory (default: shaders)`);
    process.exit(programName ? 0 : 1);
}

const apply = Boolean(flags.apply);
const overwrite = Boolean(flags.overwrite);

const profile = resolveProgramProfile(cfg, programName, {
    kind: flags.kind,
    preset: flags.preset,
    stages: flags.stages,
    noVersion: flags['no-version'] ? true : undefined,
    root: flags.root ? true : undefined,
    subdir: flags.subdir,
    template: flags.template,
    entry: flags.entry,
    define: flags.define,
    rendertargets: flags.rendertargets,
});

// Validate explicit per-program --glsl syntax (programs can independently target a GLSL version
// as long as all linked counterpart stages .vsh/.fsh/.gsh/.tcs/.tes use that same #version)
let perProgramGlslNote = null;
if (flags.glsl) {
    const reqSpec = parseStrictGlslSpec(flags.glsl);
    if (!reqSpec.ok) {
        console.error(`[ERROR] ${reqSpec.error}`);
        process.exit(1);
    }
    const packSpec = parseGlslVersion(cfg.configuredGlslVersion);
    if (reqSpec.raw !== packSpec.raw) {
        perProgramGlslNote = `Per-program GLSL override "${reqSpec.raw}" (pack default: ${cfg.configuredGlslVersion}) — applied identically to all linked stages of "${programName}".`;
        if (reqSpec.number >= 420 && packSpec.number < 420) {
            perProgramGlslNote += ' Note: GLSL >= 420 exceeds macOS native OpenGL 4.1 (GLSL 410).';
        }
    }
}

const stages = profile.stages;
const wrapperDirs = (profile.rootLevel || cfg.worldDirs.length === 0)
    ? [cfg.shadersDir]
    : cfg.worldDirs.map((w) => path.join(cfg.shadersDir, w));

const resolvedStages = [];
for (const ext of stages) {
    try {
        resolvedStages.push({ ext, ...resolveGlslForProgram(cfg, programName, ext, profile) });
    } catch (e) {
        console.error(String(e?.message || e));
        process.exit(1);
    }
}

// Counterpart parity guard: all linked stages of a program must share the exact same #version
const linkedExts = new Set(['vsh', 'vert', 'fsh', 'frag', 'gsh', 'geom', 'tcs', 'tes']);
const linkedVersions = new Set(
    resolvedStages
        .filter((s) => linkedExts.has(s.ext) && !s.omitVersion && s.version)
        .map((s) => s.version),
);
if (linkedVersions.size > 1) {
    console.error(`[GUARD] Linked stages of "${programName}" resolved to mismatched #version values: ${[...linkedVersions].join(' vs ')}. All counterparts (.vsh/.fsh/.gsh/.tcs/.tes) of a program must share one #version.`);
    process.exit(1);
}

console.log(
    `Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Program: ${programName} | Kind: ${profile.kind} | Preset: ${profile.presetName} (${profile.template}) | Layout: ${profile.rootLevel ? 'root-level' : cfg.layout} | GLSL: ${cfg.glslVersion}`
);
if (perProgramGlslNote) {
    console.log(`  [NOTE] ${perProgramGlslNote}`);
}
if (stages.length > 0 && stages[0] !== 'json') {
    const sampleDefines = getWrapperDefines(programName, stages[0], profile);
    console.log(`  Properties:  ${sampleDefines.join(' | ')}`);
}
if (profile.entryPoint) {
    console.log(`  Entry point: ${profile.entryPoint}`);
}

for (const { ext, version, omitVersion, notes } of resolvedStages) {
    const verLabel = omitVersion ? '(no #version)' : `#version ${version}`;
    const noteStr = notes.length > 0 ? ` [${notes.join('; ')}]` : '';
    console.log(`  Stage .${ext} -> ${verLabel}${noteStr}`);
}

const plannedWrites = [];

if (cfg.layout === 'wrapper-main' && !profile.rootLevel) {
    const mainRel = getMainIncludePath(cfg, programName, profile).slice(1);
    const mainPath = path.join(cfg.shadersDir, mainRel);
    plannedWrites.push({
        path: mainPath,
        content: renderMainSource(cfg, programName, stages, profile.rendertargets, profile),
    });
    for (const dir of wrapperDirs) {
        for (const ext of stages) {
            plannedWrites.push({
                path: path.join(dir, `${programName}.${ext}`),
                content: renderWrapperSource(cfg, programName, ext, profile),
            });
        }
    }
} else {
    for (const dir of wrapperDirs) {
        for (const ext of stages) {
            plannedWrites.push({
                path: path.join(dir, `${programName}.${ext}`),
                content: renderFlatStageSource(cfg, programName, ext, profile.rendertargets, profile),
            });
        }
    }
}

const existing = plannedWrites.filter((w) => fs.existsSync(w.path));
if (existing.length > 0 && !overwrite) {
    console.error(`\nError: ${existing.length} target file(s) already exist (pass --overwrite to replace):`);
    for (const e of existing.slice(0, 6)) console.error(`  - ${path.relative(cfg.rootDir, e.path).replace(/\\/g, '/')}`);
    if (existing.length > 6) console.error(`  ... and ${existing.length - 6} more`);
    process.exit(1);
}

console.log(`\nFiles (${plannedWrites.length}):`);
for (const w of plannedWrites) {
    const rel = path.relative(cfg.rootDir, w.path).replace(/\\/g, '/');
    console.log(`  ${apply ? '[WRITE]' : '[PLAN] '} ${rel}`);
    if (apply) {
        fs.mkdirSync(path.dirname(w.path), { recursive: true });
        fs.writeFileSync(w.path, w.content, 'utf8');
    }
}

if (profile.reminder) {
    console.log(`\nReminder (${profile.presetName}): ${profile.reminder}`);
}

if (!apply) {
    console.log('\n[DRY RUN] No files written. Re-run with --apply to create files.');
}