// A part's mesh as Blender's edit mode sees it: welded vertices, edges and faces (the output's triangles), so a
// selection means the same thing in the 3D view and the UV view. Built from the output's corner positions, cached
// per positions array (a reseam keeps the array, so the selection survives it).
export interface Topo {
  /** Welded vertex per corner. */
  vid: Int32Array;
  /** xyz per vertex. */
  pos: Float64Array;
  nv: number;
  /** Edge per corner c: the edge from c to the next corner of its triangle. */
  edge: Int32Array;
  /** Two vertex ids per edge. */
  ends: Int32Array;
  /** Triangles on each edge. */
  edgeTris: number[][];
  /** Vertex at an exact xyz (seams and engine answers name vertices by position). */
  at: Map<string, number>;
}

export const xyzKey = (x: number, y: number, z: number) => `${x},${y},${z}`;

const cache = new WeakMap<number[], Topo>();
export function topoOf(positions: number[]): Topo {
  let t = cache.get(positions);
  if (t) return t;
  const nc = positions.length / 3, vid = new Int32Array(nc), at = new Map<string, number>(), pos: number[] = [];
  for (let c = 0; c < nc; c++) {
    const k = xyzKey(positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]);
    let v = at.get(k);
    if (v === undefined) { v = at.size; at.set(k, v); pos.push(positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]); }
    vid[c] = v;
  }
  const nv = at.size, ids = new Map<number, number>(), ends: number[] = [], edgeTris: number[][] = [], edge = new Int32Array(nc);
  for (let c = 0; c < nc; c++) {
    const a = vid[c], b = vid[c - (c % 3) + ((c + 1) % 3)], key = Math.min(a, b) * nv + Math.max(a, b);
    let e = ids.get(key);
    if (e === undefined) { e = edgeTris.length; ids.set(key, e); ends.push(Math.min(a, b), Math.max(a, b)); edgeTris.push([]); }
    edge[c] = e;
    edgeTris[e].push((c / 3) | 0);
  }
  t = { vid, pos: new Float64Array(pos), nv, edge, ends: new Int32Array(ends), edgeTris, at };
  cache.set(positions, t);
  return t;
}

/** Where the model's shading breaks, which is where wear and dirt go: per output corner the file's normals (NaN where
 *  none), else faces bent more than `sharp` degrees (the view's Sharp edges). */
export interface Hard { normals: Float32Array | null; sharp: number }

/** Is welded edge `e` (triangles `a`, `b`) a hard edge of the shading? With the file's normals: they differ across it
 *  at either end (the artist's smoothing: a low-poly curve bent 25° a segment is still round). Without: the faces
 *  meet at more than `hard.sharp`. UV seams play no part. */
export function isHard(t: Topo, e: number, a: number, b: number, angle: number, hard: Hard) {
  const N = hard.normals;
  if (N) {
    const corner = (f: number, v: number) => (t.vid[f * 3] === v ? f * 3 : t.vid[f * 3 + 1] === v ? f * 3 + 1 : f * 3 + 2);
    let known = true;
    for (const v of [t.ends[e * 2], t.ends[e * 2 + 1]]) {
      const ca = corner(a, v) * 3, cb = corner(b, v) * 3;
      if (Number.isNaN(N[ca]) || Number.isNaN(N[cb])) { known = false; break; }
      if (N[ca] * N[cb] + N[ca + 1] * N[cb + 1] + N[ca + 2] * N[cb + 2] < 0.999) return true;
    }
    if (known) return false;
  }
  return angle > (hard.sharp * Math.PI) / 180;
}

const polyCache = new WeakMap<number[], { poly: Int32Array | undefined; out: Int32Array }>();
/** Per output triangle: its polygon in the file (−1: none known, a triangle of its own), from the input triangle's
 *  polygon (`poly`, per soup triangle) through the engine's `source`. */
export function polygonsOf(source: number[], poly: Int32Array | undefined): Int32Array {
  const hit = polyCache.get(source);
  if (hit && hit.poly === poly) return hit.out;
  const out = Int32Array.from(source, (s) => poly?.[s] ?? -1);
  polyCache.set(source, { poly, out });
  return out;
}
/** Per output triangle: how many sides its polygon has in the file (`sides`, per polygon; 3 when unknown). */
export function sidesOf(pid: Int32Array, sides: Int32Array | undefined): Int32Array {
  return Int32Array.from(pid, (p) => (p < 0 || !sides ? 3 : sides[p]));
}

/** The vertex at an xyz: exact, else the nearest within 1e-5 (positions that took another float round trip). */
export function vertexAt(t: Topo, x: number, y: number, z: number): number {
  const v = t.at.get(xyzKey(x, y, z));
  if (v !== undefined) return v;
  let best = -1, bd = 1e-5;
  for (let i = 0; i < t.nv; i++) {
    const d = Math.hypot(t.pos[i * 3] - x, t.pos[i * 3 + 1] - y, t.pos[i * 3 + 2] - z);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

/** The edge between two vertices, or −1. */
export function edgeBetween(t: Topo, a: number, b: number): number {
  for (const tri of trisOf(t, a)) for (let k = 0; k < 3; k++) {
    const e = t.edge[tri * 3 + k];
    if ((t.ends[e * 2] === a && t.ends[e * 2 + 1] === b) || (t.ends[e * 2] === b && t.ends[e * 2 + 1] === a)) return e;
  }
  return -1;
}

const vtCache = new WeakMap<Topo, number[][]>();
/** Triangles around a vertex. */
export function trisOf(t: Topo, v: number): number[] {
  let vt = vtCache.get(t);
  if (!vt) {
    vt = Array.from({ length: t.nv }, () => []);
    for (let c = 0; c < t.vid.length; c++) vt[t.vid[c]].push((c / 3) | 0);
    vtCache.set(t, vt);
  }
  return vt[v];
}

/** Each polygon shades as one face (its triangles' area-weighted normal), as Blender draws a quad or an n-gon that isn't
 *  quite flat; Smooth takes the file's own normals (`fileN`: each corner from the nearest corner of the file triangle it
 *  came from) or, without them, smooths across polygons meeting at less than Sharp edges. Da Vinci shades with it too. */
export function shadingNormals(p3: Float32Array, pid: ArrayLike<number>, topo: Topo, smooth: boolean, sharp: number, fileN: Float32Array | null) {
  const sum = new Map<number, number[]>(), n = new Float32Array(p3.length), tris = p3.length / 9;
  const cross = (t: number) => {
    const o = t * 9, ux = p3[o + 3] - p3[o], uy = p3[o + 4] - p3[o + 1], uz = p3[o + 5] - p3[o + 2], vx = p3[o + 6] - p3[o], vy = p3[o + 7] - p3[o + 1], vz = p3[o + 8] - p3[o + 2];
    return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  };
  for (let t = 0; t < tris; t++) {
    const c = cross(t), key = pid[t] < 0 ? -1 - t : pid[t], s = sum.get(key);
    if (s) for (let k = 0; k < 3; k++) s[k] += c[k]; else sum.set(key, c);
  }
  const unit = new Map<number, number[]>();
  for (const [key, s] of sum) { const l = Math.hypot(s[0], s[1], s[2]) || 1; unit.set(key, [s[0] / l, s[1] / l, s[2] / l]); }
  const keyOf = (t: number) => (pid[t] < 0 ? -1 - t : pid[t]), cos = Math.cos((sharp * Math.PI) / 180);
  for (let t = 0; t < tris; t++) {
    const own = unit.get(keyOf(t))!;
    for (let k = 0; k < 3; k++) {
      let v = own;
      const o = t * 9 + k * 3;
      if (fileN && !Number.isNaN(fileN[o])) v = [fileN[o], fileN[o + 1], fileN[o + 2]];
      else if (smooth) {
        // the polygons round this corner that meet its own at less than Sharp edges, each once, by area
        const s = [0, 0, 0], seen = new Set<number>();
        for (const f of trisOf(topo, topo.vid[t * 3 + k])) {
          const key = keyOf(f), u = unit.get(key)!;
          if (seen.has(key) || u[0] * own[0] + u[1] * own[1] + u[2] * own[2] < cos) continue;
          seen.add(key);
          const w = sum.get(key)!;
          for (let i = 0; i < 3; i++) s[i] += w[i];
        }
        const l = Math.hypot(s[0], s[1], s[2]);
        if (l) v = [s[0] / l, s[1] / l, s[2] / l];
      }
      n.set(v, t * 9 + k * 3);
    }
  }
  return n;
}
