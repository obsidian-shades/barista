// File › Export: one dialog for everything the editor writes. Textures go through the engine (full-size render into a
// folder it asks for); a model-only export downloads from the browser. The preset cards say exactly what each
// destination writes, because the labels alone ("Unreal (DX normal, ORM)") don't: engine/src/texture/mod.rs is the
// source of truth, mirrored in src/exporting.ts.
import { EXPORT_TARGETS, targetInfo } from '../exporting';
import { setIfAny } from '../paint';
import {
  closeExport, exportTarget, runExport, scopeIndices, setExportKind, setExportModel, setExportMaps, setExportPadding, setExportScope, setExportSize, setExportTarget, setTriangulate, setExportShowcase,
  useApp, type ExportModel, type ExportScope,
  sizeLabel,
} from '../store';

const SCOPES: [ExportScope, string][] = [['visible', 'Visible parts'], ['selected', 'Selected parts'], ['all', 'All parts']];
const SIZES = [1024, 2048, 4096, 8192, 16384];
const PAD = [4, 8, 16, 32, 64, 128];

export function ExportDialog() {
  const open = useApp((s) => s.exportOpen), kind = useApp((s) => s.exportKind), model = useApp((s) => s.exportModel);
  const scope = useApp((s) => s.exportScope), size = useApp((s) => s.exportSize), padding = useApp((s) => s.exportPadding);
  const target = useApp(exportTarget), tri = useApp((s) => s.triangulate), showcase = useApp((s) => s.exportShowcase);
  const mapSel = useApp((s) => s.exportMaps[target]);
  const parts = useApp((s) => s.parts);
  useApp((s) => s.layerSel); useApp((s) => s.activePart); // scopeIndices reads them
  const src = useApp((s) => s.source), res = useApp((s) => s.textureResolution), has = useApp((s) => !!s.result), busy = useApp((s) => !!s.busy);
  const unit = useApp((s) => s.unit);
  useApp((s) => s.paintRev); // making a texture set changes how many parts the engine will render

  if (!open) return null;

  const info = targetInfo(target);
  const idx = scopeIndices(scope), count = idx.length, textured = idx.filter((i) => setIfAny(parts[i].soup)).length;
  // what the sets in scope really hold: a map no set has a channel for is not written, and a set nobody painted is a plain one
  const sets = idx.flatMap((i) => setIfAny(parts[i].soup) ?? []);
  const WHEN: Record<string, string> = { Emissive: 'emissive', User: 'user', Roughness: 'rough', Metallic: 'metal', Height: 'height' };
  const missing = (m: { when?: string }) => !!m.when && !sets.some((t) => (t.channels as string[]).includes(WHEN[m.when!]));
  const bare = sets.filter((t) => t.layers.every((l) => !Object.keys(l.px).length && !l.fill && !l.decal && !l.gen && !l.bevel)).length;
  const base = (src ?? 'mesh').replace(/\.[^.]+$/, '');
  // per-map selection: a .glb / Blender-ready material names every map, so those always write the full set
  const lockedMaps = target === 'blender' || target === 'gltf';
  const fileOf = (m: { file: string }) => m.file.replace(/\.png$/, '');
  const chosenMaps = lockedMaps ? info.maps : info.maps.filter((m) => !mapSel || mapSel.includes(fileOf(m)));
  const toggleMap = (file: string, on: boolean) => {
    const cur = new Set(chosenMaps.map(fileOf));
    if (on) cur.add(file); else cur.delete(file);
    setExportMaps(info.maps.map(fileOf).filter((f) => cur.has(f)));
  };
  const autoPad = Math.max(4, Math.round(size / 64));
  const out = () => { closeExport(); runExport(); };
  // the Model tab's glTF of painted parts goes through the engine like a texture export: the maps inside it
  const glbTex = kind === 'model' && model === 'glb' && textured > 0, viaEngine = kind === 'textures' || glbTex;
  const sizeField = (
    <label>Resolution
      <select value={size} onChange={(e) => setExportSize(+e.target.value)} aria-label="Texture resolution">
        {SIZES.map((n) => <option key={n} value={n}>{sizeLabel(n)} — {n}×{n}</option>)}
      </select>
    </label>
  );
  const partsField = (
    <label>Parts
      <select value={scope} onChange={(e) => setExportScope(e.target.value as ExportScope)} aria-label="Which parts">
        {SCOPES.map(([v, label]) => <option key={v} value={v}>{label} ({scopeIndices(v).length})</option>)}
      </select>
    </label>
  );
  const triToggle = (
    <label className="toggle" title="Write the polygons as triangles. Do it before baking normal maps: a baker and a game engine may split a non-planar quad differently.">
      <input type="checkbox" checked={tri} onChange={(e) => setTriangulate(e.target.checked)} />Triangulate polygons on export (for baking)
    </label>
  );

  return (
    <div className="exp-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) closeExport(); }}>
      <div className="exp-dialog" role="dialog" aria-modal="true" aria-labelledby="exp-title">
        <header className="exp-head">
          <div>
            <h2 id="exp-title">Export</h2>
            <span className="hint">{src ?? 'Untitled'} · {parts.length} {parts.length === 1 ? 'part' : 'parts'} · {sizeLabel(res)} working paint</span>
          </div>
          <button className="exp-close" aria-label="Close" title="Close (Esc)" onClick={closeExport}>×</button>
        </header>
        <div className="exp-tabs" role="tablist" aria-label="What to export">
          <button role="tab" aria-selected={kind === 'textures'} onClick={() => setExportKind('textures')}>Textures</button>
          <button role="tab" aria-selected={kind === 'model'} onClick={() => setExportKind('model')}>Model</button>
        </div>

        {kind === 'textures' ? (
          <div className="exp-body">
            <div className="exp-presets" role="radiogroup" aria-label="Texture destination">
              {EXPORT_TARGETS.map((t) => (
                <button key={t.id} role="radio" aria-checked={target === t.id} className="exp-preset" onClick={() => setExportTarget(t.id)}>
                  <span className="exp-preset-head"><b>{t.label}</b><span className="target">{t.target}</span></span>
                  <span className="what">{t.summary}</span>
                </button>
              ))}
            </div>
            <p className="exp-detail">{info.detail}</p>
            <div className="exp-grid">
              {sizeField}
              {partsField}
              <label title="How far painted texels are carried out past each UV island, so mipmaps don't average in the empty texture. Auto follows the texture size.">Gutter
                <select value={padding} onChange={(e) => setExportPadding(+e.target.value)} aria-label="Gutter">
                  <option value={0}>Auto ({autoPad} px)</option>
                  {PAD.map((p) => <option key={p} value={p}>{p} px</option>)}
                </select>
              </label>
            </div>
            {target === 'blender' && <label className="toggle" title="Blender (installed, or BARISTA_BLENDER) builds a self-contained .blend beside the FBX: Da Vinci's turntable, open / close to Geppetto's pose, softboxes, floor, haze, dust, the same compositor grade, Cycles on the GPU with denoising, motion blur, depth of field and a 4K MP4 output. Textures are packed into the .blend, so it can be sent as one file. Open it and Render › Render Animation.">
              <input type="checkbox" checked={showcase} onChange={(e) => setExportShowcase(e.target.checked)} />Showcase scene for rendering in Blender (Da Vinci’s turntable, Cycles, packed .blend)
            </label>}
            <div className="exp-files">
              <div className="caps">What gets written
                {!lockedMaps && info.maps.length > 1 && <span className="exp-mapbtns">
                  <button title="Write every map the preset has" onClick={() => setExportMaps(undefined)}>All</button>
                  <button title="Write none: pick the maps to keep" onClick={() => setExportMaps([])}>None</button>
                </span>}
              </div>
              <ul>
                {info.maps.map((m) => {
                  const none = missing(m), on = !none && (lockedMaps || chosenMaps.includes(m));
                  return (
                    <li key={m.file} className={on ? undefined : 'off'}>
                      {!lockedMaps && <input type="checkbox" checked={on} disabled={none} aria-label={`Write ${m.file}`} onChange={(e) => toggleMap(fileOf(m), e.target.checked)} />}
                      <span className="fn">{m.file}</span><span>{none ? `Not written: no texture set in scope has ${m.when} (Van Gogh › Channels adds it)` : `${m.holds}${m.when ? ` · for the sets that have ${m.when}` : ''}`}</span>
                    </li>
                  );
                })}
                {target === 'blender' && <li><span className="fn">{base}.fbx</span><span>One material per part, its maps linked (Diffuse, Shininess, Reflection, NormalMap)</span></li>}
                {target === 'gltf' && <li><span className="fn">{base}-textured.glb</span><span>Mesh, skin and a metal / rough material per texture set, the BaseColor, ORM and Normal maps embedded</span></li>}
                {target === 'blender' && showcase && <li><span className="fn">{base}.blend</span><span>Turntable, open / close, studio, haze, dust, grade, packed textures; Cycles (GPU, blur + DOF) — Render Animation writes render/{base}-….mp4</span></li>}
              </ul>
              <p className="hint">
                {textured} of {count} parts in scope have a texture set; the engine renders those, into a folder it asks for.
                {bare > 0 && ` ${bare} of them ${bare === 1 ? 'has' : 'have'} nothing painted yet and ${bare === 1 ? 'goes' : 'go'} out as plain base colour: hide ${bare === 1 ? 'it' : 'them'} or export Selected parts to leave ${bare === 1 ? 'it' : 'them'} out.`}
                Fills, decals and generators (AO, Edge Wear, Dirt) are drawn fresh at the export size; hand paint is scaled up
                from the {sizeLabel(res)} working resolution.
              </p>
            </div>
            {triToggle}
          </div>
        ) : (
          <div className="exp-body">
            <div className="exp-grid two">
              <div className="exp-field">Format
                <span className="seg3" role="radiogroup" aria-label="Model format">
                  {([['fbx', 'FBX'], ['glb', 'glTF (.glb)'], ['obj', 'OBJ per part (ZIP)']] as [ExportModel, string][]).map(([v, label]) =>
                    <button key={v} role="radio" aria-checked={model === v} onClick={() => setExportModel(v)}>{label}</button>)}
                </span>
              </div>
              {partsField}
              {glbTex && sizeField}
            </div>
            <p className="exp-detail">
              {model === 'fbx'
                ? 'One binary FBX with one material per part (per texture set with One atlas), its UVs and the file’s own normals. Blender and Substance Painter both read it.'
                : model === 'glb'
                  ? `One glTF binary in metres with one material per part (per texture set with One atlas), its UVs, normals and the rig. ${textured
                    ? `The ${textured} painted ${textured === 1 ? 'part is' : 'parts are'} rendered at ${sizeLabel(size)} by the engine and the maps go inside the .glb.`
                    : 'No part in scope is painted, so it carries plain grey materials.'} Triangles only: glTF has no quads.`
                  : 'A ZIP with one OBJ per part, each naming its material. OBJ stores metres and has no materials, so textures must be wired by hand.'}
            </p>
            <div className="exp-files">
              <div className="caps">What gets written</div>
              <ul>
                {glbTex ? <>
                  <li><span className="fn">{base}-textured.glb</span><span>every part in scope, BaseColor, ORM and Normal embedded</span></li>
                </> : <li><span className="fn">{model === 'obj' ? `${base}-unwrapped-obj.zip` : `${base}-unwrapped.${model}`}</span>
                  <span>{model === 'obj' ? 'one .obj per part, in scope' : 'one file, every part in scope'}</span></li>}
              </ul>
              <p className="hint">{glbTex ? 'The engine renders the maps and asks for the folder.' : 'Downloads in the browser.'} Parts that Poly Doc changed are unwrapped first. Units are written as {unit} (cm per unit).</p>
            </div>
            {triToggle}
          </div>
        )}

        <footer className="exp-foot">
          <span className="hint">{viaEngine ? 'The engine asks for the folder after Export.' : 'Downloads in the browser.'}</span>
          <button onClick={closeExport}>Cancel</button>
          <button className="primary" disabled={!has || busy || count === 0 || (kind === 'textures' && (textured === 0 || (!lockedMaps && chosenMaps.length === 0)))} onClick={out}
            title={!has ? 'Open a model first' : count === 0 ? 'Nothing in scope to export' : kind === 'textures' && textured === 0 ? 'No part in scope has a texture set to render' : !lockedMaps && chosenMaps.length === 0 ? 'No map is ticked: tick one, or All' : 'Export'}>
            {busy ? 'Busy…' : 'Export'}
          </button>
        </footer>
      </div>
    </div>
  );
}
