# Shader Dev & Community Toolkit — Agent Rules

## Scope & Philosophy
- This repository is the **zero-dependency, pack-agnostic Node.js toolkit** for building, validating, translating, and packaging Iris shaderpacks (supporting both multi-dimension `wrapper-main` and `flat` layouts).
- **Zero external dependencies**: Use Node.js built-in modules only (`node:fs`, `node:path`, `node:http`, `node:child_process`, `node:url`). Never add `package.json` runtime dependencies.
- **Dry-run by default**: Every mutating CLI script (`init-pack.mjs`, `set-glsl.mjs`, `shift-programs.mjs`, `create-program.mjs`, `create-option.mjs`, `manage-screens.mjs`, `sync-worlds.mjs`, `sync-dim-options.mjs`, `shift-ids.mjs`, `sync-lang.mjs`) previews changes without touching disk unless `--apply` is explicitly passed.
- **Pack-agnostic**: Never hardcode any specific shaderpack's dimension names, option names, or presets inside JS code; read configuration dynamically from `pack.config.json` (at shaderpack root or `tools/pack.config.json`).
- **License**: Released under the MIT License (`LICENSE`).
- **Versioning (`TOOLKIT_VERSION` in `lib/pack-config.mjs`, currently `1.0.0`)**:
  - Bump **patch** (`1.0.x`, e.g. `1.0.1`) whenever Super Duper Vanilla's pipeline/architecture changes or toolkit features/fixes land.
  - Bump **minor** (`1.x.0`, e.g. `1.1.0`) whenever **Iris's** architecture, pipeline stages, or `shaders.properties` / menu spec changes.
  - Keep `TOOLKIT_VERSION` in `lib/pack-config.mjs` and the version header in `README.md` in sync.

## Documentation Map
- `README.md` — Concise entry hub, Quick Start, License & Attribution (Luna5ama's `shadesmith` and `Alpha-Piscium`).
- `.docs/ARCHITECTURE.md` — `wrapper-main` vs `flat` layouts, `pack.config.json`, resolver macros, and read-only compatibility detection (`inspectPackArchitecture`).
- `.docs/DASHBOARD.md` — Live verification server (`dev-server.mjs`), 4 browser workspaces, drag-and-drop Menu Editor, HTTP/SSE API, and runtime guards.
- `.docs/CLI.md` — Complete CLI reference & cookbook for all 13 scripts, value formula generators, and `1`–`3` column Iris screens.
- `.docs/GLSL_SPEC.md` — GLSL specification manager (`set-glsl.mjs`), stage minimum guards, per-program GLSL overrides, and linked-stage `#version` parity.
- `.docs/TRANSLATING.md` — Step-by-step community Translator Guide (browser **Translator** workspace, Overworld patching, `§` colors, `.i`/`.b` subversions, and CLI).
- `.docs/SETUP.md` — `git submodule` / `git subtree` / external clone setup, VS Code initialization, bundled AI agent skills (`--sync-agent-skills`), and safety guards.

## Architecture & Key Files
- `dev-server.mjs` — Live file watcher + offline HTTP/SSE browser dashboard (`http://127.0.0.1:4747`) with 4 workspaces: **Dashboard**, **Menu & Settings** (drag-and-drop **Layout Editor** + **Preview Only** switch + tabbed Screens / Edit Item / Global Setting / Dim Option inspector), **Translator** (Overworld-authoritative missing/format helper + live Minecraft `§` text editor + interactive Iris Menu Preview), and **Other Tools** (Programs, GLSL Spec, Dimensions, Block & Entity IDs, Release & Audits + persistent Live Terminal Log).
- `pack/` — Pack lifecycle scripts: `init-pack.mjs`, `validate-pack.mjs` (7-suite pack validator), `package-release.mjs`.
- `pipeline/` — Shader pipeline & iPBR scripts: `create-program.mjs`, `shift-programs.mjs`, `set-glsl.mjs`, `shift-ids.mjs`.
- `menus/` — Iris menu & option scripts: `create-option.mjs`, `edit-option.mjs`, `manage-screens.mjs`.
- `dimensions/` — Multi-dimension scripts: `sync-worlds.mjs`, `sync-dim-options.mjs`.
- `localization/` — Community translator & `.lang` CLI: `sync-lang.mjs`.
- `lib/` — Shared zero-dependency libraries: `pack-config.mjs` (config loader, `TOOL_DIR`, `TOOLKIT_VERSION`, presets, GLSL templates), `glsl-spec.mjs` (OpenGL/GLSL capabilities & migration auditor), `option-utils.mjs` (value generators, screen/slider/lang inserters), `mc-format.mjs` (all 16 Minecraft colors, 5 formats, and canonical `\n\` multi-line `.lang` encoding/parsing).

## Safety & Verification Rules
- **Never auto-rewrite developer shader logic** during GLSL migrations — report breaking-change guards (`file:line`) and let the developer migrate code manually.
- **Linked stage `#version` parity**: Individual programs may target any GLSL version independently (respecting `omitVersion` mods like Voxy), provided all linked stages (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) of that program declare the exact same `#version` and profile.
- **UI template escaping**: Inside `dev-server.mjs`'s `renderDashboardHtml()` template literal, double-escape backslashes (`\\`) in client JS regexes/strings and always verify client script syntax with `new Function(scriptText)` after edits.
- **No trailing EOF newlines** on `.md` and `.lang` files.
- **Session skill**: Activate `.agents/skills/shader-toolkit-session/SKILL.md` whenever working on a shaderpack powered by this toolkit.