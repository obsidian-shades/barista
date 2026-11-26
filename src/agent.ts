// The editor half of Barista's agent bridge: a small, explicit command API over the running editor, so an MCP server
// (tools/barista-mcp.mjs) or any local script can open a project, inspect its parts, replace a material stack, place
// decals, render a preview and export textures without a human clicking the UI.
//
// Transport: the Vite dev server's `barista-agent-bridge` plugin (vite.config.ts) holds Server-Sent Events open to this
// module and forwards each command; this side answers one at a time on `/__barista/result`. It is dev-only and bound to
// the dev server, which is localhost.
//
// This module owns the commands; components still only read the store and call store actions (the project rule). The
// commands below write paint through src/paint.ts directly, because applying a *stack* (clear material layers, bake new
// fills / generators / bevels, keep paint and decals) is not one of the UI's per-layer actions.
import * as store from './store';
import * as paint from './paint';
import { loadMaterialLibrary, materialPixels, type MaterialPixels } from './materials';
import { decalPixels, loadDecalLibrary, reliefPixels, type DecalAsset } from './decals';
import { ensurePaintEnv, env, previewShot } from './matview';
import type { Channel, Fill, Gen, GenKind, Bevel, Decal, PaintLayer, Shape } from './paint';

const BRIDGE = '/__barista';

// ---- small geometry helpers -------------------------------------------------
function bounds(positions: ArrayLike<number>) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
    const v = positions[i + k];
    if (v < lo[k]) lo[k] = v;
    if (v > hi[k]) hi[k] = v;
  }
  return { lo, hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]], center: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] };
}
function spanOf(positions: ArrayLike<number>) { const b = bounds(positions); return Math.hypot(b.size[0], b.size[1], b.size[2]); }
const unit = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
function faceNormal(positions: ArrayLike<number>, tri: number) {
  const o = tri * 9, ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
  const ux = positions[o + 3] - ax, uy = positions[o + 4] - ay, uz = positions[o + 5] - az;
  const vx = positions[o + 6] - ax, vy = positions[o + 7] - ay, vz = positions[o + 8] - az;
  return unit([uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]);
}
function centroid(positions: ArrayLike<number>, tri: number) {
  const o = tri * 9;
  return [(positions[o] + positions[o + 3] + positions[o + 6]) / 3, (positions[o + 1] + positions[o + 4] + positions[o + 7]) / 3, (positions[o + 2] + positions[o + 5] + positions[o + 8]) / 3];
}

type PartRef = number | string;
function partIndex(ref: PartRef | undefined): number {
  const s = store.useApp.getState();
  if (s.parts.length === 0) throw new Error('No project is open.');
  if (typeof ref === 'number') {
    if (!s.parts[ref]) throw new Error(`No part ${ref}; this project has ${s.parts.length}.`);
    return ref;
  }
  if (typeof ref === 'string') {
    const i = s.parts.findIndex((p) => p.name.toLowerCase() === ref.toLowerCase());
    if (i < 0) throw new Error(`No part named ${ref}; parts: ${s.parts.map((p, k) => `${k}=${p.name}`).join(', ')}`);
    return i;
  }
  return s.activePart;
}
function partIndices(args: { part?: PartRef; parts?: PartRef[] }): number[] {
  const refs = args.parts ?? (args.part !== undefined ? [args.part] : []);
  return refs.length ? [...new Set(refs.map(partIndex))] : [partIndex(undefined)];
}
const layerSummary = (l: PaintLayer) => ({
  id: l.id, name: l.name, visible: l.visible, opacity: l.opacity,
  kind: l.fill ? (l.fill.asset === paint.SOLID ? 'solid' : 'fill') : l.gen ? 'generator' : l.bevel ? 'bevel' : l.decal ? 'decal' : 'paint',
  ...(l.fill ? { fill: { asset: l.fill.asset, tint: l.fill.tint, roughness: l.fill.roughness, metallic: l.fill.metallic, tiling: l.fill.tiling, channels: l.fill.channels } } : {}),
  ...(l.gen ? { gen: { kind: l.gen.kind, amount: l.gen.amount, width: l.gen.width, color: l.gen.color, rough: l.gen.rough, metal: l.gen.metal, clipped: !!l.gen.clip } } : {}),
  ...(l.bevel ? { bevel: l.bevel } : {}),
  ...(l.decal ? { decal: { asset: l.decal.asset, center: l.decal.center, width: l.decal.width, tint: l.decal.tint, channels: l.decal.channels, shape: !!l.decal.shape, engrave: l.decal.engrave ?? 0 } } : {}),
  mask: !!l.mask, blend: l.blend ?? {},
});

// ---- materials and decals --------------------------------------------------
const materialCache = new Map<string, Promise<MaterialPixels>>();
async function materialMaps(id: string): Promise<MaterialPixels> {
  if (!materialCache.has(id)) {
    materialCache.set(id, (async () => {
      const shelf = await loadMaterialLibrary();
      const a = shelf.find((m) => m.id === id);
      if (!a) throw new Error(`No material “${id}” on the shelf. Use barista_materials to find one.`);
      return materialPixels(a);
    })());
  }
  return materialCache.get(id)!;
}
async function decalAsset(id: string): Promise<DecalAsset> {
  const shelf = await loadDecalLibrary();
  const a = shelf.find((d) => d.id === id);
  if (!a) throw new Error(`No decal “${id}” on the shelf. Use barista_decals to find one.`);
  return a;
}

// ---- masks ----------------------------------------------------------------
/** A triangle selection by world position and/or facing, made into a texel mask the way the editor's selections are.
 *  Ranges are [min, max] on the triangle's centroid; `normal` keeps triangles facing that way (dot >= `minDot`). */
/** `seed`: one or more world points; each grows over the surface from its nearest triangle up to edges bent more than
 *  `angle` degrees (Select by Surface), so a mask stops on a real panel line instead of cutting a face. Ranges and
 *  `normal` still filter what it reaches. `invert` takes the rest of the part. */
interface MaskSpec { x?: [number, number]; y?: [number, number]; z?: [number, number]; normal?: [number, number, number]; minDot?: number; seed?: [number, number, number] | [number, number, number][]; angle?: number; invert?: boolean }
function nearestTri(positions: ArrayLike<number>, p: number[]) {
  let best = 0, bd = Infinity;
  for (let t = 0; t < positions.length / 9; t++) {
    const c = centroid(positions, t), d = (c[0] - p[0]) ** 2 + (c[1] - p[1]) ** 2 + (c[2] - p[2]) ** 2;
    if (d < bd) { bd = d; best = t; }
  }
  return best;
}
function maskTriangles(part: number, spec: MaskSpec | undefined) {
  const s = store.useApp.getState(), out = s.result?.parts[part];
  if (!out) throw new Error(`Part ${part} has no unwrapped output to mask.`);
  const pos = out.positions, count = pos.length / 9, n = spec?.normal ? unit(spec.normal) : null, minDot = spec?.minDot ?? 0.5;
  let pool: Set<number> | null = null;
  if (spec?.seed) {
    const seeds = (Array.isArray(spec.seed[0]) ? spec.seed : [spec.seed]) as number[][];
    pool = new Set(seeds.flatMap((p) => store.surfaceTris(pos, nearestTri(pos, p), spec.angle ?? 30)));
  }
  const hit: number[] = [];
  for (let t = 0; t < count; t++) {
    if (pool && !pool.has(t)) continue;
    const [x, y, z] = centroid(pos, t);
    if (spec?.x && (x < spec.x[0] || x > spec.x[1])) continue;
    if (spec?.y && (y < spec.y[0] || y > spec.y[1])) continue;
    if (spec?.z && (z < spec.z[0] || z > spec.z[1])) continue;
    if (n) { const f = faceNormal(pos, t); if (f[0] * n[0] + f[1] * n[1] + f[2] * n[2] < minDot) continue; }
    hit.push(t);
  }
  if (!spec?.invert) return hit;
  const inside = new Set(hit);
  return Array.from({ length: count }, (_, t) => t).filter((t) => !inside.has(t));
}
function triMask(part: number, spec: MaskSpec | undefined) {
  const s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part];
  if (!out || !uv) throw new Error(`Part ${part} has no unwrapped output to mask.`);
  const tris = maskTriangles(part, spec);
  return { mask: paint.maskTris(store.texSet(part), out.positions, uv, tris), tris: tris.length };
}

// ---- layer building --------------------------------------------------------
function fillLayer(spec: Record<string, unknown>): PaintLayer {
  const solid = spec.kind === 'solid' || spec.asset === paint.SOLID || !spec.asset;
  const asset = solid ? paint.SOLID : String(spec.asset);
  const channels = (spec.channels as Channel[] | undefined) ?? (solid ? ['color', 'rough', 'metal'] : ['color', 'rough', 'metal', 'normal', 'height']);
  const fill: Fill = {
    asset, projection: (spec.projection as Fill['projection']) ?? 'triplanar', tiling: Number(spec.tiling ?? 1), tiles: Number(spec.tiles ?? 4),
    rotation: Number(spec.rotation ?? 0), offset: (spec.offset as [number, number]) ?? [0, 0], normalStrength: Number(spec.normalStrength ?? 1),
    tint: String(spec.tint ?? '#ffffff'), ...(spec.roughness != null ? { roughness: Number(spec.roughness) } : {}), ...(spec.metallic != null ? { metallic: Number(spec.metallic) } : {}),
    channels: [...channels],
  };
  return { ...paint.newLayer(0), name: String(spec.name ?? (solid ? 'Solid' : 'Fill')), visible: spec.visible !== false, opacity: Number(spec.opacity ?? 1), px: {}, ...(spec.blend ? { blend: spec.blend as PaintLayer['blend'] } : {}), fill };
}
const GEN_DEFAULTS: Record<GenKind, Omit<Gen, 'kind' | 'clip'>> = {
  edge: { amount: 0.25, soft: 0.2, width: 0.008, grunge: 0.5, scale: 0.03, color: '#a39f98', rough: 0.4, metal: 1 },
  dirt: { amount: 0.4, soft: 0.3, width: 0.012, grunge: 0.4, scale: 0.05, color: '#3d3226', rough: 0.9, metal: 0 },
  ao: { amount: 0.6, soft: 0.6, width: 0.01, grunge: 0, scale: 0.05, color: '#000000', rough: 0.8, metal: 0 },
};
function genLayer(spec: Record<string, unknown>): PaintLayer {
  const kind = (spec.gen ?? spec.kind) as GenKind;
  if (!GEN_DEFAULTS[kind]) throw new Error(`Unknown generator “${String(kind)}”; use edge, dirt or ao.`);
  const { kind: _kind, gen: _gen, mask: _mask, name: _name, visible: _visible, opacity: _opacity, blend: _blend, ...rest } = spec;
  const g: Gen = { kind, ...GEN_DEFAULTS[kind], ...(rest as Partial<Gen>), clip: null };
  return { ...paint.newLayer(0), name: String(spec.name ?? (kind === 'edge' ? 'Edge Wear' : kind === 'dirt' ? 'Dirt' : 'Ambient Occlusion')), visible: spec.visible !== false, opacity: Number(spec.opacity ?? 1), px: {}, ...(spec.blend ? { blend: spec.blend as PaintLayer['blend'] } : {}), gen: g };
}
function bevelLayer(spec: Record<string, unknown>, span: number): PaintLayer {
  const b: Bevel = {
    radius: Number(spec.radius ?? span * 0.003), profile: (spec.profile as Bevel['profile']) ?? 'round',
    angle: Number(spec.angle ?? 30), concave: spec.concave === true,
  };
  return { ...paint.newLayer(0), name: String(spec.name ?? 'Bevel'), visible: spec.visible !== false, opacity: Number(spec.opacity ?? 1), px: {}, bevel: b };
}
const channelOrder: Channel[] = ['color', 'emissive', 'rough', 'metal', 'normal', 'height', 'user', 'opacity'];

/** Bake a fill / solid layer's pixels. */
function bakeFill(part: number, layer: PaintLayer, maps: MaterialPixels) {
  const s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part];
  if (!out || !uv) throw new Error(`Part ${part} has no unwrapped output.`);
  paint.bakeFill(store.texSet(part), layer, maps, out.positions, uv, spanOf(out.positions));
}

// ---- commands --------------------------------------------------------------
function status() {
  const s = store.useApp.getState();
  return {
    connected: true, project: s.project, source: s.source, workspace: s.workspace, saved: s.saved, busy: s.busy,
    activePart: s.activePart, textureResolution: s.textureResolution, params: s.params,
    parts: s.parts.map((p, i) => ({ i, name: p.name, visible: p.visible, stale: p.stale, tris: p.soup.length / 9, set: !!paint.setIfAny(p.soup) })),
    scene: s.scene, agentClients: s.agentClients, agentLast: s.agentLast,
  };
}
function partInfo(ref: PartRef) {
  const i = partIndex(ref), s = store.useApp.getState(), p = s.parts[i], out = s.result?.parts[i], uv = s.uvs[i];
  const ts = paint.setIfAny(p.soup);
  const b = out ? bounds(out.positions) : null;
  return {
    index: i, name: p.name, visible: p.visible, stale: p.stale, tris: p.soup.length / 9, bounds: b,
    set: ts ? {
      size: ts.size, channels: ts.channels, active: ts.active, bake: !!ts.bake, emit: ts.emit, cut: ts.cut,
      layers: ts.layers.map(layerSummary),
    } : null,
    uvs: !!uv && uv.length > 0,
  };
}
async function openProject(args: { path?: string; discard?: boolean }) {
  if (!args.path) throw new Error('open_project needs path: the .barista file to open.');
  if (!/\.barista$/i.test(args.path)) throw new Error('That is not a .barista project.');
  const before = store.useApp.getState();
  if (!before.saved && before.parts.length && !args.discard) throw new Error('The open project has unsaved changes; pass discard:true to replace them.');
  await store.openProjectPath(args.path);
  const s = store.useApp.getState();
  if (s.error) throw new Error(s.error);
  const norm = (p: string) => p.replace(/[\\/]+/g, '\\').toLowerCase();
  if (s.project && norm(s.project) !== norm(args.path)) throw new Error(`The engine did not open ${args.path} (project is ${s.project}).`);
  return status();
}
async function saveProject(args: { path?: string }) {
  const s = store.useApp.getState();
  const path = args.path ?? s.project;
  if (!path) throw new Error('No project path yet; pass path to save the project for the first time.');
  const written = await store.saveProjectTo(path);
  const after = store.useApp.getState();
  if (after.error) throw new Error(after.error);
  return { path: written ?? path, saved: after.saved, rev: after.rev };
}
async function setScene(args: Record<string, unknown>) {
  const { hdri, paintLift, background, ...rest } = args;
  if (typeof hdri === 'string' && hdri) {
    if (!(hdri in store.HDRI_PRESETS)) throw new Error(`Unknown HDRI “${hdri}”; use one of ${Object.keys(store.HDRI_PRESETS).join(', ')}.`);
    store.setSceneHdriPreset(hdri);
  } else if (hdri === null) store.updateScene({ hdriUrl: null, hdriId: '', hdriName: '', hdriBackground: false });
  if (background !== undefined) store.updateScene({ background: String(background), bg: 'custom' });
  if (paintLift !== undefined) store.setPaintLift(Number(paintLift));
  const scene = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (Object.keys(scene).length) store.updateScene(scene as Partial<store.State['scene']>);
  return store.useApp.getState().scene;
}
async function materials(args: { query?: string; limit?: number }) {
  const shelf = await loadMaterialLibrary();
  const q = (args.query ?? '').toLowerCase();
  const list = shelf.filter((m) => !q || `${m.id} ${m.name} ${m.category} ${m.tags?.join(' ')}`.toLowerCase().includes(q));
  const limit = Math.min(100, Math.max(1, args.limit ?? 30));
  return { total: list.length, materials: list.slice(0, limit).map((m) => ({ id: m.id, name: m.name, category: m.category, role: m.role, scale: m.scale, colorless: m.colorless ?? false })) };
}
async function decals(args: { query?: string; limit?: number }) {
  const shelf = await loadDecalLibrary();
  const q = (args.query ?? '').toLowerCase();
  const list = shelf.filter((d) => !q || `${d.id} ${d.name} ${d.category} ${d.tags?.join(' ')}`.toLowerCase().includes(q));
  const limit = Math.min(100, Math.max(1, args.limit ?? 30));
  return { total: list.length, decals: list.slice(0, limit).map((d) => ({ id: d.id, name: d.name, category: d.category, size: d.size, engrave: d.engrave, shape: d.shape?.pattern, relief: !!d.relief })) };
}

/** Replace the material layers of a part (fills, solids, generators, bevels in that order) while hand paint and decals
 *  stay on top. Each layer is baked immediately, so a later preview / save / export sees it. */
async function applyStack(args: { part?: PartRef; parts?: PartRef[]; layers?: Record<string, unknown>[]; keep?: string[]; keepNames?: string[]; replace?: boolean }) {
  const parts = partIndices(args), specs = args.layers ?? [];
  if (!specs.length) throw new Error('apply_stack needs layers: an array of fill / solid / generator / bevel specs.');
  const keep = new Set((args.keep ?? ['paint', 'decals']).map((x) => x.toLowerCase())), keepNames = new Set(args.keepNames ?? []);
  const results: unknown[] = [];
  for (const part of parts) {
    const s0 = store.useApp.getState(), out0 = s0.result?.parts[part];
    if (!out0 || !s0.uvs[part]) throw new Error(`Part ${part} has no unwrapped output; open the project in UV Magician once.`);
    const ts = store.texSet(part), span = spanOf(out0.positions);
    const isMaterial = (l: PaintLayer) => !!(l.fill || l.gen || l.bevel);
    const kept = ts.layers.filter((l) => keepNames.has(l.name) || (keep.has('decals') && !!l.decal) || (keep.has('paint') && !isMaterial(l) && (Object.keys(l.px).length > 0 || !!l.mask)));
    const next: PaintLayer[] = [];
    // generators need the AO / edge maps of this part; bake them before anything is generated
    if (specs.some((x) => x.kind === 'generator' || x.gen)) {
      if (!ts.bake) await store.bakePaint([part]);
    }
    for (const spec of specs) {
      const kind = String(spec.kind ?? (spec.gen ? 'generator' : spec.bevel ? 'bevel' : spec.asset === paint.SOLID || spec.solid ? 'solid' : 'fill'));
      let layer: PaintLayer;
      if (kind === 'generator' || spec.gen) {
        layer = genLayer(spec);
        const m = spec.mask as MaskSpec | undefined;
        if (m) layer.gen!.clip = triMask(part, m).mask;
        paint.generate(store.texSet(part), layer);
      } else if (kind === 'bevel') {
        layer = bevelLayer(spec, span);
        paint.bakeBevel(store.texSet(part), layer, out0.positions, store.useApp.getState().uvs[part]);
      } else {
        const solid = kind === 'solid' || spec.asset === paint.SOLID;
        const maps = solid ? {} : await materialMaps(String(spec.asset));
        layer = fillLayer({ ...spec, kind: solid ? 'solid' : 'fill' });
        bakeFill(part, layer, maps);
        const m = spec.mask as MaskSpec | undefined;
        if (m) layer.mask = triMask(part, m).mask;
      }
      next.push(layer);
    }
    const replace = args.replace !== false;
    ts.layers = replace ? [...next, ...kept] : [...ts.layers, ...next];
    ts.active = replace ? Math.max(0, next.length - 1) : ts.layers.length - 1;
    const wanted = new Set<Channel>([...ts.channels, 'color']);
    for (const l of next) {
      for (const ch of l.fill?.channels ?? []) wanted.add(ch);
      if (l.gen) { wanted.add('color'); wanted.add('rough'); wanted.add('metal'); }
      if (l.bevel) wanted.add('normal');
    }
    ts.channels = channelOrder.filter((ch) => wanted.has(ch));
    paint.composite(ts);
    store.useApp.setState({ activePart: part, paintChannel: 'material' });
    store.refreshPaint();
    results.push({ part, name: s0.parts[part].name, added: next.length, kept: kept.length, channels: ts.channels, layers: ts.layers.map((l) => l.name) });
  }
  return { parts: results };
}

function findLayer(part: number, ref: number | string) {
  const ts = store.texSet(part);
  const i = typeof ref === 'number' ? ref : ts.layers.findIndex((l) => l.name === ref || String(l.id) === ref);
  if (!ts.layers[i]) throw new Error(`No layer ${String(ref)} on part ${part}.`);
  return { ts, i, layer: ts.layers[i] };
}
async function addLayer(args: { part?: PartRef; layer?: Record<string, unknown> }) {
  const part = partIndex(args.part), spec = args.layer;
  if (!spec) throw new Error('add_layer needs layer: one fill / solid / generator / bevel / decal spec.');
  if (spec.decal || spec.kind === 'decal') return addDecal({ ...spec, part });
  return applyStack({ part, layers: [spec], keep: ['paint', 'decals'], replace: false });
}

async function updateLayer(args: { part?: PartRef; layer?: number | string; patch?: Record<string, unknown> }) {
  const part = partIndex(args.part);
  if (args.layer === undefined) throw new Error('update_layer needs layer: an index, a name or an id.');
  const patch = args.patch ?? {};
  const { ts, i, layer } = findLayer(part, args.layer);
  const next: PaintLayer = { ...layer, ...(patch.channels ? { px: {} } : {}), ...(patch.name != null ? { name: String(patch.name) } : {}), ...(patch.visible != null ? { visible: !!patch.visible } : {}), ...(patch.opacity != null ? { opacity: Number(patch.opacity) } : {}), ...(patch.blend != null ? { blend: patch.blend as PaintLayer['blend'] } : {}) };
  const s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part];
  if (!out || !uv) throw new Error(`Part ${part} has no unwrapped output.`);
  if (layer.fill && (patch.fill || patch.tint || patch.roughness || patch.metallic || patch.asset || patch.channels)) {
    next.fill = { ...layer.fill, ...(patch.fill as Partial<Fill>), ...(patch.tint != null ? { tint: String(patch.tint) } : {}), ...(patch.roughness != null ? { roughness: Number(patch.roughness) } : {}), ...(patch.metallic != null ? { metallic: Number(patch.metallic) } : {}), ...(patch.asset != null ? { asset: String(patch.asset) } : {}), ...(patch.channels != null ? { channels: patch.channels as Channel[] } : {}) };
    const maps = next.fill.asset === paint.SOLID ? {} : await materialMaps(next.fill.asset);
    paint.bakeFill(ts, next, maps, out.positions, uv, spanOf(out.positions));
  }
  if (patch.gen) {
    if (!layer.gen) throw new Error(`Layer ${String(args.layer)} is not a generator.`);
    next.gen = { ...layer.gen, ...(patch.gen as Partial<Gen>) };
    if (!ts.bake) await store.bakePaint([part]);
    paint.generate(ts, next);
  }
  if (patch.bevel) {
    if (!layer.bevel) throw new Error(`Layer ${String(args.layer)} is not a bevel.`);
    next.bevel = { ...layer.bevel, ...(patch.bevel as Partial<Bevel>) };
    paint.bakeBevel(ts, next, out.positions, uv);
  }
  if (patch.decal || (layer.decal && (patch.tint != null || patch.engrave != null || patch.channels != null || patch.width != null || patch.metallic != null))) {
    if (!layer.decal) throw new Error(`Layer ${String(args.layer)} is not a decal.`);
    next.decal = {
      ...layer.decal, ...(patch.decal as Partial<Decal> ?? {}),
      ...(patch.tint != null ? { tint: String(patch.tint) } : {}), ...(patch.engrave != null ? { engrave: Number(patch.engrave) } : {}),
      ...(patch.channels != null ? { channels: patch.channels as Channel[] } : {}), ...(patch.width != null ? { width: Number(patch.width) } : {}),
      ...(patch.metallic != null ? { metallic: Number(patch.metallic) } : {}),
    };
    await bakeDecalLayer(part, next);
  }
  if (patch.mask != null) {
    if (patch.mask === null) delete next.mask;
    else next.mask = triMask(part, patch.mask as MaskSpec).mask;
  }
  ts.layers[i] = next;
  const wanted = new Set<Channel>([...ts.channels, 'color']);
  for (const ch of next.fill?.channels ?? []) wanted.add(ch);
  if (next.gen) { wanted.add('color'); wanted.add('rough'); wanted.add('metal'); }
  if (next.bevel) wanted.add('normal');
  ts.channels = channelOrder.filter((ch) => wanted.has(ch));
  paint.composite(ts);
  store.refreshPaint();
  return { part, layer: layerSummary(next) };
}

function removeLayer(args: { part?: PartRef; layer?: number | string }) {
  const part = partIndex(args.part);
  if (args.layer === undefined) throw new Error('remove_layer needs layer.');
  const { ts, i, layer } = findLayer(part, args.layer);
  ts.layers.splice(i, 1);
  ts.active = Math.min(ts.active, ts.layers.length - 1);
  paint.composite(ts);
  store.refreshPaint();
  return { part, removed: layer.name, layers: ts.layers.map((l) => l.name) };
}
function moveLayer(args: { part?: PartRef; layer?: number | string; to?: number }) {
  const part = partIndex(args.part);
  if (args.layer === undefined || args.to === undefined) throw new Error('move_layer needs layer and to.');
  const { ts, i, layer } = findLayer(part, args.layer);
  ts.layers.splice(i, 1);
  const to = Math.max(0, Math.min(ts.layers.length, Math.round(args.to)));
  ts.layers.splice(to, 0, layer);
  ts.active = to;
  paint.composite(ts);
  store.refreshPaint();
  return { part, name: layer.name, to };
}

async function bakeDecalLayer(part: number, layer: PaintLayer) {
  const s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part], d = layer.decal;
  if (!out || !uv || !d) throw new Error(`Part ${part} has no decal to bake.`);
  const ts = store.texSet(part), span = spanOf(out.positions), asset = await decalAsset(d.asset);
  if (d.shape) paint.bakeShape(ts, layer, out.positions, uv, span);
  else if (asset.relief) paint.bakeRelief(ts, layer, await reliefPixels(asset), out.positions, uv, span);
  else paint.bakeDecal(ts, layer, await decalPixels(asset), out.positions, uv, span);
}
async function addDecal(args: Record<string, unknown>) {
  const part = partIndex(args.part as PartRef | undefined), s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part];
  if (!out || !uv) throw new Error(`Part ${part} has no unwrapped output.`);
  const id = String(args.asset ?? args.decal ?? '');
  const asset = await decalAsset(id);
  const tri = typeof args.triangle === 'number' ? Math.max(0, Math.min(out.positions.length / 9 - 1, args.triangle)) : -1;
  const center = (args.center as [number, number, number] | undefined) ?? (tri >= 0 ? centroid(out.positions, tri) as [number, number, number] : null);
  if (!center) throw new Error('add_decal needs center (world XYZ on the part) or triangle.');
  const normal = (args.normal as [number, number, number] | undefined) ?? (tri >= 0 ? faceNormal(out.positions, tri) as [number, number, number] : null);
  if (!normal) throw new Error('add_decal needs normal, or a triangle to take it from.');
  const n = unit(normal) as [number, number, number];
  const upArg = args.up as [number, number, number] | undefined;
  const baseUp: [number, number, number] = upArg ? unit(upArg) as [number, number, number] : Math.abs(n[1]) > 0.94 ? [0, 0, 1] : [0, 1, 0];
  const d0 = baseUp[0] * n[0] + baseUp[1] * n[1] + baseUp[2] * n[2];
  const up = unit([baseUp[0] - n[0] * d0, baseUp[1] - n[1] * d0, baseUp[2] - n[2] * d0]) as [number, number, number];
  const span = spanOf(out.positions);
  const channels = (args.channels as Channel[] | undefined) ?? (asset.shape || asset.relief ? ['normal', 'height'] : asset.engrave ? ['color', 'rough', 'metal', 'normal', 'height'] : ['color', 'rough', 'metal']);
  if (!channels.some((ch) => ch === 'color' || ch === 'rough' || ch === 'metal' || ch === 'normal' || ch === 'height')) throw new Error('A decal needs one of color / rough / metal / normal / height: bakeDecal cannot write emissive ink.');
  const shape = asset.shape ? ((): Shape => {
    const sh = asset.shape!;
    return { ...sh, corner: sh.corner * span, border: sh.border * span, depth: sh.depth * span, cell: sh.cell * span, amount: sh.amount * span, ...(args.shape as Partial<Shape> ?? {}) };
  })() : undefined;
  const decal: Decal = {
    asset: id, center: [...center] as [number, number, number], normal: n, up,
    width: Number(args.width ?? (span * (asset.size ?? 15)) / 100), rotation: Number(args.rotation ?? 0), aspect: Number(args.aspect ?? asset.width / asset.height),
    tint: String(args.tint ?? asset.tint ?? '#b9bdc2'), roughness: Number(args.roughness ?? 0.55), metallic: Number(args.metallic ?? 0),
    channels: [...channels], ...(args.engrave != null ? { engrave: Number(args.engrave) } : asset.engrave ? { engrave: asset.engrave } : {}),
    ...(shape ? { shape } : {}), ...(asset.relief ? { reliefNormal: Number(args.reliefNormal ?? 1), reliefHeight: Number(args.reliefHeight ?? 1) } : {}),
    ...(args.wrap != null ? { wrap: !!args.wrap } : {}), ...(args.flipH != null ? { flipH: !!args.flipH } : {}), ...(args.flipV != null ? { flipV: !!args.flipV } : {}),
  };
  const ts = store.texSet(part), layer: PaintLayer = { ...paint.newLayer(0), name: String(args.name ?? asset.name), visible: true, opacity: Number(args.opacity ?? 1), px: {}, decal };
  await bakeDecalLayer(part, layer);
  ts.layers.push(layer);
  ts.active = ts.layers.length - 1;
  const wanted = new Set<Channel>([...ts.channels, 'color', ...channels]);
  ts.channels = channelOrder.filter((ch) => wanted.has(ch));
  if (channels.includes('emissive')) ts.emit = Number(args.emit ?? 2.2);
  paint.composite(ts);
  store.useApp.setState({ activePart: part, paintChannel: 'material', paint: { ...store.useApp.getState().paint, decalSel: false } });
  store.refreshPaint();
  return { part, name: layer.name, decal: layerSummary(layer).decal };
}

/** A grip texture or relief fitted to a masked region, as the panel's Fit to faces: the pattern alone (no outline or
 *  border) from the region's middle, wrapped over the surface (`wrap`, default) or projected flat along `normal` (a flat
 *  face with steps, a butt pad: the wrap twists there), the region's texels as the layer's mask. */
async function fitDecal(args: Record<string, unknown>) {
  const part = partIndex(args.part as PartRef | undefined), s = store.useApp.getState(), out = s.result?.parts[part], uv = s.uvs[part];
  if (!out || !uv) throw new Error(`Part ${part} has no unwrapped output.`);
  const asset = await decalAsset(String(args.asset ?? ''));
  if (!asset.shape) throw new Error(`fit_decal takes a grip texture or relief shape (barista_decals "grip"); ${asset.id} is an image mark: use add_decal.`);
  const tris = maskTriangles(part, args.mask as MaskSpec | undefined);
  if (!tris.length) throw new Error('The mask takes no triangles.');
  const pos = out.positions;
  let cx = 0, cy = 0, cz = 0, sx = 0, sy = 0, sz = 0, area = 0;
  for (const t of tris) {
    const n = faceNormal(pos, t), o = t * 9;
    const w = Math.hypot((pos[o + 4] - pos[o + 1]) * (pos[o + 8] - pos[o + 2]) - (pos[o + 5] - pos[o + 2]) * (pos[o + 7] - pos[o + 1]), (pos[o + 5] - pos[o + 2]) * (pos[o + 6] - pos[o]) - (pos[o + 3] - pos[o]) * (pos[o + 8] - pos[o + 2]), (pos[o + 3] - pos[o]) * (pos[o + 7] - pos[o + 1]) - (pos[o + 4] - pos[o + 1]) * (pos[o + 6] - pos[o]));
    const c = centroid(pos, t);
    cx += c[0] * w; cy += c[1] * w; cz += c[2] * w; sx += n[0] * w; sy += n[1] * w; sz += n[2] * w; area += w;
  }
  const center = [cx / area, cy / area, cz / area] as [number, number, number];
  const nl = Math.hypot(sx, sy, sz);
  // a region facing every way at once (a whole grip) keeps the biggest-facing side; give `normal` to choose
  const normal = (args.normal as number[] | undefined) ?? (nl > area * 0.05 ? [sx / nl, sy / nl, sz / nl] : faceNormal(pos, tris[0]));
  let reach = 0;
  for (const t of tris) for (let k = 0; k < 9; k += 3) reach = Math.max(reach, Math.hypot(pos[t * 9 + k] - center[0], pos[t * 9 + k + 1] - center[1], pos[t * 9 + k + 2] - center[2]));
  const wrap = args.wrap !== false, span = spanOf(pos), cell = Number((args.shape as Partial<Shape> | undefined)?.cell ?? (asset.shape.cell * span));
  const placed = await addDecal({
    ...args, part, asset: asset.id, center, normal, wrap,
    width: (wrap ? reach * 2.5 : reach) * 2 + cell * 2, aspect: 1,
    shape: { ...(args.shape as object ?? {}), border: 0, corner: 0, outline: undefined },
  });
  const ts = store.texSet(part), layer = ts.layers[ts.layers.length - 1];
  layer.mask = paint.maskTris(ts, pos, uv, tris);
  paint.composite(ts);
  store.refreshPaint();
  return { ...placed, tris: tris.length, wrap };
}
/** Remove every layer matching `kind` (fill, solid, generator, bevel, decal, paint) and/or `name` (a regular
 *  expression), on the given parts or all of them. */
function removeLayers(args: { part?: PartRef; parts?: PartRef[]; kind?: string; gen?: string; name?: string }) {
  if (!args.kind && !args.name && !args.gen) throw new Error('remove_layers needs kind, gen or name, or it would clear everything.');
  const parts = args.part !== undefined || args.parts ? partIndices(args) : store.useApp.getState().parts.map((_, i) => i);
  const re = args.name ? new RegExp(args.name, 'i') : null, removed: unknown[] = [];
  for (const part of parts) {
    const ts = paint.setIfAny(store.useApp.getState().parts[part].soup);
    if (!ts) continue;
    const gone = ts.layers.filter((l) => (!args.kind || layerSummary(l).kind === args.kind) && (!args.gen || l.gen?.kind === args.gen) && (!re || re.test(l.name)));
    if (!gone.length) continue;
    ts.layers = ts.layers.filter((l) => !gone.includes(l));
    if (!ts.layers.length) ts.layers.push(paint.newLayer(1));
    ts.active = Math.min(ts.active, ts.layers.length - 1);
    paint.composite(ts);
    removed.push({ part, removed: gone.map((l) => l.name) });
  }
  store.refreshPaint();
  return { removed };
}
function rigInfo() {
  const s = store.useApp.getState();
  return {
    bones: s.rig.bones.map((b, i) => ({ i, name: b.name, parent: b.parent, head: b.head, tail: b.tail, roll: b.roll, connected: b.connected, limit: b.limit, move: b.move, constraints: b.constraints })),
    bind: Object.fromEntries(Object.entries(s.rig.bind).map(([part, tris]) => [s.parts[+part]?.name ?? part, [...new Set(tris)].map((b) => s.rig.bones[b]?.name ?? b)])),
  };
}
function updateBone(args: { bone?: number | string; patch?: Record<string, unknown>; motion?: string }) {
  const bones = store.useApp.getState().rig.bones;
  const i = typeof args.bone === 'number' ? args.bone : bones.findIndex((b) => b.name === args.bone);
  if (!bones[i]) throw new Error(`No bone ${String(args.bone)}; bones: ${bones.map((b) => b.name).join(', ')}`);
  if (args.motion) store.setBoneMotion(i, args.motion as Parameters<typeof store.setBoneMotion>[1]);
  if (args.patch) store.updateBone(i, args.patch as Parameters<typeof store.updateBone>[1]);
  return rigInfo().bones[i];
}

async function preview(args: Record<string, unknown>) {
  await ensurePaintEnv();
  if (!env.tex) throw new Error('The studio environment could not be loaded.');
  const s = store.useApp.getState();
  const which = (args.parts as PartRef[] | undefined)?.map(partIndex) ?? s.parts.flatMap((p, i) => (p.visible ? [i] : []));
  const parts = which.flatMap((i) => (s.result?.parts[i] && s.uvs[i] ? [{ set: paint.setIfAny(s.parts[i].soup), positions: s.result.parts[i].positions, uvs: s.uvs[i] }] : []));
  if (!parts.length) throw new Error('Nothing visible to render.');
  const width = Math.max(64, Math.min(4096, Number(args.width ?? 1600))), height = Math.max(64, Math.min(4096, Number(args.height ?? 900)));
  const png = await previewShot(parts, {
    width, height, yaw: Number(args.yaw ?? 0.92), pitch: Number(args.pitch ?? 0.16), zoom: Number(args.zoom ?? 1),
    bg: String(args.bg ?? '#0b0d10'), lift: Number(args.lift ?? 0.55), shadow: args.shadow !== false,
  });
  if (!png) throw new Error('The preview renderer produced no image.');
  return { width, height, bytes: png.length, base64: base64(png) };
}
function base64(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function exportProject(args: { dir?: string; size?: number; target?: string; scope?: string; preset?: string }) {
  if (!args.dir) throw new Error('export needs dir: the folder to write into (no dialog for an agent).');
  const target = (args.target ?? 'generic') as Parameters<typeof store.setExportTarget>[0];
  if (args.size) store.setExportSize(Number(args.size));
  if (args.scope) store.setExportScope(args.scope as Parameters<typeof store.setExportScope>[0]);
  store.setExportTarget(target);
  const done = await store.exportTextures(target === 'gltf' ? 'gltf' : undefined, args.dir);
  const after = store.useApp.getState();
  if (!done) throw new Error(after.error ?? 'The export was cancelled.');
  return done;
}

const commands: Record<string, (args: any) => unknown> = {
  ping: () => ({ pong: true, at: new Date().toISOString() }),
  status,
  parts: () => store.useApp.getState().parts.map((p, i) => ({ i, name: p.name, visible: p.visible, stale: p.stale, tris: p.soup.length / 9, set: !!paint.setIfAny(p.soup) })),
  part_info: (a) => partInfo(a.part),
  open_project: openProject,
  save_project: saveProject,
  set_workspace: (a) => { store.showWorkspace(a.workspace); return { workspace: store.useApp.getState().workspace }; },
  set_active_part: (a) => { const i = partIndex(a.part); store.selectPart(i); return { activePart: i, name: store.useApp.getState().parts[i].name }; },
  set_visibility: (a) => { const i = partIndex(a.part); store.setPartVisible(i, a.visible !== false); return { part: i, visible: a.visible !== false }; },
  set_params: (a) => { store.setParams(a.params ?? a); return store.useApp.getState().params; },
  set_scene: setScene,
  materials,
  decals,
  apply_stack: applyStack,
  add_layer: addLayer,
  update_layer: updateLayer,
  remove_layer: removeLayer,
  move_layer: moveLayer,
  add_decal: addDecal,
  fit_decal: fitDecal,
  remove_layers: removeLayers,
  rig: rigInfo,
  update_bone: updateBone,
  bake: async () => { await store.bakePaint(true); return { bake: !!store.texSet(store.useApp.getState().activePart).bake }; },
  preview,
  export: exportProject,
  eval: async (a) => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
    const fn = new AsyncFunction('args', 'store', 'paint', String(a.code ?? ''));
    const value = await fn(a.args ?? {}, store, paint);
    return value === undefined ? null : value;
  },
};

// ---- transport -------------------------------------------------------------
let started = false;
let queue = Promise.resolve();
export function startAgentBridge() {
  if (started || typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  started = true;
  const source = new EventSource(`${BRIDGE}/events`);
  source.addEventListener('hello', () => { void reportClients(); });
  source.addEventListener('command', (e) => {
    let msg: { id: string; cmd: string; args?: Record<string, unknown> };
    try { msg = JSON.parse((e as MessageEvent).data); } catch { return; }
    queue = queue.then(async () => {
      const startedAt = performance.now();
      let ok = true, result: unknown = null, error: string | null = null;
      try {
        const run = commands[msg.cmd];
        if (!run) throw new Error(`Unknown agent command “${msg.cmd}”. Try ping, status, parts, part_info, apply_stack, add_decal, preview, export, materials, decals, eval.`);
        result = await run(msg.args ?? {});
      } catch (err) {
        ok = false;
        error = err instanceof Error ? err.message : String(err);
      }
      const ms = Math.round(performance.now() - startedAt);
      store.setAgentStatus(store.useApp.getState().agentClients, `${msg.cmd} ${ok ? 'ok' : 'failed'} · ${ms} ms`);
      try {
        await fetch(`${BRIDGE}/result`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: msg.id, ok, result, error, ms }) });
      } catch { /* the server (or page) is gone */ }
    });
  });
  source.addEventListener('error', () => store.setAgentStatus(0, store.useApp.getState().agentLast));
  void reportClients();
  setInterval(() => void reportClients(), 15000);
}
async function reportClients() {
  try {
    const r = await fetch(`${BRIDGE}/health`);
    if (!r.ok) return;
    const h = (await r.json()) as { clients?: number };
    store.setAgentStatus(Number(h.clients ?? 0), store.useApp.getState().agentLast);
  } catch { /* dev server gone */ }
}
