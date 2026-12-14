#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Offline Shaderpack & Docs Validator
 * Reusable as both a CLI tool and an imported module (used by tools/dev-server.mjs).
 *
 * Usage:
 *   node tools/pack/validate-pack.mjs
 *   node tools/pack/validate-pack.mjs --no-docs
 *   node tools/pack/validate-pack.mjs --docs-only
 *   node tools/pack/validate-pack.mjs --no-glsl-compile
 *   node tools/pack/validate-pack.mjs --glsl-backend auto|glslang|driver
 *   node tools/pack/validate-pack.mjs --no-glsl-cache
 *   node tools/pack/validate-pack.mjs --glsl-jobs 8
 *   node tools/pack/validate-pack.mjs --log-max 5
 *   node tools/pack/validate-pack.mjs --log-file path/to/validator.log
 *   node tools/pack/validate-pack.mjs --no-log
 *   node tools/pack/validate-pack.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWorldWrapperFile, loadPackConfig, inspectPackArchitecture } from '../lib/pack-config.mjs';
import {
    DEFAULT_GLSL_CACHE_PATH,
    detectGlslCompiler,
    validateGlslStages,
    validateGlslStagesAsync,
} from '../lib/glsl-validator.mjs';
import { parseStrictGlslSpec, resolveProgramGlslPolicy } from '../lib/glsl-spec.mjs';
import { analyzeMcFormatting } from '../lib/mc-format.mjs';
import { analyzeGlslQuirks } from '../lib/glsl-quirks.mjs';
import { SECTION_VALIDATOR_TAGS, writeValidationLog } from '../lib/validator-log.mjs';

function lineAtOffset(text, offset) {
    let line = 1;
    const lim = Math.min(offset, text.length);
    for (let i = 0; i < lim; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

function stripCommentsKeepLines(raw) {
    if (!raw.includes('/*') && !raw.includes('//')) return raw;
    return raw
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\r\n]*/g, '');
}

function findUnbalancedPreprocessor(text) {
    const lines = text.split(/\r?\n/);
    const stack = [];
    let opens = 0;
    let closes = 0;
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (/^\s*#\s*if(?:def|ndef)?\b/.test(l)) {
            opens++;
            stack.push(i + 1);
        } else if (/^\s*#\s*endif\b/.test(l)) {
            closes++;
            if (stack.length > 0) stack.pop();
            else return { opens, closes, line: i + 1, kind: 'extra-endif' };
        }
    }
    if (opens !== closes) {
        return { opens, closes, line: stack[stack.length - 1] || lines.length, kind: 'unclosed-if' };
    }
    return null;
}

function firstDiffLine(a, b) {
    const la = a.split('\n');
    const lb = b.split('\n');
    const n = Math.max(la.length, lb.length);
    for (let i = 0; i < n; i++) {
        if (la[i] !== lb[i]) return i + 1;
    }
    return 1;
}

function parsePropertiesEntries(raw) {
    const lines = raw.split(/\r?\n/);
    const entries = [];
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        const startLine = i + 1;
        while (/(?<!\\)\\[ \t]*$/.test(line) && i + 1 < lines.length) {
            i++;
            line = line.replace(/\\[ \t]*$/, ' ') + lines[i];
        }
        entries.push({ line: startLine, text: line });
    }
    return entries;
}

function stripCodeFencesKeepLines(text) {
    return text.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '));
}

function walkFiles(dir, filterFn = () => true) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full, filterFn));
        else if (filterFn(full, entry.name)) out.push(full);
    }
    return out;
}

async function preloadFilesAsync(files, scanFileCache, warmCache, trustWarmCache, batchSize = 64) {
    const toRead = [];
    for (const f of files) {
        if (scanFileCache.has(f)) continue;
        if (warmCache && trustWarmCache && warmCache.has(f)) {
            scanFileCache.set(f, warmCache.get(f).content);
            continue;
        }
        toRead.push(f);
    }
    for (let i = 0; i < toRead.length; i += batchSize) {
        const chunk = toRead.slice(i, i + batchSize);
        await Promise.all(chunk.map(async (f) => {
            try {
                if (warmCache) {
                    const st = await fs.promises.stat(f);
                    const hit = warmCache.get(f);
                    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
                        scanFileCache.set(f, hit.content);
                        return;
                    }
                    const content = await fs.promises.readFile(f, 'utf8');
                    warmCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, content, clean: null });
                    scanFileCache.set(f, content);
                } else {
                    const content = await fs.promises.readFile(f, 'utf8');
                    scanFileCache.set(f, content);
                }
            } catch {
                // ignore unreadable/missing files; readCached handles fallback
            }
        }));
    }
}

/**
 * Runs the full validation suite and returns a structured report object.
 */
function runValidationPrefix(options = {}, preloadedCache = null) {
    const startMs = Date.now();
    const ROOT = path.resolve(options.rootDir || process.cwd());
    const skipDocs = Boolean(options.skipDocs);
    const docsOnly = Boolean(options.docsOnly);
    const silent = Boolean(options.silent);
    const disabledSet = new Set(options.disabledChecks || []);
    if (skipDocs) disabledSet.add('docs');
    const isEnabled = (id) => !disabledSet.has(id);
    function addSkippedSection(id, title) {
        const validator = SECTION_VALIDATOR_TAGS[id] || id;
        sections.push({ id, validator, title, summary: 'Skipped (paused in scan controls)', status: 'skipped', errors: [], warnings: [] });
    }

    let cfg;
    try {
        cfg = loadPackConfig(ROOT);
    } catch {
        cfg = {
            rootDir: ROOT,
            shadersDir: path.join(ROOT, 'shaders'),
            extraWrapperExts: [],
            referenceWorld: 'world0',
        };
    }

    const SHADERS = cfg.shadersDir;
    const extraExts = cfg.extraWrapperExts || [];
    const warmCache = options.warmCache instanceof Map ? options.warmCache : null;
    const trustWarmCache = Boolean(options.trustWarmCache && warmCache);
    const scanFileCache = preloadedCache instanceof Map ? preloadedCache : new Map();
    const scanCleanCache = new Map();
    const existsCache = new Map();

    function readCached(filePath) {
        if (scanFileCache.has(filePath)) return scanFileCache.get(filePath);
        if (warmCache) {
            const hit = warmCache.get(filePath);
            if (trustWarmCache && hit) {
                scanFileCache.set(filePath, hit.content);
                return hit.content;
            }
            try {
                const st = fs.statSync(filePath);
                if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
                    scanFileCache.set(filePath, hit.content);
                    return hit.content;
                }
                const content = fs.readFileSync(filePath, 'utf8');
                warmCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, content, clean: null });
                scanFileCache.set(filePath, content);
                return content;
            } catch {
                // fall through to direct read
            }
        }
        const content = fs.readFileSync(filePath, 'utf8');
        scanFileCache.set(filePath, content);
        return content;
    }

    function readClean(filePath) {
        if (scanCleanCache.has(filePath)) return scanCleanCache.get(filePath);
        const content = readCached(filePath);
        if (warmCache) {
            const hit = warmCache.get(filePath);
            if (hit && hit.content === content && typeof hit.clean === 'string') {
                scanCleanCache.set(filePath, hit.clean);
                return hit.clean;
            }
            const clean = stripCommentsKeepLines(content.replace(/^\uFEFF/, ''));
            if (hit && hit.content === content) hit.clean = clean;
            scanCleanCache.set(filePath, clean);
            return clean;
        }
        const clean = stripCommentsKeepLines(content.replace(/^\uFEFF/, ''));
        scanCleanCache.set(filePath, clean);
        return clean;
    }

    function existsCached(filePath) {
        if (existsCache.has(filePath)) return existsCache.get(filePath);
        const ok = fs.existsSync(filePath);
        existsCache.set(filePath, ok);
        return ok;
    }

    const sections = [];
    let currentSection = null;
    let totalErrors = 0;
    let totalWarnings = 0;

    function rel(p) {
        return path.relative(ROOT, p).replace(/\\/g, '/');
    }

    function beginSection(id, title, validatorOverride = null) {
        const validator = validatorOverride || SECTION_VALIDATOR_TAGS[id] || id;
        currentSection = { id, validator, title, summary: '', status: 'pass', errors: [], warnings: [] };
        sections.push(currentSection);
        if (!silent) console.log(`\n=== ${title} [${validator}] ===`);
    }

    function endSection(summary) {
        currentSection.summary = summary;
        currentSection.status = currentSection.errors.length > 0
            ? 'fail'
            : (currentSection.warnings.length > 0 ? 'warn' : 'pass');
        if (!silent) console.log(`  ${summary}`);
    }

    function formatCliDiag(message, file, line) {
        if (!file) return message;
        const loc = `${file}${line ? `:${line}` : ''}`;
        if (message.startsWith(loc) || message.startsWith(file) || message.includes(`ERROR: ${loc}`)) {
            return message;
        }
        return `${loc} — ${message}`;
    }

    function err(message, file = null, line = null, validator = null) {
        totalErrors++;
        const tag = validator || currentSection.validator || currentSection.id;
        currentSection.errors.push({ message, file, line, validator: tag });
        if (!silent) console.error(`  [ERROR][${tag}] ${formatCliDiag(message, file, line)}`);
    }

    function warn(message, file = null, line = null, validator = null) {
        totalWarnings++;
        const tag = validator || currentSection.validator || currentSection.id;
        currentSection.warnings.push({ message, file, line, validator: tag });
        if (!silent) console.warn(`  [WARN] [${tag}] ${formatCliDiag(message, file, line)}`);
    }

    function getWorldDirs() {
        if (!fs.existsSync(SHADERS)) return [];
        return fs.readdirSync(SHADERS, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^world-?\d+$/.test(d.name))
            .map((d) => d.name)
            .sort();
    }

    let shaderFiles = [];
    let uniqueShaderFiles = [];
    const arch = inspectPackArchitecture(ROOT);

    if (!docsOnly && !arch.hasShaders) {
        beginSection('includes', '1. Shaderpack Setup & Architecture');
        if (arch.status === 'incompatible') {
            for (const w of arch.warnings) err(w.message, null, null);
            endSection('Incompatible shaderpack format detected (not an Iris/OptiFine shaders/ layout).');
        } else {
            warn('No shaders/ directory found yet. Run "node tools/pack/init-pack.mjs --scaffold --apply" (or use the Dashboard Setup Banner) to scaffold a new shaderpack.', null, null);
            endSection('Uninitialized workspace (no shaders/ folder yet).');
        }
    } else if (!docsOnly) {
        const needsShaderWalk = isEnabled('includes') || isEnabled('ids') || isEnabled('lang') || isEnabled('quirks') || isEnabled('glslCompile');
        const allShaderDirFiles = needsShaderWalk
            ? (Array.isArray(options._prewalkedShaderFiles) ? options._prewalkedShaderFiles : walkFiles(SHADERS))
            : [];
        shaderFiles = [];
        const jsonFiles = [];
        for (const f of allShaderDirFiles) {
            existsCache.set(f, true);
            if (/\.(glsl|vsh|fsh|csh|gsh|tcs|tes|vert|frag|comp)$/i.test(f)) shaderFiles.push(f);
            else if (/\.json$/i.test(f)) jsonFiles.push(f);
        }
        const worldDirs = getWorldDirs();
        const propsPath = path.join(SHADERS, 'shaders.properties');
        const propsText = (isEnabled('contracts') || isEnabled('lang')) && existsCached(propsPath) ? readCached(propsPath) : '';

        // Pre-compute world wrapper parity (cached across watch scans unless a world file changed or interval reached)
        // so Suites 1 (includes), 4 (ids), and 9 (quirks) can safely skip verified-identical clone wrappers.
        const refWorld = cfg.referenceWorld && worldDirs.includes(cfg.referenceWorld) ? cfg.referenceWorld : worldDirs[0];
        const worldParityState = options.worldParityState && typeof options.worldParityState === 'object' ? options.worldParityState : null;
        const parityVerifyInterval = Math.max(1, Number(options.parityVerifyInterval || 20));
        let worldsSectionResult = null;
        let verifiedDivergentWrappers = null; // Set<absPath> when wrapper parity has been verified

        function evaluateWorldParity() {
            const wErrors = [];
            const wWarnings = [];
            const divergentAbs = new Set();
            let refWrapperCount = 0;

            const changedList = Array.isArray(options.changedFiles) ? options.changedFiles : null;
            const normP = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
            const canReuseCachedParity = Boolean(
                worldParityState
                && worldParityState.verified
                && worldParityState.refWorld === refWorld
                && worldParityState.worldCount === worldDirs.length
                && changedList !== null
                && (worldParityState.scansSinceFull || 0) < parityVerifyInterval
            );

            if (canReuseCachedParity) {
                const touchesWorldOrDimProps = changedList.some((f) => {
                    const r = rel(f);
                    return r === 'shaders/dimension.properties' || /^shaders\/world-?\d+\//.test(r);
                });
                if (!touchesWorldOrDimProps) {
                    worldParityState.scansSinceFull = (worldParityState.scansSinceFull || 0) + 1;
                    return {
                        errors: worldParityState.errors,
                        warnings: worldParityState.warnings,
                        summary: `${worldParityState.baseSummary} (cached parity ${worldParityState.scansSinceFull}/${parityVerifyInterval})`,
                        divergentAbs: new Set(worldParityState.divergentAbs),
                    };
                }
            }

            if (worldDirs.length > 0 && !arch.usesSdvWrapperMain) {
                wWarnings.push({
                    message: 'Non-SDV multi-dimension architecture detected (missing main/, world.glsl, or lib/dimension/worldResolver.glsl). Skipped SDV wrapper-parity checks; do not run sync-worlds.mjs or sync-dim-options.mjs on this pack.',
                    file: 'shaders',
                    line: null,
                });
            } else if (refWorld) {
                const refDir = path.join(SHADERS, refWorld);
                const refWrappers = fs.readdirSync(refDir).filter((f) => isWorldWrapperFile(f, extraExts)).sort();
                refWrapperCount = refWrappers.length;
                const refSet = new Set(refWrappers);
                const refNormMap = new Map();
                for (const f of refWrappers) {
                    refNormMap.set(f, readCached(path.join(refDir, f)).replace(/\r\n/g, '\n'));
                }

                for (const w of worldDirs) {
                    if (w === refWorld) continue;
                    const wDir = path.join(SHADERS, w);
                    const wWrappers = fs.readdirSync(wDir).filter((f) => isWorldWrapperFile(f, extraExts)).sort();
                    const wSet = new Set(wWrappers);

                    for (const f of refWrappers) {
                        const wAbs = path.join(wDir, f);
                        if (!wSet.has(f)) {
                            wErrors.push({
                                message: `Missing wrapper "${f}" in shaders/${w}/ (present in reference ${refWorld}/); run sync-worlds.mjs --apply to mirror.`,
                                file: `shaders/${w}/${f}`,
                                line: null,
                            });
                        } else {
                            const a = refNormMap.get(f);
                            const b = readCached(wAbs).replace(/\r\n/g, '\n');
                            if (a !== b) {
                                divergentAbs.add(normP(wAbs));
                                const dLine = firstDiffLine(a, b);
                                if (a.trimEnd() === b.trimEnd()) {
                                    wWarnings.push({
                                        message: `Wrapper differs from ${refWorld}/${f} by trailing newline only (run sync-worlds.mjs --apply to align).`,
                                        file: `shaders/${w}/${f}`,
                                        line: dLine,
                                    });
                                } else {
                                    wErrors.push({
                                        message: `Wrapper content diverges from reference ${refWorld}/${f} starting at line ${dLine}; sync with sync-worlds.mjs --apply.`,
                                        file: `shaders/${w}/${f}`,
                                        line: dLine,
                                    });
                                }
                            }
                        }
                    }
                    for (const f of wWrappers) {
                        if (!refSet.has(f)) {
                            divergentAbs.add(normP(path.join(wDir, f)));
                            wWarnings.push({
                                message: `Extra wrapper "${f}" in shaders/${w}/ does not exist in reference ${refWorld}/ (promote with sync-worlds.mjs --promote if intentional).`,
                                file: `shaders/${w}/${f}`,
                                line: 1,
                            });
                        }
                    }
                }
            }

            const dimPropsPath = path.join(SHADERS, 'dimension.properties');
            if (fs.existsSync(dimPropsPath)) {
                const dimRaw = readCached(dimPropsPath);
                const seenDimIds = new Map();
                for (const entry of parsePropertiesEntries(dimRaw)) {
                    const dm = entry.text.match(/^\s*dimension\.(world-?\d+)\s*=\s*(.+)$/);
                    if (!dm) continue;
                    const [, wFolder, rhs] = dm;
                    if (!worldDirs.includes(wFolder)) {
                        wErrors.push({
                            message: `dimension.properties maps "${wFolder}", but folder shaders/${wFolder}/ does not exist.`,
                            file: 'shaders/dimension.properties',
                            line: entry.line,
                        });
                    }
                    for (const id of rhs.trim().split(/\s+/).filter(Boolean)) {
                        if (seenDimIds.has(id)) {
                            const prev = seenDimIds.get(id);
                            wErrors.push({
                                message: `Duplicate dimension ID "${id}" mapped to both ${prev.folder} (line ${prev.line}) and ${wFolder}.`,
                                file: 'shaders/dimension.properties',
                                line: entry.line,
                            });
                        } else {
                            seenDimIds.set(id, { folder: wFolder, line: entry.line });
                        }
                    }
                }
            }

            const baseSummary = `Checked ${worldDirs.length} dimension folders (${refWrapperCount} wrappers each) and dimension.properties.`;
            if (worldParityState && arch.usesSdvWrapperMain && refWorld) {
                worldParityState.verified = true;
                worldParityState.refWorld = refWorld;
                worldParityState.worldCount = worldDirs.length;
                worldParityState.scansSinceFull = 0;
                worldParityState.baseSummary = baseSummary;
                worldParityState.errors = wErrors;
                worldParityState.warnings = wWarnings;
                worldParityState.divergentAbs = [...divergentAbs];
            }
            return { errors: wErrors, warnings: wWarnings, summary: baseSummary, divergentAbs: arch.usesSdvWrapperMain && refWorld ? divergentAbs : null };
        }

        if (isEnabled('worlds')) {
            worldsSectionResult = evaluateWorldParity();
            verifiedDivergentWrappers = worldsSectionResult.divergentAbs;
        } else if (worldParityState?.verified && worldParityState.refWorld === refWorld && arch.usesSdvWrapperMain) {
            verifiedDivergentWrappers = new Set(worldParityState.divergentAbs || []);
        }

        const normPath = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
        const isIdenticalCloneWrapper = (absFile) => {
            if (!verifiedDivergentWrappers || !refWorld) return false;
            const r = rel(absFile);
            const m = r.match(/^shaders\/(world-?\d+)\/([^/]+)$/);
            if (!m || m[1] === refWorld || m[2].toLowerCase() === 'world.glsl') return false;
            if (!isWorldWrapperFile(m[2], extraExts)) return false;
            return !verifiedDivergentWrappers.has(normPath(absFile));
        };
        uniqueShaderFiles = verifiedDivergentWrappers
            ? shaderFiles.filter((f) => !isIdenticalCloneWrapper(f))
            : shaderFiles;
        const uniqueJsonFiles = verifiedDivergentWrappers
            ? jsonFiles.filter((f) => !isIdenticalCloneWrapper(f))
            : jsonFiles;

        // 1. #include resolution & GLSL preprocessor #if/#endif balance
        if (isEnabled('includes')) {
        beginSection('includes', '1. GLSL #include & Preprocessor Balance');
        let includeCount = 0;

        const linkedStageExts = new Set(['vsh', 'vert', 'fsh', 'frag', 'gsh', 'geom', 'tcs', 'tes']);
        const programVersions = new Map(); // "<dir>/<stem>" -> Map<versionStr, relFile[]>

        for (const file of [...uniqueShaderFiles, ...uniqueJsonFiles]) {
            const raw = readCached(file);
            const lines = raw.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!line.includes('#include')) continue;
                const m = line.match(/^\s*#include\s+"([^"]+)"/);
                if (!m) continue;
                includeCount++;
                const inc = m[1];
                const target = inc.startsWith('/')
                    ? path.join(SHADERS, inc.slice(1))
                    : path.join(path.dirname(file), inc);
                if (!existsCached(target)) {
                    err(`Missing #include "${inc}" — resolved path "${rel(target)}" does not exist.`, rel(file), i + 1);
                }
            }

            if (!file.endsWith('.json')) {
                const relFile = rel(file);
                const stripped = readClean(file);
                if (stripped.includes('#')) {
                    const unbal = findUnbalancedPreprocessor(stripped);
                    if (unbal) {
                        const detail = unbal.kind === 'extra-endif'
                            ? 'unexpected #endif with no matching #if/#ifdef/#ifndef'
                            : 'unclosed #if/#ifdef/#ifndef block (missing matching #endif)';
                        err(`Unbalanced preprocessor directives (${unbal.opens} #if* vs ${unbal.closes} #endif): ${detail}.`, relFile, unbal.line);
                    }
                }
                // Guard: never #ifdef WORLD_<FLAG> (flags are always defined as 0 or 1; must test == 1)
                if (stripped.includes('WORLD_')) {
                    for (const badIfdef of stripped.matchAll(/^\s*#\s*ifn?def\s+(WORLD_(?:SKYBOX|CLOUDS|WEATHER|DAYCYCLE|SKYLIGHT|LIGHT|STARS|AETHER|SKYGROUND|VANILLAFOG))\b/gm)) {
                        const ln = lineAtOffset(stripped, badIfdef.index);
                        err(`Uses #ifdef/#ifndef on numeric dimension flag ${badIfdef[1]} (always defined as 0 or 1); replace with "#if ${badIfdef[1]} == 1".`, relFile, ln);
                    }
                }
                // Guard: shared main/ and lib/ code must never read prefixed WORLD0_ / WORLDn1_ macros
                if ((relFile.startsWith('shaders/main/') || relFile.startsWith('shaders/lib/')) && !relFile.endsWith('/worldResolver.glsl') && stripped.includes('WORLD')) {
                    for (const badPref of stripped.matchAll(/\b(WORLDn?\d+_[A-Z0-9_]+)\b/g)) {
                        const ln = lineAtOffset(stripped, badPref.index);
                        err(`Shared code reads dimension-prefixed macro ${badPref[1]} directly; use the unprefixed WORLD_* macro from worldResolver.glsl instead.`, relFile, ln);
                    }
                }
                // Guard: enforce per-program GLSL policy (omitVersion, requiredProfile, minGlslVersion, pinned glslVersion)
                // and collect linked-stage #version per program to enforce counterpart parity
                const fileExt = path.extname(file).slice(1).toLowerCase();
                const fileStem = path.basename(file, path.extname(file));
                const policy = resolveProgramGlslPolicy(fileStem, fileExt, cfg);
                if (policy.omitVersion) {
                    const vmOmit = stripped.includes('#version') ? stripped.match(/^\s*#version\b/m) : null;
                    if (vmOmit) {
                        const ln = lineAtOffset(stripped, vmOmit.index);
                        warn(`Declares #version even though pack configuration marks "${fileStem}" as omitVersion (${policy.omitVersionReason}); remove #version so the host mod can inject it.`, relFile, ln);
                    }
                } else if (linkedStageExts.has(fileExt) || fileExt === 'csh' || fileExt === 'comp') {
                    const vm = stripped.match(/^\s*#version\s+([^\r\n]+)/m);
                    if (vm) {
                        const vLine = lineAtOffset(stripped, vm.index);
                        const rawVer = vm[1].trim().replace(/\s+/g, ' ');
                        const normVer = rawVer.toLowerCase();
                        const parsedVer = parseStrictGlslSpec(rawVer);
                        if (policy.requiredProfile && parsedVer.ok && parsedVer.profile !== policy.requiredProfile) {
                            err(`GLSL profile mismatch: "${fileStem}" requires "${policy.requiredProfile}" profile (${policy.reason || 'stage policy'}), found "#version ${rawVer}".`, relFile, vLine);
                        }
                        if (policy.minGlslVersion && parsedVer.ok) {
                            const minP = parseStrictGlslSpec(policy.minGlslVersion);
                            if (minP.ok && parsedVer.number < minP.number) {
                                err(`GLSL version too low: declares "#version ${rawVer}", below required minimum "${minP.raw}" (${policy.reason || 'minGlslVersion'}).`, relFile, vLine);
                            }
                        }
                        if (policy.pinnedGlslVersion && parsedVer.ok) {
                            const pinP = parseStrictGlslSpec(policy.pinnedGlslVersion);
                            if (pinP.ok && parsedVer.raw !== pinP.raw) {
                                err(`GLSL version drift: declares "#version ${rawVer}", expected pinned "${pinP.raw}" (${policy.reason || 'stageOverrides'}).`, relFile, vLine);
                            }
                        }
                        if (linkedStageExts.has(fileExt)) {
                            const progKey = `${path.dirname(relFile)}/${fileStem}`;
                            if (!programVersions.has(progKey)) programVersions.set(progKey, new Map());
                            const vMap = programVersions.get(progKey);
                            if (!vMap.has(normVer)) vMap.set(normVer, []);
                            vMap.get(normVer).push({ file: relFile, line: vLine });
                        }
                    } else if (policy.compileMode !== 'snippet' && policy.requiredProfile) {
                        err(`Missing #version directive (stage policy requires GLSL ${policy.requiredProfile} profile).`, relFile, 1);
                    }
                }
            }
        }
        // Verify every program's linked stages (.vsh/.fsh/.gsh/.tcs/.tes) share the exact same #version
        for (const [progKey, vMap] of programVersions) {
            if (vMap.size > 1) {
                const details = [...vMap.entries()].map(([v, fsList]) => `"${v}" (${fsList.map((f) => `${path.basename(f.file)}:${f.line}`).join(', ')})`).join(' vs ');
                const firstEntry = [...vMap.values()][0][0];
                err(`Mismatched GLSL #version across linked stages of ${progKey}: ${details}. All linked stages in a program must declare the same #version.`, firstEntry.file, firstEntry.line);
            }
        }
        const skippedClones = (shaderFiles.length + jsonFiles.length) - (uniqueShaderFiles.length + uniqueJsonFiles.length);
        const cloneNote = skippedClones > 0 ? ` (${skippedClones} verified-identical world clones skipped)` : '';
        endSection(`Checked ${includeCount} #include directives, #if/#endif balance, and stage #version parity across ${uniqueShaderFiles.length + uniqueJsonFiles.length} files${cloneNote}.`);
        } else { addSkippedSection('includes', '1. GLSL #include & Preprocessor Balance'); }

        // 2. Dimension folder wrapper parity & dimension.properties
        if (isEnabled('worlds') && worldsSectionResult) {
            beginSection('worlds', '2. Dimension Wrapper Parity & dimension.properties');
            for (const e of worldsSectionResult.errors) err(e.message, e.file, e.line);
            for (const w of worldsSectionResult.warnings) warn(w.message, w.file, w.line);
            endSection(worldsSectionResult.summary);
        } else { addSkippedSection('worlds', '2. Dimension Wrapper Parity & dimension.properties'); }

        // 3. Per-dimension world.glsl <-> worldResolver.glsl parity
        if (isEnabled('dimOptions')) {
        beginSection('dimOptions', '3. Per-Dimension Option Parity');
        const resolverPath = path.join(SHADERS, 'lib/dimension/worldResolver.glsl');
        let optionCount = 0;
        if (existsCached(resolverPath)) {
            const resolverText = readCached(resolverPath);
            const resolverSuffixes = [...resolverText.matchAll(/^#define\s+WORLD_([A-Z0-9_]+)\s+W_SYM\(_([A-Z0-9_]+)\)/gm)]
                .map((m) => m[2]);
            const resolverSet = new Set(resolverSuffixes);
            optionCount = resolverSet.size;

            const worldPrefixes = new Map(); // prefix -> { world, line }
            for (const w of worldDirs) {
                const wgPath = path.join(SHADERS, w, 'world.glsl');
                const wgRel = `shaders/${w}/world.glsl`;
                if (!existsCached(wgPath)) {
                    err(`Missing required dimension configuration file ${wgRel}.`, wgRel, null);
                    continue;
                }
                const text = readCached(wgPath);
                const idMatch = text.match(/^#define\s+WORLD_ID\s+(-?\d+)/m);
                const prefMatch = text.match(/^#define\s+WORLD_PREFIX\s+([A-Za-z0-9_]+)/m);
                if (!idMatch) err(`Missing "#define WORLD_ID <n>" in ${wgRel} (required by worldResolver.glsl).`, wgRel, 1);
                if (!prefMatch) {
                    err(`Missing "#define WORLD_PREFIX <PREFIX>" in ${wgRel} (required by worldResolver.glsl).`, wgRel, 1);
                    continue;
                }
                const prefix = prefMatch[1];
                const prefLine = lineAtOffset(text, prefMatch.index);
                if (worldPrefixes.has(prefix)) {
                    const prev = worldPrefixes.get(prefix);
                    err(`Duplicate WORLD_PREFIX "${prefix}" — already used by shaders/${prev.world}/world.glsl:${prev.line}.`, wgRel, prefLine);
                } else {
                    worldPrefixes.set(prefix, { world: w, line: prefLine });
                }

                const definedSuffixLines = new Map();
                const rx = new RegExp(`^#define\\s+${prefix}_([A-Z0-9_]+)\\b`, 'gm');
                for (const m of text.matchAll(rx)) definedSuffixLines.set(m[1], lineAtOffset(text, m.index));

                for (const s of resolverSet) {
                    if (!definedSuffixLines.has(s)) {
                        err(`Missing per-dimension option "#define ${prefix}_${s}" (expected by shaders/lib/dimension/worldResolver.glsl).`, wgRel, prefLine);
                    }
                }
                for (const [s, ln] of definedSuffixLines) {
                    if (!resolverSet.has(s)) {
                        warn(`Defines "${prefix}_${s}", which is not mapped in shaders/lib/dimension/worldResolver.glsl (unused or missing resolver entry).`, wgRel, ln);
                    }
                }
            }
        }
        endSection(`Checked ${optionCount} options across ${worldDirs.length} world.glsl files.`);
        } else { addSkippedSection('dimOptions', '3. Per-Dimension Option Parity'); }

        // 4. block.properties & entity.properties safety
        if (isEnabled('ids')) {
        beginSection('ids', '4. Block & Entity ID Safety');
        function parsePropertiesIds(propPath, kind, maxId) {
            const ids = new Map(); // id -> line
            const seenTokens = new Map(); // tok -> { id, line }
            if (!existsCached(propPath)) return ids;
            const raw = readCached(propPath);
            const propRel = rel(propPath);
            // Guard: Iris .properties preprocessor does not support #elif / #else if and requires balanced #if/#endif
            for (const em of raw.matchAll(/^\s*#\s*(?:elif|else\s+if)\b/gm)) {
                err(`Uses unsupported "${em[0].trim()}" directive — Iris .properties preprocessor only supports #if/#ifdef/#ifndef/#else/#endif.`, propRel, lineAtOffset(raw, em.index));
            }
            const unbal = findUnbalancedPreprocessor(raw);
            if (unbal) {
                err(`Unbalanced preprocessor directives (${unbal.opens} #if* vs ${unbal.closes} #endif): ${unbal.kind === 'extra-endif' ? 'extra #endif' : 'unclosed #if*'}.`, propRel, unbal.line);
            }
            for (const entry of parsePropertiesEntries(raw)) {
                const m = entry.text.match(/^\s*(?:block|entity)\.(\d+)\s*=\s*(.*)$/);
                if (!m) continue;
                const id = Number(m[1]);
                if (id > maxId) {
                    err(`${kind}.${id} exceeds maximum Iris ID limit of ${maxId}.`, propRel, entry.line);
                }
                if (ids.has(id)) {
                    err(`Duplicate ID ${kind}.${id} (previously defined on line ${ids.get(id)}).`, propRel, entry.line);
                } else {
                    ids.set(id, entry.line);
                }
                for (const tok of m[2].trim().split(/\s+/).filter(Boolean)) {
                    if (seenTokens.has(tok) && seenTokens.get(tok).id !== id) {
                        const prev = seenTokens.get(tok);
                        err(`Duplicate ${kind} "${tok}" appears in both ${kind}.${prev.id} (line ${prev.line}) and ${kind}.${id}; each entry must belong to exactly one ID.`, propRel, entry.line);
                    } else {
                        seenTokens.set(tok, { id, line: entry.line });
                    }
                    if (kind === 'block' && id >= 12600 && id <= 13399 && tok.startsWith('#')) {
                        err(`block.${id} uses tag "${tok}" inside complex per-pixel range 12600..13399 (tags are only permitted for simple materials).`, propRel, entry.line);
                    }
                }
            }
            return ids;
        }
        const blockIds = parsePropertiesIds(path.join(SHADERS, 'block.properties'), 'block', 32767);
        const entityIds = parsePropertiesIds(path.join(SHADERS, 'entity.properties'), 'entity', 32767);

        // Guard: block.properties and entity.properties MUST NEVER share any numeric ID (clashes in integratedPBR.glsl!)
        for (const [id, bLine] of blockIds) {
            if (entityIds.has(id)) {
                err(`Cross-file iPBR ID clash: ID ${id} is defined in BOTH block.properties (line ${bLine}) and entity.properties (line ${entityIds.get(id)}).`, 'shaders/block.properties', bLine);
            }
        }

        for (const file of uniqueShaderFiles) {
            const raw = readCached(file);
            if (!raw.includes('blockId') && !raw.includes('blockEntityId') && !raw.includes('entityId')) continue;
            const text = readClean(file);
            if (text.includes('blockId') || text.includes('blockEntityId')) {
                for (const m of text.matchAll(/\b(?:blockId|blockEntityId)\s*(?:==|!=)\s*(\d{4,5})\b/g)) {
                    const id = Number(m[1]);
                    if (blockIds.size > 0 && !blockIds.has(id)) {
                        err(`References undefined block ID ${id} (not declared in shaders/block.properties).`, rel(file), lineAtOffset(text, m.index));
                    }
                }
            }
            if (text.includes('entityId')) {
                for (const m of text.matchAll(/\bentityId\s*(?:==|!=)\s*(\d{4,5})\b/g)) {
                    const id = Number(m[1]);
                    if (entityIds.size > 0 && !entityIds.has(id)) {
                        err(`References undefined entity ID ${id} (not declared in shaders/entity.properties).`, rel(file), lineAtOffset(text, m.index));
                    }
                }
            }
        }
        endSection(`Checked ${blockIds.size} block IDs and ${entityIds.size} entity IDs (unique, no cross-file overlap, no tags in complex IDs).`);
        } else { addSkippedSection('ids', '4. Block & Entity ID Safety'); }

        // 5. shaders.properties, buffer contracts & toolkitVersion coherence checks
        if (isEnabled('contracts')) {
        beginSection('contracts', '5. Pipeline & Buffer Contracts');
        for (const w of arch.warnings || []) {
            if (w.id && (w.id.startsWith('toolkit-') || w.id.endsWith('toolkit-version'))) {
                if (w.severity === 'fail') err(w.message, arch.configRel, 1);
                else warn(w.message, arch.configRel, 1);
            }
        }
        const finalPath = path.join(SHADERS, 'main/final.glsl');
        const finalText = existsCached(finalPath) ? readCached(finalPath) : '';

        const col0SizeM = propsText.match(/^\s*size\.buffer\.colortex0\s*=/m);
        if (col0SizeM) {
            err('Resizing colortex0 is forbidden (linked to depth bugs on macOS Apple GPUs); keep colortex0 at full resolution.', 'shaders/shaders.properties', lineAtOffset(propsText, col0SizeM.index));
        }
        for (const em of propsText.matchAll(/^\s*#\s*(?:elif|else\s+if)\b/gm)) {
            err(`Uses unsupported "${em[0].trim()}" directive — Iris shaders.properties does not support #elif/#else if.`, 'shaders/shaders.properties', lineAtOffset(propsText, em.index));
        }
        const spUnbal = findUnbalancedPreprocessor(propsText);
        if (spUnbal) {
            err(`Unbalanced preprocessor directives in shaders.properties (${spUnbal.opens} #if* vs ${spUnbal.closes} #endif): ${spUnbal.kind === 'extra-endif' ? 'extra #endif' : 'unclosed #if*'}.`, 'shaders/shaders.properties', spUnbal.line);
        }
        const clearM = finalText.match(/^\s*const\s+bool\s+(colortex[01]Clear)\s*=\s*false/m);
        if (clearM) {
            err(`Disabling ${clearM[1]} breaks pipeline invariants — colortex0 and colortex1 clears must stay enabled.`, 'shaders/main/final.glsl', lineAtOffset(finalText, clearM.index));
        }
        for (const m of propsText.matchAll(/^\s*program\.[^=]*(gbuffers_|deferred)[^=]*\.enabled\s*=/gm)) {
            err(`Disabling gbuffers/deferred pass "${m[0].trim()}" in shaders.properties is forbidden; discard geometry in GLSL instead.`, 'shaders/shaders.properties', lineAtOffset(propsText, m.index));
        }

        const compWorlds = new Map();
        const compFirstLine = new Map();
        for (const m of propsText.matchAll(/^\s*program\.(world-?\d+)\/(composite\d*)\.enabled\s*=/gm)) {
            const [, w, comp] = m;
            if (!compWorlds.has(comp)) {
                compWorlds.set(comp, new Set());
                compFirstLine.set(comp, lineAtOffset(propsText, m.index));
            }
            compWorlds.get(comp).add(w);
        }
        for (const [comp, set] of compWorlds) {
            for (const w of worldDirs) {
                if (!set.has(w)) {
                    err(`Missing "program.${w}/${comp}.enabled" rule in shaders.properties (composite enable groups must cover every dimension folder).`, 'shaders/shaders.properties', compFirstLine.get(comp) || null);
                }
            }
        }
        // Check Iris options screen cols x 8 layout cap (max 16 slots for 2 cols so Iris never breaks layout)
        const propsEntries = parsePropertiesEntries(propsText);
        const screenCols = new Map();
        for (const entry of propsEntries) {
            const cm = entry.text.match(/^\s*(screen(?:\.[A-Za-z0-9_]+)?)\.columns\s*=\s*(\d+)/);
            if (cm) screenCols.set(cm[1], Number(cm[2]));
        }
        let screenCount = 0;
        const screenGraph = new Map(); // screenId ('ROOT' | name) -> subScreenIds[]
        const screenDefLine = new Map(); // screenId -> line
        for (const entry of propsEntries) {
            const m = entry.text.match(/^\s*(screen(?:\.([A-Za-z0-9_]+))?)\s*=\s*(.+)$/);
            if (!m) continue;
            const [, screenKey, subName, rhs] = m;
            screenCount++;
            const cols = screenCols.get(screenKey) ?? 2;
            const maxSlots = cols * 8;
            const toks = rhs.trim().split(/\s+/).filter(Boolean);
            const slots = toks.length;
            if (slots > maxSlots) {
                err(`${screenKey} has ${slots} slots, exceeding the ${cols}x8 = ${maxSlots} Iris menu slot limit (move items to a sub-screen or adjust .columns).`, 'shaders/shaders.properties', entry.line);
            }
            if (screenKey === 'screen.CONFIGURATION' && toks.includes('[DIM999]') && toks.includes('[BLOCK_LIGHT_COLOR]') && toks.length >= 4) {
                const tail = toks.slice(-4);
                if (tail[0] !== '<empty>' || tail[1] !== '<empty>' || tail[2] !== '[DIM999]' || tail[3] !== '[BLOCK_LIGHT_COLOR]') {
                    warn('screen.CONFIGURATION should end with "<empty> <empty> [DIM999] [BLOCK_LIGHT_COLOR]" to preserve SDV menu conventions.', 'shaders/shaders.properties', entry.line);
                }
            }
            const nodeId = subName || 'ROOT';
            screenDefLine.set(nodeId, entry.line);
            const children = [];
            const seenChild = new Set();
            for (const tok of toks) {
                const subM = tok.match(/^\[([A-Za-z0-9_]+)\]$/);
                if (!subM) continue;
                if (seenChild.has(subM[1])) {
                    warn(`${screenKey} links to sub-screen [${subM[1]}] more than once (remove duplicate button).`, 'shaders/shaders.properties', entry.line);
                }
                seenChild.add(subM[1]);
                children.push(subM[1]);
            }
            screenGraph.set(nodeId, children);
        }
        // BFS reachability from root screen: catch orphaned/unlinked screens after reorganizing into sub-groups
        if (screenGraph.has('ROOT')) {
            const reachable = new Set(['ROOT']);
            const queue = ['ROOT'];
            while (queue.length > 0) {
                const cur = queue.shift();
                for (const nxt of screenGraph.get(cur) || []) {
                    if (!reachable.has(nxt)) {
                        reachable.add(nxt);
                        queue.push(nxt);
                    }
                }
            }
            for (const id of screenGraph.keys()) {
                if (!reachable.has(id)) {
                    warn(`screen.${id} is unreachable from the root screen (add [${id}] to a parent screen or remove the orphaned screen).`, 'shaders/shaders.properties', screenDefLine.get(id) || null);
                }
            }
        }
        endSection(`Checked buffer rules, ${compWorlds.size} composite enable groups across ${worldDirs.length} dimensions, and ${screenCount} menu screens (<=cols x 8).`);
        } else { addSkippedSection('contracts', '5. Pipeline & Buffer Contracts'); }

        // 6. shaders.properties <-> en_US.lang parity & color code audit
        if (isEnabled('lang')) {
        beginSection('lang', '6. Localization (en_US.lang) Parity & Color Rules');
        const langPath = path.join(SHADERS, 'lang/en_US.lang');
        const langKeys = new Set();
        const langKeyLines = new Map();
        const profileOpts = new Set();

        if (existsCached(langPath)) {
            const langText = readCached(langPath);
            const profileSection = propsText.match(/## Profiles[\s\S]*?(?=## Main shader settings screen)/)?.[0] ?? '';
            for (const m of profileSection.matchAll(/(?<![A-Za-z0-9_.])!?([A-Za-z_][A-Za-z0-9_]*)(?::[^\s\\]+)?/g)) {
                const tok = m[1];
                if (!['profile', 'POTATO', 'LOW', 'MEDIUM', 'HIGH', 'ULTRA', 'Profiles'].includes(tok)) {
                    profileOpts.add(tok);
                }
            }

            const langLines = langText.split(/\r?\n/);
            for (let i = 0; i < langLines.length; i++) {
                const line = langLines[i];
                const km = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=(.*)$/);
                if (!km) continue;
                const key = km[1];
                let val = km[2];
                const startLine = i + 1;
                while (/(?<!\\)\\[ \t]*$/.test(val) && i + 1 < langLines.length) {
                    i++;
                    val = val.replace(/\\[ \t]*$/, '') + langLines[i].replace(/^[ \t]+/, '');
                }
                langKeys.add(key);
                if (!langKeyLines.has(key)) langKeyLines.set(key, startLine);
                if (key.endsWith('.comment') || val.includes('§')) {
                    const fmt = analyzeMcFormatting(val);
                    if (fmt.invalidCodes.length > 0) {
                        err(`Invalid Minecraft § code(s) [${fmt.invalidCodes.join(', ')}] in "${key}" (valid codes: §0-§9, §a-§f, §k-§o, §r).`, 'shaders/lang/en_US.lang', startLine);
                    }
                    if (fmt.unclosedSpans > 0 || fmt.strayResets > 0) {
                        err(`Unbalanced § formatting in "${key}" (${fmt.spanCount} styled span(s) vs ${fmt.resetCount} §r reset(s)); close every styled span with §r.`, 'shaders/lang/en_US.lang', startLine);
                    }
                    if (key.endsWith('.comment') && /§[aec]/i.test(val) && key !== 'screen.DEBUG.comment') {
                        const opt = key.replace(/^(option|screen)\./, '').replace(/\.comment$/, '');
                        if (!profileOpts.has(opt)) {
                            err(`Performance color tag (§a/§e/§c) used on "${opt}", which is not controlled by any shaders.properties profile.`, 'shaders/lang/en_US.lang', startLine);
                        }
                    }
                }
            }
            if (/[\r\n]$/.test(langText)) {
                warn('Trailing newline at EOF in shaders/lang/en_US.lang (pack convention requires no final newline).', 'shaders/lang/en_US.lang', langLines.length);
            }

            const propsEntriesLang = parsePropertiesEntries(propsText);
            const usedScreens = new Set();
            const referencedSubScreens = new Map(); // sub -> line in shaders.properties
            const usedOptions = new Map(); // opt -> line in shaders.properties
            const usedProfiles = new Set();
            for (const entry of propsEntriesLang) {
                const pm = entry.text.match(/^\s*profile\.([A-Za-z0-9_]+)\s*=/);
                if (pm) usedProfiles.add(pm[1]);
                const m = entry.text.match(/^\s*screen(?:\.([A-Za-z0-9_]+))?\s*=\s*(.+)$/);
                if (!m) continue;
                const [, screenName, rhs] = m;
                if (screenName) {
                    usedScreens.add(screenName);
                    if (!langKeys.has(`screen.${screenName}`)) {
                        err(`Missing translation key "screen.${screenName}" in shaders/lang/en_US.lang (defined at shaders/shaders.properties:${entry.line}).`, 'shaders/lang/en_US.lang', null);
                    }
                }
                for (const tok of rhs.trim().split(/\s+/)) {
                    if (!tok || tok === '<empty>' || tok === '<profile>') continue;
                    const subM = tok.match(/^\[([A-Za-z0-9_]+)\]$/);
                    if (subM) {
                        if (!referencedSubScreens.has(subM[1])) referencedSubScreens.set(subM[1], entry.line);
                        continue;
                    }
                    if (!usedOptions.has(tok)) usedOptions.set(tok, entry.line);
                    if (!langKeys.has(`option.${tok}`)) {
                        err(`Missing translation key "option.${tok}" in shaders/lang/en_US.lang (referenced on screen${screenName ? '.' + screenName : ''} at shaders/shaders.properties:${entry.line}).`, 'shaders/lang/en_US.lang', null);
                    }
                }
            }
            for (const [sub, refLine] of referencedSubScreens) {
                if (!usedScreens.has(sub)) {
                    err(`Referenced sub-screen [${sub}] has no matching "screen.${sub} = ..." definition in shaders.properties.`, 'shaders/shaders.properties', refLine);
                }
                if (!langKeys.has(`screen.${sub}`)) {
                    err(`Missing translation key "screen.${sub}" in shaders/lang/en_US.lang (referenced as [${sub}] at shaders/shaders.properties:${refLine}).`, 'shaders/lang/en_US.lang', null);
                }
            }
            // Verify every screen option in shaders.properties has a matching #define or const declaration in GLSL
            const declaredGlslOpts = new Set();
            for (const f of shaderFiles) {
                const relF = rel(f);
                if (!relF.startsWith('shaders/lib/') && !relF.startsWith('shaders/main/') && !/\/world-?\d+\/world\.glsl$/i.test(relF)) continue;
                const raw = readCached(f);
                for (const dm of raw.matchAll(/^\s*(?:\/\/\s*)?#define\s+([A-Za-z][A-Za-z0-9_]*)\b/gm)) {
                    declaredGlslOpts.add(dm[1]);
                }
                for (const cm of raw.matchAll(/^\s*const\s+(?:int|float|bool)\s+([A-Za-z][A-Za-z0-9_]*)\s*=/gm)) {
                    declaredGlslOpts.add(cm[1]);
                }
            }
            for (const [opt, optLine] of usedOptions) {
                if (!declaredGlslOpts.has(opt)) {
                    warn(`Option "${opt}" is exposed on an Iris menu screen, but no matching #define or const declaration was found in shaders/lib/, main/, or world.glsl.`, 'shaders/shaders.properties', optLine);
                }
            }
            // Reverse check: flag stale/orphaned keys in en_US.lang no longer used in shaders.properties
            for (const key of langKeys) {
                const km = key.match(/^(screen|option|value|profile|prefix|suffix)\.([A-Za-z0-9_.-]+)$/);
                if (!km) continue;
                const [, kind, rest] = km;
                const kLine = langKeyLines.get(key) || null;
                if (kind === 'profile') {
                    const base = rest.replace(/\.comment$/, '');
                    if (base !== 'comment' && !usedProfiles.has(base)) warn(`Stale translation key "${key}" — profile "${base}" is not defined in shaders.properties.`, 'shaders/lang/en_US.lang', kLine);
                } else if (kind === 'screen') {
                    const base = rest.replace(/\.comment$/, '');
                    if (!usedScreens.has(base)) warn(`Stale translation key "${key}" — screen "${base}" is not defined in shaders.properties.`, 'shaders/lang/en_US.lang', kLine);
                } else if (kind === 'option') {
                    const base = rest.replace(/\.comment$/, '');
                    if (!usedOptions.has(base)) warn(`Stale translation key "${key}" — option "${base}" is not placed on any screen in shaders.properties.`, 'shaders/lang/en_US.lang', kLine);
                } else if (kind === 'value') {
                    const opt = rest.split('.')[0];
                    if (!usedOptions.has(opt)) warn(`Stale translation key "${key}" — option "${opt}" is not placed on any screen in shaders.properties.`, 'shaders/lang/en_US.lang', kLine);
                } else if ((kind === 'prefix' || kind === 'suffix') && !usedOptions.has(rest)) {
                    warn(`Stale translation key "${key}" — option "${rest}" is not placed on any screen in shaders.properties.`, 'shaders/lang/en_US.lang', kLine);
                }
            }
        }
        endSection(`Checked ${langKeys.size} en_US.lang keys (parity, stale keys, and ${profileOpts.size} profile-linked color rules).`);
        } else { addSkippedSection('lang', '6. Localization (en_US.lang) Parity & Color Rules'); }
    }

    // 7. Docs & SVG checks
    if (isEnabled('docs')) {
        beginSection('docs', '7. Documentation & Main Bus SVG');
        const docsDir = path.join(ROOT, '.docs');
        const docFiles = [
            path.join(ROOT, 'DOCUMENTATION.md'),
            path.join(ROOT, 'CONTRIBUTION.md'),
            ...(fs.existsSync(docsDir)
                ? fs.readdirSync(docsDir).filter((f) => f.endsWith('.md') && f !== 'LEGACY.md').map((f) => path.join(docsDir, f))
                : []),
        ].filter((p) => fs.existsSync(p));

        function getAnchors(filePath) {
            const stripped = readCached(filePath).replace(/```[\s\S]*?```/g, '');
            const anchors = new Set();
            const counts = new Map();
            for (const line of stripped.split(/\r?\n/)) {
                const hm = line.match(/^#{1,6}\s+(.+?)\s*$/);
                if (!hm) continue;
                const h = hm[1].trim().toLowerCase().replace(/`/g, '').replace(/[^a-z0-9\s-]/g, '').replace(/\s/g, '-');
                const c = counts.get(h) ?? 0;
                counts.set(h, c + 1);
                anchors.add(c === 0 ? h : `${h}-${c}`);
            }
            return anchors;
        }

        const anchorCache = new Map();
        for (const f of docFiles) {
            const text = readCached(f);
            const relF = rel(f);
            const docLines = text.split(/\r?\n/);
            if (/[\r\n]$/.test(text)) {
                warn(`Trailing newline at EOF in ${relF} (pack convention requires no final newline).`, relF, docLines.length);
            }
            if (f.includes(`${path.sep}.docs${path.sep}`)) {
                if (!/\*\*Scope\*\*:/.test(text) || !/\*\*Related Docs\*\*:/.test(text) || !/^## Contents\r?$/m.test(text)) {
                    err(`Missing standardized .docs/ header in ${relF} (must include **Scope**:, **Related Docs**:, and ## Contents).`, relF, 1);
                }
            }
            const stripped = stripCodeFencesKeepLines(text);
            for (const m of stripped.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
                const target = m[1].trim();
                if (/^(https?:\/\/|mailto:)/.test(target)) continue;
                const linkLine = lineAtOffset(stripped, m.index);
                const [relPart, anc] = target.split('#', 2);
                const dest = relPart ? path.resolve(path.dirname(f), relPart) : f;
                if (!existsCached(dest)) {
                    err(`Broken documentation link "${target}" — target file "${rel(dest)}" does not exist.`, relF, linkLine);
                    continue;
                }
                if (anc) {
                    if (!anchorCache.has(dest)) anchorCache.set(dest, getAnchors(dest));
                    if (!anchorCache.get(dest).has(anc.toLowerCase())) {
                        err(`Broken heading anchor "${target}" — heading "#${anc}" was not found in ${rel(dest)}.`, relF, linkLine);
                    }
                }
            }
        }

        const svgPath = path.join(ROOT, '.docs/assets/buffer-main-bus.svg');
        if (existsCached(docsDir)) {
            if (!existsCached(svgPath)) {
                err('Missing required main-bus schematic .docs/assets/buffer-main-bus.svg.', '.docs/assets/buffer-main-bus.svg', null);
            } else {
                const svgText = readCached(svgPath);
                const svgLines = svgText.split(/\r?\n/);
                if (/[\r\n]$/.test(svgText)) {
                    warn('Trailing newline at EOF in .docs/assets/buffer-main-bus.svg (pack convention requires no final newline).', '.docs/assets/buffer-main-bus.svg', svgLines.length);
                }
                if (!/^<svg\b[^>]*viewBox="[^"]+"/.test(svgText.trim()) || !/<\/svg>\s*$/.test(svgText.trim())) {
                    err('Invalid SVG root in .docs/assets/buffer-main-bus.svg — expected <svg viewBox="..."> ... </svg>.', '.docs/assets/buffer-main-bus.svg', 1);
                }
            }
        }
        endSection(`Checked ${docFiles.length} active docs and main bus SVG.`);
    } else if (!skipDocs) {
        addSkippedSection('docs', '7. Documentation & Main Bus SVG');
    }

    // 9. Cross-vendor GLSL Driver Quirks (shaderLABS Compiler Behavior Notes)
    if (!docsOnly && isEnabled('quirks') && arch.hasShaders) {
        beginSection('quirks', '9. Driver & Cross-Platform GLSL Quirks');
        const quirkTargets = uniqueShaderFiles.length > 0 ? uniqueShaderFiles : shaderFiles;
        for (const file of quirkTargets) {
            const raw = readCached(file);
            const clean = readClean(file);
            const res = analyzeGlslQuirks(raw, rel(file), clean);
            for (const e of res.errors) err(e.message, e.file, e.line);
            for (const w of res.warnings) warn(w.message, w.file, w.line);
        }
        endSection(`Checked ${quirkTargets.length} GLSL files for Apple Silicon (M1+), macOS, AMD, Intel, NVIDIA, and Mesa compiler quirks.`);
    } else if (!docsOnly) {
        addSkippedSection('quirks', '9. Driver & Cross-Platform GLSL Quirks');
    }

    const glslParams = (!docsOnly && isEnabled('glslCompile') && arch.hasShaders)
        ? {
            rootDir: ROOT,
            shadersDir: SHADERS,
            shaderFiles,
            config: cfg,
            compilerPath: options.glslCompiler === undefined ? detectGlslCompiler() : options.glslCompiler,
            backend: options.glslBackend || cfg.glslCompile?.backend || 'auto',
            allWorlds: Boolean(options.glslAllWorlds),
            enableMatrix: Boolean(options.glslMatrix),
            compileCache: options.glslCompileCache || null,
            cacheFile: options.glslCache === false
                ? null
                : (options.glslCacheFile !== undefined ? options.glslCacheFile : DEFAULT_GLSL_CACHE_PATH),
            concurrency: options.glslConcurrency || null,
            watchState: options.glslWatchState || null,
            changedFiles: options.changedFiles || null,
            readSource: readCached,
            readClean,
        }
        : null;

    function finalize(glslResult) {
        if (glslParams && glslResult) {
            const title = '8. GLSL Compiler Validation';
            const secTag = glslResult.backend === 'driver' ? 'gl-driver' : SECTION_VALIDATOR_TAGS.glslCompile;
            if (glslResult.status === 'skipped') {
                sections.push({ id: 'glslCompile', validator: secTag, title, summary: glslResult.summary, status: 'skipped', errors: [], warnings: [] });
                if (!silent) console.log(`\n=== ${title} [${secTag}] ===\n  ${glslResult.summary}`);
            } else {
                beginSection('glslCompile', title, secTag);
                for (const item of glslResult.errors) err(item.message, item.file, item.line, item.validator || secTag);
                for (const item of glslResult.warnings) warn(item.message, item.file, item.line, item.validator || secTag);
                endSection(glslResult.summary);
            }
        } else if (!docsOnly) {
            addSkippedSection('glslCompile', '8. GLSL Compiler Validation');
        }

        const durationMs = Date.now() - startMs;
        const report = {
            timestamp: new Date().toISOString(),
            durationMs,
            ok: totalErrors === 0,
            errorCount: totalErrors,
            warningCount: totalWarnings,
            architecture: arch,
            sections,
        };

        const logResult = writeValidationLog(report, {
            cfg,
            rootDir: ROOT,
            writeLog: options.writeLog,
            logMaxEntries: options.logMaxEntries,
            logFile: options.logFile,
            source: options.logSource || 'cli',
            triggers: options.logTriggers || null,
        });
        if (logResult.written) {
            report.logFile = rel(logResult.path);
            report.logEntriesKept = logResult.keptEntries;
            report.logMaxEntries = logResult.maxEntries;
        }

        if (!silent) {
            const logNote = logResult.written
                ? ` | log: ${rel(logResult.path)} (${logResult.keptEntries}/${logResult.maxEntries})`
                : '';
            console.log(`\n=== Summary: ${totalErrors} error(s), ${totalWarnings} warning(s) (${durationMs}ms)${logNote} ===`);
        }
        return report;
    }

    return { glslParams, finalize };
}

/**
 * Runs the full validation suite synchronously and returns a structured report object.
 */
export function runValidation(options = {}) {
    const { glslParams, finalize } = runValidationPrefix(options);
    const glslResult = glslParams ? validateGlslStages(glslParams) : null;
    return finalize(glslResult);
}

/**
 * Runs the full validation suite asynchronously with parallel file preloading,
 * shared comment-stripped caching, parallel glslang workers, and content-hash caching.
 */
export async function runValidationAsync(options = {}) {
    const ROOT = path.resolve(options.rootDir || process.cwd());
    const disabledSet = new Set(options.disabledChecks || []);
    if (options.skipDocs) disabledSet.add('docs');
    const docsOnly = Boolean(options.docsOnly);
    const isEnabled = (id) => !disabledSet.has(id);
    let shadersDir = path.join(ROOT, 'shaders');
    try { shadersDir = loadPackConfig(ROOT).shadersDir; } catch { /* default */ }

    const preloadedCache = new Map();
    const warmCache = options.warmCache instanceof Map ? options.warmCache : null;
    const trustWarmCache = Boolean(options.trustWarmCache && warmCache);
    let prewalked = null;

    if (!docsOnly && fs.existsSync(shadersDir)) {
        const needsShaderWalk = isEnabled('includes') || isEnabled('worlds') || isEnabled('ids') || isEnabled('lang') || isEnabled('quirks') || isEnabled('glslCompile');
        if (needsShaderWalk) {
            prewalked = walkFiles(shadersDir);
            // Only preload files actually needed by enabled suites (skip 7x wrapper clones if worlds is disabled & parity cached!)
            const toPreload = [];
            for (const f of prewalked) {
                if (/\.(glsl|vsh|fsh|csh|gsh|tcs|tes|vert|frag|comp|json|properties|lang)$/i.test(f)) {
                    toPreload.push(f);
                }
            }
            await preloadFilesAsync(toPreload, preloadedCache, warmCache, trustWarmCache);
        }
    }

    const { glslParams, finalize } = runValidationPrefix(
        prewalked ? { ...options, _prewalkedShaderFiles: prewalked } : options,
        preloadedCache,
    );
    const glslResult = glslParams ? await validateGlslStagesAsync(glslParams) : null;
    return finalize(glslResult);
}

// Run as CLI if executed directly
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    const skipDocs = process.argv.includes('--no-docs');
    const docsOnly = process.argv.includes('--docs-only');
    const asJson = process.argv.includes('--json');
    const glslMatrix = process.argv.includes('--glsl-matrix');
    const glslAllWorlds = process.argv.includes('--glsl-all-worlds');
    const noGlslCache = process.argv.includes('--no-glsl-cache');
    const noLog = process.argv.includes('--no-log');
    const compilerFlagIdx = process.argv.indexOf('--glsl-compiler');
    const glslCompiler = compilerFlagIdx !== -1 && process.argv[compilerFlagIdx + 1] ? process.argv[compilerFlagIdx + 1] : undefined;
    const backendFlagIdx = process.argv.indexOf('--glsl-backend');
    const glslBackend = backendFlagIdx !== -1 && process.argv[backendFlagIdx + 1] ? process.argv[backendFlagIdx + 1] : undefined;
    const jobsIdx = process.argv.indexOf('--glsl-jobs');
    const glslConcurrency = jobsIdx !== -1 && process.argv[jobsIdx + 1] ? Number(process.argv[jobsIdx + 1]) : undefined;
    const logMaxIdx = process.argv.indexOf('--log-max');
    const logMaxEntries = logMaxIdx !== -1 && process.argv[logMaxIdx + 1] !== undefined ? Number(process.argv[logMaxIdx + 1]) : undefined;
    const logFileIdx = process.argv.indexOf('--log-file');
    const logFile = logFileIdx !== -1 && process.argv[logFileIdx + 1] ? process.argv[logFileIdx + 1] : undefined;
    const disabledChecks = process.argv.includes('--no-glsl-compile') ? ['glslCompile'] : [];
    const report = await runValidationAsync({
        rootDir: process.cwd(),
        skipDocs,
        docsOnly,
        disabledChecks,
        glslCompiler,
        glslBackend,
        glslMatrix,
        glslAllWorlds,
        glslCache: !noGlslCache,
        glslConcurrency,
        writeLog: noLog ? false : undefined,
        logMaxEntries,
        logFile,
        logSource: 'cli',
        silent: asJson,
    });
    if (asJson) {
        console.log(JSON.stringify(report, null, 2));
    }
    process.exit(report.ok ? 0 : 1);
}