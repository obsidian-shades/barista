# Test meshes and Blender's own unwraps for the scoreboard (engine/examples/bench.rs):
#   blender -b --factory-startup --python tools/unwrap-bench.py -- <dir of .glb/.gltf/.obj/.fbx> <out dir>
# Per file one <name>.bench. Each material is a part (one material = one texture = the artist's own atlas), welded and
# triangulated so every method lays out the same triangles. Per part: the triangles, then three UV sets —
#   artist  the UVs the file came with
#   smart   Smart UV Project (66°)
#   sharp   seams on edges sharper than 45°, Unwrap (Minimum Stretch), Pack Islands (exact shape)
# Layout: u32 parts; per part u32 n, n f32 positions (xyz per corner); then per set f32 ms, u32 k, k f32 (uv per
# corner; k = 0 when there is none).
import bpy, bmesh, math, os, struct, sys, time

src, out = sys.argv[sys.argv.index("--") + 1:][:2]
os.makedirs(out, exist_ok=True)
MARGIN = 0.005

def load(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    ext = path.lower().rsplit(".", 1)[-1]
    if ext in ("glb", "gltf"): bpy.ops.import_scene.gltf(filepath=path)
    elif ext == "obj": bpy.ops.wm.obj_import(filepath=path)
    elif ext == "fbx": bpy.ops.import_scene.fbx(filepath=path)
    else: return []
    obs = [o for o in bpy.context.scene.objects if o.type == "MESH" and len(o.data.polygons)]
    if not obs: return []
    bpy.ops.object.select_all(action="DESELECT")
    for o in obs:
        o.data = o.data.copy()  # instances: each its own mesh, so the join keeps them all
        o.select_set(True)
    bpy.context.view_layer.objects.active = obs[0]
    if len(obs) > 1: bpy.ops.object.join()
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.separate(type="MATERIAL")
    bpy.ops.object.mode_set(mode="OBJECT")
    return [o for o in bpy.context.scene.objects if o.type == "MESH" and len(o.data.polygons)]

def uvs(me):
    if not me.uv_layers.active: return []
    d = me.uv_layers.active.data
    return [x for p in me.polygons for li in p.loop_indices for x in d[li].uv]

def edit(ob):
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")

def timed(ob, f):
    edit(ob)
    t = time.perf_counter()
    try: f()
    except Exception as e:
        print("   failed:", e)
        bpy.ops.object.mode_set(mode="OBJECT")
        return 0., []
    ms = (time.perf_counter() - t) * 1e3
    bpy.ops.object.mode_set(mode="OBJECT")
    return ms, uvs(ob.data)

def smart():
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=MARGIN)

def sharp():
    bpy.ops.mesh.select_all(action="DESELECT")
    bpy.ops.mesh.select_mode(type="EDGE")
    bpy.ops.mesh.edges_select_sharp(sharpness=math.radians(45))
    bpy.ops.mesh.mark_seam()
    bpy.ops.mesh.select_mode(type="FACE")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.unwrap(method="MINIMUM_STRETCH", margin=MARGIN)
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.average_islands_scale()
    bpy.ops.uv.pack_islands(rotate=True, margin=MARGIN, shape_method="CONCAVE")

for f in sorted(os.listdir(src)):
    parts = load(os.path.join(src, f))
    if not parts: continue
    name = f.rsplit(".", 1)[0]
    blob = [struct.pack("<I", len(parts))]
    for ob in parts:
        me = ob.data
        bm = bmesh.new()
        bm.from_mesh(me)
        # the importer splits vertices along the file's UV seams: weld, or every method would start pre-cut there
        size = max(ob.dimensions) or 1.
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=size * 1e-6)
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
        bm.to_mesh(me)
        bm.free()
        pos = [x for p in me.polygons for li in p.loop_indices for x in me.vertices[me.loops[li].vertex_index].co]
        sets = [(0., uvs(me))]
        if not me.uv_layers: me.uv_layers.new()
        sets += [timed(ob, smart), timed(ob, sharp)]
        blob.append(struct.pack("<I", len(pos)) + struct.pack(f"<{len(pos)}f", *pos))
        for ms, uv in sets: blob.append(struct.pack("<fI", ms, len(uv)) + struct.pack(f"<{len(uv)}f", *uv))
        print(f"{name}/{ob.name}: {len(me.polygons)} tris, smart {sets[1][0]:.0f} ms, sharp {sets[2][0]:.0f} ms")
    open(os.path.join(out, name + ".bench"), "wb").write(b"".join(blob))
