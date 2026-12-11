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
    auditGlslMigration,
} from '../lib/glsl-spec.mjs';

const { flags, positional } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
    console.log(`Usage:
  node tools/pipeline/set-glsl.mjs --status
  node tools/pipeline/set-glsl.mjs --to "<version> [profile]" [--update-headers] [--force] [--apply]

Examples:
  node tools/pipeline/set-glsl.mjs --status
  node tools/pipeline/set-glsl.mjs --to "410 compatibility"
  node tools/pipeline/set-glsl.mjs --to "430 compatibility" --update-headers --apply
  node tools/pipeline/set-glsl.mjs --to "330 core" --apply --force

Options:
  --status            Show current GLSL spec and allowed program stages
  --to "<spec>"       Target GLSL spec (versions: ${VALID_GLSL_VERSIONS.join(', ')}; profiles: compatibility | core)
  --update-headers    Also rewrite #version headers in existing shaders (respecting stageOverrides)
  --force             Proceed with --apply even if breaking-change guards were detected
  --apply             Write changes to pack.config.json (and #version headers if --update-headers)`);
    process.exit(0);
}

const cfg = loadPackConfig(process.cwd(), flags);
const targetRaw = flags.to || positional[0] || null;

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
            const desc = ov.omitVersion ? 'omit #version' : (ov.glslVersion || 'custom');
            console.log(`  - ${name}: ${desc}${ov.reason ? ` (${ov.reason})` : ''}`);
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
if (configJson.stageOverrides?.gbuffers_line?.glslVersion) {
    configJson.stageOverrides.gbuffers_line.glslVersion = `${Math.max(audit.targetParsed.number, 330)} core`;
}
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
