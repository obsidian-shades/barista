import * as P from './paint.ts';
import * as G from './gpucomp.ts';
import * as T3 from 'three';
// Open /src/gpucomp.check.html on the dev server with a real GPU (not the software-GL pane): every blend mode and a set
// of mask levels, the GPU shader against the CPU composite within one byte. The title ends "ok" or "FAIL"; the body holds
// the per-case differences. window.__compcheck(size) runs it again.
window.__compcheck = (S = 256) => {
  const r = window.__r ??= new T3.WebGLRenderer();
  const pos = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0];
  const flat = (v) => { const p = new Uint8ClampedArray(S * S * 4); for (let i = 0; i < S * S; i++) p.set([v, v, v, 255], i * 4); return p; };
  const run = (gpu, mode, fx) => {
    G.setCompRenderer(gpu ? r : null);
    const s = P.setOf(new Float32Array(pos), S);
    s.layers = [
      { ...P.newLayer(1), px: { color: flat(128) } },
      { ...P.newLayer(2), px: { color: flat(64) }, blend: { color: mode }, ...(fx ? { mask: new Uint8Array(S * S).fill(128), maskFx: fx } : {}) },
    ];
    P.composite(s);
    return { data: s.color.image.data, used: G.gpuUsed };
  };
  const rows = [];
  let used = false;
  const compare = (name, gr, cr) => {
    used = used || gr.used;
    let max = 0;
    for (let i = 0; i < gr.data.length; i += 4) max = Math.max(max, Math.abs(gr.data[i] - cr.data[i]));
    rows.push({ case: name, max });
  };
  for (const { id } of P.BLEND_MODES) compare(id, run(true, id), run(false, id));
  for (const fx of [{ white: 0.5 }, { black: 0.25, white: 0.9 }, { gamma: 2.2 }, { invert: true }, { white: 0.4, gamma: 0.7, invert: true }]) {
    compare('mask ' + JSON.stringify(fx), run(true, 'normal', fx), run(false, 'normal', fx));
  }
  G.setCompRenderer(null);
  const bad = rows.filter((x) => x.max > 1);
  document.body.textContent = JSON.stringify({ gpu: used, rows }, null, 1);
  document.title = `gpucomp ${bad.length ? 'FAIL ' + bad.map((b) => b.case).join(', ') : 'ok'}`;
};
window.__compcheck();
