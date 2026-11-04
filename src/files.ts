// Model files in and out. Every mesh in an FBX/glTF/OBJ/STL becomes its own part; results export as one binary FBX
// (what Blender and Substance Painter both read) or one OBJ per part.
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { PartOut } from './api';
import { fbxPolygons, polygonOfTriangles, type Polygons } from './fbxpoly.ts';
import { boneLength, restMatrix, vertexWeights, type Bone } from './rig.ts';

/** `poly`: per soup triangle, the file's polygon it came from, and `sides`: per polygon, its corner count (FBX);
 *  absent when the file has triangles only. `normals`: the file's own normals per soup corner (world space), what
 *  Blender shades with (smoothing, sharp edges, custom normals); absent when it has none. */
export interface PartData { name: string; soup: Float32Array; poly?: Int32Array; sides?: Int32Array; normals?: Float32Array }

/** The parts, and the file's unit in cm (FBX `UnitScaleFactor`; glTF, OBJ and STL are metres): three's loaders hand back
 *  raw coordinates in that unit, and the export writes it back so the model comes back at its own size. */
export async function readParts(file: File): Promise<{ parts: PartData[]; unit: number }> {
  const url = URL.createObjectURL(file), ext = file.name.split('.').pop()?.toLowerCase();
  try {
    const obj = ext === 'stl' ? new THREE.Mesh(await new STLLoader().loadAsync(url))
      : ext === 'obj' ? await new OBJLoader().loadAsync(url)
      : ext === 'fbx' ? await new FBXLoader().loadAsync(url)
      : (await new GLTFLoader().loadAsync(url)).scene;
    obj.updateMatrixWorld(true);
    const polys = ext === 'fbx' ? await fbxPolygons(await file.arrayBuffer()) : new Map<number, Polygons>();
    const parts: PartData[] = [], names = new Set<string>();
    obj.traverse((m) => {
      if (!(m instanceof THREE.Mesh)) return;
      const soup = bake(m);
      if (!soup.length) return;
      let name = m.name || m.parent?.name || `Part ${parts.length + 1}`;
      for (let i = 2; names.has(name); i++) name = `${m.name || 'Part'} ${i}`;
      names.add(name);
      const fp = polys.get((m as THREE.Mesh & { ID?: number }).ID ?? NaN);
      const raw = fp && (m.geometry.index ? m.geometry.toNonIndexed() : m.geometry).attributes.position.array;
      const poly = (fp && raw && polygonOfTriangles(fp, raw)) || undefined;
      parts.push({ name, soup, poly, sides: poly && Int32Array.from(fp!, (c) => c.length), normals: bakeNormals(m) });
    });
    if (!parts.length) throw new Error('No triangles in that file');
    // the model's box centred on the origin: files often sit thousands of units out, and every app downstream
    // (Blender, the exports, Da Vinci) then has to find it again
    const c = boxCentre(parts.map((p) => p.soup));
    for (const p of parts) shiftSoup(p.soup, [-c[0], -c[1], -c[2]]);
    return { parts, unit: ext === 'fbx' ? fbxUnit(await file.arrayBuffer()) : 100 };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function fbxUnit(buf: ArrayBuffer): number {
  const s = new TextDecoder('latin1').decode(buf); // one char per byte, so indices are byte offsets
  const ascii = /"UnitScaleFactor",\s*"double",\s*"Number",\s*"[^"]*",\s*([-+\d.eE]+)/.exec(s);
  // binary: P with props S"UnitScaleFactor" S"double" S"Number" S"" D<value>
  const bin = /\x0f\0\0\0UnitScaleFactorS\x06\0\0\0doubleS\x06\0\0\0NumberS\0\0\0\0D/.exec(s);
  const unit = ascii ? +ascii[1] : bin ? new DataView(buf, bin.index + bin[0].length, 8).getFloat64(0, true) : 1;
  return unit > 0 ? unit : 1;
}

/** The middle of the box round every xyz in `soups` ([0, 0, 0] when empty). */
export function boxCentre(soups: ArrayLike<number>[]): [number, number, number] {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const s of soups) for (let i = 0; i + 2 < s.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], s[i + k]); hi[k] = Math.max(hi[k], s[i + k]); }
  return Number.isFinite(lo[0]) ? [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] : [0, 0, 0];
}
/** Move every xyz in `s` by `d`, in place. */
export function shiftSoup(s: { [i: number]: number; length: number }, d: [number, number, number]) {
  for (let i = 0; i + 2 < s.length; i += 3) { s[i] += d[0]; s[i + 1] += d[1]; s[i + 2] += d[2]; }
}

// One mesh in world space, triangles only, as xyz per corner.
export function bake(m: THREE.Mesh): Float32Array {
  const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry, p = g.attributes.position;
  const out = new Float32Array(p.count * 3), v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); v.toArray(out, i * 3); }
  return out;
}

// Its normals the same way, per corner in world space (undefined if the file has none).
function bakeNormals(m: THREE.Mesh): Float32Array | undefined {
  const g = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry, n = g.attributes.normal;
  if (!n) return undefined;
  const out = new Float32Array(n.count * 3), v = new THREE.Vector3(), nm = new THREE.Matrix3().getNormalMatrix(m.matrixWorld);
  for (let i = 0; i < n.count; i++) { v.fromBufferAttribute(n, i).applyMatrix3(nm).normalize(); v.toArray(out, i * 3); }
  return out;
}

// ---- export ----
/** One part to write: its unwrap, its current UVs, the material (= Painter texture set) it goes in, and `faces`: per
 *  output triangle, the polygon it belongs to (−1 or absent: written as triangles, e.g. Triangulate for baking). `normals`: the file's own
 *  normals per output corner (NaN where it had none), written as they are, as Blender's exporter writes its own. */
/** FBX material slots an image can feed, as Blender's importer reads them (and its exporter writes them). */
export type FbxSlot = 'DiffuseColor' | 'ReflectionFactor' | 'ShininessExponent' | 'NormalMap' | 'EmissiveColor' | 'TransparentColor';
/** `maps`: image file names (beside the FBX) linked into the part's material, so an importer wires the textures itself. */
/** `bone`: per output triangle, the rig bone it follows (-1 none), when the model is rigged (Geppetto). */
/** `pbr`: the glTF material's image file names (beside the export; the engine embeds them into the .glb). */
export interface ExportPart { name: string; material: string; out: PartOut; uv: Float32Array; faces?: Int32Array; normals?: Float32Array; maps?: Partial<Record<FbxSlot, string>>; pbr?: GlbMaps; bone?: Int32Array; /** The FBX's EmissiveFactor (1). */ emit?: number }
/** glTF's metal / rough material: base colour, the ORM pack (R occlusion, G roughness, B metallic: glTF's own
 *  metallicRoughness and occlusion channels) and an OpenGL normal map; `emissive` the light map, `alpha` when the base
 *  colour's alpha is the painted Opacity (cut out at 0.5, as the editor's alphaTest). */
export interface GlbMaps { color: string; orm?: string; normal?: string; emissive?: string; emit?: number; alpha?: boolean; cut?: number }

/** A part as an indexed mesh: positions welded (it imports as one connected mesh), UVs and normals indexed per corner.
 *  Normals are the file's own (`fileN`) where it had them, else smooth across edges flatter than `sharp` degrees and hard
 *  across the rest, as a baker wants them. */
function weld(p: PartOut, uv: Float32Array, sharp: number, fileN?: Float32Array) {
  const xyz: number[] = [], vi: number[] = [], uvs: number[] = [], ti: number[] = [], nrm: number[] = [], ni: number[] = [];
  const index = (ids: Map<string, number>, out: number[], v: number[]) => {
    const k = v.join();
    let id = ids.get(k);
    if (id === undefined) { ids.set(k, id = ids.size); out.push(...v); }
    return id;
  };
  const vids = new Map<string, number>(), tids = new Map<string, number>(), nids = new Map<string, number>();
  const corners = p.positions.length / 3, at = (c: number) => p.positions.slice(c * 3, c * 3 + 3);
  for (let c = 0; c < corners; c++) {
    vi.push(index(vids, xyz, at(c)));
    ti.push(index(tids, uvs, [uv[c * 2], uv[c * 2 + 1]]));
  }
  const unit = (v: number[]) => { const l = Math.hypot(...v); return l ? v.map((x) => x / l) : v; };
  const face: number[][] = [], round: number[][] = Array.from({ length: vids.size }, () => []);
  for (let t = 0; t < corners / 3; t++) {
    const [a, b, c] = [at(t * 3), at(t * 3 + 1), at(t * 3 + 2)], u = b.map((x, k) => x - a[k]), w = c.map((x, k) => x - a[k]);
    face.push([u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]); // area-weighted
    for (let k = 0; k < 3; k++) round[vi[t * 3 + k]].push(t);
  }
  const dir = face.map(unit), cos = Math.cos((sharp * Math.PI) / 180);
  for (let c = 0; c < corners; c++) {
    if (fileN && !Number.isNaN(fileN[c * 3])) {
      // the output winding faces out (the engine turns inside-out shells); a file normal against it is turned with it,
      // or a viewer lights the part from inside (an inside-out .22 LR came out of a .glb pale grey)
      const n = Array.from(fileN.subarray(c * 3, c * 3 + 3)), f = dir[Math.floor(c / 3)];
      ni.push(index(nids, nrm, n[0] * f[0] + n[1] * f[1] + n[2] * f[2] < 0 ? n.map((x) => -x) : n));
      continue;
    }
    const d = dir[Math.floor(c / 3)], s = [0, 0, 0];
    for (const f of round[vi[c]]) if (d[0] * dir[f][0] + d[1] * dir[f][1] + d[2] * dir[f][2] >= cos) face[f].forEach((x, k) => (s[k] += x));
    const n = unit(s);
    ni.push(index(nids, nrm, n.some(Boolean) ? n : [0, 1, 0])); // a degenerate triangle still gets a valid normal
  }
  return { xyz, vi, uvs, ti, nrm, ni };
}

/** The faces to write, as corner lists in winding order: each polygon's triangles joined back into one loop round its
 *  outline. A polygon whose inside has a seam (its corners would need two UVs) or whose outline isn't one loop goes
 *  out as its triangles. */
export function faceLoops(vi: number[], ti: number[], faces: Int32Array | undefined): number[][] {
  const tris = vi.length / 3, out: number[][] = [], groups = new Map<number, number[]>();
  for (let t = 0; t < tris; t++) {
    const p = faces?.[t] ?? -1;
    if (p < 0) out.push([t * 3, t * 3 + 1, t * 3 + 2]);
    else (groups.get(p) ?? groups.set(p, []).get(p)!).push(t);
  }
  const next = (c: number) => c - (c % 3) + ((c + 1) % 3);
  for (const ts of groups.values()) {
    const dir = new Map<string, number>(); // "a,b" → the corner the edge a→b starts at
    for (const t of ts) for (let k = 0; k < 3; k++) dir.set(`${vi[t * 3 + k]},${vi[next(t * 3 + k)]}`, t * 3 + k);
    const from = new Map<number, number>();
    let ok = dir.size === ts.length * 3;
    for (const [key, c] of dir) {
      const back = dir.get(key.split(',').reverse().join());
      if (back === undefined) { ok &&= !from.has(vi[c]); from.set(vi[c], c); }
      else ok &&= ti[c] === ti[next(back)] && ti[next(c)] === ti[back]; // the same UVs on both sides of an inside edge
    }
    const loop: number[] = [];
    if (ok && from.size) {
      let c = from.values().next().value!;
      do { loop.push(c); c = from.get(vi[next(c)]) ?? -1; } while (c >= 0 && c !== loop[0] && loop.length <= from.size);
      ok = c === loop[0] && loop.length === from.size;
    }
    if (ok) out.push(loop);
    else for (const t of ts) out.push([t * 3, t * 3 + 1, t * 3 + 2]);
  }
  return out;
}

const fileName = (s: string) => s.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'part';

/** One OBJ per part, each with its normals and a `usemtl` naming its material (Painter's texture set).
 *  OBJ has no unit and Blender and Painter read it as metres, so positions are converted from `unit` (cm). */
export function toObjs(parts: ExportPart[], sharp: number, unit: number): { name: string; data: Uint8Array }[] {
  const enc = new TextEncoder(), used = new Set<string>();
  return parts.map((part) => {
    let name = fileName(part.name);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${fileName(part.name)} ${i}`;
    used.add(name.toLowerCase());
    const w = weld(part.out, part.uv, sharp, part.normals), rows = (tag: string, a: number[], k: number) =>
      Array.from({ length: a.length / k }, (_, i) => `${tag} ${a.slice(i * k, i * k + k).join(' ')}`);
    const corner = (c: number) => `${w.vi[c] + 1}/${w.ti[c] + 1}/${w.ni[c] + 1}`;
    const lines = [`# Barista`, `o ${part.name.replace(/[\r\n]/g, ' ')}`, ...rows('v', w.xyz.map((x) => x * unit / 100), 3), ...rows('vt', w.uvs, 2), ...rows('vn', w.nrm, 3),
      `usemtl ${part.material.replace(/\s+/g, '_')}`];
    for (const f of faceLoops(w.vi, w.ti, part.faces)) lines.push(`f ${f.map(corner).join(' ')}`);
    return { name: `${name}.obj`, data: enc.encode(lines.join('\n') + '\n') };
  });
}

// Binary FBX 7.4, laid out like Blender's own writer (io_scene_fbx/encode_bin.py): Blender reads binary FBX only.
type Prop = number | bigint | string | { d: number } | Float64Array | Int32Array | Uint8Array; // number → int32, { d } → double
type Node = [name: string, props: Prop[], children?: Node[]];
const FILE_ID = [0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1];
const FOOT_ID = [0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e];
const FOOT_MAGIC = [0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b];

function fbxBytes(nodes: Node[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder(), chunks: Uint8Array[] = [];
  let pos = 0;
  const put = (b: Uint8Array | number[]) => { const u = b instanceof Uint8Array ? b : new Uint8Array(b); chunks.push(u); pos += u.length; };
  const prop = (p: Prop): Uint8Array => {
    const raw = (code: string, data: Uint8Array, count?: number) => {
      const head = count === undefined ? 5 : 13, b = new Uint8Array(head + data.length), v = new DataView(b.buffer);
      b[0] = code.charCodeAt(0);
      if (count === undefined) v.setUint32(1, data.length, true);
      else { v.setUint32(1, count, true); v.setUint32(9, data.length, true); } // encoding 0: uncompressed
      b.set(data, head);
      return b;
    };
    const fixed = (code: string, n: number, set: (v: DataView) => void) => { const b = new Uint8Array(1 + n); b[0] = code.charCodeAt(0); set(new DataView(b.buffer, 1)); return b; };
    if (typeof p === 'number') return fixed('I', 4, (v) => v.setInt32(0, p, true));
    if (typeof p === 'bigint') return fixed('L', 8, (v) => v.setBigInt64(0, p, true));
    if (typeof p === 'string') return raw('S', enc.encode(p));
    if (p instanceof Uint8Array) return raw('R', p);
    if (p instanceof Float64Array) return raw('d', new Uint8Array(p.buffer, p.byteOffset, p.byteLength), p.length);
    if (p instanceof Int32Array) return raw('i', new Uint8Array(p.buffer, p.byteOffset, p.byteLength), p.length);
    return fixed('D', 8, (v) => v.setFloat64(0, p.d, true));
  };
  const write = (list: Node[]) => list.forEach(([name, props, kids = []], i) => {
    const ps = props.map(prop), id = enc.encode(name), head = new Uint8Array(13 + id.length), hv = new DataView(head.buffer);
    hv.setUint32(4, ps.length, true);
    hv.setUint32(8, ps.reduce((n, b) => n + b.length, 0), true);
    head[12] = id.length;
    head.set(id, 13);
    put(head);
    ps.forEach(put);
    if (kids.length) write(kids);
    if (kids.length || (!ps.length && i < list.length - 1)) put(new Uint8Array(13)); // end of a child list
    hv.setUint32(0, pos, true); // where this node ends
  });
  put([...enc.encode('Kaydara FBX Binary  \0'), 0x1a, 0, 0xe8, 0x1c, 0, 0]); // version 7400
  write(nodes);
  put(new Uint8Array(13));
  put([...FOOT_ID, 0, 0, 0, 0]);
  put(new Uint8Array(16 - (pos % 16)));
  put([0xe8, 0x1c, 0, 0, ...new Array(120).fill(0), ...FOOT_MAGIC]);
  const out = new Uint8Array(pos);
  chunks.reduce((at, c) => (out.set(c, at), at + c.length), 0);
  return out;
}

/** All parts in one binary FBX: a mesh object per part, one material per distinct `material` (one Painter texture set each).
 *  With `bones`, an armature too (a Null with LimbNode bones, Y along each bone as Blender's importer reads them), each
 *  rigged part skinned to it (a Skin with a Cluster per bone, and the BindPose), as Blender's own exporter writes it. */
export function toFbx(parts: ExportPart[], sharp: number, unit: number, bones: Bone[] = []): Uint8Array<ArrayBuffer> {
  const D = (d: number) => ({ d }), P = (...p: Prop[]): Node => ['P', p], name = (s: string, cls: string) => `${s.replace(/[\0\x01]/g, '')}\0\x01${cls}`;
  const element = (type: string, kids: Node[]): Node => [`LayerElement${type}`, [0], [['Version', [101]], ['Name', [type === 'UV' ? 'UVMap' : '']], ...kids]];
  const objects: Node[] = [], links: Node[] = [], mats = new Map<string, bigint>();
  const skins: { name: string; geo: bigint; model: bigint; vi: number[]; verts: number; bone: Int32Array }[] = [];
  let next = 1000n;
  for (const part of parts) {
    const w = weld(part.out, part.uv, sharp, part.normals), geo = next++, model = next++, loops = faceLoops(w.vi, w.ti, part.faces);
    // per polygon-vertex, polygon by polygon: the order every ByPolygonVertex layer follows
    const order = loops.flat(), ends = new Set<number>();
    loops.reduce((n, f) => (ends.add(n + f.length - 1), n + f.length), 0);
    let mat = mats.get(part.material);
    if (mat === undefined) {
      mats.set(part.material, mat = next++);
      objects.push(['Material', [mat, name(part.material, 'Material'), ''], [['Version', [102]], ['ShadingModel', ['phong']], ['MultiLayer', [0]],
        ['Properties70', [], [P('DiffuseColor', 'Color', '', 'A', D(0.8), D(0.8), D(0.8)), ...(part.maps?.EmissiveColor ? [P('EmissiveFactor', 'Number', '', 'A', D(part.emit ?? 1))] : [])]]]]);
      for (const [slot, file] of Object.entries(part.maps ?? {})) {
        const tex = next++, vid = next++, label = `${part.material}_${slot}`;
        objects.push(['Video', [vid, name(label, 'Video'), 'Clip'], [['Type', ['Clip']], ['Properties70', [], [P('Path', 'KString', 'XRefUrl', '', file)]],
          ['UseMipMap', [0]], ['Filename', [file]], ['RelativeFilename', [file]]]]);
        objects.push(['Texture', [tex, name(label, 'Texture'), ''], [['Type', ['TextureVideoClip']], ['Version', [202]], ['TextureName', [name(label, 'Texture')]],
          ['Properties70', [], [P('UseMaterial', 'bool', '', '', 1)]], ['Media', [name(label, 'Video')]], ['FileName', [file]], ['RelativeFilename', [file]]]]);
        links.push(['C', ['OO', vid, tex]], ['C', ['OP', tex, mat, slot]]);
      }
    }
    objects.push(['Geometry', [geo, name(part.name, 'Geometry'), 'Mesh'], [
      ['Vertices', [new Float64Array(w.xyz)]],
      ['PolygonVertexIndex', [Int32Array.from(order, (c, i) => (ends.has(i) ? ~w.vi[c] : w.vi[c]))]], // a polygon's last corner is stored as -(i+1)
      ['GeometryVersion', [124]],
      element('Normal', [['MappingInformationType', ['ByPolygonVertex']], ['ReferenceInformationType', ['Direct']],
        ['Normals', [new Float64Array(order.flatMap((c) => w.nrm.slice(w.ni[c] * 3, w.ni[c] * 3 + 3)))]]]),
      element('UV', [['MappingInformationType', ['ByPolygonVertex']], ['ReferenceInformationType', ['IndexToDirect']],
        ['UV', [new Float64Array(w.uvs)]], ['UVIndex', [Int32Array.from(order, (c) => w.ti[c])]]]),
      element('Material', [['MappingInformationType', ['AllSame']], ['ReferenceInformationType', ['IndexToDirect']], ['Materials', [new Int32Array(1)]]]),
      ['Layer', [0], [['Version', [100]], ...['Normal', 'UV', 'Material'].map((t): Node => ['LayerElement', [], [['Type', [`LayerElement${t}`]], ['TypedIndex', [0]]]])]],
    ]]);
    objects.push(['Model', [model, name(part.name, 'Model'), 'Mesh'], [['Version', [232]], ['Properties70', []]]]);
    links.push(['C', ['OO', geo, model]], ['C', ['OO', model, 0n]], ['C', ['OO', mat, model]]);
    if (bones.length && part.bone) skins.push({ name: part.name, geo, model, vi: w.vi, verts: w.xyz.length / 3, bone: part.bone });
  }
  if (bones.length) {
    const rest = bones.map(restMatrix), f64 = (m: THREE.Matrix4) => new Float64Array(m.elements), V = (v: THREE.Vector3 | THREE.Euler) => [D(v.x), D(v.y), D(v.z)];
    const arm = next++, armAttr = next++, ids = bones.map(() => next++);
    objects.push(['NodeAttribute', [armAttr, name('Armature', 'NodeAttribute'), 'Null'], [['TypeFlags', ['Null']]]]);
    objects.push(['Model', [arm, name('Armature', 'Model'), 'Null'], [['Version', [232]], ['Properties70', []]]]);
    links.push(['C', ['OO', armAttr, arm]], ['C', ['OO', arm, 0n]]);
    bones.forEach((b, i) => {
      // each bone relative to its parent; FBX's Euler XYZ is three's ZYX order (Rz·Ry·Rx)
      const attr = next++, t = new THREE.Vector3(), q = new THREE.Quaternion();
      (b.parent >= 0 ? rest[b.parent].clone().invert().multiply(rest[i]) : rest[i]).decompose(t, q, new THREE.Vector3());
      const e = new THREE.Euler().setFromQuaternion(q, 'ZYX'), deg = new THREE.Euler(THREE.MathUtils.radToDeg(e.x), THREE.MathUtils.radToDeg(e.y), THREE.MathUtils.radToDeg(e.z));
      objects.push(['NodeAttribute', [attr, name(b.name, 'NodeAttribute'), 'LimbNode'], [['Properties70', [], [P('Size', 'double', 'Number', '', D(boneLength(b)))]], ['TypeFlags', ['Skeleton']]]]);
      objects.push(['Model', [ids[i], name(b.name, 'Model'), 'LimbNode'], [['Version', [232]], ['Properties70', [], [
        P('Lcl Translation', 'Lcl Translation', '', 'A', ...V(t)), P('Lcl Rotation', 'Lcl Rotation', '', 'A', ...V(deg)), P('Lcl Scale', 'Lcl Scale', '', 'A', D(1), D(1), D(1)),
      ]]]]);
      links.push(['C', ['OO', attr, ids[i]]], ['C', ['OO', ids[i], b.parent >= 0 ? ids[b.parent] : arm]]);
    });
    for (const sk of skins) {
      const skin = next++, wt = vertexWeights(sk.vi, sk.verts, sk.bone);
      objects.push(['Deformer', [skin, name(sk.name, 'Deformer'), 'Skin'], [['Version', [101]], ['Link_DeformAcuracy', [D(50)]]]]);
      links.push(['C', ['OO', skin, sk.geo]]);
      bones.forEach((b, i) => {
        const idx: number[] = [], ws: number[] = [];
        for (let v = 0; v < sk.verts; v++) for (let k = wt.start[v]; k < wt.start[v + 1]; k++) if (wt.bone[k] === i) { idx.push(v); ws.push(wt.w[k]); }
        if (!idx.length) return;
        const cl = next++;
        // the mesh sits at the origin: Transform is the bone's bind matrix inverted, TransformLink the bone's own
        objects.push(['Deformer', [cl, name(b.name, 'SubDeformer'), 'Cluster'], [['Version', [100]], ['UserData', ['', '']],
          ['Indexes', [Int32Array.from(idx)]], ['Weights', [Float64Array.from(ws)]], ['Transform', [f64(rest[i].clone().invert())]], ['TransformLink', [f64(rest[i])]]]]);
        links.push(['C', ['OO', cl, skin]], ['C', ['OO', ids[i], cl]]);
      });
    }
    const one = new THREE.Matrix4(), nodes: [bigint, THREE.Matrix4][] = [[arm, one], ...skins.map((k): [bigint, THREE.Matrix4] => [k.model, one]), ...ids.map((id, i): [bigint, THREE.Matrix4] => [id, rest[i]])];
    objects.push(['Pose', [next++, name('BindPose', 'Pose'), 'BindPose'], [['Type', ['BindPose']], ['Version', [100]], ['NbPoseNodes', [nodes.length]],
      ...nodes.map(([id, m]): Node => ['PoseNode', [], [['Node', [id]], ['Matrix', [f64(m)]]]])]]);
  }
  const axis = (n: string, v: number) => P(n, 'int', 'Integer', '', v);
  return fbxBytes([
    ['FBXHeaderExtension', [], [['FBXHeaderVersion', [1003]], ['FBXVersion', [7400]], ['EncryptionType', [0]], ['Creator', ['Barista']],
      ['SceneInfo', [name('GlobalInfo', 'SceneInfo'), 'UserData'], [['Type', ['UserData']], ['Version', [100]],
        ['MetaData', [], [['Version', [100]], ...['Title', 'Subject', 'Author', 'Keywords', 'Revision', 'Comment'].map((k): Node => [k, ['']])]]]]]],
    ['FileId', [new Uint8Array(FILE_ID)]], ['CreationTime', ['1970-01-01 10:00:00:000']], ['Creator', ['Barista']],
    // three.js space: Y up, right-handed; in the source file's unit (cm per unit).
    ['GlobalSettings', [], [['Version', [1000]], ['Properties70', [], [axis('UpAxis', 1), axis('UpAxisSign', 1), axis('FrontAxis', 2),
      axis('FrontAxisSign', 1), axis('CoordAxis', 0), axis('CoordAxisSign', 1), P('UnitScaleFactor', 'double', 'Number', '', D(unit))]]]],
    ['Documents', [], [['Count', [1]], ['Document', [1n, 'Scene', 'Scene'], [['RootNode', [0n]]]]]],
    ['References', []],
    ['Definitions', [], [['Version', [100]], ['Count', [objects.length]],
      ...(['Model', 'Geometry', 'Material', 'Texture', 'Video', 'NodeAttribute', 'Deformer', 'Pose'] as const).map((t): Node => ['ObjectType', [t], [['Count', [objects.filter((o) => o[0] === t).length]]]])]],
    ['Objects', [], objects],
    ['Connections', [], links],
  ]);
}

/** All parts in one binary glTF 2.0 (.glb): a mesh node per part, a metal / rough material per distinct `material`
 *  (its `pbr` images named by URI; the engine's texture export embeds them), positions in metres (glTF's unit; three's
 *  Y up, right-handed, as glTF). UVs go out with v flipped (glTF's origin is the image's top left). Triangles only:
 *  glTF has no polygons. With `bones`, a skin: a joint node per bone (local TRS under its parent), inverse bind
 *  matrices, and per vertex its four strongest bones (`vertexWeights`); a vertex no bone holds follows the first. */
export function toGlb(parts: ExportPart[], sharp: number, unit: number, bones: Bone[] = []): Uint8Array<ArrayBuffer> {
  const m = unit / 100, chunks: Uint8Array[] = [], views: object[] = [], accessors: object[] = [];
  let at = 0;
  const view = (b: Uint8Array, target?: number) => {
    chunks.push(b); views.push({ buffer: 0, byteOffset: at, byteLength: b.length, ...(target ? { target } : {}) });
    at += b.length;
    const pad = (4 - (at % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); at += pad; }
    return views.length - 1;
  };
  const bytes = (a: Float32Array | Uint32Array | Uint16Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const accessor = (a: Float32Array | Uint32Array | Uint16Array, type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT4', target?: number, bounds = false) => {
    const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type], acc: Record<string, unknown> = {
      bufferView: view(bytes(a), target), componentType: a instanceof Float32Array ? 5126 : a instanceof Uint32Array ? 5125 : 5123, count: a.length / n, type };
    if (bounds) {
      const lo = Array(n).fill(Infinity), hi = Array(n).fill(-Infinity);
      a.forEach((x, i) => { lo[i % n] = Math.min(lo[i % n], x); hi[i % n] = Math.max(hi[i % n], x); });
      Object.assign(acc, { min: lo, max: hi });
    }
    accessors.push(acc);
    return accessors.length - 1;
  };
  const images: { uri: string }[] = [], textures: { sampler: number; source: number }[] = [], tex = new Map<string, number>();
  const texture = (uri: string) => {
    let t = tex.get(uri);
    if (t === undefined) { images.push({ uri }); textures.push({ sampler: 0, source: images.length - 1 }); tex.set(uri, t = textures.length - 1); }
    return { index: t };
  };
  const materials: object[] = [], mats = new Map<string, number>();
  const material = (p: ExportPart) => {
    let i = mats.get(p.material);
    if (i !== undefined) return i;
    const x = p.pbr, orm = x?.orm && texture(x.orm);
    materials.push({ name: p.material, pbrMetallicRoughness: x
      ? { baseColorTexture: texture(x.color), ...(orm ? { metallicRoughnessTexture: orm } : { metallicFactor: 0, roughnessFactor: 0.5 }) }
      : { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0, roughnessFactor: 0.5 },
      ...(orm ? { occlusionTexture: orm } : {}), ...(x?.normal ? { normalTexture: texture(x.normal) } : {}),
      // glTF's factor stops at 1: a stronger emissive is KHR_materials_emissive_strength
      ...(x?.emissive ? { emissiveTexture: texture(x.emissive), emissiveFactor: Array(3).fill(Math.min(1, x.emit ?? 1)),
        ...((x.emit ?? 1) > 1 ? { extensions: { KHR_materials_emissive_strength: { emissiveStrength: x.emit } } } : {}) } : {}),
      ...(x?.alpha ? { alphaMode: 'MASK', alphaCutoff: x.cut ?? 0.5 } : {}) });
    mats.set(p.material, i = materials.length - 1);
    return i;
  };
  // the skeleton, in metres: each joint relative to its parent, the bind pose inverted per joint
  const rest = bones.map((b) => { const r = restMatrix(b); r.elements[12] *= m; r.elements[13] *= m; r.elements[14] *= m; return r; });
  const nodes: Record<string, unknown>[] = [], roots: number[] = [], joint0 = parts.length;
  const skinned = bones.length > 0 && parts.some((p) => p.bone);
  const meshes = parts.map((part, pi) => {
    const w = weld(part.out, part.uv, sharp, part.normals), corners = w.vi.length, key = new Map<string, number>();
    const pos: number[] = [], nrm: number[] = [], uv: number[] = [], ix = new Uint32Array(corners), from: number[] = [];
    for (let c = 0; c < corners; c++) {
      const k = `${w.vi[c]},${w.ti[c]},${w.ni[c]}`;
      let v = key.get(k);
      if (v === undefined) {
        key.set(k, v = key.size); from.push(w.vi[c]);
        pos.push(...w.xyz.slice(w.vi[c] * 3, w.vi[c] * 3 + 3).map((x) => x * m));
        nrm.push(...w.nrm.slice(w.ni[c] * 3, w.ni[c] * 3 + 3));
        uv.push(w.uvs[w.ti[c] * 2], 1 - w.uvs[w.ti[c] * 2 + 1]);
      }
      ix[c] = v;
    }
    const attributes: Record<string, number> = { POSITION: accessor(new Float32Array(pos), 'VEC3', 34962, true), NORMAL: accessor(new Float32Array(nrm), 'VEC3', 34962), TEXCOORD_0: accessor(new Float32Array(uv), 'VEC2', 34962) };
    if (skinned) {
      const wt = part.bone ? vertexWeights(w.vi, w.xyz.length / 3, part.bone) : null, J = new Uint16Array(from.length * 4), W = new Float32Array(from.length * 4);
      from.forEach((p, v) => {
        const ws = wt ? Array.from({ length: wt.start[p + 1] - wt.start[p] }, (_, k) => [wt.bone[wt.start[p] + k], wt.w[wt.start[p] + k]]).sort((a, b) => b[1] - a[1]).slice(0, 4) : [];
        const sum = ws.reduce((s, x) => s + x[1], 0);
        if (!sum) { J[v * 4] = 0; W[v * 4] = 1; return; }
        ws.forEach(([b, x], k) => { J[v * 4 + k] = b; W[v * 4 + k] = x / sum; });
      });
      attributes.JOINTS_0 = accessor(J, 'VEC4', 34962);
      attributes.WEIGHTS_0 = accessor(W, 'VEC4', 34962);
    }
    nodes.push({ name: part.name, mesh: pi, ...(skinned ? { skin: 0 } : {}) });
    roots.push(pi);
    return { name: part.name, primitives: [{ attributes, indices: accessor(ix, 'SCALAR', 34963), material: material(part), mode: 4 }] };
  });
  bones.forEach((b, i) => {
    const t = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    (b.parent >= 0 ? rest[b.parent].clone().invert().multiply(rest[i]) : rest[i]).decompose(t, q, s);
    const kids = bones.flatMap((c, j) => (c.parent === i ? [joint0 + j] : []));
    nodes.push({ name: b.name, translation: t.toArray(), rotation: q.toArray(), ...(kids.length ? { children: kids } : {}) });
    if (b.parent < 0) roots.push(joint0 + i);
  });
  const skins = skinned ? [{ joints: bones.map((_, i) => joint0 + i), inverseBindMatrices: accessor(new Float32Array(rest.flatMap((r) => r.clone().invert().elements)), 'MAT4') }] : undefined;
  const json = { asset: { version: '2.0', generator: 'Barista' }, scene: 0, scenes: [{ nodes: roots }], nodes, meshes, materials, accessors, bufferViews: views,
    buffers: [{ byteLength: at }], ...(skins ? { skins } : {}),
    ...(materials.some((x) => 'extensions' in x) ? { extensionsUsed: ['KHR_materials_emissive_strength'] } : {}),
    ...(images.length ? { images, textures, samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] } : {}) };
  return glbBytes(json, chunks, at);
}

/** A .glb: the header, the JSON chunk (padded with spaces) and the binary chunk (padded with zeros). */
export function glbBytes(json: object, chunks: Uint8Array[], binLength: number): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder().encode(JSON.stringify(json)), jl = Math.ceil(text.length / 4) * 4, bl = Math.ceil(binLength / 4) * 4;
  const out = new Uint8Array(12 + 8 + jl + (bl ? 8 + bl : 0)), v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.length, true);
  v.setUint32(12, jl, true); v.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20); out.fill(0x20, 20 + text.length, 20 + jl);
  if (bl) {
    v.setUint32(20 + jl, bl, true); v.setUint32(24 + jl, 0x004e4942, true);
    chunks.reduce((o, c) => (out.set(c, o), o + c.length), 28 + jl);
  }
  return out;
}

export function download(data: BlobPart, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** A small, uncompressed ZIP writer for the OBJ-per-part export. */
export function zipFiles(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder(), chunks: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  const crc32 = (bytes: Uint8Array) => {
    let crc = 0xffffffff;
    for (const b of bytes) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  for (const file of files) {
    const name = enc.encode(file.name), data = file.data, crc = crc32(data);
    const local = new Uint8Array(30 + name.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true); lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true); local.set(name, 30);
    chunks.push(local, data);

    const dir = new Uint8Array(46 + name.length), dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 20, true);
    dv.setUint16(8, 0x0800, true); dv.setUint16(10, 0, true); dv.setUint32(16, crc, true);
    dv.setUint32(20, data.length, true); dv.setUint32(24, data.length, true); dv.setUint16(28, name.length, true);
    dv.setUint32(42, offset, true); dir.set(name, 46); central.push(dir);
    offset += local.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, end], out = new Uint8Array(offset + centralSize + end.length);
  let cursor = 0;
  for (const chunk of all) { out.set(chunk, cursor); cursor += chunk.length; }
  return out;
}
