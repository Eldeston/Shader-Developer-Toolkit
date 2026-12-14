/**
 * Native OpenGL GLSL compiler validation powered by glslangValidator.
 *
 * Design:
 *  - Expands Iris-style #include directives in JS (emitting standard GLSL `#line <line> <sourceId>`
 *    markers) so glslangValidator compiles pure OpenGL GLSL with zero Google/Vulkan extensions.
 *  - Links multi-stage programs (.vsh + .fsh + optional .gsh/.tcs/.tes) with `glslangValidator -l`
 *    to catch cross-stage varying mismatches alongside syntax, type, and undeclared-symbol errors.
 *  - Injects minimal, accurate Iris core & mod host preambles (configured via pack.config.json),
 *    including Voxy v1 (`#version 460 core` + `VoxyFragmentParameters` + lenient `voxy.json`) and
 *    snippet shaders (e.g. Colorwheel `clrwl_shadow_distort.csh`).
 *  - In `wrapper-main` layouts, treats `referenceWorld` (e.g. world0) as authoritative, checks
 *    cross-dimension wrapper parity, deduplicates worlds by branch-relevant `WORLD_*` flags,
 *    and only recompiles programs whose expanded source actually tests a changed macro.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { TOOL_DIR } from './pack-config.mjs';
import { resolveProgramGlslPolicy, computeEffectiveGlslVersion } from './glsl-spec.mjs';
import { detectGlDriverBackend, runGlDriverBatchAsync, runGlDriverBatchSync } from './gl-driver.mjs';

export const DEFAULT_GLSL_CACHE_PATH = path.join(TOOL_DIR, '.logs', '.glsl-cache.json');
const MAX_DISK_CACHE_ENTRIES = 2500;
const compilerSigCache = new Map();

function getCompilerSignature(compilerPath) {
    if (compilerSigCache.has(compilerPath)) return compilerSigCache.get(compilerPath);
    let ver = '';
    try {
        ver = execFileSync(compilerPath, ['--version'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 2000,
            windowsHide: true,
        }).trim();
    } catch {
        ver = 'unknown';
    }
    const sig = `${compilerPath}|${ver}`;
    compilerSigCache.set(compilerPath, sig);
    return sig;
}

function loadDiskGlslCache(cacheFile, signature) {
    const map = new Map();
    if (!cacheFile || !fs.existsSync(cacheFile)) return map;
    try {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (parsed && parsed.version === 1 && parsed.signature === signature && parsed.entries && typeof parsed.entries === 'object') {
            for (const [k, v] of Object.entries(parsed.entries)) {
                if (v && typeof v.ok === 'boolean') map.set(k, v);
            }
        }
    } catch {
        // Ignore corrupt cache file
    }
    return map;
}

function saveDiskGlslCache(cacheFile, signature, cacheMap) {
    if (!cacheFile) return;
    try {
        const entries = {};
        const items = [...cacheMap.entries()].slice(-MAX_DISK_CACHE_ENTRIES);
        for (const [k, v] of items) entries[k] = v;
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, signature, entries }), 'utf8');
    } catch {
        // Best-effort cache write
    }
}

function defaultConcurrency(override) {
    if (Number.isFinite(override) && override >= 1) return Math.min(32, Math.floor(override));
    const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 4);
    return Math.max(2, Math.min(cpus, 12));
}

const LINKED_STAGE_BY_EXT = {
    vsh: 'vert',
    vert: 'vert',
    fsh: 'frag',
    frag: 'frag',
    gsh: 'geom',
    geom: 'geom',
    tcs: 'tesc',
    tes: 'tese',
};

const STANDALONE_STAGE_BY_EXT = {
    csh: 'comp',
    comp: 'comp',
};

const ALL_STAGE_BY_EXT = { ...LINKED_STAGE_BY_EXT, ...STANDALONE_STAGE_BY_EXT };

const OS_MACRO = process.platform === 'win32'
    ? '#define MC_OS_WINDOWS'
    : (process.platform === 'darwin' ? '#define MC_OS_MAC' : '#define MC_OS_LINUX');

// Standard Iris / OptiFine core defines injected right after #version at runtime
const IRIS_CORE_PREAMBLE = [
    '#define IS_IRIS 1',
    '#define IRIS_VERSION 11004',
    '#define IRIS_TAG_SUPPORT 2',
    '#define IRIS_HAS_TRANSLUCENCY_SORTING',
    '#define IRIS_HAS_CONNECTED_TEXTURES',
    '#define MC_VERSION 12111',
    '#define MC_MIPMAP_LEVEL 4',
    '#define MC_GL_VERSION 330',
    '#define MC_GLSL_VERSION 330',
    '#define MC_NORMAL_MAP',
    '#define MC_SPECULAR_MAP',
    '#define MC_RENDER_QUALITY 1.0',
    '#define MC_SHADOW_QUALITY 1.0',
    '#define MC_HAND_DEPTH 0.125',
    OS_MACRO,
    '#define MC_RENDER_STAGE_NONE 0',
    '#define MC_RENDER_STAGE_SKY 1',
    '#define MC_RENDER_STAGE_SUNSET 2',
    '#define MC_RENDER_STAGE_CUSTOM_SKY 3',
    '#define MC_RENDER_STAGE_SUN 4',
    '#define MC_RENDER_STAGE_MOON 5',
    '#define MC_RENDER_STAGE_STARS 6',
    '#define MC_RENDER_STAGE_VOID 7',
    '#define MC_RENDER_STAGE_TERRAIN_SOLID 8',
    '#define MC_RENDER_STAGE_TERRAIN_CUTOUT_MIPPED 9',
    '#define MC_RENDER_STAGE_TERRAIN_CUTOUT 10',
    '#define MC_RENDER_STAGE_ENTITIES 11',
    '#define MC_RENDER_STAGE_BLOCK_ENTITIES 12',
    '#define MC_RENDER_STAGE_DESTROY 13',
    '#define MC_RENDER_STAGE_OUTLINE 14',
    '#define MC_RENDER_STAGE_DEBUG 15',
    '#define MC_RENDER_STAGE_HAND_SOLID 16',
    '#define MC_RENDER_STAGE_TERRAIN_TRANSLUCENT 17',
    '#define MC_RENDER_STAGE_TRIPWIRE 18',
    '#define MC_RENDER_STAGE_PARTICLES 19',
    '#define MC_RENDER_STAGE_CLOUDS 20',
    '#define MC_RENDER_STAGE_RAIN_SNOW 21',
    '#define MC_RENDER_STAGE_WORLD_BORDER 22',
    '#define MC_RENDER_STAGE_HAND_TRANSLUCENT 23',
].join('\n');

const IRIS_CORE_HELPERS = [
    '#ifdef IRIS_INLINE_GLINT',
    'bool mc_hasGlint() { return false; }',
    'vec3 mc_sampleGlint() { return vec3(0.0); }',
    '#endif',
].join('\n');

const HOST_MACRO_RX = /^(?:IS_IRIS|IRIS_|MC_|DISTANT_HORIZONS|DH_|VOXY|COLORWHEEL|PHYSICS_|VIVECRAFT)/;

// Standard Iris & Voxy v1 built-in uniform types for synthesizing Voxy fragment preambles
const STANDARD_UNIFORM_TYPES = {
    // Scalars (int)
    worldTime: 'int',
    worldDay: 'int',
    moonPhase: 'int',
    frameCounter: 'int',
    isEyeInWater: 'int',
    hideGUI: 'int',
    is_sneaking: 'int',
    is_sprinting: 'int',
    is_hurt: 'int',
    is_invisible: 'int',
    is_burning: 'int',
    is_on_ground: 'int',
    entityId: 'int',
    blockEntityId: 'int',
    heldItemId: 'int',
    heldItemId2: 'int',
    heldBlockLightValue: 'int',
    heldBlockLightValue2: 'int',
    renderStage: 'int',
    currentRenderedItemId: 'int',
    vxRenderDistance: 'int',
    dhRenderDistance: 'int',
    // Scalars (float)
    frameTime: 'float',
    frameTimeCounter: 'float',
    sunAngle: 'float',
    shadowAngle: 'float',
    rainStrength: 'float',
    wetness: 'float',
    viewWidth: 'float',
    viewHeight: 'float',
    aspectRatio: 'float',
    near: 'float',
    far: 'float',
    dhNearPlane: 'float',
    dhFarPlane: 'float',
    nightVision: 'float',
    blindness: 'float',
    darknessFactor: 'float',
    darknessLightFactor: 'float',
    screenBrightness: 'float',
    centerDepthSmooth: 'float',
    alphaTestRef: 'float',
    thunderStrength: 'float',
    // Vectors
    atlasSize: 'ivec2',
    eyeBrightness: 'ivec2',
    eyeBrightnessSmooth: 'ivec2',
    skyColor: 'vec3',
    fogColor: 'vec3',
    cameraPosition: 'vec3',
    previousCameraPosition: 'vec3',
    cameraPositionFract: 'vec3',
    cameraPositionInt: 'ivec3',
    sunPosition: 'vec3',
    moonPosition: 'vec3',
    shadowLightPosition: 'vec3',
    upPosition: 'vec3',
    entityColor: 'vec4',
    lightningBoltPosition: 'vec4',
    // Matrices
    gbufferModelView: 'mat4',
    gbufferModelViewInverse: 'mat4',
    gbufferPreviousModelView: 'mat4',
    gbufferProjection: 'mat4',
    gbufferProjectionInverse: 'mat4',
    gbufferPreviousProjection: 'mat4',
    shadowModelView: 'mat4',
    shadowModelViewInverse: 'mat4',
    shadowProjection: 'mat4',
    shadowProjectionInverse: 'mat4',
    modelViewMatrix: 'mat4',
    modelViewMatrixInverse: 'mat4',
    projectionMatrix: 'mat4',
    projectionMatrixInverse: 'mat4',
    textureMatrix: 'mat4',
    normalMatrix: 'mat3',
    dhProjection: 'mat4',
    dhProjectionInverse: 'mat4',
    dhPreviousProjection: 'mat4',
    vxViewProj: 'mat4',
    vxViewProjInv: 'mat4',
    vxViewProjPrev: 'mat4',
    vxModelView: 'mat4',
    vxModelViewInv: 'mat4',
    vxModelViewPrev: 'mat4',
    vxProj: 'mat4',
    vxProjInv: 'mat4',
    vxProjPrev: 'mat4',
};

const VOXY_STRUCT_PREAMBLE = [
    'struct VoxyFragmentParameters {',
    '    vec4 sampledColour;',
    '    vec2 tile;',
    '    vec2 uv;',
    '    uint face;',
    '    uint modelId;',
    '    vec2 lightMap;',
    '    vec4 tinting;',
    '    uint customId;',
    '};',
].join('\n');

export function detectGlslCompiler(toolDir = TOOL_DIR, probe = null) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const names = [`glslang${ext}`, `glslangValidator${ext}`];
    const candidates = [];
    if (process.env.GLSLANG_VALIDATOR) candidates.push(process.env.GLSLANG_VALIDATOR);
    if (toolDir) {
        for (const sub of ['.bin', path.join('.bin', 'bin')]) {
            for (const name of names) {
                const localBin = path.join(toolDir, sub, name);
                if (fs.existsSync(localBin)) candidates.push(localBin);
            }
        }
    }
    candidates.push('glslang', 'glslangValidator');

    const check = probe || ((bin) => {
        execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 1500, windowsHide: true });
        return true;
    });

    for (const bin of candidates) {
        try {
            if (check(bin)) return bin;
        } catch {
            // Try next candidate
        }
    }
    return null;
}

/**
 * Resolves the active GLSL compilation backend:
 *  - 'auto' (default): uses glslang/glslangValidator if present in tools/.bin/ or PATH,
 *    otherwise automatically falls back to the native GPU OpenGL driver (glCompileShader).
 *  - 'glslang': requires glslang/glslangValidator.
 *  - 'driver': uses the native GPU OpenGL driver (glCompileShader) directly.
 */
export function resolveGlslBackend({ backend = 'auto', compilerPath = undefined, toolDir = TOOL_DIR, probeDriver = null } = {}) {
    const requested = ['auto', 'glslang', 'driver'].includes(backend) ? backend : 'auto';
    if (requested === 'driver') {
        const driverInfo = detectGlDriverBackend(probeDriver);
        if (driverInfo?.available) {
            return {
                mode: 'driver',
                driverInfo,
                signature: driverInfo.signature,
                tagPrefix: 'gl-driver',
                label: `GPU OpenGL Driver (${driverInfo.renderer})`,
            };
        }
        return {
            mode: 'none',
            reason: 'Native GPU OpenGL driver (glCompileShader) backend is unavailable on this platform; drop glslang in tools/.bin/ or install on PATH.',
        };
    }

    const foundCompiler = compilerPath !== undefined ? compilerPath : detectGlslCompiler(toolDir);
    if (foundCompiler) {
        return {
            mode: 'glslang',
            compilerPath: foundCompiler,
            tagPrefix: 'glslang',
            label: 'glslangValidator',
        };
    }

    if (requested === 'auto') {
        const driverInfo = detectGlDriverBackend(probeDriver);
        if (driverInfo?.available) {
            return {
                mode: 'driver',
                driverInfo,
                signature: driverInfo.signature,
                tagPrefix: 'gl-driver',
                label: `GPU OpenGL Driver (${driverInfo.renderer})`,
            };
        }
    }

    return {
        mode: 'none',
        reason: 'Neither glslangValidator (in tools/.bin/ or PATH) nor the native GPU OpenGL driver (glCompileShader) was available.',
    };
}

export function getOmitVersionReason(file, config) {
    const ext = path.extname(file).slice(1).toLowerCase();
    const stem = path.basename(file, path.extname(file));
    const policy = resolveProgramGlslPolicy(stem, ext, config);
    return policy.omitVersion ? policy.omitVersionReason : null;
}

function stripCommentsPreserveLines(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    while (i < n) {
        if (src[i] === '/' && src[i + 1] === '/') {
            while (i < n && src[i] !== '\n') i++;
        } else if (src[i] === '/' && src[i + 1] === '*') {
            i += 2;
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
        } else {
            out += src[i++];
        }
    }
    return out;
}

function includeTarget(file, includePath, shadersDir) {
    return path.resolve(includePath.startsWith('/')
        ? path.join(shadersDir, includePath.slice(1))
        : path.join(path.dirname(file), includePath));
}

function isOutsideDir(target, baseDir) {
    const relative = path.relative(baseDir, target);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * Parses custom `uniform.<type>.<name> = ...` declarations from shaders/shaders.properties.
 */
function parseCustomUniformTypes(shadersDir, readSource) {
    const propsPath = path.join(shadersDir, 'shaders.properties');
    const types = {};
    if (!fs.existsSync(propsPath)) return types;
    const text = readSource(propsPath);
    for (const m of text.matchAll(/^\s*uniform\.([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*=/gm)) {
        types[m[2]] = m[1];
    }
    return types;
}

/**
 * Extracts top-level `#define NAME VALUE` entries from a world.glsl (or settings.glsl) file.
 */
function parseMacroDefines(source) {
    const map = new Map();
    const clean = stripCommentsPreserveLines(source);
    for (const line of clean.split(/\r?\n/)) {
        const m = line.match(/^\s*#define\s+([A-Za-z_]\w*)(?:\s+(.*?))?\s*$/);
        if (m) map.set(m[1], m[2] !== undefined && m[2] !== '' ? m[2] : '1');
    }
    return map;
}

/**
 * Resolves a world's unprefixed WORLD_* defines by applying worldResolver.glsl mappings
 * to that world's world.glsl defines.
 */
function resolveWorldBranchFlags(worldFile, shadersDir, readSource) {
    if (!fs.existsSync(worldFile)) return new Map();
    const rawDefines = parseMacroDefines(readSource(worldFile));
    const resolverPath = path.join(shadersDir, 'lib', 'dimension', 'worldResolver.glsl');
    const resolved = new Map();

    if (fs.existsSync(resolverPath)) {
        const resolverText = stripCommentsPreserveLines(readSource(resolverPath));
        const worldTag = rawDefines.get('WORLD_ID') || '';
        // Map any #define WORLD_<SUFFIX> WORLD<ID>_<SUFFIX> or direct WORLD_* numeric integer flags
        for (const [k, v] of rawDefines) {
            if (/^WORLD[A-Za-z0-9_]*_([A-Z0-9_]+)$/.test(k)) {
                const suffix = k.replace(/^WORLD[^_]*_/, '');
                // Keep integer/enum branch flags (0, 1, 2, etc.); ignore floating-point color/density sliders
                if (/^-?\d+$/.test(v.trim())) {
                    resolved.set(`WORLD_${suffix}`, v.trim());
                }
            } else if (/^-?\d+$/.test(v.trim())) {
                resolved.set(k, v.trim());
            }
        }
        if (worldTag && !resolved.has('WORLD_ID') && resolverText.includes('WORLD_ID')) {
            resolved.set('WORLD_ID', worldTag);
        }
    } else {
        for (const [k, v] of rawDefines) {
            if (/^-?\d+$/.test(v.trim())) resolved.set(k, v.trim());
        }
    }
    return resolved;
}

/**
 * Extracts all preprocessor symbols tested in `#if`, `#elif`, `#ifdef`, `#ifndef` directives.
 */
function extractReferencedMacros(source) {
    const clean = stripCommentsPreserveLines(source);
    const syms = new Set();
    for (const line of clean.split(/\r?\n/)) {
        const m = line.match(/^\s*#\s*(ifdef|ifndef|if|elif)\b(.*)$/);
        if (!m) continue;
        const expr = m[2].replace(/\bdefined\b/g, ' ');
        for (const id of expr.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
            if (!/^\d+$/.test(id[1])) syms.add(id[1]);
        }
    }
    return syms;
}

/**
 * Expands `#include` directives in pure JS, inserting GLSL-standard `#line <n> <sourceId>`
 * directives so glslangValidator runs pure OpenGL GLSL without GL_GOOGLE_include_directive.
 *
 * Options:
 *  - swapWorldFile: replace any `#include "world.glsl"` target with this path (for world0-authoritative swapping)
 *  - macroOverrides: Record<string, string | number | null> injected right after settings.glsl / worldResolver.glsl
 */
export function expandGlslSource({
    entryFile,
    shadersDir,
    rootDir,
    readSource,
    swapWorldFile = null,
    macroOverrides = null,
    cachedClean = null,
    cachedExists = null,
}) {
    const sourceTable = new Map(); // sourceId (1-based) -> relPath
    const pathToId = new Map();
    const externalIncludes = [];
    const missingIncludes = [];
    const includedFiles = new Set();
    const referencedMacros = new Set();

    function getSourceId(filePath) {
        const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
        if (pathToId.has(rel)) return pathToId.get(rel);
        const id = sourceTable.size + 1;
        pathToId.set(rel, id);
        sourceTable.set(id, rel);
        return id;
    }

    const hostOverrideLines = [];
    const settingOverrideLines = [];
    const worldOverrideLines = [];
    let settingsInjected = false;
    let worldsInjected = false;
    if (macroOverrides) {
        for (const [sym, val] of Object.entries(macroOverrides)) {
            const pair = [`#undef ${sym}`];
            if (val !== null && val !== undefined && val !== false) {
                pair.push(val === true ? `#define ${sym}` : `#define ${sym} ${val}`);
            }
            if (HOST_MACRO_RX.test(sym)) hostOverrideLines.push(...pair);
            else if (sym.startsWith('WORLD_')) worldOverrideLines.push(...pair);
            else settingOverrideLines.push(...pair);
        }
    }

    function walk(filePath, depth = 0) {
        if (depth > 32) return '';
        const exists = cachedExists ? cachedExists(filePath) : fs.existsSync(filePath);
        if (!exists) {
            missingIncludes.push(filePath);
            return '';
        }
        includedFiles.add(filePath);
        const id = getSourceId(filePath);
        const raw = readSource(filePath).replace(/^\uFEFF/, '');
        const clean = cachedClean ? cachedClean(filePath) : stripCommentsPreserveLines(raw);
        const rawLines = raw.split(/\r?\n/);
        const cleanLines = clean.split(/\r?\n/);
        const out = [];
        let hadInclude = false;

        if (depth > 0) out.push(`#line 1 ${id}`);

        for (let i = 0; i < rawLines.length; i++) {
            const cleanLine = cleanLines[i] || '';
            const incMatch = cleanLine.match(/^\s*#include\s+"([^"]+)"/);
            if (incMatch) {
                hadInclude = true;
                let target = includeTarget(filePath, incMatch[1], shadersDir);
                if (swapWorldFile && path.basename(target).toLowerCase() === 'world.glsl') {
                    target = swapWorldFile;
                }
                if (isOutsideDir(target, shadersDir)) {
                    externalIncludes.push(target);
                    continue;
                }
                out.push(walk(target, depth + 1));
                const targetBase = path.basename(target).toLowerCase();
                if (targetBase === 'settings.glsl' && settingOverrideLines.length > 0) {
                    out.push(...settingOverrideLines);
                    settingsInjected = true;
                } else if (targetBase === 'worldresolver.glsl') {
                    if (worldOverrideLines.length > 0) {
                        out.push(...worldOverrideLines);
                        worldsInjected = true;
                    }
                    if (!settingsInjected && settingOverrideLines.length > 0) {
                        out.push(...settingOverrideLines);
                        settingsInjected = true;
                    }
                }
                out.push(`#line ${i + 2} ${id}`);
            } else {
                const ppMatch = cleanLine.match(/^\s*#\s*(ifdef|ifndef|if|elif)\b(.*)$/);
                if (ppMatch) {
                    const expr = ppMatch[2].replace(/\bdefined\b/g, ' ');
                    for (const sym of expr.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
                        if (!/^\d+$/.test(sym[1])) referencedMacros.add(sym[1]);
                    }
                }
                out.push(rawLines[i]);
                // Restore line numbering after #endif when earlier #include lines were skipped inside an inactive branch
                if (hadInclude && /^\s*#\s*endif\b/.test(cleanLine)) {
                    out.push(`#line ${i + 2} ${id}`);
                }
            }
        }
        return out.join('\n');
    }

    const expanded = walk(entryFile, 0);
    const remainingOverrides = [
        ...(settingsInjected ? [] : settingOverrideLines),
        ...(worldsInjected ? [] : worldOverrideLines),
    ];
    return {
        source: expanded,
        sourceTable,
        externalIncludes,
        missingIncludes,
        includedFiles,
        referencedMacros,
        hostOverrideLines,
        overridesInjected: remainingOverrides.length === 0,
        overrideLines: remainingOverrides,
    };
}

/**
 * Evaluates minimal C-preprocessor `#if`/`#ifdef`/`#ifndef`/`#elif`/`#else`/`#endif`
 * for Iris-preprocessed lenient `voxy.json` files.
 */
function preprocessJsonMacros(text, defines) {
    const lines = text.split(/\r?\n/);
    const out = [];
    const stack = []; // { active, taken, parentActive }

    function isActive() {
        return stack.length === 0 || stack[stack.length - 1].active;
    }

    function evalExpr(expr) {
        const s = expr.trim().replace(/\bdefined\s*\(\s*([A-Za-z_]\w*)\s*\)|\bdefined\s+([A-Za-z_]\w*)\b|\b([A-Za-z_]\w*)\b/g, (_m, d1, d2, id) => {
            if (d1) return defines.has(d1) ? '1' : '0';
            if (d2) return defines.has(d2) ? '1' : '0';
            if (/^\d+$/.test(id)) return id;
            const v = defines.get(id);
            return v !== undefined && /^-?\d+(?:\.\d+)?$/.test(v) ? v : '0';
        });
        try {
            return Boolean(new Function(`return (${s});`)());
        } catch {
            return false;
        }
    }

    for (const line of lines) {
        const t = line.trim();
        let m;
        if ((m = t.match(/^#ifdef\s+([A-Za-z_]\w*)/))) {
            const p = isActive();
            const cond = p && defines.has(m[1]);
            stack.push({ active: cond, taken: cond, parentActive: p });
            continue;
        }
        if ((m = t.match(/^#ifndef\s+([A-Za-z_]\w*)/))) {
            const p = isActive();
            const cond = p && !defines.has(m[1]);
            stack.push({ active: cond, taken: cond, parentActive: p });
            continue;
        }
        if ((m = t.match(/^#if\s+(.+)$/))) {
            const p = isActive();
            const cond = p && evalExpr(m[1]);
            stack.push({ active: cond, taken: cond, parentActive: p });
            continue;
        }
        if ((m = t.match(/^#elif\s+(.+)$/))) {
            const top = stack[stack.length - 1];
            if (top) {
                const cond = top.parentActive && !top.taken && evalExpr(m[1]);
                top.active = cond;
                if (cond) top.taken = true;
            }
            continue;
        }
        if (/^#else\b/.test(t)) {
            const top = stack[stack.length - 1];
            if (top) {
                top.active = top.parentActive && !top.taken;
                top.taken = true;
            }
            continue;
        }
        if (/^#endif\b/.test(t)) {
            stack.pop();
            continue;
        }
        if (isActive()) {
            const dm = t.match(/^#define\s+([A-Za-z_]\w*)(?:\s+(.*?))?\s*$/);
            if (dm) {
                defines.set(dm[1], dm[2] !== undefined && dm[2] !== '' ? dm[2] : '1');
                continue;
            }
            const um = t.match(/^#undef\s+([A-Za-z_]\w*)/);
            if (um) {
                defines.delete(um[1]);
                continue;
            }
            out.push(line);
        }
    }
    return out.join('\n');
}

/**
 * Extracts uniforms & samplers from a dimension's Iris-preprocessed lenient `voxy.json`.
 */
function extractVoxyBindings({ voxyJsonPath, shadersDir, rootDir, readSource, swapWorldFile, macroOverrides }) {
    if (!fs.existsSync(voxyJsonPath)) return { uniforms: [], samplers: {} };
    const expanded = expandGlslSource({
        entryFile: voxyJsonPath,
        shadersDir,
        rootDir,
        readSource,
        swapWorldFile,
        macroOverrides,
    });
    const defines = new Map([['VOXY', '1']]);
    const settingsPath = path.join(shadersDir, 'lib', 'settings.glsl');
    if (fs.existsSync(settingsPath)) {
        for (const [k, v] of parseMacroDefines(readSource(settingsPath))) defines.set(k, v);
    }
    if (swapWorldFile && fs.existsSync(swapWorldFile)) {
        for (const [k, v] of resolveWorldBranchFlags(swapWorldFile, shadersDir, readSource)) defines.set(k, v);
    }
    if (macroOverrides) {
        for (const [k, v] of Object.entries(macroOverrides)) {
            if (v === null || v === undefined || v === false) defines.delete(k);
            else defines.set(k, v === true ? '1' : String(v));
        }
    }
    const clean = preprocessJsonMacros(stripCommentsPreserveLines(expanded.source), defines);

    const uniforms = [];
    const uMatch = clean.match(/"uniforms"\s*:\s*\[([^\]]*)\]/);
    if (uMatch) {
        for (const m of uMatch[1].matchAll(/"([^"]+)"/g)) uniforms.push(m[1]);
    }

    const samplers = {};
    const sObjMatch = clean.match(/"samplers"\s*:\s*\{([^}]*)\}/);
    if (sObjMatch) {
        for (const m of sObjMatch[1].matchAll(/"([^"]+)"\s*:\s*"([^"]+)"/g)) {
            samplers[m[1]] = m[2];
        }
    } else {
        const sArrMatch = clean.match(/"samplers"\s*:\s*\[([^\]]*)\]/);
        if (sArrMatch) {
            for (const m of sArrMatch[1].matchAll(/"([^"]+)"/g)) {
                samplers[m[1]] = m[1].startsWith('shadowtex') ? 'sampler2DShadow' : 'sampler2D';
            }
        }
    }
    return { uniforms, samplers };
}

/**
 * Resolves Iris/JCPP `##` token-pasting macros (e.g. `_MACRO_CONCAT(a, b) a##b`,
 * `MACRO_CONCAT(a, b)`, `W_SYM(_X)`) into pure OpenGL GLSL tokens, matching what Iris's
 * JCPP preprocessor produces before handing GLSL to the OpenGL driver.
 *
 * Strict OpenGL GLSL (and glslang) does not implement C's `##` operator.
 */
function resolveJcppTokenPasting(source) {
    if (!source.includes('##')) return source;

    const lines = source.split('\n');
    const objMacros = new Map();  // name -> rhs
    const fnMacros = new Map();   // name -> { params: string[], body: string, hasPaste: boolean }

    function expandMacroCalls(expr, depth = 0) {
        if (depth > 16) return expr;
        let out = expr;
        let changed = true;
        while (changed && depth < 16) {
            changed = false;
            // Expand function-like macros that involve token pasting (directly or transitively)
            for (const [name, fn] of fnMacros) {
                if (!fn.hasPaste) continue;
                const callRx = new RegExp(`\\b${name}\\s*\\(([^()]*?)\\)`, 'g');
                const next = out.replace(callRx, (_m, argStr) => {
                    const args = argStr.split(',').map((a) => {
                        const t = a.trim();
                        // Prescan argument for object macros (C/JCPP rule before pasting via indirection)
                        return objMacros.has(t) ? objMacros.get(t) : t;
                    });
                    let body = fn.body;
                    for (let p = 0; p < fn.params.length; p++) {
                        const pName = fn.params[p];
                        const pVal = args[p] ?? '';
                        body = body.replace(new RegExp(`\\b${pName}\\b`, 'g'), pVal);
                    }
                    // Perform C/JCPP `##` token pasting
                    body = body.replace(/\s*##\s*/g, '');
                    return body;
                });
                if (next !== out) {
                    out = next;
                    changed = true;
                    depth++;
                }
            }
        }
        return out;
    }

    const outLines = [];
    for (const line of lines) {
        // Track #undef
        const um = line.match(/^\s*#undef\s+([A-Za-z_]\w*)/);
        if (um) {
            objMacros.delete(um[1]);
            fnMacros.delete(um[1]);
            outLines.push(line);
            continue;
        }
        // Track function-like #define NAME(a, b) body
        const fm = line.match(/^\s*#define\s+([A-Za-z_]\w*)\(([^)]*)\)\s*(.*)$/);
        if (fm) {
            const name = fm[1];
            const params = fm[2].split(',').map((s) => s.trim()).filter(Boolean);
            const body = fm[3].replace(/\/\/.*$/, '').trim();
            const refsPasteFn = [...fnMacros.entries()].some(([k, v]) => v.hasPaste && new RegExp(`\\b${k}\\s*\\(`).test(body));
            const hasPaste = body.includes('##') || refsPasteFn;
            fnMacros.set(name, { params, body, hasPaste });
            // Omit `##` macro definitions from GLSL output (replaced inline below) to keep glslang happy
            outLines.push(hasPaste ? '' : line);
            continue;
        }
        // Track object-like #define NAME value (expand any paste calls in its RHS!)
        const om = line.match(/^(\s*#define\s+)([A-Za-z_]\w*)(?:([ \t]+)(.*))?$/);
        if (om) {
            const name = om[2];
            const rawRhs = om[4] !== undefined ? om[4] : '';
            const codeRhs = rawRhs.replace(/\/\/.*$/, '').trim();
            const expandedRhs = expandMacroCalls(codeRhs);
            if (expandedRhs !== codeRhs) {
                objMacros.set(name, expandedRhs);
                outLines.push(`${om[1]}${name}${om[3] || ' '}${expandedRhs}`);
            } else {
                if (codeRhs) objMacros.set(name, codeRhs);
                else objMacros.set(name, '1');
                outLines.push(line);
            }
            continue;
        }
        // Expand any paste macro calls in normal lines / #if lines
        outLines.push(expandMacroCalls(line));
    }
    return outLines.join('\n');
}

/**
 * Inserts host preamble + optional trailing macro overrides right after `#version ...`
 * (or prepends `#version <fallbackVersion>` when omitted).
 */
function assembleNativeGlsl({
    expandedSource,
    stage,
    policy,
    effectiveVersion,
    preambleChunks,
    hostMacroOverrides = [],
    extraTrailingOverrides = [],
    footerCode = '',
}) {
    const versionRx = /^([ \t]*#[ \t]*version[ \t]+\d+(?:[ \t]+[A-Za-z_]\w*)?)([^\r\n]*)(\r?\n|$)/m;
    const match = expandedSource.match(versionRx);
    const preamble = [
        IRIS_CORE_PREAMBLE,
        ...hostMacroOverrides,
        IRIS_CORE_HELPERS,
        ...preambleChunks.filter(Boolean),
        ...extraTrailingOverrides,
    ].join('\n');

    let finalSource;
    if (match && !policy.omitVersion) {
        const versionDirective = match[1];
        const trailingOnVersionLine = match[2] || '';
        const newline = match[3] || '\n';
        const afterVersion = expandedSource.slice(match.index + match[0].length);
        const beforeVersion = expandedSource.slice(0, match.index);
        const versionLineNum = beforeVersion.split(/\r?\n/).length;
        // Preserve any `/*` multiline comment that started on the #version line right after #line
        const hasBlockCommentStart = trailingOnVersionLine.includes('/*');
        if (hasBlockCommentStart) {
            finalSource = `${beforeVersion}${versionDirective}${newline}${preamble}\n#line ${versionLineNum} 1\n${trailingOnVersionLine}${newline}${afterVersion}`;
        } else {
            finalSource = `${beforeVersion}${versionDirective}${newline}${preamble}\n#line ${versionLineNum + 1} 1\n${afterVersion}`;
        }
    } else {
        finalSource = `#version ${effectiveVersion}\n${preamble}\n#line 1 1\n${expandedSource}`;
    }

    if (footerCode) {
        finalSource = `${finalSource}\n${footerCode}\n`;
    }
    const resolved = resolveJcppTokenPasting(finalSource);
    return resolved.endsWith('\n') ? resolved : `${resolved}\n`;
}

function getConfiguredPreambles(policy, stage) {
    const chunks = [];
    const sources = [policy.preset, policy.override].filter(Boolean);
    for (const src of sources) {
        if (Array.isArray(src.preamble)) chunks.push(src.preamble.join('\n'));
        else if (typeof src.preamble === 'string') chunks.push(src.preamble);
        const stageMap = src.stagePreambles || {};
        const st = stageMap[stage];
        if (Array.isArray(st)) chunks.push(st.join('\n'));
        else if (typeof st === 'string') chunks.push(st);
    }
    return chunks;
}

function normalizeDiagnostic(rawText, stagedFileMap, sourceTablesByStagedFile, rootDir, lineOffset = 0) {
    let text = rawText.replace(/\r\n/g, '\n').trim();
    let firstFile = null;
    let firstLine = null;
    const adjustLine = (n) => Math.max(1, n - lineOffset);

    function remapNumericLine(line, sourceTable) {
        // 1. glslang / Intel / AMD Windows: ERROR: <id>:<line>: <msg>
        let m = line.match(/^((?:ERROR|WARNING):\s+)(\d+):(\d+):(.*)$/);
        if (m) {
            const mapped = sourceTable.get(Number(m[2]));
            if (mapped) {
                const adj = adjustLine(Number(m[3]));
                return { text: `${m[1]}${mapped}:${adj}:${m[4]}`, file: mapped, line: adj };
            }
        }
        // 2. NVIDIA OpenGL driver: <id>(<line>) : error CXXXX: <msg>
        m = line.match(/^(\d+)\((\d+)\)\s*:\s*(error|warning)\s+(.*)$/i);
        if (m) {
            const mapped = sourceTable.get(Number(m[1]));
            if (mapped) {
                const adj = adjustLine(Number(m[2]));
                const sev = m[3].toUpperCase();
                return { text: `${sev}: ${mapped}:${adj}: ${m[4]}`, file: mapped, line: adj };
            }
        }
        // 3. AMD Linux / Mesa RadeonSI: <id>:<line>(<col>): error: <msg>
        m = line.match(/^(\d+):(\d+)\(\d+\):\s*(error|warning):\s*(.*)$/i);
        if (m) {
            const mapped = sourceTable.get(Number(m[1]));
            if (mapped) {
                const adj = adjustLine(Number(m[2]));
                const sev = m[3].toUpperCase();
                return { text: `${sev}: ${mapped}:${adj}: ${m[4]}`, file: mapped, line: adj };
            }
        }
        return null;
    }

    const lines = text.split('\n').map((line) => {
        // glslangValidator / OpenGL driver format
        let out = line;
        for (const [stagedPath, { relFile, sourceTable }] of stagedFileMap) {
            const normStaged = stagedPath.replace(/\\/g, '/');
            const normLine = out.replace(/\\/g, '/');
            if (normLine.includes(normStaged)) {
                out = normLine.replaceAll(normStaged, relFile);
                const lm = out.match(/^(?:ERROR|WARNING):\s+([^:]+):(\d+):/);
                if (lm && !firstFile) {
                    firstFile = lm[1];
                    firstLine = adjustLine(Number(lm[2]));
                }
            }
            const remapped = remapNumericLine(out, sourceTable);
            if (remapped) {
                out = remapped.text;
                if (!firstFile) {
                    firstFile = remapped.file;
                    firstLine = remapped.line;
                }
            }
        }
        return out;
    });

    // Also try mapping standalone numeric source IDs when only one stage ran
    if (!firstFile && sourceTablesByStagedFile.size === 1) {
        const onlyTable = [...sourceTablesByStagedFile.values()][0];
        for (let i = 0; i < lines.length; i++) {
            const remapped = remapNumericLine(lines[i], onlyTable);
            if (remapped) {
                lines[i] = remapped.text;
                firstFile = remapped.file;
                firstLine = remapped.line;
                break;
            }
        }
    }

    return {
        message: lines.join('\n'),
        file: firstFile ? firstFile.replace(/\\/g, '/') : null,
        line: firstLine,
    };
}

function errorText(error) {
    const streams = [error?.stdout, error?.stderr]
        .filter(Boolean)
        .map((value) => (Buffer.isBuffer(value) ? value.toString('utf8') : String(value)).trim())
        .filter(Boolean);
    if (streams.length > 0) return streams.join('\n');
    return String(error?.message || '').trim();
}

/**
 * Groups shader stage files into compile units (linked stage groups, standalone compute, snippets, voxy_patch).
 */
function buildCompileUnits(shaderFiles, shadersDir, config) {
    const units = new Map(); // unitKey -> { key, stem, dir, compileMode, stages: [{ file, ext, stage, policy }] }
    const mainDirName = config.mainDirName || (config.mainDir && !path.isAbsolute(config.mainDir) ? config.mainDir : 'main');

    for (const file of shaderFiles) {
        const ext = path.extname(file).slice(1).toLowerCase();
        const stem = path.basename(file, path.extname(file));
        const dir = path.dirname(file);
        const relDir = path.relative(shadersDir, dir).replace(/\\/g, '/');
        const policy = resolveProgramGlslPolicy(stem, ext, config);

        // Skip non-stage .glsl files unless explicitly configured as a voxy_patch or snippet entry in a world/root folder
        const mappedStage = ALL_STAGE_BY_EXT[ext] || null;
        if (!mappedStage) {
            if (ext === 'glsl' && policy.compileMode === 'voxy_patch') {
                // Only compile world-level / root-level Voxy entrypoints, not shared /main/modded/ implementations
                const isMainDir = relDir === mainDirName || relDir.startsWith(`${mainDirName}/`);
                if (isMainDir) continue;
                const unitKey = `${relDir}/${stem}`;
                units.set(unitKey, {
                    key: unitKey,
                    stem,
                    dir,
                    relDir,
                    compileMode: 'voxy_patch',
                    stages: [{ file, ext, stage: 'frag', policy }],
                });
            }
            continue;
        }

        const unitKey = `${relDir}/${stem}`;
        if (!units.has(unitKey)) {
            units.set(unitKey, {
                key: unitKey,
                stem,
                dir,
                relDir,
                compileMode: policy.compileMode === 'snippet' ? 'snippet' : (STANDALONE_STAGE_BY_EXT[ext] ? 'compute' : 'linked'),
                stages: [],
            });
        }
        units.get(unitKey).stages.push({ file, ext, stage: mappedStage, policy });
    }

    return [...units.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function prepareGlslValidationPlan({
    rootDir,
    shadersDir,
    shaderFiles,
    config = {},
    compilerPath,
    compilerSignature,
    allWorlds = false,
    enableMatrix = false,
    matrixOverrides = null,
    readSource = (file) => fs.readFileSync(file, 'utf8'),
    readClean = null,
}) {
    // Per-run caches to avoid repeated disk reads and comment stripping across 100s of includes
    const rawCache = new Map();
    const cleanCache = new Map();
    const existsCache = new Map();
    const cachedRead = (file) => {
        if (!rawCache.has(file)) rawCache.set(file, readSource(file));
        return rawCache.get(file);
    };
    const cachedClean = (file) => {
        if (!cleanCache.has(file)) {
            cleanCache.set(file, readClean ? readClean(file) : stripCommentsPreserveLines(cachedRead(file).replace(/^\uFEFF/, '')));
        }
        return cleanCache.get(file);
    };
    const cachedExists = (file) => {
        if (!existsCache.has(file)) existsCache.set(file, fs.existsSync(file));
        return existsCache.get(file);
    };

    const customUniformTypes = parseCustomUniformTypes(shadersDir, cachedRead);
    const allUnits = buildCompileUnits(shaderFiles, shadersDir, config);
    if (allUnits.length === 0) {
        return { empty: true };
    }

    // Determine world0-authoritative deduplication for wrapper-main layouts
    const refWorld = config.referenceWorld || 'world0';
    const isWrapperMain = config.layout === 'wrapper-main';
    const worldDirs = [];
    if (isWrapperMain && fs.existsSync(shadersDir)) {
        for (const ent of fs.readdirSync(shadersDir, { withFileTypes: true })) {
            if (ent.isDirectory() && /^world(?:-?\d+)$/.test(ent.name)) {
                worldDirs.push(ent.name);
            }
        }
        worldDirs.sort();
    }

    const refWorldUnits = [];
    const rootUnits = [];
    const divergentWorldUnits = [];

    if (isWrapperMain && !allWorlds && worldDirs.includes(refWorld)) {
        const refUnitMap = new Map();
        for (const u of allUnits) {
            if (u.relDir === refWorld) {
                refWorldUnits.push(u);
                refUnitMap.set(u.stem, u);
            } else if (!/^world(?:-?\d+)$/.test(u.relDir)) {
                rootUnits.push(u);
            }
        }
        // Architectural consistency check: if any non-reference world has an extra or divergent wrapper, compile it directly
        for (const u of allUnits) {
            if (u.relDir === refWorld || !/^world(?:-?\d+)$/.test(u.relDir)) continue;
            const refU = refUnitMap.get(u.stem);
            if (!refU || refU.stages.length !== u.stages.length) {
                divergentWorldUnits.push(u);
                continue;
            }
            let same = true;
            for (let i = 0; i < u.stages.length; i++) {
                const a = cachedRead(u.stages[i].file).replace(/\r\n/g, '\n');
                const b = cachedRead(refU.stages[i].file).replace(/\r\n/g, '\n');
                if (a !== b) { same = false; break; }
            }
            if (!same) divergentWorldUnits.push(u);
        }
    } else {
        for (const u of allUnits) rootUnits.push(u);
    }

    const activeMatrix = Array.isArray(matrixOverrides)
        ? matrixOverrides
        : (enableMatrix && Array.isArray(config.glslCompile?.matrix) ? config.glslCompile.matrix : []);

    const immediateErrors = [];
    const jobs = [];
    let compiledPrograms = 0;
    let compiledVariants = 0;

    function normDep(p) {
        const resolved = path.resolve(p);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }

    function buildJob(unit, { label = null, swapWorldFile = null, macroOverrides: overrides = null } = {}) {
        const preparedStages = [];
        const allReferencedMacros = new Set();
        const deps = new Set();
        let lineOffset = 0;
        const hash = crypto.createHash('sha1');
        hash.update(compilerSignature);
        hash.update('\0');
        hash.update(unit.compileMode);

        for (const st of unit.stages) {
            const relFile = path.relative(rootDir, st.file).replace(/\\/g, '/');
            const expanded = expandGlslSource({
                entryFile: st.file,
                shadersDir,
                rootDir,
                readSource: cachedRead,
                swapWorldFile,
                macroOverrides: overrides,
                cachedClean,
                cachedExists,
            });

            for (const incFile of expanded.includedFiles) deps.add(normDep(incFile));

            if (expanded.externalIncludes.length > 0) {
                for (const target of new Set(expanded.externalIncludes)) {
                    immediateErrors.push({
                        file: relFile,
                        line: null,
                        validator: 'glslang:include',
                        message: `${relFile} includes "${path.relative(shadersDir, target).replace(/\\/g, '/')}" outside the shaders directory; compiler validation cannot stage it safely.`,
                    });
                }
                return { referencedMacros: allReferencedMacros, externalError: true };
            }

            for (const m of expanded.referencedMacros) allReferencedMacros.add(m);

            const eff = computeEffectiveGlslVersion(config.glslVersion || '330 compatibility', st.policy);
            const verNum = eff.parsed?.number || Number(String(eff.spec || '').match(/\d+/)?.[0] || 330);
            if (verNum <= 150) lineOffset = 1;
            const preambles = getConfiguredPreambles(st.policy, st.stage);
            let footerCode = '';

            if (unit.compileMode === 'snippet') {
                footerCode = 'void main() {}';
            } else if (unit.compileMode === 'voxy_patch') {
                const voxyJsonPath = path.join(unit.dir, 'voxy.json');
                deps.add(normDep(voxyJsonPath));
                const bindings = extractVoxyBindings({
                    voxyJsonPath,
                    shadersDir,
                    rootDir,
                    readSource: cachedRead,
                    swapWorldFile,
                    macroOverrides: overrides,
                });
                const voxyDecls = [VOXY_STRUCT_PREAMBLE];
                for (const uName of bindings.uniforms) {
                    const uType = customUniformTypes[uName] || STANDARD_UNIFORM_TYPES[uName] || 'float';
                    voxyDecls.push(`uniform ${uType} ${uName};`);
                }
                for (const [sName, sType] of Object.entries(bindings.samplers)) {
                    voxyDecls.push(`uniform ${sType} ${sName};`);
                }
                preambles.unshift(voxyDecls.join('\n'));
                footerCode = 'void main() { VoxyFragmentParameters _voxy_params; voxy_emitFragment(_voxy_params); }';
            }

            const trailingOverrides = (!expanded.overridesInjected && expanded.overrideLines.length > 0)
                ? expanded.overrideLines
                : [];

            const finalGlsl = assembleNativeGlsl({
                expandedSource: expanded.source,
                stage: st.stage,
                policy: st.policy,
                effectiveVersion: eff.spec,
                preambleChunks: preambles,
                hostMacroOverrides: expanded.hostOverrideLines,
                extraTrailingOverrides: trailingOverrides,
                footerCode,
            });

            hash.update('\0');
            hash.update(st.stage);
            hash.update('\0');
            hash.update(relFile);
            hash.update('\0');
            hash.update(finalGlsl);
            for (const [sid, srel] of expanded.sourceTable) {
                hash.update(`\0${sid}:${srel}`);
            }

            preparedStages.push({
                stage: st.stage,
                relFile,
                sourceTable: expanded.sourceTable,
                finalGlsl,
            });
        }

        const job = {
            id: `${unit.key}|${label || ''}`,
            unit,
            label,
            swapWorldFile,
            macroOverrides: overrides,
            lineOffset,
            deps,
            referencedMacros: allReferencedMacros,
            cacheKey: hash.digest('hex'),
            stages: preparedStages,
        };
        jobs.push(job);
        return { referencedMacros: allReferencedMacros, job };
    }

    const primaryUnits = [...rootUnits, ...refWorldUnits, ...divergentWorldUnits];
    const refMacrosByUnit = new Map();
    const allPackBranchMacros = new Set();

    function finalizePlanAfterPrimary() {
        // Deduplicate non-reference worlds using ONLY macros that actually appear in #if/#ifdef across the pack
        const refWorldFile = path.join(shadersDir, refWorld, 'world.glsl');
        const rawRefFlags = isWrapperMain ? resolveWorldBranchFlags(refWorldFile, shadersDir, cachedRead) : new Map();
        const filterBranch = (flagMap) => {
            const out = new Map();
            for (const [k, v] of flagMap) {
                if (allPackBranchMacros.has(k)) out.set(k, v);
            }
            return out;
        };
        const refWorldFlags = filterBranch(rawRefFlags);
        const uniqueWorldSwaps = [];

        if (isWrapperMain && !allWorlds && worldDirs.includes(refWorld)) {
            const seenSignatures = new Set();
            const refSig = [...refWorldFlags.entries()].sort().map(([k, v]) => `${k}=${v}`).join('|');
            seenSignatures.add(refSig);
            for (const w of worldDirs) {
                if (w === refWorld) continue;
                const wf = path.join(shadersDir, w, 'world.glsl');
                if (!cachedExists(wf)) continue;
                const flags = filterBranch(resolveWorldBranchFlags(wf, shadersDir, cachedRead));
                const sig = [...flags.entries()].sort().map(([k, v]) => `${k}=${v}`).join('|');
                if (seenSignatures.has(sig)) continue;
                seenSignatures.add(sig);
                const diffMacros = new Set();
                for (const [k, v] of flags) if (refWorldFlags.get(k) !== v) diffMacros.add(k);
                for (const [k, v] of refWorldFlags) if (flags.get(k) !== v) diffMacros.add(k);
                uniqueWorldSwaps.push({ worldName: w, worldFile: wf, diffMacros });
            }
        }

        const variantSpecs = [];
        for (const swap of uniqueWorldSwaps) {
            for (const unit of refWorldUnits) {
                const refs = refMacrosByUnit.get(unit);
                let affected = false;
                if (refs) {
                    for (const dm of swap.diffMacros) {
                        if (refs.has(dm)) { affected = true; break; }
                    }
                }
                if (!affected) continue;
                variantSpecs.push({ unit, opts: { label: swap.worldName, swapWorldFile: swap.worldFile } });
            }
        }
        for (const entry of activeMatrix) {
            const defines = entry?.defines || {};
            const changedKeys = Object.keys(defines);
            if (changedKeys.length === 0) continue;
            for (const unit of [...refWorldUnits, ...rootUnits]) {
                const refs = refMacrosByUnit.get(unit);
                if (!refs || !changedKeys.some((k) => refs.has(k))) continue;
                variantSpecs.push({ unit, opts: { label: `matrix:${entry.name || changedKeys.join('+')}`, macroOverrides: defines } });
            }
        }
        return { uniqueWorldSwaps, variantSpecs };
    }

    return {
        empty: false,
        runSync() {
            for (const unit of primaryUnits) {
                compiledPrograms++;
                const res = buildJob(unit);
                if (refWorldUnits.includes(unit) || rootUnits.includes(unit)) {
                    refMacrosByUnit.set(unit, res.referencedMacros);
                    for (const m of res.referencedMacros) allPackBranchMacros.add(m);
                }
            }
            const { uniqueWorldSwaps, variantSpecs } = finalizePlanAfterPrimary();
            for (const spec of variantSpecs) {
                compiledVariants++;
                buildJob(spec.unit, spec.opts);
            }
            return {
                empty: false,
                jobs,
                immediateErrors,
                compiledPrograms,
                compiledVariants,
                divergentCount: divergentWorldUnits.length,
                uniqueWorldSwapsCount: uniqueWorldSwaps.length,
            };
        },
        async runAsync(yieldEvery = 10) {
            const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));
            let tick = 0;
            for (const unit of primaryUnits) {
                compiledPrograms++;
                const res = buildJob(unit);
                if (refWorldUnits.includes(unit) || rootUnits.includes(unit)) {
                    refMacrosByUnit.set(unit, res.referencedMacros);
                    for (const m of res.referencedMacros) allPackBranchMacros.add(m);
                }
                if (++tick % yieldEvery === 0) await yieldLoop();
            }
            const { uniqueWorldSwaps, variantSpecs } = finalizePlanAfterPrimary();
            for (const spec of variantSpecs) {
                compiledVariants++;
                buildJob(spec.unit, spec.opts);
                if (++tick % yieldEvery === 0) await yieldLoop();
            }
            return {
                empty: false,
                jobs,
                immediateErrors,
                compiledPrograms,
                compiledVariants,
                divergentCount: divergentWorldUnits.length,
                uniqueWorldSwapsCount: uniqueWorldSwaps.length,
            };
        },
    };
}

function stageJobFiles(job, tempRoot, seqRef) {
    const stagedFileMap = new Map();
    const sourceTablesByStagedFile = new Map();
    const stageArgs = [];
    const stagedStages = [];
    for (const st of job.stages) {
        const stagedName = `u${seqRef.n++}_${job.unit.stem}.${st.stage}`;
        const stagedPath = path.join(tempRoot, stagedName);
        fs.writeFileSync(stagedPath, st.finalGlsl, 'utf8');
        stagedFileMap.set(stagedPath, { relFile: st.relFile, sourceTable: st.sourceTable });
        sourceTablesByStagedFile.set(stagedPath, st.sourceTable);
        stageArgs.push(stagedPath);
        stagedStages.push({ stage: st.stage, path: stagedPath });
    }
    const args = job.unit.compileMode === 'linked' && stageArgs.length > 1
        ? ['-l', ...stageArgs]
        : stageArgs;
    return {
        args,
        link: job.unit.compileMode === 'linked' && stageArgs.length > 1,
        stagedStages,
        stagedFileMap,
        sourceTablesByStagedFile,
    };
}

function buildErrorEntry(job, rawErrorOrText, stagedFileMap, sourceTablesByStagedFile, rootDir, { tagPrefix = 'glslang', forceLinkOnly = false } = {}) {
    const rawStr = typeof rawErrorOrText === 'string' ? rawErrorOrText : errorText(rawErrorOrText);
    const norm = normalizeDiagnostic(rawStr, stagedFileMap, sourceTablesByStagedFile, rootDir, job.lineOffset || 0);
    const fallbackFile = path.relative(rootDir, job.unit.stages[0].file).replace(/\\/g, '/');
    const isLinkOnly = forceLinkOnly || (/ERROR:\s+Linking\b/i.test(norm.message) && !/\d+\s+compilation errors?\./i.test(norm.message));
    const validatorTag = job.unit.compileMode === 'voxy_patch'
        ? `${tagPrefix}:voxy`
        : job.unit.compileMode === 'snippet'
            ? `${tagPrefix}:snippet`
            : job.unit.compileMode === 'compute'
                ? `${tagPrefix}:compute`
                : (isLinkOnly ? `${tagPrefix}:link` : `${tagPrefix}:compile`);
    return {
        file: norm.file || fallbackFile,
        line: norm.line,
        validator: validatorTag,
        rawMessage: norm.message || `${fallbackFile} failed GLSL compilation.`,
    };
}

function finalizeValidationResult(plan, jobResults, { freshCount, cachedCount, skippedByDepGraph = 0, workers = 1, backendLabel = 'glslangValidator', backendMode = 'glslang' }) {
    const errors = [...plan.immediateErrors];
    const warnings = [];
    for (let i = 0; i < plan.jobs.length; i++) {
        const res = jobResults[i];
        if (res && !res.ok && res.error) {
            const job = plan.jobs[i];
            const prefix = job.label ? `[${job.label}] ` : '';
            errors.push({
                file: res.error.file,
                line: res.error.line,
                validator: res.error.validator,
                message: `${prefix}${res.error.rawMessage}`,
            });
        }
    }

    const parts = [`Compiled ${plan.compiledPrograms} native GLSL program(s)`];
    if (plan.compiledVariants > 0) parts.push(`${plan.compiledVariants} world/macro variant(s)`);
    if (plan.divergentCount > 0) parts.push(`${plan.divergentCount} divergent world override(s)`);
    if (plan.uniqueWorldSwapsCount > 0) parts.push(`across ${plan.uniqueWorldSwapsCount + 1} unique dimension profile(s)`);
    const stats = [];
    if (skippedByDepGraph > 0) {
        stats.push(`${freshCount} compiled, ${cachedCount} cached, ${skippedByDepGraph} unchanged via dep-graph`);
    } else if (cachedCount > 0) {
        stats.push(`${freshCount} compiled, ${cachedCount} cached`);
    }
    if (backendMode === 'glslang' && workers > 1 && freshCount > 1) stats.push(`${workers} workers`);
    else if (backendMode === 'driver' && freshCount > 0) stats.push('single WGL context');
    const statSuffix = stats.length > 0 ? ` (${stats.join(', ')})` : '';

    return {
        status: errors.length > 0 ? 'fail' : (warnings.length > 0 ? 'warn' : 'pass'),
        summary: `${parts.join(', ')} with ${backendLabel}${statSuffix}.`,
        backend: backendMode,
        backendLabel,
        errors,
        warnings,
        stats: { freshCount, cachedCount, skippedByDepGraph, workers },
    };
}

export function validateGlslStages({
    rootDir,
    shadersDir,
    shaderFiles,
    config = {},
    compilerPath,
    backend = 'auto',
    allWorlds = false,
    enableMatrix = false,
    matrixOverrides = null,
    compileCache = null,
    cacheFile = null,
    readSource = (file) => fs.readFileSync(file, 'utf8'),
    readClean = null,
    runCompiler = (compiler, args) => execFileSync(compiler, args, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
    }),
    runDriverBatch = runGlDriverBatchSync,
}) {
    const customRunner = arguments[0] && Object.prototype.hasOwnProperty.call(arguments[0], 'runCompiler');
    const resolved = customRunner && compilerPath
        ? { mode: 'glslang', compilerPath, tagPrefix: 'glslang', label: 'glslangValidator' }
        : resolveGlslBackend({ backend, compilerPath });

    if (resolved.mode === 'none') {
        return {
            status: 'skipped',
            summary: resolved.reason,
            errors: [],
            warnings: [],
        };
    }

    const compilerSignature = resolved.mode === 'driver'
        ? resolved.signature
        : (customRunner ? `${resolved.compilerPath}|custom` : getCompilerSignature(resolved.compilerPath));
    const planRunner = prepareGlslValidationPlan({
        rootDir,
        shadersDir,
        shaderFiles,
        config,
        compilerPath: resolved.compilerPath || 'gl-driver',
        compilerSignature,
        allWorlds,
        enableMatrix,
        matrixOverrides,
        readSource,
        readClean,
    });

    if (planRunner.empty) {
        return {
            status: 'pass',
            summary: 'No GLSL shader programs found to compile.',
            errors: [],
            warnings: [],
        };
    }
    const plan = planRunner.runSync();

    const cacheMap = compileCache instanceof Map
        ? compileCache
        : (cacheFile ? loadDiskGlslCache(cacheFile, compilerSignature) : new Map());
    const useCache = Boolean(compileCache instanceof Map || cacheFile);

    let tempRoot = null;
    const seqRef = { n: 0 };
    let freshCount = 0;
    let cachedCount = 0;
    let cacheDirty = false;
    const jobResults = new Array(plan.jobs.length);

    try {
        if (resolved.mode === 'driver') {
            const batchJobs = [];
            const metaByBatchId = new Map();
            for (let i = 0; i < plan.jobs.length; i++) {
                const job = plan.jobs[i];
                if (useCache && cacheMap.has(job.cacheKey)) {
                    cachedCount++;
                    jobResults[i] = cacheMap.get(job.cacheKey);
                    continue;
                }
                if (!tempRoot) tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-glsl-'));
                const staged = stageJobFiles(job, tempRoot, seqRef);
                const bid = batchJobs.length;
                batchJobs.push({ id: bid, link: staged.link, stages: staged.stagedStages });
                metaByBatchId.set(bid, { index: i, job, staged });
                freshCount++;
            }
            if (batchJobs.length > 0) {
                const out = runDriverBatch(batchJobs, tempRoot);
                for (const r of out.results || []) {
                    const meta = metaByBatchId.get(r.id);
                    if (!meta) continue;
                    const entry = r.ok
                        ? { ok: true, error: null }
                        : {
                            ok: false,
                            error: buildErrorEntry(
                                meta.job,
                                r.log || 'OpenGL driver shader compilation failed.',
                                meta.staged.stagedFileMap,
                                meta.staged.sourceTablesByStagedFile,
                                rootDir,
                                { tagPrefix: 'gl-driver', forceLinkOnly: Boolean(r.linkOnly) },
                            ),
                        };
                    jobResults[meta.index] = entry;
                    if (useCache) {
                        cacheMap.set(meta.job.cacheKey, entry);
                        cacheDirty = true;
                    }
                }
            }
        } else {
            for (let i = 0; i < plan.jobs.length; i++) {
                const job = plan.jobs[i];
                if (useCache && cacheMap.has(job.cacheKey)) {
                    cachedCount++;
                    jobResults[i] = cacheMap.get(job.cacheKey);
                    continue;
                }
                if (!tempRoot) tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-glsl-'));
                const { args, stagedFileMap, sourceTablesByStagedFile } = stageJobFiles(job, tempRoot, seqRef);
                freshCount++;
                let entry;
                try {
                    runCompiler(resolved.compilerPath, args);
                    entry = { ok: true, error: null };
                } catch (error) {
                    entry = { ok: false, error: buildErrorEntry(job, error, stagedFileMap, sourceTablesByStagedFile, rootDir, { tagPrefix: 'glslang' }) };
                }
                jobResults[i] = entry;
                if (useCache) {
                    cacheMap.set(job.cacheKey, entry);
                    cacheDirty = true;
                }
            }
        }
    } finally {
        if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    if (cacheFile && cacheDirty) saveDiskGlslCache(cacheFile, compilerSignature, cacheMap);
    return finalizeValidationResult(plan, jobResults, {
        freshCount,
        cachedCount,
        workers: 1,
        backendLabel: resolved.label,
        backendMode: resolved.mode,
    });
}

function normDepPath(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function setsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
}

function buildReverseDeps(jobs) {
    const rev = new Map();
    for (let i = 0; i < jobs.length; i++) {
        for (const dep of jobs[i].deps || []) {
            if (!rev.has(dep)) rev.set(dep, new Set());
            rev.get(dep).add(i);
        }
    }
    return rev;
}

function canUseIncrementalWatchPath(watchState, stateKey, changedFiles) {
    if (!watchState || !watchState.snapshot || watchState.snapshot.key !== stateKey) return false;
    if (!Array.isArray(changedFiles) || changedFiles.length === 0) return false;
    if (watchState.snapshot.plan.immediateErrors.length > 0) return false;
    for (const f of changedFiles) {
        const base = path.basename(f).toLowerCase();
        // World definitions, properties, Voxy JSON, or config require a full plan rebuild
        if (base === 'world.glsl' || base === 'shaders.properties' || base === 'voxy.json' || base === 'pack.config.json') {
            return false;
        }
        if (!fs.existsSync(f)) return false;
    }
    return true;
}

async function executeWorkQueueAsync({
    workQueue,
    resolved,
    rootDir,
    concurrency,
    cacheMap,
    jobResults,
    execAsync,
    runDriverBatchAsync,
}) {
    const freshCount = workQueue.length;
    const workers = resolved.mode === 'driver'
        ? 1
        : Math.min(defaultConcurrency(concurrency), Math.max(1, freshCount));
    let tempRoot = null;
    const seqRef = { n: 0 };
    let cacheDirty = false;

    try {
        if (freshCount > 0) {
            tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-glsl-'));
            if (resolved.mode === 'driver') {
                const batchJobs = [];
                const metaByBatchId = new Map();
                for (let b = 0; b < workQueue.length; b++) {
                    const item = workQueue[b];
                    const staged = stageJobFiles(item.repJob, tempRoot, seqRef);
                    batchJobs.push({ id: b, link: staged.link, stages: staged.stagedStages });
                    metaByBatchId.set(b, { item, staged });
                }
                const out = await runDriverBatchAsync(batchJobs, tempRoot);
                for (const r of out.results || []) {
                    const meta = metaByBatchId.get(r.id);
                    if (!meta) continue;
                    const entry = r.ok
                        ? { ok: true, error: null }
                        : {
                            ok: false,
                            error: buildErrorEntry(
                                meta.item.repJob,
                                r.log || 'OpenGL driver shader compilation failed.',
                                meta.staged.stagedFileMap,
                                meta.staged.sourceTablesByStagedFile,
                                rootDir,
                                { tagPrefix: 'gl-driver', forceLinkOnly: Boolean(r.linkOnly) },
                            ),
                        };
                    cacheMap.set(meta.item.repJob.cacheKey, entry);
                    cacheDirty = true;
                    for (const idx of meta.item.indices) jobResults[idx] = entry;
                }
            } else {
                let cursor = 0;
                const workerLoop = async () => {
                    while (cursor < workQueue.length) {
                        const item = workQueue[cursor++];
                        const job = item.repJob;
                        const { args, stagedFileMap, sourceTablesByStagedFile } = stageJobFiles(job, tempRoot, seqRef);
                        let entry;
                        try {
                            await execAsync(resolved.compilerPath, args);
                            entry = { ok: true, error: null };
                        } catch (error) {
                            entry = {
                                ok: false,
                                error: buildErrorEntry(job, error, stagedFileMap, sourceTablesByStagedFile, rootDir, { tagPrefix: 'glslang' }),
                            };
                        }
                        cacheMap.set(job.cacheKey, entry);
                        cacheDirty = true;
                        for (const idx of item.indices) jobResults[idx] = entry;
                    }
                };
                await Promise.all(Array.from({ length: workers }, () => workerLoop()));
            }
        }
    } finally {
        if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    return { freshCount, workers, cacheDirty };
}

export async function validateGlslStagesAsync({
    rootDir,
    shadersDir,
    shaderFiles,
    config = {},
    compilerPath,
    backend = 'auto',
    allWorlds = false,
    enableMatrix = false,
    matrixOverrides = null,
    compileCache = null,
    cacheFile = null,
    concurrency = null,
    watchState = null,
    changedFiles = null,
    readSource = (file) => fs.readFileSync(file, 'utf8'),
    readClean = null,
    runCompilerAsync = null,
    runDriverBatchAsync = runGlDriverBatchAsync,
}) {
    const resolved = runCompilerAsync && compilerPath
        ? { mode: 'glslang', compilerPath, tagPrefix: 'glslang', label: 'glslangValidator' }
        : resolveGlslBackend({ backend, compilerPath });

    if (resolved.mode === 'none') {
        return {
            status: 'skipped',
            summary: resolved.reason,
            errors: [],
            warnings: [],
        };
    }

    const compilerSignature = resolved.mode === 'driver'
        ? resolved.signature
        : (runCompilerAsync ? `${resolved.compilerPath}|custom` : getCompilerSignature(resolved.compilerPath));
    const stateKey = `${compilerSignature}|${allWorlds}|${enableMatrix}|${shaderFiles.length}|${config.glslVersion || ''}`;

    let cacheMap;
    if (compileCache instanceof Map) {
        cacheMap = compileCache;
        if (cacheMap.size === 0 && cacheFile) {
            for (const [k, v] of loadDiskGlslCache(cacheFile, compilerSignature)) cacheMap.set(k, v);
        }
    } else if (cacheFile) {
        cacheMap = loadDiskGlslCache(cacheFile, compilerSignature);
    } else {
        cacheMap = new Map();
    }

    const execAsync = runCompilerAsync || ((compiler, args) => new Promise((resolve, reject) => {
        execFile(compiler, args, {
            cwd: rootDir,
            encoding: 'utf8',
            timeout: 15000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
        }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                reject(err);
            } else {
                resolve(stdout);
            }
        });
    }));

    // Fast reverse-include-graph incremental path for watch scans:
    // skip expanding/hashing all programs that do not depend on any changed file.
    if (canUseIncrementalWatchPath(watchState, stateKey, changedFiles)) {
        const snap = watchState.snapshot;
        const affectedIndices = new Set();
        for (const f of changedFiles) {
            const hits = snap.reverseDeps.get(normDepPath(f));
            if (hits) for (const idx of hits) affectedIndices.add(idx);
        }

        if (affectedIndices.size === 0) {
            return finalizeValidationResult(snap.plan, snap.jobResults, {
                freshCount: 0,
                cachedCount: 0,
                skippedByDepGraph: snap.plan.jobs.length,
                workers: 1,
                backendLabel: resolved.label,
                backendMode: resolved.mode,
            });
        }

        // Re-expand ONLY the affected jobs; if any affected job's referenced macros changed, fall through to full plan rebuild
        const rawCache = new Map();
        const cleanCache = new Map();
        const existsCache = new Map();
        const cachedRead = (file) => {
            if (!rawCache.has(file)) rawCache.set(file, readSource(file));
            return rawCache.get(file);
        };
        const cachedClean = (file) => {
            if (!cleanCache.has(file)) {
                cleanCache.set(file, readClean ? readClean(file) : stripCommentsPreserveLines(cachedRead(file).replace(/^\uFEFF/, '')));
            }
            return cleanCache.get(file);
        };
        const cachedExists = (file) => {
            if (!existsCache.has(file)) existsCache.set(file, fs.existsSync(file));
            return existsCache.get(file);
        };
        const customUniformTypes = parseCustomUniformTypes(shadersDir, cachedRead);

        let fallbackFull = false;
        const rebuiltByIdx = new Map();
        for (const idx of affectedIndices) {
            const prevJob = snap.plan.jobs[idx];
            const preparedStages = [];
            const allReferencedMacros = new Set();
            const deps = new Set();
            let lineOffset = 0;
            const hash = crypto.createHash('sha1');
            hash.update(compilerSignature);
            hash.update('\0');
            hash.update(prevJob.unit.compileMode);

            for (const st of prevJob.unit.stages) {
                const relFile = path.relative(rootDir, st.file).replace(/\\/g, '/');
                const expanded = expandGlslSource({
                    entryFile: st.file,
                    shadersDir,
                    rootDir,
                    readSource: cachedRead,
                    swapWorldFile: prevJob.swapWorldFile,
                    macroOverrides: prevJob.macroOverrides,
                    cachedClean,
                    cachedExists,
                });
                if (expanded.externalIncludes.length > 0) { fallbackFull = true; break; }
                for (const incFile of expanded.includedFiles) deps.add(normDepPath(incFile));
                for (const m of expanded.referencedMacros) allReferencedMacros.add(m);

                const eff = computeEffectiveGlslVersion(config.glslVersion || '330 compatibility', st.policy);
                const verNum = eff.parsed?.number || Number(String(eff.spec || '').match(/\d+/)?.[0] || 330);
                if (verNum <= 150) lineOffset = 1;
                const preambles = getConfiguredPreambles(st.policy, st.stage);
                let footerCode = '';
                if (prevJob.unit.compileMode === 'snippet') {
                    footerCode = 'void main() {}';
                } else if (prevJob.unit.compileMode === 'voxy_patch') {
                    const voxyJsonPath = path.join(prevJob.unit.dir, 'voxy.json');
                    deps.add(normDepPath(voxyJsonPath));
                    const bindings = extractVoxyBindings({
                        voxyJsonPath,
                        shadersDir,
                        rootDir,
                        readSource: cachedRead,
                        swapWorldFile: prevJob.swapWorldFile,
                        macroOverrides: prevJob.macroOverrides,
                    });
                    const voxyDecls = [VOXY_STRUCT_PREAMBLE];
                    for (const uName of bindings.uniforms) {
                        const uType = customUniformTypes[uName] || STANDARD_UNIFORM_TYPES[uName] || 'float';
                        voxyDecls.push(`uniform ${uType} ${uName};`);
                    }
                    for (const [sName, sType] of Object.entries(bindings.samplers)) {
                        voxyDecls.push(`uniform ${sType} ${sName};`);
                    }
                    preambles.unshift(voxyDecls.join('\n'));
                    footerCode = 'void main() { VoxyFragmentParameters _voxy_params; voxy_emitFragment(_voxy_params); }';
                }

                const trailingOverrides = (!expanded.overridesInjected && expanded.overrideLines.length > 0)
                    ? expanded.overrideLines
                    : [];
                const finalGlsl = assembleNativeGlsl({
                    expandedSource: expanded.source,
                    stage: st.stage,
                    policy: st.policy,
                    effectiveVersion: eff.spec,
                    preambleChunks: preambles,
                    extraTrailingOverrides: trailingOverrides,
                    footerCode,
                });

                hash.update('\0');
                hash.update(st.stage);
                hash.update('\0');
                hash.update(relFile);
                hash.update('\0');
                hash.update(finalGlsl);
                for (const [sid, srel] of expanded.sourceTable) {
                    hash.update(`\0${sid}:${srel}`);
                }
                preparedStages.push({
                    stage: st.stage,
                    relFile,
                    sourceTable: expanded.sourceTable,
                    finalGlsl,
                });
            }

            if (fallbackFull) break;
            if (!setsEqual(allReferencedMacros, prevJob.referencedMacros || new Set())) {
                fallbackFull = true;
                break;
            }
            rebuiltByIdx.set(idx, {
                ...prevJob,
                lineOffset,
                deps,
                referencedMacros: allReferencedMacros,
                cacheKey: hash.digest('hex'),
                stages: preparedStages,
            });
        }

        if (!fallbackFull) {
            const pendingByKey = new Map();
            let cachedCount = 0;
            for (const [idx, job] of rebuiltByIdx) {
                snap.plan.jobs[idx] = job;
                if (cacheMap.has(job.cacheKey)) {
                    cachedCount++;
                    snap.jobResults[idx] = cacheMap.get(job.cacheKey);
                } else if (pendingByKey.has(job.cacheKey)) {
                    cachedCount++;
                    pendingByKey.get(job.cacheKey).indices.push(idx);
                } else {
                    pendingByKey.set(job.cacheKey, { repJob: job, indices: [idx] });
                }
            }

            const { freshCount, workers, cacheDirty } = await executeWorkQueueAsync({
                workQueue: [...pendingByKey.values()],
                resolved,
                rootDir,
                concurrency,
                cacheMap,
                jobResults: snap.jobResults,
                execAsync,
                runDriverBatchAsync,
            });

            snap.reverseDeps = buildReverseDeps(snap.plan.jobs);
            if (cacheFile && cacheDirty) saveDiskGlslCache(cacheFile, compilerSignature, cacheMap);
            return finalizeValidationResult(snap.plan, snap.jobResults, {
                freshCount,
                cachedCount,
                skippedByDepGraph: snap.plan.jobs.length - affectedIndices.size,
                workers,
                backendLabel: resolved.label,
                backendMode: resolved.mode,
            });
        }
    }

    const planRunner = prepareGlslValidationPlan({
        rootDir,
        shadersDir,
        shaderFiles,
        config,
        compilerPath: resolved.compilerPath || 'gl-driver',
        compilerSignature,
        allWorlds,
        enableMatrix,
        matrixOverrides,
        readSource,
        readClean,
    });

    if (planRunner.empty) {
        if (watchState) watchState.snapshot = null;
        return {
            status: 'pass',
            summary: 'No GLSL shader programs found to compile.',
            errors: [],
            warnings: [],
        };
    }
    const plan = await planRunner.runAsync(10);

    const jobResults = new Array(plan.jobs.length);
    const pendingByKey = new Map(); // cacheKey -> { repJob, indices: number[] }
    let cachedCount = 0;

    for (let i = 0; i < plan.jobs.length; i++) {
        const job = plan.jobs[i];
        if (cacheMap.has(job.cacheKey)) {
            cachedCount++;
            jobResults[i] = cacheMap.get(job.cacheKey);
            continue;
        }
        if (pendingByKey.has(job.cacheKey)) {
            // Identical expanded GLSL within the same scan — deduplicate!
            cachedCount++;
            pendingByKey.get(job.cacheKey).indices.push(i);
        } else {
            pendingByKey.set(job.cacheKey, { repJob: job, indices: [i] });
        }
    }

    const { freshCount, workers, cacheDirty } = await executeWorkQueueAsync({
        workQueue: [...pendingByKey.values()],
        resolved,
        rootDir,
        concurrency,
        cacheMap,
        jobResults,
        execAsync,
        runDriverBatchAsync,
    });

    if (watchState) {
        watchState.snapshot = {
            key: stateKey,
            plan,
            jobResults,
            reverseDeps: buildReverseDeps(plan.jobs),
        };
    }

    if (cacheFile && cacheDirty) saveDiskGlslCache(cacheFile, compilerSignature, cacheMap);
    return finalizeValidationResult(plan, jobResults, {
        freshCount,
        cachedCount,
        workers,
        backendLabel: resolved.label,
        backendMode: resolved.mode,
    });
}
