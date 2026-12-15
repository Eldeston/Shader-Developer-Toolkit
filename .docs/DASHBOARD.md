# Live Verification Server & Browser Dashboard

**Scope**: `dev-server.mjs` watcher, 4 browser workspaces, drag-and-drop Menu Editor, HTTP/SSE endpoints, and runtime guards  
**Related Docs**: [ARCHITECTURE.md](ARCHITECTURE.md) | [MIGRATION.md](MIGRATION.md) | [CLI.md](CLI.md) | [TRANSLATING.md](TRANSLATING.md) | [SETUP.md](SETUP.md)

---

## Contents
- [Launching the Server](#launching-the-server)
- [The 4 Browser Workspaces](#the-4-browser-workspaces)
- [HTTP & SSE Endpoints](#http--sse-endpoints)
- [Performance & Safety Guards](#performance--safety-guards)

## Launching the Server

```powershell
node tools/dev-server.mjs            # Live terminal log + browser dashboard at http://127.0.0.1:4747
node tools/dev-server.mjs --no-http  # Terminal-only watch mode
node tools/dev-server.mjs --no-docs  # Skip .docs/ and SVG checks for faster shader-only scans
node tools/dev-server.mjs --once     # Run one validation scan and exit
```

Options: `--port <N>` (default `4747`), `--host <addr>` (default `127.0.0.1`; non-loopback requires `--allow-remote`), `--debounce <ms>` (default `200`). Press **`Ctrl+C`** in the terminal to stop the server cleanly.

The watcher recursively monitors `shaders/`, `.docs/`, `DOCUMENTATION.md`, `CONTRIBUTION.md`, `pack.config.json`, and `tools/pack.config.json`, debouncing multi-file saves into a single warm-cached validation scan (~150ms typical).

## The 4 Browser Workspaces

All workspaces share a unified `--page-max: 1460px` adaptive light/dark layout with zero horizontal jitter, inline `? Guide` doc links, a built-in **Offline Docs Reader** (`? Docs` button in the header), and an interactive **Architecture Mode** pill (`SDV Architecture` vs `General Tools Only`):

1. **Dashboard**
   - Conditional **Setup & Compatibility Banner** (hidden automatically on initialized compatible packs; offers one-click scaffolding on empty folders, config initialization on existing packs, or non-destructive compatibility notices on non-SDV architectures with direct links to [MIGRATION.md](MIGRATION.md)).
   - 3-card KPI summary strip: **Pack Health**, **Pipeline & Menus**, and **Translation Summary** (clickable per-locale progress rows).
   - Searchable diagnostics feed (`/` shortcut) with per-validator tags (`pack:*`, `glslang:*`, `gl-driver:*`), explicit `file:line` location badges, and per-card **`▶ Run`** buttons to run any single validator on demand; **Advanced Scan Controls** drawer (aligned to `--page-max`, Suites 1–9 in order with `[SDV]` badges on Suites 2–3, `All`/`None` toggles, per-suite `▶` run buttons, live **GLSL backend selector** `Auto (glslang → GPU driver)` / `glslangValidator` / `GPU OpenGL Driver (glCompileShader)`, non-blocking parallel/WGL compilation with content-hash caching + reverse include graph, live `--glsl-matrix` / `--glsl-all-worlds` toggles, rolling `validator.log` retention `0..500`, optional safe auto-fix), **Live Scan History**, and an inline **Validator Log File** viewer (`tools/.logs/validator.log`). Native GLSL compiler checks (Suite 8) are **enabled by default** in an independent async lane (pass `--no-glsl-compile` or uncheck Suite 8 to skip).
2. **Menu & Options**
   - Spacious visual designer with a pixel-locked **`Layout Editor` | `Preview Only`** mode toggle (zero vertical jump when swapping modes; both modes share identical `54px` cell heights and preview unsaved layout drafts live):
     - **Layout Editor**: Always-draggable `.mb-card` cards with grab handles (`⋮⋮`), kind tags (`SCREEN`, `SLIDER`, `TOGGLE`, `OPTION`, `PROFILE`, `EMPTY`), **Swap slots** / **Insert & shift** drag modes, `1`–`3` column selector (`screen.<ID>.columns`), translated/raw-ID toggle, dedicated **`Open →`** / double-click navigation on screens, and comfortable `×` remove buttons.
     - **Preview Only**: Pure interactive Iris Menu Preview (working sliders, clickable toggles, profile cycling, clickable `[Screen]` navigation, and `Reset Preview Values`).
   - Tabbed right inspector (**Screens** | **Edit Option** | **Global Option** | **Dim Option `[SDV]`**) with clear read-only micro-labels, consistent `Preview (Dry Run)` / `Apply Changes` buttons, and a reusable **Live Minecraft `§` Color Text Editor** (all 16 Minecraft colors `§0`–`§f` + 5 formats `§l`/`§o`/`§n`/`§m`/`§k` rendered live directly on the text as you type, a focus-revealed bottom `§` chip toolbar with live `§` balance pill, and natural `Enter` multi-line editing saved canonically as `\n\` continuation lines in `.lang` files). Automatically syncs `Parent Screen` and `Global Option → Target Screen` to the active screen; **Dim Option `[SDV]`** is hidden by default on non-SDV shaderpacks.
3. **Translator**
   - Side-by-side localization workspace with **Screen Groups** sidebar, exact **Key Family Focus**, Overworld-authoritative dimension patching (`Hide cloned dim keys` + `Patch All Dims`), clearly separated **English Source (Read-Only)** vs **Translation (Editable)** columns using the same **Live Minecraft `§` Color Text Editor** for all `.comment` tooltips, and interactive **Iris Menu Preview** (Amber = EN fallback, Red = `§` color error, `✎` jump-to-family). See [TRANSLATING.md](TRANSLATING.md).
4. **Tools**
   - Organized into two clear groups:
     - **General** *(always available on any Iris pack)*: **GLSL Spec** (pack-wide migration auditor + per-program `--pin` / `--min` / `--clear` override manager), **Block & Entity IDs**, and **Release & Audits**.
     - **SDV Architecture** *(shown automatically for `wrapper-main` packs; hidden by default on non-SDV packs with a `Show SDV Tools anyway` opt-in toggle and direct `? Migration` link)*: **Programs** (with live GLSL spec badge & stage locking) and **Dimensions**.
   - Paired with a persistent **Live Terminal Log** (`All` / `Tools` / `Scans` filters, SSE streaming).

## HTTP & SSE Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/` | `GET` | Offline single-file HTML/CSS/JS dashboard |
| `/events` | `GET` | Server-Sent Events stream (`event: scan` and `event: log`) |
| `/api/status` | `GET` | Latest validation report, scan config, and history |
| `/api/pack-setup` | `GET` | Read-only `inspectPackArchitecture()` status and warnings |
| `/api/glsl-info` | `GET` | Active GLSL spec, allowed/blocked stages, and `stageOverrides` |
| `/api/option-detail?name=...` | `GET` | Declaration, default, values, slider state, profile refs, and `en_US.lang` metadata for any option |
| `/api/scan` | `POST` | Trigger an immediate re-scan (optionally `{ "onlyCheck": "<suiteId>" }` to run a single validator in place) |
| `/api/scan-config` | `POST` | Update `paused`, `autoFixOnSave`, `glslBackend`, `glslMatrix`, `glslAllWorlds`, `validatorLogMax`, or `disabledChecks[]` |
| `/api/autofix` | `POST` | Run safe auto-fixes (EOF trailing newlines) |
| `/api/run` | `POST` | Execute an allowlisted `*.mjs` script via `execFile` (no shell, mutex-locked) |
| `/api/logs` / `/api/logs/clear` | `GET`/`POST` | Fetch or clear persistent terminal log entries |
| `/api/validator-log` | `GET` | Read the rolling plain-text `validator.log` file, path, and retention status |
| `/api/docs[?file=...]` | `GET` | List available toolkit guides or read an allowlisted Markdown guide for the built-in offline Docs reader |
| `/api/lang/list` | `GET` | Locale coverage table, format versions, missing/stale `en_US.lang` keys |
| `/api/lang/entries?locale=...` | `GET` | Grouped key entries, `§` validation, and Overworld sync divergence |
| `/api/lang/menu-schema` | `GET` | Live Iris screens, columns, profiles, sliders, defaults, and value lists |
| `/api/lang/save` | `POST` | Save translation edits with Overworld lock, `mtimeMs` conflict check, and `.i`/`.b` stamping |

## Performance & Safety Guards

- **Warm file cache**: `dev-server.mjs` caches file contents keyed by `mtimeMs`/`size` across scans; `validate-pack.mjs` walks `shaders/` once per scan and reuses an in-memory `existsCache`.
- **Single-command mutex**: `/api/run` rejects overlapping tool invocations (`activeToolCmd` lock) so rapid clicks cannot race on `shaders.properties` or `world*/`.
- **Strict allowlist & no shell**: `/api/run` invokes Node directly (`execFile`, never `exec`/shell) strictly against scripts inside `TOOL_DIR` listed in `ALLOWED_TOOLS`.
- **Loopback binding**: Binds exclusively to `127.0.0.1` unless `--allow-remote` is explicitly passed.
- **External edit conflict check**: `/api/lang/save` compares disk `mtimeMs` before writing so external text-editor changes are never silently clobbered.