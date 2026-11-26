import * as M from '@radix-ui/react-menubar';
import type { ReactNode } from 'react';
import {
  clearRecent, clearSeams, clearSelection, cutSelection, deselectPaint, displayChoices, fillPaintSelection, flipSel, growPaintSelection, growGeometry, selectLinkedGeometry, selectFromBox, pickRefImage, setRefImage, invertPaintSelection, invertSelection,
  loadShape, openExport, openProject, openRecent, saveProject, selectAllPaint, setAskOnOpen, setDisplay, setTriangulate, pinSelected, unwrapSelected, pickFile, pickReplaceModel, redo, repack, rotateSel, selectAll, selectEdgeLoop, selectLinked,
  stitchSelection, undo, undoPaint, redoPaint, undoRig, redoRig, unwrap, useApp, viewOp, pointer, openAbout, openPrefs, openShortcuts, openAgent,
} from '../store';
import { EXPORT_TARGETS, targetTitle } from '../exporting';
import { Icon, Mark } from '../ui/Icon';

function Menu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <M.Menu>
      <M.Trigger className="mt">{label}</M.Trigger>
      <M.Portal>
        <M.Content className="mc" align="start" sideOffset={2}>{children}</M.Content>
      </M.Portal>
    </M.Menu>
  );
}
const Item = ({ onSelect, kbd, meta, disabled, title, children }: { onSelect: () => void; kbd?: string; meta?: string; disabled?: boolean; title?: string; children: ReactNode }) => (
  <M.Item className="mi" disabled={disabled} title={title} onSelect={() => onSelect()}>{children}{meta && <span className="item-meta">{meta}</span>}{kbd && <kbd>{kbd}</kbd>}</M.Item>
);
const Sep = () => <M.Separator className="msep" />;
/** When a recent file was opened, short: "now", "5 min", "3 h", "2 d". */
export function ago(t: number) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
}
export function MenuBar() {
  const has = useApp((s) => !!s.result), none = useApp((s) => !s.selected.length);
  const size = useApp((s) => (s.exportSize >= 1024 ? `${s.exportSize / 1024}K` : `${s.exportSize}`));
  const askOpen = useApp((s) => s.askOnOpen), hasRef = useApp((s) => !!s.refImage);
  const tri = useApp((s) => s.triangulate), workspace = useApp((s) => s.workspace), recent = useApp((s) => s.recent), shapes = useApp((s) => s.shapes);
  // subscribe to the one value the Display radio group shows, then read the same choices the Z pie and options bar use
  const display = useApp((s) => (s.workspace === 'doc' ? s.docView : s.workspace === 'paint' ? s.scene.lighting : s.workspace === 'rig' ? s.rigView : s.mode));
  const choices = displayChoices();
  const doc = workspace === 'doc', paint = workspace === 'paint';
  const canUndo = useApp((s) => s.past.length > 0 || s.partsPast.length > 0), canRedo = useApp((s) => s.future.length > 0 || s.partsFuture.length > 0);
  const rigUndo = useApp((s) => s.rigPast.length > 0), rigRedo = useApp((s) => s.rigFuture.length > 0);
  return (
    <nav className="menubar">
      <Mark size={19} />
      <span className="brandname">Barista</span>
      <M.Root className="mroot">
        <Menu label="File">
          <Item onSelect={() => void openProject()}>Open project…</Item>
          <Item onSelect={() => void pickFile()} kbd="Ctrl+O">Open model…</Item>
          <Item onSelect={pickReplaceModel}>Replace model… (keep the paint)</Item>
          <M.Sub>
            <M.SubTrigger className="mi subtrigger">Open Recent<span className="subarrow" aria-hidden="true"><Icon name="chevron" size={12} /></span></M.SubTrigger>
            <M.Portal>
              <M.SubContent className="mc submenu" sideOffset={0} alignOffset={-4}>
                {recent.length ? recent.map((r) => <Item key={r.name} onSelect={() => void openRecent(r.name)} meta={ago(r.time)}>{r.name}</Item>)
                  : <M.Item className="mi" disabled>No recent files</M.Item>}
                <Sep />
                <Item onSelect={() => void clearRecent()} disabled={!recent.length}>Clear Recent</Item>
              </M.SubContent>
            </M.Portal>
          </M.Sub>
          <Item onSelect={() => void openProject(undefined, true)}>Recover autosave…</Item>
          <Sep />
          <Item onSelect={() => void saveProject()} disabled={!has} kbd="Ctrl+S">Save project</Item>
          <Item onSelect={() => void saveProject(true)} disabled={!has} kbd="Ctrl+Shift+S">Save project as…</Item>
          <Sep />
          <M.Sub>
            <M.SubTrigger className="mi subtrigger">New from Shape<span className="subarrow" aria-hidden="true"><Icon name="chevron" size={12} /></span></M.SubTrigger>
            <M.Portal>
              <M.SubContent className="mc submenu" sideOffset={0} alignOffset={-4}>
                {shapes.length ? shapes.map((s) => <Item key={s} onSelect={() => void loadShape(s)}>{s}</Item>) : <M.Item className="mi" disabled>No test shapes</M.Item>}
              </M.SubContent>
            </M.Portal>
          </M.Sub>
          <Sep />
          <M.Sub>
            <M.SubTrigger className="mi subtrigger">Export<span className="subarrow" aria-hidden="true"><Icon name="chevron" size={12} /></span></M.SubTrigger>
            <M.Portal>
              <M.SubContent className="mc submenu" sideOffset={0} alignOffset={-4}>
                <Item onSelect={() => openExport()} kbd="Ctrl+Shift+E" title="The export dialog: textures or a model, with every setting">Export…</Item>
                <Sep />
                <Item onSelect={() => openExport({ kind: 'model', model: 'fbx' })} disabled={!has} title="One binary FBX, one material per texture set, UVs and the file's own normals: what Blender and Substance Painter read">Model › FBX (one file)…</Item>
                <Item onSelect={() => openExport({ kind: 'model', model: 'glb' })} disabled={!has} title="One glTF binary (.glb) in metres: every part in scope, a material per texture set, UVs, normals and the rig; triangles only">Model › glTF (.glb)…</Item>
                <Item onSelect={() => openExport({ kind: 'model', model: 'obj' })} disabled={!has} title="A ZIP with one OBJ per part, each naming its material; OBJ has no materials or unit (metres)">Model › OBJ per part (ZIP)…</Item>
                <Sep />
                {EXPORT_TARGETS.map((t) => <Item key={t.id} onSelect={() => openExport({ kind: 'textures', target: t.id })} disabled={!has} meta={size} title={targetTitle(t.id)}>Textures › {t.label}…</Item>)}
              </M.SubContent>
            </M.Portal>
          </M.Sub>
          <Sep />
          <M.CheckboxItem className="mi" checked={tri} onCheckedChange={(v) => setTriangulate(!!v)} onSelect={(e) => e.preventDefault()}>
            <M.ItemIndicator className="check">✓</M.ItemIndicator>Triangulate on export (for baking)
          </M.CheckboxItem>
          <M.CheckboxItem className="mi" checked={askOpen} onCheckedChange={(v) => setAskOnOpen(!!v)} onSelect={(e) => e.preventDefault()}>
            <M.ItemIndicator className="check">✓</M.ItemIndicator>Ask how to open models
          </M.CheckboxItem>
        </Menu>
        <Menu label="Edit">
          {paint ? (
            <>
              <Item onSelect={undoPaint} disabled={!has} kbd="Ctrl+Z">Undo paint or selection</Item>
              <Item onSelect={redoPaint} disabled={!has} kbd="Ctrl+Shift+Z">Redo paint or selection</Item>
              <Sep />
              <Item onSelect={() => fillPaintSelection()} disabled={!has} kbd="Alt+Backspace">Fill selection</Item>
              <Item onSelect={() => fillPaintSelection(true)} disabled={!has} kbd="Delete">Clear selection</Item>
            </>
          ) : workspace === 'rig' ? (
            <>
              <Item onSelect={undoRig} disabled={!rigUndo} kbd="Ctrl+Z">Undo bone or pose</Item>
              <Item onSelect={redoRig} disabled={!rigRedo} kbd="Ctrl+Shift+Z">Redo bone or pose</Item>
            </>
          ) : (
            <>
              <Item onSelect={undo} disabled={!canUndo} kbd="Ctrl+Z">{doc ? 'Undo mesh edit' : 'Undo UV or mesh edit'}</Item>
              <Item onSelect={redo} disabled={!canRedo} kbd="Ctrl+Shift+Z">{doc ? 'Redo mesh edit' : 'Redo UV or mesh edit'}</Item>
            </>
          )}
          <Sep />
          <Item onSelect={openPrefs}>Preferences…</Item>
        </Menu>
        <Menu label="Select">
          {paint ? (
            <>
              <Item onSelect={selectAllPaint} kbd="Ctrl+A">All</Item>
              <Item onSelect={deselectPaint} kbd="Ctrl+D">None</Item>
              <Item onSelect={invertPaintSelection} kbd="Ctrl+Shift+I">Invert</Item>
              <Item onSelect={() => growPaintSelection(4)} kbd="Ctrl+Shift+=">Grow</Item>
              <Item onSelect={() => growPaintSelection(-4)} kbd="Ctrl+Shift+-">Shrink</Item>
              <Item onSelect={() => growGeometry(1)} kbd="Ctrl+=">More faces</Item>
              <Item onSelect={() => growGeometry(-1)} kbd="Ctrl+-">Fewer faces</Item>
              <Item onSelect={selectLinkedGeometry} kbd="Ctrl+L">Linked faces</Item>
              <Item onSelect={() => selectFromBox()}>From box</Item>
            </>
          ) : (
            <>
              <Item onSelect={selectAll} disabled={!has} kbd="A">All</Item>
              <Item onSelect={clearSelection} disabled={none} kbd="Alt+A">None</Item>
              <Item onSelect={invertSelection} disabled={!has} kbd="Ctrl+I">Invert</Item>
              <Sep />
              <Item onSelect={selectLinked} disabled={none} kbd="Ctrl+L">Linked</Item>
              <Item onSelect={() => void selectEdgeLoop()} disabled={none} kbd="Alt+click">Edge loops</Item>
            </>
          )}
        </Menu>
        {workspace === 'uv' && (
          <>
            <Menu label="Edge">
              <Item onSelect={cutSelection} disabled={none} kbd="C">Cut (make a seam)</Item>
              <Item onSelect={stitchSelection} disabled={none} kbd="V">Stitch (join along it)</Item>
              <Item onSelect={() => void selectEdgeLoop()} disabled={none} kbd="Alt+click">Select edge loops</Item>
            </Menu>
            <Menu label="UV">
              <Item onSelect={() => rotateSel(90)} disabled={none}>Rotate 90°</Item>
              <Item onSelect={() => flipSel(true)} disabled={none} kbd="F">Flip left–right</Item>
              <Item onSelect={() => flipSel(false)} disabled={none} kbd="Shift+F">Flip up–down</Item>
              <Sep />
              <Item onSelect={() => pinSelected(true)} disabled={none} kbd="P">Pin</Item>
              <Item onSelect={() => pinSelected(false)} disabled={none} kbd="Alt+P">Unpin</Item>
              <Sep />
              <Item onSelect={() => void unwrapSelected()} disabled={none} kbd="U">Unwrap selection</Item>
            </Menu>
            <Menu label="Unwrap">
              <Item onSelect={unwrap} kbd="Ctrl+Enter">Auto unwrap (start over)</Item>
              <Item onSelect={repack} disabled={!has} kbd="Ctrl+P">Pack islands</Item>
              <Item onSelect={clearSeams}>Clear marked seams on active mesh</Item>
            </Menu>
          </>
        )}
        <Menu label="View">
          <M.Label className="mlabel">Display · Z</M.Label>
          <M.RadioGroup value={display} onValueChange={(v) => setDisplay(v)}>
            {choices.map((c) => (
              <M.RadioItem key={c.id} className="mi" value={c.id} title={c.title}>
                <M.ItemIndicator className="check">✓</M.ItemIndicator>
                {c.label}
              </M.RadioItem>
            ))}
          </M.RadioGroup>
          <Sep />
          <Item onSelect={() => viewOp(pointer.view, 'all')} kbd="Home / Space">Frame all</Item>
          {!paint && <Item onSelect={() => viewOp(pointer.view, 'selected')} disabled={none} kbd="Numpad .">Frame selected</Item>}
          <Item onSelect={() => viewOp('3d', 'front')} kbd="Numpad 1">Front</Item>
          <Item onSelect={() => viewOp('3d', 'right')} kbd="Numpad 3">Right</Item>
          <Item onSelect={() => viewOp('3d', 'top')} kbd="Numpad 7">Top</Item>
          <Sep />
          <Item onSelect={pickRefImage}>Reference image…</Item>
          <Item onSelect={() => setRefImage(null)} disabled={!hasRef}>Close reference</Item>
        </Menu>
        <Menu label="Help">
          <Item onSelect={openShortcuts} kbd="?">Keyboard shortcuts…</Item>
          <Item onSelect={openAgent}>AI agents (MCP)…</Item>
          <Sep />
          <Item onSelect={openAbout}>About Barista…</Item>
        </Menu>
      </M.Root>
    </nav>
  );
}
