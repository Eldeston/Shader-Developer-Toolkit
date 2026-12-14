/**
 * Native GPU OpenGL Driver (`glCompileShader` + `glLinkProgram`) backend.
 *
 * Zero external dependencies: on Windows, compiles `tools/lib/gl-driver-win.cs` once into
 * the gitignored `tools/.bin/gl-driver.exe` (via built-in .NET Framework `csc.exe`, falling
 * back to `gl-driver-win.ps1` if needed) to create a single headless 1x1 WGL OpenGL context
 * and compile/link an entire batch of shaders directly on the local GPU driver.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOL_DIR } from './pack-config.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_HELPER_CS = path.join(LIB_DIR, 'gl-driver-win.cs');
const WIN_HELPER_PS1 = path.join(LIB_DIR, 'gl-driver-win.ps1');
export const WIN_COMPILED_EXE = path.join(TOOL_DIR, '.bin', 'gl-driver.exe');
const WIN_COMPILED_HASH = path.join(TOOL_DIR, '.bin', 'gl-driver.sha1');

let cachedDriverInfo = undefined;
let resolvedWinExe = undefined;

function findDotNetCsc() {
    const winDir = process.env.WINDIR || 'C:\\Windows';
    const candidates = [
        path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ];
    for (const c of candidates) {
        if (fs.existsSync(c)) return c;
    }
    return null;
}

/**
 * Ensures `tools/.bin/gl-driver.exe` is compiled and up to date with `gl-driver-win.cs`.
 * Returns the `.exe` path if ready, or `null` to fall back to `gl-driver-win.ps1`.
 */
export function ensureWinGlDriverExe() {
    if (resolvedWinExe !== undefined) return resolvedWinExe;
    if (process.platform !== 'win32' || !fs.existsSync(WIN_HELPER_CS)) {
        resolvedWinExe = null;
        return null;
    }
    try {
        const src = fs.readFileSync(WIN_HELPER_CS, 'utf8');
        const hash = crypto.createHash('sha1').update(src).digest('hex');
        if (fs.existsSync(WIN_COMPILED_EXE) && fs.existsSync(WIN_COMPILED_HASH)) {
            const prevHash = fs.readFileSync(WIN_COMPILED_HASH, 'utf8').trim();
            if (prevHash === hash) {
                resolvedWinExe = WIN_COMPILED_EXE;
                return resolvedWinExe;
            }
        }
        const csc = findDotNetCsc();
        if (!csc) {
            resolvedWinExe = null;
            return null;
        }
        fs.mkdirSync(path.dirname(WIN_COMPILED_EXE), { recursive: true });
        execFileSync(csc, [
            '/nologo',
            '/optimize+',
            '/target:exe',
            '/reference:System.Web.Extensions.dll',
            `/out:${WIN_COMPILED_EXE}`,
            WIN_HELPER_CS,
        ], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 15000,
            windowsHide: true,
        });
        if (fs.existsSync(WIN_COMPILED_EXE)) {
            fs.writeFileSync(WIN_COMPILED_HASH, hash, 'utf8');
            resolvedWinExe = WIN_COMPILED_EXE;
            return resolvedWinExe;
        }
    } catch {
        // Fall back transparently to PowerShell helper
    }
    resolvedWinExe = null;
    return null;
}

function buildWinCommand(batchPath, outPath) {
    const exe = ensureWinGlDriverExe();
    if (exe) {
        return { cmd: exe, args: [batchPath, outPath] };
    }
    return {
        cmd: 'powershell.exe',
        args: [
            '-NoProfile',
            '-ExecutionPolicy', 'Bypass',
            '-File', WIN_HELPER_PS1,
            '-BatchPath', batchPath,
            '-OutPath', outPath,
        ],
    };
}

/**
 * Probes whether the native GPU OpenGL driver backend is available on this platform.
 * Returns `{ available, platform, vendor, renderer, version, signature, precompiled }` or `null`.
 */
export function detectGlDriverBackend(probe = null) {
    if (probe) return probe();
    if (cachedDriverInfo !== undefined) return cachedDriverInfo;
    if (process.platform !== 'win32' || (!fs.existsSync(WIN_HELPER_CS) && !fs.existsSync(WIN_HELPER_PS1))) {
        cachedDriverInfo = null;
        return null;
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-driver-probe-'));
    try {
        const batchPath = path.join(tempRoot, 'batch.json');
        const outPath = path.join(tempRoot, 'out.json');
        fs.writeFileSync(batchPath, JSON.stringify({ jobs: [] }), 'utf8');
        const { cmd, args } = buildWinCommand(batchPath, outPath);
        execFileSync(cmd, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 15000,
            windowsHide: true,
        });
        if (!fs.existsSync(outPath)) {
            cachedDriverInfo = null;
            return null;
        }
        const info = JSON.parse(fs.readFileSync(outPath, 'utf8'));
        cachedDriverInfo = {
            available: true,
            platform: 'win32-wgl',
            precompiled: Boolean(resolvedWinExe),
            vendor: info.vendor || 'unknown',
            renderer: info.renderer || 'unknown',
            version: info.version || 'unknown',
            signature: `gl-driver|${info.vendor || 'unknown'}|${info.renderer || 'unknown'}|${info.version || 'unknown'}`,
        };
        return cachedDriverInfo;
    } catch {
        cachedDriverInfo = null;
        return null;
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

/**
 * Compiles (and optionally links) a batch of staged GLSL jobs in a single OpenGL context.
 * jobs: Array<{ id: number, link: boolean, stages: Array<{ stage: string, path: string }> }>
 */
export function runGlDriverBatchSync(jobs, tempRoot) {
    if (process.platform !== 'win32') {
        throw new Error('Built-in GPU OpenGL driver backend currently requires Windows WGL (install glslang in tools/.bin/ on macOS/Linux).');
    }
    const batchPath = path.join(tempRoot, 'gl_driver_batch.json');
    const outPath = path.join(tempRoot, 'gl_driver_out.json');
    fs.writeFileSync(batchPath, JSON.stringify({ jobs }), 'utf8');
    const { cmd, args } = buildWinCommand(batchPath, outPath);
    execFileSync(cmd, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 90000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
    });
    return JSON.parse(fs.readFileSync(outPath, 'utf8'));
}

export function runGlDriverBatchAsync(jobs, tempRoot) {
    if (process.platform !== 'win32') {
        return Promise.reject(new Error('Built-in GPU OpenGL driver backend currently requires Windows WGL (install glslang in tools/.bin/ on macOS/Linux).'));
    }
    const batchPath = path.join(tempRoot, 'gl_driver_batch.json');
    const outPath = path.join(tempRoot, 'gl_driver_out.json');
    fs.writeFileSync(batchPath, JSON.stringify({ jobs }), 'utf8');
    const { cmd, args } = buildWinCommand(batchPath, outPath);
    return new Promise((resolve, reject) => {
        execFile(cmd, args, {
            encoding: 'utf8',
            timeout: 90000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                reject(err);
                return;
            }
            try {
                resolve(JSON.parse(fs.readFileSync(outPath, 'utf8')));
            } catch (readErr) {
                reject(readErr);
            }
        });
    });
}
