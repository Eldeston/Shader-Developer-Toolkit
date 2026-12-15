# GLSL Specification Manager & Stage Parity

**Scope**: Pack-wide GLSL upgrades/audits (`set-glsl.mjs`), compiler-backed syntax validation, stage minimum guards, per-program GLSL overrides, and linked-stage `#version` parity
**Related Docs**: [ARCHITECTURE.md](ARCHITECTURE.md) | [CLI.md](CLI.md) | [DASHBOARD.md](DASHBOARD.md)

---

## Contents
- [Philosophy: Warn, Never Auto-Rewrite Logic](#philosophy-warn-never-auto-rewrite-logic)
- [Stage Requirements & Program Creation Guards](#stage-requirements--program-creation-guards)
- [Per-Program GLSL Versions & Counterpart Parity](#per-program-glsl-versions--counterpart-parity)
- [Compiler-Backed Syntax Validation](#compiler-backed-syntax-validation)
- [Migration Audit Checks (`set-glsl.mjs`)](#migration-audit-checks-set-glslmjs)

## Philosophy: Warn, Never Auto-Rewrite Logic

Changing a shaderpack's GLSL version or switching `compatibility` ↔ `core` can introduce subtle compile errors. `set-glsl.mjs` and `lib/glsl-spec.mjs` **never modify shader logic behind your back**: they audit the entire codebase, report exact `file:line` breaking hazards, block `--apply` when hard guards fire (unless `--force` is passed), and leave code migration in the developer's hands.

## Stage Requirements & Program Creation Guards

By default, `create-program.mjs` and **Other Tools → Programs** inherit the pack's active `glslVersion` from `pack.config.json` and enforce OpenGL/Iris minimum stage versions:

| Stage Extension | Stage Type | Minimum GLSL |
|---|---|---|
| `.vsh`, `.vert`, `.fsh`, `.frag`, `.glsl` | Vertex / Fragment | `120` |
| `.gsh`, `.geom` | Geometry | `150` |
| `.tcs`, `.tes` | Tessellation Control / Evaluation | `400` |
| `.csh`, `.comp` | Compute | `430` |
| `gbuffers_line` (Iris special rule) | Vanilla Line Shader | `330 core` (profile must be `core`) |

- On `330 compatibility`, attempting to scaffold `.csh` (Compute) or `.tcs`/`.tes` (Tessellation) without an explicit per-program `--glsl` override is blocked with a `[GUARD]` message (and `Compute` is disabled in the browser UI).
- When targeting `core` profile (`330 core`, `430 core`, `460 core`), `create-program.mjs` automatically scaffolds modern Iris core-profile vertex shaders (`vaPosition`, `vaUV0`, `vaColor`, `modelViewMatrix`, `projectionMatrix`) instead of legacy `gl_Vertex`/`gl_ModelViewProjectionMatrix`.

## Per-Program GLSL Versions & Counterpart Parity

In OpenGL and Iris, each linked shader program compiles independently, so an individual program can target a different GLSL version from the rest of the pack — **provided all linked counterpart stages of that program share the exact same `#version` and profile**:

- **Per-program opt-in**: Pass `--glsl "430 compatibility"` to `create-program.mjs` (or enter it under **Other Tools → Programs → Advanced → Per-Program GLSL Override**). Every linked stage (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) of that program receives the identical `#version`, while single-stage compute shaders (`.csh`) link alone.
- **Validator enforcement**: `validate-pack.mjs` groups every program's linked stages (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) and reports a hard **error** if counterparts disagree on `#version` or profile (e.g., `composite4.vsh` at `330 compatibility` vs `composite4.fsh` at `430 compatibility`).
- **Special `omitVersion` mods (e.g., Voxy)**: Programs configured with `omitVersion: true` in `pack.config.json` (such as `voxy_opaque` / `voxy_translucent`) omit `#version` because the mod injects its own; `validate-pack.mjs` skips them from counterpart checks and warns if a `#version` line is accidentally added.

## Compiler-Backed Syntax Validation

The eighth `validate-pack.mjs` suite runs native OpenGL GLSL compilation & cross-stage linking via **`glslangValidator`** (from gitignored `tools/.bin/`, `GLSLANG_VALIDATOR` / `--glsl-compiler <path>`, or `PATH`) and **automatically falls back to the built-in Windows GPU OpenGL driver backend (`glCompileShader` + `glLinkProgram` via native WGL)** when `tools/.bin/` is empty (select explicitly with `--glsl-backend auto|glslang|driver`). Instead of injecting `GL_GOOGLE_include_directive`, both backends expand Iris `#include`s in JS with standard GLSL `#line <line> <sourceId>` markers, map diagnostics back to original `shaders/` paths, and link multi-stage programs (`.vsh` + `.fsh`, etc.) to catch cross-stage varying mismatches.

Suite 9 (`pack:quirks`) complements native compilation with static cross-vendor driver-quirk checks (Apple Silicon M1+ global user/texture calls and arrays-of-arrays, macOS stray semicolons, AMD/Intel reserved keywords and non-builtin `const` calls, Intel recursive macros and `#extension` placement, NVIDIA `#include` before `#version`, and Mesa legacy fetches).

Per-program policies in `pack.config.json` distinguish **pinned** (`glslVersion`), **minimum floor** (`minGlslVersion`), **required profile** (`requiredProfile`), and **mod-injected** (`omitVersion` + `injectedGlslVersion`) targets, editable individually via `set-glsl.mjs --program <name> (--pin|--min|--profile|--clear)`. Mod harnesses compile Voxy patches under `#version 460 core` (with Iris-preprocessed lenient `voxy.json` uniforms/samplers), Colorwheel snippets (`compileMode: "snippet"`), and Distant Horizons/Colorwheel/Iris host preambles natively. In `wrapper-main` layouts, `referenceWorld` is authoritative while unique `world.glsl` flag profiles are swapped only for affected programs (divergent non-reference wrappers are still compiled directly). Use `--glsl-matrix` for configured macro sweeps, `--glsl-all-worlds` for brute-force world compilation, or `--no-glsl-compile` to skip.

## Migration Audit Checks (`set-glsl.mjs`)

```powershell
node tools/pipeline/set-glsl.mjs --status                                         # show current spec & allowed stages
node tools/pipeline/set-glsl.mjs --to "430 compatibility" --update-headers        # dry-run migration audit
node tools/pipeline/set-glsl.mjs --to "430 compatibility" --update-headers --apply
node tools/pipeline/set-glsl.mjs --to "330 core" --update-headers --force --apply # apply despite breaking guards (manual migration)
```

### Hard Guards (Block `--apply` unless `--force`)
- **`compatibility → core` removals**: Flags fixed-function vertex inputs (`gl_Vertex`, `gl_Color`, `gl_Normal`, `gl_MultiTexCoord0..7`, `ftransform`), legacy matrices (`gl_ModelViewMatrix`, `gl_ProjectionMatrix`, `gl_ModelViewProjectionMatrix`, `gl_TextureMatrix`), legacy fragment outputs (`gl_FragColor`, `gl_FragData`), `attribute`/`varying` qualifiers, and legacy texture functions (`texture2D`, `shadow2D`, etc.).
- **Downgrade conflicts**: Flags existing `.csh`/`.tcs`/`.tes`/`.gsh` files or GLSL features exceeding the target version (`local_size_x`, `buffer` SSBOs, `imageLoad`/`imageStore`, `layout(binding=...)`, `fma`, `textureGather`, `layout(location=...)`, `texelFetch`, `uint`, `flat`/`noperspective`).
- **Newly reserved keywords**: Scans for shader identifiers that become reserved keywords in newer GLSL (`sample`, `subroutine`, `patch`, `precise` in `400+`; `atomic_uint`, `coherent`, `restrict`, `readonly`, `writeonly` in `420+`; `buffer`, `shared`, `resource` in `430+`).

### Advisory Warnings
- **macOS / Apple Silicon cap**: Upgrading to `>= 420` warns that native macOS OpenGL caps at `OpenGL 4.1` (`GLSL 410`).
- **Legacy GPU support**: Targeting `450`/`460` warns about older integrated GPUs.
- **Preserved overrides**: Lists files protected by `stageOverrides` (`gbuffers_line` keeps `max(target, 330) core`; `omitVersion` files stay untouched).