# Migrating to the SDV `wrapper-main` Architecture

**Scope**: Step-by-step guide for migrating a flat or custom multi-world Iris shaderpack to Super Duper Vanilla's compile-time `wrapper-main` + `worldResolver.glsl` architecture  
**Related Docs**: [ARCHITECTURE.md](ARCHITECTURE.md) | [CLI.md](CLI.md) | [DASHBOARD.md](DASHBOARD.md) | [GLSL_SPEC.md](GLSL_SPEC.md)

---

## Contents
- [Why Migrate?](#why-migrate)
- [General Tools vs. SDV-Architecture Tools](#general-tools-vs-sdv-architecture-tools)
- [Before You Start](#before-you-start)
- [Step 1: Add the Shared Macro Infrastructure](#step-1-add-the-shared-macro-infrastructure)
- [Step 2: Move Program Code into `shaders/main/`](#step-2-move-program-code-into-shadersmain)
- [Step 3: Create `shaders/world0/` Wrappers & `world.glsl`](#step-3-create-shadersworld0-wrappers--worldglsl)
- [Step 4: Add Additional Dimensions & `dimension.properties`](#step-4-add-additional-dimensions--dimensionproperties)
- [Step 5: Register `pack.config.json` & Verify](#step-5-register-packconfigjson--verify)
- [Common Pitfalls](#common-pitfalls)

## Why Migrate?

In a standard **flat** Iris pack (`shaders/gbuffers_terrain.vsh`, `shaders/composite.fsh`, etc.), supporting custom lighting, sky, weather, or fog per dimension requires either duplicating shader files into `world-1/`, `world1/`, etc., or branching at runtime on dimension uniforms.

The SDV **`wrapper-main`** architecture solves both problems at **compile time**:
1. **Single source of truth (`shaders/main/`)**: Every program (`gbuffers_terrain.glsl`, `composite.glsl`, `dh_water.glsl`, ...) lives once in `shaders/main/`, containing both `#ifdef VERTEX` and `#ifdef FRAGMENT` stages.
2. **Thin per-dimension wrappers (`shaders/world*/`)**: Each dimension folder holds tiny 10–13 line `.vsh`/`.fsh`/`.glsl` stubs that declare the stage and program macro, include `world.glsl` + `worldResolver.glsl`, and include `/main/<program>.glsl`.
3. **Compile-time dimension options (`world.glsl` + `worldResolver.glsl`)**: Each dimension defines its own prefixed Iris menu options (`WORLD0_LIGHT`, `WORLDn1_LIGHT`, `WORLD1_LIGHT`, ...), and `worldResolver.glsl` maps them to unprefixed `WORLD_*` macros via `MACRO_CONCAT`. Shared code never duplicates per-dimension logic and dead branches compile out completely.

## General Tools vs. SDV-Architecture Tools

When the toolkit opens a shaderpack that does **not** use the SDV `wrapper-main` architecture (`shaders/main/`, `world*/world.glsl`, `lib/dimension/worldResolver.glsl`), the Dashboard automatically defaults to **General Shader Tools** only so nothing touches an incompatible layout:

| Category | Tools Included | Works on Any Iris Pack? |
|---|---|---|
| **General Shader Tools** | Validator (Suites 1, 4–9: `#include`/balance, IDs, contracts, `en_US.lang`, docs, native GLSL compiler, driver quirks), **Menu & Settings** (screen layout editor, global options), **Translator** (`.lang` editor + Iris preview), **GLSL Spec** (global + per-program versions), **Block & Entity IDs**, **Release & Audits** | **Yes** |
| **SDV Architecture Tools** | **Programs** (wrapper + main scaffolding & composite shifting), **Dimensions** (`sync-worlds.mjs`, `sync-dim-options.mjs`), **Per-Dimension Options** in Menu & Settings, and Validator Suites 2–3 (`pack:worlds`, `pack:dim-options`) | **Only `wrapper-main` packs** |

You do **not** have to migrate to use any General Shader Tool. Migrate only when you want single-source multi-dimension compilation and the automated dimension/program generators.

## Before You Start

1. **Create a clean Git branch** (`git checkout -b migrate-wrapper-main`) so you can compare diffs and revert easily.
2. **Run a baseline validation** to confirm your current pack compiles cleanly before moving files:
   ```powershell
   node tools/pack/validate-pack.mjs
   ```
3. **Decide your reference world** (almost always `world0` for the Overworld) and list which per-dimension flags/colors you want exposed in Iris menus (e.g., `LIGHT`, `DAYCYCLE`, `WEATHER`, `CLOUDS`, `SKYLIGHT`).

## Step 1: Add the Shared Macro Infrastructure

1. **Token-pasting helper** in `shaders/lib/utility/common.glsl` (or your pack's shared header):
   ```glsl
   #define _MACRO_CONCAT(prefix, suffix) prefix##suffix
   #define MACRO_CONCAT(prefix, suffix) _MACRO_CONCAT(prefix, suffix)
   ```
2. **Settings file** at `shaders/lib/settings.glsl` (holds your global `#define` options and shared constants).
3. **Dimension macro resolver** at `shaders/lib/dimension/worldResolver.glsl`:
   ```glsl
   #define W_SYM(suffix) MACRO_CONCAT(WORLD_PREFIX, suffix)

   #define WORLD_LIGHT W_SYM(_LIGHT)
   #define WORLD_DAYCYCLE W_SYM(_DAYCYCLE)
   #define WORLD_WEATHER W_SYM(_WEATHER)
   #define WORLD_CLOUDS W_SYM(_CLOUDS)
   #define WORLD_SKYLIGHT W_SYM(_SKYLIGHT)
   ```
   Every option you want per dimension gets one `#define WORLD_<SUFFIX> W_SYM(_<SUFFIX>)` line here.

## Step 2: Move Program Code into `shaders/main/`

Group shared implementations under `shaders/main/` (matching `mainSubdirs` in `pack.config.json`):

```text
shaders/main/
├── gbuffers/       # gbuffers_*.glsl
├── shadow/         # shadow*.glsl
├── modded/         # dh_*.glsl, voxy_*.glsl, clrwl_*.glsl, physics_*.glsl
├── deferred.glsl
├── deferred1.glsl
├── composite.glsl ... composite14.glsl
└── final.glsl
```

Merge each program's `.vsh` and `.fsh` into one `.glsl` file guarded by `#ifdef VERTEX` and `#ifdef FRAGMENT`:

```glsl
#ifdef VERTEX
    // Vertex stage code
    void main() { ... }
#endif

#ifdef FRAGMENT
    /* RENDERTARGETS: 0 */
    layout(location = 0) out vec4 colorOut;
    // Fragment stage code
    void main() { ... }
#endif
```

- Remove the `#version` line and top-level `#include "/lib/settings.glsl"` from the `main/` file (the wrapper supplies them once).
- Replace hardcoded dimension checks with `#if WORLD_<FLAG> == 1` (never `#ifdef WORLD_<FLAG>`, since every flag is defined as `0` or `1`).
- Keep root-only snippet shaders that Iris/mods load at `shaders/` root (e.g., `clrwl_shadow_distort.csh`) at root and mark them `rootLevel: true` in `pack.config.json`.

## Step 3: Create `shaders/world0/` Wrappers & `world.glsl`

1. Create `shaders/world0/world.glsl` with unique prefixed options matching every line in `worldResolver.glsl`:
   ```glsl
   #define WORLD_ID 0
   #define WORLD_PREFIX WORLD0

   #define WORLD0_LIGHT 1 // Enable directional light [0 1]
   #define WORLD0_DAYCYCLE 1 // Enable day/night cycle [0 1]
   #define WORLD0_WEATHER 1 // Enable weather [0 1]
   #define WORLD0_CLOUDS 1 // Enable clouds [0 1]
   #define WORLD0_SKYLIGHT 1 // Enable skylight [0 1]
   ```
2. For each program, create thin `.vsh` and `.fsh` wrappers in `shaders/world0/`:
   ```glsl
   // shaders/world0/gbuffers_terrain.vsh
   #version 330 compatibility

   #define GBUFFERS
   #define TERRAIN
   #define VERTEX

   #include "/lib/settings.glsl"
   #include "/lib/utility/common.glsl"

   #include "world.glsl"
   #include "/lib/dimension/worldResolver.glsl"
   #include "/main/gbuffers/gbuffers_terrain.glsl"
   ```
   - Fullscreen passes define their pass index (`#define DEFERRED 1`, `#define COMPOSITE 0`).
   - Mod programs that omit `#version` (such as Voxy's `voxy_opaque.glsl` / `voxy_translucent.glsl`) omit `#version` in the wrapper and include the same headers.
3. Delete the old root-level `.vsh`/`.fsh` files once their `world0/` wrappers and `main/` files are in place.
4. Update `program.*.enabled` rules in `shaders/shaders.properties` to target `world0/` (e.g., `program.world0/composite8.enabled = BLOOM`).

## Step 4: Add Additional Dimensions & `dimension.properties`

Once `world0/` is clean and compiles with zero errors, let the toolkit generate every additional dimension automatically instead of copying files by hand:

```powershell
# Preview adding Nether (-1), End (1), and Wildcard (999)
node tools/dimensions/sync-worlds.mjs --add-dimension -1 --name "Nether" --ids "minecraft:the_nether"
node tools/dimensions/sync-worlds.mjs --add-dimension 1 --name "The End" --ids "minecraft:the_end"
node tools/dimensions/sync-worlds.mjs --add-dimension 999 --name "Other Dimensions" --ids "*"

# Re-run each command with --apply once the dry-run looks right
```

Each `--add-dimension` command clones all `world0/` wrappers, generates a prefixed `world.glsl` (e.g., `WORLDn1_*`, `WORLD1_*`, `WORLD999_*`), updates `shaders/dimension.properties`, mirrors `program.world*/composite*.enabled` blocks and menu screens in `shaders.properties`, and adds `en_US.lang` keys.

To add new per-dimension options later across all dimensions in one shot:
```powershell
node tools/dimensions/sync-dim-options.mjs --add-option MY_FLAG --values "0 1" --default 1 --apply
```

## Step 5: Register `pack.config.json` & Verify

1. Generate or refresh `pack.config.json` so the toolkit locks in `"layout": "wrapper-main"`:
   ```powershell
   node tools/pack/init-pack.mjs --apply
   ```
2. Run the full 9-suite validator (including native GLSL compilation & macro matrix):
   ```powershell
   node tools/pack/validate-pack.mjs --glsl-matrix
   ```
3. Launch the live dashboard (`node tools/dev-server.mjs`). Compatibility detection will now report **`compatible`**, unlocking all **SDV Architecture Tools** alongside **General Shader Tools** automatically.

## Common Pitfalls

- **Testing `#ifdef WORLD_X` instead of `#if WORLD_X == 1`**: Because every dimension defines `WORLD<tag>_X` as `0` or `1`, `#ifdef` is always true and breaks feature toggling.
- **Duplicate macro names across `world.glsl` files**: Every dimension folder must use a unique `WORLD_PREFIX` (`WORLD0`, `WORLDn1`, `WORLD1`, ...); duplicate macro names collide in Iris's options menu.
- **Forgetting `program.world*/composite*.enabled` parity**: When moving from flat `program.composite8.enabled = BLOOM` to `world*/`, every dimension needs its own `program.world<id>/composite8.enabled` entry (`pack:contracts` verifies this automatically).
- **Divergent wrappers**: Never hand-edit a single dimension's wrapper to change shader logic — put the branch in `shaders/main/` behind `#if WORLD_*` and keep wrappers identical across all dimensions via `sync-worlds.mjs --apply`.
- **`voxy.json` preprocessor scope**: Iris preprocesses `voxy.json` independently of `voxy_opaque.glsl` / `voxy_translucent.glsl`, so only macros imported inside `voxy.json` (e.g., `/lib/settings.glsl` via lenient Gson `"_imports"`) are visible there.