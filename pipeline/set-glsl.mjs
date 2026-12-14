#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — GLSL Specification Manager (tools/pipeline/set-glsl.mjs)
 *
 * Audits and updates the shaderpack's GLSL version/profile specification in tools/pack.config.json
 * (and optionally rewrites #version headers across existing shaders).
 *
 * Reports breaking-change guards (core profile removals, downgrade feature conflicts,
 * newly reserved GLSL keywords) and platform warnings (e.g. macOS OpenGL 4.1 / GLSL 410 cap)
 * without altering shader logic — fixing breaking code stays in the developer's hands.
 *
 * Usage:
 *   node tools/pipeline/set-glsl.mjs --status
 *   node tools/pipeline/set-glsl.mjs --to "430 compatibility"                         # dry-run audit
 *   node tools/pipeline/set-glsl.mjs --to "430 compatibility" --update-headers --apply
 *   node tools/pipeline/set-glsl.mjs --to "460 core" --update-headers --force --apply
 *
 * Safe dry-run by default! Pass --apply to write changes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, loadPackConfig, resolvePackConfigPath } from '../lib/pack-config.mjs';
import {
    VALID_GLSL_VERSIONS,
    parseStrictGlslSpec,
    getSpecCapabilities,
    resolveProgramGlslPolicy,
    computeEffectiveGlslVersion,
    auditGlslMigration,
} from '../lib/glsl-spec.mjs';

const { flags, positional } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
    console.log(`Usage:
  node tools/pipeline/set-glsl.mjs --status
  node tools/pipeline/set-glsl.mjs --to "<version> [profile]" [--update-headers] [--force] [--apply]
  node tools/pipeline/set-glsl.mjs --program <name> (--pin "<spec>" | --min "<spec>" | --to "<spec>" | --clear) [--profile core|compatibility] [--reason "<text>"] [--update-headers] [--apply]

Examples:
  node tools/pipeline/set-glsl.mjs --status
  node tools/pipeline/set-glsl.mjs --to "410 compatibility"
  node tools/pipeline/set-glsl.mjs --to "430 compatibility" --update-headers --apply
  node tools/pipeline/set-glsl.mjs --program gbuffers_line --min "330 core" --profile core --apply
  node tools/pipeline/set-glsl.mjs --program composite13 --pin "430 compatibility" --update-headers --apply
  node tools/pipeline/set-glsl.mjs --program composite13 --clear --update-headers --apply

Options:
  --status            Show current GLSL spec, stage caps, and per-program overrides
  --to "<spec>"       Pack-wide target GLSL spec (or pinned spec when combined with --program)
  --program <name>    Target a single program's stageOverrides policy (and all its world wrappers)
  --pin "<spec>"      Hardcode/pin a program's exact GLSL version (unaffected by pack-wide upgrades)
  --min "<spec>"      Set a program's minimum GLSL version floor (upgrades if pack exceeds floor)
  --profile <p>       Require a specific profile for --program (core | compatibility)
  --reason "<text>"   Optional reason stored in pack.config.json stageOverrides
  --clear             Remove a program's stageOverrides entry (restores pack default)
  --update-headers    Also rewrite #version headers in existing shaders (respecting overrides)
  --force             Proceed with --apply even if breaking-change guards were detected
  --apply             Write changes to pack.config.json (and #version headers if --update-headers)`);
    process.exit(0);
}

const cfg = loadPackConfig(process.cwd(), flags);
const programName = typeof flags.program === 'string' ? flags.program.trim() : null;
const targetRaw = flags.to || positional[0] || null;

function walkProgramFiles(dir, stem, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkProgramFiles(full, stem, out);
        else {
            const ext = path.extname(entry.name).slice(1).toLowerCase();
            if (!['vsh', 'fsh', 'gsh', 'tcs', 'tes', 'csh', 'comp', 'vert', 'frag', 'geom'].includes(ext)) continue;
            const fileStem = entry.name.slice(0, -(ext.length + 1));
            if (fileStem === stem) out.push(full);
        }
    }
    return out;
}

if (programName) {
    const pinRaw = typeof flags.pin === 'string' ? flags.pin : (typeof flags.to === 'string' ? flags.to : null);
    const minRaw = typeof flags.min === 'string' ? flags.min : null;
    const reqProfile = typeof flags.profile === 'string' ? flags.profile.toLowerCase() : null;
    const clearOverride = Boolean(flags.clear);
    const apply = Boolean(flags.apply);
    const updateHeaders = Boolean(flags['update-headers']);

    if (!clearOverride && !pinRaw && !minRaw && !reqProfile) {
        console.error('[ERROR] With --program <name>, specify --pin "<spec>", --min "<spec>", --profile <core|compatibility>, or --clear.');
        process.exit(1);
    }
    if (pinRaw && minRaw) {
        console.error('[ERROR] Pass either --pin (hardcoded) or --min (floor), not both.');
        process.exit(1);
    }
    if (reqProfile && reqProfile !== 'core' && reqProfile !== 'compatibility') {
        console.error(`[ERROR] Invalid --profile "${reqProfile}". Expected "core" or "compatibility".`);
        process.exit(1);
    }

    let parsedSpec = null;
    if (pinRaw || minRaw) {
        parsedSpec = parseStrictGlslSpec(pinRaw || minRaw);
        if (!parsedSpec.ok) {
            console.error(`[ERROR] ${parsedSpec.error}`);
            process.exit(1);
        }
    }

    const nextOverrides = { ...(cfg.stageOverrides || {}) };
    if (clearOverride) {
        delete nextOverrides[programName];
    } else {
        const prev = { ...(nextOverrides[programName] || {}) };
        if (pinRaw) {
            prev.glslVersion = parsedSpec.raw;
            delete prev.minGlslVersion;
        } else if (minRaw) {
            prev.minGlslVersion = parsedSpec.raw;
            delete prev.glslVersion;
        }
        if (reqProfile) prev.requiredProfile = reqProfile;
        if (typeof flags.reason === 'string' && flags.reason.trim()) prev.reason = flags.reason.trim();
        nextOverrides[programName] = prev;
    }

    const previewCfg = { ...cfg, stageOverrides: nextOverrides };
    const files = walkProgramFiles(cfg.shadersDir, programName).sort();
    const headerUpdates = [];
    for (const file of files) {
        const ext = path.extname(file).slice(1).toLowerCase();
        const policy = resolveProgramGlslPolicy(programName, ext, previewCfg);
        if (policy.omitVersion) continue;
        const eff = computeEffectiveGlslVersion(cfg.glslVersion, policy);
        const raw = fs.readFileSync(file, 'utf8');
        const vm = raw.match(/^([ \t]*#version[ \t]+)([^\r\n]+)$/m);
        if (vm && vm[2].trim() !== eff.spec) {
            headerUpdates.push({
                file: path.relative(cfg.rootDir, file).replace(/\\/g, '/'),
                from: vm[2].trim(),
                to: eff.spec,
            });
        }
    }

    console.log(`Mode      : ${apply ? 'APPLY' : 'DRY RUN'} (PER-PROGRAM OVERRIDE)`);
    console.log(`Program   : ${programName}`);
    console.log(`Policy    : ${clearOverride ? '<cleared -> inherits pack default>' : JSON.stringify(nextOverrides[programName])}`);
    console.log(`Headers   : ${updateHeaders ? `update ${headerUpdates.length} file(s)` : `${headerUpdates.length} file(s) would differ (pass --update-headers to sync)`}`);
    for (const h of headerUpdates.slice(0, 12)) {
        console.log(`  ${h.file}: #version ${h.from} -> #version ${h.to}`);
    }
    if (headerUpdates.length > 12) console.log(`  ... and ${headerUpdates.length - 12} more file(s)`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to write changes.');
        process.exit(0);
    }

    const configPath = resolvePackConfigPath(cfg.rootDir, flags);
    if (!fs.existsSync(configPath)) {
        console.error(`[ERROR] Config file not found at ${configPath}.`);
        process.exit(1);
    }
    const configJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    configJson.stageOverrides = nextOverrides;
    fs.writeFileSync(configPath, JSON.stringify(configJson, null, 2), 'utf8');
    console.log(`\n[WRITE] ${path.relative(cfg.rootDir, configPath).replace(/\\/g, '/')} updated stageOverrides.${programName}`);

    if (updateHeaders) {
        let updated = 0;
        for (const h of headerUpdates) {
            const full = path.join(cfg.rootDir, h.file);
            const raw = fs.readFileSync(full, 'utf8');
            const next = raw.replace(/^([ \t]*#version[ \t]+)([^\r\n]+)$/m, `$1${h.to}`);
            if (next !== raw) {
                fs.writeFileSync(full, next, 'utf8');
                updated++;
            }
        }
        console.log(`[WRITE] Updated #version header in ${updated} shader file(s).`);
    }
    process.exit(0);
}

if (flags.status || !targetRaw) {
    const caps = getSpecCapabilities(cfg.glslVersion);
    console.log(`Current GLSL Specification : ${caps.glslVersion}`);
    console.log(`Allowed Program Stages     :`);
    for (const s of caps.stages) {
        const mark = s.allowed ? '[OK]     ' : '[BLOCKED]';
        console.log(`  ${mark} ${s.name.padEnd(14)} (.${s.ext}) — requires GLSL >= ${s.minVersion}`);
    }
    const overrides = Object.entries(cfg.stageOverrides || {});
    if (overrides.length > 0) {
        console.log(`Configured Stage Overrides :`);
        for (const [name, ov] of overrides) {
            const parts = [];
            if (ov.omitVersion) parts.push(`omit #version${ov.injectedGlslVersion ? ` (mod injects ${ov.injectedGlslVersion})` : ''}`);
            if (ov.glslVersion) parts.push(`pinned ${ov.glslVersion}`);
            if (ov.minGlslVersion) parts.push(`min ${ov.minGlslVersion}`);
            if (ov.requiredProfile) parts.push(`profile=${ov.requiredProfile}`);
            if (ov.compileMode) parts.push(`mode=${ov.compileMode}`);
            console.log(`  - ${name}: ${parts.join(', ') || 'custom'}${ov.reason ? ` (${ov.reason})` : ''}`);
        }
    }
    const presetModPolicies = (cfg.programPresets || []).filter((p) => p.omitVersion || p.injectedGlslVersion || p.minGlslVersion || p.requiredProfile || p.compileMode);
    if (presetModPolicies.length > 0) {
        console.log(`Mod Preset GLSL Policies   :`);
        for (const p of presetModPolicies) {
            const parts = [];
            if (p.omitVersion) parts.push(`omit #version${p.injectedGlslVersion ? ` (mod injects ${p.injectedGlslVersion})` : ''}`);
            if (p.minGlslVersion) parts.push(`min ${p.minGlslVersion}`);
            if (p.requiredProfile) parts.push(`profile=${p.requiredProfile}`);
            if (p.compileMode) parts.push(`mode=${p.compileMode}`);
            console.log(`  - ${p.name} (/${p.match}/): ${parts.join(', ')}`);
        }
    }
    process.exit(0);
}

const parsed = parseStrictGlslSpec(targetRaw);
if (!parsed.ok) {
    console.error(`[ERROR] ${parsed.error}`);
    process.exit(1);
}

const apply = Boolean(flags.apply);
const force = Boolean(flags.force);
const updateHeaders = Boolean(flags['update-headers']);

const audit = auditGlslMigration(cfg, parsed.raw);

console.log(`Mode      : ${apply ? 'APPLY' : 'DRY RUN'} (${audit.direction.toUpperCase()})`);
console.log(`Current   : ${audit.current}`);
console.log(`Target    : ${audit.target}`);
console.log(`Headers   : ${updateHeaders ? `update ${audit.headerUpdates.length} file(s)` : `pack.config.json only (${audit.headerUpdates.length} shader file(s) would differ; pass --update-headers to sync them)`}`);
console.log('');

console.log('Allowed Stages on Target Spec:');
for (const s of audit.capabilities.stages) {
    console.log(`  ${s.allowed ? '[OK]     ' : '[BLOCKED]'} ${s.name.padEnd(14)} (.${s.ext}, >=${s.minVersion})`);
}

if (audit.warnings.length > 0) {
    console.log(`\nWarnings (${audit.warnings.length}):`);
    for (const w of audit.warnings) {
        console.log(`  [WARN]  ${w.message}`);
    }
}

if (audit.guards.length > 0) {
    console.log(`\nBreaking-Change Guards (${audit.guards.length}) — developer must update shader code manually:`);
    for (const g of audit.guards) {
        console.log(`  [GUARD] ${g.message}`);
    }
} else {
    console.log('\nBreaking-Change Guards: 0 (no automated breaking hazards detected in shaders/).');
}

if (updateHeaders && audit.headerUpdates.length > 0) {
    console.log(`\nPlanned #version Header Updates (${audit.headerUpdates.length} file(s)):`);
    for (const h of audit.headerUpdates.slice(0, 12)) {
        console.log(`  ${h.file}: #version ${h.from} -> #version ${h.to}${h.note ? ` (${h.note})` : ''}`);
    }
    if (audit.headerUpdates.length > 12) {
        console.log(`  ... and ${audit.headerUpdates.length - 12} more file(s)`);
    }
}

if (audit.skippedOverrides.length > 0) {
    const sample = audit.skippedOverrides.slice(0, 5).map((s) => `${s.file} (${s.reason})`).join('; ');
    console.log(`\nPreserved Stage Overrides: ${audit.skippedOverrides.length} file(s) (e.g. ${sample})`);
}

if (!apply) {
    console.log('\n[DRY RUN] No files modified.');
    if (audit.guards.length > 0) {
        console.log('Resolve the [GUARD] items above or re-run with --apply --force to switch the GLSL spec anyway.');
    } else {
        console.log(`Re-run with --apply${updateHeaders ? '' : ' [--update-headers]'} to apply.`);
    }
    process.exit(0);
}

if (audit.guards.length > 0 && !force) {
    console.error(`\n[BLOCKED] Refusing to apply GLSL change because ${audit.guards.length} breaking-change guard(s) fired.`);
    console.error('The toolkit does not auto-rewrite shader logic; review the [GUARD] locations above or pass --force if you intend to migrate the code manually.');
    process.exit(1);
}

// 1. Update pack.config.json (root or tools/)
const configPath = resolvePackConfigPath(cfg.rootDir, flags);

if (!fs.existsSync(configPath)) {
    console.error(`[ERROR] Config file not found at ${configPath}. Run "node tools/pack/init-pack.mjs --apply" first.`);
    process.exit(1);
}

const configJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
configJson.glslVersion = audit.target;
fs.writeFileSync(configPath, JSON.stringify(configJson, null, 2), 'utf8');
console.log(`\n[WRITE] ${path.relative(cfg.rootDir, configPath).replace(/\\/g, '/')} -> glslVersion = "${audit.target}"`);

// 2. Optionally rewrite #version headers
let updatedCount = 0;
if (updateHeaders) {
    for (const h of audit.headerUpdates) {
        const full = path.join(cfg.rootDir, h.file);
        const raw = fs.readFileSync(full, 'utf8');
        const next = raw.replace(/^([ \t]*#version[ \t]+)([^\r\n]+)$/m, `$1${h.to}`);
        if (next !== raw) {
            fs.writeFileSync(full, next, 'utf8');
            updatedCount++;
        }
    }
    console.log(`[WRITE] Updated #version header in ${updatedCount} shader file(s).`);
}

if (audit.guards.length > 0) {
    console.log('\n[NOTE] Applied with --force despite breaking-change guards. Fix the flagged GLSL files before testing in Iris.');
} else {
    console.log('\nGLSL specification updated! Run "node tools/pack/validate-pack.mjs" to verify.');
}
