#!/usr/bin/env node
// Checks the MCP server on its own (no editor needed): speaks stdio JSON-RPC like a client, asks for the tool list and
// exercises initialize / ping / resources. With the dev server up it also calls `status` through the bridge.
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { bridgeBase } from './bridge.mjs';

const child = spawn(process.execPath, ['tools/barista-mcp.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let next = 1, buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (s) => {
  buf += s;
  let at;
  while ((at = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});
const call = (method, params) => new Promise((ok, bad) => {
  const id = next++;
  pending.set(id, (msg) => (msg.error ? bad(new Error(msg.error.message)) : ok(msg.result)));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.delete(id)) bad(new Error(`timeout: ${method}`)); }, 15000);
});

const init = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agent-check', version: '0' } });
assert.equal(init.serverInfo.name, 'barista');
assert(init.capabilities?.tools);
const list = await call('tools/list', {});
assert(list.tools.length >= 18, `expected the full tool set, got ${list.tools.length}`);
for (const name of ['status', 'part_info', 'apply_stack', 'add_decal', 'preview', 'export', 'eval']) {
  assert(list.tools.some((t) => t.name === `barista_${name}`), `missing barista_${name}`);
}
assert.deepEqual((await call('ping', {})).pong, undefined);
const res = await call('resources/list', {});
assert(res.resources.some((r) => r.uri === 'barista://help'));
await call('tools/call', { name: 'barista_help', arguments: {} });

const base = await bridgeBase().catch(() => null);
const health = base ? await fetch(`${base}/health`).then((r) => r.json()).catch(() => null) : null;
if (health?.ok) {
  const status = await call('tools/call', { name: 'barista_status', arguments: {} });
  const text = status.content[0].text;
  assert(text.includes('"connected": true'), 'status did not report a connected editor');
  const st = JSON.parse(text);
  if (st.parts.length) {
    const info = await call('tools/call', { name: 'barista_part_info', arguments: { part: 0 } });
    assert(info.content[0].text.includes('"layers"'), 'part_info did not return the layer stack');
    const shot = await call('tools/call', { name: 'barista_preview', arguments: { width: 320, height: 200 } });
    assert(shot.content.some((c) => c.type === 'image' && c.data.length > 1000), 'preview did not return an image');
  }
  console.log(`agent.check: MCP ok, ${list.tools.length} tools; editor attached (${health.clients} client, ${st.parts.length} parts).`);
} else {
  console.log(`agent.check: MCP ok, ${list.tools.length} tools; no editor attached (start pnpm dev to test the bridge).`);
}
child.kill();
