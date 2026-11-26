// node src/geoselect.check.ts: Select Geometry and the Cage tool through the real store, on a strip of four quads
// and a second shell beside it — a box takes whole polygons, Ctrl+= / Ctrl+- grow and shrink by a ring of faces,
// Ctrl+L takes the shell, the Cage tool's box selects what lies inside it and goes when the selection changes, and a
// click fits a box round the face.
import assert from 'node:assert';
import { createServer } from 'vite';

(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const vite = await createServer({ configFile: false, server: { middlewareMode: true }, appType: 'custom', logLevel: 'error', resolve: { preserveSymlinks: true } });
try {
  const store = await vite.ssrLoadModule('/src/store.ts') as typeof import('./store.ts');
  // quads 0..3 along x (two triangles each, one polygon each), then quad 4 apart from them (its own shell)
  const xs = [0, 1, 2, 3, 5], pos: number[] = [], uv: number[] = [];
  for (const x of xs) {
    const q = [x, 0, x + 1, 0, x + 1, 1, x, 0, x + 1, 1, x, 1];
    for (let k = 0; k < 12; k += 2) { pos.push(q[k], q[k + 1], 0); uv.push(q[k] / 6, q[k + 1] / 6 + 0.4); }
  }
  const tris = pos.length / 9, soup = new Float32Array(pos);
  const poly = Int32Array.from({ length: tris }, (_, t) => t >> 1);
  const part = { name: 'strip', soup, poly, sides: new Int32Array(xs.length).fill(4), seams: [], marked: [], solved: [], visible: true, textured: true };
  const out = { positions: pos, uvs: uv, stretch: new Array(tris).fill(0.01), island: new Array(tris).fill(0), source: Array.from({ length: tris }, (_, t) => t) };
  store.useApp.setState({ parts: [part], result: { parts: [out], stats: {} } as never, uvs: [new Float32Array(uv)], textureResolution: 256, workspace: 'paint', activePart: 0 });
  store.setPaint({ tool: 'wand', by: 'face' });
  const m = { shift: false, alt: false, ctrl: false };
  // which quads the selection holds (the texel under each triangle's UV middle)
  const held = () => {
    const s = store.texSet(0), n = s.size, q = new Set<number>();
    for (let t = 0; t < tris; t++) {
      const u = (uv[t * 6] + uv[t * 6 + 2] + uv[t * 6 + 4]) / 3, v = (uv[t * 6 + 1] + uv[t * 6 + 3] + uv[t * 6 + 5]) / 3;
      if (s.sel && s.sel[Math.floor(v * n) * n + Math.floor(u * n)] >= 128) q.add(t >> 1);
    }
    return [...q].sort().join(',');
  };

  // a box over one triangle's middle takes its whole quad
  store.selectGeometry(new Map([[0, [2]]]), m);
  assert.equal(held(), '1', 'a box over one triangle takes its polygon');
  store.growGeometry(1);
  assert.equal(held(), '0,1,2', 'Ctrl+= takes the faces across its edges');
  store.growGeometry(-1);
  assert.equal(held(), '0,1', 'Ctrl+- drops the faces beside unselected ones (none past the open end of the strip, as Blender does)');
  store.selectGeometry(new Map([[0, [2]]]), m);
  store.selectLinkedGeometry();
  assert.equal(held(), '0,1,2,3', 'Ctrl+L takes the connected shell, not the quad apart from it');
  store.selectGeometry(new Map([[0, [8]]]), { ...m, alt: true });
  assert.equal(held(), '0,1,2,3', 'Alt takes away (nothing selected there)');
  store.selectGeometry(new Map([[0, [0]]]), { ...m, alt: true });
  assert.equal(held(), '1,2,3', 'Alt takes a face away');

  // Cage tool: a click on quad 3 fits a box round it; the selection is what lies inside it
  store.setPaint({ tool: 'cage', by: 'face' });
  store.cageAt(0, 6, m);
  const box = store.useApp.getState().paintBox!;
  assert.ok(box, 'a click makes a box');
  assert.ok(Math.abs(box.center[0] - 3.5) < 1e-6 && Math.abs(box.center[1] - 0.5) < 1e-6, 'round the clicked quad');
  assert.equal(held(), '3', 'and selects what lies inside it');
  store.editPaintBox({ center: [1.5, 0.5, 0] });
  assert.equal(held(), '1', 'moving the box moves the selection');
  store.editPaintBox({ center: [2, 0.5, 0], half: [2.1, 0.6, 0.1] });
  assert.equal(held(), '0,1,2,3', 'scaling it widens it');
  store.editPaintBox({ invert: true });
  assert.equal(held(), '4', 'Invert takes everything outside');
  // the box's layer: a Box mask in the box
  store.addCage('mask');
  const l = store.texSet(0).layers[store.texSet(0).active];
  assert.ok(l.cage && Math.abs(l.cage.center[0] - 2) < 1e-6 && l.cage.invert, 'New box mask layer takes the drawn box');
  // a selection made some other way drops the box
  store.selectGeometry(new Map([[0, [0]]]), m);
  assert.equal(store.useApp.getState().paintBox, null, 'another selection drops the box');
  console.log('geoselect ok');
} finally {
  await vite.close();
}
