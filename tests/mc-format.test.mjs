import assert from 'node:assert/strict';
import test from 'node:test';
import { MC_COLORS, MC_FORMATS, analyzeMcFormatting, compareMcFormatting } from '../lib/mc-format.mjs';

test('accepts all 16 Minecraft colors and all 5 style formats when closed with §r', () => {
    for (const c of MC_COLORS) {
        const res = analyzeMcFormatting(`§${c.code}Sample§r`);
        assert.equal(res.balanced, true, `color §${c.code} should be balanced`);
        assert.deepEqual(res.codes, [`§${c.code}`]);
        assert.deepEqual(res.invalidCodes, []);
    }
    for (const f of MC_FORMATS.filter((x) => x.code !== 'r')) {
        const res = analyzeMcFormatting(`§${f.code}Sample§r`);
        assert.equal(res.balanced, true, `format §${f.code} should be balanced`);
        assert.deepEqual(res.codes, [`§${f.code}`]);
        assert.deepEqual(res.invalidCodes, []);
    }
});

test('handles stacked color + format codes closed by a single §r', () => {
    const res = analyzeMcFormatting('§c§l§oHigh impact§r normal §bInfo§r');
    assert.equal(res.balanced, true);
    assert.equal(res.spanCount, 2);
    assert.equal(res.resetCount, 2);
    assert.deepEqual(res.codes, ['§c', '§l', '§o', '§b']);
});

test('flags invalid codes, dangling EOF §, unclosed spans, stray §r, and format-before-color reset', () => {
    assert.deepEqual(analyzeMcFormatting('§gBad§r').invalidCodes, ['§g']);
    assert.deepEqual(analyzeMcFormatting('Trailing §').invalidCodes, ['§(EOF)']);
    assert.equal(analyzeMcFormatting('§aUnclosed').balanced, false);
    assert.equal(analyzeMcFormatting('Stray§r').balanced, false);
    assert.equal(analyzeMcFormatting('§aFirst §bSecond§r').balanced, false);
    // In Minecraft, a color code after a format code wipes the format
    assert.equal(analyzeMcFormatting('§lBold §cRed§r').balanced, false);
});

test('compareMcFormatting checks full color + format code parity against source', () => {
    const ok = compareMcFormatting('§c§lWarning:§r §bRequires LabPBR§r', '§bExige LabPBR§r §c§lAviso:§r');
    assert.equal(ok.ok, true);

    const missingFormat = compareMcFormatting('§c§lWarning§r', '§cAviso§r');
    assert.equal(missingFormat.ok, false);
    assert.match(missingFormat.errors[0], /§ tag mismatch/);

    const invalid = compareMcFormatting('§aGood§r', '§zBad§r');
    assert.equal(invalid.ok, false);
    assert.match(invalid.errors[0], /invalid § code/);
});
