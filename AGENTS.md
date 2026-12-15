# Shader Developer Toolkit — Agent Rules

## Scope & Philosophy
- This repository is the **zero-dependency, pack-agnostic Node.js toolkit** for building, validating, translating, and packaging Iris shaderpacks (supporting both multi-dimension `wrapper-main` and `flat` layouts).
- **Zero external dependencies**: Use Node.js built-in modules only (`node:fs`, `node:path`, `node:http`, `node:child_process`, `node:url`). Never add `package.json` runtime dependencies.
- **Dry-run by default**: Mutating pack, GLSL, menu (including `edit-option.mjs`), dimension, ID, and localization scripts preview changes without touching disk unless `--apply` is explicitly passed. `package-release.mjs` uses its documented `--dry-run` and `--release` modes.
- **Pack-agnostic**: Never hardcode any specific shaderpack's dimension names, option names, or presets inside JS code; read configuration dynamically from `pack.config.json` (at shaderpack root or `tools/pack.config.json`).
- **Use toolkit scripts when applicable**: For supported structural operations in consumer packs, prefer an existing toolkit script over manual edits; review its dry-run before applying changes.
- **License**: Released under the MIT License (`LICENSE`).
- **Versioning (`TOOLKIT_VERSION` in `lib/pack-config.mjs`, currently `1.0.1`)**:
  - Bump **patch** (`1.0.x`, e.g. `1.0.1`) whenever Super Duper Vanilla's pipeline/architecture changes or toolkit features/fixes land.
  - Bump **minor** (`1.x.0`, e.g. `1.1.0`) whenever **Iris's** architecture, pipeline stages, or `shaders.properties` / menu spec changes.
  - Keep `TOOLKIT_VERSION` in `lib/pack-config.mjs` and the version header in `README.md` in sync.

## Documentation Map
- `README.md` — Entry point, Quick Start, license, and attribution.
- `.docs/ARCHITECTURE.md`, `MIGRATION.md`, `DASHBOARD.md`, `CLI.md` — Pack layouts, SDV migration, server, and command workflows.
- `.docs/GLSL_SPEC.md`, `TRANSLATING.md`, `SETUP.md` — GLSL migration, localization, and toolkit installation/skills.

## Architecture
- `dev-server.mjs` watches pack files and serves the local dashboard. CLI modules live in `pack/`, `pipeline/`, `menus/`, `dimensions/`, and `localization/`; shared helpers live in `lib/`. See `.docs/` for implementation details.

## Safety & Verification Rules
- **Never auto-rewrite developer shader logic** during GLSL migrations — report breaking-change guards (`file:line`) and let the developer migrate code manually.
- **Linked stage `#version` parity**: Individual programs may target any GLSL version independently (respecting `omitVersion` mods like Voxy), provided all linked stages (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) of that program declare the exact same `#version` and profile.
- **UI template escaping**: Inside `dev-server.mjs`'s `renderDashboardHtml()` template literal, double-escape backslashes (`\\`) in client JS regexes/strings and always verify client script syntax with `new Function(scriptText)` after edits.
- **No trailing EOF newlines** on `.md` and `.lang` files.
- **Session skill**: Use `.agents/skills/shader-toolkit-session/SKILL.md` for toolkit development or consumer packs without a host-specific session skill. When the host has its own instructions, they govern pack workflow; this file governs toolkit usage.