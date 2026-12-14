/**
 * Static cross-vendor GLSL compiler-quirks validator based on shaderLABS Compiler Behavior Notes
 * (https://shaderlabs.org/wiki/Compiler_Behavior_Notes).
 *
 * Focuses strictly on compile-error and app-crash hazards across Apple Silicon (M1-M5),
 * macOS, AMD, Intel, NVIDIA, and Mesa/Linux drivers.
 */

import path from 'node:path';

const GLSL_TYPE_CONSTRUCTORS = new Set([
    'bool', 'int', 'uint', 'float', 'double',
    'vec2', 'vec3', 'vec4',
    'ivec2', 'ivec3', 'ivec4',
    'uvec2', 'uvec3', 'uvec4',
    'bvec2', 'bvec3', 'bvec4',
    'dvec2', 'dvec3', 'dvec4',
    'mat2', 'mat3', 'mat4',
    'mat2x2', 'mat2x3', 'mat2x4',
    'mat3x2', 'mat3x3', 'mat3x4',
    'mat4x2', 'mat4x3', 'mat4x4',
    'dmat2', 'dmat3', 'dmat4',
    'dmat2x2', 'dmat2x3', 'dmat2x4',
    'dmat3x2', 'dmat3x3', 'dmat3x4',
    'dmat4x2', 'dmat4x3', 'dmat4x4',
]);

const GLSL_SCALAR_OR_VEC_TYPES = '(?:bool|int|uint|float|double|[iubd]?vec[234]|d?mat[234](?:x[234])?)';

// Reserved GLSL keywords that fail compilation on AMD, Intel, or strict GLSL compilers
const RESERVED_IDENT_WORDS = new Set([
    'half', 'input', 'fixed',
    'hvec2', 'hvec3', 'hvec4', 'fvec2', 'fvec3', 'fvec4',
    'common', 'partition', 'active', 'asm',
    'class', 'union', 'enum', 'typedef', 'template', 'this',
    'resource', 'goto', 'inline', 'noinline', 'public',
    'static', 'extern', 'external', 'interface',
    'long', 'short', 'superp', 'sizeof', 'cast', 'namespace', 'using',
]);

const STAGE_EXTS = new Set(['vsh', 'vert', 'fsh', 'frag', 'gsh', 'geom', 'tcs', 'tes', 'csh', 'comp']);

const LEGACY_EXT_SHADER4_CALLS = /\b(texelFetch2D|texelFetch3D|texelFetchOffset2D|texelFetchOffset3D|textureSize2D|textureSize3D)\s*\(/g;

function stripCommentsPreserveLines(raw) {
    if (!raw.includes('/*') && !raw.includes('//')) return raw;
    return raw
        .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
        .replace(/\/\/[^\r\n]*/g, '');
}

// Pure GLSL built-in math/derivative functions that work fine on modern Apple Silicon / AMD / Intel drivers.
// Texture/image sampling builtins (texture*, texelFetch*, imageLoad*) are intentionally NOT in this set
// because sampling outside main() breaks AMD and Apple Silicon.
const GLSL_SAFE_BUILTINS = new Set([
    ...GLSL_TYPE_CONSTRUCTORS,
    'radians', 'degrees', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh',
    'pow', 'exp', 'log', 'exp2', 'log2', 'sqrt', 'inversesqrt',
    'abs', 'sign', 'floor', 'trunc', 'round', 'roundEven', 'ceil', 'fract', 'mod', 'modf',
    'min', 'max', 'clamp', 'mix', 'step', 'smoothstep', 'isnan', 'isinf', 'fma',
    'length', 'distance', 'dot', 'cross', 'normalize', 'faceforward', 'reflect', 'refract',
    'matrixCompMult', 'outerProduct', 'transpose', 'determinant', 'inverse',
    'lessThan', 'lessThanEqual', 'greaterThan', 'greaterThanEqual', 'equal', 'notEqual', 'any', 'all', 'not',
    'dFdx', 'dFdy', 'dFdxFine', 'dFdyFine', 'dFdxCoarse', 'dFdyCoarse', 'fwidth', 'fwidthFine', 'fwidthCoarse',
    'floatBitsToInt', 'floatBitsToUint', 'intBitsToFloat', 'uintBitsToFloat',
    'packUnorm2x16', 'packSnorm2x16', 'packUnorm4x8', 'packSnorm4x8', 'packHalf2x16',
    'unpackUnorm2x16', 'unpackSnorm2x16', 'unpackUnorm4x8', 'unpackSnorm4x8', 'unpackHalf2x16',
    'bitfieldExtract', 'bitfieldInsert', 'bitfieldReverse', 'bitCount', 'findLSB', 'findMSB',
]);

const TEXTURE_SAMPLING_CALL_RX = /^(?:texture|texelFetch|imageLoad|shadow)/;

function findHazardousCall(expr) {
    for (const m of expr.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
        const name = m[1];
        if (TEXTURE_SAMPLING_CALL_RX.test(name)) return { name, isTexture: true };
        if (!GLSL_SAFE_BUILTINS.has(name)) return { name, isTexture: false };
    }
    return null;
}

/**
 * Scans a single GLSL source file for cross-vendor compile-error / app-crash quirks.
 * Returns `{ errors: Array<{ file, line, rule, vendor, message }>, warnings: Array<...> }`.
 */
export function analyzeGlslQuirks(rawSource, relFile, cleanSource = null) {
    const clean = cleanSource !== null ? cleanSource : stripCommentsPreserveLines(rawSource);
    const lines = clean.split(/\r?\n/);
    const ext = path.extname(relFile).slice(1).toLowerCase();
    const isStageFile = STAGE_EXTS.has(ext);
    const errors = [];
    const warnings = [];

    let firstVersionLine = null;
    let firstIncludeLine = null;
    let seenNonPreprocessorCode = false;
    let hasGpuShader4Ext = false;

    // Track brace depth & whether the top-level block is a struct/interface block (which legitimately ends with `};`)
    let braceDepth = 0;
    let topBlockAllowsSemicolon = false;
    let pendingBlockHeader = '';

    // Track single-file #define macro names so pure inline helper macros aren't misread as function calls
    const localObjectOrFnMacros = new Set();

    // Regexes compiled once per call? Even better, precompiled below:
    const arrOfArrDeclRx = new RegExp(`\\b${GLSL_SCALAR_OR_VEC_TYPES}\\s*(?:\\[[^\\]]*\\]\\s*\\[[^\\]]*\\]|[A-Za-z_]\\w*\\s*\\[[^\\]]*\\]\\s*\\[[^\\]]*\\])`);
    const constInitRx = new RegExp(`^\\s*const\\s+${GLSL_SCALAR_OR_VEC_TYPES}\\s+([A-Za-z_]\\w*)\\s*(?:\\[[^\\]]*\\])?\\s*=\\s*([^;]+);`);
    const globalVarInitRx = new RegExp(`^\\s*(?:(?:highp|mediump|lowp)\\s+)?${GLSL_SCALAR_OR_VEC_TYPES}\\s+([A-Za-z_]\\w*)\\s*(?:\\[[^\\]]*\\])?\\s*=\\s*([^;]+);`);
    const declIdentRx = new RegExp(`\\b(?:${GLSL_SCALAR_OR_VEC_TYPES}|sampler[A-Za-z0-9_]+|image[A-Za-z0-9_]+|void)\\s+([A-Za-z_]\\w*)\\b`, 'g');

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineNum = i + 1;
        const trimmed = line.trim();
        if (!trimmed) continue;

        // Preprocessor directives
        if (trimmed.startsWith('#')) {
            if (/^#\s*version\b/.test(trimmed)) {
                if (firstVersionLine === null) firstVersionLine = lineNum;
                if (isStageFile && firstIncludeLine !== null && firstIncludeLine < lineNum) {
                    errors.push({
                        file: relFile,
                        line: firstIncludeLine,
                        rule: 'nvidia-include-before-version',
                        vendor: 'NVIDIA',
                        message: `[NVIDIA] #include appears on line ${firstIncludeLine} before #version on line ${lineNum}; move #version to the first non-whitespace line.`,
                    });
                }
                continue;
            }
            if (/^#\s*include\b/.test(trimmed)) {
                if (firstIncludeLine === null) firstIncludeLine = lineNum;
                continue;
            }
            if (/^#\s*extension\b/.test(trimmed)) {
                if (/\bGL_EXT_gpu_shader4\b/.test(trimmed)) {
                    hasGpuShader4Ext = true;
                    warnings.push({
                        file: relFile,
                        line: lineNum,
                        rule: 'mesa-ext-gpu-shader4',
                        vendor: 'Mesa',
                        message: '[Mesa/Linux] #extension GL_EXT_gpu_shader4 is not supported on Mesa drivers; use standard GLSL 130+/330+ builtins instead.',
                    });
                }
                if (isStageFile && seenNonPreprocessorCode) {
                    errors.push({
                        file: relFile,
                        line: lineNum,
                        rule: 'intel-extension-placement',
                        vendor: 'Intel',
                        message: '[Intel] #extension must be declared immediately after #version before any non-preprocessor GLSL code.',
                    });
                }
                continue;
            }
            const dm = trimmed.match(/^#\s*define\s+([A-Za-z_]\w*)(?:\([^)]*\))?(?:\s+(.*))?$/);
            if (dm) {
                const macroName = dm[1];
                const body = (dm[2] || '').trim();
                localObjectOrFnMacros.add(macroName);
                // Intel: recursive macros fail compilation
                if (body && new RegExp(`\\b${macroName}\\b`).test(body)) {
                    errors.push({
                        file: relFile,
                        line: lineNum,
                        rule: 'intel-recursive-macro',
                        vendor: 'Intel',
                        message: `[Intel] Recursive macro "#define ${macroName} ..." references itself; Intel GLSL compilers reject recursive macro definitions.`,
                    });
                }
            }
            continue;
        }

        seenNonPreprocessorCode = true;

        // Rule: Apple Silicon M1+ arrays of arrays (crashes application)
        if (arrOfArrDeclRx.test(trimmed)) {
            errors.push({
                file: relFile,
                line: lineNum,
                rule: 'apple-arrays-of-arrays',
                vendor: 'Apple Silicon',
                message: '[Apple Silicon M1+] Multi-dimensional array declaration ("arrays of arrays") crashes Apple Silicon OpenGL drivers; flatten to a 1D array.',
            });
        }

        // Rule: AMD / Intel reserved keywords used as variable/function/parameter names
        for (const dm of trimmed.matchAll(declIdentRx)) {
            const ident = dm[1];
            if (RESERVED_IDENT_WORDS.has(ident) || ident === 'buffer') {
                const who = ident === 'half' ? 'AMD/Intel' : (ident === 'buffer' || ident === 'input' ? 'AMD' : 'GLSL');
                errors.push({
                    file: relFile,
                    line: lineNum,
                    rule: 'reserved-keyword',
                    vendor: who,
                    message: `[${who}] Identifier "${ident}" is a reserved GLSL keyword and causes compile errors on ${who} drivers; rename it.`,
                });
            }
        }

        // Rule: Legacy GL_EXT_gpu_shader4 suffixed texture functions without extension
        if (!hasGpuShader4Ext && trimmed.includes('2D(') || (!hasGpuShader4Ext && trimmed.includes('3D('))) {
            for (const lm of trimmed.matchAll(LEGACY_EXT_SHADER4_CALLS)) {
                warnings.push({
                    file: relFile,
                    line: lineNum,
                    rule: 'nvidia-mesa-legacy-2d-fetch',
                    vendor: 'NVIDIA/Mesa',
                    message: `[NVIDIA/Mesa] Legacy "${lm[1]}()" requires GL_EXT_gpu_shader4 on NVIDIA and is unsupported on Mesa; use standard "${lm[1].replace(/[23]D$/, '')}()".`,
                });
            }
        }

        // Rule: AMD / Intel const initialized by a user-defined function call (or texture sample)
        const cm = trimmed.match(constInitRx);
        if (cm) {
            const call = findHazardousCall(cm[2]);
            if (call && !localObjectOrFnMacros.has(call.name)) {
                warnings.push({
                    file: relFile,
                    line: lineNum,
                    rule: 'amd-intel-const-func',
                    vendor: 'AMD/Intel',
                    message: `[AMD/Intel] Constant "${cm[1]}" is initialized by non-builtin function call "${call.name}()"; AMD and Intel drivers reject non-constant function initializers on const (use a #define macro or non-const local).`,
                });
            }
        }

        // Global-scope checks (braceDepth === 0)
        if (braceDepth === 0) {
            // Rule: macOS stray empty declaration `;` at global scope
            if (/^;+$/.test(trimmed)) {
                errors.push({
                    file: relFile,
                    line: lineNum,
                    rule: 'macos-empty-declaration',
                    vendor: 'macOS',
                    message: '[macOS] Empty top-level semicolon ";" is an illegal empty external declaration on macOS OpenGL.',
                });
            }

            // Rule: Apple Silicon M1+ global-scope user function call (crashes application) & AMD texture sampling outside main()
            if (!cm) {
                const gm = trimmed.match(globalVarInitRx);
                if (gm) {
                    const call = findHazardousCall(gm[2]);
                    if (call && !localObjectOrFnMacros.has(call.name)) {
                        errors.push({
                            file: relFile,
                            line: lineNum,
                            rule: call.isTexture ? 'apple-amd-global-texture-call' : 'apple-global-func-call',
                            vendor: call.isTexture ? 'Apple Silicon/AMD' : 'Apple Silicon',
                            message: call.isTexture
                                ? `[Apple Silicon M1+/AMD] Global variable "${gm[1]}" calls "${call.name}()" outside main(); crashes Apple Silicon and samples wrong textures on AMD. Move initialization into main().`
                                : `[Apple Silicon M1+] Global variable "${gm[1]}" calls user function "${call.name}()" in global scope; crashes Apple Silicon OpenGL drivers. Keep the declaration global and move initialization to the top of main().`,
                        });
                    }
                }
            }
        }

        // Update brace depth character-by-character to catch `void foo() { ... };` (macOS stray semicolon after function)
        for (let c = 0; c < line.length; c++) {
            const ch = line[c];
            if (ch === '{') {
                if (braceDepth === 0) {
                    const hdr = `${pendingBlockHeader} ${line.slice(0, c)}`;
                    // Only structs, interface blocks (uniform/buffer/in/out Block { ... }), or array/struct initializers (`= { ... };`) allow trailing `;`
                    topBlockAllowsSemicolon = /\bstruct\b|\b(?:uniform|buffer|in|out)\s+[A-Za-z_]\w*\s*$|=[^=]*$/.test(hdr.trim());
                    pendingBlockHeader = '';
                }
                braceDepth++;
            } else if (ch === '}') {
                if (braceDepth > 0) braceDepth--;
                if (braceDepth === 0 && !topBlockAllowsSemicolon) {
                    const rest = line.slice(c + 1).trim();
                    if (rest.startsWith(';')) {
                        errors.push({
                            file: relFile,
                            line: lineNum,
                            rule: 'macos-trailing-func-semicolon',
                            vendor: 'macOS',
                            message: '[macOS] Stray semicolon ";" after function definition ("};") is treated as an illegal empty external declaration on macOS OpenGL.',
                        });
                    }
                }
            }
        }
        if (braceDepth === 0) {
            if (trimmed.includes(';') || trimmed.includes('}')) pendingBlockHeader = '';
            else pendingBlockHeader = trimmed;
        }
    }

    return { errors, warnings };
}
