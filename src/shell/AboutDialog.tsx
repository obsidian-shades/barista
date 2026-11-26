// Help's dialogs, one frame: About (what Barista is and where its borrowed assets come from — the brush alphas are
// SubCraft's CC0 starter pack, 80 stamps, resized and indexed under public/assets/brushes, credits beside them), the
// keyboard shortcut sheet (? or F1: the workspace you are in first), and Preferences.
import type { ReactNode } from 'react';
import { closeAbout, setAskOnOpen, setAutosaveMin, setOpenOpts, setTriangulate, sizeLabel, TEXTURE_RESOLUTIONS, useApp, type Workspace } from '../store';

type Keys = [string, string][];
const EVERYWHERE: Keys = [
  ['Ctrl+O', 'Open model'], ['Ctrl+S · Ctrl+Shift+S', 'Save · Save as'], ['Ctrl+Shift+E', 'Export'], ['Ctrl+Z · Ctrl+Shift+Z', 'Undo · Redo'],
  ['Z', 'Display pie (hold and let go toward an item)'], ['F2', 'Rename the part'], ['? · F1', 'This sheet'],
];
const VIEW: Keys = [
  ['Middle drag', 'Orbit (Alt: snap to 15°)'], ['Shift+middle drag', 'Pan'], ['Wheel', 'Zoom toward the pointer'], ['Home · Space', 'Frame all'],
  ['Numpad .', 'Frame the selection'], ['Numpad 1 · 3 · 7', 'Front · Right · Top (Ctrl: the other side)'], ['Numpad 4 6 8 2', 'Orbit a step'],
];
const SELECT: Keys = [
  ['A · Alt+A · Ctrl+I', 'All · None · Invert'], ['Ctrl+L', 'Linked'], ['Alt+click', 'Edge loop'], ['B', 'Box select'], ['Shift · Ctrl+click', 'Add · Take away'],
];
const SHEETS: Record<Workspace, [string, Keys]> = {
  doc: ['Poly Doc', [
    ['1 2 3 4', 'Vertex · Edge · Face · Part'], ...SELECT, ['Right click', 'What is wrong with this face, and its cures'],
    ['G', 'Move (X / Y / Z lock an axis)'], ['K', 'Knife (Enter cuts, Backspace a point back)'], ['J', 'Connect'], ['M', 'Merge'],
    ['Ctrl+X', 'Dissolve'], ['Alt+J', 'Tris to Quads'], ['Ctrl+R', 'Loop Cut'], ['Shift+N · Alt+N', 'Recalculate Outside · Flip'],
  ]],
  uv: ['UV Magician', [
    ['1 2 3 4', 'Vertex · Edge · Face · Island'], ...SELECT, ['L', 'Linked under the pointer'], ['C · V', 'Cut (seam) · Stitch'],
    ['Right click · Q', 'Selection menu · pie'], ['G · R · S', 'Move · Rotate · Scale in UV (X / Y, typed values, Ctrl snaps)'],
    ['P · Alt+P', 'Pin · Unpin'], ['U', 'Unwrap the selection'], ['F · Shift+F', 'Flip left–right · up–down'], ['[ · ]', 'Scale the selection'],
    ['Ctrl+Enter', 'Auto unwrap (start over)'], ['Ctrl+P', 'Pack islands'],
  ]],
  paint: ['Van Gogh', [
    ['M · L · W', 'Marquee · Lasso · Select Faces'], ['B · E · G · I', 'Brush · Eraser · Bucket · Eyedropper'], ['D · Ctrl+M', 'Decal · Mirror a decal'],
    ['1 2 3 4 5', 'Select by Face · Surface · Island · Material · Part'], ['[ · ]', 'Brush size'], ['F5', 'Brush menu'],
    ['Alt+click', 'Pick a colour (Brush, Bucket)'], ['Ctrl+click', 'Pick the part'], ['Shift · Alt', 'Add to · Take from the selection'],
    ['Ctrl+A · Ctrl+D · Ctrl+Shift+I', 'Select all · Deselect · Invert'], ['Ctrl+Shift+= · −', 'Grow · Shrink the selection'],
    ['Alt+Backspace · Delete', 'Fill · Clear the selection'], ['Ctrl+Shift+N · Ctrl+J', 'New layer · Duplicate'], ['Ctrl+[ · Ctrl+]', 'Move the layer down · up'],
    ['Arrows · , . · [ ]', 'Decal: nudge · turn · size'], ['Shift+right drag', 'Turn the light'],
  ]],
  rig: ['Geppetto', [
    ['Shift+A', 'Auto-rig'], ['A', 'Add a bone to the part'], ['V · B', 'Select · Draw bones'], ['Tab', 'Edit / Pose'], ['G · R', 'Move · Rotate gizmo'],
    ['C', 'Connected to its parent'], ['F · T · P', 'Follow · Aim · Piston, then click the target'], ['Esc', 'End the chain'],
  ]],
  render: ['Da Vinci', [['Space', 'Frame the model']]],
};

const Sheet = ({ title, keys }: { title: string; keys: Keys }) => (
  <>
    <div className="caps">{title}</div>
    <dl className="keys">{keys.map(([k, what]) => <div key={k + what}><dt>{k}</dt><dd>{what}</dd></div>)}</dl>
  </>
);

function Frame({ title, hint, foot, children }: { title: string; hint: string; foot: string; children: ReactNode }) {
  return (
    <div className="about-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) closeAbout(); }}>
      <div className="about-dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <header className="about-head">
          <div><h2 id="about-title">{title}</h2><span className="hint">{hint}</span></div>
          <button className="exp-close" aria-label="Close" title="Close (Esc)" onClick={closeAbout}>×</button>
        </header>
        <div className="about-body">{children}</div>
        <footer className="about-foot">
          <span className="hint">{foot}</span>
          <button className="primary" onClick={closeAbout}>Close</button>
        </footer>
      </div>
    </div>
  );
}

function Prefs() {
  const auto = useApp((s) => s.autosaveMin), ask = useApp((s) => s.askOnOpen), o = useApp((s) => s.openOpts), tri = useApp((s) => s.triangulate);
  return (
    <Frame title="Preferences" hint="Kept on this computer" foot="Changes apply at once">
      <div className="settings">
        <label title="How often unsaved work is written to the autosave folder (File › Recover autosave…), never into the project's own file">Autosave
          <select value={auto} onChange={(e) => setAutosaveMin(+e.target.value)}>
            <option value={0}>Off</option>
            {[1, 2, 5, 10].map((m) => <option key={m} value={m}>Every {m} min</option>)}
          </select>
        </label>
        <label title="The size Van Gogh paints at for a newly opened model (the Open model dialog starts from it)">Paint resolution
          <select value={o.resolution} onChange={(e) => setOpenOpts({ resolution: +e.target.value })}>
            {TEXTURE_RESOLUTIONS.filter((n) => n >= 256).map((n) => <option key={n} value={n}>{sizeLabel(n)} — {n}×{n}</option>)}
          </select>
        </label>
        <label title="Where a newly opened model lands">Open models in
          <select value={o.workspace} onChange={(e) => setOpenOpts({ workspace: e.target.value as Workspace })}>
            {(['doc', 'uv', 'paint', 'rig'] as Workspace[]).map((w) => <option key={w} value={w}>{SHEETS[w][0]}</option>)}
          </select>
        </label>
        <label className="toggle"><input type="checkbox" checked={ask} onChange={(e) => setAskOnOpen(e.target.checked)} />Ask how to open each model</label>
        <label className="toggle"><input type="checkbox" checked={tri} onChange={(e) => setTriangulate(e.target.checked)} />Triangulate on export (for baking)</label>
      </div>
    </Frame>
  );
}

export function AboutDialog() {
  const open = useApp((s) => s.aboutOpen), workspace = useApp((s) => s.workspace);
  if (!open) return null;
  if (open === 'prefs') return <Prefs />;
  if (open === 'keys') {
    const rest = (Object.keys(SHEETS) as Workspace[]).filter((w) => w !== workspace && w !== 'render');
    return (
      <Frame title="Keyboard shortcuts" hint={`${SHEETS[workspace][0]} first, then the rest`} foot="Every button's tooltip names its key">
        <Sheet title={SHEETS[workspace][0]} keys={SHEETS[workspace][1]} />
        <Sheet title="Everywhere" keys={EVERYWHERE} />
        <Sheet title="3D view" keys={VIEW} />
        {rest.map((w) => <Sheet key={w} title={SHEETS[w][0]} keys={SHEETS[w][1]} />)}
      </Frame>
    );
  }
  return (
    <Frame title="About Barista" hint="Poly Doc · UV Magician · Van Gogh · Geppetto · Da Vinci — the Espresso pipeline's asset toolset" foot={`Barista ${__VERSION__}`}>
      <div className="caps">Credits</div>
      <ul>
        <li>
          <b>Brush alphas (80)</b> — SubCraft's starter pack, supplied by Aalzard, dedicated to the public domain under
          <b> CC0 1.0</b>. Resized to 512 px and indexed in <code>public/assets/brushes</code>; the pack's own
          <code> CREDITS-CC0.txt</code> sits beside them.
        </li>
        <li><b>DECALmachine reliefs</b> — imported for personal use; that pack is not redistributable.</li>
      </ul>
      <p className="hint">
        CC0 places the alphas in the public domain: use, modify and redistribute them freely, commercially included,
        with no attribution required. This dialog is a courtesy, not a condition.
      </p>
    </Frame>
  );
}
