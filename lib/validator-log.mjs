/**
 * Rolling plain-text log writer for Shader Dev & Community Toolkit validator scans.
 *
 * Stores from 1 up to any configured number (`maxEntries`) of recent validator scans
 * in a single plain-text log file (default: `tools/.logs/validator.log`), with each
 * diagnostic explicitly tagged by the validator that produced it (e.g. `pack:includes`,
 * `pack:lang`, `glslang:compile`, `glslang:link`, `glslang:voxy`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './pack-config.mjs';

export const DEFAULT_LOG_PATH = path.join(TOOL_DIR, '.logs', 'validator.log');
const ENTRY_START_PREFIX = '===== VALIDATOR SCAN | ';
const ENTRY_END_LINE = '===== END VALIDATOR SCAN =====';

export const SECTION_VALIDATOR_TAGS = {
    includes: 'pack:includes',
    worlds: 'pack:worlds',
    dimOptions: 'pack:dim-options',
    ids: 'pack:ids',
    contracts: 'pack:contracts',
    lang: 'pack:lang',
    docs: 'pack:docs',
    quirks: 'pack:quirks',
    glslCompile: 'glslang',
};

export function resolveLogConfig(cfg = {}, options = {}) {
    const fileLogCfg = (cfg && typeof cfg.validatorLogs === 'object' && cfg.validatorLogs) ? cfg.validatorLogs : {};
    const enabled = options.writeLog !== undefined
        ? Boolean(options.writeLog)
        : (fileLogCfg.enabled !== undefined ? Boolean(fileLogCfg.enabled) : true);

    let maxEntries = 1;
    const rawMax = options.logMaxEntries !== undefined ? options.logMaxEntries : fileLogCfg.maxEntries;
    if (rawMax !== undefined && rawMax !== null && rawMax !== '') {
        const parsed = Number(rawMax);
        if (Number.isFinite(parsed)) {
            maxEntries = Math.max(0, Math.floor(parsed));
        }
    }

    const rootDir = options.rootDir || cfg?.rootDir || process.cwd();
    const rawPath = options.logFile || fileLogCfg.path || null;
    const logPath = rawPath
        ? (path.isAbsolute(rawPath) ? rawPath : path.resolve(rootDir, rawPath))
        : DEFAULT_LOG_PATH;

    return {
        enabled: enabled && maxEntries > 0,
        maxEntries,
        logPath,
    };
}

function indentMultiline(text, indent = '    ') {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    if (lines.length <= 1) return lines[0] || '';
    return `${lines[0]}\n${lines.slice(1).map((l) => `${indent}${l}`).join('\n')}`;
}

export function formatValidationLogEntry(report, meta = {}) {
    const status = report.ok
        ? (report.warningCount > 0 ? 'PASS (WARN)' : 'PASS')
        : 'FAIL';
    const headerParts = [
        report.timestamp || new Date().toISOString(),
        status,
        `${report.errorCount} error(s), ${report.warningCount} warning(s)`,
        `${report.durationMs ?? 0}ms`,
    ];
    if (meta.source) headerParts.push(`source: ${meta.source}`);
    if (Array.isArray(meta.triggers) && meta.triggers.length > 0) {
        headerParts.push(`triggers: ${meta.triggers.join(', ')}`);
    }

    const lines = [`${ENTRY_START_PREFIX}${headerParts.join(' | ')} =====`];

    for (const sec of report.sections || []) {
        const secTag = sec.validator || SECTION_VALIDATOR_TAGS[sec.id] || sec.id || 'pack';
        const secStatus = sec.status === 'fail'
            ? 'FAIL'
            : (sec.status === 'warn' ? 'WARN' : (sec.status === 'skipped' ? 'SKIP' : 'PASS'));
        const counts = (sec.errors?.length || sec.warnings?.length)
            ? ` (${sec.errors?.length || 0} err, ${sec.warnings?.length || 0} warn)`
            : '';
        lines.push(`[${secStatus.padEnd(4)}] ${secTag.padEnd(16)} | ${sec.summary || sec.title}${counts}`);

        for (const e of sec.errors || []) {
            const tag = e.validator || secTag;
            const loc = e.file ? ` (${e.file}${e.line ? `:${e.line}` : ''})` : '';
            lines.push(`  [ERROR][${tag}]${loc} ${indentMultiline(e.message)}`);
        }
        for (const w of sec.warnings || []) {
            const tag = w.validator || secTag;
            const loc = w.file ? ` (${w.file}${w.line ? `:${w.line}` : ''})` : '';
            lines.push(`  [WARN] [${tag}]${loc} ${indentMultiline(w.message)}`);
        }
    }

    lines.push(ENTRY_END_LINE);
    return lines.join('\n');
}

export function parseValidationLogEntries(content) {
    if (!content) return [];
    const norm = content.replace(/\r\n/g, '\n');
    const entries = [];
    let pos = 0;
    while (pos < norm.length) {
        const start = norm.indexOf(ENTRY_START_PREFIX, pos);
        if (start === -1) break;
        const end = norm.indexOf(ENTRY_END_LINE, start);
        if (end === -1) {
            entries.push(norm.slice(start).trim());
            break;
        }
        entries.push(norm.slice(start, end + ENTRY_END_LINE.length).trim());
        pos = end + ENTRY_END_LINE.length;
    }
    return entries;
}

export function writeValidationLog(report, { cfg = {}, rootDir, writeLog, logMaxEntries, logFile, source, triggers } = {}) {
    const resolved = resolveLogConfig(cfg, { rootDir, writeLog, logMaxEntries, logFile });
    if (!resolved.enabled) {
        return { written: false, path: resolved.logPath, keptEntries: 0, maxEntries: resolved.maxEntries };
    }

    const newEntry = formatValidationLogEntry(report, { source, triggers });
    let existingEntries = [];
    if (resolved.maxEntries > 1 && fs.existsSync(resolved.logPath)) {
        try {
            existingEntries = parseValidationLogEntries(fs.readFileSync(resolved.logPath, 'utf8'));
        } catch {
            existingEntries = [];
        }
    }

    const kept = [...existingEntries, newEntry].slice(-resolved.maxEntries);
    fs.mkdirSync(path.dirname(resolved.logPath), { recursive: true });
    fs.writeFileSync(resolved.logPath, `${kept.join('\n\n')}\n`, 'utf8');

    return {
        written: true,
        path: resolved.logPath,
        keptEntries: kept.length,
        maxEntries: resolved.maxEntries,
    };
}
