// @ts-expect-error Node built-ins are supplied by Vite's config runner; the editor tsconfig targets the DOM.
import { cp, readdir } from 'node:fs/promises';
// @ts-expect-error see above
import { join, sep } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json' with { type: 'json' };

/** The editor ↔ agent bridge (src/agent.ts ↔ tools/barista-mcp.mjs). The Vite dev server is the only server both a
 *  browser page and a local MCP process already share, so it holds the transport: Server-Sent Events to the editor,
 *  a plain JSON POST for each command, and a POST back with the result. Dev-only and localhost: the page can run any
 *  command the store exposes, including `eval`, which is why it is never part of a build. */
function agentBridge(): Plugin {
  type Pending = { client: string; done: (v: { ok: boolean; result?: unknown; error?: string | null; ms?: number }) => void; timer: ReturnType<typeof setTimeout> };
  const clients = new Map<string, any>();
  const pending = new Map<string, Pending>();
  let seq = 0;
  const cors = (res: any) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  };
  const json = (res: any, code: number, body: unknown) => {
    cors(res);
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  };
  const read = (req: any): Promise<string> => new Promise((ok, bad) => {
    let size = 0, text = '';
    req.on('data', (b: any) => {
      size += b.length;
      if (size > 32 << 20) { bad(new Error('Bridge request too large')); req.destroy(); return; }
      text += b.toString('utf8');
    });
    req.on('end', () => ok(text));
    req.on('error', bad);
  });
  return {
    name: 'barista-agent-bridge',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req: any, res: any, next: () => void) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith('/__barista/')) return next();
        // A page on another origin must not drive a local editor: allow the dev server (or a tool with no Origin).
        const origin = req.headers.origin;
        if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(origin))) return json(res, 403, { ok: false, error: 'The agent bridge only accepts the local editor.' });
        if (req.method === 'OPTIONS') { cors(res); res.statusCode = 204; res.end(); return; }
        if (url.pathname === '/__barista/health' && req.method === 'GET') {
          return json(res, 200, { ok: true, clients: clients.size, version: pkg.version, bridge: 'vite' });
        }
        if (url.pathname === '/__barista/events' && req.method === 'GET') {
          const id = `c${++seq}`;
          cors(res);
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
          res.write(`retry: 1000\nevent: hello\ndata: ${JSON.stringify({ id })}\n\n`);
          clients.set(id, res);
          req.on('close', () => {
            clients.delete(id);
            for (const [pid, p] of pending) if (p.client === id) { clearTimeout(p.timer); pending.delete(pid); p.done({ ok: false, error: 'The editor disconnected.' }); }
          });
          return;
        }
        if (url.pathname === '/__barista/result' && req.method === 'POST') {
          return void read(req).then((text) => {
            let msg: { id?: string; ok?: boolean; result?: unknown; error?: string | null; ms?: number };
            try { msg = JSON.parse(text); } catch { return json(res, 400, { ok: false, error: 'Bad JSON' }); }
            const p = msg.id ? pending.get(msg.id) : undefined;
            if (!p) return json(res, 404, { ok: false, error: 'No such command' });
            clearTimeout(p.timer);
            pending.delete(msg.id!);
            p.done({ ok: !!msg.ok, result: msg.result, error: msg.error ?? null, ms: msg.ms });
            json(res, 200, { ok: true });
          }, (e) => json(res, 400, { ok: false, error: String(e) }));
        }
        if (url.pathname === '/__barista/call' && req.method === 'POST') {
          return void read(req).then((text) => {
            let msg: { cmd?: string; args?: unknown; timeout_ms?: number; client?: string };
            try { msg = JSON.parse(text); } catch { return json(res, 400, { ok: false, error: 'Bad JSON' }); }
            if (!msg.cmd) return json(res, 400, { ok: false, error: 'call needs cmd' });
            const client = msg.client ?? clients.keys().next().value;
            const editor = client ? clients.get(client) : undefined;
            if (!editor) return json(res, 503, { ok: false, error: 'No Barista editor is connected. Open http://localhost:5173 in a browser (pnpm dev) and try again.', clients: 0 });
            const id = `cmd${++seq}`, timer = setTimeout(() => {
              pending.delete(id);
              json(res, 504, { ok: false, error: `The editor did not answer “${msg.cmd}” in ${Math.round((msg.timeout_ms ?? 600000) / 1000)} s (a bake or export may still be running).` });
            }, Math.max(1000, Math.min(1800000, msg.timeout_ms ?? 600000)));
            pending.set(id, { client: client!, timer, done: (r) => { if (!res.writableEnded) json(res, r.ok ? 200 : 500, r); } });
            try { editor.write(`event: command\ndata: ${JSON.stringify({ id, cmd: msg.cmd, args: msg.args ?? {} })}\n\n`); }
            catch (e) { clearTimeout(timer); pending.delete(id); json(res, 500, { ok: false, error: `Could not write to the editor: ${String(e)}` }); }
          }, (e) => json(res, 400, { ok: false, error: String(e) }));
        }
        json(res, 404, { ok: false, error: 'Unknown bridge route' });
      });
      const ping = setInterval(() => { for (const res of clients.values()) { try { res.write(': ping\n\n'); } catch { /* closing */ } } }, 15000);
      void ping;
    },
  };
}

// The Rust server (`pnpm server`) answers /api; Vite serves the editor and forwards to it.
// The purchased pack in public/assets/materials/pack (4.3 GB) and the DECALmachine decals imported into
// public/assets/geometry/decalmachine are left out of dist: Tauri embeds dist in the exe and an NSIS installer holds
// 2 GB, so the desktop app reads both from a folder on disk (src-tauri/src/main.rs `from_disk`). The dev server serves them.
export default defineConfig({
  plugins: [react(), agentBridge(), {
    name: 'copy-public-without-libraries-on-disk',
    apply: 'build',
    async writeBundle() {
      const local = [join('public', 'assets', 'materials', 'pack'), join('public', 'assets', 'geometry', 'decalmachine')];
      for (const name of await readdir('public')) {
        await cp(join('public', name), join('dist', name), { recursive: true, filter: (src: string) => !local.some((p) => src === p || src.startsWith(p + sep)) });
      }
    },
  }],
  build: { copyPublicDir: false },
  define: { __VERSION__: JSON.stringify(pkg.version) },
  server: {
    proxy: { '/api': 'http://127.0.0.1:3000' },
    // the engine keeps its build and running .exe in engine/target; watching it only made EBUSY reload churn
    watch: { ignored: ['**/target/**', '**/dist/**'] },
  },
});
