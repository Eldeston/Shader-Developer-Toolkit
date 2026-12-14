/**
 * Shared OpenGL / GLSL specification rules, stage capability limits,
 * and non-destructive migration auditor (warnings + breaking guards).
 *
 * Designed to inform developers before upgrading/downgrading a pack's GLSL
 * specification without rewriting shader logic behind their back.
 */

import fs from 'node:fs';
import path from 'node:path';

export const VALID_GLSL_VERSIONS = [120, 130, 140, 150, 330, 400, 410, 420, 430, 440, 450, 460];

export const STAGE_GLSL_REQUIREMENTS = {
    vsh:  { minVersion: 120, label: 'Vertex (.vsh)' },
    vert: { minVersion: 120, label: 'Vertex (.vert)' },
    fsh:  { minVersion: 120, label: 'Fragment (.fsh)' },
    frag: { minVersion: 120, label: 'Fragment (.frag)' },
    glsl: { minVersion: 120, label: 'GLSL stage (.glsl)' },
    gsh:  { minVersion: 150, label: 'Geometry (.gsh)' },
    geom: { minVersion: 150, label: 'Geometry (.geom)' },
    tcs:  { minVersion: 400, label: 'Tessellation Control (.tcs)' },
    tes:  { minVersion: 400, label: 'Tessellation Evaluation (.tes)' },
    csh:  { minVersion: 430, label: 'Compute (.csh)' },
    comp: { minVersion: 430, label: 'Compute (.comp)' },
    json: { minVersion: 0,   label: 'JSON config (.json)' },
};

// Legacy compatibility-only constructs removed in GLSL 150+ core profile
const CORE_REMOVED_PATTERNS = [
    {
        id: 'legacy-vertex-builtins',
        rx: /\b(gl_Vertex|gl_Color|gl_SecondaryColor|gl_Normal|gl_MultiTexCoord[0-7]|gl_FogCoord|ftransform)\b/,
        detail: 'Legacy fixed-function vertex attribute / built-in (removed in core profile; use Iris vaPosition/vaColor/vaUV0/vaNormal)',
    },
    {
        id: 'legacy-matrices',
        rx: /\b(gl_ModelViewMatrix|gl_ProjectionMatrix|gl_ModelViewProjectionMatrix|gl_NormalMatrix|gl_TextureMatrix|gl_ModelViewMatrixInverse|gl_ProjectionMatrixInverse)\b/,
        detail: 'Legacy built-in matrix uniform (removed in core profile; use Iris modelViewMatrix/projectionMatrix/textureMatrix)',
    },
    {
        id: 'legacy-frag-outputs',
        rx: /\b(gl_FragColor|gl_FragData|gl_FrontColor|gl_BackColor|gl_TexCoord|gl_ClipVertex|gl_FogFragCoord)\b/,
        detail: 'Legacy fixed-function varying/output (removed in core profile; use explicit in/out + layout(location = N))',
    },
    {
        id: 'legacy-qualifiers',
        rx: /^\s*(attribute|varying)\s+/,
        detail: 'Legacy "attribute"/"varying" qualifier (removed in core profile; use "in"/"out")',
    },
    {
        id: 'legacy-texture-funcs',
        rx: /\b(texture2D|texture3D|textureCube|texture2DLod|texture2DProj|texture2DGradARB|shadow2D|shadow2DProj)\s*\(/,
        detail: 'Legacy texture sampling function (removed in core profile; use texture/textureLod/textureGrad)',
    },
];

// Features requiring a minimum GLSL version (checked on downgrade)
const MIN_VERSION_FEATURES = [
    {
        minVersion: 430,
        id: 'compute-ssbo',
        rx: /\b(local_size_x|memoryBarrierShared|memoryBarrierBuffer|groupMemoryBarrier)\b|^\s*(?:layout\s*\([^)]*\)\s*)?(?:readonly\s+|writeonly\s+|coherent\s+)*buffer\s+[A-Za-z_]/,
        detail: 'Compute / SSBO construct requires GLSL >= 430',
    },
    {
        minVersion: 420,
        id: 'image-binding',
        rx: /\b(imageLoad|imageStore|imageAtomicAdd|imageSize|atomicCounter)\s*\(|layout\s*\([^)]*\bbinding\s*=/,
        detail: 'Image load/store or explicit layout(binding = ...) requires GLSL >= 420',
    },
    {
        minVersion: 400,
        id: 'glsl-400-builtins',
        rx: /\b(textureGather|textureGatherOffset|fma|bitfieldExtract|bitfieldInsert|findLSB|findMSB|frexp|ldexp|interpolateAtCentroid|interpolateAtSample)\s*\(|\b(double|dvec[234]|dmat[234](?:x[234])?)\b/,
        detail: 'GLSL 400+ built-in or double-precision type requires GLSL >= 400',
    },
    {
        minVersion: 330,
        id: 'layout-location',
        rx: /layout\s*\([^)]*\blocation\s*=/,
        detail: 'Explicit layout(location = ...) requires GLSL >= 330',
    },
    {
        minVersion: 130,
        id: 'glsl-130-builtins',
        rx: /\b(texelFetch|textureSize|uint|uvec[234]|flat|noperspective)\b/,
        detail: 'texelFetch/textureSize/uint/interpolation qualifiers require GLSL >= 130',
    },
];

// Keywords introduced in newer GLSL versions that break compilation if used as variable/function names
const NEW_KEYWORDS_BY_VERSION = [
    { since: 400, keywords: ['sample', 'subroutine', 'patch', 'precise'] },
    { since: 420, keywords: ['atomic_uint', 'coherent', 'restrict', 'readonly', 'writeonly'] },
    { since: 430, keywords: ['buffer', 'shared', 'resource'] },
];

export function parseStrictGlslSpec(raw) {
    const m = String(raw || '').trim().match(/^(\d{3})(?:\s+(core|compatibility))?$/i);
    if (!m) {
        return {
            ok: false,
            error: `Invalid GLSL spec "${raw}". Expected e.g. "330 compatibility", "430 compatibility", "460 core" (versions: ${VALID_GLSL_VERSIONS.join(', ')}).`,
        };
    }
    const number = Number(m[1]);
    if (!VALID_GLSL_VERSIONS.includes(number)) {
        return {
            ok: false,
            error: `Unsupported GLSL version ${number}. Valid OpenGL GLSL versions: ${VALID_GLSL_VERSIONS.join(', ')}.`,
        };
    }
    let profile = m[2] ? m[2].toLowerCase() : (number >= 150 ? 'compatibility' : '');
    if (number < 150 && profile) {
        return {
            ok: false,
            error: `GLSL ${number} predates core/compatibility profiles (introduced in GLSL 150). Omit the profile suffix.`,
        };
    }
    const formatted = profile ? `${number} ${profile}` : `${number}`;
    return { ok: true, number, profile: profile || 'compatibility', raw: formatted };
}

export function getStageRequirement(ext) {
    const clean = String(ext || '').replace(/^\./, '').toLowerCase();
    return STAGE_GLSL_REQUIREMENTS[clean] || { minVersion: 120, label: `Stage (.${clean})` };
}

/**
 * Resolves the effective GLSL policy for a shader program stem + stage extension
 * by combining built-in Iris/OpenGL stage rules, pack.config.json `programPresets`,
 * and `stageOverrides`.
 *
 * Policy fields:
 *  - omitVersion / omitVersionReason / injectedGlslVersion (e.g. Voxy injects `#version 460 core`)
 *  - pinnedGlslVersion (hardcoded exact spec in stageOverrides.glslVersion; never auto-overwritten by pack-wide upgrades)
 *  - minGlslVersion (minimum version floor; pack-wide upgrades use max(target, floor))
 *  - requiredProfile ('core' | 'compatibility' | null; e.g. Iris gbuffers_line requires 'core')
 *  - compileMode ('linked' | 'snippet' | 'voxy_patch')
 */
export function resolveProgramGlslPolicy(stem, ext, cfg = {}) {
    const cleanExt = String(ext || '').replace(/^\./, '').toLowerCase();
    const baseStem = String(stem || '').replace(/_[a-z]$/i, '');
    const override = cfg.stageOverrides?.[stem] || cfg.stageOverrides?.[baseStem] || null;
    let preset = null;
    for (const p of cfg.programPresets || []) {
        if (p.match && new RegExp(p.match).test(stem)) {
            preset = p;
            break;
        }
    }

    const isLineShader = stem === 'gbuffers_line' || baseStem === 'gbuffers_line';
    const stageReq = getStageRequirement(cleanExt);

    const omitVersion = Boolean(override?.omitVersion ?? preset?.omitVersion);
    const omitVersionReason = override?.omitVersion
        ? (override.reason || 'mod injects its own #version')
        : (preset?.omitVersion ? (preset.omitVersionReason || preset.reason || 'mod injects its own #version') : null);
    const injectedGlslVersion = override?.injectedGlslVersion || preset?.injectedGlslVersion || null;

    const requiredProfile = override?.requiredProfile
        || preset?.requiredProfile
        || (isLineShader ? 'core' : null);

    const pinnedGlslVersion = override?.glslVersion || null;
    let minGlslVersion = override?.minGlslVersion || preset?.minGlslVersion || null;
    if (!minGlslVersion && isLineShader && !pinnedGlslVersion) {
        minGlslVersion = '330 core';
    }

    const compileMode = override?.compileMode
        || preset?.compileMode
        || (omitVersion && /^voxy_/i.test(stem) ? 'voxy_patch' : 'linked');

    const reason = override?.reason || preset?.reason || (isLineShader ? 'Iris/Minecraft line shader requires core profile (>=330)' : null);

    return {
        stem,
        baseStem,
        ext: cleanExt,
        stageReq,
        override,
        preset,
        isLineShader,
        omitVersion,
        omitVersionReason,
        injectedGlslVersion,
        pinnedGlslVersion,
        minGlslVersion,
        requiredProfile,
        compileMode,
        reason,
    };
}

/**
 * Computes the expected #version spec string for a program given a pack-level target spec and its policy.
 * Returns { spec, parsed, reason, pinned }.
 */
export function computeEffectiveGlslVersion(packTargetSpec, policy) {
    if (policy.omitVersion) {
        const injected = policy.injectedGlslVersion || packTargetSpec || '330 compatibility';
        const parsed = parseStrictGlslSpec(injected);
        return {
            spec: parsed.ok ? parsed.raw : injected,
            parsed: parsed.ok ? parsed : { ok: true, number: 330, profile: 'compatibility', raw: injected },
            reason: policy.omitVersionReason || 'mod injects #version',
            pinned: true,
            omitVersion: true,
        };
    }

    if (policy.pinnedGlslVersion) {
        const p = parseStrictGlslSpec(policy.pinnedGlslVersion);
        if (p.ok) {
            return {
                spec: p.raw,
                parsed: p,
                reason: policy.reason || 'pinned stageOverride',
                pinned: true,
                omitVersion: false,
            };
        }
    }

    const base = parseStrictGlslSpec(packTargetSpec);
    let number = base.ok ? base.number : 330;
    let profile = base.ok ? base.profile : 'compatibility';
    let note = null;

    if (policy.minGlslVersion) {
        const minP = parseStrictGlslSpec(policy.minGlslVersion);
        if (minP.ok && minP.number > number) {
            number = minP.number;
            profile = policy.requiredProfile || minP.profile;
            note = `clamped to minGlslVersion (${minP.raw})`;
        }
    }
    if (policy.stageReq && policy.stageReq.minVersion > number) {
        number = policy.stageReq.minVersion;
        note = `clamped to ${policy.stageReq.label} minimum (${policy.stageReq.minVersion})`;
    }
    if (policy.requiredProfile) {
        if (profile !== policy.requiredProfile) {
            profile = policy.requiredProfile;
            note = note ? `${note}; keeps ${policy.requiredProfile} profile` : `keeps ${policy.requiredProfile} profile`;
        }
    }

    const spec = number >= 150 ? `${number} ${profile}` : `${number}`;
    const parsed = parseStrictGlslSpec(spec);
    return {
        spec: parsed.ok ? parsed.raw : spec,
        parsed: parsed.ok ? parsed : { ok: true, number, profile, raw: spec },
        reason: note,
        pinned: false,
        omitVersion: false,
    };
}

export function getSpecCapabilities(glslVersionStr) {
    const parsed = parseStrictGlslSpec(glslVersionStr);
    const num = parsed.ok ? parsed.number : 330;
    const profile = parsed.ok ? parsed.profile : 'compatibility';
    const stages = [
        { ext: 'vsh', name: 'Vertex', minVersion: 120, allowed: num >= 120 },
        { ext: 'fsh', name: 'Fragment', minVersion: 120, allowed: num >= 120 },
        { ext: 'gsh', name: 'Geometry', minVersion: 150, allowed: num >= 150 },
        { ext: 'tcs', name: 'Tessellation', minVersion: 400, allowed: num >= 400 },
        { ext: 'csh', name: 'Compute', minVersion: 430, allowed: num >= 430 },
    ];
    return {
        glslVersion: parsed.ok ? parsed.raw : String(glslVersionStr || '330 compatibility'),
        number: num,
        profile,
        stages,
        kinds: {
            gbuffer: { allowed: true, minVersion: 120 },
            deferred: { allowed: true, minVersion: 120 },
            shadow: { allowed: true, minVersion: 120 },
            compute: { allowed: num >= 430, minVersion: 430 },
            custom: { allowed: true, minVersion: 120 },
        },
    };
}

/**
 * Strips single-line and block comments from GLSL source while preserving line numbers.
 */
function stripGlslCommentsPreserveLines(src) {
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

function walkShaderFiles(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkShaderFiles(full, out);
        else if (/\.(vsh|fsh|gsh|tcs|tes|csh|comp|vert|frag|geom|glsl)$/i.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

/**
 * Audits migrating the shaderpack from cfg.glslVersion -> targetSpecStr.
 * Returns { current, target, direction, guards[], warnings[], headerUpdates[], skippedOverrides[] }.
 * Never modifies files on disk.
 */
export function auditGlslMigration(cfg, targetSpecStr) {
    const cur = parseStrictGlslSpec(cfg.glslVersion);
    const tgt = parseStrictGlslSpec(targetSpecStr);
    if (!tgt.ok) {
        throw new Error(tgt.error);
    }
    const current = cur.ok ? cur : { ok: true, number: 330, profile: 'compatibility', raw: cfg.glslVersion };
    const target = tgt;

    const guards = [];   // Hard breaking issues (block --apply unless --force)
    const warnings = []; // Advisory platform / compatibility notes
    const headerUpdates = [];
    const skippedOverrides = [];

    const direction = target.number > current.number
        ? 'upgrade'
        : (target.number < current.number ? 'downgrade' : (target.profile !== current.profile ? 'profile-switch' : 'unchanged'));

    const allFiles = walkShaderFiles(cfg.shadersDir);
    const rel = (p) => path.relative(cfg.rootDir, p).replace(/\\/g, '/');

    // 1. Platform & general warnings
    if (target.number >= 420 && current.number < 420) {
        warnings.push({
            id: 'macos-opengl-cap',
            message: `macOS / Apple Silicon native OpenGL caps at GLSL 410 (OpenGL 4.1). Upgrading to ${target.raw} breaks native macOS compatibility.`,
        });
    } else if (target.number >= 420) {
        warnings.push({
            id: 'macos-opengl-cap',
            message: `GLSL ${target.raw} exceeds macOS native OpenGL 4.1 (GLSL 410) limit.`,
        });
    }
    if (target.number >= 450) {
        warnings.push({
            id: 'legacy-gpu-support',
            message: `GLSL ${target.raw} requires OpenGL ${target.number === 460 ? '4.6' : '4.5'} drivers and may fail on older integrated GPUs.`,
        });
    }
    if (current.profile === 'compatibility' && target.profile === 'core') {
        warnings.push({
            id: 'profile-compat-to-core',
            message: 'Switching from compatibility -> core profile removes fixed-function gl_* built-ins, matrices, attribute/varying, and texture2D(). Iris requires modern vaPosition/vaUV0/modelViewMatrix/projectionMatrix inputs.',
        });
    }
    if (target.number < 330) {
        warnings.push({
            id: 'iris-modern-min',
            message: `Iris recommends GLSL >= 330; gbuffers_line strictly requires >= 330 core.`,
        });
    }

    // Collect newly introduced reserved keywords when upgrading version
    const newlyReserved = [];
    for (const group of NEW_KEYWORDS_BY_VERSION) {
        if (target.number >= group.since && current.number < group.since) {
            for (const kw of group.keywords) newlyReserved.push({ kw, since: group.since });
        }
    }

    // Trackers to group breaking findings cleanly without flooding thousands of lines
    const coreIssues = new Map();       // ruleId -> { detail, samples: [], total }
    const downgradeIssues = new Map();  // ruleId -> { detail, samples: [], total }
    const keywordIssues = new Map();    // kw -> { since, samples: [], total }
    const stageViolations = [];

    for (const file of allFiles) {
        const relPath = rel(file);
        const base = path.basename(file);
        const ext = path.extname(file).slice(1).toLowerCase();
        const stem = base.slice(0, -(ext.length + 1));
        const baseStem = stem.replace(/_[a-z]$/i, '');

        const rawText = fs.readFileSync(file, 'utf8');
        const stripped = stripGlslCommentsPreserveLines(rawText);
        const lines = stripped.split(/\r?\n/);

        const policy = resolveProgramGlslPolicy(stem, ext, cfg);
        const override = policy.override;
        const isLineShader = policy.isLineShader;

        // Check #version header update plan
        const verMatch = rawText.match(/^([ \t]*#version[ \t]+)([^\r\n]+)$/m);
        if (verMatch) {
            const existingVer = verMatch[2].trim();
            if (policy.omitVersion) {
                skippedOverrides.push({ file: relPath, reason: policy.omitVersionReason || 'omitVersion override' });
            } else if (policy.pinnedGlslVersion) {
                const eff = computeEffectiveGlslVersion(target.raw, policy);
                if (existingVer !== eff.spec) {
                    headerUpdates.push({ file: relPath, from: existingVer, to: eff.spec, note: `pinned stageOverride (${eff.spec})` });
                } else {
                    skippedOverrides.push({ file: relPath, reason: `pinned (${eff.spec}): ${policy.reason || 'preserved'}` });
                }
            } else {
                const eff = computeEffectiveGlslVersion(target.raw, policy);
                if (existingVer !== eff.spec) {
                    headerUpdates.push({ file: relPath, from: existingVer, to: eff.spec, note: eff.reason || undefined });
                } else if (eff.reason) {
                    skippedOverrides.push({ file: relPath, reason: `${eff.spec} (${eff.reason})` });
                }
            }
        }

        // Check stage extension compatibility on target spec
        const req = policy.stageReq;
        const hasFloorOrPin = Boolean(policy.pinnedGlslVersion || policy.minGlslVersion || policy.omitVersion);
        if (req.minVersion > target.number && !hasFloorOrPin) {
            stageViolations.push({ file: relPath, ext, minVersion: req.minVersion, label: req.label });
        }
        if (isLineShader && target.number < 330 && !policy.pinnedGlslVersion && !policy.minGlslVersion) {
            stageViolations.push({ file: relPath, ext, minVersion: 330, label: 'gbuffers_line (requires >= 330 core)' });
        }

        // Scan code lines for breaking issues (skip thin wrapper files that only have #version/#define/#include)
        const hasRealCode = lines.some((l) => {
            const t = l.trim();
            return t && !t.startsWith('#');
        });
        if (!hasRealCode) continue;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const lineNo = i + 1;

            // A. compatibility -> core breaking checks (skip files already targeting core like gbuffers_line)
            if (target.profile === 'core' && !isLineShader) {
                for (const rule of CORE_REMOVED_PATTERNS) {
                    if (rule.rx.test(line)) {
                        if (!coreIssues.has(rule.id)) coreIssues.set(rule.id, { detail: rule.detail, samples: [], total: 0 });
                        const rec = coreIssues.get(rule.id);
                        rec.total++;
                        if (rec.samples.length < 5) rec.samples.push(`${relPath}:${lineNo}`);
                    }
                }
            }

            // B. Downgrade feature checks (skip compute override files like clrwl_shadow_distort)
            if (target.number < current.number && !(override?.glslVersion && parseStrictGlslSpec(override.glslVersion).number >= 430)) {
                for (const feat of MIN_VERSION_FEATURES) {
                    if (target.number < feat.minVersion && feat.rx.test(line)) {
                        if (!downgradeIssues.has(feat.id)) downgradeIssues.set(feat.id, { detail: feat.detail, samples: [], total: 0 });
                        const rec = downgradeIssues.get(feat.id);
                        rec.total++;
                        if (rec.samples.length < 5) rec.samples.push(`${relPath}:${lineNo}`);
                    }
                }
            }

            // C. Newly reserved GLSL keywords used as variable/parameter/function identifiers on upgrade
            if (newlyReserved.length > 0) {
                for (const { kw, since } of newlyReserved) {
                    // Match declaration or assignment/call of identifier (avoid struct member `.kw` and actual keyword usage like `buffer Block {`)
                    const declRx = new RegExp(`\\b(?:float|int|uint|bool|vec[234]|ivec[234]|uvec[234]|bvec[234]|mat[234](?:x[234])?|void)\\s+${kw}\\b`);
                    const assignRx = new RegExp(`(?<!\\.)\\b${kw}\\s*(?:=|\\+=|-=|\\*=|\\/=|\\)|,|;)`);
                    if (declRx.test(line) || assignRx.test(line)) {
                        if (!keywordIssues.has(kw)) keywordIssues.set(kw, { since, samples: [], total: 0 });
                        const rec = keywordIssues.get(kw);
                        rec.total++;
                        if (rec.samples.length < 5) rec.samples.push(`${relPath}:${lineNo}`);
                    }
                }
            }
        }
    }

    // Materialize hard guards
    if (stageViolations.length > 0) {
        guards.push({
            id: 'stage-min-version',
            message: `${stageViolations.length} existing shader stage file(s) require a higher GLSL version than ${target.raw}: ${stageViolations.slice(0, 5).map((v) => `${v.file} (${v.label}, >=${v.minVersion})`).join(', ')}`,
            samples: stageViolations.slice(0, 5).map((v) => v.file),
            count: stageViolations.length,
        });
    }
    for (const [id, rec] of coreIssues) {
        guards.push({
            id: `core:${id}`,
            message: `[core profile break] ${rec.detail} — ${rec.total} occurrence(s) (e.g. ${rec.samples.join(', ')})`,
            samples: rec.samples,
            count: rec.total,
        });
    }
    for (const [id, rec] of downgradeIssues) {
        guards.push({
            id: `downgrade:${id}`,
            message: `[downgrade break] ${rec.detail} — ${rec.total} occurrence(s) (e.g. ${rec.samples.join(', ')})`,
            samples: rec.samples,
            count: rec.total,
        });
    }
    for (const [kw, rec] of keywordIssues) {
        guards.push({
            id: `keyword:${kw}`,
            message: `[reserved keyword in GLSL ${rec.since}+] Identifier "${kw}" becomes a reserved keyword in GLSL ${target.number} — ${rec.total} occurrence(s) (e.g. ${rec.samples.join(', ')})`,
            samples: rec.samples,
            count: rec.total,
        });
    }

    return {
        current: current.raw,
        currentParsed: current,
        target: target.raw,
        targetParsed: target,
        direction,
        capabilities: getSpecCapabilities(target.raw),
        guards,
        warnings,
        headerUpdates,
        skippedOverrides,
    };
}
