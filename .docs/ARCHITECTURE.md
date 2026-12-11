# Shaderpack Architecture & Configuration

**Scope**: Macro-powered `wrapper-main` vs `flat` layouts, `pack.config.json` schema, resolution order, and read-only compatibility detection  
**Related Docs**: [CLI.md](CLI.md) | [GLSL_SPEC.md](GLSL_SPEC.md) | [SETUP.md](SETUP.md)

---

## Contents
- [Macro-Powered `wrapper-main` Layout](#macro-powered-wrapper-main-layout)
- [How the Macro Layers Work](#how-the-macro-layers-work)
- [`pack.config.json` Schema & Lookup Order](#packconfigjson-schema--lookup-order)
- [Architecture Compatibility Detection](#architecture-compatibility-detection)

## Macro-Powered `wrapper-main` Layout

The toolkit is designed around a compile-time, macro-driven multi-dimension shaderpack layout (`layout: "wrapper-main"`), while also supporting standard Iris `flat` packs (`layout: "flat"`). Scaffolding a brand-new `wrapper-main` pack via `node tools/pack/init-pack.mjs --scaffold --layout wrapper-main --name "My Shader" --apply` generates:

```text
shaders/
├── dimension.properties              # Maps world0, world-1, ..., world999 (*) -> Minecraft dimension IDs
├── shaders.properties                # Profiles, 1–3 column Iris screens, sliders, composite enable rules
├── block.properties                  # Disjoint iPBR block IDs (<= 32767)
├── entity.properties                 # Disjoint iPBR entity IDs (20000+)
├── lang/en_US.lang                   # Authoritative localization & tooltips (format vX.Y.Z)
├── lib/
│   ├── settings.glsl                 # Global #define / const shader options
│   ├── utility/common.glsl           # Shared math helpers + MACRO_CONCAT
│   └── dimension/worldResolver.glsl  # Maps unprefixed WORLD_<OPT> -> W_SYM(_<OPT>) -> WORLD<tag>_<OPT>
├── main/                             # Shared GLSL implementations (#ifdef VERTEX / #ifdef FRAGMENT)
│   ├── gbuffers/                     # Terrain/entity/water/hand passes (#define GBUFFERS + sub-macro)
│   ├── shadow/                       # Shadow passes (#define SHADOW)
│   ├── modded/                       # Optional mod passes (DH_*, VOXY_*, CLRWL_*, PHYSICS_*)
│   └── composite*.glsl / final.glsl  # Fullscreen passes (integer #define COMPOSITE N / DEFERRED N)
└── world0/ ... world999/             # Thin per-dimension stage wrappers (.vsh/.fsh/.glsl) + world.glsl
```

## How the Macro Layers Work

1. **Program-Property Macros**: Every thin wrapper (`world*/<pass>.<ext>`) defines stage and pass identity macros (`VERTEX`/`FRAGMENT`, `GBUFFERS`/`SHADOW`, integer `DEFERRED N`/`COMPOSITE N`, or curated mod flags) before including `/main/<pass>.glsl`. Shared libraries branch at compile time with zero runtime cost.
2. **Per-Dimension Option Resolver**: Each `world*/world.glsl` defines `WORLD_ID`, `WORLD_PREFIX` (`WORLD0`, `WORLDn1`, `WORLD999`, ...), and prefixed options (`WORLD0_SKYBOX`, `WORLD0_SKYLIGHT_I`, ...). Immediately afterward, `/lib/dimension/worldResolver.glsl` maps them to unprefixed macros (`WORLD_SKYBOX`, `WORLD_SKYLIGHT_I`) via `W_SYM(_SUFFIX)`. Shared code under `main/` and `lib/` reads `WORLD_*` only, so adding a dimension (`sync-worlds.mjs --add-dimension`) or a new per-dimension option (`sync-dim-options.mjs --add-option`) requires zero duplicated GLSL.
3. **Atomic Settings & Menu Sync**: `create-option.mjs` (global) and `sync-dim-options.mjs --add-option` (per-dimension + resolver) generate discrete option value lists from toggles, explicit lists, linear ranges, or safe math formulas and update GLSL, `shaders.properties` (`screen.*` + `sliders`), and `en_US.lang` together.

## `pack.config.json` Schema & Lookup Order

`resolvePackConfigPath()` in `lib/pack-config.mjs` resolves configuration in this order:
1. Explicit `--config <path>` CLI flag
2. `<shaderpack-root>/pack.config.json` *(auto-selected by `init-pack.mjs` when `tools/` is a Git submodule or external clone, keeping the submodule clean)*
3. `<shaderpack-root>/tools/pack.config.json` *(default for `git subtree` / bundled installs)*

| Field | Purpose |
|---|---|
| `name` | Display name used in the dashboard title and default release `.zip` filename |
| `toolkitVersion` | Semver (`"1.0.0"`) of the toolkit/pipeline spec the shaderpack was built against; checked automatically for architecture/Iris drift when the toolkit upgrades |
| `shadersDir` | Shader directory relative to pack root (default `"shaders"`) |
| `layout` | `"wrapper-main"` or `"flat"` |
| `mainDir` | Shared implementation directory under `shaders/` (default `"main"`) |
| `referenceWorld` | Reference dimension folder for wrapper parity (default `"world0"`) |
| `glslVersion` | Default pack GLSL specification (e.g. `"330 compatibility"`, `"430 compatibility"`, `"460 core"`) |
| `trailingNewline` | Whether generated shader/config files end with a trailing newline (`false` for SDV style) |
| `extraWrapperExts` | Extra file extensions mirrored across `world*/` folders beyond `vsh,fsh,gsh,tcs,tes,csh,glsl,json` |
| `includeHeader` | Shared `#include` lines inserted into every generated wrapper before `/main/<program>.glsl` |
| `mainSubdirs` | Prefix-to-subfolder map under `shaders/main/` (`gbuffers_`, `shadow`, `dh_`, `voxy_`, `clrwl_`, `physics_`) |
| `stageOverrides` | Per-program overrides (`glslVersion`, `stages`, `rootLevel`, `omitVersion`, `reason`) |
| `programPresets` | Data-driven regex rules for vanilla and modded shader families (zero JS changes needed to add new mods) |

## Architecture Compatibility Detection

`inspectPackArchitecture()` in `lib/pack-config.mjs` performs a **read-only** check whenever `dev-server.mjs`, `init-pack.mjs`, or `validate-pack.mjs` runs. If a shaderpack does not use the `wrapper-main` + `worldResolver.glsl` architecture, the toolkit **never attempts to rewrite or convert the shaderpack** — it surfaces clear warnings instead:

| Detected State | Trigger | Behavior |
|---|---|---|
| **`compatible`** | `shaders/main/`, `world*/world.glsl`, `lib/dimension/worldResolver.glsl`, and `shaders.properties` present | Full toolkit unlocked; Dashboard setup banner stays hidden once `pack.config.json` exists |
| **`uninitialized`** | Empty folder (no `shaders/` directory) | Dashboard shows a one-click **New Shaderpack Setup** banner (`init-pack.mjs --scaffold`) |
| **`partial`** | Standard `flat` pack, non-SDV multi-dimension pack (`world*/` without `main/` + `worldResolver.glsl`), external Gradle/Kotlin build pipeline, missing `lib/settings.glsl`, or missing `screen =` blocks | Dashboard and CLI display a clear compatibility notice listing **Safe to use** tools (Validation, Menu Editor, Translator, GLSL Spec auditor, Block/Entity IDs, Release) vs **Not applicable** SDV generators (`sync-worlds.mjs`, `sync-dim-options.mjs`); `validate-pack.mjs` skips SDV wrapper-byte-parity checks to avoid false errors |
| **`incompatible`** | Non-Iris format (e.g., Bedrock RenderDragon `manifest.json` / `materials/`, or `shaders/` containing no `.vsh`/`.fsh`/`.csh` stages) | Dashboard and CLI flag an incompatible pack error without modifying any files |