// node src/files.check.ts: a quad's two triangles go out as one 4-corner face in winding order; a seam inside it splits it back;
// a .glb reads back in three's GLTFLoader in metres, v flipped, with its materials and skin.
import assert from 'node:assert';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as THREE from 'three';
import { faceLoops, toGlb, toObjs } from './files.ts';

// quad 0-1-2-3 as triangles (0,1,2) and (0,2,3); corners 0..5
const vi = [0, 1, 2, 0, 2, 3];
const quad = faceLoops(vi, [0, 1, 2, 0, 2, 3], Int32Array.from([0, 0]));
assert.deepEqual(quad.map((f) => f.map((c) => vi[c])), [[0, 1, 2, 3]]);
// the diagonal 0–2 carries different UVs on its two sides (a seam): both triangles go out on their own
assert.deepEqual(faceLoops(vi, [0, 1, 2, 4, 5, 3], Int32Array.from([0, 0])), [[0, 1, 2], [3, 4, 5]]);
// no polygons: triangles
assert.deepEqual(faceLoops(vi, [0, 1, 2, 0, 2, 3], undefined), [[0, 1, 2], [3, 4, 5]]);
// export writes the file's own normals; a corner the file had none for (NaN) falls back to angle smoothing (here the face's)
const out = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], stretch: [0], island: [0], source: [0] };
const obj = (normals?: Float32Array) => new TextDecoder().decode(toObjs([{ name: 'p', material: 'm', out, uv: new Float32Array(out.uvs), normals }], 30, 100)[0].data)
  .split('\n').filter((l) => l.startsWith('vn '));
assert.deepEqual(obj(new Float32Array([0.6, 0, 0.8, 0.6, 0, 0.8, NaN, NaN, NaN])), ['vn 0.6000000238418579 0 0.800000011920929', 'vn 0 0 1']);
assert.deepEqual(obj(), ['vn 0 0 1']);
// a file normal against its face (an inside-out shell the engine turned) is turned with it
assert.deepEqual(obj(new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1])), ['vn 0 0 1']);

// glTF: two parts in cm (unit 1), one painted (its maps by name), one bare; a bone holding the first
const glb = toGlb([
  { name: 'a', material: 'A', out, uv: new Float32Array(out.uvs), pbr: { color: 'x-BaseColor.png', orm: 'x-ORM.png', normal: 'x-Normal.png', emissive: 'x-Emissive.png', emit: 4, alpha: true, cut: 0.3 }, bone: Int32Array.from([0]) },
  { name: 'b', material: 'B', out: { ...out, positions: [0, 0, 100, 100, 0, 100, 0, 100, 100] }, uv: new Float32Array(out.uvs), bone: Int32Array.from([-1]) },
], 30, 1, [{ name: 'root', head: [0, 0, 0], tail: [0, 100, 0], parent: -1, roll: 0, connected: false, limit: null, move: null, constraints: [] }] as never);
const dv = new DataView(glb.buffer);
assert.equal(dv.getUint32(0, true), 0x46546c67);
assert.equal(dv.getUint32(8, true), glb.length);
const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + dv.getUint32(12, true))));
assert.deepEqual(json.images.map((i: { uri: string }) => i.uri).sort(), ['x-BaseColor.png', 'x-Emissive.png', 'x-Normal.png', 'x-ORM.png']);
const uriOf = (t: { index: number }) => json.images[json.textures[t.index].source].uri;
const matA = json.materials[0];
assert.equal(uriOf(matA.pbrMetallicRoughness.metallicRoughnessTexture), 'x-ORM.png', 'ORM is the metal / rough map');
assert.equal(uriOf(matA.pbrMetallicRoughness.baseColorTexture), 'x-BaseColor.png');
assert.equal(uriOf(matA.normalTexture), 'x-Normal.png');
assert.equal(matA.occlusionTexture.index, matA.pbrMetallicRoughness.metallicRoughnessTexture.index, 'and its R the occlusion');
assert.equal(uriOf(matA.emissiveTexture), 'x-Emissive.png');
assert.deepEqual(matA.emissiveFactor, [1, 1, 1]);
assert.equal(matA.extensions.KHR_materials_emissive_strength.emissiveStrength, 4, 'past 1, the strength extension');
assert.deepEqual(json.extensionsUsed, ['KHR_materials_emissive_strength']);
assert.equal(matA.alphaCutoff, 0.3, 'the set cut-out threshold');
assert.equal(matA.alphaMode, 'MASK', 'a painted Opacity cuts out through the base colour alpha');
assert.equal(json.materials[1].alphaMode, undefined);
assert.deepEqual(json.materials[1].pbrMetallicRoughness.baseColorFactor, [0.8, 0.8, 0.8, 1], 'a bare part gets a plain material');
// three reads it back (the images left out: Node has no image decoder, and the engine embeds them)
delete json.images; delete json.textures; delete json.samplers;
for (const m of json.materials) { delete m.pbrMetallicRoughness.baseColorTexture; delete m.pbrMetallicRoughness.metallicRoughnessTexture; delete m.occlusionTexture; delete m.normalTexture; delete m.emissiveTexture; delete m.extensions; }
delete json.extensionsUsed;
const text = new TextEncoder().encode(JSON.stringify(json)), jl = Math.ceil(text.length / 4) * 4, bin = glb.subarray(20 + dv.getUint32(12, true));
const bare = new Uint8Array(20 + jl + bin.length), bv = new DataView(bare.buffer);
bare.set(glb.subarray(0, 12)); bv.setUint32(8, bare.length, true); bv.setUint32(12, jl, true); bv.setUint32(16, 0x4e4f534a, true);
bare.set(text, 20); bare.fill(0x20, 20 + text.length, 20 + jl); bare.set(bin, 20 + jl);
const gltf = await new Promise<{ scene: THREE.Group }>((ok, bad) => new GLTFLoader().parse(bare.buffer, '', ok as never, bad));
const meshes: THREE.Mesh[] = [];
gltf.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
assert.equal(meshes.length, 2);
const a = meshes.find((x) => x.name === 'a')!, pos = a.geometry.getAttribute('position'), uvA = a.geometry.getAttribute('uv');
assert.ok(Math.abs(pos.getX(1) - 0.01) < 1e-7, '1 cm is 0.01 m');
assert.ok(Math.abs(uvA.getY(2) - 0) < 1e-7 && Math.abs(uvA.getY(0) - 1) < 1e-7, 'v flipped for glTF');
assert.ok((a as THREE.SkinnedMesh).isSkinnedMesh && (a as THREE.SkinnedMesh).skeleton.bones[0].name === 'root', 'skinned to the bone');
const b = meshes.find((x) => x.name === 'b')!;
assert.equal(b.geometry.getAttribute('skinWeight').getX(0), 1, 'an unbound vertex follows the first bone');
console.log('files ok');
