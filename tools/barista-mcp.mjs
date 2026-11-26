#!/usr/bin/env node
// Barista MCP server — the bridge an AI agent (Claude Code, Codex, Cursor, …) uses to texture a model in the running
// editor. It speaks MCP over stdio and forwards each tool call to the editor's dev bridge:
//
//   pnpm dev             (the editor at http://localhost:5173, with the barista-agent-bridge Vite plugin)
//   node tools/barista-mcp.mjs             (stdio MCP server; register it in the client's config)
//   node tools/barista-mcp.mjs --check     (is the editor connected?)
//   node tools/barista-mcp.mjs --call status
//
// The editor side is src/agent.ts. The bridge is dev-only and local: it exposes the store, including an `eval`
// escape hatch, because it is a tool for a local artist's own agents.
import { createInterface } from 'node:readline';
import { bridgeBase } from './bridge.mjs';

const BRIDGE = (process.env.BARISTA_BRIDGE || 'http://localhost:5173/__barista').replace(/\/+$/, ''); // for help text; bridgeBase() finds the live one
const TIMEOUT = Math.max(5000, Number(process.env.BARISTA_TIMEOUT_MS || 600000));
const VERSION = '0.1.0';
const NAME = 'barista';

const partRef = { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] };
const layerRef = { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] };
const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const range = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const mask = {
  type: 'object', additionalProperties: false,
  properties: {
    x: range, y: range, z: range, normal: vec3, minDot: { type: 'number', minimum: -1, maximum: 1 },
    seed: { oneOf: [vec3, { type: 'array', items: vec3 }], description: 'World point(s): grow over the surface from the nearest triangle up to edges bent more than `angle` — a mask that stops on real panel lines.' },
    angle: { type: 'number', minimum: 1, maximum: 179, description: 'Crease angle for `seed` (default 30).' },
    invert: { type: 'boolean', description: 'Take the rest of the part instead.' },
  },
  description: 'Keep triangles whose centroid lies in these world-space ranges and/or that face `normal` (dot >= minDot), and/or that a `seed` flood reaches. The same texel mask the editor makes from a face selection.',
};
const blend = {
  type: 'object', additionalProperties: true,
  description: 'Per-channel blend modes, e.g. {"color":"multiply","rough":"screen"}. See src/paint.ts BLEND_MODES.',
};
const layerBase = {
  type: 'object', additionalProperties: true,
  properties: {
    kind: { type: 'string', enum: ['fill', 'solid', 'generator', 'bevel'] },
    name: { type: 'string' }, visible: { type: 'boolean' }, opacity: { type: 'number', minimum: 0, maximum: 1 }, blend, mask,
  },
};
const layerOneOf = {
  oneOf: [
    {
      ...layerBase, title: 'fill', required: ['kind', 'asset'],
      properties: {
        ...layerBase.properties, kind: { const: 'fill' }, asset: { type: 'string', description: 'Material shelf id from barista_materials.' },
        tint: { type: 'string' }, channels: { type: 'array', items: { type: 'string' } }, projection: { type: 'string', enum: ['triplanar', 'uv'] },
        tiling: { type: 'number' }, tiles: { type: 'number' }, normalStrength: { type: 'number' }, roughness: { type: 'number' }, metallic: { type: 'number' },
      },
    },
    {
      ...layerBase, title: 'solid', required: ['kind', 'tint'],
      properties: {
        ...layerBase.properties, kind: { const: 'solid' }, tint: { type: 'string' }, roughness: { type: 'number' }, metallic: { type: 'number' },
        channels: { type: 'array', items: { type: 'string' } },
      },
    },
    {
      ...layerBase, title: 'generator', required: ['kind', 'gen'],
      properties: {
        ...layerBase.properties, kind: { const: 'generator' }, gen: { type: 'string', enum: ['edge', 'dirt', 'ao'] },
        amount: { type: 'number' }, soft: { type: 'number' }, width: { type: 'number' }, grunge: { type: 'number' }, scale: { type: 'number' },
        color: { type: 'string' }, rough: { type: 'number' }, metal: { type: 'number' },
      },
    },
    {
      ...layerBase, title: 'bevel', required: ['kind'],
      properties: {
        ...layerBase.properties, kind: { const: 'bevel' }, radius: { type: 'number' }, angle: { type: 'number' },
        profile: { type: 'string', enum: ['round', 'chamfer'] }, concave: { type: 'boolean' },
      },
    },
  ],
};
const sceneProps = {
  background: { type: 'string' }, bg: { type: 'string', enum: ['theme', 'custom'] }, hdri: { type: ['string', 'null'] },
  hdriStrength: { type: 'number' }, hdriBackground: { type: 'boolean' }, hdriBlur: { type: 'number' }, hdriRotation: { type: 'number' },
  exposure: { type: 'number' }, ambient: { type: 'number' }, key: { type: 'number' }, shadow: { type: 'boolean' }, shadowAmount: { type: 'number' },
  cavity: { type: 'boolean' }, cavityType: { type: 'string', enum: ['world', 'screen', 'both'] }, cavityDistance: { type: 'number' },
  paintLift: { type: 'number' }, outline: { type: 'boolean' }, specular: { type: 'boolean' }, showGrid: { type: 'boolean' },
  showEdges: { type: 'boolean' }, showSeams: { type: 'boolean' }, showVertices: { type: 'boolean' }, wireframe: { type: 'boolean' },
  lighting: { type: 'string', enum: ['studio', 'matcap', 'flat'] }, matcap: { type: 'string' }, xray: { type: 'boolean' }, xrayAlpha: { type: 'number' },
};

export const tools = [
  {
    name: 'barista_status', description: 'The open project, its parts, workspace, texture resolution, scene and whether the editor is busy.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'barista_parts', description: 'List the model parts (index, name, triangle count, visible, unwrapped, has a texture set).',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'barista_part_info', description: 'Everything about one part: bounds, UV state, texture channels and the full layer stack (fills, generators, bevels, decals, paint), masks included.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { part: partRef }, required: ['part'] },
  },
  {
    name: 'barista_open_project', description: 'Open a .barista project by path. Refuses when the current project has unsaved edits unless discard is true.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, discard: { type: 'boolean' } }, required: ['path'] },
  },
  {
    name: 'barista_save_project', description: 'Save the project (to a new path when given). The agent should save before exporting.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } },
  },
  {
    name: 'barista_set_workspace', description: 'Switch workspace: doc (mesh), uv, paint (Van Gogh), rig, render.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { workspace: { type: 'string', enum: ['doc', 'uv', 'paint', 'rig', 'render'] } }, required: ['workspace'] },
  },
  {
    name: 'barista_set_active_part', description: 'Make a part active (by index or name).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { part: partRef }, required: ['part'] },
  },
  {
    name: 'barista_set_visibility', description: 'Show or hide a part (hidden parts are not previewed or exported).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { part: partRef, visible: { type: 'boolean' } }, required: ['part', 'visible'] },
  },
  {
    name: 'barista_set_scene', description: 'Set the viewport/material-view look: background, HDRI preset (studio_small_09, studio_small_04, venice_sunset, dikhololo_night), light strength, exposure, shadows, cavity, Lift.',
    inputSchema: { type: 'object', additionalProperties: false, properties: sceneProps },
  },
  {
    name: 'barista_materials', description: 'Search the material shelf (4,981 scanned PBR materials and weapon finishes). Returns ids for barista_apply_stack.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
  },
  {
    name: 'barista_decals', description: 'Search the decal shelf: receiver marks, proofs, data plates, stencils, grip and relief shapes.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
  },
  {
    name: 'barista_apply_stack', description: 'Replace a part’s material stack with fills / solids / generators / bevels (bottom to top), baked at once. Hand paint and decals stay on top by default. The main texturing tool.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        part: partRef, parts: { type: 'array', items: partRef },
        layers: { type: 'array', items: layerOneOf, minItems: 1 },
        keep: { type: 'array', items: { type: 'string', enum: ['paint', 'decals'] } },
        keepNames: { type: 'array', items: { type: 'string' } },
        replace: { type: 'boolean', description: 'false appends above the current material layers instead of replacing them.' },
      },
      required: ['layers'],
    },
  },
  {
    name: 'barista_add_layer', description: 'Add one fill / solid / generator / bevel layer above the part’s material stack, keeping everything else (decals go through barista_add_decal).',
    inputSchema: {
      type: 'object', additionalProperties: false, properties: { part: partRef, layer: layerOneOf }, required: ['layer'],
    },
  },
  {
    name: 'barista_update_layer', description: 'Edit one layer: tint, roughness, metallic, channels, fill settings, generator settings, bevel settings, mask, opacity, blend, name, visibility.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { part: partRef, layer: layerRef, patch: { type: 'object', additionalProperties: true } },
      required: ['layer', 'patch'],
    },
  },
  {
    name: 'barista_remove_layer', description: 'Delete one layer by index, name or id and recomposite.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { part: partRef, layer: layerRef }, required: ['layer'] },
  },
  {
    name: 'barista_move_layer', description: 'Move a layer to a new stack index (0 = bottom).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { part: partRef, layer: layerRef, to: { type: 'integer', minimum: 0 } }, required: ['layer', 'to'] },
  },
  {
    name: 'barista_add_decal', description: 'Place a decal from the shelf on a part. Give center + normal (and up) or a triangle index; width is in world units and defaults to the asset’s size (% of the model). Shapes/reliefs bake Normal and Height; image marks bake their channels.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        part: partRef, asset: { type: 'string' }, triangle: { type: 'integer', minimum: 0 }, center: vec3, normal: vec3, up: vec3,
        width: { type: 'number' }, aspect: { type: 'number' }, rotation: { type: 'number' }, tint: { type: 'string' }, opacity: { type: 'number' },
        channels: { type: 'array', items: { type: 'string' } }, engrave: { type: 'number' }, wrap: { type: 'boolean' },
        flipH: { type: 'boolean' }, flipV: { type: 'boolean' }, reliefNormal: { type: 'number' }, reliefHeight: { type: 'number' },
        shape: { type: 'object', additionalProperties: true }, name: { type: 'string' },
      },
      required: ['part', 'asset'],
    },
  },
  {
    name: 'barista_fit_decal', description: 'Fit a grip texture or relief shape (stipple, ribs, checkering, nubs…) to a masked region, as the panel’s Fit to faces: the pattern only, wrapped over the surface from the region’s middle (or flat along `normal` with wrap:false, for stepped flat faces like a butt pad), masked to the region. shape overrides cell / amount / depth in world units.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        part: partRef, asset: { type: 'string' }, mask, wrap: { type: 'boolean' }, normal: vec3, up: vec3,
        shape: { type: 'object', additionalProperties: true }, tint: { type: 'string' }, roughness: { type: 'number' }, metallic: { type: 'number' },
        channels: { type: 'array', items: { type: 'string' }, description: 'Add color/rough/metal to give the texture its own tint (rubber); default normal + height.' },
        name: { type: 'string' },
      },
      required: ['part', 'asset', 'mask'],
    },
  },
  {
    name: 'barista_remove_layers', description: 'Remove every layer matching kind (fill, solid, generator, bevel, decal, paint), gen (edge, dirt, ao) and/or name (regex), on the given parts or all parts. E.g. {gen:"edge"} drops all edge wear.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { part: partRef, parts: { type: 'array', items: partRef }, kind: { type: 'string' }, gen: { type: 'string', enum: ['edge', 'dirt', 'ao'] }, name: { type: 'string' } },
    },
  },
  {
    name: 'barista_rig', description: 'The rig: bones (head, tail, parent, roll, limits, move ranges, constraints) and which bones each part is bound to.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'barista_update_bone', description: 'Edit a bone by index or name: patch {name, head, tail, roll, parent, connected, limit:{x:[a,b],…}, move:{y:[0,165],…}} and/or motion preset (free, hinge, slide, press, fixed, auto).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { bone: layerRef, patch: { type: 'object', additionalProperties: true }, motion: { type: 'string', enum: ['free', 'hinge', 'slide', 'press', 'fixed', 'auto'] } },
      required: ['bone'],
    },
  },
  {
    name: 'barista_bake', description: 'Bake the mesh maps (AO and edge distances) for every visible part. apply_stack does this on demand for generators; a full bake before preview is often worth it.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'barista_preview', description: 'Render a PNG product shot of the visible parts in their paint and return it as an image (plus size). Use yaw/pitch/zoom to inspect the whole gun or a detail.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        width: { type: 'integer', minimum: 64, maximum: 4096 }, height: { type: 'integer', minimum: 64, maximum: 4096 },
        yaw: { type: 'number' }, pitch: { type: 'number' }, zoom: { type: 'number', minimum: 0.2, maximum: 20 },
        parts: { type: 'array', items: partRef }, bg: { type: 'string' }, lift: { type: 'number' }, shadow: { type: 'boolean' },
      },
    },
  },
  {
    name: 'barista_export', description: 'Save the project and export full-resolution textures (and optionally FBX/glTF) into a folder. target: generic, unreal, unity-hdrp, unity-urp, blender (textures + FBX) or gltf (textures inside the .glb).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        dir: { type: 'string' }, size: { type: 'integer', minimum: 256, maximum: 16384 },
        target: { type: 'string', enum: ['generic', 'unreal', 'unity-hdrp', 'unity-urp', 'blender', 'gltf'] },
        scope: { type: 'string', enum: ['visible', 'selected', 'all'] },
      },
      required: ['dir'],
    },
  },
  {
    name: 'barista_eval', description: 'Escape hatch: run async JavaScript in the editor with `store` (the whole zustand store + actions) and `paint` in scope; `args` is the passed object. Returns the (JSON-serialisable) value.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { code: { type: 'string' }, args: { type: 'object', additionalProperties: true } }, required: ['code'] },
  },
  {
    name: 'barista_help', description: 'How to use this server: connection, tool workflow, a complete texturing example and the design limits.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

const HELP = `Barista MCP — texture a model in the running editor.

Connection
  Run the editor:  pnpm server   +   pnpm dev   → http://localhost:5173
  Check:           node tools/barista-mcp.mjs --check
  Bridge:          ${BRIDGE}  (override with BARISTA_BRIDGE)

A typical pass
  1. barista_status → parts / project
  2. barista_open_project { path: "…\\cal50.barista", discard: true }   (or leave the open project)
  3. barista_part_info { part: 3 }                           → bounds + layer stack
  4. barista_set_scene { hdri: "studio_small_04", background: "#0b0d10", shadow: true, paintLift: 0.55 }
  5. barista_apply_stack { part: 3, layers: [
       { kind: "fill", asset: "finish-cerakote", tint: "#20242a", roughness: 0.42, tiling: 2 },
       { kind: "generator", gen: "edge", amount: 0.3, width: 0.004, color: "#c9bda8" },
       { kind: "bevel", radius: 4, angle: 30, profile: "round" }
     ] }
  6. barista_preview { width: 1600, height: 900 }
  7. barista_add_decal { part: 3, asset: "proof-arcane-sigil", center: [96,-38,-124], normal: [1,0,0], up:[0,1,0], width: 52, tint: "#d8b26a" }
  8. barista_save_project { path: "…\\cal50-arcane.barista" }
  9. barista_export { dir: "…\\cal50-arcane-export", size: 4096, target: "gltf" }

Masks (paint a region, not the whole part)
  { kind: "solid", tint: "#4b1d22", roughness: 0.5, mask: { z: [-1500, -700] } }   // the stock
  { kind: "solid", tint: "#b08d57", metallic: 1, mask: { z: [-500, 500], y: [-60, -40], minDot: 0.8, normal: [1,0,0] } }
  masks select triangles by world-space centroid ranges and/or facing; both sides need abs-facing masks (one call per side or a wider range).
  { kind: "solid", tint: "#1b1e24", mask: { seed: [97,-40,-300], angle: 30 } }   // one whole panel, stopping at its edges
  seed floods from the nearest triangle up to creases sharper than angle: use it for two-tone splits so a colour change
  sits on a real panel line, never across a face. invert: true takes the rest of the part.
  barista_fit_decal { part: 3, asset: "shape-stipple-panel", mask: { x:[-60,110], y:[-300,-168], z:[-900,-735] },
    shape: { cell: 5, amount: 1.4 }, channels: ["color","rough","metal","normal","height"], tint: "#101113", roughness: 0.85 }

Coordinates & units
  Model is centred at the origin on import; world units are what the project uses (cal50 is roughly 2 700 units long, Z
  along the barrel, Y up, X across). Decal width is world units; barista_part_info returns the exact bounds.

Rules of thumb
  • Replace a whole finish with apply_stack; tweak one layer with update_layer.
  • apply_stack keeps hand paint and decals by default (keep: ["paint","decals"]); keepNames also keeps named fills.
  • Generator layers need mesh maps: they trigger a bake themselves.
  • Previews come from src/matview.ts previewShot (studio light, seamless floor), not the live camera.
  • Exports go through the project file; barista_export saves first. Never export into the source project's folder if
    you do not want to overwrite old maps — use a new folder.
  • The bridge can eval anything in the page (barista_eval); it is dev-only and local.
`;

async function callBridge(cmd, args = {}, timeout = TIMEOUT) {
  const base = await bridgeBase();
  return fetch(`${base}/call`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cmd, args, timeout_ms: timeout }),
    signal: AbortSignal.timeout(timeout + 5000),
  }).then(async (r) => {
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(`Bridge answered ${r.status}: ${text.slice(0, 400)}`); }
    if (!r.ok || body.ok === false) throw new Error(body.error || `Bridge ${r.status}`);
    return body.result;
  }).catch((e) => {
    if (e?.name === 'TimeoutError') throw new Error(`The editor did not answer in ${Math.round(timeout / 1000)} s. Is it busy baking?`);
    if (e?.cause?.code === 'ECONNREFUSED' || e?.code === 'ECONNREFUSED') throw new Error(`No editor bridge at ${BRIDGE}. Run \`pnpm dev\` and open http://localhost:5173.`);
    throw e;
  });
}

function textResult(text) { return { content: [{ type: 'text', text }] }; }
function errorResult(message) { return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }; }

async function callTool(name, args) {
  if (name === 'barista_help') return textResult(HELP);
  const cmd = name.replace(/^barista_/, '');
  const result = await callBridge(cmd, args ?? {});
  if (name === 'barista_preview' && result?.base64) {
    const { base64, ...meta } = result;
    return { content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }, { type: 'image', data: base64, mimeType: 'image/png' }] };
  }
  return textResult(JSON.stringify(result, null, 2));
}

let initializing = null;
let rl = null;
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    initializing = params?.protocolVersion ?? '2024-11-05';
    return reply(id, {
      protocolVersion: initializing,
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
      serverInfo: { name: NAME, version: VERSION },
      instructions: 'Texture a model in the running Barista editor. Start with barista_status and barista_part_info; use barista_apply_stack for whole finishes, barista_preview to judge, barista_export to deliver.',
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools });
  if (method === 'tools/call') {
    const name = params?.name, args = params?.arguments ?? {};
    if (!tools.some((t) => t.name === name)) return fail(id, -32602, `Unknown tool ${name}`);
    try { return reply(id, await callTool(name, args)); }
    catch (e) { return reply(id, errorResult(e instanceof Error ? e.message : String(e))); }
  }
  if (method === 'resources/list') {
    return reply(id, {
      resources: [{
        uri: 'barista://help', name: 'Barista MCP guide', mimeType: 'text/markdown',
        description: 'Connection, workflow, mask syntax and worked example.',
      }],
    });
  }
  if (method === 'resources/read') {
    if (params?.uri === 'barista://help') return reply(id, { contents: [{ uri: 'barista://help', mimeType: 'text/markdown', text: HELP }] });
    return fail(id, -32602, 'Unknown resource');
  }
  if (method === 'prompts/list') return reply(id, { prompts: [] });
  if (method === 'shutdown') { reply(id, null); rl?.close(); process.exit(0); }
  return fail(id, -32601, `Method not found: ${method}`);
}

const arg = process.argv[2];
const done = (code = 0) => { process.exitCode = code; };
if (arg === '--help' || arg === '-h' || (process.stdin.isTTY && !arg)) {
  console.log(HELP);
  console.log(`\nTools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);
  done(0);
} else if (arg === '--check') {
  const base = await bridgeBase().catch(() => null);
  const health = base ? await fetch(`${base}/health`).then((r) => r.json()).catch(() => null) : null;
  if (!health?.ok) {
    console.error(`No editor at ${base ?? BRIDGE}. Run pnpm dev and open http://localhost:5173.`);
    done(1);
  } else {
    console.log(`Barista bridge ${base}: ${health.clients} editor client(s), v${health.version}.`);
    try {
      const status = await callBridge('status', {}, 15000);
      console.log(`${status.project ?? status.source ?? 'no project'} · ${status.parts.length} parts · ${status.workspace}`);
      done(0);
    } catch (e) {
      console.error(String(e.message || e));
      done(1);
    }
  }
} else if (arg === '--tools') {
  for (const t of tools) console.log(`${t.name} — ${t.description}`);
  done(0);
} else if (arg === '--call') {
  const name = process.argv[3];
  if (!name) { console.error('usage: node tools/barista-mcp.mjs --call status [json]'); done(2); }
  else {
    let args = {};
    try { if (process.argv[4]) args = JSON.parse(process.argv[4]); } catch { console.error('Bad JSON argument'); args = null; done(2); }
    if (args) try { console.log(JSON.stringify(await callBridge(name.replace(/^barista_/, ''), args, TIMEOUT), null, 2)); done(0); }
    catch (e) { console.error(String(e.message || e)); done(1); }
  }
} else {
  rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { process.stderr.write(`[barista-mcp] bad JSON: ${t.slice(0, 120)}\n`); return; }
    if (Array.isArray(msg)) { msg.forEach(handle); return; }
    handle(msg).catch((e) => process.stderr.write(`[barista-mcp] ${e?.stack || e}\n`));
  });
  rl.on('close', () => done(0));
}
