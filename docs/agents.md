# AI agents (MCP)

Barista has a dev bridge that lets a local AI agent drive the running editor: open a project, inspect a part, replace a
material stack, place decals, set the look, render a preview and export full-resolution maps. The agent talks MCP over
stdio; the editor stays the source of truth, so the artist sees every change live and can keep working by hand.

```
MCP client ──stdio──▶ tools/barista-mcp.mjs ──HTTP──▶ Vite dev server ──SSE──▶ editor (src/agent.ts)
                                                       :5173                       │
                                                                                   ▼
                                                                         zustand store + paint.ts
```

- `src/agent.ts` — the editor half. Commands run one at a time against `store` / `paint.ts`.
- `vite.config.ts` — `barista-agent-bridge`: `/__barista/events` (SSE to the editor), `/__barista/call` (a command),
  `/__barista/result`, `/__barista/health`. Dev-only, localhost.
- `tools/barista-mcp.mjs` — dependency-free MCP server (tools, resources, stdio JSON-RPC).
- `tools/barista-cli.mjs` — the same commands from a shell, for scripts and smoke tests.
- `src/shell/AgentDialog.tsx` — Help › AI agents (MCP)…, and the `MCP` pill in the status bar.

## Start it

1. Run the engine and the editor, as usual:
   ```
   pnpm server
   pnpm dev
   ```
2. Open http://localhost:5173 in a browser. The status bar shows `MCP` once the bridge is attached.
3. Register the server in the MCP client. The repo root has `.mcp.json`:
   ```json
   {
     "mcpServers": {
       "barista": {
         "command": "node",
         "args": ["tools/barista-mcp.mjs"]
       }
     }
   }
   ```
   - Claude Code / other `.mcp.json` clients: open the project root.
   - The tools try `localhost`, `127.0.0.1` and `[::1]` on port 5173, so a server bound to either address family is found; set `BARISTA_BRIDGE` only for a different port or host.
   - Codex: `codex mcp add barista -- node tools/barista-mcp.mjs` (set `BARISTA_BRIDGE` if the dev server is not on
     :5173).
4. Check from a terminal:
   ```
   pnpm mcp:check
   node tools/barista-mcp.mjs --tools
   node tools/barista-cli.mjs status
   ```

The bridge URL is also shown in Help › AI agents (MCP)…, with a copy button for the config. `?agent=0` on the editor URL
turns the bridge off for that page.

## Tools

| tool | what it does |
| --- | --- |
| `barista_status` | project, parts, workspace, resolution, scene, busy |
| `barista_parts` | index / name / triangles / visible / unwrapped / set |
| `barista_part_info` | bounds, UV state, channels, full layer stack with masks |
| `barista_open_project` | open a `.barista` (refuses unsaved edits unless `discard: true`) |
| `barista_save_project` | save to the current or a new path |
| `barista_set_workspace` | `doc` / `uv` / `paint` / `rig` / `render` |
| `barista_set_active_part`, `barista_set_visibility` | part selection and visibility |
| `barista_set_scene` | HDRI preset, background, light strength, exposure, shadows, cavity, Lift |
| `barista_materials` | search the 4,981-material shelf; returns ids for fills |
| `barista_decals` | search receiver marks, proofs, plates, stencils, grip/relief shapes |
| `barista_apply_stack` | **the main tool**: replace a part's fills / solids / generators / bevels in one bake |
| `barista_add_layer`, `barista_update_layer`, `barista_remove_layer`, `barista_move_layer` | one layer at a time |
| `barista_add_decal` | place an image mark or relief by center/normal/up or triangle |
| `barista_fit_decal` | fit a grip texture / relief (stipple, ribs, checkering) to a masked region, wrapped or flat |
| `barista_remove_layers` | remove layers by kind, generator (`gen: "edge"`) or name regex, on some or all parts |
| `barista_rig`, `barista_update_bone` | read the bones and bindings; edit a bone (head, tail, limits, move ranges) or set its motion preset |
| `barista_bake` | bake AO / edge maps for every visible part |
| `barista_preview` | render a PNG product shot and return it as an MCP image |
| `barista_export` | save, then write maps (`generic`, `unreal`, `unity-hdrp`, `unity-urp`), `blender` (+FBX) or `gltf` (.glb with maps inside) |
| `barista_eval` | escape hatch: async JS with `store` and `paint` in scope |

`barista_help` returns a short in-client guide, and the same text is an MCP resource (`barista://help`).

## Stack spec

`layers` is bottom → top. A layer is one of:

```jsonc
{ "kind": "fill", "asset": "finish-cerakote", "tint": "#a8895f", "roughness": 0.48,
  "metallic": 0, "tiling": 2.5, "channels": ["color","rough","metal","normal","height"] }

{ "kind": "solid", "tint": "#1b1e24", "roughness": 0.42, "metallic": 0,
  "channels": ["color","rough","metal"], "blend": { "color": "overlay" }, "opacity": 0.6 }

{ "kind": "generator", "gen": "edge", "amount": 0.3, "soft": 0.15, "width": 0.002,
  "grunge": 0.5, "scale": 0.025, "color": "#d2bd97", "rough": 0.45, "metal": 0.8 }

{ "kind": "bevel", "radius": 3.2, "angle": 30, "profile": "round", "concave": true }
```

Every layer may also have `name`, `visible`, `opacity`, `blend`, and `mask`.

- `barista_apply_stack` keeps hand paint and decals on top by default (`keep: ["paint","decals"]`). Add
  `keepNames: ["Coated glass"]` to keep a named fill (with its baked mask) too.
- `replace: false` appends above the existing material layers instead of replacing them.
- A part with no baked mesh maps bakes them automatically when a generator is first used.
- `barista_export` requires `dir` (no file dialog for an agent) and writes the project first.

## Masks

Masks select triangles by world-space centroid and/or facing, then become the same texel mask the editor makes from a
face selection:

```json
{ "kind": "fill", "asset": "finish-cerakote", "tint": "#a8895f",
  "mask": { "z": [-1500, -650], "y": [-190, 140] } }
```

Fields: `x`, `y`, `z` ranges; `normal: [x,y,z]` with `minDot` (default 0.5). `seed: [x,y,z]` (or a list of points) floods the surface from the
nearest triangle up to edges bent more than `angle` (default 30°) — Select by Surface — so a two-tone split stops on a
real panel line instead of cutting a face; the ranges and `normal` still filter what it reaches. `invert: true` takes the
rest of the part. The cal50 sand panels: `{ "seed": [[97,-46,-300],[-48,-46,-300],[82,30,-900],[-33,30,-900]], "angle": 20 }`. Both sides of a part need either a normal
range that includes both (`minDot: -0.2`, or no normal) or one call per side. A triangle is atomic: a range boundary
cuts along triangle edges, so put it on a real panel line where possible.

## Coordinates and units

The model is centred at the origin on import (the engine exports it back where the file had it). `barista_part_info`
returns the exact bounds. For the cal50 rifle: about 2,700 units long, **+Z** toward the muzzle, **Y** up, **X** across;
the receiver is roughly `z ∈ [-660, 150]`, the handguard `z ∈ [150, 780]`, the barrel `z ∈ [780, 1500]`, the stock
`z ∈ [-1500, -650]`.

## Worked example: the cal50 “Arcane” finish

This is the pass that produced `cal50-arcane.barista` (a copy of `cal50.barista`):

```jsonc
// body: sand Cerakote chassis, graphite receiver, steel barrel, brass/heat muzzle, edge wear, bevelled edges
{ "part": 3, "keep": ["paint","decals"], "layers": [
  { "kind": "fill", "asset": "finish-cerakote", "tint": "#a8895f", "roughness": 0.48, "tiling": 2.5 },
  { "kind": "fill", "asset": "finish-cerakote", "tint": "#1b1e24", "roughness": 0.42, "tiling": 2.5, "mask": { "z": [-660, 150] } },
  { "kind": "solid", "tint": "#2a2119", "roughness": 0.88, "mask": { "z": [-1500, -1410] } },
  { "kind": "generator", "gen": "edge", "amount": 0.2, "width": 0.0015, "color": "#cbbba2" },
  { "kind": "generator", "gen": "dirt", "amount": 0.3, "width": 0.008, "color": "#241d16" },
  { "kind": "fill", "asset": "pack-metals-0794-silver-brushed-a", "tint": "#e2e8ef", "roughness": 0.22, "metallic": 1, "mask": { "z": [780, 1500] } },
  { "kind": "solid", "tint": "#6a4a70", "roughness": 0.4, "metallic": 0.4, "opacity": 0.6, "blend": { "color": "overlay" }, "mask": { "z": [1150, 1350] } },
  { "kind": "solid", "tint": "#4b4f56", "roughness": 0.32, "metallic": 0.9, "mask": { "z": [1260, 1600] } },
  { "kind": "bevel", "radius": 3.2, "angle": 30, "profile": "round", "concave": true }
] }
```

The other parts use the same idea (scope: graphite + bevel, mag: sand with a black base plate, bolt: polished steel),
the existing receiver marks are retinted gold (`#c9a25e`, engraving 0.45), a calibre box is added on both sides, and
the scope glass is tinted teal. Then:

```
node tools/barista-cli.mjs save_project
node tools/barista-cli.mjs export '{"dir":"…\\arcane-export\\textures","size":4096,"target":"generic"}'
node tools/barista-cli.mjs export '{"dir":"…\\arcane-export\\glb","size":4096,"target":"gltf"}'
node tools/barista-cli.mjs preview '{"width":1920,"height":1080,"yaw":1.16,"pitch":0.07,"zoom":1.06,"bg":"#1e2226","lift":0.78}' --out hero.png
```

## Security

The bridge is only served by `pnpm dev`, only on the dev server's origin, and never exists in a build or installer. It
exposes the store and an `eval` escape hatch: treat it like any other local dev server and do not expose :5173 to an
untrusted network. The editor also accepts `?agent=0` to opt out.

## Troubleshooting

- `No Barista editor is connected` — run `pnpm dev` and open http://localhost:5173 (the page must be the dev server's,
  not `dist/`).
- `The studio environment could not be loaded` — the preview loads `public/assets/hdri/studio_small_04_1k.hdr` itself;
  check that the public assets are present.
- A command times out — a 4K export or a generator bake can take minutes; pass a bigger `--timeout` to the CLI, or
  `BARISTA_TIMEOUT_MS` to the MCP server.
- Edits by hand and by agent can interleave: commands run one at a time in the editor, but the artist may change the
  active layer while one is baking. Prefer inspecting (`part_info`) before a stack replacement.
- A page reload drops the open project; open it again with `barista_open_project` (or the File menu).
