# CLI Reference & Developer Cookbook

**Scope**: Complete command reference and workflows for all 14 zero-dependency Node.js scripts  
**Related Docs**: [ARCHITECTURE.md](ARCHITECTURE.md) | [DASHBOARD.md](DASHBOARD.md) | [GLSL_SPEC.md](GLSL_SPEC.md) | [TRANSLATING.md](TRANSLATING.md)

---

## Contents
- [Quick Command Table](#quick-command-table)
- [Programs & Pass Shifting](#programs--pass-shifting)
- [Dimensions & Wrapper Parity](#dimensions--wrapper-parity)
- [Global Settings, Value Editing & Iris Screens](#global-settings-value-editing--iris-screens)
- [Block & Entity IDs (`iPBR`)](#block--entity-ids-ipbr)
- [Validation & Release Packaging](#validation--release-packaging)

> [!NOTE]
> Every mutating script runs in **dry-run mode by default** — review its output first, then add `--apply` to write files. Roll back any applied change cleanly via Git (`git restore .` / `git clean -fd`).

## Quick Command Table

| Task | Command |
|---|---|
| Live verification server & dashboard | `node tools/dev-server.mjs [--port 4747] [--no-http] [--no-docs] [--no-glsl-compile] [--glsl-backend auto\|glslang\|driver] [--glsl-matrix] [--glsl-all-worlds] [--glsl-jobs N] [--no-glsl-cache] [--log-max N] [--no-log] [--once]` |
| Initialize config, scaffold pack, or install agent skills | `node tools/pack/init-pack.mjs [--scaffold --layout wrapper-main --name "My Shader"] [--sync-agent-skills]` *(add `--apply`)* |
| Full 8-suite pack & docs validator | `node tools/pack/validate-pack.mjs [--no-docs] [--docs-only] [--json] [--no-glsl-compile] [--glsl-backend auto\|glslang\|driver] [--glsl-matrix] [--glsl-all-worlds] [--glsl-jobs N] [--no-glsl-cache] [--log-max N] [--log-file <path>] [--no-log]` |
| Audit or upgrade pack / per-program GLSL spec | `node tools/pipeline/set-glsl.mjs --status` / `--to "430 compatibility" [--update-headers]` / `--program <name> (--pin\|--min\|--clear)` *(add `--apply`)* |
| Scaffold any vanilla, compute, or modded program | `node tools/pipeline/create-program.mjs <name> [--kind gbuffer\|deferred\|shadow\|compute\|custom] [--glsl "<ver>"] [--stages <exts>] [--define P1,P2=N]` *(add `--apply`)* |
| Shift or insert numbered passes | `node tools/pipeline/shift-programs.mjs --stage composite --at 4 --count 2 --create` *(add `--apply`)* |
| Create, edit (`1`–`3` cols), edit metadata/rename, move items, or delete Iris screens | `node tools/menus/manage-screens.mjs --create <ID> --parent ROOT --columns 2` / `--edit ...` / `--edit-meta <ID> [--label ...] [--comment ...] [--rename <NEW>]` / `--move-item ...` / `--delete ...` *(add `--apply`)* |
| Create a global setting (`settings.glsl` + props + lang) | `node tools/menus/create-option.mjs <OPT> --screen <SCR> [--type toggle \| --values "..." \| --start A --end B --step S \| --formula "..." --count N] [--slider]` *(add `--apply`)* |
| Inspect, edit, or rename an existing option (default, values, slider, labels, ID) | `node tools/menus/edit-option.mjs --inspect <OPT>` / `<OPT> [--default V] [--values "..." \| --start/--end/--step \| --formula] [--slider true\|false] [--rename <NEW>] [--sync-dims]` *(add `--apply`)* |
| Audit or add a per-dimension option + `worldResolver.glsl` | `node tools/dimensions/sync-dim-options.mjs --audit` / `--add-option <SUFFIX> [--subscreen BASIC]` *(add `--apply`)* |
| Check wrapper parity, promote/mirror, or manage dimensions | `node tools/dimensions/sync-worlds.mjs --check` / `--promote <name>` / `--add-dimension ...` / `--move-dimension ...` / `--delete-dimension ...` *(add `--apply`)* |
| Inspect, find gaps, shift, insert, or delete block/entity IDs | `node tools/pipeline/shift-ids.mjs --list --range A..B` / `--find-gap A..B` / `--at <ID> --count 1 --create "..."` / `--delete <ID>` *(add `--type entity`, `--apply`)* |
| Translation QA, sync, Overworld dim patch, export/merge | `node tools/localization/sync-lang.mjs --status` / `--check <loc>` / `--init <loc>` / `--sync <loc>` / `--sync-dims <loc\|all>` *(add `--apply`)* |
| Dry-run or build clean release `.zip` | `node tools/pack/package-release.mjs --dry-run` / `--release [--name "My Pack"] [--version v1.0.0 \| --no-version]` |

## Programs & Pass Shifting

- **Insert or shift numbered stages** (`composite`, `deferred`, `prepare`, `begin`, `setup`, `shadowcomp`):
  ```powershell
  node tools/pipeline/shift-programs.mjs --stage composite --at 0 --count 2 --create --apply   # prepend 2 passes
  node tools/pipeline/shift-programs.mjs --stage composite --at 4 --count 2 --create --apply   # insert in middle
  node tools/pipeline/shift-programs.mjs --stage composite --at end --count 2 --create --apply # append at end
  node tools/pipeline/shift-programs.mjs --stage composite --from 6 --by -1 --apply            # close a gap
  ```
- **Scaffold any vanilla or modded program** (`node tools/pipeline/create-program.mjs --list-presets` to inspect configured presets):
  - Numbered deferred/composite passes emit integer defines (`#define COMPOSITE 15`, `#define DEFERRED 1`); gbuffer/shadow passes emit `GBUFFERS`/`SHADOW` or curated mod properties (`DH_GBUFFERS`, `VOXY_GBUFFERS`, `CLRWL_GBUFFERS`, `PHYSICS_GBUFFERS`).
  - Niche mods can be scaffolded on the fly without editing `pack.config.json`:
    ```powershell
    node tools/pipeline/create-program.mjs mymod_pass --kind gbuffer --subdir modded/mymod --stages glsl --no-version --define MY_MOD,STAGE=2 --entry "void myMod_emit(inout vec4 c)" --rendertargets 0,1,2,3 --apply
    ```
  - See [GLSL_SPEC.md](GLSL_SPEC.md) for active GLSL stage guards and per-program `--glsl` overrides.
- **Prototype in one world, then promote everywhere**:
  ```powershell
  node tools/dimensions/sync-worlds.mjs --promote composite15 --apply   # or --mirror to auto-detect
  ```

## Dimensions & Wrapper Parity

- **Convention**: Underground/nether-like dimensions prefer negative IDs (`world-5`, `WORLDn5`, `DIMn5`); overworld/sky dimensions use positive IDs (`world2`, `WORLD2`, `DIM2`).
- **Add or promote an existing mapped dimension** (e.g., detaching Undergarden from `world-1`):
  ```powershell
  node tools/dimensions/sync-worlds.mjs --add-dimension world-5 --id -5 --prefix WORLDn5 --name "Undergarden" --dim-ids "undergarden:undergarden" --from world-1 --move-dim-ids --apply
  ```
- **Move / renumber** (`--move-dimension world2 --to world-5 --apply`) or **delete** (`--delete-dimension world-5 --reassign-dim-ids world-1 --apply`). Collisions across folders, `WORLD_ID`, `WORLD_PREFIX`, `dimension.properties`, `shaders.properties`, and `en_US.lang` — plus protected `world0`/`world999` — are guarded automatically.

## Global Settings, Value Editing & Iris Screens

### Discrete Value Generators (`lib/option-utils.mjs`)
`create-option.mjs`, `edit-option.mjs`, and `sync-dim-options.mjs --add-option` share four value modes:
1. **Toggle**: `--type toggle` (`#define OPT` / `//#define OPT`, or `0 1` flag for dim options)
2. **Explicit list**: `--values "0 1 2 3"`
3. **Linear range**: `--start 0.00 --end 1.00 --step 0.05 [--decimals 2]`
4. **Safe math formula**: `--formula "pow(2, i)" --count 7 --start-i 1 --decimals 0` *(supports `i`, `n`, `t`, `abs`, `ceil`, `floor`, `round`, `pow`, `sqrt`, `cbrt`, `exp`, `log`, `log2`, `log10`, `min`, `max`, `sin`, `cos`, `tan`, `PI`, `E`)*

```powershell
# Create a global setting
node tools/menus/create-option.mjs MY_OPT --screen POST --start 0.00 --end 1.00 --step 0.05 --default 0.50 --slider --label "My opt" --apply

# Create a per-dimension option + worldResolver.glsl macro
node tools/dimensions/sync-dim-options.mjs --add-option FOG_HEIGHT --subscreen BASIC --formula "pow(2, i)" --count 6 --start-i 3 --default 64 --slider --apply

# Inspect, edit, or atomically rename an existing option or screen
node tools/menus/edit-option.mjs --inspect BLOOM_STRENGTH
node tools/menus/edit-option.mjs WORLD0_LIGHT_CI --start 0.00 --end 3.00 --step 0.10 --default 1.40 --sync-dims --apply
node tools/menus/edit-option.mjs BLOOM_STRENGTH --rename BLOOM_INTENSITY --apply
node tools/menus/manage-screens.mjs --edit-meta POST --label "Post FX" --comment "Post-processing settings." --rename POST_FX --apply
```
- `edit-option.mjs` works on `#define` toggles, `#define` value options, `const` options (`shadowMapResolution`, `shadowDistance`, etc.), and per-dimension `WORLD*_*` options (`--sync-dims` updates allowed values/slider/labels and renames `WORLD*_<SUFFIX>` + `worldResolver.glsl` across all dimensions while preserving each dimension's own default), warns if a `profile.*` entry references a removed value, and preserves all community translations under `shaders/lang/*.lang` when renaming.
- **Multi-line `.lang` tooltips (`lib/mc-format.mjs`)**: All CLI and dashboard `.lang` writers (`edit-option.mjs`, `create-option.mjs`, `manage-screens.mjs`, `sync-dim-options.mjs`, `sync-lang.mjs`, `dev-server.mjs`) normalize multi-line tooltips (real newlines, `\n`, or `\` continuations) into canonical `\n\` + indented continuation lines so tooltips both look multi-line in source files and render as real line breaks in Iris.

### Iris Menu Screens (`1`–`3` Columns)
- Iris defaults to **2 columns** (auto-switching to **3 columns** above 18 items if `.columns` is omitted) and supports explicit column overrides via `screen.columns = N` / `screen.<ID>.columns = N` (`1`, `2`, or `3` columns — capped at `cols × 8` slots, e.g. `16` for `2×8` or `24` for `3×8`).
- `manage-screens.mjs` creates, reorders, moves tokens between screens, and safely deletes screens (blocking non-empty deletion unless `--force`) while syncing `en_US.lang`.
- `validate-pack.mjs` enforces `cols × 8`, verifies every `[SUB]` target exists, flags duplicate links, and runs a BFS reachability check from root `screen` so reorganized screens are never orphaned.

## Block & Entity IDs (`iPBR`)

```powershell
node tools/pipeline/shift-ids.mjs --find-gap 12500..12599 --count 1                                                # skips IDs used in EITHER block or entity properties
node tools/pipeline/shift-ids.mjs --at 12505 --count 1 --to 12599 --create "minecraft:copper_bulb" --comment "Copper bulb" --apply
node tools/pipeline/shift-ids.mjs --delete 12521                                                                   # blocked automatically if GLSL still references 12521
```
Pass `--type entity` for `entity.properties`. Guards enforce `<= 32767`, cross-file `block`/`entity` disjointness, duplicate entry detection, no `#tag`s in complex `12600..13399` IDs, and `[RANGE-CHECK]` warnings for GLSL inequality boundaries (`id <= 10800`).

## Validation & Release Packaging

```powershell
node tools/pack/validate-pack.mjs
node tools/pack/validate-pack.mjs --glsl-matrix     # also run configured macro-matrix sweeps
node tools/pack/validate-pack.mjs --no-glsl-compile # omit optional external compiler checks
node tools/pack/package-release.mjs --dry-run --release
node tools/pack/package-release.mjs --release --name "My Shaderpack" --version v1.4.0
```

Suite 8 supports two native OpenGL GLSL compilation backends via `--glsl-backend auto|glslang|driver` (default `auto`): it uses `glslang` / `glslangValidator` when present in `tools/.bin/` (gitignored), `GLSLANG_VALIDATOR` / `--glsl-compiler <path>`, or `PATH`, and **automatically falls back to the built-in GPU OpenGL driver backend (`glCompileShader` + `glLinkProgram` via native Windows WGL)** when `tools/.bin/` is empty (or select `--glsl-backend driver` explicitly). Both backends expand `#include`s in JS with standard GLSL `#line <line> <sourceId>` markers, compile & link pure native OpenGL GLSL (including Voxy `460 core`, Colorwheel, and Distant Horizons harnesses), share the content-hash cache at `tools/.logs/.glsl-cache.json` (`--no-glsl-cache` to bypass), and use `referenceWorld` property swapping (`--glsl-matrix`, `--glsl-all-worlds`). Diagnostics are tagged distinctly (`glslang:*` vs `gl-driver:*`, and `pack:*` for Suites 1–7) with exact `file:line` locations.

Every validator scan (CLI or dashboard) tags diagnostics with their exact validator (`pack:includes`, `pack:worlds`, `pack:dim-options`, `pack:ids`, `pack:contracts`, `pack:lang`, `pack:docs`, and `glslang:compile` / `glslang:link` / `glslang:voxy` / `glslang:snippet` / `glslang:compute` / `glslang:include`) and writes a rolling plain-text log to `tools/.logs/validator.log` (gitignored). Retention defaults to `1` scan and can be raised to any count via `pack.config.json` (`validatorLogs.maxEntries`) or `--log-max <N>` (`0` or `--no-log` disables logging).

`package-release.mjs` outputs a clean `.zip` under `build/` (excluding `tools/`, `.docs/`, `.gitmodules`, `pack.config.json`, and dev dotfiles), rewrites relative doc links in packaged Markdown to GitHub URLs, blocks packaging if stray temp/backup files (`*.bak`, `*.tmp`, `*.orig`, `*.swp`, `*~`) exist inside `shaders/` (unless `--force`), and supports `--no-version` for unversioned archive names.