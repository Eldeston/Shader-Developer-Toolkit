import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeGlslQuirks } from '../lib/glsl-quirks.mjs';

test('catches Apple Silicon M1+ global-scope user/texture calls and arrays of arrays without flagging built-in math/derivatives', () => {
    const src = [
        'uniform sampler2D gtexture;',
        'in vec2 texCoord;',
        'vec2 dcdx = dFdx(texCoord);',
        'float badGlobal = myUserHelper(texCoord.x);',
        'vec4 c = texture(gtexture, texCoord);',
        'vec2 grid[8][4];',
        'const vec3 okConst = vec3(1.0, 2.0, 3.0);',
        'const float okBuiltinConst = inversesqrt(2.0);',
        'void main() {',
        '  mat4 m = mat4(1.0);',
        '  float cell = m[0][1];',
        '  float localCall = myUserHelper(1.0);',
        '}',
    ].join('\n');
    const res = analyzeGlslQuirks(src, 'shaders/main/test.glsl');
    const rules = res.errors.map((e) => `${e.rule}@${e.line}`);
    assert.deepEqual(rules, [
        'apple-global-func-call@4',
        'apple-amd-global-texture-call@5',
        'apple-arrays-of-arrays@6',
    ]);
    assert.equal(res.warnings.length, 0);
});

test('catches macOS empty global semicolons and trailing function semicolons without flagging structs', () => {
    const src = [
        'struct Data { float a; };',
        'uniform Block { vec4 x; };',
        ';',
        'void foo() { float y = 1.0; };',
        'void main() {}',
    ].join('\n');
    const res = analyzeGlslQuirks(src, 'shaders/main/test.glsl');
    const rules = res.errors.map((e) => `${e.rule}@${e.line}`);
    assert.deepEqual(rules, [
        'macos-empty-declaration@3',
        'macos-trailing-func-semicolon@4',
    ]);
});

test('catches AMD/Intel reserved keywords, recursive macros, const func calls, and NVIDIA/Intel/Mesa directives', () => {
    const src = [
        '#include "/lib/settings.glsl"',
        '#version 330 compatibility',
        '#extension GL_EXT_gpu_shader4 : enable',
        '#define smoothstep(x, a, b) smoothstep(a, b, x)',
        'const float invRoot = myConstHelper(2.0);',
        '#extension GL_ARB_shader_texture_lod : enable',
        'void main() {',
        '  float half = 0.5;',
        '  float input = 1.0;',
        '  vec4 t = texelFetch2D(gtexture, ivec2(0), 0);',
        '}',
    ].join('\n');
    const res = analyzeGlslQuirks(src, 'shaders/world0/composite.fsh');
    const errRules = res.errors.map((e) => `${e.rule}@${e.line}`);
    const warnRules = res.warnings.map((w) => `${w.rule}@${w.line}`);
    assert.ok(errRules.includes('nvidia-include-before-version@1'), `got ${errRules}`);
    assert.ok(errRules.includes('intel-recursive-macro@4'), `got ${errRules}`);
    assert.ok(errRules.includes('intel-extension-placement@6'), `got ${errRules}`);
    assert.ok(errRules.includes('reserved-keyword@8'), `got ${errRules}`);
    assert.ok(errRules.includes('reserved-keyword@9'), `got ${errRules}`);
    assert.ok(warnRules.includes('mesa-ext-gpu-shader4@3'), `got ${warnRules}`);
    assert.ok(warnRules.includes('amd-intel-const-func@5'), `got ${warnRules}`);
});
