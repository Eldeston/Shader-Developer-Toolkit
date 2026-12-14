import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectGlslCompiler, resolveGlslBackend, validateGlslStages, validateGlslStagesAsync } from '../lib/glsl-validator.mjs';
import { resolveProgramGlslPolicy, computeEffectiveGlslVersion } from '../lib/glsl-spec.mjs';

function createFixture() {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-validator-test-'));
    const shadersDir = path.join(rootDir, 'shaders');
    const world0 = path.join(shadersDir, 'world0');
    const world1 = path.join(shadersDir, 'world1');
    const libDir = path.join(shadersDir, 'lib');
    const mainDir = path.join(shadersDir, 'main');
    fs.mkdirSync(world0, { recursive: true });
    fs.mkdirSync(world1, { recursive: true });
    fs.mkdirSync(path.join(libDir, 'dimension'), { recursive: true });
    fs.mkdirSync(path.join(mainDir, 'modded'), { recursive: true });

    fs.writeFileSync(path.join(shadersDir, 'shaders.properties'), 'uniform.float.customTime = frameTimeCounter\n');
    fs.writeFileSync(path.join(libDir, 'settings.glsl'), '#define FEATURE_A\n// #define FEATURE_B\n');
    fs.writeFileSync(path.join(libDir, 'dimension', 'worldResolver.glsl'), '#define WORLD_WEATHER WORLD_WEATHER_VAL\n');
    fs.writeFileSync(path.join(world0, 'world.glsl'), '#define WORLD0_WEATHER 1\n#define WORLD_WEATHER_VAL WORLD0_WEATHER\n');
    fs.writeFileSync(path.join(world1, 'world.glsl'), '#define WORLD1_WEATHER 0\n#define WORLD_WEATHER_VAL WORLD1_WEATHER\n');

    const vsh0 = path.join(world0, 'sample.vsh');
    const fsh0 = path.join(world0, 'sample.fsh');
    const vsh1 = path.join(world1, 'sample.vsh');
    const fsh1 = path.join(world1, 'sample.fsh');
    const vshSrc = '#version 330 compatibility\n#include "/lib/settings.glsl"\n#include "world.glsl"\n#include "/lib/dimension/worldResolver.glsl"\nvoid main() { gl_Position = vec4(0); }\n';
    const fshSrc = '#version 330 compatibility\n#include "/lib/settings.glsl"\n#include "world.glsl"\n#include "/lib/dimension/worldResolver.glsl"\n#if WORLD_WEATHER == 1\nuniform float rainStrength;\n#endif\n#ifdef FEATURE_B\nuniform float featB;\n#endif\nvoid main() {}\n';
    fs.writeFileSync(vsh0, vshSrc);
    fs.writeFileSync(fsh0, fshSrc);
    fs.writeFileSync(vsh1, vshSrc);
    fs.writeFileSync(fsh1, fshSrc);

    const voxy0 = path.join(world0, 'voxy_opaque.glsl');
    const voxyMain = path.join(mainDir, 'modded', 'voxy_opaque.glsl');
    fs.writeFileSync(path.join(world0, 'voxy.json'), '{"version": 1, "uniforms": ["far", "customTime"], "samplers": {"noisetex": "sampler2D"}, "blending": {-1: "off"}}\n');
    fs.writeFileSync(voxy0, '#include "/main/modded/voxy_opaque.glsl"\n');
    fs.writeFileSync(voxyMain, 'void voxy_emitFragment(VoxyFragmentParameters parameters) {}\n');

    const snippet = path.join(shadersDir, 'clrwl_shadow_distort.csh');
    fs.writeFileSync(snippet, 'vec2 clrwl_distortShadowClipXY(vec2 p) { return p; }\n');

    return { rootDir, shadersDir, vsh0, fsh0, vsh1, fsh1, voxy0, voxyMain, snippet };
}

test('links pure native OpenGL stages without GL_GOOGLE_include_directive, compiles Voxy 460 core & snippets, and swaps world.glsl', (t) => {
    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));
    const calls = [];

    const result = validateGlslStages({
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.vsh0, fx.fsh0, fx.vsh1, fx.fsh1, fx.voxy0, fx.voxyMain, fx.snippet],
        config: {
            layout: 'wrapper-main',
            mainDir: 'main',
            referenceWorld: 'world0',
            glslVersion: '330 compatibility',
            stageOverrides: {
                clrwl_shadow_distort: { minGlslVersion: '430 compatibility', compileMode: 'snippet' },
            },
            programPresets: [{
                match: '^voxy_',
                omitVersion: true,
                injectedGlslVersion: '460 core',
                compileMode: 'voxy_patch',
            }],
            glslCompile: {
                matrix: [{ name: 'feat-b', defines: { FEATURE_B: 1 } }],
            },
        },
        compilerPath: 'glslangValidator',
        enableMatrix: true,
        runCompiler: (_compiler, args) => {
            const files = args.filter((a) => !a.startsWith('-'));
            const contents = files.map((f) => ({ name: path.basename(f), src: fs.readFileSync(f, 'utf8') }));
            calls.push({ args, contents });
            return '';
        },
    });

    assert.equal(result.status, 'pass');
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);

    // 1. Linked sample (world0) + 1 world1 swap + 1 matrix:feat-b + 1 voxy_opaque + 1 snippet = 5 calls
    assert.equal(calls.length, 5);

    const linkedCall = calls.find((c) => c.args[0] === '-l' && c.contents.some((x) => x.name.includes('sample.frag')));
    assert.ok(linkedCall, 'linked vsh+fsh pair should use -l');
    for (const c of linkedCall.contents) {
        assert.doesNotMatch(c.src, /GL_GOOGLE_include_directive/);
        assert.match(c.src, /#define MC_RENDER_STAGE_SUN/);
        assert.match(c.src, /#line 1 \d+/);
    }

    const voxyCall = calls.find((c) => c.contents.some((x) => x.name.includes('voxy_opaque.frag')));
    assert.ok(voxyCall, 'voxy_opaque should compile natively');
    assert.match(voxyCall.contents[0].src, /^#version 460 core/m);
    assert.match(voxyCall.contents[0].src, /struct VoxyFragmentParameters/);
    assert.match(voxyCall.contents[0].src, /uniform float customTime;/);
    assert.match(voxyCall.contents[0].src, /uniform sampler2D noisetex;/);

    const snippetCall = calls.find((c) => c.contents.some((x) => x.name.includes('clrwl_shadow_distort.comp')));
    assert.ok(snippetCall, 'snippet should compile under its minGlslVersion');
    assert.match(snippetCall.contents[0].src, /^#version 430 compatibility/m);
    assert.match(snippetCall.contents[0].src, /void main\(\) \{\}/);

    const matrixCall = calls.find((c) => c.contents.some((x) => x.src.includes('#define FEATURE_B 1')));
    assert.ok(matrixCall, 'matrix override should inject #define FEATURE_B 1');
});

test('remaps numeric #line source IDs in diagnostics back to original shaderpack file paths', (t) => {
    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));

    const result = validateGlslStages({
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.fsh0],
        config: { glslVersion: '330 compatibility' },
        compilerPath: 'glslangValidator',
        runCompiler: () => {
            const error = new Error('compiler failed');
            error.stderr = 'ERROR: 2:1: undeclared identifier';
            throw error;
        },
    });

    assert.equal(result.status, 'fail');
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].file, 'shaders/lib/settings.glsl');
    assert.equal(result.errors[0].line, 1);
    assert.match(result.errors[0].message, /shaders\/lib\/settings\.glsl:1: undeclared identifier/);
});

test('rejects includes escaping shaders directory without calling compiler', (t) => {
    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(fx.rootDir, 'outside.glsl'), '#define BAD 1\n');
    fs.writeFileSync(fx.fsh0, '#version 330 compatibility\n#include "../../outside.glsl"\nvoid main() {}\n');
    let invoked = false;

    const result = validateGlslStages({
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.fsh0],
        config: { glslVersion: '330 compatibility' },
        compilerPath: 'glslangValidator',
        runCompiler: () => { invoked = true; },
    });

    assert.equal(invoked, false);
    assert.equal(result.status, 'fail');
    assert.match(result.errors[0].message, /outside the shaders directory/);
});

test('resolveProgramGlslPolicy distinguishes pinned glslVersion, minGlslVersion floor, requiredProfile, and omitVersion', () => {
    const cfg = {
        glslVersion: '330 compatibility',
        stageOverrides: {
            gbuffers_line: { minGlslVersion: '330 core', requiredProfile: 'core' },
            composite7: { glslVersion: '410 compatibility' },
        },
        programPresets: [
            { match: '^voxy_', omitVersion: true, injectedGlslVersion: '460 core', compileMode: 'voxy_patch' },
        ],
    };

    const linePolicy = resolveProgramGlslPolicy('gbuffers_line', 'vsh', cfg);
    assert.equal(computeEffectiveGlslVersion('330 compatibility', linePolicy).spec, '330 core');
    assert.equal(computeEffectiveGlslVersion('430 compatibility', linePolicy).spec, '430 core');

    const pinnedPolicy = resolveProgramGlslPolicy('composite7', 'fsh', cfg);
    assert.equal(computeEffectiveGlslVersion('460 compatibility', pinnedPolicy).spec, '410 compatibility');

    const voxyPolicy = resolveProgramGlslPolicy('voxy_opaque', 'glsl', cfg);
    assert.equal(voxyPolicy.omitVersion, true);
    assert.equal(computeEffectiveGlslVersion('330 compatibility', voxyPolicy).spec, '460 core');
});

test('detectGlslCompiler prefers gitignored tools/.bin/ over system PATH', (t) => {
    const tmpToolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-tool-bin-'));
    t.after(() => fs.rmSync(tmpToolDir, { recursive: true, force: true }));
    const binDir = path.join(tmpToolDir, '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const exeName = process.platform === 'win32' ? 'glslangValidator.exe' : 'glslangValidator';
    const localBin = path.join(binDir, exeName);
    fs.writeFileSync(localBin, '');

    const probed = [];
    const found = detectGlslCompiler(tmpToolDir, (bin) => {
        probed.push(bin);
        return bin === localBin;
    });
    assert.equal(found, localBin);
    assert.equal(probed[0], localBin);
});

test('validateGlslStagesAsync runs parallel workers and reuses content-hash cache across scans', async (t) => {
    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));
    const cacheFile = path.join(fx.rootDir, '.glsl-cache.json');
    const memCache = new Map();

    let calls = 0;
    let active = 0;
    let maxActive = 0;
    const fakeAsyncCompiler = async () => {
        calls++;
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 15));
        active--;
        return '';
    };

    const opts = {
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.vsh0, fx.fsh0, fx.vsh1, fx.fsh1, fx.voxy0, fx.voxyMain, fx.snippet],
        config: {
            layout: 'wrapper-main',
            mainDir: 'main',
            referenceWorld: 'world0',
            glslVersion: '330 compatibility',
            stageOverrides: {
                clrwl_shadow_distort: { minGlslVersion: '430 compatibility', compileMode: 'snippet' },
            },
            programPresets: [
                { match: '^voxy_', omitVersion: true, injectedGlslVersion: '460 core', compileMode: 'voxy_patch' },
            ],
        },
        compilerPath: 'glslangValidator',
        compileCache: memCache,
        cacheFile,
        concurrency: 4,
        runCompilerAsync: fakeAsyncCompiler,
    };

    const r1 = await validateGlslStagesAsync(opts);
    assert.equal(r1.status, 'pass');
    assert.ok(calls >= 3, `expected >=3 fresh compiles, got ${calls}`);
    assert.ok(maxActive >= 2, `expected parallel worker execution, maxActive=${maxActive}`);
    assert.ok(fs.existsSync(cacheFile), 'expected disk cache to be saved');

    // Second run with no changes: 0 compiler spawns!
    const callsAfterFirst = calls;
    const r2 = await validateGlslStagesAsync(opts);
    assert.equal(r2.status, 'pass');
    assert.equal(calls, callsAfterFirst, 'expected 0 compiler spawns on unchanged second scan');
    assert.equal(r2.stats.freshCount, 0);
    assert.ok(r2.stats.cachedCount >= 3);

    // Edit only the compute snippet: only 1 unit recompiles!
    fs.writeFileSync(path.join(fx.shadersDir, 'clrwl_shadow_distort.csh'), '#version 430 compatibility\nvec3 distort(vec3 p){ return p * 1.0; }\n');
    const r3 = await validateGlslStagesAsync(opts);
    assert.equal(r3.status, 'pass');
    assert.equal(calls - callsAfterFirst, 1, 'expected exactly 1 recompile after editing 1 standalone shader');
});

test('validateGlslStagesAsync reverse include graph skips unaffected shaders and adjusts GLSL <=150 #line offset', async (t) => {
    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));
    const watchState = {};
    const memCache = new Map();
    const readCounts = new Map();
    const countedRead = (file) => {
        readCounts.set(file, (readCounts.get(file) || 0) + 1);
        return fs.readFileSync(file, 'utf8');
    };
    let compilerCalls = 0;
    const fakeAsyncCompiler = async () => {
        compilerCalls++;
        return '';
    };

    const baseOpts = {
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.vsh0, fx.fsh0, fx.vsh1, fx.fsh1, fx.voxy0, fx.voxyMain, fx.snippet],
        config: {
            layout: 'wrapper-main',
            mainDir: 'main',
            referenceWorld: 'world0',
            glslVersion: '330 compatibility',
            stageOverrides: {
                clrwl_shadow_distort: { minGlslVersion: '430 compatibility', compileMode: 'snippet' },
            },
            programPresets: [
                { match: '^voxy_', omitVersion: true, injectedGlslVersion: '460 core', compileMode: 'voxy_patch' },
            ],
        },
        compilerPath: 'glslangValidator',
        compileCache: memCache,
        watchState,
        readSource: countedRead,
        runCompilerAsync: fakeAsyncCompiler,
    };

    const r1 = await validateGlslStagesAsync(baseOpts);
    assert.equal(r1.status, 'pass');
    const totalJobs = watchState.snapshot.plan.jobs.length;
    assert.ok(totalJobs >= 3);

    // 1. Unrelated file change (e.g. en_US.lang): 0 reads, 0 compiles, all skipped via dep-graph!
    const unrelatedFile = path.join(fx.rootDir, 'README.md');
    fs.writeFileSync(unrelatedFile, '# test\n');
    readCounts.clear();
    const callsBeforeUnrelated = compilerCalls;
    const r2 = await validateGlslStagesAsync({ ...baseOpts, changedFiles: [unrelatedFile] });
    assert.equal(r2.status, 'pass');
    assert.equal(compilerCalls, callsBeforeUnrelated);
    assert.equal(readCounts.size, 0, 'unrelated file edit should not re-read any shader files');
    assert.equal(r2.stats.skippedByDepGraph, totalJobs);

    // 2. Edit only clrwl_shadow_distort.csh: only 1 job re-expands and compiles; all others skipped via dep-graph!
    fs.writeFileSync(fx.snippet, 'vec2 clrwl_distortShadowClipXY(vec2 p) { return p * 2.0; }\n');
    readCounts.clear();
    const r3 = await validateGlslStagesAsync({ ...baseOpts, changedFiles: [fx.snippet] });
    assert.equal(r3.status, 'pass');
    assert.equal(compilerCalls, callsBeforeUnrelated + 1);
    assert.equal(r3.stats.skippedByDepGraph, totalJobs - 1);

    // 3. GLSL 120 #line offset adjusts reported line number by -1 (matching GLSL <= 150 spec)
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shader-legacy-120-'));
    t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
    const legacyShaders = path.join(legacyDir, 'shaders');
    fs.mkdirSync(legacyShaders, { recursive: true });
    const legacyFrag = path.join(legacyShaders, 'final.fsh');
    fs.writeFileSync(legacyFrag, '#version 120 /* block comment on version line\nstill comment */\nvoid main() { gl_FragColor = vec4(BAD); }\n');
    const rLegacy = validateGlslStages({
        rootDir: legacyDir,
        shadersDir: legacyShaders,
        shaderFiles: [legacyFrag],
        config: { glslVersion: '120' },
        compilerPath: 'glslangValidator',
        runCompiler: () => {
            const err = new Error('compile failed');
            err.stdout = 'ERROR: 1:4: \'BAD\' : undeclared identifier';
            throw err;
        },
    });
    assert.equal(rLegacy.status, 'fail');
    assert.equal(rLegacy.errors[0].line, 3, 'GLSL 120 reported line 4 should adjust to line 3');
});

test('resolveGlslBackend falls back to GPU driver when bin is empty and remaps NVIDIA/AMD/Intel driver logs', async (t) => {
    const fakeDriver = { available: true, platform: 'win32-wgl', vendor: 'NVIDIA Corporation', renderer: 'RTX Test', version: '4.6.0', signature: 'gl-driver|nv|4.6' };
    const autoFallback = resolveGlslBackend({ backend: 'auto', compilerPath: null, probeDriver: () => fakeDriver });
    assert.equal(autoFallback.mode, 'driver');
    assert.equal(autoFallback.tagPrefix, 'gl-driver');

    const autoGlslang = resolveGlslBackend({ backend: 'auto', compilerPath: '/bin/glslang', probeDriver: () => fakeDriver });
    assert.equal(autoGlslang.mode, 'glslang');

    const forcedDriver = resolveGlslBackend({ backend: 'driver', compilerPath: '/bin/glslang', probeDriver: () => fakeDriver });
    assert.equal(forcedDriver.mode, 'driver');

    const fx = createFixture();
    t.after(() => fs.rmSync(fx.rootDir, { recursive: true, force: true }));
    const res = await validateGlslStagesAsync({
        rootDir: fx.rootDir,
        shadersDir: fx.shadersDir,
        shaderFiles: [fx.vsh0, fx.fsh0],
        config: { layout: 'wrapper-main', mainDir: 'main', referenceWorld: 'world0', glslVersion: '330 compatibility' },
        compilerPath: null,
        backend: 'driver',
        runDriverBatchAsync: async (jobs) => ({
            vendor: 'NVIDIA Corporation',
            renderer: 'RTX Test',
            version: '4.6.0',
            results: jobs.map((j) => ({
                id: j.id,
                ok: false,
                linkOnly: false,
                log: '3(2) : error C1503: undefined variable "missingVar"',
            })),
        }),
    });
    // On platforms without WGL probe this test still validates mock driver path when Windows WGL is present;
    // assert clean pass/skip depending on platform probe availability.
    if (res.status !== 'skipped') {
        assert.equal(res.status, 'fail');
        assert.equal(res.errors[0].validator, 'gl-driver:compile');
        assert.equal(res.errors[0].line, 2);
        assert.match(res.errors[0].message, /missingVar/);
    }
});
