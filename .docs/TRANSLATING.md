# Translator Guide: How to Use the Tool

**Scope**: Community translator guide for the browser **Translator** workspace, Overworld-authoritative dimension patching, Minecraft `§` color codes, format subversions, and `sync-lang.mjs` CLI  
**Related Docs**: [DASHBOARD.md](DASHBOARD.md) | [CLI.md](CLI.md) | [SETUP.md](SETUP.md)

---

## Contents
- [Step 1 — Launch the Translator Workspace](#step-1--launch-the-translator-workspace)
- [Step 2 — Navigate & Focus on Missing Keys](#step-2--navigate--focus-on-missing-keys)
- [Step 3 — Translate Dimension Settings Once (Overworld-Authoritative)](#step-3--translate-dimension-settings-once-overworld-authoritative)
- [Step 4 — Preserve Minecraft `§` Color Codes & Multi-Line Tooltips](#step-4--preserve-minecraft--color-codes--multi-line-tooltips)
- [Step 5 — Verify in the Interactive Iris Menu Preview](#step-5--verify-in-the-interactive-iris-menu-preview)
- [Step 6 — Save & Understand Format Subversions (`.i` / `.b`)](#step-6--save--understand-format-subversions-i--b)
- [Optional: Translator CLI & Offline Workflow](#optional-translator-cli--offline-workflow)

You do **not** need to know GLSL or edit shader code to translate a shaderpack with this toolkit. Only [Node.js](https://nodejs.org/) (v18+) is required — zero packages to install, and everything runs locally offline in your browser.

## Step 1 — Launch the Translator Workspace

1. Open a terminal inside the shaderpack folder and run:
   ```powershell
   node tools/dev-server.mjs
   ```
2. Open **`http://127.0.0.1:4747`** in your browser and click the **Translator** tab in the top navigation bar.
3. Expand **Locale Overview & Batch Tools** at the top to see every language's completion %, missing keys, obsolete keys, and `§` color-tag errors.
4. Pick your language from the **Locale** dropdown — or click **`+ New Locale`** and enter a Minecraft locale code (e.g., `es_ES`, `fr_FR`, `de_DE`, `ja_JP`, `pt_BR`, `zh_CN`).

## Step 2 — Navigate & Focus on Missing Keys

- **Screen Groups (left sidebar)**: Keys are grouped by the exact Iris shader menu screen where players see them. Status badges highlight which screens still have missing keys (amber) or `§` color errors (red).
- **Quick Filters**: Filter the table by **Missing**, **Color issues**, **Same as EN**, or **Unsaved edits**, or press **`/`** to search by key, English text, or translation.
- **Key Family Focus**: Click any option or screen key name to isolate its entire family (display label, `.comment` tooltip, and all `value.*` labels together) without unrelated keys cluttering the view.

## Step 3 — Translate Dimension Settings Once (Overworld-Authoritative)

Multi-dimension packs repeat the same per-dimension options (fog, sky, lighting, clouds, etc.) across every dimension. Instead of translating those options 8 times:

1. Keep **`Hide cloned dim keys`** checked *(enabled by default)*.
2. Translate all per-dimension options **once** under **Overworld (`DIM0`)**.
3. Translate only the **name and description** of each other dimension (`screen.DIMn1`, `screen.DIM1`, `screen.DIMn5`, etc.).
4. Click **`Patch All Dims`** — the toolkit copies your Overworld translations across every other dimension automatically, adapting dimension names where appropriate while preserving each dimension's own top-level name and description.
   - *Tip*: Unchecking `Hide cloned dim keys` reveals non-Overworld dimension keys as locked (`🔒`) read-only rows with sync status badges so dimensions never drift out of sync.

## Step 4 — Preserve Minecraft `§` Color Codes & Multi-Line Tooltips

Tooltips use Minecraft color codes (`§0`–`§f`) and formatting codes (`§l` bold, `§o` italic, `§n` underline, `§m` strikethrough, `§k` obfuscated), closed by **`§r`**. Color meanings are pack-specific: follow the host pack's source-language comments and contributor docs. In SDV, `§a`/`§e`/`§c` mark low/medium/high performance impact only on profile-controlled settings; `§b` marks unique or crucial user-facing dependencies and caveats; `§d` marks secret or experimental settings, including wildcard-dimension settings (never label secret settings as "debug" in player-facing text).

- Keep the **exact same `§` color codes and matching `§r` resets** in your translated tooltip — only translate the words inside them.
- Every `.comment` box uses the built-in **Live Minecraft Color Text Editor**: colors and formats render live right on the text as you type aligned directly with the English source column, a compact `§` chip toolbar (with `+ More §...` picker and `§` balance pill) appears cleanly at the bottom only while your cursor is inside the box, and unbalanced `§` tags are flagged before saving.
- Press **`Enter`** naturally to split long tooltips onto multiple lines — on save, the toolkit writes them canonically using `\n\` line continuations so `.lang` files stay readable line-by-line while Iris displays real line breaks in-game.

## Step 5 — Verify in the Interactive Iris Menu Preview

1. Click **`Iris Menu Preview`** in the Translator header bar to test your translation inside an interactive replica of Iris's shader settings menu.
2. Click `[Screen]` buttons to open sub-menus, drag sliders, toggle options, cycle profiles, and hover items to read line-by-line tooltips in the fixed tooltip box below.
3. Color highlights pinpoint leftover issues immediately:
   - **Amber**: Missing key (falling back to `en_US.lang`, exactly as Iris does in-game).
   - **Red**: `§` color-tag mismatch or unbalanced `§r` reset.
4. Click **`✎`** next to any option or `[Screen]` button to jump straight back to that item's Key Family in the Key Editor.

## Step 6 — Save & Understand Format Subversions (`.i` / `.b`)

Click **`Save Edits`** to write your `.lang` file (the server checks disk `mtimeMs` first so external text-editor changes are never silently overwritten). The header `## Language format vX.Y.Z` is stamped automatically:

| Header Version | Meaning |
|---|---|
| **`vX.Y.Z`** | 100% of `en_US.lang` keys are translated and all `§` color tags match |
| **`vX.Y.Z.b`** | 100% of keys are present, but one or more `§` formatting/color errors remain |
| **`vX.Y.Z.i`** | Upgraded to the latest `en_US.lang` schema (obsolete keys cleaned), still missing translations |

Untouched `# TODO: translate` English stubs remain accurately counted as missing/incomplete until translated.

## Optional: Translator CLI & Offline Workflow

If you prefer editing in a text editor or batch-syncing from a terminal:

```powershell
node tools/localization/sync-lang.mjs --status                                            # overview of all locales
node tools/localization/sync-lang.mjs --init es_ES --apply                                # scaffold a new language
node tools/localization/sync-lang.mjs --sync zh_CN --apply                                # add new keys & clean obsolete keys
node tools/localization/sync-lang.mjs --sync-dims zh_CN --apply                           # patch all dims from Overworld (DIM0)
node tools/localization/sync-lang.mjs --sync zh_CN --export-missing missing.lang --apply  # export only missing keys for offline work
node tools/localization/sync-lang.mjs --merge missing.lang --into zh_CN --apply           # merge translated keys back in
node tools/localization/sync-lang.mjs --check zh_CN --list-missing --list-obsolete        # final QA check (0 missing, 0 color errors)
```