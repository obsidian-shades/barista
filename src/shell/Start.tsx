// Before a model: the whole work area is the way in (open a model or a project, a recent file, a test shape), instead
// of a workspace of tools with nothing to act on.
import { loadShape, openProject, openRecent, pickFile, useApp } from '../store';
import { Mark } from '../ui/Icon';
import { ago } from './MenuBar';

export function Start() {
  const recent = useApp((s) => s.recent), shapes = useApp((s) => s.shapes);
  return (
    <div className="work start">
      <div className="empty">
        <span className="mark"><Mark size={34} /></span>
        <h2>No model open</h2>
        <div className="actions">
          <button className="primary" onClick={() => void pickFile()} title="Open a model (Ctrl+O)">Open model…</button>
          <button onClick={() => void openProject()} title="Open a .barista project">Open project…</button>
        </div>
        <span className="formats">FBX · glTF · OBJ · STL · or drop a file on the window</span>
        {recent.length > 0 && <div className="recent">
          {recent.slice(0, 8).map((r) => (
            <button key={r.name} onClick={() => void openRecent(r.name)} title={r.path ?? `Open ${r.name}`}>
              <span>{r.name}</span><span className="formats">{ago(r.time)}</span>
            </button>
          ))}
        </div>}
        {shapes.length > 0 && <div className="actions" title="The engine's test shapes: a quick way to try the tools">
          {shapes.map((s) => <button key={s} onClick={() => void loadShape(s)}>{s}</button>)}
        </div>}
      </div>
    </div>
  );
}
