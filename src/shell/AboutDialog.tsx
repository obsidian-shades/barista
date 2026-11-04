// Help › About: what Barista is and where its borrowed assets come from. The brush alphas are SubCraft's CC0 starter
// pack (80 stamps, resized and indexed under public/assets/brushes, credits beside them).
import { closeAbout, useApp } from '../store';

export function AboutDialog() {
  const open = useApp((s) => s.aboutOpen);
  if (!open) return null;
  return (
    <div className="about-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) closeAbout(); }}>
      <div className="about-dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <header className="about-head">
          <div>
            <h2 id="about-title">About Barista</h2>
            <span className="hint">Poly Doc · UV Magician · Van Gogh · Geppetto — the Espresso pipeline's asset toolset</span>
          </div>
          <button className="exp-close" aria-label="Close" title="Close (Esc)" onClick={closeAbout}>×</button>
        </header>
        <div className="about-body">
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
        </div>
        <footer className="about-foot">
          <span className="hint">Barista 0.1.0</span>
          <button className="primary" onClick={closeAbout}>Close</button>
        </footer>
      </div>
    </div>
  );
}
