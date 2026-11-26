// Where the dev bridge is listening. Vite binds `localhost` (usually ::1 on Windows), while a tool may resolve it to
// 127.0.0.1 first, so try the usual addresses once and stick with the one that answers. `BARISTA_BRIDGE` overrides.
const ENV = (process.env.BARISTA_BRIDGE || '').replace(/\/+$/, '');
export const BRIDGE_CANDIDATES = ENV
  ? [ENV]
  : ['http://localhost:5173/__barista', 'http://127.0.0.1:5173/__barista', 'http://[::1]:5173/__barista'];
let base = null;
export async function bridgeBase() {
  if (base) return base;
  for (const c of BRIDGE_CANDIDATES) {
    try {
      const r = await fetch(`${c}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) { base = c; return c; }
    } catch { /* try the next address family */ }
  }
  throw new Error(`No editor bridge at ${BRIDGE_CANDIDATES.join(' or ')}. Run pnpm dev and open http://localhost:5173.`);
}
export const bridgeLabel = () => base ?? BRIDGE_CANDIDATES[0];
