import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    formatValidationLogEntry,
    parseValidationLogEntries,
    resolveLogConfig,
    writeValidationLog,
} from '../lib/validator-log.mjs';

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'validator-log-test-'));
}

function sampleReport(tag, { ok = false, errValidator = 'glslang:compile', warnValidator = 'pack:docs' } = {}) {
    return {
        timestamp: `2026-12-14T20:00:0${tag}.000Z`,
        durationMs: 120 + tag,
        ok,
        errorCount: ok ? 0 : 2,
        warningCount: 1,
        sections: [
            {
                id: 'lang',
                validator: 'pack:lang',
                title: '6. Localization (en_US.lang) Parity & Color Rules',
                summary: 'Checked 10 keys.',
                status: ok ? 'pass' : 'fail',
                errors: ok ? [] : [{ message: `scan-${tag} bad tag`, file: 'shaders/lang/en_US.lang', line: 12, validator: 'pack:lang' }],
                warnings: [],
            },
            {
                id: 'docs',
                validator: 'pack:docs',
                title: '7. Documentation & Main Bus SVG',
                summary: 'Checked 5 docs.',
                status: 'warn',
                errors: [],
                warnings: [{ message: `scan-${tag} trailing newline`, file: '.docs/BUFFERS.md', line: null, validator: warnValidator }],
            },
            {
                id: 'glslCompile',
                validator: 'glslang',
                title: '8. GLSL Compiler Validation',
                summary: 'Compiled 10 native GLSL program(s).',
                status: ok ? 'pass' : 'fail',
                errors: ok ? [] : [{ message: `scan-${tag} undeclared identifier`, file: 'shaders/main/modded/physics_ocean.glsl', line: 67, validator: errValidator }],
                warnings: [],
            },
        ],
    };
}

test('default maxEntries=1 retains strictly the latest scan log and differentiates validators', () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, '.logs', 'validator.log');
    try {
        const r1 = writeValidationLog(sampleReport(1, { errValidator: 'glslang:link' }), { rootDir: dir, logFile: logPath });
        assert.equal(r1.written, true);
        assert.equal(r1.keptEntries, 1);
        assert.equal(r1.maxEntries, 1);

        const r2 = writeValidationLog(sampleReport(2, { errValidator: 'glslang:voxy' }), { rootDir: dir, logFile: logPath });
        assert.equal(r2.written, true);
        assert.equal(r2.keptEntries, 1);

        const text = fs.readFileSync(logPath, 'utf8');
        const entries = parseValidationLogEntries(text);
        assert.equal(entries.length, 1);
        assert.doesNotMatch(text, /scan-1/);
        assert.match(text, /\[ERROR\]\[pack:lang\]/);
        assert.match(text, /\[WARN\] \[pack:docs\]/);
        assert.match(text, /\[ERROR\]\[glslang:voxy\]/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('maxEntries=N keeps up to N most recent scans and trims older scans', () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, 'validator.log');
    try {
        for (let i = 1; i <= 5; i++) {
            const res = writeValidationLog(sampleReport(i), {
                rootDir: dir,
                logFile: logPath,
                logMaxEntries: 3,
                source: 'cli',
            });
            assert.equal(res.keptEntries, Math.min(i, 3));
            assert.equal(res.maxEntries, 3);
        }
        const text = fs.readFileSync(logPath, 'utf8');
        const entries = parseValidationLogEntries(text);
        assert.equal(entries.length, 3);
        assert.doesNotMatch(text, /scan-1/);
        assert.doesNotMatch(text, /scan-2/);
        assert.match(entries[0], /scan-3/);
        assert.match(entries[1], /scan-4/);
        assert.match(entries[2], /scan-5/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('maxEntries=0 or writeLog=false disables log writing without creating files', () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, 'disabled.log');
    try {
        const r1 = writeValidationLog(sampleReport(1), { rootDir: dir, logFile: logPath, logMaxEntries: 0 });
        assert.equal(r1.written, false);
        assert.equal(fs.existsSync(logPath), false);

        const r2 = writeValidationLog(sampleReport(1), { rootDir: dir, logFile: logPath, writeLog: false, logMaxEntries: 5 });
        assert.equal(r2.written, false);
        assert.equal(fs.existsSync(logPath), false);

        const cfg = resolveLogConfig({ validatorLogs: { enabled: true, maxEntries: 4, path: 'custom.log' } }, { rootDir: dir });
        assert.equal(cfg.enabled, true);
        assert.equal(cfg.maxEntries, 4);
        assert.equal(cfg.logPath, path.join(dir, 'custom.log'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('formatValidationLogEntry indents multiline compiler errors cleanly under their validator tag', () => {
    const rep = sampleReport(9, { errValidator: 'glslang:compile' });
    rep.sections[2].errors[0].message = 'shaders/world0/physics_ocean.fsh\nERROR: shaders/lib/lighting/complexShadingForward.glsl:67: undeclared';
    const text = formatValidationLogEntry(rep, { source: 'dev-server', triggers: ['shaders/main/modded/physics_ocean.glsl'] });
    assert.match(text, /source: dev-server \| triggers: shaders\/main\/modded\/physics_ocean\.glsl/);
    assert.match(text, /\[ERROR\]\[glslang:compile\] \(shaders\/main\/modded\/physics_ocean\.glsl:67\) shaders\/world0\/physics_ocean\.fsh\n    ERROR: shaders\/lib\/lighting\/complexShadingForward\.glsl:67: undeclared/);
});
