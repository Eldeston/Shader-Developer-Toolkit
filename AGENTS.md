# Shader Dev & Community Toolkit — Agent Rules

## Scope & Philosophy
- This repository is the **zero-dependency, pack-agnostic Node.js toolkit** for building, validating, translating, and packaging Iris shaderpacks (supporting both multi-dimension `wrapper-main` and `flat` layouts).
- **Zero external dependencies**: Use Node.js built-in modules only (`node:fs`, `node:path`, `node:http`, `node:child_process`, `node:url`). Never add `package.json` runtime dependencies.
- **Dry-run by default**: Every mutating CLI script (`init-pack.mjs`, `set-glsl.mjs`, `shift-programs.mjs`, `create-program.mjs`, `create-option.mjs`, `manage-screens.mjs`, `sync-worlds.mjs`, `sync-dim-options.mjs`, `shift-ids.mjs`, `sync-lang.mjs`) previews changes without touching disk unless `--apply` is explicitly passed.
- **Pack-agnostic**: Never hardcode any specific shaderpack's dimension names, option names, or presets inside JS code; read configuration dynamically from `pack.config.json` (at shaderpack root or `tools/pack.config.json`).
- **License**: Released under the MIT License (`LICENSE`).

## Documentation Map
- `README.md` — Concise entry hub, Quick Start, License & Attribution (Luna5ama's `shadesmith` and `Alpha-Piscium`).
- `.docs/ARCHITECTURE.md` — `wrapper-main` vs `flat` layouts, `pack.config.json`, resolver macros, and read-only compatibility detection (`inspectPackArchitecture`).
- `.docs/DASHBOARD.md` — Live verification server (`dev-server.mjs`), 4 browser workspaces, drag-and-drop Menu Editor, HTTP/SSE API, and runtime guards.
- `.docs/CLI.md` — Complete CLI reference & cookbook for all 13 scripts, value formula generators, and `1`–`3` column Iris screens.
- `.docs/GLSL_SPEC.md` — GLSL specification manager (`set-glsl.mjs`), stage minimum guards, per-program GLSL overrides, and linked-stage `#version` parity.
- `.docs/TRANSLATING.md` — Step-by-step community Translator Guide (browser **Translator** workspace, Overworld patching, `§` colors, `.i`/`.b` subversions, and CLI).
- `.docs/SETUP.md` — `git submodule` / `git subtree` / external clone setup, VS Code initialization, bundled AI agent skills (`--sync-agent-skills`), and safety guards.

## Architecture & Key Files
- `dev-server.mjs` — Live file watcher + offline HTTP/SSE browser dashboard (`http://127.0.0.1:4747`) with 4 workspaces: **Dashboard**, **Menu & Settings** (drag-and-drop **Layout Editor** + **Preview Only** switch + tabbed Screens / Global Setting / Dim Option inspector), **Translator** (Overworld-authoritative missing/format helper + interactive Iris Menu Preview), and **Other Tools** (Programs, GLSL Spec, Dimensions, Block & Entity IDs, Release & Audits + persistent Live Terminal Log).
- `lib/pack-config.mjs` — Shared config loader (`resolvePackConfigPath` checks `--config`, `<pack-root>/pack.config.json`, then `<pack-root>/tools/pack.config.json`), `TOOL_DIR`, program preset resolver, and GLSL templates (supporting both `compatibility` and `core` profiles).
- `lib/glsl-spec.mjs` — OpenGL/GLSL specification capabilities (`.gsh` `>= 150`, `.tcs`/`.tes` `>= 400`, `.csh`/`.comp` `>= 430`) and non-destructive migration auditor (`compatibility -> core` removals, downgrade conflicts, newly reserved keywords, macOS OpenGL 4.1 cap).
- `lib/option-utils.mjs` — Shared discrete value generator (toggle, explicit list, linear range, safe math formula), Iris screen inserter (`cols × 8` cap), `sliders` appender, and `en_US.lang` inserter.
- `validate-pack.mjs` — 7-suite pack validator (`#include`, `#if/#endif`, linked stage `#version` counterpart parity, dimension wrappers, per-dimension options, disjoint block/entity IDs, buffer contracts, `cols × 8` screens + BFS reachability, `en_US.lang` parity/stale keys/color rules, and docs/SVG).

## Safety & Verification Rules
- **Never auto-rewrite developer shader logic** during GLSL migrations — report breaking-change guards (`file:line`) and let the developer migrate code manually.
- **Linked stage `#version` parity**: Individual programs may target any GLSL version independently (respecting `omitVersion` mods like Voxy), provided all linked stages (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) of that program declare the exact same `#version` and profile.
- **UI template escaping**: Inside `dev-server.mjs`'s `renderDashboardHtml()` template literal, double-escape backslashes (`\\`) in client JS regexes/strings and always verify client script syntax with `new Function(scriptText)` after edits.
- **No trailing EOF newlines** on `.md` and `.lang` files.
- **Session skill**: Activate `.agents/skills/shader-toolkit-session/SKILL.md` whenever working on a shaderpack powered by this toolkit.