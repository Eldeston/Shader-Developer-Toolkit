---
name: shader-toolkit-session
description: Starts the Shader Dev & Community Toolkit live verification server (dev-server.mjs) and readies the zero-dependency Node.js CLI suite for any Iris shaderpack workspace.
---

# Shader Dev & Community Toolkit — Session Playbook

Activate this skill at the start of any active shader development or localization session in a shaderpack using the Shader Dev & Community Toolkit.

## 1. Start the Live Verification Server

Check if a `dev-server.mjs` daemon is already running. If not:

- **Browser dashboard (`http://127.0.0.1:4747`)**:
  ```powershell
  node tools/dev-server.mjs
  ```
  *(On Windows sandboxes, inform the user that local browser access requires running outside the sandbox and launch with `BypassSandbox: true`, `IsDaemon: true`.)*
- **Terminal-only watch mode**:
  ```powershell
  node tools/dev-server.mjs --no-http
  ```
  *(Add `--no-docs` to skip documentation checks while iterating on GLSL.)*

## 2. Use the Toolkit Scripts (Dry-Run First, Then `--apply`)

All mutating scripts preview changes safely by default — inspect the dry-run output before passing `--apply`:

| Task | Command |
|---|---|
| Initialize config, scaffold a fresh pack, or install toolkit skills | `node tools/pack/init-pack.mjs [--scaffold --layout wrapper-main --name "..."] [--sync-agent-skills]` |
| Full pack, stage `#version` parity, menu, lang, & docs validation | `node tools/pack/validate-pack.mjs` (`--no-docs` / `--docs-only` / `--json`) |
| Audit or change pack GLSL specification (`pack.config.json` + headers) | `node tools/pipeline/set-glsl.mjs --status` / `--to "430 compatibility" [--update-headers]` |
| Scaffold any vanilla, compute, or modded program | `node tools/pipeline/create-program.mjs <name> [--kind gbuffer\|deferred\|shadow\|compute\|custom] [--glsl "<ver>"] [--stages <exts>] [--define P1,P2=N]` |
| Shift or insert numbered passes (`composite`, `deferred`, `prepare`, `begin`, `setup`, `shadowcomp`) | `node tools/pipeline/shift-programs.mjs --stage <stage> --at <0\|N\|end> --count <k> --create` |
| Create, edit (`1`–`3` columns), move items, or delete Iris menu screens | `node tools/menus/manage-screens.mjs --create <ID> --parent <P> --columns 2` / `--edit <ID> --slots "..."` / `--move-item <TOK> --from <A> --to <B>` / `--delete <ID>` |
| Create a global setting (`settings.glsl` + `shaders.properties` + `en_US.lang`) | `node tools/menus/create-option.mjs <OPT> --screen <SCR> [--type toggle \| --values "..." \| --start A --end B --step S \| --formula "..." --count N] [--slider]` |
| Inspect or edit an existing option's default, values, slider, or labels | `node tools/menus/edit-option.mjs --inspect <OPT>` / `<OPT> [--default V] [--values/--start/--formula] [--slider true\|false] [--sync-dims]` |
| Audit or add a per-dimension option + `worldResolver.glsl` macro | `node tools/dimensions/sync-dim-options.mjs --audit` / `--add-option <SUFFIX> [--subscreen BASIC]` |
| Add, move, delete dimensions, or promote/mirror programs across worlds | `node tools/dimensions/sync-worlds.mjs --check` / `--promote <name>` / `--add-dimension ...` / `--move-dimension ...` / `--delete-dimension ...` |
| Inspect, find gaps, insert/shift, or delete block/entity IDs | `node tools/pipeline/shift-ids.mjs --list` / `--find-gap A..B` / `--at <ID> --count <N> --create "..."` / `--delete <ID>` *(add `--type entity`)* |
| Translator QA, sync, Overworld-authoritative dim patch (`.i`/`.b` subversions) | `node tools/localization/sync-lang.mjs --status` / `--check <loc>` / `--init <loc>` / `--sync <loc>` / `--sync-dims <loc\|all>` |
| Build clean release `.zip` (optional custom name & version) | `node tools/pack/package-release.mjs --dry-run` / `--release [--name "<Name>"] [--version vX.Y.Z]` |

## 3. Core Safety Rules

- **Linked stage `#version` parity**: Every linked stage (`.vsh`, `.fsh`, `.gsh`, `.tcs`, `.tes`) of the same program must share the exact same `#version` (except `omitVersion` mods like Voxy).
- **Iris menu screen caps**: Screens support `1`–`3` columns via `screen.<ID>.columns = N` (default `2`, max `cols × 8` slots, e.g. `16` for `2×8` or `24` for `3×8`), and every screen must remain reachable from root `screen`.
- **End-of-task verification**: Always finish with `node tools/pack/validate-pack.mjs` and confirm **0 errors**.