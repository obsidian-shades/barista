// The brush picker, laid out like Photoshop's: the tip preview and Size / Hardness on top, a search field, then a
// collapsible list of brushes whose rows are strokes (not a grid) — General Brushes (the procedural presets), Alpha
// Stamps (the 80 CC0 images) and the user's saved brushes. The gear folds out flow, spacing, pressure, saving and the
// credits. It is a popover under the options bar's chip (or F5), not a window; a click outside dismisses it and still
// paints, and picking a brush leaves it open.
import { useEffect, useMemo, useRef, useState } from 'react';
import { BUILTIN_BRUSHES, alphaBrushes, drawDab, shapeEquals, shapeOf, type BrushPreset, type BrushShape } from '../brush';
import { alphaThumbUrl, type AlphaInfo } from '../brushAlphas';
import { applyBrushPreset, closeBrush, deleteBrushPreset, loadAlphaList, saveBrushPreset, setPaint, useApp } from '../store';

const ICON_INK = '#e6e2da';
const imgCache = new Map<string, { img: HTMLImageElement; done: boolean; wait: (() => void)[] }>();
/** A cached image and a callback for when it decodes; several canvases (a row and the tip preview) can wait on one. */
function cachedImage(url: string, then: () => void) {
  let entry = imgCache.get(url);
  if (!entry) {
    const img = new Image();
    const made = { img, done: false, wait: [] as (() => void)[] };
    img.onload = () => { made.done = true; for (const f of made.wait.splice(0)) f(); };
    img.onerror = () => made.wait.length = 0;
    img.src = url;
    imgCache.set(url, made);
    entry = made;
  }
  if (entry.done && entry.img.naturalWidth > 0) return entry.img;
  entry.wait.push(then);
  return null;
}

/** A brush's stroke across a row: its stamp laid along the same wave Photoshop uses, so the list reads as brushes. */
function drawStroke(ctx: CanvasRenderingContext2D, w: number, h: number, s: BrushShape, img: HTMLImageElement | null) {
  const base = Math.max(4, Math.min(h * 0.36, 6 + Math.log2(Math.max(1, s.size) + 1) * 2.2));
  const x0 = base + 4, x1 = w - base - 4;
  const step = Math.max(2, base * 2 * Math.max(0.02, Math.min(1.5, s.spacing)) * 0.5);
  const n = Math.max(8, Math.min(120, Math.ceil((x1 - x0) / step)));
  const ang = ((s.angle ?? 0) * Math.PI) / 180, round = Math.max(0.05, Math.min(1, s.roundness ?? 1));
  for (let i = 0; i <= n; i++) {
    const t = i / n, x = x0 + (x1 - x0) * t, y = h / 2 + Math.sin(t * Math.PI * 2.1) * h * 0.18;
    const press = s.pressureSize ? 0.45 + 0.55 * Math.sin(Math.PI * t) : 1;
    const r = base * press;
    const a = Math.min(1, (s.pressureFlow ? 0.4 + 0.6 * Math.sin(Math.PI * t) : 1) * Math.max(0.15, s.flow));
    if (img) {
      ctx.save(); ctx.translate(x, y); ctx.rotate(ang); ctx.scale(1, round); ctx.globalAlpha = a;
      ctx.drawImage(img, -r, -r, r * 2, r * 2); ctx.restore();
    } else drawDab(ctx, x, y, r, s, ICON_INK, a);
  }
  ctx.globalAlpha = 1;
}

/** One row's stroke: redraws itself when a lazily loaded stamp arrives. */
function RowStroke({ shape, alpha }: { shape: BrushShape; alpha?: AlphaInfo }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1), w = c.clientWidth || 240, h = c.clientHeight || 30;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const paint = (img: HTMLImageElement | null) => { ctx.clearRect(0, 0, w, h); drawStroke(ctx, w, h, shape, img); };
    paint(null);
    if (alpha) { const img = cachedImage(alphaThumbUrl(alpha), () => paint(cachedImage(alphaThumbUrl(alpha), () => undefined))); if (img) paint(img); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape.tip, shape.alpha, shape.size, shape.hardness, shape.flow, shape.spacing, shape.pressureSize, shape.pressureFlow, alpha?.id]);
  return <canvas ref={ref} className="bstroke" aria-hidden="true" />;
}

/** The tip preview: Photoshop's little framed square, with the crosshair and the stamp itself. */
function TipPreview({ shape, alpha }: { shape: BrushShape; alpha?: AlphaInfo }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1), w = c.clientWidth || 66, h = c.clientHeight || 66;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const paint = (img: HTMLImageElement | null) => {
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#5a5a5c'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(w / 2 + 0.5, 4); ctx.lineTo(w / 2 + 0.5, h - 4); ctx.moveTo(4, h / 2 + 0.5); ctx.lineTo(w - 4, h / 2 + 0.5); ctx.stroke();
      ctx.strokeStyle = '#3d3d40'; ctx.beginPath(); ctx.arc(w / 2, h / 2, Math.min(w, h) * 0.36, 0, Math.PI * 2); ctx.stroke();
      if (img) ctx.drawImage(img, w / 2 - 24, h / 2 - 24, 48, 48);
      else drawDab(ctx, w / 2, h / 2, Math.min(w, h) * 0.3, shape, ICON_INK, 1);
    };
    paint(null);
    if (alpha) { const img = cachedImage(alphaThumbUrl(alpha), () => paint(cachedImage(alphaThumbUrl(alpha), () => undefined))); if (img) paint(img); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape.tip, shape.alpha, shape.size, shape.hardness, alpha?.id]);
  return <canvas ref={ref} className="btip" aria-label="Brush tip" />;
}

export function BrushMenu() {
  const open = useApp((s) => s.brushOpen), anchor = useApp((s) => s.brushAnchor), p = useApp((s) => s.paint);
  const customs = useApp((s) => s.brushPresets), alphas = useApp((s) => s.alphas);
  const [q, setQ] = useState(''), [name, setName] = useState('');
  const [more, setMore] = useState(false);
  const [fold, setFold] = useState({ general: true, alpha: false, mine: true });
  const ref = useRef<HTMLDivElement>(null);
  const shape: BrushShape = shapeOf(p);
  const alphaList = useMemo(() => alphaBrushes(alphas), [alphas]);
  const all = useMemo(() => [...BUILTIN_BRUSHES, ...alphaList, ...customs], [alphaList, customs]);
  const active = all.find((b) => shapeEquals(b, shape));
  const currentAlpha = p.alpha ? alphas.find((a) => a.id === p.alpha) : undefined;

  useEffect(() => { if (open) void loadAlphaList(); }, [open]);
  useEffect(() => {
    if (!open) return;
    const on = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || t.closest('.brushchip')) return;
      // bubble, no stop: the click that dismisses the menu also starts the stroke, so the first drag after picking
      // a brush is not swallowed
      closeBrush();
    };
    addEventListener('pointerdown', on);
    return () => removeEventListener('pointerdown', on);
  }, [open]);
  if (!open) return null;

  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const left = Math.min(Math.max(8, (anchor?.x ?? 240) - 4), vw - 312);
  const top = Math.min(Math.max(40, (anchor?.y ?? 80) + 6), (typeof window === 'undefined' ? 800 : window.innerHeight) - 180);
  const matches = (b: BrushPreset) => !q.trim() || b.name.toLowerCase().includes(q.trim().toLowerCase());
  const info = (b: BrushPreset) => (b.alpha ? alphas.find((a) => a.id === b.alpha) : undefined);
  const row = (b: BrushPreset) => (
    <div key={b.id} className={`brow${active?.id === b.id ? ' on' : ''}`}>
      <button className="bpick" onClick={() => applyBrushPreset(b)} title={b.name} aria-pressed={active?.id === b.id}>
        <RowStroke shape={b} alpha={info(b)} />
        <span>{b.name}</span>
      </button>
      {b.builtin ? null : <button className="bdel" onClick={() => deleteBrushPreset(b.id)} title={`Delete ${b.name}`} aria-label={`Delete ${b.name}`}>×</button>}
    </div>
  );
  const section = (key: keyof typeof fold, title: string, list: BrushPreset[]) => {
    const shown = list.filter(matches);
    if (!shown.length) return null;
    const expanded = fold[key] || !!q.trim();
    return (
      <div className="bfolder" key={key}>
        <button className="bhead" onClick={() => setFold((f) => ({ ...f, [key]: !f[key] }))} aria-expanded={expanded}>
          <span className="tri">{expanded ? '▾' : '▸'}</span>{title}<span className="bcount">{list.length}</span>
        </button>
        {expanded && shown.map(row)}
      </div>
    );
  };

  return (
    <div className="bmenu" ref={ref} style={{ left, top }} role="dialog" aria-label="Brushes">
      <header className="bmenu-head">
        <b>Brushes</b>
        <button className={`bgear${more ? ' on' : ''}`} title="More brush options: flow, spacing, pressure, saving" aria-pressed={more} onClick={() => setMore(!more)}>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4"><circle cx="10" cy="10" r="3" /><path d="M10 2v3M10 15v3M2 10h3M15 10h3M4.5 4.5l2 2M13.5 13.5l2 2M15.5 4.5l-2 2M6.5 13.5l-2 2" /></svg>
        </button>
        <button className="bicon" title="Close (Esc)" aria-label="Close" onClick={closeBrush}>×</button>
      </header>
      <div className="btop">
        <TipPreview shape={shape} alpha={currentAlpha} />
        <div className="bctl">
          <label className="bnum">Size
            <input type="number" min={0.2} max={20} step={0.1} value={p.size}
              onChange={(e) => { const v = +e.target.value; if (Number.isFinite(v)) setPaint({ size: Math.min(20, Math.max(0.2, v)) }); }} />
            <span>%</span>
          </label>
          <label className="bslide">Hardness
            <input type="range" min={0} max={1} step={0.01} value={p.hardness} onChange={(e) => setPaint({ hardness: +e.target.value })} />
            <span className="num">{Math.round(p.hardness * 100)}%</span>
          </label>
        </div>
      </div>
      <div className="bsearch"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search Brushes" aria-label="Search brushes" /></div>
      <div className="blist">
        {section('general', 'General Brushes', BUILTIN_BRUSHES)}
        {section('alpha', 'Alpha Stamps · CC0', alphaList)}
        {customs.length > 0 && section('mine', 'My Brushes', customs)}
        {!all.some(matches) && <p className="bempty">No brush matches “{q}”.</p>}
      </div>
      {more && (
        <div className="bmore">
          <label className="bslide">Flow
            <input type="range" min={0.02} max={1} step={0.01} value={p.flow} onChange={(e) => setPaint({ flow: +e.target.value })} />
            <span className="num">{Math.round(p.flow * 100)}%</span>
          </label>
          <label className="bslide">Spacing
            <input type="range" min={1} max={150} step={1} value={p.spacing * 100} onChange={(e) => setPaint({ spacing: +e.target.value / 100 })} />
            <span className="num">{Math.round(p.spacing * 100)}%</span>
          </label>
          <label className="bslide">Angle
            <input type="range" min={-180} max={180} step={1} value={p.tipAngle} onChange={(e) => setPaint({ tipAngle: +e.target.value })} />
            <span className="num">{Math.round(p.tipAngle)}°</span>
          </label>
          <label className="bslide">Round
            <input type="range" min={5} max={100} step={1} value={p.roundness * 100} onChange={(e) => setPaint({ roundness: +e.target.value / 100 })} />
            <span className="num">{Math.round(p.roundness * 100)}%</span>
          </label>
          <label className="bslide">Scatter
            <input type="range" min={0} max={100} step={1} value={p.scatter * 100} onChange={(e) => setPaint({ scatter: +e.target.value / 100 })} />
            <span className="num">{Math.round(p.scatter * 100)}%</span>
          </label>
          <label className="bslide">Size jit.
            <input type="range" min={0} max={100} step={1} value={p.sizeJitter * 100} onChange={(e) => setPaint({ sizeJitter: +e.target.value / 100 })} />
            <span className="num">{Math.round(p.sizeJitter * 100)}%</span>
          </label>
          <label className="bslide">Flow jit.
            <input type="range" min={0} max={100} step={1} value={p.flowJitter * 100} onChange={(e) => setPaint({ flowJitter: +e.target.value / 100 })} />
            <span className="num">{Math.round(p.flowJitter * 100)}%</span>
          </label>
          <div className="bchecks">
            <label className="bcheck"><input type="checkbox" checked={p.pressureSize} onChange={(e) => setPaint({ pressureSize: e.target.checked })} />Pressure size</label>
            <label className="bcheck"><input type="checkbox" checked={p.pressureFlow} onChange={(e) => setPaint({ pressureFlow: e.target.checked })} />Pressure flow</label>
            <label className="bcheck" title="Paint the same dab in N places, turned about the model's middle axis">Radial
              <select value={p.radial} onChange={(e) => setPaint({ radial: +e.target.value })}>
                {[1, 2, 3, 4, 6, 8, 12, 16].map((n) => <option key={n} value={n}>{n === 1 ? 'Off' : n}</option>)}
              </select>
            </label>
            <label className="bcheck" title="Which axis the radial copies turn about">Axis
              <select value={p.radialAxis} onChange={(e) => setPaint({ radialAxis: +e.target.value })}>
                <option value={0}>X</option><option value={1}>Y</option><option value={2}>Z</option>
              </select>
            </label>
          </div>
          <div className="bsave">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Save current as…" maxLength={40}
              onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) { saveBrushPreset(name); setName(''); } }} />
            <button disabled={!name.trim()} onClick={() => { saveBrushPreset(name); setName(''); }}>Save</button>
          </div>
        </div>
      )}
      <footer className="bfoot">
        <span className="bcount">{all.length} brushes</span>
      </footer>
    </div>
  );
}
