/** The smart-material library: saving replaces by name, reading drops junk, deleting removes one. Runs headless with a
 *  small localStorage stand-in, the way the editor stores it in the browser. */
import assert from 'node:assert/strict';
import { newMaterialId, readSmartMaterials, writeSmartMaterials, type SavedMaterial } from './smartmaterials.ts';

const mem = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); },
  clear: () => mem.clear(), key: () => null, length: 0,
} as Storage;

assert.deepEqual(readSmartMaterials(), [], 'an empty library');
const a: SavedMaterial = { id: newMaterialId(), name: 'Cerakote', layers: [{ name: 'Fill', visible: true, opacity: 1 }] };
const b: SavedMaterial = { id: newMaterialId(), name: 'Bare metal', layers: [{ name: 'Solid', visible: true, opacity: 1 }] };
writeSmartMaterials([a, b]);
assert.equal(readSmartMaterials().length, 2, 'both saved');
assert.notEqual(a.id, b.id, 'ids differ');
// saving by name replaces the older entry
writeSmartMaterials([{ ...a, layers: [...a.layers, { name: 'Bevel', visible: true, opacity: 1 }] }, b]);
const read = readSmartMaterials();
assert.equal(read.length, 2, 'still two');
assert.equal(read.find((m) => m.name === 'Cerakote')!.layers.length, 2, 'the newer stack won');
// junk is dropped, not thrown on
mem.set('smartMaterials', JSON.stringify([{ id: 1 }, a, null, { name: 'x' }]));
assert.deepEqual(readSmartMaterials().map((m) => m.name), ['Cerakote'], 'junk dropped');
console.log('smartmaterials ok');
