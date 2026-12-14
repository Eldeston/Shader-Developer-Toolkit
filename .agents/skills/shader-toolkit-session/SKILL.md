---
name: shader-toolkit-session
description: Starts the pack-agnostic Shader Developer Toolkit server and guides toolkit use in shaderpack workspaces.
---

# Shader Developer Toolkit Session

Use when developing the toolkit or supporting a consumer shaderpack without a more specific host-project session skill.

- If the host pack has its own instructions, follow them for pack-specific constraints and workflow. This toolkit's `AGENTS.md` governs script selection and safety; `.docs/CLI.md` and `.docs/DASHBOARD.md` have command and server details.
- Check for an existing `dev-server.mjs` process/task before starting one. Stop only a server started for this session; see `.docs/DASHBOARD.md` for launch and shutdown details.
- When validating a consumer pack, run `node tools/pack/validate-pack.mjs` from its root and confirm zero errors before finishing.
- Screens must remain reachable from the root `screen` and fit their configured `1`–`3` columns by `8` rows.