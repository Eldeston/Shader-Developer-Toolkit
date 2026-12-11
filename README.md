# Shader Dev & Community Toolkit (`tools/`)

Zero-dependency, **pack-agnostic Node.js** toolkit for building, validating, translating, and packaging Iris shaderpacks — originally built around Super Duper Vanilla's multi-dimension `wrapper-main` architecture and completely standalone for brand-new or existing shaderpacks (configured via [`tools/pack.config.json`](pack.config.json)). Run directly from the repository root with no external packages or AI agent required.

## Macro-Powered Shaderpack Architecture

This toolkit is built around a **macro-driven, compile-time shaderpack layout** (`layout: "wrapper-main"`). Developers scaffold the base skeleton once (`node tools/init-pack.mjs --scaffold --layout wrapper-main --name "My Shader" --apply`) and immediately gain compile-time macros across every pass and dimension:

```text
shaders/
├── dimension.properties           # Maps world0, world-1, ..., world999 (*) -> Minecraft dimension IDs
├── shaders.properties             # Profiles, 2x8 Iris screens, sliders, composite enable toggles
├── block.properties               # Disjoint iPBR block IDs (<= 32767)
├── entity.properties              # Disjoint iPBR entity IDs (20000+)
├── lang/en_US.lang                # Authoritative localization & tooltips (format vX.Y.Z)
├── lib/
│   ├── settings.glsl              # Global #define / const shader options
│   ├── utility/common.glsl        # Shared math helpers + MACRO_CONCAT
│   └── dimension/worldResolver.glsl  # Maps unprefixed WORLD_<OPT> -> W_SYM(_<OPT>) -> WORLD<tag>_<OPT>
├── main/                          # Shared GLSL implementations (#ifdef VERTEX / #ifdef FRAGMENT)
│   ├── gbuffers/                  # Terrain/entity/water/hand passes (receive #define GBUFFERS + sub-macro)
│   ├── shadow/                    # Shadow passes (receive #define SHADOW)
│   ├── modded/                    # Optional mod passes (DH_*, VOXY_*, CLRWL_*, PHYSICS_*)
│   └── composite*.glsl / final.glsl  # Fullscreen passes (receive integer #define COMPOSITE N / DEFERRED N)
└── world0/ ... world999/          # Thin per-dimension stage wrappers (.vsh/.fsh/.glsl) + world.glsl
```

**How the macro layers fit together during development:**
1. **Program-property macros**: Each wrapper (`world*/<pass>.<ext>`) defines stage & pass identity macros (`VERTEX`/`FRAGMENT`, `GBUFFERS`/`SHADOW`, integer `DEFERRED N`/`COMPOSITE N`, or curated mod flags) before including `/main/<pass>.glsl`, letting shared helpers branch at compile time with zero runtime overhead.
2. **Per-dimension option resolver**: Each `world*/world.glsl` defines `WORLD_ID`, `WORLD_PREFIX` (`WORLD0`, `WORLDn1`, `WORLD999`, ...), and prefixed options (`WORLD0_SKYBOX`, `WORLD0_FOG_TOTAL_DI`, ...). Immediately afterward, `/lib/dimension/worldResolver.glsl` maps them to unprefixed macros (`WORLD_SKYBOX`, `WORLD_FOG_TOTAL_DI`) via `W_SYM(_SUFFIX)`. Shared GLSL under `main/` and `lib/` only ever reads `WORLD_*`, so adding a dimension (`sync-worlds.mjs --add-dimension`) or a new per-dimension option (`sync-dim-options.mjs --add-option`) requires zero copy-paste logic in shared shaders.
3. **Synchronized settings & menus**: `create-option.mjs` (global) and `sync-dim-options.mjs --add-option` (per-dimension + resolver) generate discrete value lists from toggles, explicit lists, linear ranges (`--start`/`--end`/`--step`), or safe mathematical formulas (`--formula "pow(2, i)" --count 7`) and keep GLSL, `shaders.properties` (`screen.*` `<= 2×8` + `sliders`), and `en_US.lang` atomically aligned.

## Developer Workflow Guide

Every mutating tool runs in **dry-run mode by default** — review its planned changes first, then re-run with `--apply` (or run directly from the browser dashboard's **Menu & Settings** and **Other Tools** workspaces). If an applied change looks unfavorable, roll back cleanly via Git (`git restore .` / `git clean -fd`).

### 1. Start a Session
Open a terminal at the repo root and launch the live watcher so every save is verified automatically:
```powershell
node tools/dev-server.mjs            # live terminal log + browser dashboard at http://127.0.0.1:4747
node tools/dev-server.mjs --no-http  # terminal-only watch mode (add --no-docs for shader-only scans)
```
The dashboard is organized into four coherent workspaces: **Dashboard** (Pack Health, Pipeline & Menus, Translation Summary, live diagnostics, and scan history), **Menu & Settings** (spacious **Layout Editor** with drag-and-drop cards, Swap/Insert drag modes, `1`–`3` columns via `screen.<ID>.columns`, translated/raw-ID toggle, and a **Preview Only** mode for pure interactive Iris menu testing alongside a tabbed **Screens / Global Setting / Dim Option** inspector), **Translator** (side-by-side localization helper for missing translations and `§` format checks with Overworld-authoritative dimension patching and full interactive **Iris Menu Preview**), and **Other Tools** (dry-run/apply tools for Programs, **GLSL Spec** upgrade/guard audits, Dimensions, Block & Entity IDs, and Release & Audits, paired with a persistent Live Terminal Log). Press **`Ctrl+C`** in that terminal when you're done to stop the server cleanly.

### 2. Add, Shift, or Mirror Shader Programs
- **Insert or shift numbered passes** (`composite`, `deferred`, `prepare`, `begin`, `setup`, `shadowcomp`):
  ```powershell
  node tools/shift-programs.mjs --stage composite --at 4 --count 2 --create   # preview
  node tools/shift-programs.mjs --stage composite --at 4 --count 2 --create --apply
  ```
- **Scaffold any vanilla, compute, or modded program** (`--kind gbuffer|deferred|shadow|compute|custom`; check `node tools/create-program.mjs --list-presets` first):
  - Numbered deferred/composite stages automatically emit integer pass defines (`#define COMPOSITE 15`, `#define DEFERRED 1`); gbuffer/shadow passes emit `GBUFFERS`/`SHADOW` or curated mod properties (`DH_GBUFFERS`, `VOXY_GBUFFERS`, `CLRWL_GBUFFERS`, `PHYSICS_GBUFFERS`). Extra properties accept bare flags or `KEY=VALUE` pairs.
  ```powershell
  node tools/create-program.mjs mymod_pass --kind gbuffer --subdir modded/mymod --define WATER,STAGE=2 --apply
  ```
- **Prototype in one world, then promote everywhere**: Create/edit a program in one `world*/` folder, then run `node tools/sync-worlds.mjs --promote <name> --apply` (or `--mirror --apply`) to extract `shaders/main/<name>.glsl` and mirror wrappers across all dimension folders.

### 3. Add, Move, or Delete Dimensions
- **Convention**: Underground/nether-like modded dimensions prefer negative IDs (`world-5`, `WORLDn5`, `DIMn5`); overworld/sky dimensions use positive IDs (`world2`, `WORLD2`, `DIM2`).
- **Promote an already-mapped dimension** (e.g. detaching Undergarden from `world-1`):
  ```powershell
  node tools/sync-worlds.mjs --add-dimension world-5 --id -5 --prefix WORLDn5 --name "Undergarden" --dim-ids "undergarden:undergarden" --from world-1 --move-dim-ids --apply
  ```
- **Move / renumber** (`--move-dimension world2 --to world-5 --apply`) or **delete** (`--delete-dimension world-5 --reassign-dim-ids world-1 --apply`). Collisions on folders, `WORLD_ID`, `WORLD_PREFIX`, `dimension.properties`, `shaders.properties`, or `en_US.lang` — and protected `world0`/`world999` — are blocked automatically.
- **Menu layout rules**: Iris defaults to **2 columns** (switching automatically to **3 columns** if a screen exceeds 18 items without an explicit `.columns` override) and supports explicit `1`–`3` column layouts via `screen.columns = N` / `screen.<ID>.columns = N` (up to `cols × 8` slots, e.g. `2×8 = 16` or `3×8 = 24`, so menus stay clean without overflowing). In `screen.CONFIGURATION`, keep `[DIM999]` (Wildcard) and `[BLOCK_LIGHT_COLOR]` pinned on the final row, separated from the main dimension buttons by `<empty> <empty>` (maintained automatically by `sync-worlds.mjs` and checked by `validate-pack.mjs`).
- Review any `en_US.lang` `[NOTE]` reminders printed by the tool (e.g. removing old dimension mentions from `screen.DIMn1.comment`) and verify parity with `node tools/sync-dim-options.mjs --audit`.

### 4. Add, Shift, or Delete Block / Entity IDs (`iPBR`)
1. Find an open slot first: `node tools/shift-ids.mjs --find-gap 12500..12599 --count 1` *(skips IDs used in either `block.properties` or `entity.properties`; add `--type entity` for entities)*.
2. Insert in-between (shifts higher IDs atomically in `.properties` and GLSL, staying `<= 32767` and blocking cross-file `block`/`entity` clashes, duplicate entries, and `#tag`s inside complex `12600..13399` IDs):
   ```powershell
   node tools/shift-ids.mjs --at 12505 --count 1 --to 12599 --create "minecraft:copper_bulb" --comment "Copper bulb" --apply
   ```
3. Delete an unused ID safely: `node tools/shift-ids.mjs --delete 12521` *(blocks automatically if any GLSL shader still references it unless `--force` is passed)*.
4. Always inspect any `[RANGE-CHECK]` warnings (inequality boundaries like `id <= 10800` in GLSL) and update `.docs/IPBR.md` when IDs move.

### 5. Translate & Maintain Localizations (`shaders/lang/`)
See the dedicated **[Translator Guide](#translator-guide-how-to-use-the-tool)** section below for a step-by-step walkthrough of the browser **Translator** workspace, Overworld-authoritative dimension patching, Minecraft `§` color-tag rules, format subversions (`.i` / `.b`), and the offline `sync-lang.mjs` CLI workflow.

### 6. Pre-Commit, Docs Sync, & Release
1. Run `node tools/validate-pack.mjs` and confirm **0 errors** (verifies `#include`, `#if/#endif` balance, no `#elif` in `.properties`, no `#ifdef WORLD_<FLAG>`, no prefixed `WORLD*` in shared GLSL, `gbuffers_line` core profile, wrapper parity, dimension options, cross-file block/entity ID uniqueness, buffer contracts, `<= 2×8` menu screens + BFS reachability + `CONFIGURATION` footer, `en_US.lang` parity/stale keys/color tags, and `.docs/` links/SVG).
2. Test in-game in Iris across affected profiles, settings, and dimensions (see [CONTRIBUTION.md](../CONTRIBUTION.md)).
3. Update affected docs under `.docs/`, `DOCUMENTATION.md`, and `shaders/lang/en_US.lang` (no trailing EOF newlines).
4. Package a clean release `.zip` (optionally renaming the output archive with `--name` / `--version` / `--no-version`):
   ```powershell
   node tools/package-release.mjs --dry-run --release
   node tools/package-release.mjs --release [--name "Custom Pack Name"] [--version v1.4.0]
   ```

## Translator Guide: How to Use the Tool

You do **not** need to know GLSL or edit shader code to translate a shaderpack with this toolkit. Only [Node.js](https://nodejs.org/) (v18+) is required — zero packages to install, and everything runs locally in your browser.

### Step 1 — Launch the Translator Workspace
1. Open a terminal in the shaderpack folder and run:
   ```powershell
   node tools/dev-server.mjs
   ```
2. Open **`http://127.0.0.1:4747`** in your browser and click the **Translator** tab in the top navigation bar.
3. Expand **Locale Overview & Batch Tools** at the top to see every existing language's completion %, missing count, obsolete keys, and `§` color-tag errors.
4. Pick your language from the **Locale** dropdown — or click **`+ New Locale`** and enter a Minecraft locale code (such as `es_ES`, `fr_FR`, `de_DE`, `ja_JP`, `pt_BR`, `zh_CN`).

### Step 2 — Navigate & Focus on What Needs Translating
- **Screen Groups (left sidebar)**: Keys are grouped by the exact Iris shader menu screen they appear on. Badges flag which screens still have missing keys (amber) or `§` color errors (red).
- **Quick Filters**: Use the filter dropdown above the table to show only **Missing**, **Color issues**, **Same as EN**, or **Unsaved edits**, or press **`/`** to search by key, English text, or translation.
- **Key Family Focus**: Click any option or screen key name in the editor to isolate its full family (the option's display label, tooltip `.comment`, and all `value.*` labels together) without scrolling through unrelated entries.

### Step 3 — Translate Dimension Settings Once (Overworld-Authoritative)
Every dimension in the pack shares the same per-dimension options (fog, sky, lighting, clouds, etc.). Instead of translating the same 59 options 8 times:
1. Keep **`Hide cloned dim keys`** checked *(enabled by default)*.
2. Translate all per-dimension options **once** under **Overworld (`DIM0`)**.
3. Translate only the **name and description** of each other dimension (`screen.DIMn1`, `screen.DIM1`, `screen.DIMn5`, etc.).
4. Click **`Patch All Dims`** — the tool automatically copies your Overworld translations across every other dimension, adapting dimension names where appropriate while keeping each dimension's own name & description untouched.
   - *Tip*: If you uncheck `Hide cloned dim keys`, non-Overworld dimension options appear locked (`🔒`) with badges showing whether they match Overworld or need patching.

### Step 4 — Keep Minecraft `§` Color Codes Intact
Tooltips in `en_US.lang` use Minecraft color codes (such as `§a` green, `§e` yellow, `§c` red for performance notes, `§b` aqua for important requirements, and `§d` magenta for experimental/debug notices) closed by **`§r`**.
- Keep the **same `§` color codes and matching `§r` resets** in your translated tooltip — only translate the words inside them.
- The editor displays a live colored preview and immediately highlights unbalanced or mismatched `§` tags in red before you save.

### Step 5 — Verify in the Interactive Iris Menu Preview
1. Click **`Iris Menu Preview`** in the Translator header bar to inspect your translation inside an interactive replica of Iris's shader settings menu.
2. Click `[Screen]` buttons to browse sub-menus, drag sliders, toggle options, and hover over any button to read its tooltip line-by-line in the fixed box below.
3. Highlight colors make leftover issues effortless to spot:
   - **Amber**: Missing key (currently falling back to `en_US.lang`, just like Iris does in-game).
   - **Red**: `§` color-tag mismatch or unbalanced reset tag.
4. Click the **`✎`** button next to any option or `[Screen]` button to jump straight back to that exact item's key family in the Key Editor.

### Step 6 — Save & Understand Format Subversions
Click **`Save Edits`** whenever you're ready (the server guards against overwriting if the `.lang` file was edited externally on disk). The toolkit automatically keeps the header `## Language format vX.Y.Z` accurate:
- **`vX.Y.Z`** (clean): 100% of `en_US.lang` keys are translated and all `§` color tags match.
- **`vX.Y.Z.b`** (formatting bugs): 100% of keys are present, but one or more `§` color/formatting issues still need fixing.
- **`vX.Y.Z.i`** (incomplete): File was synced/upgraded to the latest `en_US.lang` schema (obsolete keys cleaned), but untranslated keys remain.

### Optional: Translator CLI & Offline Workflow (`tools/sync-lang.mjs`)
If you prefer working in a text editor or syncing batches from the terminal:
```powershell
node tools/sync-lang.mjs --status                                            # overview of all locales
node tools/sync-lang.mjs --init es_ES --apply                                # scaffold a new language
node tools/sync-lang.mjs --sync zh_CN --apply                                # add new keys & clean obsolete keys (stamps .i/.b/clean)
node tools/sync-lang.mjs --sync-dims zh_CN --apply                           # copy Overworld (DIM0) translations to all other dims
node tools/sync-lang.mjs --sync zh_CN --export-missing missing.lang --apply  # export only missing keys for offline translation
node tools/sync-lang.mjs --merge missing.lang --into zh_CN --apply           # merge translated file back in
node tools/sync-lang.mjs --check zh_CN --list-missing --list-obsolete        # final QA check (aim for 0 missing, 0 color errors)
```
When your locale shows **0 missing keys, 0 color errors, and a clean `vX.Y.Z` format**, add your name to [TRANSLATORS.md](../TRANSLATORS.md) and open a pull request.

## Quick Commands

| Task | Command |
|---|---|
| **Start live verification & watch server** (auto-scans on save + live web dashboard at `http://127.0.0.1:4747`) | `node tools/dev-server.mjs` *(options: `--port 4747`, `--no-docs`, `--no-http`, `--once`)* |
| **Initialize `pack.config.json` or scaffold a brand-new shaderpack** (`wrapper-main` or `flat`) | `node tools/init-pack.mjs [--scaffold --layout wrapper-main --name "My Shader"]` *(add `--apply`)* |
| Validate entire shaderpack, `#if/#endif`, IDs, `en_US.lang`, & docs | `node tools/validate-pack.mjs` *(options: `--no-docs`, `--docs-only`, `--json`)* |
| **Insert 2 passes at beginning** (shifts `composite..14` → `composite2..16`) | `node tools/shift-programs.mjs --stage composite --at 0 --count 2 --create` *(add `--apply`)* |
| **Insert 2 passes in middle** (shifts `composite4..14` → `composite6..16`) | `node tools/shift-programs.mjs --stage composite --at 4 --count 2 --create` *(add `--apply`)* |
| **Append 2 passes at end** (`composite15`, `composite16`) | `node tools/shift-programs.mjs --stage composite --at end --count 2 --create` *(add `--apply`)* |
| **Shift a range backward** (close a gap, e.g. `composite6..14` → `composite5..13`) | `node tools/shift-programs.mjs --stage composite --from 6 --by -1` *(add `--apply`)* |
| **Audit / upgrade pack GLSL specification** (reports `compatibility→core` breaks, reserved keywords, downgrade conflicts, & macOS 410 cap; never rewrites logic) | `node tools/set-glsl.mjs --status` / `--to "430 compatibility" [--update-headers]` *(add `--apply`; `--force` if breaking guards fire)* |
| **Create any vanilla, compute, or modded program** (limited to active GLSL spec; `--kind gbuffer\|deferred\|shadow\|compute\|custom`) | `node tools/create-program.mjs <name> [--kind gbuffer\|deferred\|shadow] [--preset <p>] [--stages vsh,fsh\|glsl\|csh\|json] [--define P1,P2=N] [--no-version] [--root] [--subdir modded/foo]` *(add `--apply`)* |
| **Create a niche custom-mod shader on the fly** (no config edit needed) | `node tools/create-program.mjs mymod_pass --subdir modded/mymod --stages glsl --no-version --define MY_MOD --entry "void myMod_emit(inout vec4 c)" --rendertargets 0,1,2,3` *(add `--apply`)* |
| **Promote & mirror** a new program from one dimension folder → `main/` + all worlds | `node tools/sync-worlds.mjs --promote <programName>` *(or `--mirror` for auto-detect; add `--apply`)* |
| **Create new dimension support** (or promote an existing mapped dim like Undergarden) | `node tools/sync-worlds.mjs --add-dimension world-5 --id -5 --prefix WORLDn5 --name "Undergarden" --dim-ids "undergarden:undergarden" --from world-1 --move-dim-ids` *(add `--apply`)* |
| **Move / renumber a dimension** (updates folder, `world.glsl`, props, lang; blocks collisions) | `node tools/sync-worlds.mjs --move-dimension world2 --to world-5` *(add `--apply`)* |
| **Delete a dimension** (blocks `world0`/`world999` unless `--force`; optional ID reassignment) | `node tools/sync-worlds.mjs --delete-dimension world-5 --reassign-dim-ids world-1` *(add `--apply`)* |
| **Inspect / find gaps in `block.properties` or `entity.properties`** | `node tools/shift-ids.mjs --list --range 12500..12530` / `--find-gap 12500..12530 --count 2` *(add `--type entity` for entities)* |
| **Shift, insert, or delete a block/entity ID** (+ atomic GLSL rewrite & deletion guard) | `node tools/shift-ids.mjs --at 12505 --count 1 --to 12599 --create "minecraft:copper_bulb"` / `--delete 12521` *(add `--apply`)* |
| Check / sync wrapper parity across all `world*/` folders (incl. mod wrappers) | `node tools/sync-worlds.mjs --check` / `--apply` |
| **Create a global setting** (`settings.glsl` + `shaders.properties` screen/slider + `en_US.lang`; supports toggle, `--values`, `--start/--end/--step`, or `--formula`) | `node tools/create-option.mjs MY_OPT --screen POST --start 0.00 --end 1.00 --step 0.05 --default 0.50 --slider --label "My opt"` *(add `--apply`)* |
| **Create a per-dimension world option + resolver** (`worldResolver.glsl` + all `world.glsl` + `DIM*_<SUB>` screens/sliders + `en_US.lang`) | `node tools/sync-dim-options.mjs --add-option MY_OPT --subscreen BASIC --formula "pow(2, i)" --count 6 --default 1 --slider` *(add `--apply`)* |
| **Create, edit, reorganize, or delete Iris menu screens** (`<= 2×8` cap + `en_US.lang` sync) | `node tools/manage-screens.mjs --create MY_SCREEN --parent ROOT --label "My Screen"` / `--edit ...` / `--move-item ...` / `--delete ...` *(add `--apply`)* |
| Audit all per-dimension options across GLSL/props/lang (auto-discovers worlds) | `node tools/sync-dim-options.mjs --audit` |
| **Translator status & QA check** (coverage, format version, missing/obsolete keys, `§` color tags) | `node tools/sync-lang.mjs --status` / `--check <locale\|all> --list-missing` |
| **Scaffold / sync / export-merge a translation** (non-destructive; keeps existing translations) | `node tools/sync-lang.mjs --init <ll_CC>` / `--sync <locale>` / `--merge <file> --into <locale>` *(add `--apply`)* |
| **Clone / patch per-dimension translations** (`DIM0` Overworld authoritative → all dims) | `node tools/sync-lang.mjs --sync-dims <locale\|all> [--from DIM0]` *(add `--apply`)* |
| Dry-run / build release `.zip` (optional custom name & version) | `node tools/package-release.mjs --dry-run` / `--release [--name "My Pack"] [--version v1.4.0]` |

## Live Verification Server (`tools/dev-server.mjs`)

Run `node tools/dev-server.mjs` in a terminal while editing shaders or docs:

- **Active Watcher**: Recursively watches `shaders/`, `.docs/`, `DOCUMENTATION.md`, `CONTRIBUTION.md`, and `tools/pack.config.json` with a 200ms debounce so multi-file edits (like `shift-programs.mjs --apply`) trigger a single clean scan.
- **Full Verification on Every Save**: Re-runs all 7 validation suites in-process (`#include` + `.json` includes + GLSL `#if/#endif` balance, dimension wrapper parity + `dimension.properties`, per-dimension options, block/entity ID safety, pipeline/buffer contracts, `en_US.lang` parity + color tags, and docs/SVG).
- **Live Offline Dashboard Across 4 Workspaces**: Open `http://127.0.0.1:4747` for real-time SSE diagnostics (`/events`) across **Dashboard**, **Menu & Settings** (spacious Iris Menu Preview + Screens / Global Setting / Dim Option forms), **Translator** (`GET /api/lang/list`, `GET /api/lang/entries`, `POST /api/lang/save`), and **Other Tools** (`POST /api/run`, allowlisted to `tools/*.mjs`, no shell, plus persistent Live Terminal Log). Pass `--no-http` for pure terminal watch mode or `--no-docs` for shader-only scans.

## Extending or Shipping Standalone for Any Iris Shaderpack

This entire `tools/` folder has **zero external dependencies** and ships with its own pack-agnostic [`AGENTS.md`](AGENTS.md), bundled skill ([`.agents/skills/shader-toolkit-session/SKILL.md`](.agents/skills/shader-toolkit-session/SKILL.md)), and [`.gitignore`](.gitignore) (ignoring per-pack `pack.config.json` while keeping `AGENTS.md` and `.agents/` tracked!).

### Separating Into Its Own GitHub Repository (VS Code or CLI)

> [!WARNING]
> Do **not** click **Initialize Repository** on `tools/` while it is still inside an existing shaderpack Git repository (such as `Super-Duper-Vanilla/tools/`). That creates a nested `.git` folder inside an already-tracked repository and causes Git conflicts. Copy it to a standalone folder first!

1. **Copy `tools/` to its own folder outside your shaderpack** (e.g. `Projects/shader-dev-toolkit/`), and delete the pack-specific `pack.config.json` from that standalone copy (keep `.gitignore`, `AGENTS.md`, `.agents/`, `README.md`, `lib/`, and all `*.mjs` files).
2. **Initialize & publish in VS Code** (or terminal):
   - Open `shader-dev-toolkit/` directly in VS Code → open the **Source Control** panel → click **Initialize Repository** → stage & commit all files → click **Publish Branch** to push to GitHub (`AGENTS.md` and `.agents/skills/` are tracked cleanly — no `.gitignore` needed!).
   - *(Alternative CLI preserving commit history from an existing pack)*:
     ```powershell
     git subtree split --prefix=tools -b toolkit-only
     ```
3. **Pull the standalone toolkit into any shaderpack**:
   - **Option A — `git submodule` (best for syncing toolkit + agent rules/skills across multiple packs)**:
     ```powershell
     # Inside any shaderpack repo (if replacing an old tracked tools/ folder, back up pack.config.json first and remove tools/):
     git submodule add https://github.com/<you>/shader-dev-toolkit.git tools
     git submodule update --remote tools   # pull future toolkit updates
     ```
     - Contributors clone with `git clone --recurse-submodules <pack-url>`.
     - `tools/init-pack.mjs` automatically detects `tools/.git` and writes the shaderpack's config to **`pack.config.json` at the shaderpack root**, keeping the `tools/` submodule 100% clean.
   - **Option B — `git subtree` (best for community translators & GitHub ZIP downloads — no submodule flags needed)**:
     ```powershell
     git subtree add --prefix=tools https://github.com/<you>/shader-dev-toolkit.git main --squash
     git subtree pull --prefix=tools https://github.com/<you>/shader-dev-toolkit.git main --squash
     ```
   - **Option C — Run externally with zero Git coupling**:
     Clone `shader-dev-toolkit` once anywhere and invoke it from inside any shaderpack folder:
     ```powershell
     node ..\shader-dev-toolkit\dev-server.mjs
     ```
     All scripts resolve paths via `TOOL_DIR` (`import.meta.url`) and automatically read `<shaderpack>/pack.config.json` (falling back to `<shaderpack>/tools/pack.config.json`).

### Bootstrapping a Shaderpack & Installing Agent Skills
From the root of any fresh or existing Iris shaderpack:
```powershell
# Existing pack: auto-detect layout & write pack.config.json (plus optional agent skills)
node tools/init-pack.mjs --sync-agent-skills --apply

# Brand-new pack: scaffold a complete validator-passing multi-dimension skeleton
node tools/init-pack.mjs --scaffold --layout wrapper-main --name "My Shader" --sync-agent-skills --apply
```
- **`--sync-agent-skills`** copies the toolkit's bundled `tools/.agents/skills/shader-toolkit-session/SKILL.md` into the shaderpack's `.agents/skills/` folder so AI coding assistants immediately inherit the toolkit workflow. When opening the standalone toolkit repo directly in VS Code / Antigravity, `AGENTS.md` and `.agents/skills/` are picked up automatically with zero setup.
- **`pack.config.json` lookup order**: `--config <path>` → `<shaderpack>/pack.config.json` (submodule-clean) → `<shaderpack>/tools/pack.config.json` (subtree/bundled default).
- **`layout`**: `"wrapper-main"` (SDV style: `world*/<pass>.<ext>` wrapping `main/<pass>.glsl`) or `"flat"` (standard Iris packs with shaders directly in `shaders/` or `shaders/world*/`).
- **`glslVersion`**: Any GLSL version/profile (`"330 compatibility"`, `"430 compatibility"`, `"460 core"`, etc.), also overridable per program with `--glsl "..."`.
- **`programPresets` + `extraWrapperExts`**: Data-driven mod/stage rules in `pack.config.json` — add any mod family (`match` regex, `stages`, `omitVersion`, `rootLevel`, `mainSubdir`, `template` kind or custom template file path, `entryPoint`, `defines`, `rendertargets`, `reminder`) with zero JS changes. Any niche mod can also be scaffolded on the fly via CLI flags (`--stages`, `--no-version`, `--root`, `--subdir`, `--define`, `--template`, `--entry`) without touching `pack.config.json`.
- **Built-in OpenGL/Iris spec rules & counterpart parity guards**: `create-program.mjs` defaults to the pack's active `glslVersion` from `pack.config.json` (blocking `.gsh` `< 150`, `.tcs`/`.tes` `< 400`, `.csh`/`.comp` `< 430`), while allowing individual programs to opt into a per-program `--glsl "<ver>"` applied identically across all linked counterparts (`.vsh`/`.fsh`/`.gsh`/`.tcs`/`.tes`), generating core-profile Iris templates when targeting `core`, and keeping special cases (`gbuffers_line` → `core >= 330`, `voxy_*` → omit `#version`) intact. `validate-pack.mjs` enforces that every program's linked stages declare the exact same `#version` (skipping `omitVersion` programs like Voxy). Use `tools/set-glsl.mjs` to audit pack-wide migrations.
- **Safety**: `shift-programs.mjs`, `shift-ids.mjs`, `create-program.mjs`, `sync-worlds.mjs`, and `sync-lang.mjs` run in **dry-run mode by default** and never touch disk without `--apply`.

## Safety Guards & Rare Edge Cases

The toolkit enforces automated guards for common structural hazards, and documents the few cases that still need developer care:

- **Concurrent tool execution (guarded)**: `dev-server.mjs` serializes `/api/run` with an active-command lock so double-clicking **Apply** or triggering overlapping scripts cannot race on `shaders.properties` or `world*/`.
- **Network exposure (guarded)**: `dev-server.mjs` binds strictly to loopback (`127.0.0.1`) and refuses non-loopback `--host` values unless `--allow-remote` is explicitly passed.
- **External `.lang` edit conflicts & format subversions (guarded)**: Translator UI checks file `mtimeMs` before saving and prompts on conflict if the file changed externally on disk. Overworld (`DIM0`) is enforced server-side as authoritative for shared dimension options/values/sub-screens; out-of-sync dimensions are detected automatically and fixed in one click via **Patch All Dims**. Whenever `--sync`, `--auto-upgrade`, `--sync-dims`, `--merge`, or Translator UI upgrades an outdated locale to the latest `en_US.lang` schema, it automatically stamps the language format subversion: `vX.Y.Z` (100% complete & clean), `vX.Y.Z.b` (100% complete with formatting/color inconsistencies), or `vX.Y.Z.i` (schema upgraded & obsolete keys cleaned, translation incomplete).
- **Menu reorganization & orphaned screens (guarded)**: `validate-pack.mjs` enforces the `2×8` (`<= 16` slots) Iris cap, verifies every `[SUB]` target exists in `shaders.properties` and `en_US.lang`, flags duplicate `[SUB]` links, and runs a BFS reachability check from root `screen` so moving screens into sub-groups never leaves an orphaned/unlinked screen behind.
- **Stray files in release `.zip` (guarded)**: `package-release.mjs` blocks packaging if temporary/backup files (`*.bak`, `*.tmp`, `*.orig`, `*.swp`, `*~`) exist inside `shaders/` (unless `--force` is passed) and warns about untracked files in `shaders/`.
- **Dirty Git tree before destructive `--apply` (manual care)**: Commit or stash before large `shift-programs.mjs`, `shift-ids.mjs`, or `sync-worlds.mjs --delete-dimension` runs so `git checkout` reverts only the tool run.
- **Buffer-reuse boundaries & macro IDs (manual care)**: `shift-programs.mjs` cannot know if moving a pass across `composite8` breaks `colortex4`'s switch from volumetrics to bloom (see [`.docs/BUFFERS.md`](../.docs/BUFFERS.md)), and `shift-ids.mjs` rewrites literal numeric IDs in GLSL rather than custom `#define` aliases. Always inspect the dry-run diff first.

## Attribution & Notes on Reference Scripts

These tools were inspired by shader development scripts generously shared by **Luna5ama**, adapted to a single zero-dependency Node.js runtime tailored to Super Duper Vanilla's platform targets:

- **[`Luna5ama/shadesmith`](https://github.com/Luna5ama/shadesmith)**: Compiles Iris shaders via `clang` + `glslang` + `spirv-opt` + `spirv-cross` into **GLSL 4.60** and derives Textile virtual texture lifetimes (requires Java 21 + native SPIR-V toolchain). SDV targets **GLSL 3.30 compatibility** (for Apple M1/macOS and older drivers) with a static 8-lane color bus, so SPIR-V 4.60 lowering is incompatible out of the box. SDV adopts Shadesmith's *contract validation* (`validate-pack.mjs` / `dev-server.mjs`) and *clean release zip packaging* (`package-release.mjs`).
- **[`Luna5ama/Alpha-Piscium` — `scripts/programs.main.kts`](https://github.com/Luna5ama/Alpha-Piscium/blob/main/scripts/programs.main.kts)**: Generates `.csh` compute shader wrappers and `program.*.enabled` blocks. SDV adopts this concept into `shift-programs.mjs`, `create-program.mjs`, and `sync-worlds.mjs`, extended for SDV's multi-dimension wrapper layout, flat Iris packs, arbitrary mod presets, and any GLSL version.
- **[`Luna5ama/Alpha-Piscium` — `scripts/options.main.kts`](https://github.com/Luna5ama/Alpha-Piscium/blob/main/scripts/options.main.kts)**: Single-source Kotlin DSL that generates `shaders.properties`, `Options.glsl`, and `.lang` files. For SDV `1.3.9.x`, `sync-dim-options.mjs` audits and scaffolds the per-dimension option matrix without replacing hand-edited `shaders.properties` and `en_US.lang`. If SDV `1.4.0` restructures the shader menu, Luna5ama's single-source DSL pattern is a strong candidate to adopt then.