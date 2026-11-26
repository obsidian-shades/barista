// Help › AI agents: what the MCP bridge is, how another agent connects to it, and whether this editor is attached.
// The transport lives in vite.config.ts and src/agent.ts; this dialog is only the human-readable side.
import { useEffect, useState } from 'react';
import { closeAgent, useApp } from '../store';

const TOOLS = [
  'status', 'parts', 'part_info', 'open_project', 'save_project', 'set_scene', 'materials', 'decals',
  'apply_stack', 'add_layer', 'update_layer', 'remove_layer', 'move_layer', 'add_decal', 'bake', 'preview', 'export', 'eval',
];

export function AgentDialog() {
  const open = useApp((s) => s.agentOpen), clients = useApp((s) => s.agentClients), last = useApp((s) => s.agentLast);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') closeAgent(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);
  if (!open) return null;
  const config = JSON.stringify({
    mcpServers: {
      barista: {
        command: 'node',
        args: ['tools/barista-mcp.mjs'],
      },
    },
  }, null, 2);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(config);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard may be denied; the text is selectable */ }
  };
  return (
    <div className="about-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) closeAgent(); }}>
      <div className="about-dialog agent-dialog" role="dialog" aria-modal="true" aria-labelledby="agent-title">
        <header className="about-head">
          <div><h2 id="agent-title">AI agents</h2><span className="hint">MCP bridge · dev server · localhost</span></div>
          <button className="exp-close" aria-label="Close" title="Close (Esc)" onClick={closeAgent}>×</button>
        </header>
        <div className="about-body">
          <div className="agent-state">
            <span className={clients > 0 ? 'agent-dot on' : 'agent-dot'} />
            <b>{clients > 0 ? 'Bridge live' : 'Bridge not attached'}</b>
            <span className="hint">{clients > 0 ? `${clients} editor connection${clients === 1 ? '' : 's'}${last ? ` · last: ${last}` : ''}` : 'Run pnpm dev and open the editor at :5173; this page must be served by the dev server.'}</span>
          </div>
          <div className="caps">Register the server</div>
          <p className="hint">
            The standard config is in <code>.mcp.json</code> at the project root (Claude Code and other MCP clients read it).
            For a client that keeps its own list, add this: <code>node tools/barista-mcp.mjs</code> with
            <code>BARISTA_BRIDGE</code> (only for a non-default dev server).
          </p>
          <pre className="agent-code">{config}</pre>
          <div className="agent-row">
            <button onClick={() => void copy()}>{copied ? 'Copied' : 'Copy MCP config'}</button>
            <span className="hint">Check the connection: <code>pnpm mcp:check</code> · list tools: <code>node tools/barista-mcp.mjs --tools</code></span>
          </div>
          <div className="caps">What an agent can do</div>
          <div className="agent-tools">{TOOLS.map((t) => <code key={t}>{t}</code>)}</div>
          <p className="hint">
            A typical pass: <code>status</code> → <code>parts</code> → <code>part_info</code> → <code>apply_stack</code> (fills,
            solids, edge wear, bevel, masks) → <code>preview</code> → <code>add_decal</code> → <code>save_project</code> →
            <code>export</code>. The full guide, examples and coordinate notes are in <code>docs/agents.md</code>.
          </p>
          <p className="hint">
            The bridge exposes the editor's store, including an <code>eval</code> escape hatch. It is served only by
            <code>pnpm dev</code> on this computer and is never part of a build; do not expose the dev server to a network you
            do not trust.
          </p>
        </div>
        <footer className="about-foot">
          <span className="hint">The editor half is <code>src/agent.ts</code>; the server is <code>tools/barista-mcp.mjs</code>.</span>
          <button className="primary" onClick={closeAgent}>Close</button>
        </footer>
      </div>
    </div>
  );
}
