# Setup, Integration & Safety Guards

**Scope**: Installing via `git submodule`, `git subtree`, or external clone; VS Code initialization; AI agent rules & skills; and operational safety guards  
**Related Docs**: [ARCHITECTURE.md](ARCHITECTURE.md) | [DASHBOARD.md](DASHBOARD.md) | [CLI.md](CLI.md)

---

## Contents
- [Installing Into Any Shaderpack](#installing-into-any-shaderpack)
- [Bootstrapping Config & Bundled AI Agent Skills](#bootstrapping-config--bundled-ai-agent-skills)
- [Forking or Initializing Standalone in VS Code](#forking-or-initializing-standalone-in-vs-code)
- [Versioning Policy](#versioning-policy)
- [Safety Guards & Manual-Care Edge Cases](#safety-guards--manual-care-edge-cases)

## Installing Into Any Shaderpack

This repository has **zero external dependencies** and resolves all script paths via `TOOL_DIR` (`import.meta.url`), supporting three integration modes:

### Option A — `git submodule` (Recommended for Multi-Pack Development)
```powershell
git submodule add https://github.com/Eldeston/Shader-Developer-Toolkit.git tools
git submodule update --remote tools   # pull future toolkit updates
```
- Contributors clone with `git clone --recurse-submodules <pack-url>` (or run `git submodule update --init`).
- `init-pack.mjs` automatically detects `tools/.git` and writes the shaderpack's configuration to **`pack.config.json` at the shaderpack root**, keeping the `tools/` submodule 100% clean.

### Option B — `git subtree` (Easiest for Community Translators & ZIP Downloads)
```powershell
git subtree add --prefix=tools https://github.com/Eldeston/Shader-Developer-Toolkit.git main --squash
git subtree pull --prefix=tools https://github.com/Eldeston/Shader-Developer-Toolkit.git main --squash
```
- Anyone running a plain `git clone` or GitHub's **Download ZIP** immediately gets `tools/` with zero submodule commands.

### Option C — External Clone (Zero Git Coupling)
Clone `Shader-Developer-Toolkit` once anywhere on disk and invoke it from inside any shaderpack folder:
```powershell
node ..\Shader-Developer-Toolkit\dev-server.mjs
```

## Bootstrapping Config & Bundled AI Agent Skills

From the root of any fresh or existing Iris shaderpack:
```powershell
# Existing shaderpack: auto-detect layout & write pack.config.json (+ install bundled agent skills)
node tools/pack/init-pack.mjs --sync-agent-skills --apply

# Brand-new shaderpack: scaffold a complete validator-passing wrapper-main skeleton
node tools/pack/init-pack.mjs --scaffold --layout wrapper-main --name "My Shader" --sync-agent-skills --apply
```
Or launch `node tools/dev-server.mjs` and use the one-click **Dashboard Setup Banner**.

- **Bundled AI Agent Rules & Skills**: This toolkit tracks its own pack-agnostic [`AGENTS.md`](../AGENTS.md) and [`.agents/skills/shader-toolkit-session/SKILL.md`](../.agents/skills/shader-toolkit-session/SKILL.md) (never gitignored inside the toolkit repo).
  - Opening the toolkit repo directly in VS Code / Antigravity loads `AGENTS.md` and `.agents/skills/` automatically.
  - Inside a shaderpack repo, `--sync-agent-skills` copies the toolkit skill into `<shaderpack>/.agents/skills/` so AI assistants immediately inherit the toolkit workflow.

## Forking or Initializing Standalone in VS Code

> [!WARNING]
> Never click **Initialize Repository** on a `tools/` folder while it is still inside an existing shaderpack Git repository — that creates an embedded nested `.git` folder and conflicts with the outer repo. Always copy to a standalone folder outside the shaderpack first.

1. Copy the toolkit files to a standalone folder (excluding any pack-specific `pack.config.json`, keeping `.gitignore`, `AGENTS.md`, `.agents/`, `LICENSE`, `README.md`, `.docs/`, `lib/`, and `*.mjs`).
2. Open that folder in VS Code → **Source Control → Initialize Repository** → commit all files → **Publish Branch** to GitHub.

## Versioning Policy

The toolkit version lives in `TOOLKIT_VERSION` inside `lib/pack-config.mjs` (starting at **`1.0.0`**) and is stamped as `"toolkitVersion"` in each shaderpack's `pack.config.json`:

- **Patch (`1.0.1`, `1.0.2`, ...)**: Updates driven by **Super Duper Vanilla** pipeline or architecture changes, plus toolkit bug fixes and polish.
- **Minor (`1.1.0`, `1.2.0`, ...)**: Updates driven by **Iris** architecture, pipeline stage, or `shaders.properties` / menu specification changes.
- **Major (`2.0.0`, ...)**: Breaking changes to the toolkit's CLI or `pack.config.json` contract.

Whenever `pack.config.json`'s `"toolkitVersion"` differs from the running toolkit (`TOOLKIT_VERSION`), `validate-pack.mjs`, `init-pack.mjs`, and the Dashboard banner automatically warn whether the drift is a shaderpack architecture patch (`1.0.x`), an Iris pipeline change (`1.x.0`), a breaking major mismatch (`x.0.0`), or an outdated local toolkit copy.

## Safety Guards & Manual-Care Edge Cases

### Automated Guards
- **Dry-run by default**: All mutating CLI scripts preview plans without touching disk until `--apply` is passed.
- **Non-destructive compatibility detection**: `inspectPackArchitecture()` warns on non-SDV or non-Iris shaderpacks without ever trying to convert or rewrite them.
- **Concurrent tool execution**: `dev-server.mjs` serializes `/api/run` with an active-command lock so overlapping actions cannot race on `shaders.properties` or `world*/`.
- **Loopback-only HTTP server**: `dev-server.mjs` binds to `127.0.0.1` and blocks non-loopback `--host` values unless `--allow-remote` is passed.
- **External `.lang` conflict detection**: Translator saves check disk `mtimeMs` before writing and enforce Overworld (`DIM0`) authority on cloned dimension keys.
- **Linked stage `#version` parity**: `validate-pack.mjs` fails if counterparts (`.vsh`/`.fsh`/`.gsh`/`.tcs`/`.tes`) of the same program disagree on `#version`, while respecting `omitVersion` mods like Voxy.
- **Menu screen layout & reachability**: Enforces `cols × 8` (`1`–`3` columns), valid `[SUB]` targets, duplicate link checks, and BFS reachability from root `screen`.
- **Stray files in release `.zip`**: `package-release.mjs` blocks packaging if temporary/backup files (`*.bak`, `*.tmp`, `*.orig`, `*.swp`, `*~`) exist inside `shaders/` (unless `--force`).

### Manual Care
- **Dirty Git tree before destructive `--apply`**: Commit or stash before large `shift-programs.mjs`, `shift-ids.mjs`, or `sync-worlds.mjs --delete-dimension` runs so `git restore .` reverts only the tool run.
- **Buffer-reuse boundaries & macro IDs**: `shift-programs.mjs` cannot infer custom buffer-reuse boundaries across passes, and `shift-ids.mjs` rewrites literal numeric IDs in GLSL rather than custom `#define` aliases — always inspect the dry-run diff first.