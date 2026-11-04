// The CC0 alpha stamps shipped in public/assets/brushes (SubCraft's starter pack: 80 grayscale stamps, credits beside
// them). The menu lists the manifest; a selected stamp's pixels load lazily into a one-byte-per-texel coverage, and the
// dab samples that instead of the procedural tip. The PNGs are grayscale, so red is the shape.
export interface AlphaInfo { id: string; name: string; file: string; thumb: string }
export interface AlphaPixels { w: number; h: number; data: Uint8Array }

const BASE = '/assets/brushes/';
let manifest: AlphaInfo[] | null = null;
let loading: Promise<AlphaInfo[]> | null = null;
const cache = new Map<string, AlphaPixels>();
const pending = new Set<string>();

/** The stamp list (empty if the folder is missing: the procedural brushes still work). */
export async function loadAlphas(): Promise<AlphaInfo[]> {
  if (manifest) return manifest;
  loading ??= fetch(`${BASE}index.json`)
    .then((r) => (r.ok ? r.json() : []))
    .catch(() => [])
    .then((list) => {
      manifest = Array.isArray(list)
        ? list.filter((a): a is AlphaInfo => !!a && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.file === 'string' && typeof a.thumb === 'string')
        : [];
      return manifest;
    });
  return loading;
}
export const alphaUrl = (a: AlphaInfo) => `${BASE}${a.file}`;
export const alphaThumbUrl = (a: AlphaInfo) => `${BASE}${a.thumb}`;

/** A stamp's coverage (0..1) at image coords (u, v), bilinear; outside the image is empty. The dab uses this for every
 *  texel of an image brush, and the checks pin it against a hand-made stamp. */
export function alphaAt(a: AlphaPixels, u: number, v: number) {
  if (!(u >= 0 && v >= 0 && u < 1 && v < 1)) return 0;
  const x = u * a.w - 0.5, y = v * a.h - 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const at = (xx: number, yy: number) => a.data[(yy < 0 ? 0 : yy >= a.h ? a.h - 1 : yy) * a.w + (xx < 0 ? 0 : xx >= a.w ? a.w - 1 : xx)];
  return ((at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy) / 255;
}

/** The pixels of `id` if loaded; otherwise starts the load and returns undefined. The first dab after a pick can fall
 *  back to the procedural tip for a frame; the menu's images are cached by the browser, so it is a short wait. */
export function alphaPixels(id: string | undefined): AlphaPixels | undefined {
  if (!id) return undefined;
  const hit = cache.get(id);
  if (hit) return hit;
  const info = manifest?.find((a) => a.id === id);
  if (!info || pending.has(id) || typeof Image === 'undefined') return undefined;
  pending.add(id);
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) { pending.delete(id); return; }
    ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data, out = new Uint8Array(c.width * c.height);
    for (let i = 0; i < out.length; i++) out[i] = d[i * 4];
    cache.set(id, { w: c.width, h: c.height, data: out });
    pending.delete(id);
  };
  img.onerror = () => pending.delete(id);
  img.src = alphaUrl(info);
  return undefined;
}
