// node src/brush.check.ts: the brush presets and the spacing rule. The stroke path (paint.ts / store.ts) reads the same
// fields, so what a preset says is what the brush paints; this pins the arithmetic and that a saved preset round-trips.
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { BRUSH_DEFAULTS, BUILTIN_BRUSHES, alphaBrushes, findBrushPreset, shapeEquals, shapeOf, spacingStep } from './brush.ts';
import { alphaAt, type AlphaInfo } from './brushAlphas.ts';

// spacing is a share of the dab's diameter; the default 12.5% is the old quarter-radius step, and the rule clamps
assert.equal(spacingStep(10, 0.125), 2.5);
assert.ok(spacingStep(10, 0.5) > spacingStep(10, 0.125));
assert.equal(spacingStep(10, 0.001), 0.2);
assert.equal(spacingStep(10, 9), 30);
// a project restored without the field (saved before spacing existed) uses the default, never NaN: a NaN step placed
// no dabs on a drag, which is what "continuous brushing stopped working" looked like
assert.equal(spacingStep(10, undefined), 2.5);
assert.equal(spacingStep(10, NaN), 2.5);
// every built-in is a complete brush and finds itself by its fields
for (const b of BUILTIN_BRUSHES) {
  assert.ok(b.name && b.size > 0 && b.flow > 0 && b.hardness >= 0 && b.spacing > 0, b.name);
  assert.equal(findBrushPreset(shapeOf(b), [])?.id, b.id, b.name);
  assert.ok(shapeEquals(b, b));
}
// the starting brush is the Default preset, and moving one field leaves it a custom brush
const s = shapeOf(BRUSH_DEFAULTS);
assert.equal(findBrushPreset(s, [])?.id, 'default');
assert.equal(findBrushPreset({ ...s, size: s.size + 0.2 }, []), undefined);
// a saved preset survives JSON as the store writes it to localStorage
const custom = { ...BUILTIN_BRUSHES[0], id: 'mine-1', name: 'Mine', builtin: false };
assert.deepEqual(JSON.parse(JSON.stringify(custom)), custom);
// an image stamp: bilinear inside, empty outside (a 2×2 stamp, white on the right)
const stamp = { w: 2, h: 2, data: new Uint8Array([0, 255, 0, 255]) };
assert.equal(alphaAt(stamp, 0.75, 0.25), 1);
assert.equal(alphaAt(stamp, 0.25, 0.25), 0);
assert.ok(Math.abs(alphaAt(stamp, 0.5, 0.25) - 0.5) < 0.01);
assert.equal(alphaAt(stamp, -0.1, 0.5), 0);
assert.equal(alphaAt(stamp, 1, 0.5), 0);
// all 80 CC0 alphas ship, with a thumbnail each, named uniquely, and a menu entry for every one
const dir = new URL('../public/assets/brushes/', import.meta.url);
const list: AlphaInfo[] = JSON.parse(readFileSync(new URL('index.json', dir), 'utf8'));
assert.equal(list.length, 80, '80 CC0 alphas');
assert.equal(new Set(list.map((a) => a.name)).size, 80, 'names are unique');
for (const a of list) {
  assert.ok(existsSync(new URL(a.file, dir)), `${a.file} exists`);
  assert.ok(existsSync(new URL(a.thumb, dir)), `${a.thumb} exists`);
}
const brushes = alphaBrushes(list);
assert.equal(brushes.length, 80);
assert.ok(brushes.every((b) => b.alpha && b.name && b.id.startsWith('alpha-')));
console.log('brush ok');
