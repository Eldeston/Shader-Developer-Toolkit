# Shader Developer Toolkit (`v1.0.1`)

Zero-dependency, **pack-agnostic Node.js** toolkit and browser studio for building, validating, translating, and packaging Minecraft Iris shaderpacks. Originally crafted around [Super Duper Vanilla](https://github.com/Eldeston/Super-Duper-Vanilla)'s macro-powered `wrapper-main` architecture and designed to stand on its own for brand-new or existing shaderpacks — no external packages, no build chain, and no AI agent required.

- **Versioning**: Current version **`1.0.1`** (`TOOLKIT_VERSION` in `lib/pack-config.mjs`). Bump **patch** for Super Duper Vanilla architecture/pipeline changes or toolkit fixes; bump **minor** for **Iris** architecture or pipeline changes.

## Documentation Map

| Document | Description |
|---|---|
| [ARCHITECTURE.md](.docs/ARCHITECTURE.md) | Macro-powered `wrapper-main` vs `flat` layouts, `pack.config.json`, resolver macros, and compatibility detection |
| [MIGRATION.md](.docs/MIGRATION.md) | Step-by-step guide for migrating a flat or custom multi-world Iris shaderpack to SDV's `wrapper-main` architecture |
| [DASHBOARD.md](.docs/DASHBOARD.md) | Live verification server (`dev-server.mjs`), 4 browser workspaces, General vs SDV tools, built-in Docs viewer, and HTTP/SSE API |
| [CLI.md](.docs/CLI.md) | Complete CLI cookbook for all 13 scripts, option formula generators, `1`–`3` column Iris screens, and workflows |
| [GLSL_SPEC.md](.docs/GLSL_SPEC.md) | GLSL specification manager (`set-glsl.mjs`), per-program GLSL overrides, stage parity, and breaking-change audits |
| [TRANSLATING.md](.docs/TRANSLATING.md) | Step-by-step Translator Guide: browser Translator workspace, Overworld patching, `§` colors, and `.i`/`.b` subversions |
| [SETUP.md](.docs/SETUP.md) | Installing via `git submodule` / `git subtree` / external clone, VS Code setup, AI agent skills, and safety guards |

## Quick Start

Requires [Node.js](https://nodejs.org/) **v18+** (zero `npm install`).

```powershell
# 1. Attach to any shaderpack repo (recommended: submodule, or see .docs/SETUP.md for subtree/external)
git submodule add https://github.com/Eldeston/Shader-Developer-Toolkit.git tools

# 2. Auto-detect an existing shaderpack (or add --scaffold --layout wrapper-main --name "My Shader" for a fresh pack)
node tools/pack/init-pack.mjs --apply

# 3. Launch the live watcher & offline browser dashboard at http://127.0.0.1:4747
node tools/dev-server.mjs
```

- **Every mutating tool runs in dry-run mode by default** — review the planned changes first, then pass `--apply`.
- **Translators**: No GLSL knowledge needed — run `node tools/dev-server.mjs`, open `http://127.0.0.1:4747`, and follow [TRANSLATING.md](.docs/TRANSLATING.md).
- **Non-SDV shaderpacks**: The toolkit automatically detects incompatible or partial architectures (e.g., flat packs, non-SDV multi-dimension packs, Gradle/DSL pipelines, or Bedrock packs) and warns which features apply without ever modifying your layout. See [ARCHITECTURE.md](.docs/ARCHITECTURE.md#architecture-compatibility-detection).

## At a Glance

- **4 Browser Workspaces**: **Dashboard** (Pack Health, Pipeline & Menus, Translation Summary, Setup/Compatibility Banner), **Menu & Settings** (drag-and-drop **Layout Editor** + **Preview Only** switch + tabbed Screens / **Edit Item** / Global Setting / Dim Option inspector), **Translator** (Overworld-authoritative editor + live Minecraft `§` text editor + interactive Iris Menu Preview), and **Other Tools** (Programs, GLSL Spec, Dimensions, Block & Entity IDs, Release & Audits + Live Terminal Log).
- **Organized by Function**:
  - `dev-server.mjs` — Primary entry point (live file watcher + 4-workspace browser dashboard)
  - `pack/` — `init-pack.mjs`, `validate-pack.mjs`, `package-release.mjs`
  - `pipeline/` — `create-program.mjs`, `shift-programs.mjs`, `set-glsl.mjs`, `shift-ids.mjs`
  - `menus/` — `create-option.mjs`, `edit-option.mjs`, `manage-screens.mjs`
  - `dimensions/` — `sync-worlds.mjs`, `sync-dim-options.mjs`
  - `localization/` — `sync-lang.mjs`
  - `lib/` — Shared zero-dependency internals (`pack-config.mjs`, `glsl-spec.mjs`, `glsl-validator.mjs`, `gl-driver.mjs`, `glsl-quirks.mjs`, `validator-log.mjs`, `option-utils.mjs`, `mc-format.mjs`)
- **9-Suite Offline Validator**: Checks `#include`s, `#if/#endif` balance, linked-stage `#version` counterpart parity & per-program policies, native OpenGL GLSL compilation & cross-stage linking (`glslangValidator` with automatic built-in Windows GPU OpenGL driver `glCompileShader` fallback, world0-authoritative property swapping, content-hash caching, reverse include dep-graph, and optional `--glsl-matrix` sweeps including Voxy `460 core` and Colorwheel snippets), cross-vendor driver quirks (`pack:quirks` for Apple Silicon, macOS, AMD, Intel, NVIDIA, Mesa), dimension wrappers, per-dimension options, disjoint block/entity IDs, buffer contracts, `1`–`3` column `cols × 8` menu screens + BFS reachability, `en_US.lang` parity/stale keys/full `§[0-9a-fk-or]` format validation, `.docs/` links + SVG, and rolling `tools/.logs/validator.log` retention. Native GLSL compilation (Suite 8) runs **by default** in an independent async lane in the dashboard (`--no-glsl-compile` to opt out).

## License & Attribution

Released under the **[MIT License](LICENSE)** (`Copyright (c) 2026 Eldeston`).

This toolkit was inspired by shader development scripts generously shared by **Luna5ama**, reimagined into a single zero-dependency Node.js runtime:

- **[`Luna5ama/shadesmith`](https://github.com/Luna5ama/shadesmith)**: Compiles Iris shaders via `clang` + `glslang` + `spirv-opt` + `spirv-cross` into GLSL 4.60 with virtual texture lifetimes (Java 21 + native SPIR-V toolchain). This toolkit adopts Shadesmith's *contract validation* (`validate-pack.mjs` / `dev-server.mjs`) and *clean release packaging* (`package-release.mjs`) for pure GLSL shaderpacks.
- **[`Luna5ama/Alpha-Piscium` — `scripts/programs.main.kts`](https://github.com/Luna5ama/Alpha-Piscium/blob/main/scripts/programs.main.kts)**: Generates compute shader wrappers and `program.*.enabled` blocks. Adapted into `create-program.mjs`, `shift-programs.mjs`, and `sync-worlds.mjs` with support for multi-dimension wrappers, flat packs, arbitrary mod presets, and per-program GLSL versions.
- **[`Luna5ama/Alpha-Piscium` — `scripts/options.main.kts`](https://github.com/Luna5ama/Alpha-Piscium/blob/main/scripts/options.main.kts)**: Single-source Kotlin DSL for `shaders.properties`, `Options.glsl`, and `.lang` files. Adapted into non-destructive `create-option.mjs`, `sync-dim-options.mjs`, and `manage-screens.mjs` generators that preserve hand-edited shader configs.