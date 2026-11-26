#!/usr/bin/env node
// Small command-line client for the Barista dev bridge, for scripts and for checking an MCP setup without a client:
//
//   node tools/barista-cli.mjs status
//   node tools/barista-cli.mjs preview '{"width":1600,"height":900}' --out target/preview.png
//   node tools/barista-cli.mjs apply_stack '{"part":3,"layers":[…]}'
//
// Same bridge as tools/barista-mcp.mjs (BARISTA_BRIDGE, default http://localhost:5173/__barista).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { bridgeBase } from './bridge.mjs';

const BRIDGE = (process.env.BARISTA_BRIDGE || 'http://localhost:5173/__barista').replace(/\/+$/, ''); // for messages; bridgeBase() finds the live address
const args = process.argv.slice(2);
const cmd = args.shift();
if (!cmd || cmd === '--help' || cmd === '-h') {
  console.error('usage: node tools/barista-cli.mjs <command> [json-args | --file args.json] [--out file.png] [--timeout ms]');
  console.error('commands: status, parts, part_info, open_project, save_project, set_scene, materials, decals, apply_stack, add_layer, update_layer, add_decal, fit_decal, remove_layers, rig, update_bone, preview, export, bake, eval');
  process.exit(cmd ? 0 : 2);
}
let out = null, timeout = Number(process.env.BARISTA_TIMEOUT_MS || 600000), json = null, file = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') out = args[++i];
  else if (args[i] === '--timeout') timeout = Number(args[++i]);
  else if (args[i] === '--file') file = args[++i];
  else if (json === null) json = args[i];
  else json += args[i];
}
let payload = {};
if (file) {
  try { payload = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.error(`Bad JSON file: ${e.message}`); process.exit(2); }
} else if (json) {
  try { payload = JSON.parse(json); } catch (e) { console.error(`Bad JSON argument: ${e.message}`); process.exit(2); }
}
try {
  const base = await bridgeBase();
  const r = await fetch(`${base}/call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args: payload, timeout_ms: timeout }),
    signal: AbortSignal.timeout(timeout + 5000),
  });
  const body = await r.json();
  if (!r.ok || body.ok === false) { console.error(body.error || `HTTP ${r.status}`); process.exit(1); }
  const result = body.result;
  if (result?.base64) {
    const file = resolve(out || `target/agent-${cmd}.png`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(result.base64, 'base64'));
    const { base64, ...meta } = result;
    console.log(JSON.stringify(meta, null, 2));
    console.log(`wrote ${file}`);
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (e) {
  console.error(String(e?.message || e));
  process.exit(1);
}
