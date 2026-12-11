#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Live Verification, Tools & Translation Server
 *
 * Pack-agnostic, zero-dependency Node.js server for Iris shaderpacks.
 * Actively watches shaders/, .docs/, DOCUMENTATION.md, CONTRIBUTION.md, and tools/pack.config.json,
 * re-verifies every change automatically in <100ms, prints live status to the terminal, and serves
 * an offline live-updating dashboard via HTTP + Server-Sent Events (SSE).
 *
 * Usage:
 *   node tools/dev-server.mjs
 *   node tools/dev-server.mjs --port 4747
 *   node tools/dev-server.mjs --no-docs
 *   node tools/dev-server.mjs --no-http
 *   node tools/dev-server.mjs --once
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { parseArgs, loadPackConfig, resolvePackConfigPath, inspectPackArchitecture, TOOL_DIR } from './lib/pack-config.mjs';
import { getSpecCapabilities } from './lib/glsl-spec.mjs';
import { runValidation } from './validate-pack.mjs';

const { flags } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h) {
    console.log(`Usage:
  node tools/dev-server.mjs [options]

Options:
  --port <N>         HTTP dashboard port (default: 4747)
  --host <addr>      Bind address (default: 127.0.0.1; non-loopback requires --allow-remote)
  --allow-remote     Allow binding to a non-loopback address (unsafe on untrusted networks)
  --no-http          Terminal-only live watch mode (no HTTP server)
  --no-docs          Skip .docs/ and SVG checks for faster shader-only scans
  --debounce <ms>    Debounce window for rapid file saves (default: 200)
  --once             Run one verification scan and exit`);
    process.exit(0);
}

const ROOT = process.cwd();
const PORT = Number(flags.port || 4747);
const HOST = String(flags.host || '127.0.0.1');
const ALLOW_REMOTE = Boolean(flags['allow-remote']);
const IS_LOOPBACK = HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1';
if (!IS_LOOPBACK && !ALLOW_REMOTE) {
    console.error(`[GUARD] Refusing to bind dev-server to non-loopback host "${HOST}" (exposes local tool execution). Pass --allow-remote if you really intend this.`);
    process.exit(1);
}
const NO_HTTP = Boolean(flags['no-http']);
const DEBOUNCE_MS = Math.max(50, Number(flags.debounce || 200));
const ONCE = Boolean(flags.once);

const ALL_CHECK_IDS = ['includes', 'worlds', 'dimOptions', 'ids', 'contracts', 'lang', 'docs'];
let paused = false;
let autoFixOnSave = false;
let autoFixLock = false;
const disabledChecks = new Set(flags['no-docs'] ? ['docs'] : []);
let scanCounter = 0;
let latestState = null;
const history = [];
const terminalLogs = [];
let logSeq = 0;
const sseClients = new Set();
const warmFileCache = new Map(); // absPath -> { mtimeMs, size, content }

function appendLog(category, text, level = 'info') {
    const nowIso = new Date().toISOString();
    const entry = {
        id: ++logSeq,
        timestamp: nowIso,
        time: formatTime(nowIso),
        category,
        level,
        text: String(text),
    };
    terminalLogs.push(entry);
    if (terminalLogs.length > 250) terminalLogs.shift();
    const payload = `event: log\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of sseClients) {
        try { res.write(payload); } catch { sseClients.delete(res); }
    }
    return entry;
}

function broadcastState() {
    if (!latestState) return;
    const payload = `event: scan\ndata: ${JSON.stringify(latestState)}\n\n`;
    for (const res of sseClients) {
        try { res.write(payload); } catch { sseClients.delete(res); }
    }
}

/**
 * Strictly deterministic, safe auto-corrections (opt-in only):
 *   - Strips trailing EOF newlines on active docs, en_US.lang, and buffer-main-bus.svg
 *   - Syncs world wrapper trailing-newline/parity drift from world0/ via sync-worlds.mjs --apply
 */
function runSafeAutoFix() {
    if (autoFixLock) return { fixed: [] };
    autoFixLock = true;
    const fixed = [];
    try {
        if (!disabledChecks.has('docs') || !disabledChecks.has('lang')) {
            const targets = [];
            if (!disabledChecks.has('lang')) targets.push(path.join(ROOT, 'shaders', 'lang', 'en_US.lang'));
            if (!disabledChecks.has('docs')) {
                targets.push(
                    path.join(ROOT, 'DOCUMENTATION.md'),
                    path.join(ROOT, 'CONTRIBUTION.md'),
                    path.join(ROOT, '.docs', 'assets', 'buffer-main-bus.svg'),
                );
                const docsDir = path.join(ROOT, '.docs');
                if (fs.existsSync(docsDir)) {
                    for (const f of fs.readdirSync(docsDir)) {
                        if (f.endsWith('.md') && f !== 'LEGACY.md') targets.push(path.join(docsDir, f));
                    }
                }
            }
            for (const f of targets) {
                if (!fs.existsSync(f)) continue;
                const raw = fs.readFileSync(f, 'utf8');
                if (/[\r\n]+$/.test(raw)) {
                    fs.writeFileSync(f, raw.replace(/[\r\n]+$/, ''), 'utf8');
                    fixed.push(`stripped EOF newline: ${path.relative(ROOT, f).replace(/\\/g, '/')}`);
                }
            }
        }
        if (!disabledChecks.has('worlds')) {
            const syncScript = path.join(ROOT, 'tools', 'sync-worlds.mjs');
            if (fs.existsSync(syncScript)) {
                try {
                    execFileSync(process.execPath, [syncScript, '--check'], { cwd: ROOT, stdio: 'ignore', timeout: 10000 });
                } catch {
                    execFileSync(process.execPath, [syncScript, '--apply'], { cwd: ROOT, stdio: 'ignore', timeout: 10000 });
                    fixed.push('synced dimension wrapper parity from world0/');
                }
            }
        }
    } finally {
        setTimeout(() => { autoFixLock = false; }, DEBOUNCE_MS + 150);
    }
    if (fixed.length > 0) {
        const msg = `[AUTO-FIX] ${fixed.join('; ')}`;
        console.log(`[${formatTime(new Date().toISOString())}] ${msg}`);
        appendLog('autofix', msg, 'warn');
    }
    return { fixed };
}

// Detect optional external GLSL compiler on PATH (non-fatal if absent)
function detectGlslCompiler() {
    for (const bin of ['glslangValidator', 'glslc']) {
        try {
            execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 1500 });
            return bin;
        } catch {
            // not installed
        }
    }
    return null;
}
const detectedCompiler = null;

function formatTime(iso) {
    const d = new Date(iso);
    return d.toTimeString().slice(0, 8);
}

function executeScan(triggerFiles = ['startup']) {
    const isFullReset = triggerFiles.some((t) => ['manual-rescan', 'startup', 'manual-autofix', 'scan-config-updated'].includes(t));
    let trustWarmCache = false;
    if (isFullReset || warmFileCache.size === 0) {
        warmFileCache.clear();
    } else {
        // Invalidate only the watcher-reported files so unchanged files serve straight from RAM
        trustWarmCache = true;
        for (const relPath of triggerFiles) {
            const abs = path.resolve(ROOT, relPath);
            if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
                warmFileCache.clear();
                trustWarmCache = false;
                break;
            }
            warmFileCache.delete(abs);
        }
    }
    scanCounter++;
    let report;
    try {
        report = runValidation({ rootDir: ROOT, disabledChecks: [...disabledChecks], silent: true, warmCache: warmFileCache, trustWarmCache });
    } catch (e) {
        report = {
            timestamp: new Date().toISOString(),
            durationMs: 0,
            ok: false,
            errorCount: 1,
            warningCount: 0,
            sections: [{
                id: 'fatal',
                title: 'Validator Runtime Error',
                summary: String(e?.message || e),
                status: 'fail',
                errors: [{ message: String(e?.stack || e), file: null, line: null }],
                warnings: [],
            }],
        };
    }

    const entry = {
        scanId: scanCounter,
        timestamp: report.timestamp,
        durationMs: report.durationMs,
        ok: report.ok,
        errorCount: report.errorCount,
        warningCount: report.warningCount,
        triggers: triggerFiles.slice(0, 8),
        extraTriggerCount: Math.max(0, triggerFiles.length - 8),
    };
    history.unshift(entry);
    if (history.length > 25) history.pop();

    latestState = {
        scanId: scanCounter,
        rootDir: ROOT,
        skipDocs: disabledChecks.has('docs'),
        paused,
        autoFixOnSave,
        disabledChecks: [...disabledChecks],
        detectedCompiler,
        triggers: entry.triggers,
        extraTriggerCount: entry.extraTriggerCount,
        report,
        history,
    };

    // Compact live terminal output + persistent browser terminal log
    const badge = report.ok
        ? (report.warningCount > 0 ? '\x1b[33mPASS (WARN)\x1b[0m' : '\x1b[32mPASS\x1b[0m')
        : '\x1b[31mFAIL\x1b[0m';
    const plainBadge = report.ok ? (report.warningCount > 0 ? 'PASS (WARN)' : 'PASS') : 'FAIL';
    const trigStr = entry.triggers.join(', ') + (entry.extraTriggerCount > 0 ? ` (+${entry.extraTriggerCount} more)` : '');
    console.log(`[${formatTime(report.timestamp)}] #${scanCounter} ${badge} | ${report.errorCount} err, ${report.warningCount} warn | ${report.durationMs}ms | ${trigStr}`);
    const logLines = [`#${scanCounter} ${plainBadge} | ${report.errorCount} err, ${report.warningCount} warn | ${report.durationMs}ms | ${trigStr}`];
    if (!report.ok) {
        for (const sec of report.sections) {
            for (const e of sec.errors) {
                console.error(`  \x1b[31m[ERROR]\x1b[0m ${e.message}`);
                logLines.push(`  [ERROR] ${e.message}`);
            }
        }
    }
    appendLog('scan', logLines.join('\n'), !report.ok ? 'error' : (report.warningCount > 0 ? 'warn' : 'ok'));

    broadcastState();
    return latestState;
}

if (ONCE) {
    const state = executeScan(['--once']);
    process.exit(state.report.ok ? 0 : 1);
}

// Debounced file watcher
const pendingChanges = new Set();
let debounceTimer = null;

function scheduleScan(relPath) {
    if (paused || autoFixLock) return;
    if (relPath) pendingChanges.add(relPath.replace(/\\/g, '/'));
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        const changed = [...pendingChanges];
        pendingChanges.clear();
        debounceTimer = null;
        if (paused) return;
        if (autoFixOnSave) runSafeAutoFix();
        executeScan(changed.length > 0 ? changed : ['fs-change']);
    }, DEBOUNCE_MS);
}

const watchers = [];
function watchTarget(relTarget) {
    const full = path.join(ROOT, relTarget);
    if (!fs.existsSync(full)) return;
    const isDir = fs.statSync(full).isDirectory();
    try {
        const w = fs.watch(full, { recursive: isDir }, (eventType, fileName) => {
            if (fileName && /(^|[\\/])(\.git|node_modules|build)([\\/]|$)/.test(fileName)) return;
            const changedRel = isDir && fileName ? path.join(relTarget, String(fileName)) : relTarget;
            scheduleScan(changedRel);
        });
        watchers.push(w);
    } catch {
        // Fallback for non-recursive fs.watch platforms (Linux): watch subdirectories
        if (isDir) {
            const stack = [full];
            while (stack.length > 0) {
                const cur = stack.pop();
                try {
                    const w = fs.watch(cur, (_, fileName) => {
                        const changedRel = path.relative(ROOT, fileName ? path.join(cur, String(fileName)) : cur);
                        scheduleScan(changedRel);
                    });
                    watchers.push(w);
                    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
                        if (entry.isDirectory()) stack.push(path.join(cur, entry.name));
                    }
                } catch {
                    // ignore transient dir races
                }
            }
        }
    }
}

watchTarget('shaders');
watchTarget('.docs');
watchTarget('DOCUMENTATION.md');
watchTarget('CONTRIBUTION.md');
watchTarget('pack.config.json');
watchTarget('tools/pack.config.json');

// Initial scan helper
if (NO_HTTP) {
    executeScan(['startup']);
    console.log('\nTerminal watch mode active (Ctrl+C to stop)\n');
}

const ALLOWED_TOOLS = new Set([
    'init-pack.mjs',
    'validate-pack.mjs',
    'shift-programs.mjs',
    'create-program.mjs',
    'create-option.mjs',
    'manage-screens.mjs',
    'set-glsl.mjs',
    'sync-worlds.mjs',
    'shift-ids.mjs',
    'sync-dim-options.mjs',
    'sync-lang.mjs',
    'package-release.mjs',
]);

function readJsonBody(req, maxBytes = 32768) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (chunk) => {
            data += chunk;
            if (data.length > maxBytes) {
                reject(new Error('Request body too large'));
                req.destroy();
            }
        });
        req.on('end', () => {
            try {
                resolve(data ? JSON.parse(data) : {});
            } catch {
                reject(new Error('Invalid JSON body'));
            }
        });
        req.on('error', reject);
    });
}

function formatCmdDisplay(tool, args) {
    const q = (s) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
    return `node tools/${tool}${args.length ? ' ' + args.map(q).join(' ') : ''}`;
}

let activeToolCmd = null;

function runToolScript(tool, rawArgs) {
    return new Promise((resolve, reject) => {
        if (activeToolCmd) {
            reject(new Error(`Another tool is already running (${activeToolCmd}). Wait for it to finish first.`));
            return;
        }
        if (!ALLOWED_TOOLS.has(tool)) {
            reject(new Error(`Tool not allowed: ${tool}`));
            return;
        }
        const args = Array.isArray(rawArgs) ? rawArgs.map((a) => String(a)) : [];
        if (args.length > 40 || args.some((a) => a.length > 400)) {
            reject(new Error('Invalid argument list'));
            return;
        }
        const scriptPath = path.join(TOOL_DIR, tool);
        if (!fs.existsSync(scriptPath)) {
            reject(new Error(`Script not found: ${scriptPath}`));
            return;
        }
        const started = Date.now();
        const command = formatCmdDisplay(tool, args);
        activeToolCmd = command;
        execFile(process.execPath, [scriptPath, ...args], { cwd: ROOT, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
            activeToolCmd = null;
            const durationMs = Date.now() - started;
            const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
            const statusTxt = exitCode === 0 ? '\x1b[32mOK\x1b[0m' : `\x1b[31mEXIT ${exitCode}\x1b[0m`;
            console.log(`[${formatTime(new Date().toISOString())}] [TOOL] ${statusTxt} (${durationMs}ms) $ ${command}`);
            const body = [stdout, stderr].filter(Boolean).join('\n--- stderr ---\n').trim();
            appendLog(
                'tool',
                `$ ${command}  [EXIT ${exitCode} · ${durationMs}ms]${body ? '\n' + body : ''}`,
                exitCode === 0 ? 'ok' : 'error',
            );
            resolve({ ok: exitCode === 0, exitCode, durationMs, command, stdout: stdout || '', stderr: stderr || '' });
        });
    });
}

// ============================================================================
// Localization Studio Backend Helpers (shaders/lang/*.lang)
// ============================================================================
function parseLangSimple(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    let format = null;
    const entries = new Map();
    let prevWasTodo = false;
    for (let i = 0; i < lines.length; i++) {
        const vm = lines[i].match(/^\s*##\s*Language\s+format\s+(v\d+(?:\.\d+)*(?:\.[ib])?)/i);
        if (vm && !format) format = vm[1];
        if (/^\s*#\s*TODO\b/i.test(lines[i])) {
            prevWasTodo = true;
            continue;
        }
        const km = lines[i].match(/^([ \t]*)([A-Za-z0-9_.-]+)\s*=(.*)$/);
        if (km) {
            entries.set(km[2], { indent: km[1], value: km[3].replace(/^ /, ''), line: i + 1, isTodo: prevWasTodo });
            prevWasTodo = false;
        } else if (lines[i].trim() !== '') {
            prevWasTodo = false;
        }
    }
    return { eol, lines, format, entries };
}

function checkColorTags(key, enVal, trVal) {
    if (!key.endsWith('.comment')) return { ok: true, expected: [], error: null };
    const enOpens = (enVal.match(/§[0-9a-f]/gi) || []).map((c) => c.toLowerCase());
    const trOpens = (trVal.match(/§[0-9a-f]/gi) || []).map((c) => c.toLowerCase());
    const trResets = (trVal.match(/§r/gi) || []).length;
    if (trOpens.length !== trResets) {
        return { ok: false, expected: enOpens, error: `Unbalanced § tags (${trOpens.length} color vs ${trResets} §r)` };
    }
    const a = [...enOpens].sort().join(',');
    const b = [...trOpens].sort().join(',');
    if (a !== b) {
        return { ok: false, expected: enOpens, error: `Expected [${a || 'none'}], found [${b || 'none'}]` };
    }
    return { ok: true, expected: enOpens, error: null };
}

function getLangList() {
    const langDir = path.join(ROOT, 'shaders', 'lang');
    const srcPath = path.join(langDir, 'en_US.lang');
    if (!fs.existsSync(srcPath)) {
        return { sourceFormat: null, totalKeys: 0, screenKeys: 0, optionKeys: 0, missingInSource: [], staleInSource: [], locales: [] };
    }
    const src = parseLangSimple(srcPath);
    let screenKeys = 0;
    for (const k of src.entries.keys()) {
        if (k.startsWith('screen.')) screenKeys++;
    }
    const optionKeys = src.entries.size - screenKeys;

    // Dynamically inspect shaders.properties for newly added screens/options missing from en_US.lang & stale keys in en_US.lang
    const missingInSource = [];
    const staleInSource = [];
    const propsPath = path.join(ROOT, 'shaders', 'shaders.properties');
    if (fs.existsSync(propsPath)) {
        const propsUnwrapped = fs.readFileSync(propsPath, 'utf8').replace(/\\\r?\n/g, ' ');
        const usedScreens = new Set();
        const usedOptions = new Set();
        const usedProfiles = new Set([...propsUnwrapped.matchAll(/^\s*profile\.([A-Za-z0-9_]+)\s*=/gm)].map((m) => m[1]));
        for (const m of propsUnwrapped.matchAll(/^\s*screen(?:\.([A-Za-z0-9_]+))?\s*=\s*(.+)$/gm)) {
            const [, screenName, rhs] = m;
            if (screenName) {
                usedScreens.add(screenName);
                if (!src.entries.has(`screen.${screenName}`)) missingInSource.push(`screen.${screenName}`);
            }
            for (const tok of rhs.trim().split(/\s+/)) {
                if (!tok || tok === '<empty>' || tok === '<profile>') continue;
                const subM = tok.match(/^\[([A-Za-z0-9_]+)\]$/);
                if (subM) {
                    if (!src.entries.has(`screen.${subM[1]}`) && !missingInSource.includes(`screen.${subM[1]}`)) {
                        missingInSource.push(`screen.${subM[1]}`);
                    }
                    continue;
                }
                usedOptions.add(tok);
                if (!src.entries.has(`option.${tok}`) && !missingInSource.includes(`option.${tok}`)) {
                    missingInSource.push(`option.${tok}`);
                }
            }
        }
        for (const key of src.entries.keys()) {
            const km = key.match(/^(screen|option|value|profile|prefix|suffix)\.([A-Za-z0-9_.-]+)$/);
            if (!km) continue;
            const [, kind, rest] = km;
            if (kind === 'profile') {
                const base = rest.replace(/\.comment$/, '');
                if (base !== 'comment' && !usedProfiles.has(base)) staleInSource.push(key);
            } else if (kind === 'screen') {
                if (!usedScreens.has(rest.replace(/\.comment$/, ''))) staleInSource.push(key);
            } else if (kind === 'option') {
                if (!usedOptions.has(rest.replace(/\.comment$/, ''))) staleInSource.push(key);
            } else if (kind === 'value') {
                if (!usedOptions.has(rest.split('.')[0])) staleInSource.push(key);
            } else if ((kind === 'prefix' || kind === 'suffix') && !usedOptions.has(rest)) {
                staleInSource.push(key);
            }
        }
    }

    const locales = fs.readdirSync(langDir)
        .filter((f) => f.endsWith('.lang') && f !== 'en_US.lang')
        .map((f) => f.replace(/\.lang$/i, ''))
        .sort()
        .map((loc) => {
            const p = parseLangSimple(path.join(langDir, `${loc}.lang`));
            let present = 0;
            let colorErrors = 0;
            for (const [k, se] of src.entries) {
                const te = p.entries.get(k);
                if (!te || (te.isTodo && te.value === se.value)) continue;
                present++;
                if (!checkColorTags(k, se.value, te.value).ok) colorErrors++;
            }
            let obsolete = 0;
            for (const k of p.entries.keys()) {
                if (!src.entries.has(k)) obsolete++;
            }
            const total = src.entries.size;
            return {
                locale: loc,
                format: p.format || '(none)',
                present,
                total,
                missing: total - present,
                obsolete,
                pct: total ? Number(((present / total) * 100).toFixed(1)) : 100,
                colorErrors,
            };
        });
    return {
        sourceFormat: src.format,
        totalKeys: src.entries.size,
        screenKeys,
        optionKeys,
        missingInSource,
        staleInSource,
        locales,
    };
}

function getBaseDimTag(srcEntries) {
    const tags = [];
    for (const k of srcEntries.keys()) {
        const dm = k.match(/^screen\.DIM(n?\d+)$/);
        if (dm) tags.push(dm[1]);
    }
    return { baseDimTag: tags.includes('0') ? '0' : (tags[0] || null), dimTags: tags };
}

function getClonedDimInfo(key, baseDimTag) {
    if (!baseDimTag) return { isClonedDim: false, dimTag: null, authoritativeKey: null };
    const dimSubM = key.match(/^screen\.DIM(n?\d+)_/);
    if (dimSubM && dimSubM[1] !== baseDimTag) {
        return {
            isClonedDim: true,
            dimTag: dimSubM[1],
            authoritativeKey: key.replace(`screen.DIM${dimSubM[1]}_`, `screen.DIM${baseDimTag}_`),
        };
    }
    const dimOptM = key.match(/^(?:option|value|prefix|suffix)\.WORLD(n?\d+)_/);
    if (dimOptM && dimOptM[1] !== baseDimTag) {
        return {
            isClonedDim: true,
            dimTag: dimOptM[1],
            authoritativeKey: key.replace(`.WORLD${dimOptM[1]}_`, `.WORLD${baseDimTag}_`),
        };
    }
    return { isClonedDim: false, dimTag: null, authoritativeKey: null };
}

function getDimFolderScreens() {
    // Dynamically detect any sub-group folder screens in shaders.properties whose non-empty slots are all [DIM*] links
    const folders = new Set(['DIMVANILLA', 'DIMDOORS']);
    const propsPath = path.join(ROOT, 'shaders', 'shaders.properties');
    if (!fs.existsSync(propsPath)) return folders;
    const unwrapped = fs.readFileSync(propsPath, 'utf8').replace(/\\\r?\n/g, ' ');
    for (const m of unwrapped.matchAll(/^\s*screen\.([A-Za-z0-9_]+)\s*=\s*(.+)$/gm)) {
        const [, scrId, rhs] = m;
        if (/^DIMn?\d+(?:_|$)/.test(scrId) || scrId === 'CONFIGURATION') continue;
        const toks = rhs.trim().split(/\s+/).filter((t) => t && t !== '<empty>');
        if (toks.length > 0 && toks.every((t) => /^\[DIMn?\d+\]$/.test(t))) {
            folders.add(scrId);
        }
    }
    return folders;
}

function getLangEntries(locale) {
    if (!/^[a-z]{2,3}_[A-Za-z0-9]{2,4}$/.test(locale)) {
        throw new Error(`Invalid locale: ${locale}`);
    }
    const isSource = locale === 'en_US';
    const langDir = path.join(ROOT, 'shaders', 'lang');
    const src = parseLangSimple(path.join(langDir, 'en_US.lang'));
    const targetPath = path.join(langDir, `${locale}.lang`);
    const targetExists = fs.existsSync(targetPath);
    const fileMtimeMs = targetExists ? Math.floor(fs.statSync(targetPath).mtimeMs) : 0;
    const target = isSource ? src : (targetExists ? parseLangSimple(targetPath) : { format: null, entries: new Map() });
    const dimFolderScreens = getDimFolderScreens();

    // Derive clean screen groupings directly from en_US.lang screen.* hierarchy
    let curGroupId = 'PROFILES';
    let curGroupLabel = 'Profiles';
    let curSubGroup = '';
    const groupMap = new Map();
    const ensureGroup = (id, label) => {
        if (!groupMap.has(id)) {
            groupMap.set(id, { id, label, total: 0, present: 0, missing: 0, colorErrors: 0, sameCount: 0 });
        }
        return groupMap.get(id);
    };

    const entries = [];
    let present = 0;
    let colorErrors = 0;
    let clonedDimCount = 0;
    let dimMismatchCount = 0;

    // Overworld (DIM0) is always authoritative for shared per-dimension options/values/sub-screens
    const { baseDimTag, dimTags } = getBaseDimTag(src.entries);
    const dimOptions = dimTags.map((tag) => ({
        tag,
        id: `DIM${tag}`,
        label: src.entries.get(`screen.DIM${tag}`)?.value || `DIM${tag}`,
    }));
    const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const extractDimName = (tag) => {
        const k = `screen.DIM${tag}`;
        const raw = target.entries.get(k)?.value || src.entries.get(k)?.value || '';
        return raw.replace(/\s*(?:settings|设置|настройки)\s*$/i, '').replace(/^\s*(?:Настройки)\s+/i, '').trim();
    };
    const baseDimName = baseDimTag ? extractDimName(baseDimTag) : '';

    for (const [key, se] of src.entries) {
        const sm = key.match(/^screen\.([A-Za-z0-9_]+)$/);
        if (sm) {
            const screenName = sm[1];
            const dimMain = screenName.match(/^DIM(n?\d+)$/);
            const dimSub = screenName.match(/^(DIMn?\d+)_([A-Z]+)$/);
            if (dimMain) {
                // Keep every dimension screen menu visible in the sidebar (its own name + desc, plus options)
                curGroupId = screenName;
                curGroupLabel = se.value;
                curSubGroup = 'Dimension Name';
            } else if (dimSub) {
                const dimId = dimSub[1];
                curGroupId = dimId;
                curGroupLabel = groupMap.get(dimId)?.label || src.entries.get(`screen.${dimId}`)?.value || dimId;
                curSubGroup = se.value;
            } else if (screenName === 'CONFIGURATION' || dimFolderScreens.has(screenName)) {
                curGroupId = 'CONFIGURATION';
                curGroupLabel = groupMap.get('CONFIGURATION')?.label || 'Configuration';
                curSubGroup = screenName === 'CONFIGURATION' ? '' : se.value;
            } else {
                curGroupId = screenName;
                curGroupLabel = screenName === 'DEBUG' ? 'Debug' : se.value;
                curSubGroup = '';
            }
        }

        // Assign accurate sub-group for per-dimension Day / Night / Twilight / Constant options
        let entryGroupId = curGroupId;
        let entryGroupLabel = curGroupLabel;
        let entrySubGroup = curSubGroup;
        const topDimCmt = key.match(/^screen\.(DIMn?\d+)\.comment$/);
        if (topDimCmt) {
            const dimId = topDimCmt[1];
            entryGroupId = dimId;
            entryGroupLabel = groupMap.get(dimId)?.label || src.entries.get(`screen.${dimId}`)?.value || dimId;
            entrySubGroup = 'Dimension Name';
        }
        const worldOptM = key.match(/^(?:option|value|prefix|suffix)\.WORLD(n?\d+)_([A-Z0-9_]+?)(?:\.comment|\.[^.]+)?$/);
        if (worldOptM) {
            const wTag = worldOptM[1];
            const wSuffix = worldOptM[2];
            const dimId = `DIM${wTag}`;
            entryGroupId = dimId;
            entryGroupLabel = groupMap.get(dimId)?.label || src.entries.get(`screen.${dimId}`)?.value || dimId;
            if (/_D[RGBI]$/.test(wSuffix)) entrySubGroup = 'Day';
            else if (/_N[RGBI]$/.test(wSuffix)) entrySubGroup = 'Night';
            else if (/_T[RGBI]$/.test(wSuffix)) entrySubGroup = 'Twilight';
            else if (/_C[RGBI]$/.test(wSuffix)) entrySubGroup = 'Constant';
            else if (/^(?:SKYLIGHT_I|CELESTIAL|CELESTIAL_SIZE|VANILLAFOG_MODE|VANILLAFOG_STRENGTH)$/.test(wSuffix)) entrySubGroup = 'Basic';
            else entrySubGroup = 'Features';
        }

        const g = ensureGroup(entryGroupId, entryGroupLabel);
        g.total++;

        const cloneInfo = getClonedDimInfo(key, baseDimTag);
        const isClonedDim = cloneInfo.isClonedDim;
        if (isClonedDim) clonedDimCount++;

        const rawTe = target.entries.get(key);
        const te = rawTe && !(rawTe.isTodo && rawTe.value === se.value) ? rawTe : null;
        const value = te ? te.value : '';
        let status = 'missing';
        let colorError = null;
        const expectedColors = key.endsWith('.comment') ? (se.value.match(/§[0-9a-f]/gi) || []) : [];
        if (te) {
            present++;
            g.present++;
            const cc = checkColorTags(key, se.value, value);
            if (!cc.ok) {
                status = 'color';
                colorError = cc.error;
                colorErrors++;
                g.colorErrors++;
            } else if (!isSource && value === se.value && /[A-Za-z]{3,}/.test(se.value)) {
                status = 'same';
                g.sameCount++;
            } else {
                status = 'ok';
            }
        } else {
            g.missing++;
        }

        // Detect worst-case divergence against authoritative Overworld (DIM0)
        let dimSyncMismatch = false;
        if (isClonedDim && !isSource && cloneInfo.authoritativeKey) {
            const authVal = target.entries.get(cloneInfo.authoritativeKey)?.value || '';
            if (authVal) {
                let expected = authVal;
                const destName = extractDimName(cloneInfo.dimTag);
                if (baseDimName && destName && baseDimName !== destName && expected.includes(baseDimName)) {
                    expected = expected.replace(new RegExp(escapeRx(baseDimName), 'g'), destName);
                }
                if (value !== expected) dimSyncMismatch = true;
            } else if (value) {
                dimSyncMismatch = true;
            }
            if (dimSyncMismatch) dimMismatchCount++;
        }

        entries.push({
            key,
            en: se.value,
            value,
            status,
            colorError,
            expectedColors,
            groupId: entryGroupId,
            groupLabel: entryGroupLabel,
            subGroup: entrySubGroup,
            isClonedDim,
            authoritativeKey: cloneInfo.authoritativeKey,
            dimSyncMismatch,
        });
    }
    return {
        locale,
        readOnly: isSource,
        exists: targetExists,
        fileMtimeMs,
        format: target.format || '(none)',
        sourceFormat: src.format || 'v1.0.0',
        total: src.entries.size,
        present,
        missing: src.entries.size - present,
        colorErrors,
        baseDimTag,
        dimOptions,
        clonedDimCount,
        dimMismatchCount,
        groups: [...groupMap.values()],
        entries,
    };
}

function saveLangUpdates(body) {
    const locale = String(body.locale || '').replace(/\.lang$/i, '');
    if (!/^[a-z]{2,3}_[A-Za-z0-9]{2,4}$/.test(locale) || locale === 'en_US') {
        throw new Error(`Invalid target locale "${locale}" (use ll_CC like es_ES, fr_FR, zh_CN; cannot edit en_US here).`);
    }
    const updates = body.updates && typeof body.updates === 'object' ? body.updates : {};
    const langDir = path.join(ROOT, 'shaders', 'lang');
    const src = parseLangSimple(path.join(langDir, 'en_US.lang'));
    const { baseDimTag } = getBaseDimTag(src.entries);
    const targetPath = path.join(langDir, `${locale}.lang`);
    const targetExists = fs.existsSync(targetPath);
    if (targetExists && typeof body.expectedMtimeMs === 'number' && body.expectedMtimeMs > 0 && !body.forceOverwrite) {
        const diskMtime = Math.floor(fs.statSync(targetPath).mtimeMs);
        if (Math.abs(diskMtime - body.expectedMtimeMs) > 5) {
            throw new Error(`Conflict: shaders/lang/${locale}.lang was modified externally on disk since you loaded it. Click Refresh (or confirm overwrite) so external edits aren't lost.`);
        }
    }
    const target = targetExists ? parseLangSimple(targetPath) : { format: src.format, entries: new Map() };

    const merged = new Map();
    for (const [k, v] of target.entries) {
        const se = src.entries.get(k);
        if (v.isTodo && se && v.value === se.value) continue;
        merged.set(k, v.value);
    }
    let savedCount = 0;
    let blockedClonedCount = 0;
    for (const [k, v] of Object.entries(updates)) {
        if (!src.entries.has(k)) continue;
        // Overworld (baseDimTag) is authoritative: block direct edits to cloned dimension options/sub-screens
        if (getClonedDimInfo(k, baseDimTag).isClonedDim) {
            blockedClonedCount++;
            continue;
        }
        const cleanVal = String(v).replace(/[\r\n]+/g, ' ').trim();
        if (cleanVal === '') {
            merged.delete(k);
        } else {
            merged.set(k, cleanVal);
        }
        savedCount++;
    }

    const remainingMissing = [...src.entries.keys()].filter((k) => !merged.has(k)).length;
    let remainingColorErrors = 0;
    for (const [k, se] of src.entries) {
        if (!k.endsWith('.comment') || !merged.has(k)) continue;
        if (!checkColorTags(k, se.value, merged.get(k)).ok) remainingColorErrors++;
    }
    const baseVer = String(src.format || 'v1.0.0').replace(/\.[ib]$/i, '');
    const finalVer = body.bumpVersion
        ? baseVer
        : (remainingMissing > 0 ? `${baseVer}.i` : (remainingColorErrors > 0 ? `${baseVer}.b` : baseVer));

    const outLines = [];
    let verWritten = false;
    for (const line of src.lines) {
        if (!verWritten && /^\s*##\s*Language\s+format\s+v\d+(?:\.\d+)*(?:\.[ib])?/i.test(line)) {
            outLines.push(`## Language format ${finalVer}`);
            verWritten = true;
            continue;
        }
        const km = line.match(/^([ \t]*)([A-Za-z0-9_.-]+)\s*=(.*)$/);
        if (!km) {
            outLines.push(line);
            continue;
        }
        const [, indent, key] = km;
        if (merged.has(key)) {
            outLines.push(`${indent}${key} = ${merged.get(key)}`);
        }
    }

    // Preserve any obsolete keys as commented footer unless pruneObsolete is set
    if (!body.pruneObsolete) {
        const obsolete = [...target.entries.keys()].filter((k) => !src.entries.has(k));
        if (obsolete.length > 0) {
            outLines.push('', '## [OBSOLETE KEYS — removed or renamed in en_US.lang; review and delete once migrated]');
            for (const k of obsolete) outLines.push(`# ${k} = ${target.entries.get(k).value}`);
        }
    }

    const content = outLines.join(src.eol).replace(/[\r\n]+$/, '');
    fs.writeFileSync(targetPath, content, 'utf8');
    const langMsg = `[LANG] Saved ${savedCount} edit(s) to shaders/lang/${locale}.lang (missing: ${remainingMissing})`;
    console.log(`[${formatTime(new Date().toISOString())}] ${langMsg}`);
    appendLog('lang', langMsg, 'ok');
    return { ok: true, locale, savedCount, blockedClonedCount, format: finalVer, remainingMissing };
}

/**
 * Dynamically builds the live Iris menu schema (screens, profiles, sliders, defaults, and discrete value lists)
 * from shaders/shaders.properties and shader option declarations across shaders/lib/, shaders/main/, and world-X/world.glsl.
 */
function getMenuSchema() {
    const propsPath = path.join(ROOT, 'shaders', 'shaders.properties');
    const screens = {};
    const profiles = [];
    const sliders = [];
    const defaults = {};
    const valueLists = {};

    if (fs.existsSync(propsPath)) {
        const raw = fs.readFileSync(propsPath, 'utf8');
        const unwrapped = raw.replace(/\\\r?\n/g, ' ');
        const colsMap = new Map();
        for (const m of unwrapped.matchAll(/^\s*(screen(?:\.[A-Za-z0-9_]+)?)\.columns\s*=\s*(\d+)/gm)) {
            colsMap.set(m[1], Number(m[2]));
        }
        for (const m of unwrapped.matchAll(/^\s*profile\.([A-Za-z0-9_]+)\s*=/gm)) {
            profiles.push(m[1]);
        }
        for (const m of unwrapped.matchAll(/^\s*sliders\s*=\s*(.+)$/gm)) {
            sliders.push(...m[1].trim().split(/\s+/).filter(Boolean));
        }
        for (const m of unwrapped.matchAll(/^\s*(screen(?:\.([A-Za-z0-9_]+))?)\s*=\s*(.+)$/gm)) {
            const [, fullKey, subName, rhs] = m;
            const id = subName || 'ROOT';
            const cols = colsMap.get(fullKey) ?? 2;
            const slots = rhs.trim().split(/\s+/).filter(Boolean);
            screens[id] = { id, cols, slots };
        }
    }

    // Collect option defaults & discrete [v1 v2 ...] value ranges across lib/, main/, and world-X/world.glsl
    const optFiles = [];
    function walkGlsl(dir) {
        if (!fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walkGlsl(full);
            else if (/\.glsl$/i.test(e.name)) optFiles.push(full);
        }
    }
    const shadersDir = path.join(ROOT, 'shaders');
    walkGlsl(path.join(shadersDir, 'lib'));
    walkGlsl(path.join(shadersDir, 'main'));
    if (fs.existsSync(shadersDir)) {
        for (const e of fs.readdirSync(shadersDir, { withFileTypes: true })) {
            if (e.isDirectory() && /^world-?\d+$/.test(e.name)) {
                const wg = path.join(shadersDir, e.name, 'world.glsl');
                if (fs.existsSync(wg)) optFiles.push(wg);
            }
        }
    }

    for (const f of optFiles) {
        const txt = fs.readFileSync(f, 'utf8');
        for (const line of txt.split(/\r?\n/)) {
            const rangeMatch = line.match(/\/\/[^\r\n]*\[([^\]]+)\]/);
            const vals = rangeMatch ? rangeMatch[1].trim().split(/\s+/).filter(Boolean) : null;

            const dm = line.match(/^\s*(\/\/\s*)?#define\s+([A-Za-z][A-Za-z0-9_]+)(?:\s+([^\s/]+))?/);
            if (dm) {
                const isCommented = Boolean(dm[1]);
                const opt = dm[2];
                const rawVal = dm[3];
                if (rawVal !== undefined && !isCommented) {
                    if (vals && vals.length > 0) {
                        defaults[opt] = rawVal;
                        valueLists[opt] = vals;
                    } else if (defaults[opt] === undefined) {
                        defaults[opt] = rawVal;
                    }
                } else if (rawVal === undefined && line.includes('//')) {
                    if (defaults[opt] === undefined) defaults[opt] = isCommented ? 'false' : 'true';
                    if (!valueLists[opt]) valueLists[opt] = ['false', 'true'];
                }
                continue;
            }

            const cm = line.match(/^\s*const\s+(int|float|bool)\s+([A-Za-z][A-Za-z0-9_]*)\s*=\s*([^;]+);/);
            if (cm) {
                const [, ctype, opt, cval] = cm;
                if (vals && vals.length > 0) {
                    defaults[opt] = cval.trim();
                    valueLists[opt] = vals;
                } else if (ctype === 'bool' && line.includes('//')) {
                    if (defaults[opt] === undefined) defaults[opt] = cval.trim();
                    if (!valueLists[opt]) valueLists[opt] = ['false', 'true'];
                } else if (defaults[opt] === undefined) {
                    defaults[opt] = cval.trim();
                }
            }
        }
    }

    return { rootScreen: 'ROOT', screens, profiles: [...new Set(profiles)], sliders: [...new Set(sliders)], defaults, valueLists };
}

function getGlslSpecInfo() {
    try {
        const cfg = loadPackConfig(ROOT);
        const caps = getSpecCapabilities(cfg.glslVersion);
        return {
            ...caps,
            stageOverrides: cfg.stageOverrides || {},
        };
    } catch {
        return { ...getSpecCapabilities('330 compatibility'), stageOverrides: {} };
    }
}

function getPackReleaseDefaults() {
    let packName = path.basename(ROOT);
    const cfgFile = resolvePackConfigPath(ROOT);
    if (fs.existsSync(cfgFile)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
            if (parsed.name) packName = parsed.name;
        } catch { /* ignore */ }
    }
    let version = '';
    const langPath = path.join(ROOT, 'shaders', 'lang', 'en_US.lang');
    if (fs.existsSync(langPath)) {
        const lang = fs.readFileSync(langPath, 'utf8');
        const m = lang.match(/^\s*screen\.DEBUG\s*=\s*.+?\s+(v[^\r\n]+)/m);
        if (m) version = m[1].trim();
    }
    return { packName, version };
}

// Embedded offline adaptive light/dark dashboard HTML
function renderDashboardHtml() {
    const relMeta = getPackReleaseDefaults();
    const escAttr = (s) => String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escAttr(relMeta.packName)} — Shader Dev &amp; Community Toolkit</title>
<style>
  :root {
    --bg: #f6f8fa; --surface: #ffffff; --border: #d0d7de; --text: #1f2328; --muted: #59636e;
    --pass: #1a7f37; --pass-bg: #dafbe1; --warn: #9a6700; --warn-bg: #fff8c5;
    --fail: #cf222e; --fail-bg: #ffebe9; --accent: #0969da; --accent-soft: rgba(9,105,218,0.16);
    --code-bg: #f0f3f6; --shadow: 0 1px 2px rgba(31,35,40,0.05); --page-max: 1460px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117; --surface: #161b22; --border: #30363d; --text: #e6edf3; --muted: #8b949e;
      --pass: #3fb950; --pass-bg: #12261e; --warn: #d29922; --warn-bg: #2b2111;
      --fail: #f85149; --fail-bg: #2d1619; --accent: #58a6ff; --accent-soft: rgba(88,166,255,0.22);
      --code-bg: #0b0f14; --shadow: 0 1px 3px rgba(0,0,0,0.28);
    }
  }
  * { box-sizing: border-box; }
  html { scrollbar-gutter: stable; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
  header { background: var(--surface); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 20; box-shadow: var(--shadow); }
  .header-top { max-width: var(--page-max); margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 10px 20px; }
  .header-brand { min-width: 0; flex: 1; }
  .header-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .top-nav { border-top: 1px solid var(--border); background: var(--surface); }
  .top-nav-inner { max-width: var(--page-max); margin: 0 auto; padding: 0 20px; display: flex; align-items: center; gap: 4px; overflow-x: auto; }
  .top-nav button.viewBtn { background: transparent; border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 9px 14px; font-size: 0.86rem; font-weight: 600; color: var(--muted); white-space: nowrap; }
  .top-nav button.viewBtn:hover { color: var(--text); background: var(--code-bg); }
  .top-nav button.viewBtn.active { background: transparent; color: var(--accent); border-bottom-color: var(--accent); }
  @media (max-width: 780px) { .header-top { flex-wrap: wrap; } }
  .pill.skipped { background: var(--code-bg); color: var(--muted); border: 1px solid var(--border); }
  .adv-drawer { background: var(--surface); border-bottom: 1px solid var(--border); padding: 12px 20px; }
  .adv-inner { max-width: var(--page-max); margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
  .area-grid { display: flex; flex-wrap: wrap; gap: 12px; font-size: 0.83rem; }
  .area-grid label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  h1 { margin: 0; font-size: 1.1rem; display: flex; align-items: center; gap: 10px; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-weight: 700; font-size: 0.78rem; letter-spacing: 0.03em; white-space: nowrap; }
  .pill.pass { background: var(--pass-bg); color: var(--pass); }
  .pill.warn { background: var(--warn-bg); color: var(--warn); }
  .pill.fail { background: var(--fail-bg); color: var(--fail); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button, input, select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 0.84rem; transition: border-color 0.12s, background 0.12s, color 0.12s; }
  button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { cursor: pointer; font-weight: 600; }
  button:hover { border-color: var(--accent); color: var(--accent); }
  button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.applyBtn { border-color: var(--warn); color: var(--warn); }
  button.applyBtn:hover { background: var(--warn); color: #fff; }
  button.dangerBtn { border-color: var(--fail); color: var(--fail); }
  button.dangerBtn:hover { background: var(--fail); color: #fff; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  main { max-width: var(--page-max); margin: 18px auto; padding: 0 20px 32px; display: grid; grid-template-columns: minmax(0, 1fr) 390px; gap: 18px; align-items: start; }
  main > section, main > aside { min-width: 0; }
  main.tools-grid { grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr); }
  main.menus-grid { grid-template-columns: minmax(0, 1fr) 390px; }
  @media (max-width: 1080px) { main, main.menus-grid, main.tools-grid { grid-template-columns: 1fr; } }
  .hidden { display: none !important; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; box-shadow: var(--shadow); }
  /* Dashboard KPI Summary Strip */
  .dash-kpi-grid { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .setup-banner { grid-column: 1 / -1; margin-bottom: 0; border-left: 4px solid var(--accent); }
  .setup-banner.lvl-warn { border-left-color: var(--warn); background: var(--warn-bg); }
  .setup-banner.lvl-fail { border-left-color: var(--fail); background: var(--fail-bg); }
  .setup-banner-list { margin: 8px 0 0; padding-left: 18px; font-size: 0.83rem; }
  .setup-banner-list li { margin: 3px 0; }
  @media (max-width: 960px) { .dash-kpi-grid { grid-template-columns: 1fr; } }
  .kpi-card { margin-bottom: 0; display: flex; flex-direction: column; justify-content: space-between; gap: 8px; }
  .kpi-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .kpi-big { font-size: 1.35rem; font-weight: 800; line-height: 1.2; display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .kpi-sub { font-size: 0.8rem; color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .dash-tr-list { display: flex; flex-direction: column; gap: 5px; margin-top: 2px; }
  .dash-tr-row { display: grid; grid-template-columns: 56px 1fr auto; align-items: center; gap: 8px; font-size: 0.79rem; padding: 3px 6px; border-radius: 6px; cursor: pointer; }
  .dash-tr-row:hover { background: var(--code-bg); }
  .dash-tr-bar { height: 6px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 999px; overflow: hidden; }
  .dash-tr-fill { height: 100%; background: var(--pass); }
  .dash-tr-fill.warn { background: var(--warn); }
  .dash-tr-fill.fail { background: var(--fail); }
  .sec-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .sec-title { font-weight: 700; font-size: 0.95rem; }
  .sec-sum { font-size: 0.84rem; color: var(--muted); margin-top: 4px; }
  .issues { list-style: none; padding: 0; margin: 10px 0 0; display: flex; flex-direction: column; gap: 6px; }
  .issue { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.8rem; padding: 6px 9px; border-radius: 6px; word-break: break-word; }
  .issue.err { background: var(--fail-bg); color: var(--fail); }
  .issue.warn { background: var(--warn-bg); color: var(--warn); }
  .meta { font-size: 0.8rem; color: var(--muted); display: flex; flex-wrap: wrap; gap: 14px; }
  .hist-item { border-top: 1px solid var(--border); padding: 8px 0; font-size: 0.8rem; }
  .hist-item:first-child { border-top: 0; padding-top: 0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 8px; margin-top: 10px; }
  .field { display: flex; flex-direction: column; gap: 3px; font-size: 0.78rem; color: var(--muted); }
  .field input, .field select { width: 100%; }
  .checks { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 0.82rem; }
  .checks label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; align-items: center; }
  .cmd-preview { margin-top: 8px; padding: 7px 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px; font-size: 0.78rem; word-break: break-all; color: var(--muted); }
  .console-wrap { position: sticky; top: 118px; }
  pre.console { margin: 10px 0 0; padding: 12px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.79rem; max-height: 68vh; overflow: auto; white-space: pre-wrap; word-break: break-word; }
  /* Persistent Full Terminal Log */
  .term-log { margin: 10px 0 0; padding: 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.77rem; height: 64vh; max-height: 68vh; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
  .term-entry { padding: 6px 8px; border-radius: 6px; background: var(--surface); border: 1px solid var(--border); border-left-width: 3px; }
  .term-entry.lvl-ok { border-left-color: var(--pass); }
  .term-entry.lvl-warn { border-left-color: var(--warn); }
  .term-entry.lvl-error { border-left-color: var(--fail); }
  .term-entry.lvl-info { border-left-color: var(--accent); }
  .term-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 0.72rem; color: var(--muted); margin-bottom: 3px; }
  .term-cat { font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
  .term-body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 0.77rem; color: var(--text); }
  main.lang-grid { grid-template-columns: 270px minmax(0, 1fr); align-items: start; }
  @media (max-width: 1080px) { main.lang-grid { grid-template-columns: 1fr; } }
  .tr-sidebar { position: sticky; top: 118px; max-height: calc(100vh - 134px); overflow-y: auto; padding: 10px; }
  .tr-group-btn { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 6px; text-align: left; padding: 6px 8px; margin-bottom: 4px; font-size: 0.8rem; font-weight: 500; background: transparent; border: 1px solid transparent; }
  .tr-group-btn:hover { background: var(--bg); border-color: var(--border); color: var(--text); }
  .tr-group-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .tr-group-btn.active .pill { background: rgba(255,255,255,0.22); color: #fff; }
  .tr-group-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tr-group-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px 10px; margin: 14px 0 6px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; }
  .tr-group-head:first-child { margin-top: 0; }
  .prog-bar { height: 8px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 999px; overflow: hidden; margin-top: 8px; }
  .prog-fill { height: 100%; background: var(--pass); transition: width 0.2s; }
  .tr-entry { padding: 10px 0; border-top: 1px solid var(--border); }
  .tr-entry:first-child { border-top: 0; padding-top: 4px; }
  .tr-entry-bar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
  .tr-entry-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; align-items: stretch; }
  @media (max-width: 820px) { .tr-entry-cols { grid-template-columns: 1fr; } }
  .tr-key { font-size: 0.78rem; font-weight: 700; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .tr-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .tr-en { font-size: 0.84rem; background: var(--code-bg); border: 1px solid var(--border); padding: 7px 9px; border-radius: 6px; display: block; white-space: pre-wrap; word-break: break-word; min-height: 36px; line-height: 1.45; }
  .tr-input { width: 100%; height: 100%; min-height: 36px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 9px; font-size: 0.84rem; font-family: inherit; line-height: 1.45; resize: vertical; }
  .tr-entry.is-locked { opacity: 0.62; }
  .tr-entry.is-locked .tr-input { background: var(--code-bg); color: var(--muted); cursor: not-allowed; resize: none; }
  .tr-key-link { cursor: pointer; text-decoration: underline dotted transparent; }
  .tr-key-link:hover { color: var(--accent); text-decoration-color: var(--accent); }
  .tr-focus-bar { margin-top: 8px; padding: 7px 10px; background: var(--accent-soft); border: 1px solid var(--accent); border-radius: 7px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.8rem; }
  .iris-edit-btn.is-locked, .iris-edit-btn:disabled { opacity: 0.36; cursor: not-allowed; border-style: dashed; }
  .iris-edit-btn.is-locked:hover, .iris-edit-btn:disabled:hover { border-color: var(--border); color: var(--muted); background: var(--surface); }
  .mb-subbar { display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 10px; min-height: 40px; padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid var(--border); overflow-x: auto; }
  .mb-subbar-left, .mb-subbar-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; white-space: nowrap; }
  .mb-guide-strip { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 30px; padding: 4px 10px; margin-bottom: 12px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 7px; font-size: 0.78rem; color: var(--muted); }
  .mb-edit-only.is-ghost { visibility: hidden; pointer-events: none; }
  .mb-layout-bar { margin-top: 12px; padding: 10px 12px; min-height: 54px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .mb-card { display: flex; align-items: center; gap: 10px; height: 54px; min-height: 54px; padding: 6px 12px; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 8px; cursor: grab; user-select: none; transition: border-color 0.12s, background 0.12s, opacity 0.12s; }
  .mb-card:active { cursor: grabbing; }
  .mb-card:hover { border-color: var(--accent); background: var(--code-bg); }
  .mb-card.is-screen { background: var(--code-bg); border-left: 3px solid var(--accent); }
  .mb-card.is-profile { border-left: 3px solid var(--pass); }
  .mb-card.is-empty { background: transparent; border-style: dashed; opacity: 0.72; }
  .mb-card.is-empty:hover { opacity: 1; border-color: var(--accent); }
  .mb-card.dragging { opacity: 0.35; border-style: dashed; border-color: var(--accent); }
  .mb-card.drag-over { outline: 2px solid var(--accent); outline-offset: -1px; background: var(--accent-soft); border-color: var(--accent); }
  .mb-handle { color: var(--muted); font-size: 1.05rem; line-height: 1; flex: 0 0 auto; cursor: grab; }
  .mb-card-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .mb-card-title { font-size: 0.87rem; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mb-card-sub { font-size: 0.73rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: flex; align-items: center; gap: 6px; }
  .mb-kind-tag { font-size: 0.65rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; padding: 1px 5px; border-radius: 4px; background: var(--code-bg); border: 1px solid var(--border); color: var(--muted); flex-shrink: 0; }
  .mb-card.is-screen .mb-kind-tag { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
  .mb-card.is-profile .mb-kind-tag { color: var(--pass); border-color: var(--pass); background: var(--pass-bg); }
  .mb-card-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
  .mb-open-btn { padding: 5px 10px; font-size: 0.78rem; font-weight: 600; background: var(--surface); color: var(--accent); border: 1px solid var(--border); border-radius: 6px; }
  .mb-open-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
  .mb-rm-btn { width: 30px; height: 30px; padding: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 1rem; line-height: 1; background: var(--surface); color: var(--muted); border: 1px solid var(--border); border-radius: 6px; }
  .mb-rm-btn:hover { border-color: var(--fail); color: var(--fail); background: var(--fail-bg); }
  .dim-patch-bar { margin-top: 10px; padding: 7px 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 10px; font-size: 0.8rem; min-height: 40px; }
  @media (max-width: 820px) { .dim-patch-bar { flex-wrap: wrap; } }
  .dim-patch-meta { display: flex; align-items: center; gap: 8px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .dim-patch-controls { display: flex; align-items: center; gap: 8px; flex-shrink: 0; white-space: nowrap; }
  details.adv-fold { margin-top: 10px; border-top: 1px solid var(--border); padding-top: 8px; }
  details.adv-fold > summary { cursor: pointer; font-size: 0.8rem; font-weight: 600; color: var(--muted); user-select: none; list-style: none; display: inline-flex; align-items: center; gap: 6px; }
  details.adv-fold > summary::-webkit-details-marker { display: none; }
  details.adv-fold > summary::before { content: "▸"; display: inline-block; transition: transform 0.12s; }
  details.adv-fold[open] > summary::before { transform: rotate(90deg); }
  details.adv-fold > summary:hover { color: var(--accent); }
  details.fold-card { padding: 0; overflow: hidden; }
  details.fold-card > summary { cursor: pointer; list-style: none; padding: 11px 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; user-select: none; }
  details.fold-card > summary::-webkit-details-marker { display: none; }
  details.fold-card > summary:hover { background: var(--code-bg); }
  .fold-card-body { padding: 0 16px 14px; border-top: 1px solid var(--border); }
  .fold-caret { color: var(--muted); font-size: 0.8rem; transition: transform 0.12s; display: inline-block; }
  details.fold-card[open] .fold-caret { transform: rotate(90deg); }
  /* Iris Menu Preview (built cleanly on existing adaptive light/dark theme) */
  .iris-shell { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 18px; }
  .iris-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
  .iris-crumb { font-size: 0.94rem; font-weight: 700; color: var(--text); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .iris-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; max-width: 100%; margin: 0 auto; }
  #menusView .iris-grid, #menusView .iris-tooltip, #langView .iris-grid, #langView .iris-tooltip { max-width: 100%; }
  #menusView .iris-slot-row, #menusView .iris-btn, #menusView .iris-slider-btn, #menusView .iris-slot-empty { height: 54px; min-height: 54px; }
  .iris-slot-empty { min-height: 46px; border-radius: 7px; border: 1px dashed var(--border); opacity: 0.45; }
  .iris-slot-row { display: flex; align-items: stretch; gap: 5px; min-height: 46px; }
  .iris-btn { position: relative; flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 46px; padding: 9px 14px; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 7px; font-size: 0.87rem; font-weight: 600; cursor: pointer; text-align: center; overflow: hidden; }
  .iris-btn:hover { border-color: var(--accent); color: var(--accent); background: var(--code-bg); }
  .iris-btn.is-screen { background: var(--code-bg); }
  .iris-btn.hl-miss, .iris-slider-btn.hl-miss { border-color: var(--warn); background: var(--warn-bg); color: var(--text); }
  .iris-btn.hl-err, .iris-slider-btn.hl-err { border-color: var(--fail); background: var(--fail-bg); color: var(--text); }
  .iris-btn .iris-badge { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); font-size: 0.72rem; font-weight: 700; padding: 1px 6px; border-radius: 999px; }
  .iris-badge.miss { background: var(--warn); color: #fff; }
  .iris-badge.err { background: var(--fail); color: #fff; }
  /* Interactive Iris Slider */
  .iris-slider-btn { position: relative; flex: 1; min-width: 0; min-height: 46px; display: flex; align-items: center; justify-content: center; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; user-select: none; }
  .iris-slider-btn:hover { border-color: var(--accent); }
  .iris-slider-fill { position: absolute; left: 0; top: 0; bottom: 0; background: var(--accent-soft); border-right: 2px solid var(--accent); pointer-events: none; transition: width 0.04s linear; }
  .iris-slider-label { position: relative; z-index: 1; padding: 0 12px; font-size: 0.86rem; font-weight: 600; pointer-events: none; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
  .iris-range { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: ew-resize; z-index: 2; }
  .iris-edit-btn { flex: 0 0 36px; padding: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 0.84rem; background: var(--surface); color: var(--muted); border: 1px solid var(--border); border-radius: 7px; }
  .iris-edit-btn:hover { border-color: var(--accent); color: var(--accent); background: var(--code-bg); }
  .iris-tooltip { max-width: 960px; margin: 16px auto 0; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; min-height: 98px; }
  .iris-tt-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; font-size: 0.86rem; font-weight: 700; color: var(--text); }
  .iris-tt-body { display: block; font-size: 0.84rem; line-height: 1.5; color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .iris-tt-note { margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--border); font-size: 0.77rem; color: var(--muted); display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  table.tr-stats-tbl { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 0.82rem; }
  table.tr-stats-tbl th, table.tr-stats-tbl td { text-align: left; padding: 6px 8px; border-top: 1px solid var(--border); }
  table.tr-stats-tbl th { color: var(--muted); font-weight: 600; border-top: 0; }
  table.tr-stats-tbl tbody tr { cursor: pointer; }
  table.tr-stats-tbl tbody tr:hover { background: var(--code-bg); }
  table.tr-stats-tbl tbody tr.active-loc { background: var(--pass-bg); }
  .tr-input.dirty { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .tr-input.bad { border-color: var(--fail); }
  .mc-a { color: #2da44e; font-weight: 600; } .mc-b { color: #0997b3; font-weight: 600; }
  .mc-c { color: #d1242f; font-weight: 600; } .mc-d { color: #a475f9; font-weight: 600; }
  .mc-e { color: #bf8700; font-weight: 600; } .mc-2 { color: #1a7f37; font-weight: 600; }
  .mc-9 { color: #3b82f6; font-weight: 600; }
  @media (prefers-color-scheme: dark) {
    .mc-a { color: #55ff55; } .mc-b { color: #55ffff; } .mc-c { color: #ff5555; }
    .mc-d { color: #ff55ff; } .mc-e { color: #ffff55; } .mc-2 { color: #00aa00; } .mc-9 { color: #5555ff; }
  }
</style>
</head>
<body>
<header>
  <div class="header-top">
    <div class="header-brand">
      <h1>
        <span>Shader Dev &amp; Community Toolkit</span>
        <span class="pill skipped" style="font-weight:600">${escAttr(relMeta.packName)}</span>
        <span id="statusPill" class="pill pass"><span class="dot"></span><span>CONNECTING</span></span>
      </h1>
      <div id="metaLine" class="meta">Waiting for scan...</div>
    </div>
    <div class="header-actions">
      <button id="pauseBtn">Pause Scan</button>
      <button id="advToggleBtn">Scan Controls</button>
      <button id="rescanBtn">Re-scan</button>
    </div>
  </div>
  <nav class="top-nav" aria-label="Primary views">
    <div class="top-nav-inner">
      <button class="viewBtn active" data-view="diag">Dashboard</button>
      <button class="viewBtn" data-view="menus">Menu &amp; Settings</button>
      <button class="viewBtn" data-view="lang">Translator</button>
      <button class="viewBtn" data-view="tools">Other Tools</button>
    </div>
  </nav>
</header>

<section id="advDrawer" class="adv-drawer hidden">
  <div class="adv-inner">
    <div class="sec-head" style="flex-wrap:wrap;gap:8px">
      <span class="sec-title">Advanced Scan Controls (Manual Editor Mode)</span>
      <div class="controls">
        <label style="font-size:0.82rem;display:inline-flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="advPauseChk"> Pause all auto-scanning</label>
        <label style="font-size:0.82rem;display:inline-flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="advAutoFixChk"> Auto-fix safe issues on save (EOF newlines &amp; wrapper parity)</label>
        <button id="runAutoFixBtn" class="applyBtn">Run Safe Auto-Fix Now</button>
      </div>
    </div>
    <div class="area-grid">
      <strong style="color:var(--muted)">Active scan areas:</strong>
      <label><input type="checkbox" class="areaChk" value="includes" checked> 1. Includes &amp; GLSL</label>
      <label><input type="checkbox" class="areaChk" value="worlds" checked> 2. World Wrappers</label>
      <label><input type="checkbox" class="areaChk" value="dimOptions" checked> 3. Dim Options</label>
      <label><input type="checkbox" class="areaChk" value="ids" checked> 4. Block/Entity IDs</label>
      <label><input type="checkbox" class="areaChk" value="contracts" checked> 5. Pipeline &amp; 2x8 Menus</label>
      <label><input type="checkbox" class="areaChk" value="lang" checked> 6. en_US.lang &amp; Stale Keys</label>
      <label><input type="checkbox" class="areaChk" value="docs" checked> 7. Docs &amp; SVG</label>
    </div>
    <div id="advNote" class="meta">Tip: Pause scanning or uncheck specific areas while refactoring files manually in your text editor. Auto-correction is strictly OFF unless enabled above.</div>
  </div>
</section>

<main id="diagView">
  <div id="dashSetupBanner" class="card setup-banner hidden"></div>
  <div class="dash-kpi-grid">
    <div class="card kpi-card">
      <div class="kpi-head"><span>Pack Health</span><span id="dashHealthPill" class="pill pass">CHECKING</span></div>
      <div id="dashHealthBig" class="kpi-big">Waiting for scan...</div>
      <div id="dashHealthSub" class="kpi-sub">Watching shaders/, .docs/, and tools/pack.config.json</div>
    </div>
    <div class="card kpi-card">
      <div class="kpi-head"><span>Pipeline &amp; Menus</span><span id="dashPipePill" class="pill pass">OK</span></div>
      <div id="dashPipeBig" class="kpi-big">—</div>
      <div id="dashPipeSub" class="kpi-sub">Includes, world wrappers, IDs, 2&times;8 screens</div>
    </div>
    <div class="card kpi-card">
      <div class="kpi-head">
        <span>Translation Summary</span>
        <span id="dashLangPill" class="pill pass">LOADING</span>
      </div>
      <div id="dashLangList" class="dash-tr-list"><span class="meta">Loading locales...</span></div>
      <div class="kpi-sub" style="justify-content:space-between">
        <span id="dashLangMeta">—</span>
        <button type="button" id="dashOpenLangBtn" style="padding:3px 9px;font-size:0.76rem">Open Translator &rarr;</button>
      </div>
    </div>
  </div>
  <section>
    <div class="card" style="padding:10px 14px">
      <div class="controls">
        <input id="searchBox" type="search" placeholder="Filter diagnostics or files... (press /)" style="flex:1;min-width:200px">
        <button class="filterBtn active" data-filter="all">All</button>
        <button class="filterBtn" data-filter="errors">Errors</button>
        <button class="filterBtn" data-filter="warnings">Warnings</button>
      </div>
    </div>
    <div id="sectionsCol"></div>
  </section>
  <aside>
    <div class="card">
      <div class="sec-head" style="margin-bottom:8px">
        <span class="sec-title">Live Scan History</span>
        <button type="button" id="dashOpenToolsBtn" style="padding:3px 8px;font-size:0.75rem">Tools &amp; Log &rarr;</button>
      </div>
      <div id="historyCol"></div>
    </div>
  </aside>
</main>

<main id="toolsView" class="tools-grid hidden">
  <section>
    <div class="tabs">
      <button class="toolTab active" data-tab="programs">Programs</button>
      <button class="toolTab" data-tab="glsl">GLSL Spec</button>
      <button class="toolTab" data-tab="dimensions">Dimensions</button>
      <button class="toolTab" data-tab="ids">Block &amp; Entity IDs</button>
      <button class="toolTab" data-tab="release">Release &amp; Audits</button>
    </div>

    <!-- PROGRAMS TAB -->
    <div id="tab-programs" class="toolPanel">
      <div class="card">
        <div class="sec-head" style="margin-bottom:4px">
          <span class="sec-title">Scaffold Any Program (<span class="mono">create-program.mjs</span>)</span>
          <span id="cpGlslBadge" class="pill pass">GLSL 330 compatibility</span>
        </div>
        <div id="cpGlslHint" class="sec-sum">Program stages are limited to the pack's active GLSL specification (change in GLSL Spec tab).</div>
        <div class="form-grid">
          <label class="field">Program Name<input id="cp-name" placeholder="gbuffers_custom / composite15 / voxy_custom"></label>
          <label class="field">Program Kind (--kind)<select id="cp-kind"><option value="auto">Auto (from name/preset)</option><option value="gbuffer">Gbuffer (RT 0,1,2,3)</option><option value="deferred">Deferred / Post (RT 0)</option><option value="shadow">Shadow (RT 0)</option><option id="cp-kind-compute" value="compute">Compute (.csh, GLSL 430+)</option><option value="custom">Custom / Minimal</option></select></label>
          <label class="field">Stages (optional)<input id="cp-stages" placeholder="auto (vsh,fsh | gsh | glsl)"></label>
        </div>
        <details class="adv-fold">
          <summary>Advanced &amp; Mod Overrides (optional)</summary>
          <div class="form-grid">
            <label class="field">Preset<input id="cp-preset" placeholder="auto or preset name"></label>
            <label class="field">Subdir under main/<input id="cp-subdir" placeholder="auto (gbuffers/shadow/modded)"></label>
            <label class="field">Per-Program GLSL Override<input id="cp-glsl" placeholder="auto (pack default) or e.g. 430 compatibility" oninput="renderGlslSpecUI()"></label>
            <label class="field">RENDERTARGETS<input id="cp-rt" placeholder="auto"></label>
            <label class="field">Extra Properties (#define)<input id="cp-define" placeholder="e.g. WATER or STAGE=2"></label>
            <label class="field">Custom Entry Point<input id="cp-entry" placeholder="void myMod_emit(...)"></label>
          </div>
          <div class="checks">
            <label><input type="checkbox" id="cp-novers"> Omit #version (--no-version)</label>
            <label><input type="checkbox" id="cp-root"> Root shaders/ (--root)</label>
            <label><input type="checkbox" id="cp-forceglsl"> Bypass GLSL spec guard (--force-glsl)</label>
            <label><input type="checkbox" id="cp-overwrite"> Allow overwrite (--overwrite)</label>
          </div>
        </details>
        <div class="btn-row">
          <button onclick="execCreateProgram(false)">Dry Run</button>
          <button class="applyBtn" onclick="execCreateProgram(true)">Apply</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Shift / Insert Numbered Passes (<span class="mono">shift-programs.mjs</span>)</div>
        <div class="form-grid">
          <label class="field">Stage<select id="sp-stage"><option>composite</option><option>deferred</option><option>prepare</option><option>begin</option><option>setup</option><option>shadowcomp</option></select></label>
          <label class="field">Mode<select id="sp-mode"><option value="at">Insert at index (--at)</option><option value="from">Shift range (--from / --by)</option></select></label>
          <label class="field">Index / From (0, N, end)<input id="sp-at" value="4"></label>
          <label class="field">Count / Delta (--by)<input id="sp-count" value="1"></label>
        </div>
        <details class="adv-fold">
          <summary>Range &amp; Boilerplate Options</summary>
          <div class="form-grid">
            <label class="field">Optional --to max<input id="sp-to" placeholder="optional"></label>
            <label class="field">RENDERTARGETS<input id="sp-rt" value="0"></label>
          </div>
          <div class="checks">
            <label><input type="checkbox" id="sp-create" checked> Create boilerplate (--create)</label>
          </div>
        </details>
        <div class="btn-row">
          <button onclick="execShiftPrograms(false)">Dry Run</button>
          <button class="applyBtn" onclick="execShiftPrograms(true)">Apply</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Promote / Mirror Program Across Worlds (<span class="mono">sync-worlds.mjs</span>)</div>
        <div class="form-grid">
          <label class="field">Program Name (blank = --mirror)<input id="pm-name" placeholder="composite15 or blank"></label>
          <label class="field">Source World (--from)<input id="pm-from" value="world0"></label>
        </div>
        <div class="btn-row">
          <button onclick="execPromote(false)">Dry Run</button>
          <button class="applyBtn" onclick="execPromote(true)">Apply</button>
        </div>
      </div>
    </div>

    <!-- GLSL SPEC TAB -->
    <div id="tab-glsl" class="toolPanel hidden">
      <div class="card">
        <div class="sec-head" style="margin-bottom:6px">
          <span class="sec-title">Active GLSL Specification</span>
          <span id="glslCurBadge" class="pill pass">Loading...</span>
        </div>
        <div class="sec-sum">Controls which shader stages can be scaffolded in Programs and audits breaking code hazards before changing versions. Shader logic is never auto-rewritten — breaking guards are reported so you can migrate manually.</div>
        <div id="glslStagePills" class="btn-row" style="margin-top:8px"></div>
      </div>

      <div class="card">
        <div class="sec-title">Upgrade / Change GLSL Specification (<span class="mono">set-glsl.mjs</span>)</div>
        <div class="sec-sum">Audits compatibility&rarr;core removals (gl_Vertex, matrices, attribute/varying, texture2D), downgrade conflicts, newly reserved keywords (sample, buffer, shared...), and macOS OpenGL 4.1 (GLSL 410) limits.</div>
        <div class="form-grid" style="grid-template-columns:1fr 1fr">
          <label class="field">Target GLSL Version
            <select id="glsl-ver" onchange="syncGlslProfileUI()">
              <option value="120">120 (OpenGL 2.1 — legacy)</option>
              <option value="130">130 (OpenGL 3.0)</option>
              <option value="150">150 (OpenGL 3.2 — Geometry)</option>
              <option value="330" selected>330 (OpenGL 3.3 — macOS safe)</option>
              <option value="400">400 (OpenGL 4.0 — Tessellation)</option>
              <option value="410">410 (OpenGL 4.1 — max macOS)</option>
              <option value="420">420 (OpenGL 4.2 — Images/Bindings)</option>
              <option value="430">430 (OpenGL 4.3 — Compute/SSBO)</option>
              <option value="450">450 (OpenGL 4.5)</option>
              <option value="460">460 (OpenGL 4.6)</option>
            </select>
          </label>
          <label class="field">Profile
            <select id="glsl-prof">
              <option value="compatibility" selected>compatibility (Iris default)</option>
              <option value="core">core (strict modern GLSL)</option>
            </select>
          </label>
        </div>
        <div class="checks">
          <label><input type="checkbox" id="glsl-headers" checked> Also rewrite #version headers in existing shaders (--update-headers)</label>
          <label><input type="checkbox" id="glsl-force"> Force apply despite breaking-change guards (--force)</label>
        </div>
        <div class="btn-row">
          <button onclick="runTool('set-glsl.mjs',['--status'])">Inspect Status</button>
          <button onclick="execSetGlsl(false)">Audit / Dry Run</button>
          <button class="applyBtn" onclick="execSetGlsl(true)">Apply GLSL Spec</button>
        </div>
      </div>
    </div>

    <!-- DIMENSIONS TAB -->
    <div id="tab-dimensions" class="toolPanel hidden">
      <div class="card">
        <div class="sec-title">Add / Promote Dimension (<span class="mono">sync-worlds.mjs --add-dimension</span>)</div>
        <div class="form-grid">
          <label class="field">Folder (e.g. world2 / world-6)<input id="ad-folder" placeholder="world2"></label>
          <label class="field">Display Name<input id="ad-name" placeholder="Aether"></label>
          <label class="field">Dimension IDs (--dim-ids)<input id="ad-dimids" placeholder="aether:the_aether"></label>
        </div>
        <details class="adv-fold">
          <summary>Template &amp; Menu Placement Options</summary>
          <div class="form-grid">
            <label class="field">Template World (--from)<input id="ad-from" value="world0"></label>
            <label class="field">Parent Screen<input id="ad-parent" value="CONFIGURATION"></label>
          </div>
          <div class="checks">
            <label><input type="checkbox" id="ad-movedim"> Detach existing dim IDs (--move-dim-ids)</label>
          </div>
        </details>
        <div class="btn-row">
          <button onclick="execAddDim(false)">Dry Run</button>
          <button class="applyBtn" onclick="execAddDim(true)">Apply</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Move / Renumber Dimension (<span class="mono">sync-worlds.mjs --move-dimension</span>)</div>
        <div class="form-grid">
          <label class="field">Source Folder<input id="md-old" placeholder="world2"></label>
          <label class="field">Target Folder (--to)<input id="md-new" placeholder="world-2"></label>
        </div>
        <div class="btn-row">
          <button onclick="execMoveDim(false)">Dry Run</button>
          <button class="applyBtn" onclick="execMoveDim(true)">Apply</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Delete Dimension (<span class="mono">sync-worlds.mjs --delete-dimension</span>)</div>
        <div class="form-grid">
          <label class="field">Target Folder<input id="dd-folder" placeholder="world2"></label>
          <label class="field">Reassign Dim IDs To (optional)<input id="dd-reassign" placeholder="world-1"></label>
        </div>
        <div class="btn-row">
          <button onclick="execDeleteDim(false)">Dry Run</button>
          <button class="dangerBtn" onclick="execDeleteDim(true)">Apply Delete</button>
        </div>
      </div>
    </div>

    <!-- BLOCK / ENTITY IDS TAB -->
    <div id="tab-ids" class="toolPanel hidden">
      <div class="card">
        <div class="sec-title">Inspect / Find Gap (<span class="mono">shift-ids.mjs</span>)</div>
        <div class="form-grid">
          <label class="field">Type<select id="id-type"><option value="block">block.properties</option><option value="entity">entity.properties</option></select></label>
          <label class="field">Range (A..B)<input id="id-range" value="12500..12530"></label>
          <label class="field">Gap Count<input id="id-gapcount" value="1"></label>
        </div>
        <div class="btn-row">
          <button onclick="execIdInspect('list')">List IDs</button>
          <button onclick="execIdInspect('gap')">Find Free Gap</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Insert / Shift IDs + Rewrite GLSL (<span class="mono">shift-ids.mjs</span>)</div>
        <div class="form-grid">
          <label class="field">At ID (--at)<input id="id-at" placeholder="12505"></label>
          <label class="field">Count (--count)<input id="id-count" value="1"></label>
          <label class="field">New Entry (--create)<input id="id-create" placeholder="minecraft:copper_bulb"></label>
        </div>
        <details class="adv-fold">
          <summary>Range Cap &amp; Comment (optional)</summary>
          <div class="form-grid">
            <label class="field">Max ID (--to)<input id="id-to" placeholder="12599"></label>
            <label class="field">Comment (--comment)<input id="id-comment" placeholder="Copper bulb"></label>
          </div>
        </details>
        <div class="btn-row">
          <button onclick="execIdShift(false)">Dry Run</button>
          <button class="applyBtn" onclick="execIdShift(true)">Apply</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Delete Block / Entity ID (<span class="mono">shift-ids.mjs --delete</span>)</div>
        <div class="sec-sum">Blocks deletion automatically if any GLSL shader still references the ID (unless --force is checked).</div>
        <div class="form-grid">
          <label class="field">ID to Delete (--delete)<input id="id-del" placeholder="12521"></label>
        </div>
        <div class="checks">
          <label><input type="checkbox" id="id-delforce"> Force delete even if referenced in GLSL (--force)</label>
        </div>
        <div class="btn-row">
          <button onclick="execIdDelete(false)">Dry Run</button>
          <button class="dangerBtn" onclick="execIdDelete(true)">Apply Delete</button>
        </div>
      </div>
    </div>

    <!-- RELEASE & AUDITS TAB -->
    <div id="tab-release" class="toolPanel hidden">
      <div class="card">
        <div class="sec-title">Build Publishable Release (<span class="mono">package-release.mjs</span>)</div>
        <div class="sec-sum">Creates a clean release .zip (excludes dev tools &amp; .docs; rewrites doc links to GitHub URLs).</div>
        <div class="form-grid">
          <label class="field">Shader Pack Name (--name)<input id="rel-name" value="${escAttr(relMeta.packName)}" placeholder="My Shaderpack"></label>
          <label class="field">Version Tag (blank = omit)<input id="rel-version" value="${escAttr(relMeta.version)}" placeholder="v1.0.0"></label>
        </div>
        <div class="btn-row">
          <button onclick="execPackageRelease(false)">Preview Release .zip</button>
          <button class="applyBtn" onclick="execPackageRelease(true)">Build Release .zip</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Read-Only Pack Audits</div>
        <div class="sec-sum">Inspect wrapper parity, per-dimension options, and registered program presets without touching disk.</div>
        <div class="btn-row">
          <button onclick="runTool('sync-dim-options.mjs',['--audit'])">Audit Dim Options</button>
          <button onclick="runTool('sync-worlds.mjs',['--check'])">Check Wrapper Parity</button>
          <button onclick="runTool('create-program.mjs',['--list-presets'])">List Program Presets</button>
          <button onclick="runTool('validate-pack.mjs',[])">Run Full Validator</button>
        </div>
      </div>
    </div>
  </section>

  <aside>
    <div class="card console-wrap">
      <div class="sec-head">
        <span class="sec-title">Live Terminal Log</span>
        <span id="cmdBadge" class="pill pass">IDLE</span>
      </div>
      <div id="cmdPreview" class="cmd-preview mono">Select any tool action on the left...</div>
      <div class="btn-row">
        <button type="button" class="logFilterBtn active" data-lf="all" style="padding:4px 8px;font-size:0.76rem">All</button>
        <button type="button" class="logFilterBtn" data-lf="tool" style="padding:4px 8px;font-size:0.76rem">Tools</button>
        <button type="button" class="logFilterBtn" data-lf="scan" style="padding:4px 8px;font-size:0.76rem">Scans</button>
        <label style="font-size:0.76rem;color:var(--muted);display:inline-flex;align-items:center;gap:4px;cursor:pointer;margin-left:auto"><input type="checkbox" id="termAutoScroll" checked> Auto-scroll</label>
        <button type="button" id="copyCmdBtn" style="padding:4px 8px;font-size:0.76rem">Copy Cmd</button>
        <button type="button" id="clearCmdBtn" style="padding:4px 8px;font-size:0.76rem">Clear Log</button>
      </div>
      <div id="termLog" class="term-log"><div class="meta">Loading live server terminal log...</div></div>
    </div>
  </aside>
</main>

<!-- TRANSLATOR STUDIO VIEW -->
<main id="langView" class="lang-grid hidden">
  <aside class="card tr-sidebar">
    <div class="sec-head" style="margin-bottom:8px">
      <span class="sec-title">Screen Groups</span>
      <span id="trGroupAlertCount" class="pill pass">0</span>
    </div>
    <div id="trGroupNav"></div>
  </aside>

  <section>
    <details id="trOverviewFold" class="card fold-card">
      <summary>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span class="fold-caret">&#9656;</span>
          <span class="sec-title">Locale Overview &amp; Batch Tools</span>
          <span id="trOverviewMeta" class="meta">Loading statistics...</span>
        </div>
        <button type="button" id="trRefreshStatsBtn" style="padding:3px 9px;font-size:0.76rem">Refresh</button>
      </summary>
      <div class="fold-card-body">
        <table class="tr-stats-tbl">
          <thead>
            <tr><th>Locale</th><th>Format</th><th>Coverage</th><th>Translated</th><th>Missing</th><th>Obsolete</th><th>Color Err</th></tr>
          </thead>
          <tbody id="trStatsTableBody"></tbody>
        </table>

        <div id="trToolsDrawer" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border)">
          <div class="btn-row" style="margin-top:0">
            <button type="button" onclick="runLangUtil(['--audit-source'])">Audit en_US Stale Keys</button>
            <button type="button" onclick="runLangUtil(['--check', val('trLocaleSelect') || 'all', '--list-missing', '--list-obsolete'])">Audit Selected Locale</button>
            <button type="button" onclick="runLangUtil(['--sync', val('trLocaleSelect')], false)">Dry-Run Sync</button>
            <button type="button" class="applyBtn" onclick="runLangUtil(['--sync', val('trLocaleSelect'), '--apply'], true)">Apply Sync</button>
            <button type="button" onclick="runLangUtil(['--auto-upgrade', val('trLocaleSelect')], false)">Dry-Run Auto-Upgrade</button>
            <button type="button" class="applyBtn" onclick="runLangUtil(['--auto-upgrade', val('trLocaleSelect'), '--apply'], true)">Apply Auto-Upgrade</button>
            <label style="font-size:0.78rem;color:var(--muted);display:inline-flex;align-items:center;gap:5px;margin-left:auto"><input type="checkbox" id="trBumpVer"> Force bump format on save</label>
          </div>
          <pre id="trUtilOut" class="console hidden" style="max-height:200px"></pre>
        </div>
      </div>
    </details>

    <div class="card">
      <div class="sec-head" style="flex-wrap:wrap;gap:8px">
        <div class="controls">
          <select id="trLocaleSelect" aria-label="Select locale"></select>
          <button type="button" id="trNewLocaleBtn">+ New</button>
          <span id="trStatsPill" class="pill pass">Loading...</span>
        </div>
        <div class="controls">
          <button type="button" id="trModeEditorBtn" class="active">Key Editor</button>
          <button type="button" id="trModePreviewBtn">Iris Menu Preview</button>
          <button type="button" id="trSaveBtn" class="applyBtn" disabled>Save Edits (0)</button>
        </div>
      </div>
      <div class="prog-bar" style="margin-top:10px"><div id="trProgFill" class="prog-fill" style="width:0%"></div></div>
    </div>

    <div id="trEditorControls" class="card">
      <div class="btn-row" style="margin-top:0">
        <input id="trSearch" type="search" placeholder="Search key, English, or translation... (press /)" style="flex:1;min-width:190px">
        <select id="trFilterSelect" title="Filter entries">
          <option value="all">Filter: All keys</option>
          <option value="missing">Filter: Missing</option>
          <option value="color">Filter: Color issues</option>
          <option value="same">Filter: Same as EN</option>
          <option value="dirty">Filter: Unsaved edits</option>
        </select>
        <select id="trSortSelect" title="Sort entries">
          <option value="menu">Sort: Menu order</option>
          <option value="issues">Sort: Issues first</option>
          <option value="az">Sort: A-Z</option>
        </select>
      </div>
      <div id="trDimPatchBar" class="dim-patch-bar hidden">
        <div class="dim-patch-meta">
          <span style="color:var(--muted)">Overworld (<strong class="mono" id="trBaseDimLabel">DIM0</strong>) &rarr; All Dims</span>
          <span id="trDimSyncPill" class="pill pass" style="font-size:0.72rem;padding:2px 8px">Synced</span>
        </div>
        <div class="dim-patch-controls">
          <button type="button" id="trPatchDimsBtn" class="applyBtn" style="padding:4px 10px;font-size:0.78rem">Patch All Dims</button>
          <label style="display:inline-flex;align-items:center;gap:4px;color:var(--muted);cursor:pointer"><input type="checkbox" id="trHideClonedChk" checked> Hide cloned dim keys</label>
        </div>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <span id="trPageInfo" class="meta"></span>
        <span style="margin-left:auto" class="controls">
          <button type="button" id="trPrevPage">&larr; Prev</button>
          <button type="button" id="trNextPage">Next &rarr;</button>
        </span>
      </div>
    </div>

    <div class="card" id="trTableWrap">
      <div class="sec-sum">Select a locale above to start translating with live Minecraft § color previews.</div>
    </div>

    <div class="card hidden" id="trPreviewWrap">
      <div class="iris-shell">
        <div class="iris-bar">
          <div class="iris-crumb">
            <button type="button" id="irisBackBtn" disabled>&larr; Back</button>
            <span id="irisBreadcrumb">Main Menu</span>
          </div>
          <div class="controls" style="font-size:0.78rem">
            <button type="button" id="irisResetValsBtn" class="hidden" style="padding:3px 8px;font-size:0.75rem">Reset Preview Values</button>
            <label style="display:inline-flex;align-items:center;gap:5px;color:var(--muted);cursor:pointer"><input type="checkbox" id="irisHighlightChk" checked> Highlight issues</label>
            <span class="pill warn" style="font-size:0.72rem">Amber = EN Fallback</span>
            <span class="pill fail" style="font-size:0.72rem">Red = § Color Error</span>
          </div>
        </div>
        <div id="irisGrid" class="iris-grid"></div>
        <div class="iris-tooltip">
          <div id="irisTtHead" class="iris-tt-head"><span>Hover an option to preview its tooltip</span></div>
          <div id="irisTtBody" class="iris-tt-body" style="color:var(--muted)">Missing keys fall back to en_US.lang exactly like Iris. Drag sliders or click toggles to test values live, click [Screen] buttons to navigate, or click &#9998; to jump to Key Editor.</div>
          <div id="irisTtNote" class="iris-tt-note hidden"></div>
        </div>
      </div>
    </div>
  </section>
</main>

<!-- MENU & SETTINGS WORKSPACE -->
<main id="menusView" class="menus-grid hidden">
  <section>
    <div class="card">
      <div class="iris-shell">
        <div class="iris-bar">
          <div class="iris-crumb">
            <button type="button" id="mbBackBtn" disabled>&larr; Back</button>
            <span id="mbBreadcrumb">Main Menu</span>
          </div>
          <div class="controls" style="font-size:0.8rem">
            <select id="mbScreenSelect" title="Jump to any screen" style="max-width:250px"></select>
            <span id="mbSlotPill" class="pill pass">0 / 16</span>
          </div>
        </div>
        <div class="mb-subbar">
          <div class="mb-subbar-left" style="font-size:0.82rem">
            <button type="button" id="mbModeEditBtn" class="active" style="padding:4px 10px;font-size:0.78rem">Layout Editor</button>
            <button type="button" id="mbModePreviewBtn" style="padding:4px 10px;font-size:0.78rem">Preview Only</button>
            <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;margin-left:4px"><input type="checkbox" id="mbShowTransChk" checked> Show translations</label>
          </div>
          <div class="mb-subbar-right" style="font-size:0.82rem">
            <label id="mbDragWrap" class="mb-edit-only" style="display:inline-flex;align-items:center;gap:5px;color:var(--muted)">Drag
              <select id="mbDragMode" style="padding:3px 7px;font-size:0.78rem"><option value="swap" selected>Swap slots</option><option value="insert">Insert &amp; shift</option></select>
            </label>
            <label id="mbColsWrap" class="mb-edit-only" style="display:inline-flex;align-items:center;gap:5px;color:var(--muted)">Cols
              <select id="mbEditCols" style="padding:3px 7px;font-size:0.78rem"><option value="1">1 (max 8)</option><option value="2" selected>2 (max 16)</option><option value="3">3 (max 24)</option></select>
            </label>
          </div>
        </div>
        <div class="mb-guide-strip">
          <span id="mbModeHint">Drag cards to arrange · Double-click or click Open on screens</span>
          <button type="button" id="mbResetValsBtn" class="hidden" style="padding:2px 8px;font-size:0.74rem">Reset Preview Values</button>
        </div>
        <div id="mbGrid" class="iris-grid"></div>
        <div id="mbLayoutBar" class="mb-layout-bar">
          <div id="mbEditBarInner" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;width:100%">
            <input id="mbAddTok" list="mbTokenSuggestions" placeholder="Add option, [SCREEN], or <profile>..." style="flex:1;min-width:190px">
            <datalist id="mbTokenSuggestions"></datalist>
            <button type="button" id="mbAddTokBtn">+ Add Slot</button>
            <button type="button" id="mbAddEmptyBtn">+ &lt;empty&gt;</button>
            <span style="margin-left:auto" class="controls">
              <button type="button" id="mbDryLayoutBtn">Dry Run Layout</button>
              <button type="button" id="mbSaveLayoutBtn" class="applyBtn" disabled>Apply Layout</button>
              <button type="button" id="mbDiscardLayoutBtn" disabled>Discard</button>
            </span>
          </div>
          <div id="mbPreviewBarInner" class="hidden" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;width:100%;font-size:0.82rem;color:var(--muted)">
            <span id="mbPreviewBarText">Pure Iris preview — switch back to Layout Editor to arrange slots or apply edits.</span>
            <button type="button" id="mbBackToEditorBtn" style="padding:4px 10px;font-size:0.78rem">Back to Layout Editor</button>
          </div>
        </div>
        <div class="iris-tooltip">
          <div id="mbTtHead" class="iris-tt-head"><span>Hover any slot card to inspect its ID &amp; tooltip</span></div>
          <div id="mbTtBody" class="iris-tt-body" style="color:var(--muted)">Drag any card onto another slot to swap or reorder it, add new tokens or &lt;empty&gt; spacers below, switch between 1&ndash;3 columns, or click Open on any [SCREEN] card to edit its sub-menu. (For live interactive sliders &amp; value testing, use the Translator preview.)</div>
          <div id="mbTtNote" class="iris-tt-note hidden"></div>
        </div>
      </div>
    </div>
  </section>

  <aside>
    <div class="tabs" style="margin-bottom:10px">
      <button type="button" class="mbTab active" data-mbtab="screens">Screens</button>
      <button type="button" class="mbTab" data-mbtab="global">Global Setting</button>
      <button type="button" class="mbTab" data-mbtab="dim">Dim Option</button>
    </div>

    <!-- INSPECTOR: SCREENS -->
    <div id="mb-panel-screens" class="mbPanel">
      <div class="card">
        <div class="sec-title">Create New Screen (<span class="mono">manage-screens.mjs</span>)</div>
        <div class="sec-sum">Adds a screen to shaders.properties (supports 1&ndash;3 columns via <span class="mono">screen.&lt;ID&gt;.columns</span>, up to cols&times;8 slots), links it to the parent screen, and writes en_US.lang keys.</div>
        <div class="form-grid" style="grid-template-columns:1fr 1fr">
          <label class="field">Screen ID<input id="mb-new-id" placeholder="MY_SCREEN"></label>
          <label class="field">Parent Screen<input id="mb-new-parent" value="ROOT" placeholder="ROOT / none"></label>
          <label class="field">Display Label<input id="mb-new-label" placeholder="My Screen"></label>
          <label class="field">Columns<select id="mb-new-cols"><option value="2" selected>2 (max 16)</option><option value="1">1 (max 8)</option><option value="3">3 (max 24)</option></select></label>
        </div>
        <details class="adv-fold">
          <summary>Tooltip &amp; Initial Slots (optional)</summary>
          <div class="form-grid" style="grid-template-columns:1fr">
            <label class="field">Tooltip Comment<input id="mb-new-comment" placeholder="Settings for my feature."></label>
            <label class="field">Initial Slots<input id="mb-new-slots" placeholder="&lt;empty&gt; &lt;empty&gt;"></label>
          </div>
        </details>
        <div class="btn-row">
          <button type="button" onclick="execCreateScreen(false)">Dry Run</button>
          <button type="button" class="applyBtn" onclick="execCreateScreen(true)">Apply Create</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Move Item Between Screens</div>
        <div class="form-grid" style="grid-template-columns:1fr">
          <label class="field">Item on Current Screen<select id="mb-mv-tok"></select></label>
          <label class="field">Destination Screen<select id="mb-mv-to"></select></label>
        </div>
        <div class="btn-row">
          <button type="button" onclick="execMoveMenuItem(false)">Dry Run</button>
          <button type="button" class="applyBtn" onclick="execMoveMenuItem(true)">Apply Move</button>
        </div>
      </div>

      <div class="card">
        <div class="sec-title">Delete Screen</div>
        <div class="form-grid" style="grid-template-columns:1fr">
          <label class="field">Target Screen ID<input id="mb-del-id" placeholder="MY_SCREEN"></label>
        </div>
        <div class="checks">
          <label><input type="checkbox" id="mb-del-force"> Force delete if non-empty (--force)</label>
        </div>
        <div class="btn-row">
          <button type="button" onclick="execDeleteScreen(false)">Dry Run</button>
          <button type="button" class="dangerBtn" onclick="execDeleteScreen(true)">Apply Delete</button>
        </div>
      </div>
    </div>

    <!-- INSPECTOR: GLOBAL SETTING -->
    <div id="mb-panel-global" class="mbPanel hidden">
      <div class="card">
        <div class="sec-title">Create Global Setting (<span class="mono">create-option.mjs</span>)</div>
        <div class="sec-sum">Adds #define/const to settings.glsl, wires it onto the target screen (+ optional slider), and adds en_US.lang keys.</div>
        <div class="form-grid" style="grid-template-columns:1fr 1fr">
          <label class="field">Option Name<input id="go-name" placeholder="MY_STRENGTH"></label>
          <label class="field">Target Screen<input id="go-screen" value="ROOT" placeholder="POST / ROOT"></label>
          <label class="field">Value Mode<select id="go-mode" onchange="syncOptionModeUI('go')"><option value="toggle">Boolean Toggle</option><option value="values">Explicit Values</option><option value="range">Linear Range</option><option value="formula">Math Formula</option></select></label>
          <label class="field">Default Value<input id="go-default" value="true" placeholder="true / 1.00"></label>
          <label class="field" style="grid-column:1/-1">Display Label<input id="go-label" placeholder="My effect strength"></label>
          <label class="field" style="grid-column:1/-1">Tooltip Comment<input id="go-comment" placeholder="Controls my effect intensity."></label>
        </div>
        <div id="go-box-values" class="form-grid hidden" style="grid-template-columns:1fr">
          <label class="field">Values (space-separated)<input id="go-values" placeholder="0 1 2 3" oninput="previewOptionValues('go')"></label>
        </div>
        <div id="go-box-range" class="form-grid hidden" style="grid-template-columns:1fr 1fr">
          <label class="field">Start<input id="go-start" value="0.00" oninput="previewOptionValues('go')"></label>
          <label class="field">End<input id="go-end" value="1.00" oninput="previewOptionValues('go')"></label>
          <label class="field">Step<input id="go-step" value="0.05" oninput="previewOptionValues('go')"></label>
          <label class="field">Decimals<input id="go-decimals" placeholder="auto" oninput="previewOptionValues('go')"></label>
        </div>
        <div id="go-box-formula" class="form-grid hidden" style="grid-template-columns:1fr 1fr">
          <label class="field" style="grid-column:1/-1">Formula (i, n, t, pow, sqrt, round...)<input id="go-formula" value="pow(2, i)" oninput="previewOptionValues('go')"></label>
          <label class="field">Count (n)<input id="go-count" value="7" oninput="previewOptionValues('go')"></label>
          <label class="field">Start i<input id="go-starti" value="1" oninput="previewOptionValues('go')"></label>
          <label class="field">Decimals<input id="go-fdecimals" value="0" oninput="previewOptionValues('go')"></label>
        </div>
        <div id="go-val-preview" class="cmd-preview mono hidden"></div>
        <div class="checks">
          <label><input type="checkbox" id="go-slider"> Register as slider (--slider)</label>
        </div>
        <details class="adv-fold">
          <summary>Labels, Prefix/Suffix &amp; GLSL Target</summary>
          <div class="form-grid" style="grid-template-columns:1fr 1fr">
            <label class="field" style="grid-column:1/-1">Value Labels (val=Text,...)<input id="go-vlabels" placeholder="0=Off,1=Low,2=High"></label>
            <label class="field">Prefix<input id="go-prefix" placeholder="optional"></label>
            <label class="field">Suffix<input id="go-suffix" placeholder="e.g. % or x"></label>
            <label class="field">Declaration<select id="go-const"><option value="">#define</option><option value="float">const float</option><option value="int">const int</option><option value="bool">const bool</option></select></label>
            <label class="field">Section<input id="go-section" placeholder="auto"></label>
            <label class="field" style="grid-column:1/-1">GLSL File<input id="go-file" placeholder="shaders/lib/settings.glsl"></label>
          </div>
        </details>
        <div class="btn-row">
          <button type="button" onclick="execCreateGlobalOption(false)">Dry Run</button>
          <button type="button" class="applyBtn" onclick="execCreateGlobalOption(true)">Apply</button>
        </div>
      </div>
    </div>

    <!-- INSPECTOR: DIMENSION OPTION + RESOLVER -->
    <div id="mb-panel-dim" class="mbPanel hidden">
      <div class="card">
        <div class="sec-title">Create Dimension Option + Resolver</div>
        <div class="sec-sum">Adds WORLD_&lt;X&gt; to worldResolver.glsl, all world*/world.glsl, DIM*_&lt;SUB&gt; screens + sliders, and en_US.lang.</div>
        <div class="form-grid" style="grid-template-columns:1fr 1fr">
          <label class="field">Suffix (WORLD_&lt;X&gt;)<input id="do-suffix" placeholder="FOG_HEIGHT"></label>
          <label class="field">Sub-screen<select id="do-subscreen"><option value="FLAGS">FLAGS</option><option value="BASIC">BASIC</option><option value="DAY">DAY</option><option value="NIGHT">NIGHT</option><option value="TWILIGHT">TWILIGHT</option><option value="CONSTANT">CONSTANT</option></select></label>
          <label class="field">Value Mode<select id="do-mode" onchange="syncOptionModeUI('do')"><option value="flag">0 / 1 Flag</option><option value="values">Explicit Values</option><option value="range">Linear Range</option><option value="formula">Math Formula</option></select></label>
          <label class="field">Default Value<input id="do-default" value="0" placeholder="0 / 0.50"></label>
          <label class="field" style="grid-column:1/-1">Display Label<input id="do-label" placeholder="Fog height"></label>
          <label class="field" style="grid-column:1/-1">Tooltip ({dim} template)<input id="do-comment" placeholder="Controls fog height in {dim}."></label>
        </div>
        <div id="do-box-values" class="form-grid hidden" style="grid-template-columns:1fr">
          <label class="field">Values (space-separated)<input id="do-values" placeholder="0 1 2" oninput="previewOptionValues('do')"></label>
        </div>
        <div id="do-box-range" class="form-grid hidden" style="grid-template-columns:1fr 1fr">
          <label class="field">Start<input id="do-start" value="0.00" oninput="previewOptionValues('do')"></label>
          <label class="field">End<input id="do-end" value="1.00" oninput="previewOptionValues('do')"></label>
          <label class="field">Step<input id="do-step" value="0.05" oninput="previewOptionValues('do')"></label>
          <label class="field">Decimals<input id="do-decimals" placeholder="auto" oninput="previewOptionValues('do')"></label>
        </div>
        <div id="do-box-formula" class="form-grid hidden" style="grid-template-columns:1fr 1fr">
          <label class="field" style="grid-column:1/-1">Formula (i, n, t, pow, sqrt, round...)<input id="do-formula" value="3 * i" oninput="previewOptionValues('do')"></label>
          <label class="field">Count (n)<input id="do-count" value="10" oninput="previewOptionValues('do')"></label>
          <label class="field">Start i<input id="do-starti" value="1" oninput="previewOptionValues('do')"></label>
          <label class="field">Decimals<input id="do-fdecimals" value="0" oninput="previewOptionValues('do')"></label>
        </div>
        <div id="do-val-preview" class="cmd-preview mono hidden"></div>
        <div class="checks">
          <label><input type="checkbox" id="do-slider"> Register as slider (--slider)</label>
        </div>
        <details class="adv-fold">
          <summary>Custom Value Labels &amp; Prefix/Suffix</summary>
          <div class="form-grid" style="grid-template-columns:1fr 1fr">
            <label class="field" style="grid-column:1/-1">Value Labels (val=Text,...)<input id="do-vlabels" placeholder="auto 0=Off,1=On for flags"></label>
            <label class="field">Prefix<input id="do-prefix" placeholder="optional"></label>
            <label class="field">Suffix<input id="do-suffixtxt" placeholder="optional"></label>
          </div>
        </details>
        <div class="btn-row">
          <button type="button" onclick="execCreateDimOption(false)">Dry Run</button>
          <button type="button" class="applyBtn" onclick="execCreateDimOption(true)">Apply</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="sec-head">
        <span class="sec-title">Action Output</span>
        <span id="mbCmdBadge" class="pill pass">IDLE</span>
      </div>
      <pre id="mbOutput" class="console" style="max-height:200px">Ready. Select any screen or setting action above (all actions default to Dry Run).</pre>
    </div>
  </aside>
</main>

<script>
let state = null;
let filterMode = 'all';
let searchTerm = '';
let lastCmd = '';
let termLogData = [];
let termLogFilter = 'all';

function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function val(id) { return (document.getElementById(id)?.value || '').trim(); }
function chk(id) { return Boolean(document.getElementById(id)?.checked); }

function renderTermLog() {
  const el = document.getElementById('termLog');
  if (!el) return;
  const rows = termLogData.filter((e) => {
    if (termLogFilter === 'all') return true;
    if (termLogFilter === 'tool') return e.category === 'tool' || e.category === 'lang' || e.category === 'autofix';
    if (termLogFilter === 'scan') return e.category === 'scan' || e.category === 'server';
    return true;
  });
  if (rows.length === 0) {
    el.innerHTML = '<div class="meta">No log entries yet' + (termLogFilter !== 'all' ? ' for this filter' : '') + '. Run any tool or edit a shader file to see live output here.</div>';
    return;
  }
  el.innerHTML = rows.map((e) => {
    const t = e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : (e.time || '');
    const lvl = e.level || 'info';
    return '<div class="term-entry lvl-' + esc(lvl) + '">' +
      '<div class="term-head"><span class="term-cat">[' + esc(e.category || 'log') + ']</span><span>' + esc(t) + '</span></div>' +
      '<pre class="term-body">' + esc(e.text || '') + '</pre>' +
    '</div>';
  }).join('');
  if (chk('termAutoScroll')) {
    el.scrollTop = el.scrollHeight;
  }
}

async function loadTermLogs() {
  try {
    const res = await fetch('/api/logs');
    const d = await res.json();
    termLogData = Array.isArray(d.logs) ? d.logs : [];
    renderTermLog();
  } catch { /* ignore */ }
}

function pushLocalLog(category, text, level = 'info') {
  termLogData.push({ id: Date.now(), timestamp: new Date().toISOString(), category, level, text });
  if (termLogData.length > 250) termLogData.shift();
  renderTermLog();
}

async function runTool(tool, args, confirmApply = false) {
  const q = (s) => (/[\\s"]/.test(s) ? '"' + s.replace(/"/g, '\\\\"') + '"' : s);
  const cmdStr = 'node tools/' + tool + (args.length ? ' ' + args.map(q).join(' ') : '');
  if (confirmApply && !window.confirm('Apply changes to disk?\\n\\n' + cmdStr)) return;

  lastCmd = cmdStr;
  document.getElementById('cmdPreview').textContent = '$ ' + cmdStr;
  const badge = document.getElementById('cmdBadge');
  badge.className = 'pill warn';
  badge.textContent = 'RUNNING...';

  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, args }),
    });
    const data = await res.json();
    if (data.error) {
      badge.className = 'pill fail';
      badge.textContent = 'ERROR';
      pushLocalLog('tool', '$ ' + cmdStr + '\\n[ERROR] ' + data.error, 'error');
      return;
    }
    badge.className = 'pill ' + (data.ok ? 'pass' : 'fail');
    badge.textContent = (data.ok ? 'EXIT 0' : 'EXIT ' + data.exitCode) + ' (' + data.durationMs + 'ms)';
  } catch (e) {
    badge.className = 'pill fail';
    badge.textContent = 'NETWORK ERR';
    pushLocalLog('tool', '$ ' + cmdStr + '\\n[NETWORK ERR] ' + String(e), 'error');
  }
}

function syncOptionModeUI(p) {
  const mode = val(p + '-mode');
  document.getElementById(p + '-box-values')?.classList.toggle('hidden', mode !== 'values');
  document.getElementById(p + '-box-range')?.classList.toggle('hidden', mode !== 'range');
  document.getElementById(p + '-box-formula')?.classList.toggle('hidden', mode !== 'formula');
  if (p === 'go') {
    const defEl = document.getElementById('go-default');
    if (mode === 'toggle' && defEl && defEl.value !== 'true' && defEl.value !== 'false') defEl.value = 'true';
    if (mode !== 'toggle' && defEl && (defEl.value === 'true' || defEl.value === 'false')) defEl.value = '';
  }
  previewOptionValues(p);
}

function previewOptionValues(p) {
  const el = document.getElementById(p + '-val-preview');
  if (!el) return;
  const mode = val(p + '-mode');
  if (mode === 'toggle' || mode === 'flag') {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  try {
    let vals = [];
    if (mode === 'values') {
      vals = val(p + '-values').split(/[\\s,]+/).filter(Boolean);
    } else if (mode === 'range') {
      const s = Number(val(p + '-start')), e = Number(val(p + '-end')), st = Number(val(p + '-step'));
      if (!Number.isFinite(s) || !Number.isFinite(e) || !Number.isFinite(st) || st === 0) throw new Error('Enter valid start, end, and step');
      const decRaw = val(p + '-decimals');
      const inferD = (x) => (String(x).match(/\\.(\\d+)/)?.[1]?.length || 0);
      const dec = decRaw !== '' ? Number(decRaw) : Math.max(inferD(val(p + '-start')), inferD(val(p + '-end')), inferD(val(p + '-step')));
      const steps = Math.floor(Math.abs(e - s) / Math.abs(st) + 1e-9) + 1;
      if (steps < 2 || steps > 256) throw new Error('Range count (' + steps + ') must be 2..256');
      for (let k = 0; k < steps; k++) {
        const v = s + st * k;
        if ((st > 0 && v > e + 1e-9) || (st < 0 && v < e - 1e-9)) break;
        vals.push((Math.abs(v) < 1e-12 ? 0 : v).toFixed(dec));
      }
    } else if (mode === 'formula') {
      const expr = val(p + '-formula');
      const cnt = Number(val(p + '-count'));
      const sI = Number(val(p + '-starti') || 0);
      const decRaw = val(p + '-fdecimals');
      if (!expr || !Number.isInteger(cnt) || cnt < 2 || cnt > 256) throw new Error('Count must be 2..256');
      if (/[^0-9A-Za-z_+\\-*/%().,?:<>=!&|\\s]/.test(expr)) throw new Error('Unsupported formula character');
      const fn = new Function('i', 'n', 't', 'const {abs,ceil,floor,round,pow,sqrt,cbrt,exp,log,log2,log10,min,max,sin,cos,tan,PI,E}=Math; return (' + expr + ');');
      for (let k = 0; k < cnt; k++) {
        const res = Number(fn(sI + k, cnt, cnt > 1 ? k / (cnt - 1) : 0));
        if (!Number.isFinite(res)) throw new Error('Non-finite value at step ' + k);
        vals.push(decRaw !== '' ? res.toFixed(Number(decRaw)) : String(Number(res.toFixed(6))));
      }
    }
    const sample = vals.length <= 14 ? vals.join(' ') : (vals.slice(0, 8).join(' ') + ' ... ' + vals.slice(-4).join(' '));
    el.textContent = 'Preview (' + vals.length + ' values): [' + sample + ']';
  } catch (err) {
    el.textContent = 'Preview error: ' + err.message;
  }
}

function appendOptionValueArgs(p, args) {
  const mode = val(p + '-mode');
  if (mode === 'toggle') {
    args.push('--type', 'toggle');
  } else if (mode === 'flag') {
    args.push('--values', '0 1');
  } else if (mode === 'values') {
    if (val(p + '-values')) args.push('--values', val(p + '-values'));
  } else if (mode === 'range') {
    args.push('--start', val(p + '-start'), '--end', val(p + '-end'), '--step', val(p + '-step'));
    if (val(p + '-decimals') !== '') args.push('--decimals', val(p + '-decimals'));
  } else if (mode === 'formula') {
    args.push('--formula', val(p + '-formula'), '--count', val(p + '-count'), '--start-i', val(p + '-starti') || '0');
    if (val(p + '-fdecimals') !== '') args.push('--decimals', val(p + '-fdecimals'));
  }
}

function execCreateGlobalOption(apply) {
  const name = val('go-name');
  if (!name) return alert('Enter an option name first.');
  const args = [name, '--screen', val('go-screen') || 'ROOT'];
  appendOptionValueArgs('go', args);
  if (val('go-default') !== '') args.push('--default', val('go-default'));
  if (val('go-label')) args.push('--label', val('go-label'));
  if (val('go-comment')) args.push('--comment', val('go-comment'));
  if (chk('go-slider')) args.push('--slider');
  if (val('go-vlabels')) args.push('--value-labels', val('go-vlabels'));
  if (val('go-prefix')) args.push('--prefix', val('go-prefix'));
  if (val('go-suffix')) args.push('--suffix', val('go-suffix'));
  if (val('go-const')) args.push('--const', val('go-const'));
  if (val('go-file')) args.push('--file', val('go-file'));
  if (val('go-section')) args.push('--section', val('go-section'));
  if (apply) args.push('--apply');
  runMenuWorkspaceTool('create-option.mjs', args, apply);
}

function execCreateDimOption(apply) {
  const suffix = val('do-suffix');
  if (!suffix) return alert('Enter a dimension option suffix first (e.g. FOG_HEIGHT).');
  const args = ['--add-option', suffix, '--subscreen', val('do-subscreen') || 'BASIC'];
  appendOptionValueArgs('do', args);
  if (val('do-default') !== '') args.push('--default', val('do-default'));
  if (val('do-label')) args.push('--label', val('do-label'));
  if (val('do-comment')) args.push('--comment', val('do-comment'));
  if (chk('do-slider')) args.push('--slider');
  if (val('do-vlabels')) args.push('--value-labels', val('do-vlabels'));
  if (val('do-prefix')) args.push('--prefix', val('do-prefix'));
  if (val('do-suffixtxt')) args.push('--suffix', val('do-suffixtxt'));
  if (apply) args.push('--apply');
  runMenuWorkspaceTool('sync-dim-options.mjs', args, apply);
}

function execPackageRelease(apply) {
  const args = apply ? ['--release'] : ['--dry-run', '--release'];
  const name = val('rel-name');
  const ver = val('rel-version');
  if (name) args.push('--name', name);
  if (ver) args.push('--version', ver);
  else args.push('--no-version');
  runTool('package-release.mjs', args, apply);
}

function execShiftPrograms(apply) {
  const args = ['--stage', val('sp-stage')];
  if (val('sp-mode') === 'at') {
    args.push('--at', val('sp-at') || '0', '--count', val('sp-count') || '1');
    if (chk('sp-create')) args.push('--create');
  } else {
    args.push('--from', val('sp-at') || '0', '--by', val('sp-count') || '1');
    if (val('sp-to')) args.push('--to', val('sp-to'));
  }
  if (val('sp-rt')) args.push('--rendertargets', val('sp-rt'));
  if (apply) args.push('--apply');
  runTool('shift-programs.mjs', args, apply);
}

function execCreateProgram(apply) {
  const name = val('cp-name');
  if (!name) return alert('Enter a program name first.');
  const args = [name];
  if (val('cp-kind') && val('cp-kind') !== 'auto') args.push('--kind', val('cp-kind'));
  if (val('cp-preset')) args.push('--preset', val('cp-preset'));
  if (val('cp-stages')) args.push('--stages', val('cp-stages'));
  if (val('cp-subdir')) args.push('--subdir', val('cp-subdir'));
  if (val('cp-glsl')) args.push('--glsl', val('cp-glsl'));
  if (val('cp-rt')) args.push('--rendertargets', val('cp-rt'));
  if (val('cp-define')) args.push('--define', val('cp-define'));
  if (val('cp-entry')) args.push('--entry', val('cp-entry'));
  if (chk('cp-novers')) args.push('--no-version');
  if (chk('cp-root')) args.push('--root');
  if (chk('cp-forceglsl')) args.push('--force-glsl');
  if (chk('cp-overwrite')) args.push('--overwrite');
  if (apply) args.push('--apply');
  runTool('create-program.mjs', args, apply);
}

let glslSpecInfo = null;

function syncGlslProfileUI() {
  const num = Number(val('glsl-ver') || 330);
  const profEl = document.getElementById('glsl-prof');
  if (!profEl) return;
  profEl.disabled = num < 150;
}

function renderGlslSpecUI() {
  if (!glslSpecInfo) return;
  const specTxt = 'GLSL ' + glslSpecInfo.glslVersion;
  const curB = document.getElementById('glslCurBadge');
  const cpB = document.getElementById('cpGlslBadge');
  if (curB) curB.textContent = specTxt;
  if (cpB) cpB.textContent = specTxt;

  const pills = document.getElementById('glslStagePills');
  if (pills) {
    pills.innerHTML = (glslSpecInfo.stages || []).map((s) => {
      const cls = s.allowed ? 'pass' : 'warn';
      const icon = s.allowed ? '&#10003;' : '&#10005;';
      return '<span class="pill ' + cls + '" style="font-size:0.75rem" title="Requires GLSL >= ' + s.minVersion + '">' + icon + ' ' + esc(s.name) + ' (.' + esc(s.ext) + ', ' + s.minVersion + '+)</span>';
    }).join('');
  }

  // Enforce active GLSL spec (or explicit per-program GLSL override) in Create Program UI
  const computeOpt = document.getElementById('cp-kind-compute');
  const overrideRaw = val('cp-glsl');
  const overrideNum = Number((overrideRaw.match(/^(\\d{3})/) || ['', '0'])[1]) || 0;
  const effectiveNum = overrideNum >= 120 ? overrideNum : glslSpecInfo.number;
  const allowCompute = effectiveNum >= 430;
  if (computeOpt) {
    computeOpt.disabled = !allowCompute;
    computeOpt.textContent = allowCompute
      ? 'Compute (.csh, GLSL 430+)'
      : 'Compute (.csh — needs GLSL 430+; set per-program override or upgrade pack)';
    const kindSel = document.getElementById('cp-kind');
    if (!allowCompute && kindSel && kindSel.value === 'compute') kindSel.value = 'auto';
  }
  const allowedExts = (glslSpecInfo.stages || []).filter((s) => effectiveNum >= s.minVersion).map((s) => s.ext);
  const stagesInput = document.getElementById('cp-stages');
  if (stagesInput) {
    stagesInput.placeholder = 'auto (allowed: ' + allowedExts.join(', ') + ', glsl, json)';
  }
  const hint = document.getElementById('cpGlslHint');
  if (hint) {
    const blocked = (glslSpecInfo.stages || []).filter((s) => effectiveNum < s.minVersion).map((s) => s.name + ' (' + s.minVersion + '+)');
    hint.textContent = blocked.length
      ? ('Active spec: ' + specTxt + '. Blocked by default: ' + blocked.join(', ') + '. Programs can also opt into a per-program GLSL version (applied identically across all linked stages) via Advanced -> Per-Program GLSL Override.')
      : ('Active spec: ' + (overrideRaw || glslSpecInfo.glslVersion) + '. All shader stages (including Tessellation & Compute) are unlocked; all linked stages of a program share the same #version.');
  }

  // Sync selector defaults to current spec on first load
  const verEl = document.getElementById('glsl-ver');
  const profEl = document.getElementById('glsl-prof');
  if (verEl && !verEl.dataset.touched) {
    verEl.value = String(glslSpecInfo.number);
    verEl.dataset.touched = '1';
  }
  if (profEl && !profEl.dataset.touched) {
    profEl.value = glslSpecInfo.profile || 'compatibility';
    profEl.dataset.touched = '1';
  }
  syncGlslProfileUI();
}

async function loadGlslSpecInfo() {
  try {
    const res = await fetch('/api/glsl-info');
    if (res.ok) {
      glslSpecInfo = await res.json();
      renderGlslSpecUI();
    }
  } catch { /* ignore */ }
}

let packSetupInfo = null;
let packSetupDismissed = false;

function renderPackSetupBanner() {
  const el = document.getElementById('dashSetupBanner');
  if (!el || !packSetupInfo) return;
  const info = packSetupInfo;
  const needsSetup = !info.hasShaders || !info.hasConfig;
  const hasCompatWarn = info.status === 'incompatible' || info.status === 'partial';
  if ((!needsSetup && !hasCompatWarn) || (packSetupDismissed && !needsSetup)) {
    el.classList.add('hidden');
    return;
  }

  el.classList.remove('hidden', 'lvl-warn', 'lvl-fail');
  if (info.status === 'incompatible') el.classList.add('lvl-fail');
  else if (hasCompatWarn) el.classList.add('lvl-warn');

  let html = '';
  if (!info.hasShaders && info.status === 'uninitialized') {
    html += '<div class="sec-head">' +
      '<span class="sec-title">New Shaderpack Setup — No <span class="mono">shaders/</span> Folder Found</span>' +
      '<span class="pill warn">UNINITIALIZED</span>' +
    '</div>' +
    '<div class="sec-sum">Scaffold a ready-to-run Iris shaderpack skeleton and write <span class="mono">' + esc(info.recommendedConfigRel) + '</span> in one step (dry-run supported).</div>' +
    '<div class="form-grid" style="grid-template-columns:1.2fr 1fr 1fr">' +
      '<label class="field">Pack Name<input id="setup-name" placeholder="My Shaderpack"></label>' +
      '<label class="field">Architecture Layout<select id="setup-layout"><option value="wrapper-main" selected>wrapper-main (Multi-dim SDV macro style)</option><option value="flat">flat (Standard Iris shaders/)</option></select></label>' +
      '<label class="field">Base GLSL Spec<select id="setup-glsl"><option value="330 compatibility" selected>330 compatibility (macOS safe)</option><option value="410 compatibility">410 compatibility</option><option value="430 compatibility">430 compatibility (Compute)</option><option value="460 core">460 core (Modern)</option></select></label>' +
    '</div>' +
    '<div class="checks"><label><input type="checkbox" id="setup-skills" checked> Also install toolkit AI agent skills into <span class="mono">.agents/skills/</span> (--sync-agent-skills)</label></div>' +
    '<div class="btn-row">' +
      '<button type="button" onclick="execBannerInit(true, false)">Preview Scaffold (Dry Run)</button>' +
      '<button type="button" class="applyBtn" onclick="execBannerInit(true, true)">Scaffold New Pack</button>' +
    '</div>' +
    '<pre id="setupBannerOut" class="console hidden" style="max-height:170px"></pre>';
  } else {
    const title = info.status === 'incompatible'
      ? 'Incompatible Shaderpack Architecture Detected'
      : (!info.hasConfig
        ? ('Initialize Pack Configuration (<span class="mono">' + esc(info.recommendedConfigRel) + '</span>)')
        : 'Architecture Compatibility Notice (Non-SDV Pipeline)');
    const pillCls = info.status === 'incompatible' ? 'fail' : (hasCompatWarn ? 'warn' : 'pass');
    const pillTxt = info.status === 'incompatible' ? 'INCOMPATIBLE' : (hasCompatWarn ? 'PARTIAL COMPAT' : 'SETUP RECOMMENDED');
    html += '<div class="sec-head">' +
      '<span class="sec-title">' + title + '</span>' +
      '<div class="controls">' +
        '<span class="pill ' + pillCls + '">' + pillTxt + '</span>' +
        (!needsSetup ? '<button type="button" id="setupDismissBtn" style="padding:2px 8px;font-size:0.74rem">Dismiss</button>' : '') +
      '</div>' +
    '</div>';

    if (info.hasShaders && !info.hasConfig) {
      html += '<div class="sec-sum">Auto-detected <strong class="mono">' + esc(info.detectedLayout || 'flat') + '</strong> layout on <strong class="mono">GLSL ' + esc(info.glslVersion || '330 compatibility') + '</strong>' + (info.worldCount ? (' (' + info.worldCount + ' world folders)') : '') + '. Save <span class="mono">' + esc(info.recommendedConfigRel) + '</span> to lock in presets and mod overrides.</div>';
    }
    if (info.warnings && info.warnings.length > 0) {
      html += '<div class="sec-sum" style="color:var(--text);font-weight:600;margin-top:6px">The toolkit will not attempt to alter or convert your shaderpack structure:</div>';
      html += '<ul class="setup-banner-list">' + info.warnings.map((w) => '<li>' + esc(w.message) + '</li>').join('') + '</ul>';
    }
    if (hasCompatWarn && (info.compatibleFeatures?.length || info.incompatibleFeatures?.length)) {
      html += '<div class="meta" style="margin-top:8px;flex-direction:column;gap:4px">';
      if (info.compatibleFeatures?.length) html += '<div><strong>Safe to use:</strong> ' + esc(info.compatibleFeatures.join(' · ')) + '</div>';
      if (info.incompatibleFeatures?.length) html += '<div><strong>Not applicable / avoid:</strong> ' + esc(info.incompatibleFeatures.join(' · ')) + '</div>';
      html += '</div>';
    }
    if (info.hasShaders && !info.hasConfig && info.status !== 'incompatible') {
      html += '<div class="checks"><label><input type="checkbox" id="setup-skills"> Also install toolkit AI agent skills into <span class="mono">.agents/skills/</span></label></div>' +
        '<div class="btn-row">' +
          '<button type="button" onclick="execBannerInit(false, false)">Preview Auto-Detect (Dry Run)</button>' +
          '<button type="button" class="applyBtn" onclick="execBannerInit(false, true)">Initialize ' + esc(info.recommendedConfigRel) + '</button>' +
        '</div>' +
        '<pre id="setupBannerOut" class="console hidden" style="max-height:170px"></pre>';
    }
  }
  el.innerHTML = html;
  const disBtn = document.getElementById('setupDismissBtn');
  if (disBtn) disBtn.addEventListener('click', () => { packSetupDismissed = true; renderPackSetupBanner(); });
}

async function loadPackSetup() {
  try {
    const res = await fetch('/api/pack-setup');
    if (res.ok) {
      packSetupInfo = await res.json();
      renderPackSetupBanner();
    }
  } catch { /* ignore */ }
}

async function execBannerInit(isScaffold, apply) {
  const args = [];
  if (isScaffold) {
    args.push('--scaffold', '--layout', val('setup-layout') || 'wrapper-main', '--glsl', val('setup-glsl') || '330 compatibility');
    if (val('setup-name')) args.push('--name', val('setup-name'));
  }
  if (chk('setup-skills')) args.push('--sync-agent-skills');
  if (apply) args.push('--apply');
  const q = (s) => (/[\\s"]/.test(s) ? '"' + s.replace(/"/g, '\\\\"') + '"' : s);
  const cmdStr = 'node tools/init-pack.mjs' + (args.length ? ' ' + args.map(q).join(' ') : '');
  if (apply && !window.confirm('Run setup and write files to disk?\\n\\n' + cmdStr)) return;
  const outEl = document.getElementById('setupBannerOut');
  if (outEl) { outEl.classList.remove('hidden'); outEl.textContent = '$ ' + cmdStr + '\\nRunning...'; }
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'init-pack.mjs', args }),
  });
  const data = await res.json();
  if (outEl) {
    outEl.textContent = '$ ' + cmdStr + '\\n\\n' + ([data.stdout, data.stderr, data.error].filter(Boolean).join('\\n') || '(no output)');
  }
  if (apply && data.ok) {
    await loadPackSetup();
    await loadGlslSpecInfo();
    await fetch('/api/scan', { method: 'POST' });
  }
}

async function execSetGlsl(apply) {
  const num = Number(val('glsl-ver') || 330);
  const prof = val('glsl-prof') || 'compatibility';
  const spec = num < 150 ? String(num) : (num + ' ' + prof);
  const args = ['--to', spec];
  if (chk('glsl-headers')) args.push('--update-headers');
  if (chk('glsl-force')) args.push('--force');
  if (apply) args.push('--apply');
  await runTool('set-glsl.mjs', args, apply);
  if (apply) {
    const verEl = document.getElementById('glsl-ver');
    const profEl = document.getElementById('glsl-prof');
    if (verEl) delete verEl.dataset.touched;
    if (profEl) delete profEl.dataset.touched;
    await loadGlslSpecInfo();
  }
}

function execPromote(apply) {
  const name = val('pm-name');
  const args = name ? ['--promote', name] : ['--mirror'];
  if (val('pm-from')) args.push('--from', val('pm-from'));
  if (apply) args.push('--apply');
  runTool('sync-worlds.mjs', args, apply);
}

function execAddDim(apply) {
  const folder = val('ad-folder');
  if (!folder) return alert('Enter a target folder (e.g. world2 or world-6).');
  const args = ['--add-dimension', folder];
  if (val('ad-name')) args.push('--name', val('ad-name'));
  if (val('ad-dimids')) args.push('--dim-ids', val('ad-dimids'));
  if (val('ad-from')) args.push('--from', val('ad-from'));
  if (val('ad-parent')) args.push('--parent-screen', val('ad-parent'));
  if (chk('ad-movedim')) args.push('--move-dim-ids');
  if (apply) args.push('--apply');
  runTool('sync-worlds.mjs', args, apply);
}

function execMoveDim(apply) {
  const o = val('md-old'), n = val('md-new');
  if (!o || !n) return alert('Enter both source and target folders.');
  const args = ['--move-dimension', o, '--to', n];
  if (apply) args.push('--apply');
  runTool('sync-worlds.mjs', args, apply);
}

function execDeleteDim(apply) {
  const f = val('dd-folder');
  if (!f) return alert('Enter target folder to delete.');
  const args = ['--delete-dimension', f];
  if (val('dd-reassign')) args.push('--reassign-dim-ids', val('dd-reassign'));
  if (apply) args.push('--apply');
  runTool('sync-worlds.mjs', args, apply);
}

function execIdInspect(mode) {
  const args = ['--type', val('id-type')];
  if (mode === 'list') {
    args.push('--list');
    if (val('id-range')) args.push('--range', val('id-range'));
  } else {
    args.push('--find-gap', val('id-range') || '12500..12599', '--count', val('id-gapcount') || '1');
  }
  runTool('shift-ids.mjs', args, false);
}

function execIdShift(apply) {
  const at = val('id-at');
  if (!at) return alert('Enter --at ID first.');
  const args = ['--type', val('id-type'), '--at', at, '--count', val('id-count') || '1'];
  if (val('id-to')) args.push('--to', val('id-to'));
  if (val('id-create')) args.push('--create', val('id-create'));
  if (val('id-comment')) args.push('--comment', val('id-comment'));
  if (apply) args.push('--apply');
  runTool('shift-ids.mjs', args, apply);
}

function execIdDelete(apply) {
  const id = val('id-del');
  if (!id) return alert('Enter an ID to delete.');
  const args = ['--type', val('id-type'), '--delete', id];
  if (chk('id-delforce')) args.push('--force');
  if (apply) args.push('--apply');
  runTool('shift-ids.mjs', args, apply);
}

async function runLangUtil(args, confirmApply = false) {
  const q = (s) => (/[\\s"]/.test(s) ? '"' + s.replace(/"/g, '\\\\"') + '"' : s);
  const cmdStr = 'node tools/sync-lang.mjs ' + args.map(q).join(' ');
  if (confirmApply && !window.confirm('Apply translation tool changes to disk?\\n\\n' + cmdStr)) return;
  const outEl = document.getElementById('trUtilOut');
  outEl.classList.remove('hidden');
  outEl.textContent = '$ ' + cmdStr + '\\nRunning...';
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'sync-lang.mjs', args }),
  });
  const data = await res.json();
  outEl.textContent = '$ ' + cmdStr + '\\n\\n' + ([data.stdout, data.stderr, data.error].filter(Boolean).join('\\n') || '(no output)');
  if (confirmApply && data.ok) {
    await loadLangList(val('trLocaleSelect'));
  }
}

function execCloneDim(apply) {
  const loc = val('trLocaleSelect');
  const fromD = val('cd-from'), toD = val('cd-to'), fn = val('cd-fromname'), tn = val('cd-toname');
  if (!loc || !fromD || !toD || !fn || !tn) return alert('Select a locale and fill in from/to screens and names.');
  const args = ['--clone-dim', loc, '--from', fromD, '--to', toD, '--from-name', fn, '--to-name', tn];
  if (apply) args.push('--apply');
  runLangUtil(args, apply);
}

function render() {
  if (!state || !state.report) return;
  const r = state.report;
  const pill = document.getElementById('statusPill');
  const cls = state.paused ? 'warn' : (!r.ok ? 'fail' : (r.warningCount > 0 ? 'warn' : 'pass'));
  const label = state.paused ? 'PAUSED' : (!r.ok ? 'FAIL' : (r.warningCount > 0 ? 'PASS (WARNINGS)' : 'PASS'));
  pill.className = 'pill ' + cls;
  pill.innerHTML = '<span class="dot"></span><span>' + label + '</span>';

  const trig = (state.triggers || []).join(', ') + (state.extraTriggerCount ? ' (+' + state.extraTriggerCount + ' more)' : '');
  const disabledArr = state.disabledChecks || [];
  document.getElementById('metaLine').innerHTML =
    '<span>Scan #' + state.scanId + '</span>' +
    '<span>' + r.errorCount + ' error(s), ' + r.warningCount + ' warning(s)</span>' +
    '<span>' + r.durationMs + 'ms</span>' +
    '<span>Trigger: <span class="mono">' + esc(trig) + '</span></span>' +
    (disabledArr.length ? '<span>Skipped: ' + esc(disabledArr.join(', ')) + '</span>' : '') +
    (state.autoFixOnSave ? '<span style="color:var(--warn)">Auto-Fix: ON</span>' : '');

  const pauseBtn = document.getElementById('pauseBtn');
  pauseBtn.textContent = state.paused ? 'Resume Scan' : 'Pause Scan';
  pauseBtn.classList.toggle('active', Boolean(state.paused));
  document.getElementById('advPauseChk').checked = Boolean(state.paused);
  document.getElementById('advAutoFixChk').checked = Boolean(state.autoFixOnSave);
  document.querySelectorAll('.areaChk').forEach((c) => {
    c.checked = !disabledArr.includes(c.value);
  });

  const q = searchTerm.trim().toLowerCase();
  const secHtml = r.sections.map((sec) => {
    const errs = (filterMode === 'warnings' ? [] : sec.errors).filter((i) => !q || i.message.toLowerCase().includes(q));
    const warns = (filterMode === 'errors' ? [] : sec.warnings).filter((i) => !q || i.message.toLowerCase().includes(q));
    const pillCls = sec.status;
    const pillTxt = sec.status === 'skipped'
      ? 'SKIPPED'
      : (sec.status === 'fail' ? sec.errors.length + ' error(s)' : (sec.status === 'warn' ? sec.warnings.length + ' warn(s)' : 'OK'));
    const items = [
      ...errs.map((i) => '<li class="issue err">[ERROR] ' + esc(i.message) + '</li>'),
      ...warns.map((i) => '<li class="issue warn">[WARN]  ' + esc(i.message) + '</li>'),
    ].join('');
    return '<div class="card">' +
      '<div class="sec-head"><span class="sec-title">' + esc(sec.title) + '</span><span class="pill ' + pillCls + '">' + pillTxt + '</span></div>' +
      '<div class="sec-sum">' + esc(sec.summary) + '</div>' +
      (items ? '<ul class="issues">' + items + '</ul>' : '') +
      '</div>';
  }).join('');
  document.getElementById('sectionsCol').innerHTML = secHtml;

  const histHtml = (state.history || []).map((h) => {
    const c = !h.ok ? 'fail' : (h.warningCount > 0 ? 'warn' : 'pass');
    const t = new Date(h.timestamp).toLocaleTimeString();
    return '<div class="hist-item">' +
      '<div style="display:flex;justify-content:space-between;align-items:center">' +
        '<span>#' + h.scanId + ' &middot; ' + t + ' (' + h.durationMs + 'ms)</span>' +
        '<span class="pill ' + c + '">' + h.errorCount + 'E / ' + h.warningCount + 'W</span>' +
      '</div>' +
      '<div class="mono" style="color:var(--muted);margin-top:3px;word-break:break-all">' +
        esc(h.triggers.join(', ') + (h.extraTriggerCount ? ' (+' + h.extraTriggerCount + ')' : '')) +
      '</div>' +
    '</div>';
  }).join('');
  document.getElementById('historyCol').innerHTML = histHtml;
  renderDashboardSummary();
}

function renderDashboardSummary() {
  if (!state || !state.report) return;
  const r = state.report;
  const cls = state.paused ? 'warn' : (!r.ok ? 'fail' : (r.warningCount > 0 ? 'warn' : 'pass'));
  const hPill = document.getElementById('dashHealthPill');
  if (hPill) {
    hPill.className = 'pill ' + cls;
    hPill.textContent = state.paused ? 'PAUSED' : (!r.ok ? 'FAIL' : (r.warningCount > 0 ? 'WARN' : 'ALL CLEAR'));
    document.getElementById('dashHealthBig').innerHTML =
      '<span>' + r.errorCount + ' err · ' + r.warningCount + ' warn</span>' +
      '<span class="meta" style="font-weight:500">(' + r.durationMs + 'ms)</span>';
    const passCnt = r.sections.filter((s) => s.status === 'pass').length;
    const skipCnt = r.sections.filter((s) => s.status === 'skipped').length;
    document.getElementById('dashHealthSub').innerHTML =
      '<span>' + passCnt + '/' + r.sections.length + ' checks passing' + (skipCnt ? ' · ' + skipCnt + ' skipped' : '') + '</span>' +
      '<span>' + (state.autoFixOnSave ? 'Auto-Fix: ON' : 'Watcher: ' + (state.paused ? 'Paused' : 'Active')) + '</span>';
  }

  const secById = new Map(r.sections.map((s) => [s.id, s]));
  const worldSec = secById.get('worlds');
  const contractSec = secById.get('contracts');
  const idSec = secById.get('ids');
  const pipeHasErr = [worldSec, contractSec, idSec].some((s) => s && s.status === 'fail');
  const pipeHasWarn = [worldSec, contractSec, idSec].some((s) => s && s.status === 'warn');
  const pPill = document.getElementById('dashPipePill');
  if (pPill) {
    pPill.className = 'pill ' + (pipeHasErr ? 'fail' : (pipeHasWarn ? 'warn' : 'pass'));
    pPill.textContent = pipeHasErr ? 'ISSUES' : (pipeHasWarn ? 'WARN' : 'HEALTHY');
    const dimM = worldSec && worldSec.summary ? worldSec.summary.match(/(\\d+)\\s+world/i) : null;
    const scrM = contractSec && contractSec.summary ? contractSec.summary.match(/(\\d+)\\s+menu screen/i) : null;
    const bigParts = [];
    if (dimM) bigParts.push(dimM[1] + ' Dims');
    if (scrM) bigParts.push(scrM[1] + ' Screens');
    document.getElementById('dashPipeBig').textContent = bigParts.length ? bigParts.join(' · ') : (r.sections.length + ' Areas');
    document.getElementById('dashPipeSub').textContent = (contractSec && contractSec.summary) || (worldSec && worldSec.summary) || 'Pipeline invariants verified';
  }
}

function renderDashboardLangSummary(d) {
  if (!d) return;
  const pill = document.getElementById('dashLangPill');
  const listEl = document.getElementById('dashLangList');
  const metaEl = document.getElementById('dashLangMeta');
  if (!pill || !listEl || !metaEl) return;

  const missSrc = (d.missingInSource || []).length;
  const staleSrc = (d.staleInSource || []).length;
  const anyColorErr = d.locales.some((l) => l.colorErrors > 0);
  const anyMissing = d.locales.some((l) => l.missing > 0);
  pill.className = 'pill ' + ((missSrc > 0 || anyColorErr) ? 'fail' : ((staleSrc > 0 || anyMissing) ? 'warn' : 'pass'));
  pill.textContent = missSrc > 0 ? (missSrc + ' EN MISS') : (anyColorErr ? 'COLOR ERR' : (staleSrc > 0 ? (staleSrc + ' STALE') : (d.sourceFormat || 'IN SYNC')));

  metaEl.textContent = 'en_US ' + (d.sourceFormat || '') + ' · ' + d.totalKeys + ' keys · ' + d.locales.length + ' locale(s)';

  if (!d.locales.length) {
    listEl.innerHTML = '<span class="meta">Only en_US.lang present. Click Open Translator UI to add locales.</span>';
    return;
  }
  listEl.innerHTML = d.locales.slice(0, 4).map((l) => {
    const cls = l.colorErrors > 0 ? 'fail' : (l.missing > 0 ? 'warn' : 'pass');
    const detail = l.colorErrors > 0 ? ('!' + l.colorErrors + ' err') : (l.pct + '%');
    return '<div class="dash-tr-row" data-dashloc="' + esc(l.locale) + '" title="Open ' + esc(l.locale) + ' in Translator UI (' + l.present + '/' + l.total + ', ' + l.missing + ' missing)">' +
      '<strong class="mono">' + esc(l.locale) + '</strong>' +
      '<div class="dash-tr-bar"><div class="dash-tr-fill ' + (cls === 'pass' ? '' : cls) + '" style="width:' + Math.min(100, Number(l.pct) || 0) + '%"></div></div>' +
      '<span class="pill ' + cls + '" style="padding:1px 7px;font-size:0.71rem">' + esc(detail) + '</span>' +
    '</div>';
  }).join('') + (d.locales.length > 4 ? '<div class="meta">+' + (d.locales.length - 4) + ' more locale(s)</div>' : '');

  listEl.querySelectorAll('.dash-tr-row').forEach((row) => {
    row.addEventListener('click', () => {
      const loc = row.dataset.dashloc;
      switchView('lang', true);
      loadLangList(loc);
    });
  });
}

// ============================================================================
// Translator Studio Frontend
// ============================================================================
let trData = null;
let trDirty = new Map(); // key -> editedValue
let trGroup = 'ALL';
let trFilter = 'all';
let trSort = 'menu';
let trSearch = '';
let trFocusedFamily = null; // { id, label, match(key) }
let trHideClonedDims = true;
let trPage = 0;
const TR_PAGE_SIZE = 40;

function buildKeyFamily(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return null;
  if (s === 'profile.' || s.startsWith('profile.')) {
    return { id: 'profile.*', label: 'profile.*', match: (k) => k.startsWith('profile.') };
  }
  const scrM = s.match(/^screen\\.([A-Za-z0-9_]+?)(?:\\.comment)?$/);
  if (scrM) {
    const id = scrM[1];
    return {
      id: 'screen.' + id,
      label: 'screen.' + id,
      match: (k) => k === 'screen.' + id || k === 'screen.' + id + '.comment',
    };
  }
  const optM = s.match(/^(?:option|value|prefix|suffix)\\.([A-Za-z0-9_]+?)(?:\\.comment|\\.[^.]+)?$/);
  const optName = optM ? optM[1] : s.replace(/\\.comment$/, '');
  return {
    id: 'option.' + optName,
    label: 'option.' + optName,
    match: (k) => (
      k === 'option.' + optName ||
      k === 'option.' + optName + '.comment' ||
      k.startsWith('value.' + optName + '.') ||
      k === 'prefix.' + optName ||
      k === 'suffix.' + optName
    ),
  };
}

function renderMcColored(text) {
  const parts = String(text).split(/(§[0-9a-fr])/gi);
  let curCls = '';
  let out = '';
  for (const p of parts) {
    if (/^§r$/i.test(p)) { curCls = ''; continue; }
    if (/^§([0-9a-f])$/i.test(p)) { curCls = 'mc-' + p[1].toLowerCase(); continue; }
    out += curCls ? '<span class="' + curCls + '">' + esc(p) + '</span>' : esc(p);
  }
  return out;
}

function checkColorClient(key, enVal, trVal) {
  if (!key.endsWith('.comment') || !trVal) return null;
  const enOpens = (enVal.match(/§[0-9a-f]/gi) || []).map((c) => c.toLowerCase());
  const trOpens = (trVal.match(/§[0-9a-f]/gi) || []).map((c) => c.toLowerCase());
  const trResets = (trVal.match(/§r/gi) || []).length;
  if (trOpens.length !== trResets) return 'Unbalanced § tags (' + trOpens.length + ' color vs ' + trResets + ' §r)';
  const a = [...enOpens].sort().join(',');
  const b = [...trOpens].sort().join(',');
  if (a !== b) return 'Color mismatch: expected [' + (a || 'none') + '], found [' + (b || 'none') + ']';
  return null;
}

let trListCache = null;

function renderLangStatsOverview(d, activeLocale) {
  if (!d) return;
  const missSrc = (d.missingInSource || []).length;
  const staleSrc = (d.staleInSource || []).length;
  const srcPill = missSrc > 0
    ? '<span class="pill fail">' + missSrc + ' missing in en_US.lang</span>'
    : (staleSrc > 0 ? '<span class="pill warn">' + staleSrc + ' stale in en_US.lang</span>' : '<span class="pill pass">en_US.lang in sync</span>');
  document.getElementById('trOverviewMeta').innerHTML =
    '<span>Reference: <strong>en_US.lang ' + esc(d.sourceFormat || '') + '</strong></span>' +
    '<span><strong>' + d.totalKeys + '</strong> keys (' + d.screenKeys + ' screen + ' + d.optionKeys + ' option/value/profile)</span>' +
    srcPill;

  const tbody = document.getElementById('trStatsTableBody');
  const enRow = '<tr data-loc="en_US" class="' + (activeLocale === 'en_US' ? 'active-loc' : '') + '">' +
    '<td><strong class="mono">en_US</strong> <span style="font-size:0.74rem;color:var(--muted)">(reference)</span></td>' +
    '<td class="mono">' + esc(d.sourceFormat || '') + '</td>' +
    '<td><span class="pill pass">100.0%</span></td>' +
    '<td>' + d.totalKeys + ' / ' + d.totalKeys + '</td>' +
    '<td>' + missSrc + '</td>' +
    '<td>' + staleSrc + '</td>' +
    '<td style="color:var(--muted)">0</td>' +
  '</tr>';
  tbody.innerHTML = enRow + d.locales.map((l) => {
    const cls = l.colorErrors > 0 ? 'fail' : (l.missing > 0 ? 'warn' : 'pass');
    return '<tr data-loc="' + esc(l.locale) + '" class="' + (l.locale === activeLocale ? 'active-loc' : '') + '">' +
      '<td><strong class="mono">' + esc(l.locale) + '</strong></td>' +
      '<td class="mono">' + esc(l.format) + '</td>' +
      '<td><span class="pill ' + cls + '">' + l.pct + '%</span></td>' +
      '<td>' + l.present + ' / ' + l.total + '</td>' +
      '<td>' + l.missing + '</td>' +
      '<td>' + (l.obsolete || 0) + '</td>' +
      '<td style="color:' + (l.colorErrors > 0 ? 'var(--fail)' : 'var(--muted)') + '">' + l.colorErrors + '</td>' +
    '</tr>';
  }).join('');
  tbody.querySelectorAll('tr').forEach((tr) => {
    tr.addEventListener('click', () => {
      const loc = tr.dataset.loc;
      if (loc) {
        trGroup = 'ALL';
        document.getElementById('trLocaleSelect').value = loc;
        loadLangLocale(loc);
        renderLangStatsOverview(trListCache, loc);
      }
    });
  });
}

async function loadLangList(selectLocale = null, loadEntries = true) {
  const res = await fetch('/api/lang/list');
  const d = await res.json();
  trListCache = d;
  renderDashboardLangSummary(d);
  const sel = document.getElementById('trLocaleSelect');
  sel.innerHTML = '<option value="en_US">en_US (Authoritative Reference &middot; ' + esc(d.sourceFormat || '') + ')</option>' +
    d.locales.map((l) =>
      '<option value="' + esc(l.locale) + '">' + esc(l.locale) + ' (' + l.pct + '% &middot; ' + esc(l.format) + ')</option>'
    ).join('');
  const target = selectLocale || 'en_US';
  if (target) {
    if (![...sel.options].some((o) => o.value === target)) {
      sel.innerHTML += '<option value="' + esc(target) + '">' + esc(target) + ' (new)</option>';
    }
    sel.value = target;
    renderLangStatsOverview(d, target);
    if (loadEntries) await loadLangLocale(target);
  } else {
    renderLangStatsOverview(d, null);
  }
}

async function loadLangLocale(locale) {
  trDirty.clear();
  trFocusedFamily = null;
  trPage = 0;
  updateSaveBtn();
  const res = await fetch('/api/lang/entries?locale=' + encodeURIComponent(locale));
  trData = await res.json();
  renderLangStudio();
  if (trViewMode === 'preview') {
    await ensureIrisSchema();
    renderIrisPreview();
  }
}

function updateSaveBtn() {
  const btn = document.getElementById('trSaveBtn');
  if (trData && trData.readOnly) {
    btn.textContent = 'Read-only (en_US)';
    btn.disabled = true;
    return;
  }
  btn.textContent = 'Save Edits (' + trDirty.size + ')';
  btn.disabled = trDirty.size === 0;
}

function computeLiveGroupStats() {
  const map = new Map();
  const baseId = 'DIM' + ((trData && trData.baseDimTag) || '0');
  for (const g of trData.groups || []) {
    const isLockedDim = /^DIMn?\\d+$/.test(g.id) && g.id !== baseId;
    map.set(g.id, { id: g.id, label: g.label, isLockedDim, total: 0, present: 0, missing: 0, colorErrors: 0, sameCount: 0, mismatches: 0, lockedMissing: 0, lockedColorErrors: 0 });
  }
  for (const e of trData.entries) {
    if (trHideClonedDims && e.isClonedDim) continue;
    const g = map.get(e.groupId);
    if (!g) continue;
    g.total++;
    const curVal = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
    if (e.isClonedDim) {
      if (e.dimSyncMismatch) g.mismatches++;
      if (!curVal) {
        g.missing++;
        g.lockedMissing++;
      } else {
        g.present++;
        if (checkColorClient(e.key, e.en, curVal)) { g.colorErrors++; g.lockedColorErrors++; }
      }
      continue;
    }
    if (!curVal) {
      g.missing++;
    } else {
      g.present++;
      if (checkColorClient(e.key, e.en, curVal)) g.colorErrors++;
      else if (curVal === e.en && /[A-Za-z]{3,}/.test(e.en)) g.sameCount++;
    }
  }
  return [...map.values()].filter((g) => g.total > 0);
}

function renderGroupSidebar(liveGroups) {
  const totalAlerts = liveGroups.filter((g) => g.colorErrors > 0 || g.missing > 0 || g.mismatches > 0).length;
  const ac = document.getElementById('trGroupAlertCount');
  ac.className = 'pill ' + (liveGroups.some((g) => g.colorErrors > 0) ? 'fail' : (totalAlerts > 0 ? 'warn' : 'pass'));
  ac.textContent = totalAlerts > 0 ? totalAlerts + ' alert' : 'All OK';

  const nav = document.getElementById('trGroupNav');
  const allMissing = liveGroups.reduce((s, g) => s + g.missing, 0);
  const allColor = liveGroups.reduce((s, g) => s + g.colorErrors, 0);
  const allBadgeCls = allColor > 0 ? 'fail' : (allMissing > 0 ? 'warn' : 'pass');
  const allBadgeTxt = allColor > 0 ? ('! ' + allColor) : (allMissing > 0 ? (allMissing + ' miss') : 'OK');

  let html = '<button type="button" class="tr-group-btn' + (trGroup === 'ALL' ? ' active' : '') + '" data-gid="ALL">' +
    '<span class="tr-group-name"><strong>All Screens</strong></span>' +
    '<span class="pill ' + allBadgeCls + '">' + allBadgeTxt + '</span>' +
  '</button>';

  for (const g of liveGroups) {
    const cls = g.colorErrors > 0 ? 'fail' : ((g.missing > 0 || g.mismatches > 0) ? 'warn' : 'pass');
    let txt = g.colorErrors > 0 ? ('! ' + g.colorErrors) : (g.missing > 0 ? (g.missing + ' miss') : 'OK');
    if (g.isLockedDim && !trHideClonedDims) {
      if (g.mismatches > 0) txt = '&#128274; Patch ' + g.mismatches;
      else if (g.colorErrors > 0) txt = '&#128274; !' + g.colorErrors;
      else if (g.missing > 0) txt = '&#128274; ' + g.missing + ' miss';
      else txt = '&#128274; OK';
    }
    const tip = g.isLockedDim
      ? (g.label + ' (' + g.present + '/' + g.total + ' · Name/description editable; options locked to Overworld' + (g.mismatches > 0 ? ', ' + g.mismatches + ' need patch' : '') + ')')
      : (g.label + ' (' + g.present + '/' + g.total + ', ' + g.colorErrors + ' color err)');
    html += '<button type="button" class="tr-group-btn' + (trGroup === g.id ? ' active' : '') + '" data-gid="' + esc(g.id) + '" title="' + esc(tip) + '">' +
      '<span class="tr-group-name">' + esc(g.label) + '</span>' +
      '<span class="pill ' + cls + '">' + txt + '</span>' +
    '</button>';
  }
  nav.innerHTML = html;
  nav.querySelectorAll('.tr-group-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      trGroup = btn.dataset.gid;
      trFocusedFamily = null;
      trPage = 0;
      renderLangStudio();
    });
  });
}

function getFilteredLangEntries() {
  if (!trData) return [];
  const q = trSearch.trim().toLowerCase();
  const filtered = trData.entries.filter((e) => {
    if (trHideClonedDims && e.isClonedDim) return false;
    if (trFocusedFamily) {
      return trFocusedFamily.match(e.key);
    }
    if (trGroup !== 'ALL' && e.groupId !== trGroup) return false;
    const curVal = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
    if (trFilter === 'missing' && curVal) return false;
    if (trFilter === 'color' && !checkColorClient(e.key, e.en, curVal)) return false;
    if (trFilter === 'same' && !(curVal && curVal === e.en && /[A-Za-z]{3,}/.test(e.en))) return false;
    if (trFilter === 'dirty' && !trDirty.has(e.key)) return false;
    if (q && !e.key.toLowerCase().includes(q) && !e.en.toLowerCase().includes(q) && !curVal.toLowerCase().includes(q) && !e.groupLabel.toLowerCase().includes(q)) return false;
    return true;
  });

  if (trSort === 'az') {
    return [...filtered].sort((a, b) => a.groupLabel.localeCompare(b.groupLabel) || a.key.localeCompare(b.key));
  }
  if (trSort === 'issues') {
    const rank = (e) => {
      const v = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
      if (checkColorClient(e.key, e.en, v)) return 0;
      if (!v) return 1;
      if (v === e.en && /[A-Za-z]{3,}/.test(e.en)) return 2;
      return 3;
    };
    return [...filtered].sort((a, b) => rank(a) - rank(b));
  }
  return filtered;
}

function renderLangStudio() {
  if (!trData) return;
  const liveGroups = computeLiveGroupStats();
  const groupStatsById = new Map(liveGroups.map((g) => [g.id, g]));
  renderGroupSidebar(liveGroups);

  // Stable single-row Authoritative Overworld (DIM0) Dimension Sync bar
  const patchBar = document.getElementById('trDimPatchBar');
  if (patchBar) {
    const hasClones = (trData.clonedDimCount || 0) > 0;
    patchBar.classList.toggle('hidden', !hasClones);
    if (hasClones) {
      const defId = 'DIM' + (trData.baseDimTag || '0');
      document.getElementById('trBaseDimLabel').textContent = defId;
      document.getElementById('trPatchDimsBtn').disabled = Boolean(trData.readOnly);
      document.getElementById('trHideClonedChk').checked = trHideClonedDims;
      const syncPill = document.getElementById('trDimSyncPill');
      const mm = trData.dimMismatchCount || 0;
      if (trData.readOnly) {
        syncPill.className = 'pill skipped';
        syncPill.textContent = trData.clonedDimCount + ' cloned';
      } else if (mm > 0) {
        syncPill.className = 'pill warn';
        syncPill.textContent = mm + ' need patch';
      } else {
        syncPill.className = 'pill pass';
        syncPill.textContent = trHideClonedDims ? (trData.clonedDimCount + ' hidden') : 'In sync';
      }
    }
  }

  // Overall locale stats always reflect ALL keys in the file so progress matches Iris/CLI
  let livePresent = 0;
  let liveColorErr = 0;
  for (const e of trData.entries) {
    const v = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
    if (v) {
      livePresent++;
      if (checkColorClient(e.key, e.en, v)) liveColorErr++;
    }
  }
  const pct = trData.total ? ((livePresent / trData.total) * 100).toFixed(1) : '100.0';
  document.getElementById('trProgFill').style.width = pct + '%';
  const pill = document.getElementById('trStatsPill');
  pill.className = 'pill ' + (liveColorErr > 0 ? 'fail' : (livePresent < trData.total ? 'warn' : 'pass'));
  pill.textContent = livePresent + '/' + trData.total + ' (' + pct + '%) · ' + trData.format + ' vs ' + trData.sourceFormat + ' · ' + liveColorErr + ' color err';

  const list = getFilteredLangEntries();
  const totalPages = Math.max(1, Math.ceil(list.length / TR_PAGE_SIZE));
  if (trPage >= totalPages) trPage = totalPages - 1;
  const slice = list.slice(trPage * TR_PAGE_SIZE, (trPage + 1) * TR_PAGE_SIZE);
  document.getElementById('trPageInfo').textContent = list.length + ' match(es) · Page ' + (trPage + 1) + '/' + totalPages;
  document.getElementById('trPrevPage').disabled = trPage <= 0;
  document.getElementById('trNextPage').disabled = trPage >= totalPages - 1;

  const wrap = document.getElementById('trTableWrap');
  const focusBannerHtml = trFocusedFamily
    ? '<div class="tr-focus-bar" style="margin:0 0 10px"><span>Focused key family: <strong class="mono">' + esc(trFocusedFamily.label) + '</strong> (' + list.length + ' related key' + (list.length === 1 ? '' : 's') + ')</span><button type="button" id="trClearFocusBtn" style="padding:3px 9px;font-size:0.76rem">&times; Show all keys in group</button></div>'
    : '';
  if (slice.length === 0) {
    wrap.innerHTML = focusBannerHtml + '<div class="sec-sum">No keys match this filter.</div>';
    document.getElementById('trClearFocusBtn')?.addEventListener('click', () => { trFocusedFamily = null; trPage = 0; renderLangStudio(); });
    return;
  }

  let lastGroupId = null;
  let html = focusBannerHtml;
  for (const e of slice) {
    if (e.groupId !== lastGroupId) {
      lastGroupId = e.groupId;
      const gs = groupStatsById.get(e.groupId);
      const baseId = 'DIM' + (trData.baseDimTag || '0');
      const isBaseDim = e.groupId === baseId;
      const isOtherDim = /^DIMn?\\d+$/.test(e.groupId) && !isBaseDim;
      const gCls = gs && gs.colorErrors > 0 ? 'fail' : (gs && (gs.missing > 0 || gs.mismatches > 0) ? 'warn' : 'pass');
      const gMsg = gs
        ? (gs.colorErrors > 0
            ? gs.colorErrors + ' color error(s) · ' + gs.missing + ' missing'
            : (gs.mismatches > 0
                ? gs.mismatches + ' out of sync with ' + baseId
                : (gs.missing > 0 ? gs.missing + ' missing (' + gs.present + '/' + gs.total + ')' : 'Complete (' + gs.total + '/' + gs.total + ')')))
        : '';
      const dimTagNote = isBaseDim
        ? ' <span class="pill pass" style="font-size:0.7rem;padding:1px 7px">Authoritative Dim</span>'
        : (isOtherDim ? ' <span class="meta" style="display:inline;margin-left:6px">(Name &amp; description editable; options locked to ' + esc(baseId) + ')</span>' : '');
      html += '<div class="tr-group-head">' +
        '<span><strong>' + esc(e.groupLabel) + '</strong> <span class="mono" style="font-size:0.75rem;color:var(--muted)">(' + esc(e.groupId) + ')</span>' + dimTagNote + '</span>' +
        '<span class="pill ' + gCls + '">' + esc(gMsg) + '</span>' +
      '</div>';
    }

    const curVal = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
    const isDirty = trDirty.has(e.key);
    const isLocked = Boolean(e.isClonedDim);
    const liveErr = checkColorClient(e.key, e.en, curVal);
    const badgeCls = isLocked
      ? (e.dimSyncMismatch ? 'warn' : 'skipped')
      : (liveErr ? 'fail' : (!curVal ? 'warn' : (isDirty ? 'pass' : (curVal === e.en && /[A-Za-z]{3,}/.test(e.en) ? 'warn' : 'pass'))));
    const badgeTxt = isLocked
      ? (e.dimSyncMismatch ? 'OUT OF SYNC · DIM0' : 'LOCKED · FROM DIM0')
      : (liveErr ? 'COLOR ERR' : (!curVal ? 'MISSING' : (isDirty ? 'EDITED' : (curVal === e.en && /[A-Za-z]{3,}/.test(e.en) ? 'SAME AS EN' : 'OK'))));
    const isComment = e.key.endsWith('.comment');
    const tagsHint = e.expectedColors.length ? '<span class="mono" style="font-size:0.74rem;color:var(--muted)">tags: ' + esc(e.expectedColors.join(' ')) + '</span>' : '';
    const subTag = e.subGroup ? '<span style="font-size:0.74rem;color:var(--muted)">[' + esc(e.subGroup) + ']</span>' : '';
    const roAttr = (trData.readOnly || isLocked) ? ' disabled' : '';
    const phText = isLocked ? 'Synced automatically from Overworld (DIM0)' : 'Enter translation...';
    const inputEl = isComment
      ? '<textarea class="tr-input' + (isDirty ? ' dirty' : '') + (liveErr ? ' bad' : '') + '" rows="2" data-key="' + esc(e.key) + '"' + roAttr + ' placeholder="' + phText + '">' + esc(curVal) + '</textarea>'
      : '<input class="tr-input' + (isDirty ? ' dirty' : '') + (liveErr ? ' bad' : '') + '" data-key="' + esc(e.key) + '" value="' + esc(curVal) + '"' + roAttr + ' placeholder="' + phText + '">';

    const actionBtns = isLocked
      ? (e.authoritativeKey ? '<button type="button" class="trJumpAuth" data-auth="' + esc(e.authoritativeKey) + '" style="padding:3px 8px;font-size:0.75rem">Edit in Overworld &rarr;</button>' : '')
      : (trData.readOnly ? '' : (
          '<button type="button" class="trCopyEn" data-key="' + esc(e.key) + '" style="padding:3px 8px;font-size:0.75rem">Copy EN</button>' +
          (e.expectedColors.length ? '<button type="button" class="trInsertTags" data-key="' + esc(e.key) + '" style="padding:3px 8px;font-size:0.75rem">+ ' + esc(e.expectedColors[0]) + '...§r</button>' : '')
        ));

    html += '<div class="tr-entry' + (isLocked ? ' is-locked' : '') + '">' +
      '<div class="tr-entry-bar">' +
        '<div class="tr-key"><span class="mono tr-key-link" data-focuskey="' + esc(e.key) + '" title="Show only this key\\'s related family">' + esc(e.key) + '</span>' + subTag + '<span class="pill ' + badgeCls + '" data-pillkey="' + esc(e.key) + '">' + badgeTxt + '</span>' + tagsHint + '</div>' +
        '<div class="tr-actions">' +
          '<span class="trErrMsg" data-errkey="' + esc(e.key) + '" style="font-size:0.76rem;color:var(--fail)">' + esc(liveErr || '') + '</span>' +
          actionBtns +
        '</div>' +
      '</div>' +
      '<div class="tr-entry-cols">' +
        '<div class="tr-en">' + renderMcColored(e.en) + '</div>' +
        '<div>' + inputEl + '</div>' +
      '</div>' +
    '</div>';
  }
  wrap.innerHTML = html;

  document.getElementById('trClearFocusBtn')?.addEventListener('click', () => {
    trFocusedFamily = null;
    trPage = 0;
    renderLangStudio();
  });
  wrap.querySelectorAll('.trJumpAuth').forEach((btn) => {
    btn.addEventListener('click', () => jumpToLangEditor(btn.dataset.auth || ''));
  });
  wrap.querySelectorAll('.tr-key-link').forEach((el) => {
    el.addEventListener('click', () => jumpToLangEditor(el.dataset.focuskey || ''));
  });

  wrap.querySelectorAll('.tr-input').forEach((inp) => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.key;
      const orig = trData.entries.find((x) => x.key === k);
      const nextVal = inp.value;
      if (orig && nextVal === orig.value) trDirty.delete(k);
      else trDirty.set(k, nextVal);
      inp.classList.toggle('dirty', trDirty.has(k));
      const errMsg = orig ? checkColorClient(k, orig.en, nextVal) : null;
      inp.classList.toggle('bad', Boolean(errMsg));
      const errEl = wrap.querySelector('[data-errkey="' + CSS.escape(k) + '"]');
      if (errEl) errEl.textContent = errMsg || '';
      const pillEl = wrap.querySelector('[data-pillkey="' + CSS.escape(k) + '"]');
      if (pillEl && orig) {
        const cls = errMsg ? 'fail' : (!nextVal ? 'warn' : (trDirty.has(k) ? 'pass' : 'pass'));
        const txt = errMsg ? 'COLOR ERR' : (!nextVal ? 'MISSING' : (trDirty.has(k) ? 'EDITED' : 'OK'));
        pillEl.className = 'pill ' + cls;
        pillEl.textContent = txt;
      }
      updateSaveBtn();
      renderGroupSidebar(computeLiveGroupStats());
    });
  });

  wrap.querySelectorAll('.trCopyEn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      const orig = trData.entries.find((x) => x.key === k);
      const inp = wrap.querySelector('.tr-input[data-key="' + CSS.escape(k) + '"]');
      if (orig && inp) { inp.value = orig.en; inp.dispatchEvent(new Event('input')); }
    });
  });

  wrap.querySelectorAll('.trInsertTags').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.key;
      const orig = trData.entries.find((x) => x.key === k);
      const inp = wrap.querySelector('.tr-input[data-key="' + CSS.escape(k) + '"]');
      if (orig && inp && orig.expectedColors.length) {
        inp.value = (inp.value ? inp.value + ' ' : '') + orig.expectedColors[0] + 'text§r';
        inp.dispatchEvent(new Event('input'));
      }
    });
  });
}

document.getElementById('trLocaleSelect').addEventListener('change', (e) => {
  trGroup = 'ALL';
  loadLangLocale(e.target.value);
  if (trListCache) renderLangStatsOverview(trListCache, e.target.value);
});
document.getElementById('trSortSelect').addEventListener('change', (e) => { trSort = e.target.value; trPage = 0; renderLangStudio(); });
document.getElementById('trFilterSelect').addEventListener('change', (e) => {
  trFilter = e.target.value;
  trFocusedFamily = null;
  trPage = 0;
  renderLangStudio();
});
document.getElementById('trRefreshStatsBtn').addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  loadLangList(val('trLocaleSelect') || null);
});

// ============================================================================
// Live Iris 2x8 Menu Preview (EN Authoritative Fallback + Fixed Tooltip Box)
// ============================================================================
let irisSchema = null;
let irisScreenStack = ['ROOT'];
let trViewMode = 'editor';
let irisPreviewValues = new Map();
let irisProfileIdx = -1;

async function ensureIrisSchema() {
  if (irisSchema) return irisSchema;
  const res = await fetch('/api/lang/menu-schema');
  irisSchema = await res.json();
  if (irisProfileIdx < 0 && irisSchema.profiles && irisSchema.profiles.length) {
    const medIdx = irisSchema.profiles.indexOf('MEDIUM');
    irisProfileIdx = medIdx >= 0 ? medIdx : 0;
  }
  return irisSchema;
}

function getIrisOptionCurrentVal(tok) {
  if (irisPreviewValues.has(tok)) return irisPreviewValues.get(tok);
  const def = irisSchema && irisSchema.defaults ? irisSchema.defaults[tok] : undefined;
  if (def !== undefined) return def;
  const vals = irisSchema && irisSchema.valueLists ? irisSchema.valueLists[tok] : null;
  return vals && vals.length ? vals[0] : '';
}

function formatIrisOptionDisplay(tok, rawVal, lookup) {
  const pref = lookup.get('prefix.' + tok);
  const suff = lookup.get('suffix.' + tok);
  const valEntry = rawVal !== '' && rawVal !== undefined ? lookup.get('value.' + tok + '.' + rawVal) : null;
  const valTxt = valEntry ? valEntry.text : (rawVal === 'true' ? 'ON' : (rawVal === 'false' ? 'OFF' : (rawVal || '')));
  return (pref ? pref.text : '') + valTxt + (suff ? suff.text : '');
}

function getClonedDimClient(key) {
  const baseTag = (trData && trData.baseDimTag) || '0';
  const sm = String(key || '').match(/^screen\\.DIM(n?\\d+)_/);
  if (sm && sm[1] !== baseTag) {
    return { isCloned: true, authKey: key.replace('screen.DIM' + sm[1] + '_', 'screen.DIM' + baseTag + '_') };
  }
  const om = String(key || '').match(/^(?:option|value|prefix|suffix)\\.WORLD(n?\\d+)_/);
  if (om && om[1] !== baseTag) {
    return { isCloned: true, authKey: key.replace('.WORLD' + om[1] + '_', '.WORLD' + baseTag + '_') };
  }
  const bareOpt = String(key || '').match(/^WORLD(n?\\d+)_/);
  if (bareOpt && bareOpt[1] !== baseTag) {
    return { isCloned: true, authKey: key.replace('WORLD' + bareOpt[1] + '_', 'WORLD' + baseTag + '_') };
  }
  return { isCloned: false, authKey: null };
}

function jumpToLangEditor(searchKey) {
  setTranslatorMode('editor');
  // Redirect cloned dim keys to authoritative Overworld (DIM0) when hidden
  const ci = getClonedDimClient(searchKey);
  const resolved = (ci.isCloned && trHideClonedDims && ci.authKey) ? ci.authKey : searchKey;
  const fam = buildKeyFamily(resolved);
  trFocusedFamily = fam;
  // Highlight the matching screen group in the left sidebar too
  let targetGroup = 'ALL';
  if (fam && trData) {
    const firstMatch = trData.entries.find((e) => (!trHideClonedDims || !e.isClonedDim) && fam.match(e.key));
    if (firstMatch) targetGroup = firstMatch.groupId;
  }
  trGroup = targetGroup;
  trFilter = 'all';
  trSearch = '';
  trPage = 0;
  document.getElementById('trSearch').value = '';
  const fSel = document.getElementById('trFilterSelect');
  if (fSel) fSel.value = 'all';
  renderLangStudio();
}

function updateIrisResetBtn() {
  const btn = document.getElementById('irisResetValsBtn');
  if (!btn) return;
  const defProf = irisSchema && irisSchema.profiles ? Math.max(0, irisSchema.profiles.indexOf('MEDIUM')) : 0;
  const changed = irisPreviewValues.size > 0 || (irisProfileIdx >= 0 && irisProfileIdx !== defProf);
  btn.classList.toggle('hidden', !changed);
}

function getLangLookup() {
  const map = new Map();
  if (!trData) return map;
  for (const e of trData.entries) {
    const curVal = trDirty.has(e.key) ? trDirty.get(e.key) : e.value;
    map.set(e.key, {
      en: e.en,
      val: curVal,
      text: curVal || e.en,
      isFallback: !curVal,
      colorErr: checkColorClient(e.key, e.en, curVal),
    });
  }
  return map;
}

function evaluateOptionIssue(optName, lookup) {
  const lbl = lookup.get('option.' + optName);
  const cmt = lookup.get('option.' + optName + '.comment');
  const issues = [];
  let hasColorErr = false;
  let hasMissing = false;
  if (lbl) {
    if (lbl.isFallback) { hasMissing = true; issues.push('Label missing -> EN fallback'); }
  }
  if (cmt) {
    if (cmt.isFallback) { hasMissing = true; issues.push('Tooltip missing -> EN fallback'); }
    else if (cmt.colorErr) { hasColorErr = true; issues.push('Tooltip ' + cmt.colorErr); }
  }
  // Check any value.<OPT>.* keys
  for (const [k, v] of lookup.entries()) {
    if (k.startsWith('value.' + optName + '.') && v.isFallback) {
      hasMissing = true;
      issues.push(k + ' missing -> EN fallback');
      break;
    }
  }
  return { hasColorErr, hasMissing, issues };
}

function evaluateScreenIssue(screenId, lookup, visited = new Set()) {
  if (!irisSchema || !irisSchema.screens[screenId] || visited.has(screenId)) return { colorErrs: 0, missing: 0 };
  visited.add(screenId);
  let colorErrs = 0;
  let missing = 0;
  if (screenId !== 'ROOT') {
    const sl = lookup.get('screen.' + screenId);
    const sc = lookup.get('screen.' + screenId + '.comment');
    if (sl && sl.isFallback) missing++;
    if (sc && sc.isFallback) missing++;
    else if (sc && sc.colorErr) colorErrs++;
  }
  for (const tok of irisSchema.screens[screenId].slots) {
    if (tok === '<empty>') continue;
    if (tok === '<profile>') {
      const pc = lookup.get('profile.comment');
      if (pc && pc.isFallback) missing++;
      else if (pc && pc.colorErr) colorErrs++;
      continue;
    }
    const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
    if (sm) {
      const sub = evaluateScreenIssue(sm[1], lookup, visited);
      colorErrs += sub.colorErrs;
      missing += sub.missing;
    } else {
      const oi = evaluateOptionIssue(tok, lookup);
      if (oi.hasColorErr) colorErrs++;
      if (oi.hasMissing) missing++;
    }
  }
  return { colorErrs, missing };
}

function setIrisTooltip(titleHtml, bodyText, statusCls, statusLabel, noteText, jumpKey) {
  document.getElementById('irisTtHead').innerHTML =
    '<span>' + titleHtml + '</span>' +
    (statusLabel ? '<span class="pill ' + statusCls + '">' + esc(statusLabel) + '</span>' : '');
  document.getElementById('irisTtBody').innerHTML = bodyText
    ? renderMcColored(bodyText)
    : '<span style="color:var(--muted)">(No tooltip comment defined in en_US.lang)</span>';
  const noteEl = document.getElementById('irisTtNote');
  if (noteText || jumpKey) {
    noteEl.classList.remove('hidden');
    noteEl.innerHTML = '<span>' + esc(noteText || '') + '</span>' +
      (jumpKey ? '<button type="button" id="irisTtJumpBtn" style="padding:2px 8px;font-size:0.74rem">Edit ' + esc(jumpKey) + ' &rarr;</button>' : '');
    const jb = document.getElementById('irisTtJumpBtn');
    if (jb) jb.addEventListener('click', () => {
      const term = jumpKey === 'profile.comment' ? 'profile.' : (jumpKey.startsWith('option.') ? jumpKey.slice(7) : jumpKey);
      jumpToLangEditor(term);
    });
  } else {
    noteEl.classList.add('hidden');
  }
}

function renderIrisPreview() {
  if (!irisSchema || !trData) return;
  const curId = irisScreenStack[irisScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema.screens[curId] || irisSchema.screens.ROOT;
  if (!scr) return;

  const lookup = getLangLookup();
  const hl = chk('irisHighlightChk');
  const sliderSet = new Set(irisSchema.sliders || []);
  updateIrisResetBtn();

  document.getElementById('irisBackBtn').disabled = irisScreenStack.length <= 1;
  document.getElementById('irisBreadcrumb').textContent = irisScreenStack.map((id) => {
    if (id === 'ROOT') return 'Main Menu';
    const e = lookup.get('screen.' + id);
    return e ? e.text : id;
  }).join(' › ');

  const grid = document.getElementById('irisGrid');
  grid.style.gridTemplateColumns = 'repeat(' + (scr.cols || 2) + ', minmax(0, 1fr))';

  grid.innerHTML = scr.slots.map((tok, idx) => {
    if (tok === '<empty>') return '<div class="iris-slot-empty"></div>';

    if (tok === '<profile>') {
      const profs = irisSchema.profiles && irisSchema.profiles.length ? irisSchema.profiles : ['MEDIUM'];
      const pName = profs[Math.max(0, irisProfileIdx) % profs.length] || 'MEDIUM';
      const pEntry = lookup.get('profile.' + pName);
      const pc = lookup.get('profile.comment');
      const hasErr = Boolean(pc && pc.colorErr);
      const hasMiss = Boolean((pEntry && pEntry.isFallback) || (pc && pc.isFallback));
      const cls = hl ? (hasErr ? ' hl-err' : (hasMiss ? ' hl-miss' : '')) : '';
      const valTxt = pEntry ? pEntry.text : pName;
      return '<div class="iris-slot-row" data-slot-idx="' + idx + '">' +
        '<button type="button" class="iris-btn iris-profile-btn' + cls + '" data-slot-idx="' + idx + '" title="Click to cycle profile">Profile: ' + esc(valTxt) + '</button>' +
        '<button type="button" class="iris-edit-btn" data-jump="profile." title="Edit profile keys in Key Editor">&#9998;</button>' +
      '</div>';
    }

    const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
    if (sm) {
      const subId = sm[1];
      const sl = lookup.get('screen.' + subId);
      const label = sl ? sl.text : subId;
      const subStats = evaluateScreenIssue(subId, lookup);
      const cls = hl ? (subStats.colorErrs > 0 ? ' hl-err' : (subStats.missing > 0 ? ' hl-miss' : '')) : '';
      const badge = hl && subStats.colorErrs > 0
        ? '<span class="iris-badge err">!' + subStats.colorErrs + '</span>'
        : (hl && subStats.missing > 0 ? '<span class="iris-badge miss">' + subStats.missing + '</span>' : '');
      const lockedScreen = getClonedDimClient('screen.' + subId).isCloned;
      const editBtn = lockedScreen
        ? '<button type="button" class="iris-edit-btn is-locked" disabled title="Locked: synced from Overworld (DIM0)">&#9998;</button>'
        : '<button type="button" class="iris-edit-btn" data-jump="screen.' + esc(subId) + '" title="Edit screen.' + esc(subId) + ' in Key Editor">&#9998;</button>';
      return '<div class="iris-slot-row" data-slot-idx="' + idx + '">' +
        '<button type="button" class="iris-btn is-screen' + cls + '" data-slot-idx="' + idx + '">' + esc(label) + '...' + badge + '</button>' +
        editBtn +
      '</div>';
    }

    const lbl = lookup.get('option.' + tok);
    const labelTxt = lbl ? lbl.text : tok;
    const curRaw = getIrisOptionCurrentVal(tok);
    const dispVal = formatIrisOptionDisplay(tok, curRaw, lookup);
    const oi = evaluateOptionIssue(tok, lookup);
    const cls = hl ? (oi.hasColorErr ? ' hl-err' : (oi.hasMissing ? ' hl-miss' : '')) : '';
    const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
    const isSlider = sliderSet.has(tok) && vals && vals.length >= 2;
    const lockedOpt = getClonedDimClient(tok).isCloned;
    const optEditBtn = lockedOpt
      ? '<button type="button" class="iris-edit-btn is-locked" disabled title="Locked: synced from Overworld (DIM0)">&#9998;</button>'
      : '<button type="button" class="iris-edit-btn" data-jump="' + esc(tok) + '" title="Edit ' + esc(tok) + ' in Key Editor">&#9998;</button>';

    if (isSlider) {
      let curIdx = vals.indexOf(String(curRaw));
      if (curIdx < 0) {
        const num = Number(curRaw);
        if (!Number.isNaN(num)) {
          curIdx = vals.findIndex((v) => Number(v) === num);
        }
      }
      if (curIdx < 0) curIdx = 0;
      const pct = vals.length > 1 ? ((curIdx / (vals.length - 1)) * 100).toFixed(2) : '0';
      return '<div class="iris-slot-row" data-slot-idx="' + idx + '">' +
        '<div class="iris-slider-btn' + cls + '" data-slot-idx="' + idx + '">' +
          '<div class="iris-slider-fill" style="width:' + pct + '%"></div>' +
          '<span class="iris-slider-label">' + esc(labelTxt) + (dispVal ? ': ' + esc(dispVal) : '') + '</span>' +
          '<input type="range" class="iris-range" min="0" max="' + (vals.length - 1) + '" step="1" value="' + curIdx + '" data-opt="' + esc(tok) + '" aria-label="' + esc(labelTxt) + '">' +
        '</div>' +
        optEditBtn +
      '</div>';
    }

    const cycleHint = vals && vals.length >= 2 ? ' title="Click to cycle value"' : '';
    return '<div class="iris-slot-row" data-slot-idx="' + idx + '">' +
      '<button type="button" class="iris-btn iris-opt-btn' + cls + '" data-slot-idx="' + idx + '"' + cycleHint + '>' + esc(labelTxt) + (dispVal ? ': ' + esc(dispVal) : '') + '</button>' +
      optEditBtn +
    '</div>';
  }).join('');

  const showOptionHover = (tok) => {
    if (tok === '<profile>') {
      const profs = irisSchema.profiles && irisSchema.profiles.length ? irisSchema.profiles : ['MEDIUM'];
      const pName = profs[Math.max(0, irisProfileIdx) % profs.length] || 'MEDIUM';
      const pc = lookup.get('profile.comment');
      const stCls = pc && pc.colorErr ? 'fail' : (pc && pc.isFallback ? 'warn' : 'pass');
      const stTxt = pc && pc.colorErr ? 'COLOR ERR' : (pc && pc.isFallback ? 'EN FALLBACK' : 'TRANSLATED');
      const note = (pc && pc.colorErr ? pc.colorErr : (pc && pc.isFallback ? 'profile.comment missing -> EN fallback' : 'Active preview profile: ' + pName)) + ' · Click button to cycle profiles';
      setIrisTooltip('Profile <span class="mono" style="font-size:0.74rem;color:var(--muted)">(' + esc(pName) + ')</span>', pc ? pc.text : '', stCls, stTxt, note, 'profile.comment');
      return;
    }
    const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
    if (sm) {
      const subId = sm[1];
      const sl = lookup.get('screen.' + subId);
      const sc = lookup.get('screen.' + subId + '.comment');
      const subStats = evaluateScreenIssue(subId, lookup);
      const stCls = subStats.colorErrs > 0 ? 'fail' : (subStats.missing > 0 ? 'warn' : 'pass');
      const stTxt = subStats.colorErrs > 0 ? (subStats.colorErrs + ' COLOR ERR') : (subStats.missing > 0 ? (subStats.missing + ' MISSING') : 'ALL TRANSLATED');
      const lockedSc = getClonedDimClient('screen.' + subId);
      const note = 'Screen [' + subId + '] · Click to open sub-menu' + (lockedSc.isCloned ? ' · Synced from Overworld (DIM0)' : '') + (sc && sc.colorErr ? ' · Tooltip ' + sc.colorErr : (sc && sc.isFallback ? ' · Tooltip using EN fallback' : ''));
      setIrisTooltip(esc(sl ? sl.text : subId) + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(screen.' + esc(subId) + ')</span>', sc ? sc.text : '', stCls, stTxt, note, lockedSc.isCloned ? lockedSc.authKey : ('screen.' + subId));
      return;
    }
    const lbl = lookup.get('option.' + tok);
    const cmt = lookup.get('option.' + tok + '.comment');
    const curRaw = getIrisOptionCurrentVal(tok);
    const dispVal = formatIrisOptionDisplay(tok, curRaw, lookup);
    const oi = evaluateOptionIssue(tok, lookup);
    const stCls = oi.hasColorErr ? 'fail' : (oi.hasMissing ? 'warn' : 'pass');
    const stTxt = oi.hasColorErr ? 'COLOR ERR' : (oi.hasMissing ? 'EN FALLBACK' : 'TRANSLATED');
    const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
    const lockedOpt = getClonedDimClient('option.' + tok);
    const hint = sliderSet.has(tok) && vals && vals.length >= 2
      ? ('Slider (' + vals[0] + ' .. ' + vals[vals.length - 1] + ', ' + vals.length + ' steps) · Current: ' + dispVal)
      : (vals && vals.length >= 2 ? ('Click to cycle (' + vals.length + ' values) · Current: ' + dispVal) : '');
    const note = [lockedOpt.isCloned ? 'Synced from Overworld (DIM0)' : '', oi.issues.length ? oi.issues.join(' · ') : '', hint].filter(Boolean).join(' · ') || ('option.' + tok + ' is translated');
    setIrisTooltip(esc(lbl ? lbl.text : tok) + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(' + esc(tok) + ')</span>', cmt ? cmt.text : '', stCls, stTxt, note, lockedOpt.isCloned ? lockedOpt.authKey : ('option.' + tok));
  };

  grid.querySelectorAll('.iris-btn.is-screen').forEach((btn) => {
    const tok = scr.slots[Number(btn.dataset.slotIdx)];
    btn.addEventListener('mouseenter', () => showOptionHover(tok));
    btn.addEventListener('focus', () => showOptionHover(tok));
    btn.addEventListener('click', () => {
      const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
      if (sm) { irisScreenStack.push(sm[1]); renderIrisPreview(); }
    });
  });

  grid.querySelectorAll('.iris-profile-btn').forEach((btn) => {
    btn.addEventListener('mouseenter', () => showOptionHover('<profile>'));
    btn.addEventListener('focus', () => showOptionHover('<profile>'));
    btn.addEventListener('click', () => {
      const profs = irisSchema.profiles && irisSchema.profiles.length ? irisSchema.profiles : ['MEDIUM'];
      irisProfileIdx = (Math.max(0, irisProfileIdx) + 1) % profs.length;
      const pName = profs[irisProfileIdx];
      const pEntry = lookup.get('profile.' + pName);
      btn.textContent = 'Profile: ' + (pEntry ? pEntry.text : pName);
      updateIrisResetBtn();
      showOptionHover('<profile>');
    });
  });

  grid.querySelectorAll('.iris-opt-btn').forEach((btn) => {
    const tok = scr.slots[Number(btn.dataset.slotIdx)];
    btn.addEventListener('mouseenter', () => showOptionHover(tok));
    btn.addEventListener('focus', () => showOptionHover(tok));
    btn.addEventListener('click', () => {
      const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
      if (!vals || vals.length < 2) {
        jumpToLangEditor(tok);
        return;
      }
      const curRaw = String(getIrisOptionCurrentVal(tok));
      let idx = vals.indexOf(curRaw);
      if (idx < 0) idx = 0;
      const nextVal = vals[(idx + 1) % vals.length];
      irisPreviewValues.set(tok, nextVal);
      const lbl = lookup.get('option.' + tok);
      const labelTxt = lbl ? lbl.text : tok;
      const dispVal = formatIrisOptionDisplay(tok, nextVal, lookup);
      btn.textContent = labelTxt + (dispVal ? ': ' + dispVal : '');
      updateIrisResetBtn();
      showOptionHover(tok);
    });
  });

  grid.querySelectorAll('.iris-slider-btn').forEach((wrap) => {
    const tok = scr.slots[Number(wrap.dataset.slotIdx)];
    const range = wrap.querySelector('.iris-range');
    const fill = wrap.querySelector('.iris-slider-fill');
    const lblSpan = wrap.querySelector('.iris-slider-label');
    const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || [];
    wrap.addEventListener('mouseenter', () => showOptionHover(tok));
    if (range) {
      range.addEventListener('focus', () => showOptionHover(tok));
      range.addEventListener('input', () => {
        const idx = Number(range.value);
        const nextVal = vals[idx];
        if (nextVal === undefined) return;
        irisPreviewValues.set(tok, nextVal);
        const pct = vals.length > 1 ? ((idx / (vals.length - 1)) * 100).toFixed(2) : '0';
        if (fill) fill.style.width = pct + '%';
        const lbl = lookup.get('option.' + tok);
        const labelTxt = lbl ? lbl.text : tok;
        const dispVal = formatIrisOptionDisplay(tok, nextVal, lookup);
        if (lblSpan) lblSpan.textContent = labelTxt + (dispVal ? ': ' + dispVal : '');
        updateIrisResetBtn();
        showOptionHover(tok);
      });
    }
  });

  grid.querySelectorAll('.iris-edit-btn:not(:disabled)').forEach((eb) => {
    eb.addEventListener('click', () => jumpToLangEditor(eb.dataset.jump || ''));
  });
}

async function setTranslatorMode(mode) {
  trViewMode = mode;
  const isPrev = mode === 'preview';
  document.getElementById('trModeEditorBtn').classList.toggle('active', !isPrev);
  document.getElementById('trModePreviewBtn').classList.toggle('active', isPrev);
  document.getElementById('trEditorControls').classList.toggle('hidden', isPrev);
  document.getElementById('trTableWrap').classList.toggle('hidden', isPrev);
  document.getElementById('trPreviewWrap').classList.toggle('hidden', !isPrev);
  if (isPrev) {
    await ensureIrisSchema();
    renderIrisPreview();
  }
}

document.getElementById('trModeEditorBtn').addEventListener('click', () => setTranslatorMode('editor'));
document.getElementById('trModePreviewBtn').addEventListener('click', () => setTranslatorMode('preview'));
document.getElementById('irisBackBtn').addEventListener('click', () => {
  if (irisScreenStack.length > 1) { irisScreenStack.pop(); renderIrisPreview(); }
});
document.getElementById('irisHighlightChk').addEventListener('change', () => renderIrisPreview());
document.getElementById('irisResetValsBtn').addEventListener('click', () => {
  irisPreviewValues.clear();
  if (irisSchema && irisSchema.profiles && irisSchema.profiles.length) {
    const medIdx = irisSchema.profiles.indexOf('MEDIUM');
    irisProfileIdx = medIdx >= 0 ? medIdx : 0;
  }
  renderIrisPreview();
});
document.getElementById('trNewLocaleBtn').addEventListener('click', async () => {
  const loc = window.prompt('Enter new Minecraft locale code (e.g. es_ES, fr_FR, ja_JP, de_DE):');
  if (!loc) return;
  const clean = loc.trim().replace(/\\.lang$/i, '');
  if (!/^[a-z]{2,3}_[A-Za-z0-9]{2,4}$/.test(clean) || clean === 'en_US') {
    return alert('Invalid locale code. Example: es_ES');
  }
  await loadLangList(clean);
});
document.getElementById('trSearch').addEventListener('input', (e) => {
  trSearch = e.target.value;
  if (trSearch) trFocusedFamily = null;
  trPage = 0;
  renderLangStudio();
});
document.getElementById('trHideClonedChk').addEventListener('change', (e) => {
  trHideClonedDims = e.target.checked;
  trFocusedFamily = null;
  trPage = 0;
  renderLangStudio();
});
document.getElementById('trPatchDimsBtn').addEventListener('click', async () => {
  if (!trData || trData.readOnly) return;
  const fromDim = 'DIM' + (trData.baseDimTag || '0');
  if (!window.confirm('Patch all non-Overworld dimension options, values, and sub-screens in ' + trData.locale + '.lang from Overworld (' + fromDim + ')?\\n\\nOverworld is authoritative; each dimension\\'s own name and description are preserved.')) return;
  const btn = document.getElementById('trPatchDimsBtn');
  btn.disabled = true;
  const origTxt = btn.textContent;
  btn.textContent = 'Patching...';
  try {
    if (trDirty.size > 0) {
      const updates = Object.fromEntries(trDirty.entries());
      const saveRes = await fetch('/api/lang/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: trData.locale, updates, bumpVersion: chk('trBumpVer'), expectedMtimeMs: trData.fileMtimeMs }),
      });
      const saveOut = await saveRes.json();
      if (saveOut.error) { alert('Save before patch failed: ' + saveOut.error); return; }
    }
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'sync-lang.mjs', args: ['--sync-dims', trData.locale, '--from', fromDim, '--apply'] }),
    });
    const out = await res.json();
    const outEl = document.getElementById('trUtilOut');
    const fold = document.getElementById('trOverviewFold');
    if (outEl) {
      outEl.classList.remove('hidden');
      outEl.textContent = ([out.stdout, out.stderr, out.error].filter(Boolean).join('\\n') || '(done)');
    }
    if (fold) fold.open = true;
    await loadLangList(trData.locale);
  } finally {
    btn.textContent = origTxt;
    btn.disabled = Boolean(trData && trData.readOnly);
  }
});
document.getElementById('trPrevPage').addEventListener('click', () => { if (trPage > 0) { trPage--; renderLangStudio(); } });
document.getElementById('trNextPage').addEventListener('click', () => { trPage++; renderLangStudio(); });
document.getElementById('trSaveBtn').addEventListener('click', async () => {
  if (!trData || trDirty.size === 0) return;
  const updates = Object.fromEntries(trDirty.entries());
  const btn = document.getElementById('trSaveBtn');
  btn.disabled = true;
  btn.textContent = 'Saving...';
  const res = await fetch('/api/lang/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locale: trData.locale, updates, bumpVersion: chk('trBumpVer'), expectedMtimeMs: trData.fileMtimeMs }),
  });
  const out = await res.json();
  if (out.error) {
    if (out.error.startsWith('Conflict:') && window.confirm(out.error + '\\n\\nOverwrite disk file anyway?')) {
      const retry = await fetch('/api/lang/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: trData.locale, updates, bumpVersion: chk('trBumpVer'), forceOverwrite: true }),
      });
      const retryOut = await retry.json();
      if (retryOut.error) { alert('Save failed: ' + retryOut.error); updateSaveBtn(); return; }
      await loadLangList(trData.locale);
      return;
    }
    alert('Save failed: ' + out.error);
    updateSaveBtn();
    return;
  }
  await loadLangList(trData.locale);
});

// ============================================================================
// Menu Builder View (Reuses Iris Menu Schema + Live Slot Editor + ID/Translation Toggle)
// ============================================================================
let mbScreenStack = ['ROOT'];
let mbEnLookup = null;
let mbDraftSlots = null; // null when clean, array of tokens when editing
let mbDraftCols = 2;

async function ensureMbData(forceReload = false) {
  if (forceReload) {
    irisSchema = null;
    mbEnLookup = null;
  }
  await ensureIrisSchema();
  if (!mbEnLookup) {
    const res = await fetch('/api/lang/entries?locale=en_US');
    const enData = await res.json();
    const map = new Map();
    for (const e of enData.entries || []) {
      map.set(e.key, { en: e.en, val: e.en, text: e.en, isFallback: false, colorErr: null });
    }
    mbEnLookup = map;
  }
  populateMbSelectors();
  renderMenuBuilder();
}

function populateMbSelectors() {
  if (!irisSchema) return;
  const screenIds = Object.keys(irisSchema.screens || {}).sort((a, b) => (a === 'ROOT' ? -1 : (b === 'ROOT' ? 1 : a.localeCompare(b))));
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const showTrans = chk('mbShowTransChk');

  const labelForScreen = (id) => {
    if (id === 'ROOT') return showTrans ? 'Main Menu (ROOT)' : 'ROOT';
    const e = mbEnLookup && mbEnLookup.get('screen.' + id);
    return showTrans && e ? (e.text + ' (' + id + ')') : ('screen.' + id);
  };

  const sel = document.getElementById('mbScreenSelect');
  if (sel) {
    sel.innerHTML = screenIds.map((id) => '<option value="' + esc(id) + '">' + esc(labelForScreen(id)) + '</option>').join('');
    sel.value = irisSchema.screens[curId] ? curId : 'ROOT';
  }
  const mvTo = document.getElementById('mb-mv-to');
  if (mvTo) {
    mvTo.innerHTML = screenIds.filter((id) => id !== curId).map((id) => '<option value="' + esc(id) + '">' + esc(labelForScreen(id)) + '</option>').join('');
  }
  const dl = document.getElementById('mbTokenSuggestions');
  if (dl) {
    const toks = ['<empty>', '<profile>', ...screenIds.filter((id) => id !== 'ROOT').map((id) => '[' + id + ']'), ...Object.keys(irisSchema.defaults || {}).sort()];
    dl.innerHTML = toks.map((t) => '<option value="' + esc(t) + '"></option>').join('');
  }
}

function setMbTooltip(titleHtml, bodyText, statusCls, statusLabel, noteText) {
  document.getElementById('mbTtHead').innerHTML =
    '<span>' + titleHtml + '</span>' +
    (statusLabel ? '<span class="pill ' + statusCls + '">' + esc(statusLabel) + '</span>' : '');
  document.getElementById('mbTtBody').innerHTML = bodyText
    ? renderMcColored(bodyText)
    : '<span style="color:var(--muted)">(No tooltip comment defined in en_US.lang)</span>';
  const noteEl = document.getElementById('mbTtNote');
  if (noteText) {
    noteEl.classList.remove('hidden');
    noteEl.innerHTML = '<span>' + esc(noteText) + '</span>';
  } else {
    noteEl.classList.add('hidden');
  }
}

let mbDragIdx = null;
let mbViewMode = 'edit'; // 'edit' (drag-and-drop layout editor) | 'preview' (pure Iris preview)

function setMbViewMode(mode) {
  mbViewMode = mode === 'preview' ? 'preview' : 'edit';
  document.getElementById('mbModeEditBtn')?.classList.toggle('active', mbViewMode === 'edit');
  document.getElementById('mbModePreviewBtn')?.classList.toggle('active', mbViewMode === 'preview');
  renderMenuBuilder();
}

function renderMenuBuilder() {
  if (!irisSchema) return;
  let curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  if (!irisSchema.screens[curId]) {
    curId = 'ROOT';
    mbScreenStack = ['ROOT'];
  }
  const scr = irisSchema.screens[curId];
  if (!scr) return;

  const lookup = mbEnLookup || new Map();
  const showTrans = chk('mbShowTransChk');
  const isPreview = mbViewMode === 'preview';
  const sliderSet = new Set(irisSchema.sliders || []);

  const isDirty = mbDraftSlots !== null;
  const slots = isDirty ? mbDraftSlots : scr.slots;
  const cols = isDirty ? mbDraftCols : (scr.cols || 2);
  const maxSlots = cols * 8;

  // Sync sidebar defaults with currently viewed screen (both Screen parent & Global Setting target!)
  const parentInp = document.getElementById('mb-new-parent');
  if (parentInp && document.activeElement !== parentInp) parentInp.value = curId;
  const goScrInp = document.getElementById('go-screen');
  if (goScrInp && document.activeElement !== goScrInp) goScrInp.value = curId;
  const delInp = document.getElementById('mb-del-id');
  if (delInp && document.activeElement !== delInp && curId !== 'ROOT') delInp.value = curId;
  const mvTokSel = document.getElementById('mb-mv-tok');
  if (mvTokSel) {
    const movable = scr.slots.filter((t) => t !== '<empty>');
    mvTokSel.innerHTML = movable.length
      ? movable.map((t) => '<option value="' + esc(t) + '">' + esc(t) + '</option>').join('')
      : '<option value="">(no movable items)</option>';
  }
  populateMbSelectors();

  document.getElementById('mbBackBtn').disabled = mbScreenStack.length <= 1;
  document.getElementById('mbBreadcrumb').textContent = mbScreenStack.map((id) => {
    if (id === 'ROOT') return showTrans ? 'Main Menu' : 'ROOT';
    const e = lookup.get('screen.' + id);
    return showTrans && e ? e.text : id;
  }).join(' › ');

  const slotPill = document.getElementById('mbSlotPill');
  slotPill.className = 'pill ' + (slots.length > maxSlots ? 'fail' : (slots.length >= maxSlots ? 'warn' : 'pass'));
  slotPill.textContent = slots.length + ' / ' + maxSlots + ' (' + cols + 'x8)' + (isDirty ? ' · UNSAVED' : '');

  document.getElementById('mbDragWrap')?.classList.toggle('is-ghost', isPreview);
  document.getElementById('mbColsWrap')?.classList.toggle('is-ghost', isPreview);
  document.getElementById('mbEditBarInner')?.classList.toggle('hidden', isPreview);
  document.getElementById('mbPreviewBarInner')?.classList.toggle('hidden', !isPreview);
  const prevBarTxt = document.getElementById('mbPreviewBarText');
  if (prevBarTxt) {
    prevBarTxt.textContent = isDirty
      ? 'Previewing UNSAVED draft (' + slots.length + '/' + maxSlots + ', ' + cols + 'x8) — switch to Layout Editor to Apply or Discard.'
      : 'Pure Iris preview (' + slots.length + '/' + maxSlots + ', ' + cols + 'x8) — switch to Layout Editor to drag cards or edit columns.';
  }
  const modeHint = document.getElementById('mbModeHint');
  if (modeHint) {
    modeHint.textContent = isPreview
      ? 'Clean Iris preview · Click screens, toggle options, or drag sliders'
      : 'Drag cards to arrange · Double-click or click Open on screens';
  }
  const defProf = irisSchema.profiles ? Math.max(0, irisSchema.profiles.indexOf('MEDIUM')) : 0;
  const valsChanged = irisPreviewValues.size > 0 || (irisProfileIdx >= 0 && irisProfileIdx !== defProf);
  document.getElementById('mbResetValsBtn')?.classList.toggle('hidden', !isPreview || !valsChanged);

  const editColsEl = document.getElementById('mbEditCols');
  if (editColsEl) editColsEl.value = String(cols);
  const saveBtn = document.getElementById('mbSaveLayoutBtn');
  const discBtn = document.getElementById('mbDiscardLayoutBtn');
  if (saveBtn) saveBtn.disabled = !isDirty;
  if (discBtn) discBtn.disabled = !isDirty;

  const grid = document.getElementById('mbGrid');
  grid.style.gridTemplateColumns = 'repeat(' + cols + ', minmax(0, 1fr))';

  const openSubScreen = (subId) => {
    if (!subId || !irisSchema.screens[subId]) return;
    if (mbDraftSlots !== null && !window.confirm('Discard unsaved layout changes on this screen before opening screen.' + subId + '?')) return;
    mbDraftSlots = null;
    mbScreenStack.push(subId);
    renderMenuBuilder();
  };

  // --- PREVIEW ONLY MODE (pure interactive Iris preview, zero editor chrome) ---
  if (isPreview) {
    grid.innerHTML = slots.map((tok, idx) => {
      if (tok === '<empty>') {
        return showTrans
          ? '<div class="iris-slot-empty"></div>'
          : '<div class="iris-slot-empty" style="display:flex;align-items:center;justify-content:center;font-size:0.75rem;color:var(--muted)"><span class="mono">&lt;empty&gt;</span></div>';
      }
      if (tok === '<profile>') {
        const profs = irisSchema.profiles && irisSchema.profiles.length ? irisSchema.profiles : ['MEDIUM'];
        const pName = profs[Math.max(0, irisProfileIdx) % profs.length] || 'MEDIUM';
        const pEntry = lookup.get('profile.' + pName);
        const disp = showTrans ? ('Profile: ' + (pEntry ? pEntry.text : pName)) : ('<profile> (' + pName + ')');
        return '<div class="iris-slot-row" data-slot-idx="' + idx + '"><button type="button" class="iris-btn mb-prev-profile" data-slot-idx="' + idx + '">' + esc(disp) + '</button></div>';
      }
      const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
      if (sm) {
        const subId = sm[1];
        const sl = lookup.get('screen.' + subId);
        const label = showTrans ? ((sl ? sl.text : subId) + '...') : ('[' + subId + ']');
        return '<div class="iris-slot-row" data-slot-idx="' + idx + '"><button type="button" class="iris-btn is-screen mb-prev-screen" data-slot-idx="' + idx + '" data-sub="' + esc(subId) + '">' + esc(label) + '</button></div>';
      }
      const lbl = lookup.get('option.' + tok);
      const curRaw = getIrisOptionCurrentVal(tok);
      const dispVal = showTrans ? formatIrisOptionDisplay(tok, curRaw, lookup) : String(curRaw);
      const labelTxt = showTrans ? (lbl ? lbl.text : tok) : tok;
      const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
      const isSlider = sliderSet.has(tok) && vals && vals.length >= 2;
      if (isSlider) {
        let curIdx = vals.indexOf(String(curRaw));
        if (curIdx < 0) {
          const num = Number(curRaw);
          if (!Number.isNaN(num)) curIdx = vals.findIndex((v) => Number(v) === num);
        }
        if (curIdx < 0) curIdx = 0;
        const pct = vals.length > 1 ? ((curIdx / (vals.length - 1)) * 100).toFixed(2) : '0';
        return '<div class="iris-slot-row" data-slot-idx="' + idx + '">' +
          '<div class="iris-slider-btn mb-prev-slider" data-slot-idx="' + idx + '">' +
            '<div class="iris-slider-fill" style="width:' + pct + '%"></div>' +
            '<span class="iris-slider-label' + (!showTrans ? ' mono' : '') + '">' + esc(labelTxt) + (dispVal ? ': ' + esc(dispVal) : '') + '</span>' +
            '<input type="range" class="iris-range" min="0" max="' + (vals.length - 1) + '" step="1" value="' + curIdx + '" data-opt="' + esc(tok) + '" aria-label="' + esc(labelTxt) + '">' +
          '</div>' +
        '</div>';
      }
      return '<div class="iris-slot-row" data-slot-idx="' + idx + '"><button type="button" class="iris-btn mb-prev-opt' + (!showTrans ? ' mono' : '') + '" data-slot-idx="' + idx + '">' + esc(labelTxt) + (dispVal ? ': ' + esc(dispVal) : '') + '</button></div>';
    }).join('');

    const showPrevHover = (tok) => {
      if (tok === '<profile>') {
        const pc = lookup.get('profile.comment');
        setMbTooltip('Profile <span class="mono" style="font-size:0.74rem;color:var(--muted)">(&lt;profile&gt;)</span>', pc ? pc.text : '', 'pass', 'PROFILE', 'Click to cycle shader profiles');
        return;
      }
      const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
      if (sm) {
        const subId = sm[1];
        const sl = lookup.get('screen.' + subId);
        const sc = lookup.get('screen.' + subId + '.comment');
        const subScr = irisSchema.screens[subId];
        const subCnt = subScr ? subScr.slots.length : 0;
        const subMax = subScr ? ((subScr.cols || 2) * 8) : 16;
        setMbTooltip(esc(showTrans && sl ? sl.text : '[' + subId + ']') + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(screen.' + esc(subId) + ')</span>', sc ? sc.text : '', subCnt > subMax ? 'fail' : 'pass', subCnt + '/' + subMax + ' slots', 'Click to open screen.' + subId);
        return;
      }
      const lbl = lookup.get('option.' + tok);
      const cmt = lookup.get('option.' + tok + '.comment');
      const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
      const isSld = sliderSet.has(tok) && vals && vals.length >= 2;
      const note = 'ID: ' + tok + (vals ? (' · ' + vals.length + ' values [' + vals[0] + '..' + vals[vals.length - 1] + ']') : '');
      setMbTooltip(esc(showTrans && lbl ? lbl.text : tok) + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(' + esc(tok) + ')</span>', cmt ? cmt.text : '', 'pass', isSld ? 'SLIDER' : 'OPTION', note);
    };

    grid.querySelectorAll('.mb-prev-screen').forEach((btn) => {
      const tok = slots[Number(btn.dataset.slotIdx)];
      btn.addEventListener('mouseenter', () => showPrevHover(tok));
      btn.addEventListener('click', () => openSubScreen(btn.dataset.sub));
    });
    grid.querySelectorAll('.mb-prev-profile').forEach((btn) => {
      btn.addEventListener('mouseenter', () => showPrevHover('<profile>'));
      btn.addEventListener('click', () => {
        const profs = irisSchema.profiles && irisSchema.profiles.length ? irisSchema.profiles : ['MEDIUM'];
        irisProfileIdx = (Math.max(0, irisProfileIdx) + 1) % profs.length;
        renderMenuBuilder();
        showPrevHover('<profile>');
      });
    });
    grid.querySelectorAll('.mb-prev-opt').forEach((btn) => {
      const tok = slots[Number(btn.dataset.slotIdx)];
      btn.addEventListener('mouseenter', () => showPrevHover(tok));
      btn.addEventListener('click', () => {
        const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
        if (!vals || vals.length < 2) return;
        const curRaw = String(getIrisOptionCurrentVal(tok));
        let idx = vals.indexOf(curRaw);
        if (idx < 0) idx = 0;
        irisPreviewValues.set(tok, vals[(idx + 1) % vals.length]);
        renderMenuBuilder();
        showPrevHover(tok);
      });
    });
    grid.querySelectorAll('.mb-prev-slider').forEach((wrap) => {
      const tok = slots[Number(wrap.dataset.slotIdx)];
      const range = wrap.querySelector('.iris-range');
      const fill = wrap.querySelector('.iris-slider-fill');
      const lblSpan = wrap.querySelector('.iris-slider-label');
      const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || [];
      wrap.addEventListener('mouseenter', () => showPrevHover(tok));
      if (range) {
        range.addEventListener('input', () => {
          const idx = Number(range.value);
          const nextVal = vals[idx];
          if (nextVal === undefined) return;
          irisPreviewValues.set(tok, nextVal);
          const pct = vals.length > 1 ? ((idx / (vals.length - 1)) * 100).toFixed(2) : '0';
          if (fill) fill.style.width = pct + '%';
          const lbl = lookup.get('option.' + tok);
          const labelTxt = showTrans ? (lbl ? lbl.text : tok) : tok;
          const dispVal = showTrans ? formatIrisOptionDisplay(tok, nextVal, lookup) : String(nextVal);
          if (lblSpan) lblSpan.textContent = labelTxt + (dispVal ? ': ' + dispVal : '');
          document.getElementById('mbResetValsBtn')?.classList.remove('hidden');
          showPrevHover(tok);
        });
      }
    });
    return;
  }

  // --- LAYOUT EDITOR MODE (spacious drag-and-drop cards) ---

  grid.innerHTML = slots.map((tok, idx) => {
    if (tok === '<empty>') {
      return '<div class="mb-card is-empty" draggable="true" data-slot-idx="' + idx + '">' +
        '<span class="mb-handle" title="Drag to move spacer">&#8942;&#8942;</span>' +
        '<div class="mb-card-body">' +
          '<div class="mb-card-title mono" style="color:var(--muted);font-weight:500">&lt;empty&gt;</div>' +
          '<div class="mb-card-sub"><span class="mb-kind-tag">Empty</span><span>Slot #' + (idx + 1) + ' spacer</span></div>' +
        '</div>' +
        '<div class="mb-card-actions">' +
          '<button type="button" class="mb-rm-btn" data-idx="' + idx + '" title="Remove spacer">&times;</button>' +
        '</div>' +
      '</div>';
    }

    if (tok === '<profile>') {
      const profCnt = (irisSchema.profiles || []).length;
      return '<div class="mb-card is-profile" draggable="true" data-slot-idx="' + idx + '">' +
        '<span class="mb-handle" title="Drag to reorder">&#8942;&#8942;</span>' +
        '<div class="mb-card-body">' +
          '<div class="mb-card-title' + (!showTrans ? ' mono' : '') + '">' + esc(showTrans ? 'Shader Profile' : '<profile>') + '</div>' +
          '<div class="mb-card-sub"><span class="mb-kind-tag">Profile</span><span class="mono">&lt;profile&gt;' + (profCnt ? (' · ' + profCnt + ' presets') : '') + '</span></div>' +
        '</div>' +
        '<div class="mb-card-actions">' +
          '<button type="button" class="mb-rm-btn" data-idx="' + idx + '" title="Remove slot">&times;</button>' +
        '</div>' +
      '</div>';
    }

    const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
    if (sm) {
      const subId = sm[1];
      const sl = lookup.get('screen.' + subId);
      const subScr = irisSchema.screens[subId];
      const subCnt = subScr ? subScr.slots.length : 0;
      const subCols = subScr ? (subScr.cols || 2) : 2;
      const subMax = subCols * 8;
      const title = showTrans ? (sl ? sl.text : subId) : ('[' + subId + ']');
      const subMeta = showTrans ? ('[' + subId + '] · ' + subCnt + '/' + subMax + ' (' + subCols + 'x8)') : (subCnt + '/' + subMax + ' slots (' + subCols + 'x8)');
      return '<div class="mb-card is-screen" draggable="true" data-slot-idx="' + idx + '" data-sub="' + esc(subId) + '">' +
        '<span class="mb-handle" title="Drag to reorder">&#8942;&#8942;</span>' +
        '<div class="mb-card-body">' +
          '<div class="mb-card-title' + (!showTrans ? ' mono' : '') + '">' + esc(title) + '</div>' +
          '<div class="mb-card-sub"><span class="mb-kind-tag">Screen</span><span class="mono">' + esc(subMeta) + '</span></div>' +
        '</div>' +
        '<div class="mb-card-actions">' +
          '<button type="button" class="mb-open-btn" data-sub="' + esc(subId) + '" title="Open screen.' + esc(subId) + '">Open &rarr;</button>' +
          '<button type="button" class="mb-rm-btn" data-idx="' + idx + '" title="Remove link from this screen">&times;</button>' +
        '</div>' +
      '</div>';
    }

    const lbl = lookup.get('option.' + tok);
    const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
    const isSlider = sliderSet.has(tok) && vals && vals.length >= 2;
    const kind = isSlider ? 'Slider' : (vals && vals.length === 2 && vals.includes('true') && vals.includes('false') ? 'Toggle' : 'Option');
    const title = showTrans ? (lbl ? lbl.text : tok) : tok;
    const subInfo = showTrans ? tok : (vals ? (vals.length + ' vals [' + vals[0] + '..' + vals[vals.length - 1] + ']') : 'option');
    return '<div class="mb-card" draggable="true" data-slot-idx="' + idx + '">' +
      '<span class="mb-handle" title="Drag to reorder">&#8942;&#8942;</span>' +
      '<div class="mb-card-body">' +
        '<div class="mb-card-title' + (!showTrans ? ' mono' : '') + '">' + esc(title) + '</div>' +
        '<div class="mb-card-sub"><span class="mb-kind-tag">' + kind + '</span><span class="mono">' + esc(subInfo) + '</span></div>' +
      '</div>' +
      '<div class="mb-card-actions">' +
        '<button type="button" class="mb-rm-btn" data-idx="' + idx + '" title="Remove slot">&times;</button>' +
      '</div>' +
    '</div>';
  }).join('');

  const showHover = (tok, idx) => {
    if (tok === '<empty>') {
      setMbTooltip('Empty Spacer <span class="mono" style="font-size:0.74rem;color:var(--muted)">(&lt;empty&gt;)</span>', 'Blank layout spacer used to align columns or separate button rows in Iris.', 'pass', 'SLOT #' + (idx + 1), 'Drag onto any slot to swap/move spacer, or click × to remove.');
      return;
    }
    if (tok === '<profile>') {
      const pc = lookup.get('profile.comment');
      setMbTooltip('Shader Profile <span class="mono" style="font-size:0.74rem;color:var(--muted)">(&lt;profile&gt;)</span>', pc ? pc.text : '', 'pass', 'PROFILE', 'Token: <profile> · Drag card to reposition');
      return;
    }
    const sm = tok.match(/^\\[([A-Za-z0-9_]+)\\]$/);
    if (sm) {
      const subId = sm[1];
      const sl = lookup.get('screen.' + subId);
      const sc = lookup.get('screen.' + subId + '.comment');
      const subScr = irisSchema.screens[subId];
      const subCnt = subScr ? subScr.slots.length : 0;
      const subMax = subScr ? ((subScr.cols || 2) * 8) : 16;
      setMbTooltip(esc(showTrans && sl ? sl.text : '[' + subId + ']') + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(screen.' + esc(subId) + ')</span>', sc ? sc.text : '', subCnt > subMax ? 'fail' : 'pass', subCnt + '/' + subMax + ' slots', 'Drag card to reposition · Click Open or double-click to edit screen.' + subId);
      return;
    }
    const lbl = lookup.get('option.' + tok);
    const cmt = lookup.get('option.' + tok + '.comment');
    const vals = (irisSchema.valueLists && irisSchema.valueLists[tok]) || null;
    const isSld = sliderSet.has(tok) && vals && vals.length >= 2;
    const kindBadge = isSld ? 'SLIDER' : (vals && vals.length >= 2 ? 'CYCLE' : 'OPTION');
    const note = 'ID: ' + tok + (vals ? (' · ' + vals.length + ' values [' + vals[0] + '..' + vals[vals.length - 1] + ']') : '') + ' · Drag card to reposition';
    setMbTooltip(esc(showTrans && lbl ? lbl.text : tok) + ' <span class="mono" style="font-size:0.74rem;color:var(--muted)">(' + esc(tok) + ')</span>', cmt ? cmt.text : '', 'pass', kindBadge, note);
  };

  const ensureDraft = () => {
    if (mbDraftSlots === null) {
      mbDraftSlots = [...scr.slots];
      mbDraftCols = scr.cols || 2;
    }
  };

  grid.querySelectorAll('.mb-card').forEach((card) => {
    const idx = Number(card.dataset.slotIdx);
    const tok = slots[idx];
    card.addEventListener('mouseenter', () => showHover(tok, idx));

    if (card.dataset.sub) {
      card.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        openSubScreen(card.dataset.sub);
      });
    }

    card.addEventListener('dragstart', (e) => {
      if (e.target.closest('button')) { e.preventDefault(); return; }
      mbDragIdx = idx;
      card.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
      }
    });
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      if (mbDragIdx !== null && mbDragIdx !== idx) card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over');
    });
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      card.classList.remove('drag-over');
      if (mbDragIdx === null || mbDragIdx === idx) return;
      ensureDraft();
      const mode = val('mbDragMode') || 'swap';
      if (mode === 'insert') {
        const [moved] = mbDraftSlots.splice(mbDragIdx, 1);
        mbDraftSlots.splice(idx, 0, moved);
      } else {
        const tmp = mbDraftSlots[idx];
        mbDraftSlots[idx] = mbDraftSlots[mbDragIdx];
        mbDraftSlots[mbDragIdx] = tmp;
      }
      mbDragIdx = null;
      renderMenuBuilder();
    });
    card.addEventListener('dragend', () => {
      mbDragIdx = null;
      grid.querySelectorAll('.mb-card').forEach((c) => c.classList.remove('dragging', 'drag-over'));
    });
  });

  grid.querySelectorAll('.mb-open-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSubScreen(btn.dataset.sub);
    });
  });

  grid.querySelectorAll('.mb-rm-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      ensureDraft();
      const i = Number(btn.dataset.idx);
      mbDraftSlots.splice(i, 1);
      if (mbDraftSlots.length === 0) mbDraftSlots.push('<empty>');
      renderMenuBuilder();
    });
  });
}

async function runMenuWorkspaceTool(tool, args, confirmApply = false) {
  const q = (s) => (/[\\s"]/.test(s) ? '"' + s.replace(/"/g, '\\\\"') + '"' : s);
  const cmdStr = 'node tools/' + tool + ' ' + args.map(q).join(' ');
  if (confirmApply && !window.confirm('Apply changes to disk?\\n\\n' + cmdStr)) return;
  const badge = document.getElementById('mbCmdBadge');
  const outEl = document.getElementById('mbOutput');
  badge.className = 'pill warn';
  badge.textContent = 'RUNNING...';
  outEl.textContent = '$ ' + cmdStr + '\\nRunning...';
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, args }),
  });
  const data = await res.json();
  badge.className = 'pill ' + (data.ok && !data.error ? 'pass' : 'fail');
  badge.textContent = data.error ? 'ERROR' : ((data.ok ? 'EXIT 0' : 'EXIT ' + data.exitCode) + ' (' + data.durationMs + 'ms)');
  outEl.textContent = '$ ' + cmdStr + '\\n\\n' + ([data.stdout, data.stderr, data.error].filter(Boolean).join('\\n') || '(no output)');
  if (confirmApply && data.ok) {
    mbDraftSlots = null;
    await ensureMbData(true);
    loadLangList(null, false);
  }
}

function runMenuTool(args, confirmApply = false) {
  return runMenuWorkspaceTool('manage-screens.mjs', args, confirmApply);
}

document.querySelectorAll('.mbTab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mbTab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.mbPanel').forEach((p) => p.classList.add('hidden'));
    document.getElementById('mb-panel-' + btn.dataset.mbtab)?.classList.remove('hidden');
  });
});

function execCreateScreen(apply) {
  const id = val('mb-new-id');
  if (!id) return alert('Enter a Screen ID first (e.g. MY_SCREEN).');
  const args = ['--create', id, '--parent', val('mb-new-parent') || 'ROOT', '--columns', val('mb-new-cols') || '2'];
  if (val('mb-new-label')) args.push('--label', val('mb-new-label'));
  if (val('mb-new-comment')) args.push('--comment', val('mb-new-comment'));
  if (val('mb-new-slots')) args.push('--slots', val('mb-new-slots'));
  if (apply) args.push('--apply');
  runMenuTool(args, apply);
}

function execMoveMenuItem(apply) {
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const tok = val('mb-mv-tok');
  const dst = val('mb-mv-to');
  if (!tok || !dst) return alert('Select both an item on the current screen and a destination screen.');
  const args = ['--move-item', tok, '--from', curId, '--to', dst];
  if (apply) args.push('--apply');
  runMenuTool(args, apply);
}

function execDeleteScreen(apply) {
  const id = val('mb-del-id');
  if (!id || id === 'ROOT') return alert('Enter a non-ROOT screen ID to delete.');
  const args = ['--delete', id];
  if (chk('mb-del-force')) args.push('--force');
  if (apply) args.push('--apply');
  runMenuTool(args, apply);
}

document.getElementById('mbBackBtn').addEventListener('click', () => {
  if (mbDraftSlots !== null && !window.confirm('Discard unsaved layout changes?')) return;
  mbDraftSlots = null;
  if (mbScreenStack.length > 1) { mbScreenStack.pop(); renderMenuBuilder(); }
});
document.getElementById('mbScreenSelect').addEventListener('change', (e) => {
  if (mbDraftSlots !== null && !window.confirm('Discard unsaved layout changes?')) {
    e.target.value = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
    return;
  }
  mbDraftSlots = null;
  const target = e.target.value || 'ROOT';
  mbScreenStack = target === 'ROOT' ? ['ROOT'] : ['ROOT', target];
  renderMenuBuilder();
});
document.getElementById('mbModeEditBtn').addEventListener('click', () => setMbViewMode('edit'));
document.getElementById('mbModePreviewBtn').addEventListener('click', () => setMbViewMode('preview'));
document.getElementById('mbBackToEditorBtn').addEventListener('click', () => setMbViewMode('edit'));
document.getElementById('mbResetValsBtn').addEventListener('click', () => {
  irisPreviewValues.clear();
  if (irisSchema && irisSchema.profiles && irisSchema.profiles.length) {
    const medIdx = irisSchema.profiles.indexOf('MEDIUM');
    irisProfileIdx = medIdx >= 0 ? medIdx : 0;
  }
  renderMenuBuilder();
});
document.getElementById('mbShowTransChk').addEventListener('change', () => renderMenuBuilder());
document.getElementById('mbAddTokBtn').addEventListener('click', () => {
  const tok = val('mbAddTok');
  if (!tok || !irisSchema) return;
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema.screens[curId];
  if (mbDraftSlots === null) { mbDraftSlots = [...scr.slots]; mbDraftCols = scr.cols || 2; }
  mbDraftSlots.push(tok);
  document.getElementById('mbAddTok').value = '';
  renderMenuBuilder();
});
document.getElementById('mbAddEmptyBtn').addEventListener('click', () => {
  if (!irisSchema) return;
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema.screens[curId];
  if (mbDraftSlots === null) { mbDraftSlots = [...scr.slots]; mbDraftCols = scr.cols || 2; }
  mbDraftSlots.push('<empty>');
  renderMenuBuilder();
});
document.getElementById('mbEditCols').addEventListener('change', (e) => {
  if (!irisSchema) return;
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema.screens[curId];
  if (mbDraftSlots === null) mbDraftSlots = [...scr.slots];
  mbDraftCols = Number(e.target.value) || 2;
  renderMenuBuilder();
});
document.getElementById('mbDiscardLayoutBtn').addEventListener('click', () => { mbDraftSlots = null; renderMenuBuilder(); });
document.getElementById('mbDryLayoutBtn').addEventListener('click', () => {
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema && irisSchema.screens[curId];
  if (!scr) return;
  const slots = mbDraftSlots !== null ? mbDraftSlots : scr.slots;
  const cols = mbDraftSlots !== null ? mbDraftCols : (scr.cols || 2);
  runMenuTool(['--edit', curId, '--slots', slots.join(' '), '--columns', String(cols)], false);
});
document.getElementById('mbSaveLayoutBtn').addEventListener('click', () => {
  const curId = mbScreenStack[mbScreenStack.length - 1] || 'ROOT';
  const scr = irisSchema && irisSchema.screens[curId];
  if (!scr) return;
  const slots = mbDraftSlots !== null ? mbDraftSlots : scr.slots;
  const cols = mbDraftSlots !== null ? mbDraftCols : (scr.cols || 2);
  runMenuTool(['--edit', curId, '--slots', slots.join(' '), '--columns', String(cols), '--apply'], true);
});

function switchView(v, skipAutoLoad = false) {
  document.querySelectorAll('.viewBtn').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  document.getElementById('diagView').classList.toggle('hidden', v !== 'diag');
  document.getElementById('toolsView').classList.toggle('hidden', v !== 'tools');
  document.getElementById('menusView').classList.toggle('hidden', v !== 'menus');
  document.getElementById('langView').classList.toggle('hidden', v !== 'lang');
  if (v === 'menus') ensureMbData();
  if (v === 'lang' && !trData && !skipAutoLoad) loadLangList();
  if (v === 'tools' && chk('termAutoScroll')) {
    const el = document.getElementById('termLog');
    if (el) el.scrollTop = el.scrollHeight;
  }
}

document.querySelectorAll('.viewBtn').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});
document.getElementById('dashOpenLangBtn').addEventListener('click', () => switchView('lang'));
document.getElementById('dashOpenToolsBtn').addEventListener('click', () => switchView('tools'));

async function pushScanConfig(patch) {
  const res = await fetch('/api/scan-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const d = await res.json();
  if (d && d.report) { state = d; render(); }
}

document.getElementById('advToggleBtn').addEventListener('click', () => {
  const dr = document.getElementById('advDrawer');
  dr.classList.toggle('hidden');
  document.getElementById('advToggleBtn').classList.toggle('active', !dr.classList.contains('hidden'));
});
document.getElementById('pauseBtn').addEventListener('click', () => pushScanConfig({ paused: !(state && state.paused) }));
document.getElementById('advPauseChk').addEventListener('change', (e) => pushScanConfig({ paused: e.target.checked }));
document.getElementById('advAutoFixChk').addEventListener('change', (e) => pushScanConfig({ autoFixOnSave: e.target.checked }));
document.querySelectorAll('.areaChk').forEach((c) => {
  c.addEventListener('change', () => {
    const disabled = [...document.querySelectorAll('.areaChk')].filter((x) => !x.checked).map((x) => x.value);
    pushScanConfig({ disabledChecks: disabled });
  });
});
document.getElementById('runAutoFixBtn').addEventListener('click', async () => {
  const res = await fetch('/api/autofix', { method: 'POST' });
  const d = await res.json();
  const note = document.getElementById('advNote');
  note.textContent = d.fixed && d.fixed.length
    ? 'Auto-fixed: ' + d.fixed.join('; ')
    : 'Safe Auto-Fix: nothing needed fixing.';
});
document.querySelectorAll('.toolTab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.toolTab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.toolPanel').forEach((p) => p.classList.add('hidden'));
    document.getElementById('tab-' + btn.dataset.tab).classList.remove('hidden');
  });
});
document.querySelectorAll('.filterBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filterBtn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    filterMode = btn.dataset.filter;
    render();
  });
});
document.getElementById('searchBox').addEventListener('input', (e) => { searchTerm = e.target.value; render(); });
document.getElementById('rescanBtn').addEventListener('click', () => fetch('/api/scan', { method: 'POST' }));
document.getElementById('copyCmdBtn').addEventListener('click', () => {
  if (lastCmd && navigator.clipboard) navigator.clipboard.writeText(lastCmd);
});
document.getElementById('clearCmdBtn').addEventListener('click', async () => {
  await fetch('/api/logs/clear', { method: 'POST' });
  termLogData = [];
  renderTermLog();
  document.getElementById('cmdBadge').className = 'pill pass';
  document.getElementById('cmdBadge').textContent = 'IDLE';
});
document.querySelectorAll('.logFilterBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.logFilterBtn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    termLogFilter = btn.dataset.lf;
    renderTermLog();
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const adv = document.getElementById('advDrawer');
    if (adv && !adv.classList.contains('hidden')) {
      adv.classList.add('hidden');
      document.getElementById('advToggleBtn').classList.remove('active');
    }
    const fold = document.getElementById('trOverviewFold');
    if (fold && fold.open) fold.open = false;
  } else if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/i.test(document.activeElement?.tagName || '')) {
    e.preventDefault();
    if (!document.getElementById('diagView').classList.contains('hidden')) {
      document.getElementById('searchBox')?.focus();
    } else if (!document.getElementById('langView').classList.contains('hidden')) {
      document.getElementById('trSearch')?.focus();
    }
  }
});

const es = new EventSource('/events');
es.addEventListener('scan', (ev) => {
  state = JSON.parse(ev.data);
  render();
  const trigs = state.triggers || [];
  if (trigs.some((t) => t.includes('pack.config.json'))) {
    loadGlslSpecInfo();
    loadPackSetup();
  }
  const langTouched = trigs.some((t) => t.includes('shaders.properties') || t.includes('lang/'));
  if (langTouched) {
    irisSchema = null;
    mbEnLookup = null;
    if (!document.getElementById('menusView').classList.contains('hidden') && mbDraftSlots === null) {
      ensureMbData(true);
    }
    if (!document.getElementById('langView').classList.contains('hidden') && trDirty.size === 0) {
      loadLangList(val('trLocaleSelect') || null);
    } else {
      loadLangList(null, false);
    }
  }
});
es.addEventListener('log', (ev) => {
  try {
    const entry = JSON.parse(ev.data);
    termLogData.push(entry);
    if (termLogData.length > 250) termLogData.shift();
    renderTermLog();
  } catch { /* ignore */ }
});
es.onerror = () => {
  const pill = document.getElementById('statusPill');
  pill.className = 'pill warn';
  pill.innerHTML = '<span class="dot"></span><span>RECONNECTING</span>';
};
fetch('/api/status').then((r) => r.json()).then((d) => { state = d; render(); });
loadLangList(null, false);
loadTermLogs();
loadGlslSpecInfo();
loadPackSetup();
</script>
</body>
</html>`;
}

let server = null;
if (!NO_HTTP) {
    server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
        if (url.pathname === '/' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderDashboardHtml());
            return;
        }
        if (url.pathname === '/api/status' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(latestState || { scanning: true }));
            return;
        }
        if (url.pathname === '/api/scan' && req.method === 'POST') {
            const next = executeScan(['manual-rescan']);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(next));
            return;
        }
        if (url.pathname === '/api/toggle-docs' && req.method === 'POST') {
            if (disabledChecks.has('docs')) disabledChecks.delete('docs');
            else disabledChecks.add('docs');
            const next = executeScan([disabledChecks.has('docs') ? 'docs-disabled' : 'docs-enabled']);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(next));
            return;
        }
        if (url.pathname === '/api/scan-config' && req.method === 'POST') {
            readJsonBody(req)
                .then((body) => {
                    let rescanNeeded = false;
                    if (typeof body.paused === 'boolean') {
                        paused = body.paused;
                        if (paused && debounceTimer) {
                            clearTimeout(debounceTimer);
                            debounceTimer = null;
                            pendingChanges.clear();
                        }
                        console.log(`[${formatTime(new Date().toISOString())}] [SCAN] Auto-scanning ${paused ? 'PAUSED' : 'RESUMED'}`);
                        if (!paused) rescanNeeded = true;
                    }
                    if (typeof body.autoFixOnSave === 'boolean') {
                        autoFixOnSave = body.autoFixOnSave;
                        console.log(`[${formatTime(new Date().toISOString())}] [AUTO-FIX] Auto-fix on save ${autoFixOnSave ? 'ENABLED' : 'DISABLED'}`);
                    }
                    if (Array.isArray(body.disabledChecks)) {
                        disabledChecks.clear();
                        for (const id of body.disabledChecks) {
                            if (ALL_CHECK_IDS.includes(id)) disabledChecks.add(id);
                        }
                        rescanNeeded = true;
                    }
                    if (rescanNeeded) {
                        const next = executeScan(['scan-config-updated']);
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify(next));
                    } else {
                        if (latestState) {
                            latestState = {
                                ...latestState,
                                paused,
                                autoFixOnSave,
                                skipDocs: disabledChecks.has('docs'),
                                disabledChecks: [...disabledChecks],
                            };
                            broadcastState();
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify(latestState || { paused, autoFixOnSave, disabledChecks: [...disabledChecks] }));
                    }
                })
                .catch((e) => {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: String(e?.message || e) }));
                });
            return;
        }
        if (url.pathname === '/api/autofix' && req.method === 'POST') {
            const result = runSafeAutoFix();
            const next = executeScan(['manual-autofix']);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, fixed: result.fixed, state: next }));
            return;
        }
        if (url.pathname === '/api/run' && req.method === 'POST') {
            readJsonBody(req)
                .then((body) => runToolScript(String(body.tool || ''), body.args))
                .then((result) => {
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result));
                })
                .catch((e) => {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: String(e?.message || e) }));
                });
            return;
        }
        if (url.pathname === '/api/logs' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ logs: terminalLogs }));
            return;
        }
        if (url.pathname === '/api/glsl-info' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(getGlslSpecInfo()));
            return;
        }
        if (url.pathname === '/api/pack-setup' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(inspectPackArchitecture(ROOT)));
            return;
        }
        if (url.pathname === '/api/logs/clear' && req.method === 'POST') {
            terminalLogs.length = 0;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (url.pathname === '/api/lang/list' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(getLangList()));
            return;
        }
        if (url.pathname === '/api/lang/menu-schema' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(getMenuSchema()));
            return;
        }
        if (url.pathname === '/api/lang/entries' && req.method === 'GET') {
            try {
                const loc = String(url.searchParams.get('locale') || '');
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(getLangEntries(loc)));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: String(e?.message || e) }));
            }
            return;
        }
        if (url.pathname === '/api/lang/save' && req.method === 'POST') {
            readJsonBody(req, 512 * 1024)
                .then((body) => saveLangUpdates(body))
                .then((result) => {
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result));
                })
                .catch((e) => {
                    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: String(e?.message || e) }));
                });
            return;
        }
        if (url.pathname === '/events' && req.method === 'GET') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
            });
            if (latestState) {
                res.write(`event: scan\ndata: ${JSON.stringify(latestState)}\n\n`);
            }
            sseClients.add(res);
            req.on('close', () => sseClients.delete(res));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
    });

    server.listen(PORT, HOST, () => {
        console.log(`Live verification server running at http://${HOST}:${PORT}`);
        console.log(`Watching shaders/, .docs/, DOCUMENTATION.md, CONTRIBUTION.md, tools/pack.config.json (Ctrl+C to stop)\n`);
        setImmediate(() => executeScan(['startup']));
    });
}

function shutdown() {
    for (const w of watchers) {
        try { w.close(); } catch { /* ignore */ }
    }
    for (const res of sseClients) {
        try { res.end(); } catch { /* ignore */ }
    }
    if (server) server.close(() => process.exit(0));
    else process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);