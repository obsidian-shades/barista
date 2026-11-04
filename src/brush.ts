// The brush beyond its live colour: the settings Photoshop puts in Brush Settings (F5) — tip silhouette, hardness,
// spacing, how hard a pen's pressure drives size and flow — and named presets built from them. The live values live in
// the store's `paint` (size is a share of the model, or of the texture in the texture view); a preset is the same set of
// fields with a name, so applying one cannot drift from what the panel shows.
import type { BrushTip } from './paint';
import type { AlphaInfo } from './brushAlphas';

export interface BrushShape {
  /** Dab radius as a share of the model (0.2..20), or of the texture in the texture view. */
  size: number;
  /** 0..1: how much a dab lays down. */
  flow: number;
  /** 0..1: the share of the radius that paints at full strength before the edge fades. */
  hardness: number;
  tip: BrushTip;
  /** An image stamp from brushAlphas.ts (an alpha id); absent for the procedural tips. */
  alpha?: string;
  /** The tip's rotation in the surface plane (degrees) and its flattening across that rotation (1 = round). */
  angle: number; roundness: number;
  /** Per-stamp life: dabs wander within this share of the radius, and each arrives smaller / fainter at random. */
  scatter: number; sizeJitter: number; flowJitter: number;
  /** Distance between dabs as a share of the dab's diameter (0.01..1.5). 0.125 is the old quarter-radius step. */
  spacing: number;
  /** A pen's pressure scales the radius / flow. A mouse always paints at full pressure. */
  pressureSize: boolean;
  pressureFlow: boolean;
}
export interface BrushPreset extends BrushShape { id: string; name: string; builtin?: boolean }
export const BRUSH_SHAPE_KEYS: (keyof BrushShape)[] = ['size', 'flow', 'hardness', 'tip', 'alpha', 'angle', 'roundness', 'scatter', 'sizeJitter', 'flowJitter', 'spacing', 'pressureSize', 'pressureFlow'];
/** Every alpha is a ready brush: the menu shows all of them, with the procedural presets above. */
export const alphaBrushes = (list: AlphaInfo[]): BrushPreset[] => list.map((a) => ({
  ...BRUSH_DEFAULTS, id: `alpha-${a.id}`, name: a.name, builtin: true, alpha: a.id, size: 6, flow: 1, hardness: 1, spacing: 0.12,
}));

/** The starting brush (what a new session paints with): a middle round brush that builds up in passes. */
export const BRUSH_DEFAULTS: BrushShape = { size: 3, flow: 0.6, hardness: 0.5, tip: 'round', angle: 0, roundness: 1, scatter: 0, sizeJitter: 0, flowJitter: 0, spacing: 0.125, pressureSize: true, pressureFlow: true };
export const BRUSH_TIPS: { id: BrushTip; name: string; hint: string }[] = [
  { id: 'round', name: 'Round', hint: 'A soft or hard disc: the every-day brush' },
  { id: 'square', name: 'Square', hint: 'A square silhouette for blocky marks and chipped edges' },
  { id: 'chalk', name: 'Chalk', hint: 'A grainy disc that breaks up like dry media' },
  { id: 'spray', name: 'Spray', hint: 'Speckles inside the radius, for stipple and overspray' },
  { id: 'ring', name: 'Ring', hint: 'A hollow circle, for outlines and beads' },
];

/** The presets the modal opens with. Sizes are shares of the model, so they read the same on any asset. */
const preset = (id: string, name: string, over: Partial<BrushShape>): BrushPreset => ({ ...BRUSH_DEFAULTS, id, name, builtin: true, ...over });
export const BUILTIN_BRUSHES: BrushPreset[] = [
  preset('default', 'Default', {}),
  preset('hard-round', 'Hard Round', { size: 3, flow: 1, hardness: 0.92, spacing: 0.1 }),
  preset('soft-round', 'Soft Round', { size: 6, flow: 0.7, hardness: 0.25, spacing: 0.12 }),
  preset('airbrush', 'Airbrush', { size: 9, flow: 0.22, hardness: 0.04, spacing: 0.05 }),
  preset('detail', 'Detail', { size: 0.9, flow: 1, hardness: 1, spacing: 0.08, pressureFlow: false }),
  preset('chalk', 'Chalk', { size: 4, flow: 0.55, hardness: 0.72, tip: 'chalk', spacing: 0.16, pressureFlow: false }),
  preset('spray', 'Spray', { size: 6, flow: 0.5, hardness: 0.4, tip: 'spray', spacing: 0.28, scatter: 0.35 }),
  preset('ring', 'Ring', { size: 5, flow: 0.8, hardness: 0.8, tip: 'ring', spacing: 0.12 }),
  preset('square', 'Square', { size: 3, flow: 0.9, hardness: 0.95, tip: 'square', spacing: 0.1, angle: 45, roundness: 0.6 }),
];

/** The brush's shape fields, from the store's paint slice (or any object that has them). */
export const shapeOf = (p: BrushShape): BrushShape => ({
  size: p.size, flow: p.flow, hardness: p.hardness, tip: p.tip, alpha: p.alpha,
  angle: p.angle ?? 0, roundness: p.roundness ?? 1, scatter: p.scatter ?? 0, sizeJitter: p.sizeJitter ?? 0, flowJitter: p.flowJitter ?? 0,
  spacing: p.spacing, pressureSize: p.pressureSize !== false, pressureFlow: p.pressureFlow !== false,
});

/** Whether two brushes paint alike (the modal highlights the preset the live brush matches). */
export function shapeEquals(a: BrushShape, b: BrushShape) {
  return a.tip === b.tip && (a.alpha ?? '') === (b.alpha ?? '') && a.pressureSize === b.pressureSize && a.pressureFlow === b.pressureFlow
    && (a.angle ?? 0) === (b.angle ?? 0) && Math.abs((a.roundness ?? 1) - (b.roundness ?? 1)) < 0.005
    && Math.abs((a.scatter ?? 0) - (b.scatter ?? 0)) < 0.005 && Math.abs((a.sizeJitter ?? 0) - (b.sizeJitter ?? 0)) < 0.005
    && Math.abs((a.flowJitter ?? 0) - (b.flowJitter ?? 0)) < 0.005
    && Math.abs(a.size - b.size) < 0.051 && Math.abs(a.flow - b.flow) < 0.005
    && Math.abs(a.hardness - b.hardness) < 0.005 && Math.abs(a.spacing - b.spacing) < 0.005;
}
/** The preset the live brush is right now, or undefined for a custom one. */
export const findBrushPreset = (shape: BrushShape, customs: BrushPreset[] = []) => [...BUILTIN_BRUSHES, ...customs].find((b) => shapeEquals(b, shape));
/** The dabs of a straight stroke: one every `2 × radius × spacing`, never closer than 1% of the radius. A project
 *  saved before spacing existed restores a paint slice without it: that must fall back to the default, not NaN (which
 *  made a drag place no dabs at all). */
export const spacingStep = (radius: number, spacing?: number) => {
  const s = Number.isFinite(spacing) ? Math.min(1.5, Math.max(0.01, spacing as number)) : 0.125;
  return Math.max(radius * 0.01, radius * 2 * s);
};

const rgba = (hex: string, a: number) => {
  const h = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? 'ffffff';
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
};

/** One dab on a 2D canvas, drawn from the same fields the paint engine uses (the world-space grain is left out: a
 *  preview has no model). Used by the Brush Settings preview, the preset tiles and the options bar's chip. */
export function drawDab(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, s: BrushShape, color: string, alpha = 1) {
  if (r <= 0 || alpha <= 0) return;
  const hard = Math.min(0.99, Math.max(0, s.hardness));
  const ang = ((s.angle ?? 0) * Math.PI) / 180, round = Math.max(0.05, Math.min(1, s.roundness ?? 1));
  ctx.save();
  if (ang !== 0 || round !== 1) { ctx.translate(x, y); ctx.rotate(ang); ctx.scale(1, round); x = 0; y = 0; }
  ctx.globalAlpha = Math.min(1, alpha);
  if (s.tip === 'square') {
    if (hard > 0.85) { ctx.fillStyle = rgba(color, 1); ctx.fillRect(x - r, y - r, r * 2, r * 2); }
    else {
      const g = ctx.createRadialGradient(x, y, r * hard, x, y, r * 1.45);
      g.addColorStop(0, rgba(color, 1)); g.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r * 1.1, 0, Math.PI * 2); ctx.fill();
    }
  } else if (s.tip === 'ring') {
    ctx.strokeStyle = rgba(color, 1); ctx.lineWidth = Math.max(1, r * 0.3);
    ctx.beginPath(); ctx.arc(x, y, r * 0.78, 0, Math.PI * 2); ctx.stroke();
  } else if (s.tip === 'chalk' || s.tip === 'spray') {
    const n = s.tip === 'spray' ? 16 : 26;
    for (let i = 0; i < n; i++) {
      const a = i * 2.399963, d = Math.sqrt((i + 0.5) / n) * r * 0.95, sz = s.tip === 'spray' ? Math.max(0.6, r * 0.055) : Math.max(0.5, r * 0.1);
      ctx.globalAlpha = Math.min(1, alpha) * (s.tip === 'spray' ? 0.75 : 0.3 + 0.55 * (((i * 73) % 17) / 17));
      ctx.fillStyle = rgba(color, 1);
      ctx.beginPath(); ctx.arc(x + Math.cos(a) * d, y + Math.sin(a) * d, sz, 0, Math.PI * 2); ctx.fill();
    }
  } else {
    const g = ctx.createRadialGradient(x, y, r * Math.min(hard, 0.98), x, y, r);
    g.addColorStop(0, rgba(color, 1)); g.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

/** A brush's dab at the middle of a small canvas (preset tiles, the options bar's chip). */
export function drawBrushIcon(canvas: HTMLCanvasElement, s: BrushShape, color: string) {
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1), w = canvas.clientWidth || 36, h = canvas.clientHeight || 28;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  drawDab(ctx, w / 2, h / 2, Math.min(w, h) * 0.34, s, color, 1);
}

/** A short stroke through the whole brush, for the modal's preview: pressure eases in and out, so the pressure
 *  switches show what they do, and the dabs sit at the chosen spacing. */
export function drawBrushPreview(canvas: HTMLCanvasElement, s: BrushShape, color: string) {
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1), w = canvas.clientWidth || 420, h = canvas.clientHeight || 76;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const base = Math.min(h * 0.3, 7 + Math.log2(Math.max(1, s.size) + 1) * 2.6);
  // a 1% spacing would be thousands of dabs across the strip: the preview shows the look, not the exact count
  const x0 = base + 6, x1 = w - base - 6, n = Math.max(2, Math.min(600, Math.ceil((x1 - x0) / Math.max(1.5, spacingStep(base, s.spacing) * 0.55))));
  for (let i = 0; i <= n; i++) {
    const t = i / n, x = x0 + (x1 - x0) * t, y = h / 2 + Math.sin(t * Math.PI * 2.1) * h * 0.2;
    const press = 0.25 + 0.75 * Math.sin(Math.PI * t);
    const r = s.pressureSize ? base * (0.3 + 0.7 * press) : base;
    const a = (s.pressureFlow ? 0.35 + 0.65 * press : 1) * s.flow;
    drawDab(ctx, x, y, r, s, color, a);
  }
}
