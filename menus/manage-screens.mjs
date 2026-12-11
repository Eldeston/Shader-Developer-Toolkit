#!/usr/bin/env node
/**
 * Shader Dev & Community Toolkit — Iris Menu Screen Manager (tools/menus/manage-screens.mjs)
 *
 * Create, edit, reorganize, and safely delete Iris menu screens across:
 *   1. shaders/shaders.properties (enforcing cols x 8 slot cap — default 2x8 = 16 slots max)
 *   2. shaders/lang/en_US.lang (screen.<ID> + optional screen.<ID>.comment)
 *
 * Usage:
 *   node tools/menus/manage-screens.mjs --create MY_SCREEN --parent ROOT --label "My Screen" --comment "Description." [--columns 2] [--slots "OPT_A <empty>"] [--apply]
 *   node tools/menus/manage-screens.mjs --edit MY_SCREEN --slots "OPT_A OPT_B <empty> [SUB]" [--columns 2] [--apply]
 *   node tools/menus/manage-screens.mjs --move-item "[DIMn5]" --from CONFIGURATION --to MODDED_DIMS [--apply]
 *   node tools/menus/manage-screens.mjs --delete MY_SCREEN [--force] [--apply]
 *
 * Safe dry-run by default! Pass --apply to write files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, loadPackConfig } from '../lib/pack-config.mjs';
import {
    detectEol,
    checkColorTagBalance,
    insertIntoPropsScreen,
    insertIntoLangScreen,
} from '../lib/option-utils.mjs';
import { encodeLangValue, replaceLangKeyLines } from '../lib/mc-format.mjs';

const { flags } = parseArgs(process.argv.slice(2));

if (flags.help || flags.h || (!flags.create && !flags.edit && !flags['edit-meta'] && !flags['move-item'] && !flags.delete)) {
    console.log(`Usage:
  node tools/menus/manage-screens.mjs --create <ID> [--parent ROOT] [--label "<Name>"] [--comment "<Text>"] [--columns 2] [--slots "..."] [--apply]
  node tools/menus/manage-screens.mjs --edit <ID> --slots "<tok1> <tok2> ..." [--columns 2] [--apply]
  node tools/menus/manage-screens.mjs --edit-meta <ID> [--label "<Name>"] [--comment "<Text>"] [--rename <NEW_ID>] [--apply]
  node tools/menus/manage-screens.mjs --move-item <TOKEN> --from <SRC_SCREEN> --to <DST_SCREEN> [--apply]
  node tools/menus/manage-screens.mjs --delete <ID> [--force] [--apply]

Options:
  --parent <ID>       Parent screen to link [<ID>] into (default: ROOT; use "none" to skip linking)
  --columns <1|2|3>   Column count for the screen (default: 2; max slots = columns * 8)
  --slots "<list>"    Space-separated tokens (options, [SUBSCREEN], <profile>, <empty>)
  --label "<Name>"    Display title in en_US.lang (default: humanized screen ID)
  --comment "<Text>"  Tooltip in en_US.lang (checked for balanced § color tags; "" removes comment in --edit-meta)
  --rename <NEW_ID>   Atomically rename screen ID across shaders.properties and all shaders/lang/*.lang files
  --force             Bypass 2x8 cap or non-empty delete guards
  --apply             Write changes to disk (omit for safe dry-run)`);
    process.exit(0);
}

const cfg = loadPackConfig(process.cwd(), flags);
const SHADERS = cfg.shadersDir;
const apply = Boolean(flags.apply);
const force = Boolean(flags.force);

const propsPath = path.join(SHADERS, 'shaders.properties');
const langPath = path.join(SHADERS, 'lang/en_US.lang');

if (!fs.existsSync(propsPath)) {
    console.error(`Error: shaders.properties not found at ${propsPath}`);
    process.exit(1);
}

function normalizeScreenId(raw) {
    const clean = String(raw || '').trim().replace(/^screen\./, '').replace(/^\[|\]$/g, '');
    return clean || 'ROOT';
}

function findScreenBlock(propsText, screenId) {
    const lines = propsText.split(/\r?\n/);
    const isRoot = screenId === 'ROOT';
    const startRx = isRoot ? /^[ \t]*screen\s*=/ : new RegExp(`^[ \\t]*screen\\.${screenId}\\s*=`);
    const sIdx = lines.findIndex((l) => startRx.test(l));
    if (sIdx === -1) return null;
    let eIdx = sIdx;
    while (eIdx + 1 < lines.length && /\\\s*$/.test(lines[eIdx])) eIdx++;
    const eol = detectEol(propsText);
    const origBlock = lines.slice(sIdx, eIdx + 1).join(eol);
    const eqIdx = origBlock.indexOf('=');
    const lhs = origBlock.slice(0, eqIdx + 1);
    const rhs = origBlock.slice(eqIdx + 1);
    const tokens = rhs.replace(/\\\r?\n/g, ' ').trim().split(/\s+/).filter(Boolean);
    const baseIndent = (lines[sIdx].match(/^([ \t]*)/) || ['', ''])[1];
    return { sIdx, eIdx, origBlock, lhs, tokens, baseIndent, lines };
}

function formatScreenBlock(lhs, baseIndent, tokens, cols, eol) {
    const rowIndent = baseIndent + '    ';
    const list = tokens.length > 0 ? tokens : ['<empty>', '<empty>'];
    const rows = [];
    for (let i = 0; i < list.length; i += cols) {
        rows.push(rowIndent + list.slice(i, i + cols).join(' '));
    }
    return `${lhs.trimEnd()} \\${eol}${rows.join(` \\${eol}`)}`;
}

function getScreenColumns(propsText, screenId) {
    const isRoot = screenId === 'ROOT';
    const rx = new RegExp(`^[ \\t]*${isRoot ? 'screen' : 'screen\\.' + screenId}\\.columns\\s*=\\s*(\\d+)`, 'm');
    const m = propsText.match(rx);
    return m ? Number(m[1]) : 2;
}

function setScreenColumns(propsText, screenId, cols, eol) {
    const isRoot = screenId === 'ROOT';
    const colKey = isRoot ? 'screen.columns' : `screen.${screenId}.columns`;
    const rx = new RegExp(`^([ \\t]*)${colKey.replace(/\./g, '\\.')}\\s*=\\s*\\d+[^\\r\\n]*$`, 'm');
    if (rx.test(propsText)) {
        if (cols === 2) {
            return propsText.replace(new RegExp(`^[ \\t]*${colKey.replace(/\./g, '\\.')}\\s*=\\s*\\d+[^\\r\\n]*\\r?\\n?`, 'm'), '');
        }
        return propsText.replace(rx, `$1${colKey} = ${cols}`);
    }
    if (cols === 2) return propsText;
    const blk = findScreenBlock(propsText, screenId);
    if (!blk) return propsText;
    return propsText.replace(blk.origBlock, `${blk.origBlock}${eol}${blk.baseIndent}${colKey} = ${cols}`);
}

// ============================================================================
// MODE 1: --create <ID>
// ============================================================================
if (flags.create) {
    const screenId = normalizeScreenId(flags.create);
    if (screenId === 'ROOT' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(screenId)) {
        console.error(`Error: Invalid screen ID "${flags.create}". Use SCREAMING_CASE (e.g. MY_SCREEN or MODDED_DIMS).`);
        process.exit(1);
    }

    const parentRaw = flags.parent !== undefined ? String(flags.parent).trim() : 'ROOT';
    const linkParent = parentRaw.toLowerCase() !== 'none';
    const parentId = linkParent ? normalizeScreenId(parentRaw) : null;
    const cols = flags.columns !== undefined ? Number(flags.columns) : 2;
    if (!Number.isInteger(cols) || cols < 1 || cols > 4) {
        console.error('Error: --columns must be an integer between 1 and 4.');
        process.exit(1);
    }

    const slots = flags.slots && String(flags.slots).trim()
        ? String(flags.slots).trim().split(/\s+/).filter(Boolean)
        : ['<empty>', '<empty>'];
    const maxSlots = cols * 8;
    if (slots.length > maxSlots && !force) {
        console.error(`[GUARD] Initial slots (${slots.length}) exceed ${cols}x8 (${maxSlots}) Iris cap.`);
        process.exit(1);
    }

    const humanLabel = screenId.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    const label = flags.label ? String(flags.label).trim() : humanLabel;
    const comment = flags.comment ? String(flags.comment).trim() : '';
    const colorErr = checkColorTagBalance(comment);
    if (colorErr) {
        console.error(`[GUARD] Invalid --comment: ${colorErr}`);
        process.exit(1);
    }

    const propsRaw = fs.readFileSync(propsPath, 'utf8');
    const propsEol = detectEol(propsRaw);
    if (findScreenBlock(propsRaw, screenId) && !force) {
        console.error(`[GUARD] screen.${screenId} already exists in shaders/shaders.properties.`);
        process.exit(1);
    }

    let nextProps = propsRaw;
    let parentInfo = '(not linked)';
    let baseIndent = '    ';

    if (linkParent) {
        const pBlk = findScreenBlock(nextProps, parentId);
        if (!pBlk) {
            console.error(`[GUARD] Parent screen "${parentId === 'ROOT' ? 'screen' : 'screen.' + parentId}" not found in shaders/shaders.properties.`);
            process.exit(1);
        }
        baseIndent = pBlk.baseIndent + (parentId === 'ROOT' ? '    ' : '    ');
        try {
            const res = insertIntoPropsScreen(nextProps, parentId, `[${screenId}]`, propsEol, force);
            nextProps = res.text;
            parentInfo = `${parentId === 'ROOT' ? 'screen' : 'screen.' + parentId} (${res.slotCount}/${res.maxSlots} slots)`;
        } catch (e) {
            console.error(`[GUARD] ${e.message}`);
            process.exit(1);
        }
    }

    // Insert new screen block right after parent screen block (or before ## Sliders / EOF)
    const newBlockText = formatScreenBlock(`${baseIndent}screen.${screenId} =`, baseIndent, slots, cols, propsEol) +
        (cols !== 2 ? `${propsEol}${baseIndent}screen.${screenId}.columns = ${cols}` : '');
    const refreshedParent = linkParent ? findScreenBlock(nextProps, parentId) : null;
    if (refreshedParent) {
        nextProps = nextProps.replace(refreshedParent.origBlock, `${refreshedParent.origBlock}${propsEol}${propsEol}${newBlockText}`);
    } else {
        const slidersAnchor = nextProps.match(/^[ \t]*##\s*Sliders/m);
        if (slidersAnchor) {
            nextProps = nextProps.replace(slidersAnchor[0], `${newBlockText}${propsEol}${propsEol}${slidersAnchor[0]}`);
        } else {
            nextProps = `${nextProps.replace(/[\r\n]+$/, '')}${propsEol}${propsEol}${newBlockText}`;
        }
    }

    // Update en_US.lang
    let nextLang = null;
    const langEntries = [`screen.${screenId} = ${label}`];
    if (comment) langEntries.push(`screen.${screenId}.comment = ${encodeLangValue(comment, '    ', '\n')}`);
    if (fs.existsSync(langPath)) {
        const langRaw = fs.readFileSync(langPath, 'utf8');
        const langEol = detectEol(langRaw);
        if (new RegExp(`^\\s*screen\\.${screenId}\\s*=`, 'm').test(langRaw) && !force) {
            console.error(`[GUARD] screen.${screenId} already exists in shaders/lang/en_US.lang.`);
            process.exit(1);
        }
        nextLang = insertIntoLangScreen(langRaw, linkParent ? parentId : 'ROOT', langEntries, langEol).replace(/[\r\n]+$/, '');
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Create Screen: screen.${screenId}`);
    console.log(`  Parent Link    : ${parentInfo}`);
    console.log(`  Grid           : ${cols}x8 (${slots.length}/${maxSlots} slots) -> [${slots.join(' ')}]`);
    console.log(`  en_US.lang     : ${langEntries.join(' | ')}`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to create the screen.');
        process.exit(0);
    }

    fs.writeFileSync(propsPath, nextProps, 'utf8');
    if (nextLang !== null) fs.writeFileSync(langPath, nextLang, 'utf8');
    console.log(`\nCreated screen.${screenId}! Run "node tools/pack/validate-pack.mjs" to verify.`);
    process.exit(0);
}

// ============================================================================
// MODE 2: --edit <ID> --slots "..."
// ============================================================================
if (flags.edit) {
    const screenId = normalizeScreenId(flags.edit);
    const propsRaw = fs.readFileSync(propsPath, 'utf8');
    const propsEol = detectEol(propsRaw);
    const blk = findScreenBlock(propsRaw, screenId);
    if (!blk) {
        console.error(`[GUARD] Screen "${screenId === 'ROOT' ? 'screen' : 'screen.' + screenId}" not found in shaders/shaders.properties.`);
        process.exit(1);
    }

    const cols = flags.columns !== undefined ? Number(flags.columns) : getScreenColumns(propsRaw, screenId);
    if (!Number.isInteger(cols) || cols < 1 || cols > 4) {
        console.error('Error: --columns must be between 1 and 4.');
        process.exit(1);
    }
    const maxSlots = cols * 8;
    const slots = flags.slots !== undefined
        ? String(flags.slots).trim().split(/\s+/).filter(Boolean)
        : blk.tokens;
    if (slots.length === 0) {
        console.error('Error: --slots cannot be empty (use "<empty> <empty>" for an empty screen).');
        process.exit(1);
    }
    if (slots.length > maxSlots && !force) {
        console.error(`[GUARD] Screen "${screenId}" has ${slots.length} slots (exceeds ${cols}x8 = ${maxSlots} Iris cap). Pass --force to override.`);
        process.exit(1);
    }

    const rebuilt = formatScreenBlock(blk.lhs, blk.baseIndent, slots, cols, propsEol);
    let nextProps = propsRaw.replace(blk.origBlock, rebuilt);
    if (flags.columns !== undefined) {
        nextProps = setScreenColumns(nextProps, screenId, cols, propsEol);
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Edit Screen: ${screenId === 'ROOT' ? 'screen' : 'screen.' + screenId}`);
    console.log(`  Grid           : ${cols}x8 (${slots.length}/${maxSlots} slots)`);
    console.log(`  Before (${blk.tokens.length})    : ${blk.tokens.join(' ')}`);
    console.log(`  After  (${slots.length})    : ${slots.join(' ')}`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to save screen layout.');
        process.exit(0);
    }

    fs.writeFileSync(propsPath, nextProps, 'utf8');
    console.log(`\nUpdated ${screenId === 'ROOT' ? 'screen' : 'screen.' + screenId}!`);
    process.exit(0);
}

// ============================================================================
// MODE 3: --move-item <TOKEN> --from <SRC> --to <DST>
// ============================================================================
if (flags['move-item']) {
    const token = String(flags['move-item']).trim();
    const fromId = normalizeScreenId(flags.from);
    const toId = normalizeScreenId(flags.to);
    if (!token || !flags.from || !flags.to || fromId === toId) {
        console.error('Error: Usage: node tools/menus/manage-screens.mjs --move-item <TOKEN> --from <SRC_SCREEN> --to <DST_SCREEN> [--apply]');
        process.exit(1);
    }

    const propsRaw = fs.readFileSync(propsPath, 'utf8');
    const propsEol = detectEol(propsRaw);
    const srcBlk = findScreenBlock(propsRaw, fromId);
    const dstBlk = findScreenBlock(propsRaw, toId);
    if (!srcBlk) { console.error(`[GUARD] Source screen "${fromId}" not found.`); process.exit(1); }
    if (!dstBlk) { console.error(`[GUARD] Destination screen "${toId}" not found.`); process.exit(1); }

    const tokIdx = srcBlk.tokens.indexOf(token);
    if (tokIdx === -1) {
        console.error(`[GUARD] Token "${token}" not found on screen "${fromId}".`);
        process.exit(1);
    }

    const nextSrcTokens = srcBlk.tokens.filter((_, i) => i !== tokIdx);
    const srcCols = getScreenColumns(propsRaw, fromId);
    const rebuiltSrc = formatScreenBlock(srcBlk.lhs, srcBlk.baseIndent, nextSrcTokens.length ? nextSrcTokens : ['<empty>', '<empty>'], srcCols, propsEol);
    let nextProps = propsRaw.replace(srcBlk.origBlock, rebuiltSrc);

    let dstRes;
    try {
        dstRes = insertIntoPropsScreen(nextProps, toId, token, propsEol, force);
        nextProps = dstRes.text;
    } catch (e) {
        console.error(`[GUARD] ${e.message}`);
        process.exit(1);
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Move Item: ${token}`);
    console.log(`  From : ${fromId} (${srcBlk.tokens.length} -> ${Math.max(2, nextSrcTokens.length)} slots)`);
    console.log(`  To   : ${toId} (${dstRes.slotCount}/${dstRes.maxSlots} slots)`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to move item.');
        process.exit(0);
    }

    fs.writeFileSync(propsPath, nextProps, 'utf8');
    console.log(`\nMoved ${token} from ${fromId} -> ${toId}!`);
    process.exit(0);
}

// ============================================================================
// MODE 4: --delete <ID>
// ============================================================================
if (flags.delete) {
    const screenId = normalizeScreenId(flags.delete);
    if (screenId === 'ROOT') {
        console.error('[GUARD] Refusing to delete the root screen.');
        process.exit(1);
    }

    const propsRaw = fs.readFileSync(propsPath, 'utf8');
    const propsEol = detectEol(propsRaw);
    const blk = findScreenBlock(propsRaw, screenId);
    if (!blk) {
        console.error(`[GUARD] screen.${screenId} not found in shaders/shaders.properties.`);
        process.exit(1);
    }

    const realItems = blk.tokens.filter((t) => t !== '<empty>');
    if (realItems.length > 0 && !force) {
        console.error(`[GUARD] screen.${screenId} still contains ${realItems.length} item(s): ${realItems.join(', ')}. Move/remove them first or pass --force.`);
        process.exit(1);
    }

    // Remove screen.<ID> block & optional .columns line
    let nextProps = propsRaw.replace(new RegExp(`[ \\t]*screen\\.${screenId}\\.columns\\s*=\\s*\\d+[^\\r\\n]*\\r?\\n?`, 'g'), '');
    const blk2 = findScreenBlock(nextProps, screenId);
    if (blk2) {
        nextProps = nextProps.replace(`${blk2.origBlock}${propsEol}${propsEol}`, '').replace(`${blk2.origBlock}${propsEol}`, '').replace(blk2.origBlock, '');
    }

    // Remove [<screenId>] references from any parent screens
    let removedLinks = 0;
    const unwrappedScreens = [...nextProps.replace(/\\\r?\n/g, ' ').matchAll(/^\s*screen(?:\.([A-Za-z0-9_]+))?\s*=\s*(.+)$/gm)];
    for (const m of unwrappedScreens) {
        const pid = m[1] || 'ROOT';
        if (!m[2].includes(`[${screenId}]`)) continue;
        const pBlk = findScreenBlock(nextProps, pid);
        if (!pBlk) continue;
        const pCols = getScreenColumns(nextProps, pid);
        const filtered = pBlk.tokens.filter((t) => t !== `[${screenId}]`);
        const rebuiltP = formatScreenBlock(pBlk.lhs, pBlk.baseIndent, filtered.length ? filtered : ['<empty>', '<empty>'], pCols, propsEol);
        nextProps = nextProps.replace(pBlk.origBlock, rebuiltP);
        removedLinks++;
    }

    // Remove screen.<ID> and screen.<ID>.comment from en_US.lang
    let nextLang = null;
    let removedLang = 0;
    if (fs.existsSync(langPath)) {
        const langRaw = fs.readFileSync(langPath, 'utf8');
        const langEol = detectEol(langRaw);
        const langLines = langRaw.split(/\r?\n/);
        const kept = langLines.filter((l) => {
            if (new RegExp(`^\\s*screen\\.${screenId}(?:\\.comment)?\\s*=`).test(l)) {
                removedLang++;
                return false;
            }
            return true;
        });
        nextLang = kept.join(langEol).replace(/[\r\n]+$/, '');
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Delete Screen: screen.${screenId}`);
    console.log(`  Removed parent links : ${removedLinks}`);
    console.log(`  Removed en_US keys   : ${removedLang}`);

    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to delete screen.');
        process.exit(0);
    }

    fs.writeFileSync(propsPath, nextProps, 'utf8');
    if (nextLang !== null) fs.writeFileSync(langPath, nextLang, 'utf8');
    console.log(`\nDeleted screen.${screenId}! Run "node tools/pack/validate-pack.mjs" to verify.`);
    process.exit(0);
}

// ============================================================================
// MODE 5: --edit-meta <ID> [--label "..."] [--comment "..."] [--rename <NEW_ID>]
// ============================================================================
if (flags['edit-meta']) {
    const oldId = normalizeScreenId(flags['edit-meta']);
    if (oldId === 'ROOT') {
        console.error('[GUARD] Root screen (ROOT) has no screen.<ID> label/comment or renameable ID.');
        process.exit(1);
    }

    const propsRaw = fs.readFileSync(propsPath, 'utf8');
    if (!findScreenBlock(propsRaw, oldId)) {
        console.error(`[GUARD] screen.${oldId} not found in shaders/shaders.properties.`);
        process.exit(1);
    }

    const newIdRaw = flags.rename !== undefined ? normalizeScreenId(flags.rename) : null;
    const isRename = Boolean(newIdRaw && newIdRaw !== oldId);
    const targetId = isRename ? newIdRaw : oldId;

    if (isRename) {
        if (newIdRaw === 'ROOT' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(newIdRaw)) {
            console.error(`[GUARD] Invalid --rename screen ID "${flags.rename}". Use SCREAMING_CASE (e.g. POST_FX).`);
            process.exit(1);
        }
        if (findScreenBlock(propsRaw, newIdRaw)) {
            console.error(`[GUARD] Collision: screen.${newIdRaw} already exists in shaders/shaders.properties.`);
            process.exit(1);
        }
        if (fs.existsSync(langPath)) {
            const enRaw = fs.readFileSync(langPath, 'utf8');
            if (new RegExp(`^\\s*screen\\.${newIdRaw}\\s*=`, 'm').test(enRaw)) {
                console.error(`[GUARD] Collision: screen.${newIdRaw} already exists in shaders/lang/en_US.lang.`);
                process.exit(1);
            }
        }
    }

    if (flags.comment !== undefined) {
        const cErr = checkColorTagBalance(String(flags.comment));
        if (cErr) {
            console.error(`[GUARD] Invalid --comment: ${cErr}`);
            process.exit(1);
        }
    }

    const plannedWrites = [];
    const escRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // 1. Update shaders.properties on rename
    if (isRename) {
        let nextProps = propsRaw;
        nextProps = nextProps.replace(
            new RegExp(`^([ \\t]*screen\\.)${escRx(oldId)}(\\.(?:columns)\\s*=|\\s*=)`, 'gm'),
            `$1${newIdRaw}$2`,
        );
        nextProps = nextProps.replace(
            new RegExp(`\\[${escRx(oldId)}\\]`, 'g'),
            `[${newIdRaw}]`,
        );
        if (nextProps !== propsRaw) {
            plannedWrites.push({ file: propsPath, rel: 'shaders/shaders.properties', desc: `rename screen.${oldId} / [${oldId}] -> ${newIdRaw}`, content: nextProps });
        }
    }

    // 2. Update all shaders/lang/*.lang on rename, and en_US.lang for label/comment
    const langDir = path.join(SHADERS, 'lang');
    const langFiles = fs.existsSync(langDir)
        ? fs.readdirSync(langDir).filter((f) => f.endsWith('.lang')).sort().map((f) => path.join(langDir, f))
        : [];

    for (const lf of langFiles) {
        const raw = fs.readFileSync(lf, 'utf8');
        const eol = detectEol(raw);
        let next = raw;
        const changes = [];

        if (isRename) {
            const r1 = new RegExp(`^([ \\t]*(?:#[ \\t]*)?screen\\.)${escRx(oldId)}(\\.comment)?(\\s*=)`, 'gm');
            const replaced = next.replace(r1, `$1${newIdRaw}$2$3`);
            if (replaced !== next) {
                next = replaced;
                changes.push(`rename keys -> screen.${newIdRaw}`);
            }
        }

        if (path.basename(lf) === 'en_US.lang' && (flags.label !== undefined || flags.comment !== undefined)) {
            const lines = next.split(/\r?\n/);
            const keyRx = new RegExp(`^([ \\t]*)screen\\.${escRx(targetId)}\\s*=.*$`);
            const cmtRx = new RegExp(`^([ \\t]*)screen\\.${escRx(targetId)}\\.comment\\s*=.*$`);
            let keyIdx = lines.findIndex((l) => keyRx.test(l));
            let indent = keyIdx >= 0 ? (lines[keyIdx].match(keyRx)?.[1] || '') : '';

            if (flags.label !== undefined) {
                const cleanLbl = String(flags.label).trim();
                if (keyIdx >= 0) lines[keyIdx] = `${indent}screen.${targetId} = ${cleanLbl}`;
                else {
                    lines.push(`screen.${targetId} = ${cleanLbl}`);
                    keyIdx = lines.length - 1;
                }
                changes.push('update label');
            }
            if (flags.comment !== undefined) {
                const cleanCmt = String(flags.comment).trim();
                const cIdx = lines.findIndex((l) => cmtRx.test(l));
                if (cleanCmt === '') {
                    if (replaceLangKeyLines(lines, `screen.${targetId}.comment`, null, indent).found) {
                        changes.push('remove comment');
                    }
                } else if (cIdx >= 0) {
                    const cInd = lines[cIdx].match(cmtRx)?.[1] || indent;
                    const encoded = encodeLangValue(cleanCmt, cInd, eol);
                    replaceLangKeyLines(lines, `screen.${targetId}.comment`, encoded, cInd);
                    changes.push('update comment');
                } else {
                    const encoded = encodeLangValue(cleanCmt, indent, eol);
                    const cmtLines = `${indent}screen.${targetId}.comment = ${encoded}`.split(/\r?\n/);
                    if (keyIdx >= 0) lines.splice(keyIdx + 1, 0, ...cmtLines);
                    else lines.push(...cmtLines);
                    changes.push('add comment');
                }
            }
            next = lines.join(eol).replace(/[\r\n]+$/, '');
        }

        if (next !== raw) {
            plannedWrites.push({
                file: lf,
                rel: path.relative(cfg.rootDir, lf).replace(/\\/g, '/'),
                desc: changes.join(', '),
                content: next,
            });
        }
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'} | Edit Screen Metadata: screen.${oldId}${isRename ? ` -> screen.${newIdRaw}` : ''}`);
    if (flags.label !== undefined) console.log(`  Label   : ${String(flags.label).trim()}`);
    if (flags.comment !== undefined) console.log(`  Comment : ${String(flags.comment).trim() || '(removed)'}`);
    if (plannedWrites.length === 0) {
        console.log('\nNo changes detected.');
        process.exit(0);
    }
    console.log(`\nFiles to update (${plannedWrites.length}):`);
    for (const w of plannedWrites) {
        console.log(`  ${apply ? '[WRITE]' : '[PLAN] '} ${w.rel} (${w.desc})`);
        if (apply) fs.writeFileSync(w.file, w.content, 'utf8');
    }
    if (!apply) {
        console.log('\n[DRY RUN] No files modified. Re-run with --apply to save screen changes.');
    } else {
        console.log(`\nUpdated screen.${targetId}! Run "node tools/pack/validate-pack.mjs" to verify.`);
    }
    process.exit(0);
}
