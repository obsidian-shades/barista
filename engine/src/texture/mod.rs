//! Full-resolution texture export: a saved `.barista` project's paint rendered at any size (8K, 16K) by the engine.
//! The editor paints at a working resolution and never holds full-size maps. Here every layer the engine can render
//! from its description is drawn at the export size: fills (the material maps from disk), decals, generators (AO and
//! edge distances baked at that size). What it can't render (hand paint, layer masks, generator clips, an asset with
//! no file on disk) is upsampled from the working resolution over surface texels only. The stack is composited as
//! `src/paint.ts` does, padded for the mip chain, and written as PNGs (plus the editor's FBX) into one folder.
pub mod bake;
pub mod layers;

use crate::project::{load, Pack};
use bake::{Edges, Occlusion};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use layers::{fill_at, gen_at, DecalFrame, Map, Material, Mesh, ReliefFrame, Texel, Up, NONE};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

// ---- the document, as src/project.ts saves it (only what the render reads) ----
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Fill {
    pub asset: String,
    pub projection: String,
    pub tiling: f32,
    pub tiles: f32,
    pub rotation: f32,
    pub offset: [f32; 2],
    pub normal_strength: f32,
    pub tint: String,
    pub roughness: Option<f32>,
    pub metallic: Option<f32>,
    pub channels: Vec<String>,
}
#[derive(Deserialize, Clone)]
pub struct Decal {
    pub asset: String,
    pub center: [f32; 3],
    pub normal: [f32; 3],
    pub up: [f32; 3],
    pub width: f32,
    pub rotation: f32,
    pub aspect: f32,
    pub tint: String,
    pub roughness: f32,
    pub metallic: f32,
    pub channels: Vec<String>,
    #[serde(default, rename = "flipH")]
    pub flip_h: bool,
    #[serde(default, rename = "flipV")]
    pub flip_v: bool,
    /// Engraved depth 0..1 (paint.ts `Decal.engrave`): the mark's edge tilts the normal, its ink lowers the height.
    #[serde(default)]
    pub engrave: f32,
    /// A grip texture (paint.ts `Shape`): no image, a relief drawn by `layers::shape_height` into normal and height.
    #[serde(default)]
    pub shape: Option<Shape>,
    /// Bent round the model (paint.ts `Decal.wrap`): the shape follows `layers::exp_map` instead of a flat projection.
    #[serde(default)]
    pub wrap: bool,
    /// A shape's border finish (paint.ts `Decal.rim`; None: the same as inside).
    #[serde(default)]
    pub rim: Option<Rim>,
    /// A relief from the decal's own maps (paint.ts `Decal.reliefNormal` / `reliefHeight`): the normal map's
    /// strength (1 = as authored) and the height map's contrast.
    #[serde(default, rename = "reliefNormal")]
    pub relief_normal: Option<f32>,
    #[serde(default, rename = "reliefHeight")]
    pub relief_height: Option<f32>,
}
#[derive(Deserialize, Clone)]
pub struct Rim { pub tint: String, pub roughness: f32, pub metallic: f32 }
/// A relief in world units (paint.ts `Shape`): a panel (rounded outline, groove border, pattern inside), a pad, a
/// fastener, or a line kind along the outline as a polyline.
#[derive(Deserialize, Clone, Default)]
pub struct Shape {
    pub pattern: String, pub corner: f32, pub border: f32, pub depth: f32, pub cell: f32, pub amount: f32,
    /// Free outline: corners as shares of the panel's half width / height (None: the rectangle).
    #[serde(default)]
    pub outline: Option<Vec<[f32; 2]>>,
    /// A line kind's polyline closes back to its first point.
    #[serde(default)]
    pub closed: bool,
    /// A groove's cross-section or a pad's edge: round (None), v, square, chamfer.
    #[serde(default)]
    pub profile: Option<String>,
    /// A fastener's or rivet row's head (dome, pan, flat, cap, hexhead) and drive, and a washer under it.
    #[serde(default)]
    pub head: Option<String>,
    #[serde(default)]
    pub drive: Option<String>,
    #[serde(default)]
    pub washer: bool,
}
/// A whole-part bevel in the normal map (paint.ts `Bevel`): `radius` world units, `profile` round / chamfer, edges
/// sharper than `angle` degrees, concave ones too when `concave`.
#[derive(Deserialize, Clone)]
pub struct Bevel {
    pub radius: f32,
    pub profile: String,
    pub angle: f32,
    #[serde(default)]
    pub concave: bool,
}
/// A cage (paint.ts `Cage`): an oriented box on the model, `center`, `half` sizes, `rot` quaternion [x, y, z, w]; the
/// layer covers the surface inside it, soft over `falloff`, outside it when `invert`. `mask` lays down `tint` /
/// `roughness` / `metallic`; `ribs` / `flutes` / `knurl` a solid relief in the box's frame (Normal and Height).
#[derive(Deserialize, Clone)]
pub struct Cage {
    pub center: [f32; 3],
    pub half: [f32; 3],
    pub rot: [f32; 4],
    pub falloff: f32,
    #[serde(default)]
    pub invert: bool,
    pub kind: String,
    pub tint: String,
    pub roughness: f32,
    pub metallic: f32,
    pub pitch: f32,
    pub width: f32,
    pub depth: f32,
    #[serde(default)]
    pub profile: Option<String>,
}
#[derive(Deserialize, Clone)]
pub struct Gen {
    pub kind: String,
    pub amount: f32,
    pub soft: f32,
    pub width: f32,
    pub grunge: f32,
    pub scale: f32,
    pub color: String,
    pub rough: f32,
    pub metal: f32,
    #[serde(default)]
    pub clip: bool,
}
#[derive(Deserialize)]
struct Layer {
    id: u32,
    visible: bool,
    opacity: f32,
    #[serde(default)]
    blend: HashMap<String, String>,
    #[serde(default)]
    px: Vec<String>,
    #[serde(default)]
    mask: bool,
    #[serde(default, rename = "maskFx")]
    mask_fx: Option<MaskFx>,
    /// The folder this layer is filed under (the editor's layer folders); a folder with its eye off hides it.
    #[serde(default)]
    folder: Option<String>,
    /// The layer's non-destructive Levels, applied to its content before it blends (the editor's `levelValue`).
    #[serde(default)]
    levels: Option<Levels>,
    /// The editor's filter stack, in order: `levels` and `hsl` entries, applied to the content before it blends.
    #[serde(default)]
    filters: Vec<Filter>,
    fill: Option<Fill>,
    decal: Option<Decal>,
    gen: Option<Gen>,
    #[serde(default)]
    bevel: Option<Bevel>,
    #[serde(default)]
    cage: Option<Cage>,
}
/// A layer folder as the editor saves it; only the eye matters to the export (collapse is panel state).
#[derive(Deserialize)]
struct Folder { id: String, #[serde(default = "yes")] visible: bool }
/// The editor's per-layer non-destructive Levels (input black / white, gamma, output black / white, 0..1).
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Levels { lo: f32, hi: f32, gamma: f32, out_lo: f32, out_hi: f32 }
impl Levels {
    fn at(&self, v: f32) -> f32 { level_at(self.lo, self.hi, self.gamma, self.out_lo, self.out_hi, v) }
}
fn level_at(lo: f32, hi: f32, gamma: f32, out_lo: f32, out_hi: f32, v: f32) -> f32 {
    let lo = lo.min(hi - 1e-4);
    let hi = hi.max(lo + 1e-4);
    let x = ((v / 255.0 - lo) / (hi - lo)).clamp(0.0, 1.0);
    let g = x.powf(1.0 / gamma.max(0.01));
    (out_lo + g * (out_hi - out_lo)) * 255.0
}
/// One filter in a layer's stack; `kind` says which fields matter (`levels`: lo / hi / gamma / outLo / outHi,
/// `hsl`: hue / sat / light). Unknown kinds are ignored, so a newer editor's filter does not break an older engine.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Filter {
    kind: String,
    #[serde(default)] lo: f32,
    #[serde(default)] hi: f32,
    #[serde(default)] gamma: f32,
    #[serde(default)] out_lo: f32,
    #[serde(default)] out_hi: f32,
    #[serde(default)] hue: f32,
    #[serde(default)] sat: f32,
    #[serde(default)] light: f32,
    #[serde(default = "one")] amount: f32,
}
fn one() -> f32 { 1.0 }
fn apply_levels(te: &mut Texel, level: impl Fn(f32) -> f32) {
    if let Some((c, _)) = &mut te.color { for x in c.iter_mut() { *x = level(*x); } }
    if let Some((c, _)) = &mut te.emissive { for x in c.iter_mut() { *x = level(*x); } }
    if let Some((x, _)) = &mut te.rough { *x = level(*x); }
    if let Some((x, _)) = &mut te.metal { *x = level(*x); }
    if let Some((x, _)) = &mut te.height { *x = level(*x); }
    if let Some((x, _)) = &mut te.user { *x = level(*x); }
    if let Some((x, _)) = &mut te.opacity { *x = level(*x); }
}
/// Hue (degrees) / Saturation (0..2) / Lightness (-1..1), colour channels only; the editor's `hslApply`.
fn hsl_apply(rgb: [f32; 3], f: &Filter) -> [f32; 3] {
    let (r, g, b) = (rgb[0], rgb[1], rgb[2]);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    let d = max - min;
    let (mut h, mut s) = (0.0, 0.0);
    if d > 1e-6 {
        s = d / (1.0 - (2.0 * l - 1.0).abs()).max(1e-6);
        h = if max == r { ((g - b) / d) % 6.0 } else if max == g { (b - r) / d + 2.0 } else { (r - g) / d + 4.0 };
        h *= 60.0;
    }
    let h = (h + f.hue).rem_euclid(360.0);
    let s = (s * f.sat).clamp(0.0, 1.0);
    let l = (l + f.light).clamp(0.0, 1.0);
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = h / 60.0;
    let x = c * (1.0 - ((hp % 2.0) - 1.0).abs());
    let m = l - c / 2.0;
    let out = if hp < 1.0 { [c, x, 0.0] } else if hp < 2.0 { [x, c, 0.0] } else if hp < 3.0 { [0.0, c, x] }
        else if hp < 4.0 { [0.0, x, c] } else if hp < 5.0 { [x, 0.0, c] } else { [c, 0.0, x] };
    [out[0] + m, out[1] + m, out[2] + m]
}
fn apply_filter(te: &mut Texel, f: &Filter) {
    match f.kind.as_str() {
        "levels" => apply_levels(te, |v| level_at(f.lo, f.hi, f.gamma, f.out_lo, f.out_hi, v)),
        "hsl" => {
            if let Some((c, _)) = &mut te.color {
                let o = hsl_apply([c[0] / 255.0, c[1] / 255.0, c[2] / 255.0], f);
                *c = [o[0] * 255.0, o[1] * 255.0, o[2] * 255.0];
            }
            if let Some((c, _)) = &mut te.emissive {
                let o = hsl_apply([c[0] / 255.0, c[1] / 255.0, c[2] / 255.0], f);
                *c = [o[0] * 255.0, o[1] * 255.0, o[2] * 255.0];
            }
        },
        "contrast" => {
            let k = f.amount;
            apply_levels(te, |v| ((v / 255.0 - 0.5) * k + 0.5).clamp(0.0, 1.0) * 255.0);
        }
        _ => {}
    }
}
#[derive(Deserialize)]
struct Set { size: usize, channels: Vec<String>, layers: Vec<Layer>, #[serde(default)] folders: Vec<Folder>, /** AO baked from a high poly (paint.ts `TexSet.highAo`): tiles `set/<part>/0/ao`, [ao, coverage]. */ #[serde(default, rename = "highAo")] high_ao: bool }
#[derive(Deserialize)]
struct Part { name: String, #[serde(default = "yes")] visible: bool, #[serde(default)] normals: bool }
fn yes() -> bool { true }
#[derive(Deserialize, Default)]
struct DocParams { #[serde(default = "sharp")] sharp: f32 }
fn sharp() -> f32 { 45.0 }
#[derive(Deserialize)]
struct Doc { parts: Vec<Part>, #[serde(default)] sets: Vec<Option<Set>>, #[serde(default)] params: DocParams }

/// What the editor asks for: the project to render, the folder (None: the engine asks), the size, the texture
/// preset, file names' prefix, which parts, and where each asset's files are (URLs as the editor loads them).
#[derive(Deserialize)]
pub struct ExportReq {
    pub project: String,
    pub out: Option<String>,
    pub size: usize,
    #[serde(default = "generic")]
    pub preset: String,
    pub base: String,
    #[serde(default)]
    pub parts: Option<Vec<usize>>,
    /// Texels the paint is carried out past each island for the mip chain; None: max(4, size / 64).
    #[serde(default)]
    pub padding: Option<usize>,
    #[serde(default)]
    pub materials: HashMap<String, HashMap<String, String>>,
    #[serde(default)]
    pub decals: HashMap<String, String>,
    /// A relief decal's own maps (DECALmachine's): normal, ao_curv_height and masks, by decal id.
    #[serde(default)]
    pub reliefs: HashMap<String, ReliefMaps>,
    /// The FBX's file name, when the Pack carries one (blob `fbx`).
    pub fbx: Option<String>,
    /// The glTF binary's file name, when the Pack carries one (blob `glb`): its images name the maps this export
    /// writes, and they go into it (`embed_glb`), so the .glb is the whole asset in one file.
    #[serde(default)]
    pub glb: Option<String>,
    /// Da Vinci's showcase (its settings and pose): with an FBX, Blender builds `<base>.blend` from it (`showcase`).
    #[serde(default)]
    pub showcase: Option<serde_json::Value>,
    /// One atlas: the parts share one UV square without overlapping, so they go out as one set of maps (`{base}-…`)
    /// instead of a set per part that is mostly empty.
    #[serde(default)]
    pub atlas: bool,
    /// The maps to write, by suffix ("BaseColor", "Normal", "ORM"…); None writes every map the preset has. Ignored for
    /// a .glb or a Blender-ready export, whose material links name every map.
    #[serde(default)]
    pub maps: Option<Vec<String>>,
}
/// Where a relief decal's three maps are, as the editor loads them.
#[derive(Deserialize, Clone)]
pub struct ReliefMaps { pub normal: String, pub height: String, pub mask: String }
fn generic() -> String { "generic".into() }

#[derive(Serialize)]
pub struct ExportDone { pub dir: String, pub files: Vec<String>, #[serde(skip_serializing_if = "Option::is_none")] pub warning: Option<String> }

static PROGRESS: Mutex<String> = Mutex::new(String::new());
fn progress(s: impl Into<String>) { *PROGRESS.lock().unwrap() = s.into(); }
/// What the running export is doing ("" when idle), for the editor's busy line.
pub fn status() -> String { PROGRESS.lock().unwrap().clone() }

/// Where the editor's `/…` URLs live on disk: $BARISTA_PUBLIC, else `public/` beside the working directory.
fn public_dir() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("BARISTA_PUBLIC") { return Some(PathBuf::from(p)); }
    ["public", "../public"].iter().map(PathBuf::from).find(|p| p.is_dir())
}
fn file_of(url: &str) -> Option<PathBuf> {
    if !url.starts_with('/') || url.starts_with("//") { return None; } // blob:, data:, http: — not a file the engine can read
    let p = public_dir()?.join(url.trim_start_matches('/'));
    p.is_file().then_some(p)
}
fn decode(path: &Path) -> Result<Map, String> {
    let img = image::open(path).map_err(|e| format!("{}: {e}", path.display()))?.to_rgba8();
    Ok(Map { w: img.width() as usize, h: img.height() as usize, data: img.into_raw() })
}

/// Blend on 0..1 values before the layer's alpha (paint.ts `blended`, gpucomp.ts: the same set and maths).
fn blended(d: f32, s: f32, mode: &str) -> f32 {
    match mode {
        "darken" => d.min(s),
        "multiply" => d * s,
        "color-burn" => if s <= 0.0 { 0.0 } else { 1.0 - ((1.0 - d) / s).min(1.0) },
        "linear-burn" => (d + s - 1.0).max(0.0),
        "lighten" => d.max(s),
        "screen" => 1.0 - (1.0 - d) * (1.0 - s),
        "color-dodge" => if d <= 0.0 { 0.0 } else if s >= 1.0 { 1.0 } else { (d / (1.0 - s)).min(1.0) },
        "add" => (d + s).min(1.0),
        "overlay" => if d < 0.5 { 2.0 * d * s } else { 1.0 - 2.0 * (1.0 - d) * (1.0 - s) },
        "soft-light" => {
            let g = if d <= 0.25 { ((16.0 * d - 12.0) * d + 4.0) * d } else { d.sqrt() };
            if s <= 0.5 { d - (1.0 - 2.0 * s) * d * (1.0 - d) } else { d + (2.0 * s - 1.0) * (g - d) }
        }
        "hard-light" => if s < 0.5 { 2.0 * d * s } else { 1.0 - 2.0 * (1.0 - d) * (1.0 - s) },
        "linear-light" => (d + 2.0 * s - 1.0).clamp(0.0, 1.0),
        "difference" => (d - s).abs(),
        "exclusion" => d + s - 2.0 * d * s,
        "subtract" => (d - s).max(0.0),
        _ => s,
    }
}

/// Non-destructive mask adjustments (paint.ts `MaskFx`): the stored mask is remapped wherever it is read, so the
/// export and the editor agree and the mask's own pixels stay untouched.
#[derive(Deserialize, Clone)]
struct MaskFx {
    #[serde(default)]
    invert: bool,
    #[serde(default)]
    black: Option<f32>,
    #[serde(default)]
    white: Option<f32>,
    #[serde(default)]
    gamma: Option<f32>,
}
impl MaskFx {
    fn apply(&self, m: f32) -> f32 {
        let (b, w) = (self.black.unwrap_or(0.0), self.white.unwrap_or(1.0));
        let mut v = if w > b { ((m - b) / (w - b)).clamp(0.0, 1.0) } else if m >= w { 1.0 } else { 0.0 };
        v = v.powf(self.gamma.unwrap_or(1.0));
        if self.invert { 1.0 - v } else { v }
    }
}

/// How a layer gets its texels at the export size.
enum Src<'a> { Pixels, Fill(&'a Fill, &'a Material), Decal(DecalFrame, &'a [Map], &'a [String], Vec<f64>), Relief(ReliefFrame, &'a layers::Relief), Shape(layers::ShapeSrc<'a>), Bevel(layers::BevelSrc), Cage(layers::CageSrc<'a>), Gen(&'a Gen) }

/// One part's maps at size n: composite colour, roughness, metallic, normal, height, AO, and which texels are
/// painted (for the padding) and on the surface.
struct Out { color: Vec<[u8; 3]>, emissive: Vec<[u8; 3]>, rough: Vec<u8>, metal: Vec<u8>, normal: Vec<[u8; 3]>, height: Vec<u8>, user: Vec<u8>, opacity: Vec<u8>, ao: Vec<u8>, covered: Vec<bool>, owner: Vec<u32> }

#[allow(clippy::too_many_arguments)]
fn render(mesh: &Mesh, set: &Set, n: usize, span: f32, gen_span: f32, occ: Option<&Occlusion>, edges: Option<&Edges>, tiles: &dyn Fn(u32, &str, usize) -> Vec<u8>, assets: &Assets) -> Out {
    let owner = mesh.owners(n);
    let wn = set.size;
    let w_owner = mesh.owners(wn);
    let up = Up { n: wn, on: &w_owner };
    let on = |c: &str| set.channels.iter().any(|x| x == c);
    // decals always on top of the material stack (paint.ts `decalsLast`), whatever order an older file holds
    let hidden: std::collections::HashSet<&str> = set.folders.iter().filter(|f| !f.visible).map(|f| f.id.as_str()).collect();
    let mut shown: Vec<&Layer> = set.layers.iter()
        .filter(|l| l.visible && l.opacity > 0.0 && l.folder.as_deref().is_none_or(|f| !hidden.contains(f)))
        .collect();
    shown.sort_by_key(|l| l.decal.is_some());
    // each layer's working-res buffers, and how it renders here
    let bufs: Vec<HashMap<String, Vec<u8>>> = shown
        .iter()
        .map(|l| {
            let mut m: HashMap<String, Vec<u8>> = l.px.iter().map(|ch| (ch.clone(), tiles(l.id, ch, stride(ch)))).collect();
            if l.mask { m.insert("mask".into(), tiles(l.id, "mask", 1)); }
            if l.gen.as_ref().is_some_and(|g| g.clip) { m.insert("clip".into(), tiles(l.id, "clip", 1)); }
            m
        })
        .collect();
    let srcs: Vec<Src> = shown
        .iter()
        .map(|l| {
            if let Some(f) = &l.fill { if let Some(m) = assets.materials.get(&f.asset) { return Src::Fill(f, m); } }
            if let Some(d) = &l.decal { if let Some(sh) = &d.shape { return Src::Shape(layers::ShapeSrc::new(d, sh, span, mesh, n)); } }
            if let Some(d) = &l.decal { if let Some(r) = assets.reliefs.get(&d.asset) { return Src::Relief(ReliefFrame::new(d, span), r); } }
            if let Some(d) = &l.decal { if let Some(img) = assets.decals.get(&d.asset) { return Src::Decal(DecalFrame::new(d, span), img, &d.channels, layers::texel_sizes(mesh, n)); } }
            if let Some(b) = &l.bevel { return Src::Bevel(layers::BevelSrc::new(b, mesh.pos)); }
            if let Some(c) = &l.cage { return Src::Cage(layers::CageSrc::new(c, mesh, n)); }
            if let Some(g) = &l.gen { if occ.is_some() && edges.is_some() { return Src::Gen(g); } }
            Src::Pixels
        })
        .collect();
    let gen_values: Vec<Option<([f32; 3], f32, f32)>> = shown.iter().map(|l| l.gen.as_ref().map(|g| (layers::hex(&g.color), g.rough * 255.0, g.metal * 255.0))).collect();
    let writes = |l: &Layer, ch: &str| l.fill.as_ref().map(|f| &f.channels).or(l.decal.as_ref().map(|d| &d.channels)).is_none_or(|c| c.iter().any(|x| x == ch));
    let blend_of = |l: &Layer, ch: &str| l.blend.get(ch).cloned().unwrap_or_else(|| if ch == "height" { "add".into() } else { "normal".into() });
    let need_ao = occ.is_some();
    // AO from the high poly where the editor baked it, upsampled like hand paint; the fresh occlusion elsewhere
    let high_ao = set.high_ao.then(|| tiles(0, "ao", 2));
    let rows: Vec<_> = (0..n)
        .into_par_iter()
        .map(|y| {
            let mut row = (vec![[188u8; 3]; n], vec![128u8; n], vec![0u8; n], vec![[128u8, 128, 255]; n], vec![128u8; n], vec![255u8; n], vec![false; n], vec![[0u8; 3]; n], vec![0u8; n], vec![255u8; n]);
            let mut tmp = [0f32; 4];
            for x in 0..n {
                let t = owner[y * n + x];
                if t == NONE { continue; }
                let t = t as usize;
                let b = mesh.bary(t, n, x, y);
                let p = mesh.point(t, b);
                let nn = mesh.nrm[t];
                let (u, v) = ((x as f32 + 0.5) / n as f32, (y as f32 + 0.5) / n as f32);
                let from_high = high_ao.as_ref().and_then(|b| (up.sample(b, 2, false, u, v, &mut tmp) > 0.0).then(|| tmp[0] / 255.0));
                let ao = from_high.unwrap_or_else(|| if need_ao { occ.unwrap().ao(p, nn) } else { 1.0 });
                row.5[x] = (ao * 255.0).round() as u8;
                let (mut convex, mut concave) = (f32::NAN, f32::NAN);
                // every layer's texel, bottom first
                let texels: Vec<(Texel, f32)> = shown
                    .iter()
                    .enumerate()
                    .map(|(j, l)| {
                        let buf = &bufs[j];
                        let mask = buf.get("mask").map(|m| up.sample(m, 1, true, u, v, &mut tmp) * tmp[0] / 255.0).unwrap_or(1.0);
                        let mask = l.mask_fx.as_ref().map_or(mask, |fx| fx.apply(mask));
                        let mut te = match &srcs[j] {
                            Src::Fill(f, m) => fill_at(f, m, mesh, t, p, x, y, n, span),
                            Src::Decal(fr, img, ch, tx) => fr.at(img, mesh, t, p, ch, tx[t]),
                            Src::Relief(fr, maps) => fr.at(maps, mesh, t, p),
                            Src::Shape(sh) => sh.at(mesh, t, p),
                            Src::Bevel(b) => b.at(mesh, t, p),
                            Src::Cage(c) => c.at(mesh, t, p),
                            Src::Gen(g) => {
                                if convex.is_nan() { convex = edges.unwrap().dist(0, p); concave = edges.unwrap().dist(1, p); }
                                let clip = buf.get("clip").map(|m| up.sample(m, 1, true, u, v, &mut tmp) * tmp[0] / 255.0).unwrap_or(1.0);
                                let c = gen_at(g, ao, convex, concave, p, gen_span) * clip;
                                let (col, r, m) = gen_values[j].unwrap();
                                Texel { color: Some((col, c)), emissive: None, rough: Some((r, c)), metal: Some((m, c)), normal: None, height: None, user: None, opacity: None }
                            }
                            Src::Pixels => {
                                let mut te = Texel::default();
                                for (ch, px) in buf.iter().filter(|(k, _)| *k != "mask" && *k != "clip") {
                                    let a = up.sample(px, stride(ch), false, u, v, &mut tmp);
                                    match ch.as_str() {
                                        "color" => te.color = Some(([tmp[0], tmp[1], tmp[2]], a)),
                                        "emissive" => te.emissive = Some(([tmp[0], tmp[1], tmp[2]], a)),
                                        "rough" => te.rough = Some((tmp[0], a)),
                                        "metal" => te.metal = Some((tmp[0], a)),
                                        "normal" => te.normal = Some(([tmp[0], tmp[1], tmp[2]], a)),
                                        "height" => te.height = Some((tmp[0], a)),
                                        "user" => te.user = Some((tmp[0], a)),
                                        "opacity" => te.opacity = Some((tmp[0], a)),
                                        _ => {}
                                    }
                                }
                                te
                            }
                        };
                        if !writes(l, "color") { te.color = None; }
                        if !writes(l, "emissive") { te.emissive = None; }
                        if !writes(l, "rough") { te.rough = None; }
                        if !writes(l, "metal") { te.metal = None; }
                        if !writes(l, "normal") { te.normal = None; }
                        if !writes(l, "height") { te.height = None; }
                        if !writes(l, "user") { te.user = None; }
                        if !writes(l, "opacity") { te.opacity = None; }
                        if let Some(lv) = &l.levels { apply_levels(&mut te, |v| lv.at(v)); }
                        for f in &l.filters { apply_filter(&mut te, f); }
                        (te, l.opacity * mask)
                    })
                    .collect();
                // colour, roughness, metallic: each layer over what's below by its blend, at its alpha
                let mut col = [188f32; 3];
                let mut any = false;
                if on("color") {
                    for (j, (te, op)) in texels.iter().enumerate() {
                        if let Some((v, c)) = te.color {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            any = true;
                            let mode = blend_of(shown[j], "color");
                            for k in 0..3 { let d = col[k] / 255.0; col[k] = (d + (blended(d, v[k] / 255.0, &mode) - d) * a) * 255.0; }
                        }
                    }
                }
                row.0[x] = col.map(|c| c.clamp(0.0, 255.0).round() as u8);
                row.6[x] = any;
                // emissive over black, additive by default (the editor's `DEFAULT_BLEND.emissive`)
                if on("emissive") {
                    let mut e = [0f32; 3];
                    for (j, (te, op)) in texels.iter().enumerate() {
                        if let Some((v, c)) = te.emissive {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            let mode = blend_of(shown[j], "emissive");
                            for k in 0..3 { let d = e[k] / 255.0; e[k] = (d + (blended(d, v[k] / 255.0, &mode) - d) * a) * 255.0; }
                        }
                    }
                    row.7[x] = e.map(|c| c.clamp(0.0, 255.0).round() as u8);
                }
                // User: a spare grayscale map over black, like the editor's pass
                if on("user") {
                    let mut u = 0f32;
                    for (j, (te, op)) in texels.iter().enumerate() {
                        if let Some((v, c)) = te.user {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            let mode = blend_of(shown[j], "user");
                            let d = u / 255.0;
                            u = (d + (blended(d, v / 255.0, &mode) - d) * a) * 255.0;
                        }
                    }
                    row.8[x] = u.clamp(0.0, 255.0).round() as u8;
                }
                // Opacity: white = opaque, painted values replace it (the exported cut-out mask)
                if on("opacity") {
                    let mut o = 255f32;
                    for (j, (te, op)) in texels.iter().enumerate() {
                        if let Some((v, c)) = te.opacity {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            let mode = blend_of(shown[j], "opacity");
                            let d = o / 255.0;
                            o = (d + (blended(d, v / 255.0, &mode) - d) * a) * 255.0;
                        }
                    }
                    row.9[x] = o.clamp(0.0, 255.0).round() as u8;
                }
                for (ch, base, slot) in [("rough", 128.0, 1), ("metal", 0.0, 2)] {
                    let mut val: f32 = base;
                    if on(ch) {
                        for (j, (te, op)) in texels.iter().enumerate() {
                            if let Some((v, c)) = if ch == "rough" { te.rough } else { te.metal } {
                                let a = c * op;
                                if a > 0.0 { let d = val / 255.0; val = (d + (blended(d, v / 255.0, &blend_of(shown[j], ch)) - d) * a) * 255.0; }
                            }
                        }
                    }
                    if slot == 1 { row.1[x] = val.clamp(0.0, 255.0).round() as u8 } else { row.2[x] = val.clamp(0.0, 255.0).round() as u8 }
                }
                // normals: whiteout, never an average
                if on("normal") {
                    let (mut nx, mut ny, mut nz) = (0f32, 0f32, 1f32);
                    for (te, op) in &texels {
                        if let Some((v, c)) = te.normal {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            let (dx, dy, dz) = (v[0] / 127.5 - 1.0, v[1] / 127.5 - 1.0, v[2] / 127.5 - 1.0);
                            let r = bake::norm([nx + dx, ny + dy, nz * dz]);
                            nx += (r[0] - nx) * a; ny += (r[1] - ny) * a; nz += (r[2] - nz) * a;
                            let l = bake::norm([nx, ny, nz]);
                            (nx, ny, nz) = (l[0], l[1], l[2]);
                        }
                    }
                    row.3[x] = [nx, ny, nz].map(|c| ((c * 0.5 + 0.5) * 255.0).clamp(0.0, 255.0).round() as u8);
                }
                if on("height") {
                    let mut h: f32 = 128.0;
                    for (j, (te, op)) in texels.iter().enumerate() {
                        if let Some((v, c)) = te.height {
                            let a = c * op;
                            if a <= 0.0 { continue; }
                            let (d, s, mode) = (h / 255.0, v / 255.0, blend_of(shown[j], "height"));
                            let bl = if mode == "add" { (d + (s - 0.5)).clamp(0.0, 1.0) } else { blended(d, s, &mode) };
                            h = (d + (bl - d) * a) * 255.0;
                        }
                    }
                    row.4[x] = h.clamp(0.0, 255.0).round() as u8;
                }
            }
            row
        })
        .collect();
    let mut out = Out { color: vec![], emissive: vec![], rough: vec![], metal: vec![], normal: vec![], height: vec![], user: vec![], opacity: vec![], ao: vec![], covered: vec![], owner };
    for r in rows {
        out.color.extend(r.0); out.rough.extend(r.1); out.metal.extend(r.2); out.normal.extend(r.3); out.height.extend(r.4); out.ao.extend(r.5); out.covered.extend(r.6); out.emissive.extend(r.7); out.user.extend(r.8); out.opacity.extend(r.9);
    }
    out
}

fn stride(ch: &str) -> usize { if ch == "color" || ch == "emissive" || ch == "normal" { 4 } else { 2 } }

/// Carry the paint `p` texels out past its islands into the empty texture (paint.ts `bleed`): only texels off the
/// surface are written, so a face left bare stays bare; two islands meeting in a gap stop halfway.
fn pad(o: &mut Out, n: usize, p: usize) {
    let p = p.min(512);
    if p == 0 { return; }
    let mut seen: Vec<bool> = o.covered.clone();
    // only painted texels with an unpainted neighbour can spread (all of them would be 64M entries at 8K)
    let edge = |i: usize| { let (x, y) = (i % n, i / n); (x > 0 && !o.covered[i - 1]) || (x + 1 < n && !o.covered[i + 1]) || (y > 0 && !o.covered[i - n]) || (y + 1 < n && !o.covered[i + n]) };
    let mut front: Vec<usize> = (0..n * n).into_par_iter().filter(|&i| o.covered[i] && edge(i)).collect();
    for _ in 0..p {
        let mut next = Vec::new();
        for &i in &front {
            let (x, y) = (i % n, i / n);
            for (dx, dy) in [(1isize, 0isize), (-1, 0), (0, 1), (0, -1)] {
                let (nx, ny) = (x as isize + dx, y as isize + dy);
                if nx < 0 || ny < 0 || nx >= n as isize || ny >= n as isize { continue; }
                let j = ny as usize * n + nx as usize;
                if seen[j] { continue; }
                seen[j] = true;
                if o.owner[j] == NONE {
                    o.color[j] = o.color[i]; o.rough[j] = o.rough[i]; o.metal[j] = o.metal[i]; o.normal[j] = o.normal[i]; o.height[j] = o.height[i];
                }
                next.push(j);
            }
        }
        front = next;
    }
}

/// An n² image as PNG, rows flipped (texture row 0 is v = 0, an image's is the top).
fn png(path: &Path, n: usize, channels: usize, px: impl Fn(usize, &mut [u8]) + Sync) -> Result<(), String> {
    let f = std::io::BufWriter::new(std::fs::File::create(path).map_err(|e| format!("{}: {e}", path.display()))?);
    let mut data = vec![0u8; n * n * channels];
    data.par_chunks_mut(n * channels).enumerate().for_each(|(row, out)| {
        let y = n - 1 - row;
        for x in 0..n { px(y * n + x, &mut out[x * channels..(x + 1) * channels]); }
    });
    let color = [ExtendedColorType::L8, ExtendedColorType::La8, ExtendedColorType::Rgb8, ExtendedColorType::Rgba8][channels - 1];
    // Sub is what the png crate wrote by default; Adaptive is several times slower at 8K
    PngEncoder::new_with_quality(f, CompressionType::Fast, FilterType::Sub)
        .write_image(&data, n as u32, n as u32, color)
        .map_err(|e| e.to_string())
}

struct Assets { materials: HashMap<String, Material>, decals: HashMap<String, Vec<Map>>, reliefs: HashMap<String, layers::Relief> }

/// Decode every asset the request names that has a file on disk (the rest fall back to working-res pixels).
fn assets(req: &ExportReq) -> Assets {
    let materials = req
        .materials
        .iter()
        .filter_map(|(id, maps)| {
            let get = |k: &str| maps.get(k).and_then(|u| file_of(u)).and_then(|p| decode(&p).ok());
            let m = Material { basecolor: get("basecolor"), normal: get("normal"), roughness: get("roughness"), metallic: get("metallic"), height: get("height") };
            // a material whose colour map can't be read renders from its working-res pixels instead
            (m.basecolor.is_some() || !maps.contains_key("basecolor")).then(|| (id.clone(), m))
        })
        .collect();
    let decals = req.decals.iter().filter_map(|(id, u)| Some((id.clone(), layers::mips(decode(&file_of(u)?).ok()?)))).collect();
    let reliefs = req
        .reliefs
        .iter()
        .filter_map(|(id, m)| {
            let get = |u: &str| file_of(u).and_then(|p| decode(&p).ok());
            Some((id.clone(), layers::Relief { normal: get(&m.normal)?, height: get(&m.height)?, mask: get(&m.mask)? }))
        })
        .collect();
    Assets { materials, decals, reliefs }
}

/// Render and write every requested part's maps. Body: a Pack whose JSON is an `ExportReq` (blob `fbx`: the model).
pub fn export(body: &[u8]) -> Result<Option<ExportDone>, String> {
    let pack = Pack::decode(body)?;
    let req: ExportReq = serde_json::from_str(&pack.json).map_err(|e| e.to_string())?;
    let dir = match &req.out {
        Some(d) => PathBuf::from(d),
        None => match rfd::FileDialog::new().set_title("Export textures into…").pick_folder() { Some(d) => d, None => return Ok(None) },
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let blob = |name: &str| pack.blobs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_slice());
    let result = run(&req, &dir, blob("fbx"), blob("glb"));
    let result = result.map(|mut files| {
        // the maps and FBX are written either way: a Blender that is missing or fails is a warning, not a lost export
        let warning = match (&req.showcase, &req.fbx) {
            (Some(show), Some(fbx)) => match showcase(&dir, &req.base, fbx, show) { Ok(blend) => { files.push(blend); None } Err(e) => Some(e) },
            _ => None,
        };
        ExportDone { dir: dir.display().to_string(), files, warning }
    });
    progress("");
    result.map(Some)
}

/// Blender: $BARISTA_BLENDER, else the newest `Blender Foundation\Blender *` install, else `blender` on the PATH.
fn blender() -> PathBuf {
    if let Some(p) = std::env::var_os("BARISTA_BLENDER") { return PathBuf::from(p); }
    let root = PathBuf::from(std::env::var_os("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into())).join("Blender Foundation");
    let mut found: Vec<PathBuf> = std::fs::read_dir(root).into_iter().flatten().flatten().map(|e| e.path().join("blender.exe")).filter(|p| p.is_file()).collect();
    // "Blender 5.2" after "Blender 4.10": by the version numbers, not the text
    found.sort_by_key(|p| p.parent().and_then(|d| d.file_name()).map(|n| n.to_string_lossy().split(|c: char| !c.is_ascii_digit()).filter_map(|x| x.parse::<u32>().ok()).collect::<Vec<_>>()));
    found.pop().unwrap_or_else(|| PathBuf::from("blender"))
}

/// Da Vinci's showcase as a Blender project beside the export: `tools/blender-showcase.py` (built in) run headless on
/// the FBX just written, saving `<base>.blend` (turntable, open / close, softboxes, Cycles on the GPU). The script and
/// its job go in the export folder (the engine may run at low integrity, where the user's temp folder is read-only)
/// and are removed after.
fn showcase(dir: &Path, base: &str, fbx: &str, show: &serde_json::Value) -> Result<String, String> {
    progress("Building the Blender scene…");
    let blend = format!("{base}.blend");
    let (script, job) = (dir.join(".barista-showcase.py"), dir.join(".barista-showcase.json"));
    let mut spec = show.clone();
    spec["fbx"] = dir.join(fbx).display().to_string().into();
    spec["blend"] = dir.join(&blend).display().to_string().into();
    spec["name"] = base.into();
    std::fs::write(&script, include_str!("../../../tools/blender-showcase.py")).map_err(|e| e.to_string())?;
    std::fs::write(&job, spec.to_string()).map_err(|e| e.to_string())?;
    let exe = blender();
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["-b", "--factory-startup", "--python"]).arg(&script).arg("--").arg(&job);
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; cmd.creation_flags(0x0800_0000); } // CREATE_NO_WINDOW: no console flash from the app
    let out = cmd.output();
    let _ = (std::fs::remove_file(&script), std::fs::remove_file(&job), std::fs::remove_file(dir.join(format!("{blend}1"))));
    let out = out.map_err(|e| format!("Blender scene skipped: could not start {} ({e}). Install Blender or set BARISTA_BLENDER to blender.exe.", exe.display()))?;
    if out.status.success() && dir.join(&blend).is_file() { return Ok(blend); }
    let log = String::from_utf8_lossy(&out.stderr).lines().chain(String::from_utf8_lossy(&out.stdout).lines()).filter(|l| l.contains("Error")).last().unwrap_or("").to_owned();
    Err(format!("Blender scene failed ({}): {log}", exe.display()))
}

/// One set of maps (`prefix`-BaseColor.png and so on) for the preset: a part's own, or the atlas's.
#[allow(clippy::too_many_arguments)]
fn write_maps(dir: &Path, req: &ExportReq, out: &Out, n: usize, prefix: &str, channels: &[String], has_ao: bool, files: &mut Vec<String>) -> Result<(), String> {
    // Per-map selection: only the requested maps go out. A .glb or a Blender-ready FBX names every map in its
    // material, so those always write the full set.
    let only = if req.glb.is_some() || req.fbx.is_some() || req.preset == "blender" { None } else { req.maps.as_deref() };
    let wanted = |suffix: &str| only.is_none_or(|m| m.iter().any(|x| x == suffix));
    let mut write = |suffix: &str, ch: usize, f: &(dyn Fn(usize, &mut [u8]) + Sync)| -> Result<(), String> {
        if !wanted(suffix) { return Ok(()); }
        let file = format!("{prefix}-{suffix}.png");
        png(&dir.join(&file), n, ch, f)?;
        files.push(file);
        Ok(())
    };
    let on = |c: &str| channels.iter().any(|x| x == c);
    // a set with an Opacity channel puts it in BaseColor's alpha too: glTF's alpha lives there, and Blender's FBX
    // importer reads TransparentColor's alpha (the editor links it to this file)
    if on("opacity") {
        write("BaseColor", 4, &|i, o| { o[..3].copy_from_slice(&out.color[i]); o[3] = out.opacity[i] })?;
    } else {
        write("BaseColor", 3, &|i, o| o.copy_from_slice(&out.color[i]))?;
    }
    match req.preset.as_str() {
        "unreal" => {
            write("Normal", 3, &|i, o| { let v = out.normal[i]; o.copy_from_slice(&[v[0], 255 - v[1], v[2]]) })?;
            write("ORM", 3, &|i, o| o.copy_from_slice(&[out.ao[i], out.rough[i], out.metal[i]]))?;
            if on("height") { write("Height", 1, &|i, o| o[0] = out.height[i])?; }
        }
        "unity-hdrp" => {
            write("Normal", 3, &|i, o| o.copy_from_slice(&out.normal[i]))?;
            write("MaskMap", 4, &|i, o| o.copy_from_slice(&[out.metal[i], out.ao[i], 0, 255 - out.rough[i]]))?;
            if on("height") { write("Height", 1, &|i, o| o[0] = out.height[i])?; }
        }
        "unity-urp" => {
            write("Normal", 3, &|i, o| o.copy_from_slice(&out.normal[i]))?;
            write("MetallicSmoothness", 4, &|i, o| o.copy_from_slice(&[out.metal[i], 0, 0, 255 - out.rough[i]]))?;
            if on("height") { write("Height", 1, &|i, o| o[0] = out.height[i])?; }
        }
        _ => {
            if on("rough") { write("Roughness", 1, &|i, o| o[0] = out.rough[i])?; }
            if on("metal") { write("Metallic", 1, &|i, o| o[0] = out.metal[i])?; }
            if on("normal") { write("Normal", 3, &|i, o| o.copy_from_slice(&out.normal[i]))?; }
            if on("height") { write("Height", 1, &|i, o| o[0] = out.height[i])?; }
            if on("emissive") { write("Emissive", 3, &|i, o| o.copy_from_slice(&out.emissive[i]))?; }
            if on("user") { write("User", 1, &|i, o| o[0] = out.user[i])?; }
            if on("opacity") { write("Opacity", 1, &|i, o| o[0] = out.opacity[i])?; }
            if has_ao { write("AmbientOcclusion", 1, &|i, o| o[0] = out.ao[i])?; }
            write("ORM", 3, &|i, o| o.copy_from_slice(&[out.ao[i], out.rough[i], out.metal[i]]))?;
        }
    }
    // Opacity is the composite's coverage, an extra output channel (not a painted map): the generic set can write it,
    // a .glb / Blender export cannot (its material does not name it).
    if !on("opacity") && (req.preset.is_empty() || req.preset == "generic") && req.glb.is_none() && req.fbx.is_none()
        && only.is_none_or(|m| m.iter().any(|x| x == "Opacity")) {
        let file = format!("{prefix}-Opacity.png");
        png(&dir.join(&file), n, 1, &|i: usize, o: &mut [u8]| o[0] = if out.covered[i] { 255 } else { 0 })?;
        files.push(file);
    }
    Ok(())
}

/// The editor's .glb with every image it names by URI that sits in `dir` moved into its binary chunk (a buffer view
/// each, `image/png`); an image whose file isn't there keeps its URI.
pub fn embed_glb(dir: &Path, glb: &[u8]) -> Result<Vec<u8>, String> {
    let word = |i: usize| glb.get(i..i + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize).ok_or("a truncated .glb");
    if word(0)? != 0x4654_6c67 { return Err("not a .glb".into()); }
    let jl = word(12)?;
    let mut json: serde_json::Value = serde_json::from_slice(glb.get(20..20 + jl).ok_or("a truncated .glb")?).map_err(|e| e.to_string())?;
    let mut bin = if glb.len() > 28 + jl { glb[28 + jl..28 + jl + word(20 + jl)?].to_vec() } else { vec![] };
    let mut views = json["bufferViews"].as_array().cloned().unwrap_or_default();
    if let Some(images) = json["images"].as_array_mut() {
        for img in images {
            let Some(uri) = img["uri"].as_str() else { continue };
            let Ok(data) = std::fs::read(dir.join(uri)) else { continue };
            views.push(serde_json::json!({ "buffer": 0, "byteOffset": bin.len(), "byteLength": data.len() }));
            bin.extend_from_slice(&data);
            bin.resize(bin.len().div_ceil(4) * 4, 0);
            *img = serde_json::json!({ "bufferView": views.len() - 1, "mimeType": "image/png", "name": uri });
        }
    }
    json["bufferViews"] = views.into();
    json["buffers"] = serde_json::json!([{ "byteLength": bin.len() }]);
    let mut text = json.to_string().into_bytes();
    text.resize(text.len().div_ceil(4) * 4, b' ');
    let mut out = Vec::with_capacity(28 + text.len() + bin.len());
    for w in [0x4654_6c67, 2, 28 + text.len() + bin.len(), text.len(), 0x4e4f_534a] { out.extend_from_slice(&(w as u32).to_le_bytes()); }
    out.extend_from_slice(&text);
    for w in [bin.len(), 0x004e_4942] { out.extend_from_slice(&(w as u32).to_le_bytes()); }
    out.extend_from_slice(&bin);
    Ok(out)
}

fn run(req: &ExportReq, dir: &Path, fbx: Option<&[u8]>, glb: Option<&[u8]>) -> Result<Vec<String>, String> {
    progress("Reading the project…");
    let project = load(Path::new(&req.project))?.pack;
    let doc: Doc = serde_json::from_str(&project.json).map_err(|e| format!("project document: {e}"))?;
    let blobs: HashMap<&str, &[u8]> = project.blobs.iter().map(|(k, v)| (k.as_str(), v.as_slice())).collect();
    let floats = |name: &str| -> Result<Vec<f32>, String> {
        let b = blobs.get(name).ok_or_else(|| format!("the project has no {name}"))?;
        Ok(b.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect())
    };
    let n = req.size.clamp(16, 16384);
    let positions: Vec<Vec<f32>> = (0..doc.parts.len()).map(|i| floats(&format!("out/{i}/positions"))).collect::<Result<_, _>>()?;
    let casters: Vec<&[f32]> = doc.parts.iter().zip(&positions).filter(|(p, _)| p.visible).map(|(_, q)| q.as_slice()).collect();
    // fills and decals size against the whole model's box diagonal, generators against its bounding sphere (as the editor)
    let (lo, hi) = positions.iter().flat_map(|p| p.chunks_exact(3)).fold(([f32::MAX; 3], [f32::MIN; 3]), |(mut lo, mut hi), v| {
        for k in 0..3 { lo[k] = lo[k].min(v[k]); hi[k] = hi[k].max(v[k]); }
        (lo, hi)
    });
    let diag = { let d = bake::sub(hi, lo); bake::dot(d, d).sqrt().max(1e-6) };
    let gen_span = 2.0 * bake::sphere(&casters).1;
    progress("Loading materials and decals…");
    let assets = assets(req);
    let wanted: Vec<usize> = req.parts.clone().unwrap_or_else(|| (0..doc.parts.len()).collect());
    let todo: Vec<usize> = wanted.into_iter().filter(|&i| doc.sets.get(i).is_some_and(|s| s.is_some())).collect();
    let needs_ao = req.preset != "unity-urp" || todo.iter().any(|&i| doc.sets[i].as_ref().unwrap().layers.iter().any(|l| l.gen.is_some()));
    let occ = needs_ao.then(|| { progress("Baking ambient occlusion views…"); Occlusion::new(&casters) });
    let mut files = vec![];
    let (mut atlas, mut channels): (Option<Out>, Vec<String>) = (None, vec![]);
    for (k, &i) in todo.iter().enumerate() {
        let set = doc.sets[i].as_ref().unwrap();
        let name = &doc.parts[i].name;
        let label = format!("{name} ({} of {})", k + 1, todo.len());
        progress(format!("Rendering {label} at {n}×{n}…"));
        let uv = floats(&format!("part/{i}/uv"))?;
        let mesh = Mesh::new(&positions[i], &uv);
        // wear and dirt where the shading breaks (bake.ts `isHard`): the file's normals, else the Sharp edges angle
        let edges = if set.layers.iter().any(|l| l.gen.is_some()) {
            let normals = if doc.parts[i].normals {
                let ints = |name: &str| -> Result<Vec<i32>, String> {
                    let b = blobs.get(name).ok_or_else(|| format!("the project has no {name}"))?;
                    Ok(b.chunks_exact(4).map(|c| i32::from_le_bytes(c.try_into().unwrap())).collect())
                };
                Some(bake::out_normals(&positions[i], &ints(&format!("out/{i}/source"))?, &floats(&format!("part/{i}/soup"))?, &floats(&format!("part/{i}/normals"))?))
            } else { None };
            Some(Edges::new(&positions[i], 0.05 * gen_span, normals.as_deref(), doc.params.sharp))
        } else { None };
        // tiles back into one working-res buffer per layer channel
        let tiles = |id: u32, what: &str, st: usize| -> Vec<u8> {
            let wn = set.size;
            let t = wn.min(256);
            let mut buf = vec![0u8; wn * wn * st];
            for ty in 0..wn / t {
                for tx in 0..wn / t {
                    if let Some(data) = blobs.get(format!("set/{i}/{id}/{what}/{tx}_{ty}").as_str()) {
                        for y in 0..t { buf[((ty * t + y) * wn + tx * t) * st..((ty * t + y) * wn + tx * t + t) * st].copy_from_slice(&data[y * t * st..(y + 1) * t * st]); }
                    }
                }
            }
            buf
        };
        let mut out = render(&mesh, set, n, diag, gen_span, occ.as_ref(), edges.as_ref(), &tiles, &assets);
        if req.atlas {
            // each part's surface into the shared square (the islands don't overlap; the first part on a texel keeps it)
            progress(format!("Merging {label} into the atlas…"));
            match &mut atlas {
                None => atlas = Some(out),
                Some(a) => {
                    for t in 0..n * n {
                        if out.owner[t] == layers::NONE || a.owner[t] != layers::NONE { continue; }
                        a.color[t] = out.color[t]; a.emissive[t] = out.emissive[t]; a.rough[t] = out.rough[t]; a.metal[t] = out.metal[t]; a.normal[t] = out.normal[t];
                        a.height[t] = out.height[t]; a.user[t] = out.user[t]; a.opacity[t] = out.opacity[t]; a.ao[t] = out.ao[t]; a.covered[t] = out.covered[t]; a.owner[t] = out.owner[t];
                    }
                }
            }
            for c in &set.channels { if !channels.contains(c) { channels.push(c.clone()); } }
            continue;
        }
        progress(format!("Padding {label}…"));
        pad(&mut out, n, req.padding.unwrap_or((n / 64).max(4)));
        progress(format!("Writing {label}…"));
        write_maps(dir, req, &out, n, &format!("{}-{name}", req.base), &set.channels, occ.is_some(), &mut files)?;
    }
    if let Some(mut a) = atlas {
        progress("Padding the atlas…");
        pad(&mut a, n, req.padding.unwrap_or((n / 64).max(4)));
        progress("Writing the atlas…");
        write_maps(dir, req, &a, n, &req.base, &channels, occ.is_some(), &mut files)?;
    }
    if let (Some(name), Some(bytes)) = (&req.fbx, fbx) {
        std::fs::write(dir.join(name), bytes).map_err(|e| e.to_string())?;
        files.push(name.clone());
    }
    if let (Some(name), Some(bytes)) = (&req.glb, glb) {
        progress("Packing the .glb…");
        std::fs::write(dir.join(name), embed_glb(dir, bytes)?).map_err(|e| e.to_string())?;
        // the maps are inside it: a glTF export is the one file (an FBX alongside still links the PNGs)
        if req.fbx.is_none() {
            for f in files.drain(..) { let _ = std::fs::remove_file(dir.join(f)); }
        }
        files.push(name.clone());
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::save;

    /// The editor's `levelValue`: mid grey under a 0.6 input black point is 0, identity leaves it at 128.
    #[test]
    fn levels_match_the_editor() {
        let cut = Levels { lo: 0.6, hi: 1.0, gamma: 1.0, out_lo: 0.0, out_hi: 1.0 };
        assert_eq!(cut.at(128.0).round() as u8, 0);
        let id = Levels { lo: 0.0, hi: 1.0, gamma: 1.0, out_lo: 0.0, out_hi: 1.0 };
        assert_eq!(id.at(128.0).round() as u8, 128);
        // filter stack: HSL +120° turns red green (paint.check.ts)
        let hsl = Filter { kind: "hsl".into(), lo: 0.0, hi: 0.0, gamma: 0.0, out_lo: 0.0, out_hi: 0.0, hue: 120.0, sat: 1.0, light: 0.0, amount: 1.0 };
        let o = hsl_apply([1.0, 0.0, 0.0], &hsl);
        assert!((o[1] - 1.0).abs() < 1e-3 && o[0].abs() < 1e-3 && o[2].abs() < 1e-3, "hsl: {o:?}");
        // contrast 2 around mid grey: 32 → 0, 224 → 255 (paint.check.ts)
        let mut te = Texel::default();
        te.color = Some(([32.0, 32.0, 32.0], 1.0));
        let c = Filter { kind: "contrast".into(), lo: 0.0, hi: 0.0, gamma: 0.0, out_lo: 0.0, out_hi: 0.0, hue: 0.0, sat: 0.0, light: 0.0, amount: 2.0 };
        apply_filter(&mut te, &c);
        assert_eq!(te.color.unwrap().0[0], 0.0);
    }

    /// A box's top (normal +z) meeting its side (+x) at a 90° edge: the same numbers as paint.check.ts's bevel block —
    /// a round bevel leans 30° at half the radius and nothing past it, a chamfer 45°, and a 100° threshold skips it.
    #[test]
    fn bevel_matches_the_editor() {
        let bx: [f32; 36] = [0., 0., 1., 1., 0., 1., 1., 1., 1., 0., 0., 1., 1., 1., 1., 0., 1., 1., 1., 0., 1., 1., 0., 0., 1., 1., 0., 1., 0., 1., 1., 1., 0., 1., 1., 1.];
        let b = |profile: &str, angle: f32| Bevel { radius: 0.1, profile: profile.into(), angle, concave: false };
        let lean = |src: &layers::BevelSrc, x: f32| src.normal([x, 0.5, 1.0], [0.0, 0.0, 1.0]).map(|n| n[0].atan2(n[2]).to_degrees());
        let round = layers::BevelSrc::new(&b("round", 30.0), &bx);
        // 45° − asin(½ sin 45°) at r/2, 45° at the edge (paint.check.ts)
        let r2 = 45.0 - (0.5 * std::f32::consts::FRAC_1_SQRT_2).asin().to_degrees();
        assert!((lean(&round, 0.95).unwrap() - r2).abs() < 1e-3, "round at r/2: {:?}", lean(&round, 0.95));
        assert!((lean(&round, 1.0).unwrap() - 45.0).abs() < 1e-3, "round at the edge");
        assert!(lean(&round, 0.85).is_none(), "past the radius");
        assert!(round.normal([0.99, 0.5, 0.95], [0.0, 0.0, 1.0]).is_none(), "a parallel face below the edge");
        let chamfer = layers::BevelSrc::new(&b("chamfer", 30.0), &bx);
        assert!((lean(&chamfer, 0.95).unwrap() - 45.0).abs() < 1e-3, "chamfer");
        assert!(lean(&layers::BevelSrc::new(&b("round", 100.0), &bx), 0.95).is_none(), "under the threshold");
        // the edge cut into 4 segments leans the same all along (summed, each vertex beaded)
        let strips: Vec<f32> = (0..4).flat_map(|i| {
            let (y0, y1) = (i as f32 / 4.0, (i + 1) as f32 / 4.0);
            [0., y0, 1., 1., y0, 1., 1., y1, 1., 0., y0, 1., 1., y1, 1., 0., y1, 1., 1., y0, 1., 1., y0, 0., 1., y1, 0., 1., y0, 1., 1., y1, 0., 1., y1, 1.]
        }).collect();
        let split = layers::BevelSrc::new(&b("round", 30.0), &strips);
        for y in [0.1f32, 0.25, 0.26, 0.5] {
            let n = split.normal([0.95, y, 1.0], [0.0, 0.0, 1.0]).unwrap();
            assert!((n[2].acos().to_degrees() - r2).abs() < 1e-3, "split edge at y {y}: {n:?}");
        }
    }

    /// A relief decal's normal / height / mask maps, sampled as paint.check.ts's relief block does: a normal map
    /// 45° toward the mark's right tilts the Normal, a height of 0.4 lowers the Height, and the mask is the coverage.
    #[test]
    fn relief_maps_write_normal_and_height() {
        let d = Decal {
            asset: "dm-check".into(), center: [0.5, 0.5, 0.0], normal: [0.0, 0.0, 1.0], up: [0.0, 1.0, 0.0],
            width: 1.0, rotation: 0.0, aspect: 1.0, tint: "#ffffff".into(), roughness: 0.5, metallic: 0.0,
            channels: vec!["normal".into(), "height".into()], flip_h: false, flip_v: false, engrave: 0.0,
            shape: None, wrap: false, rim: None, relief_normal: Some(1.0), relief_height: Some(1.0),
        };
        let map = |r: u8, g: u8, b: u8| Map { w: 2, h: 2, data: (0..16).map(|i| [r, g, b, 255][i % 4]).collect() };
        let maps = layers::Relief { normal: map(255, 128, 255), height: map(255, 0, 102), mask: map(255, 0, 0) };
        let pos: [f32; 18] = [0., 0., 0., 1., 0., 0., 1., 1., 0., 0., 0., 0., 1., 1., 0., 0., 1., 0.];
        let uv: [f32; 12] = [0., 0., 1., 0., 1., 1., 0., 0., 1., 1., 0., 1.];
        let mesh = Mesh::new(&pos, &uv);
        let fr = ReliefFrame::new(&d, 1.0);
        let te = fr.at(&maps, &mesh, 0, [0.5, 0.5, 0.0]);
        let (n, a) = te.normal.expect("normal");
        assert!((n[0] - 217.66).abs() <= 1.0 && (n[1] - 127.85).abs() <= 1.0 && (n[2] - 217.66).abs() <= 1.0, "{n:?}");
        assert_eq!(a, 1.0);
        let (h, hc) = te.height.expect("height");
        assert!((h - 103.0).abs() <= 1.0, "height {h}");
        assert_eq!(hc, 1.0);
        // the mask's red channel is the mark: nothing under it, nothing written
        let off = layers::Relief { normal: map(255, 128, 255), height: map(255, 0, 102), mask: map(0, 0, 0) };
        let te = fr.at(&off, &mesh, 0, [0.5, 0.5, 0.0]);
        assert!(te.normal.is_none() && te.height.is_none(), "outside the mask");
    }

    /// The engine draws a grip texture as the editor does: paint.ts `shapeHeight` at the same points (from Node).
    #[test]
    fn shape_relief_matches_the_editor() {
        let sh = |p: &str| Shape { pattern: p.into(), corner: 0.2, border: 0.06, depth: 0.03, cell: 0.05, amount: 0.012, outline: None, ..Default::default() };
        let pts = [(0.3079, 0.2233), (-0.1728, 0.5644), (0.0044, 0.3288), (0.2237, 0.6699), (0.1085, -0.0205), (0.47, 0.2)];
        let want = [
            ("stipple", [0.003171373, 0.005149145, 0.006135595, 0.004268161, 0.01070719, -0.03]),
            ("grooves", [-0.011727217, -0.002837988, -0.010657637, -0.009618804, -0.010131935, -0.03]),
            ("checker", [0.004714192, 0.010213977, 0.00690817, 0.007445302, 0.004215948, -0.03]),
            ("pyramid", [0.004484739, 0.012, 0.000145509, 0.012, 0.005550375, -0.03]),
        ];
        for (p, w) in want {
            for (&(x, y), w) in pts.iter().zip(w) {
                let h = layers::shape_height(&sh(p), x, y, 0.5, 1.0).unwrap();
                assert!((h - w).abs() < 2e-5, "{p} at ({x}, {y}): engine {h}, editor {w}");
            }
            assert!(layers::shape_height(&sh(p), 0.6, 0.0, 0.5, 1.0).is_none(), "{p}: nothing outside the outline");
        }
        // a free outline with rounded corners
        let sh = Shape { pattern: "stipple".into(), corner: 0.08, border: 0.05, depth: 0.02, cell: 0.04, amount: 0.01, outline: Some(vec![[-1.0, -1.0], [0.8, -0.9], [1.0, 0.4], [0.0, 1.0], [-0.6, 0.3]]), ..Default::default() };
        let pts = [(0.0, 0.0), (0.1, -0.2), (-0.3, 0.1), (0.35, 0.2), (0.42, -0.4), (-0.45, -0.45), (0.2, 0.6), (0.6, 0.6)];
        let want = [Some(0.0), Some(0.0), Some(-0.019924021), Some(0.001377607), Some(-0.006470219), None, None, None];
        for (&(x, y), w) in pts.iter().zip(want) {
            let h = layers::shape_height(&sh, x, y, 0.5, 0.7);
            assert!(match (h, w) { (Some(h), Some(w)) => (h - w).abs() < 2e-5, (None, None) => true, _ => false }, "outline at ({x}, {y}): engine {h:?}, editor {w:?}");
        }

    }

    /// A cage's coverage and solid relief give the editor's numbers (paint.check.ts pins the same), and ribs run on
    /// right round a tube: one height per row whatever the angle, the UV seam included, leaning only along it.
    #[test]
    fn cage_matches_the_editor() {
        let (s, co) = (0.3f32.sin(), 0.3f32.cos());
        let cage = |kind: &str, profile: &str, invert: bool| Cage {
            center: [0.2, -0.1, 0.3], half: [0.4, 1.2, 0.6], rot: [s * 0.6, s * 0.8, 0.0, co], falloff: 0.15, invert, kind: kind.into(),
            tint: "#ffffff".into(), roughness: 0.5, metallic: 0.0, pitch: 0.37, width: if kind == "knurl" { 0.45 } else { 0.8 },
            depth: if kind == "knurl" { -0.02 } else { 0.02 }, profile: Some(profile.into()),
        };
        let pts = [[0.25, 0.3, 0.2], [-0.1, -0.7, 0.45], [0.5, 0.9, 0.1], [0.3, 0.05, 0.8], [0.9, 0.2, -0.4]];
        let cover = [1.0, 0.0297344555, 0.0, 1.0, 0.0];
        let pinned: [(&str, &str, bool, [f64; 5]); 4] = [
            ("ribs", "round", false, [0.0, 0.0198449401, 0.0195711364, 0.00867729223, 0.0166201772]),
            ("flutes", "v", false, [0.00921553557, 0.0155767208, 0.000675080950, 0.0138918569, 0.0179563146]),
            ("knurl", "square", true, [-0.02, 0.0, -0.02, -0.02, 0.0]),
            ("ribs", "chamfer", false, [0.0, 0.02, 0.02, 0.00440097426, 0.0197218141]),
        ];
        let tube_uv = [0.0f32; 6];
        let flat = Mesh::new(&[0.0; 9], &tube_uv);
        for (kind, profile, invert, hs) in pinned {
            let c = cage(kind, profile, invert);
            let src = layers::CageSrc::new(&c, &flat, 4);
            for (k, p) in pts.iter().enumerate() {
                let q = src.local_of(*p);
                let (h, a) = (layers::cage_height(&c, q), layers::cage_cover(&c, q));
                // f32 centre and rotation in the engine, f64 in the editor
                assert!((h - hs[k]).abs() < 2e-5, "{kind} {profile} at {p:?}: engine {h}, editor {}", hs[k]);
                let want = if invert { 1.0 - cover[k] } else { cover[k] };
                assert!((a - want).abs() < 2e-4, "{kind} cover at {p:?}: engine {a}, editor {want}");
            }
        }
        // the tube of paint.check.ts: radius 1 along y, its seam at u = 0 / 1
        let seg = 48;
        let (mut pos, mut uv) = (vec![], vec![]);
        for i in 0..seg {
            let (a0, a1) = (i as f32 / seg as f32 * std::f32::consts::TAU, (i + 1) as f32 / seg as f32 * std::f32::consts::TAU);
            let p = |a: f32, y: f32| [a.cos(), y, -a.sin()];
            for q in [p(a0, -1.0), p(a1, -1.0), p(a1, 1.0), p(a0, -1.0), p(a1, 1.0), p(a0, 1.0)] { pos.extend_from_slice(&q); }
            let (u0, u1) = (i as f32 / seg as f32, (i + 1) as f32 / seg as f32);
            uv.extend_from_slice(&[u0, 0.0, u1, 0.0, u1, 1.0, u0, 0.0, u1, 1.0, u0, 1.0]);
        }
        let mesh = Mesh::new(&pos, &uv);
        let c = Cage { center: [0.0; 3], half: [1.1, 1.5, 1.1], rot: [0.0, 0.0, 0.0, 1.0], falloff: 0.0, pitch: 0.2, width: 0.5, depth: 0.03, ..cage("ribs", "round", false) };
        let n = 128;
        let src = layers::CageSrc::new(&c, &mesh, n);
        let owner = mesh.owners(n);
        let (mut spread, mut lo, mut hi, mut lean) = (0f32, 255f32, 0f32, 0f32);
        for y in 2..n - 2 {
            let (mut a, mut b) = (255f32, 0f32);
            for x in 0..n {
                let t = owner[y * n + x] as usize;
                let te = src.at(&mesh, t, mesh.point(t, mesh.bary(t, n, x, y)));
                let (h, cov) = te.height.unwrap();
                assert_eq!(cov, 1.0, "the whole tube is inside the box");
                let h = h.round();
                a = a.min(h); b = b.max(h); lo = lo.min(h); hi = hi.max(h);
                lean = lean.max((te.normal.unwrap().0[0] - 127.5).abs());
            }
            spread = spread.max(b - a);
        }
        assert!(spread <= 1.0, "one height right round each row: {spread}");
        assert!(lo <= 130.0 && hi >= 250.0, "the ribs stand up along the tube: {lo}..{hi}");
        assert!(lean <= 1.5, "the normal leans only along the tube: {lean}");
    }

    /// Lines (open and closed), fasteners and pads give the editor's numbers (paint.ts `shapeHeight`).
    #[test]
    fn relief_kinds_match_the_editor() {
        let same = |h: Option<f32>, w: Option<f32>| match (h, w) { (Some(h), Some(w)) => (h - w).abs() < 3e-5, (None, None) => true, _ => false };
        let cases: Vec<(Shape, f32, f32, Vec<(f32, f32, Option<f32>)>)> = vec![
            (Shape { pattern: "groove".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: false, profile: Some("v".into()), head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(-0.0241876181)), (-0.25, 0.0, Some(-0.0300000000)), (0.25, 0.1, Some(-0.0282144679)), (0.45, -0.12, Some(-0.0196439138)), (-0.48, -0.33, Some(-0.0276750472)), (0.1, 0.3, Some(-0.0128588919)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "groove".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: true, profile: Some("square".into()), head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, None), (-0.25, 0.0, Some(-0.0300000000)), (0.25, 0.1, Some(-0.0300000000)), (0.45, -0.12, None), (-0.48, -0.33, None), (0.1, 0.3, None), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "bead".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: false, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(0.0398657201)), (-0.25, 0.0, Some(0.0311979398)), (0.25, 0.1, Some(0.0349464481)), (0.45, -0.12, Some(0.0338302506)), (-0.48, -0.33, Some(0.0303269912)), (0.1, 0.3, Some(0.0249598823)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "bead".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: true, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, None), (-0.25, 0.0, Some(0.0419879102)), (0.25, 0.1, Some(0.0375460401)), (0.45, -0.12, None), (-0.48, -0.33, None), (0.1, 0.3, None), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "stitch".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: false, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(0.0125865859)), (-0.25, 0.0, Some(0.0238605591)), (0.25, 0.1, Some(0.0211147352)), (0.45, -0.12, Some(-0.0113644532)), (-0.48, -0.33, Some(0.0234181309)), (0.1, 0.3, Some(-0.0102588587)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "stitch".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: true, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(-0.000610085878)), (-0.25, 0.0, Some(-0.0120000000)), (0.25, 0.1, Some(0.0160918635)), (0.45, -0.12, None), (-0.48, -0.33, None), (0.1, 0.3, Some(-0.00512925967)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "rivets".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: false, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(0.0299115559)), (-0.25, 0.0, Some(0.0218674618)), (0.25, 0.1, Some(0.0194970058)), (0.45, -0.12, Some(0.0288115910)), (-0.48, -0.33, Some(0.0262972912)), (0.1, 0.3, Some(0.0295145620)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "rivets".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: true, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, None), (-0.25, 0.0, Some(0.0180824371)), (0.25, 0.1, Some(0.0196630992)), (0.45, -0.12, None), (-0.48, -0.33, None), (0.1, 0.3, None), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "scratch".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: false, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, Some(-0.0134257954)), (-0.25, 0.0, Some(-0.0243841853)), (0.25, 0.1, Some(-0.0162468713)), (0.45, -0.12, Some(-0.00340895225)), (-0.48, -0.33, Some(-0.00444765676)), (0.1, 0.3, Some(0.000944724287)), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "scratch".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: 0.012, outline: Some(vec![[-1.0, -0.5], [0.0, 0.5], [1.0, -0.2]]), closed: true, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.7, vec![(0.0, 0.33, None), (-0.25, 0.0, Some(-0.0258202901)), (0.25, 0.1, Some(-0.0176001229)), (0.45, -0.12, None), (-0.48, -0.33, None), (0.1, 0.3, None), (0.3, 0.3, None), (-0.5, 0.05, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("dome".into()), drive: Some("none".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.199839920)), (0.3, 0.05, Some(0.166996063)), (0.1, 0.4, Some(0.130509668)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.162898332)), (0.45, -0.1, Some(0.101967734)), (0.0, 0.2, Some(0.186642422)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("pan".into()), drive: Some("phillips".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.0554725225)), (0.3, 0.05, Some(0.196657498)), (0.1, 0.4, Some(0.159738265)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.195290449)), (0.45, -0.1, Some(0.112868339)), (0.0, 0.2, Some(0.0977551513)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("pan".into()), drive: Some("pozi".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.0554725225)), (0.3, 0.05, Some(0.196657498)), (0.1, 0.4, Some(0.159738265)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.195290449)), (0.45, -0.1, Some(0.112868339)), (0.0, 0.2, Some(0.0977551513)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("flat".into()), drive: Some("slot".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(-0.150000000)), (0.3, 0.05, Some(0.00000000)), (0.1, 0.4, Some(0.00000000)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.00000000)), (0.45, -0.1, Some(0.00000000)), (0.0, 0.2, Some(0.00000000)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("cap".into()), drive: Some("hex".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.0555901699)), (0.3, 0.05, Some(0.200000000)), (0.1, 0.4, Some(0.200000000)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.200000000)), (0.45, -0.1, Some(0.130075924)), (0.0, 0.2, Some(0.200000000)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("hexhead".into()), drive: Some("none".into()), washer: true }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.244000000)), (0.3, 0.05, Some(0.190620294)), (0.1, 0.4, Some(0.0440000000)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.158183671)), (0.45, -0.1, Some(0.0440000000)), (0.0, 0.2, Some(0.244000000)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("dome".into()), drive: Some("torx".into()), washer: false }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.0531940219)), (0.3, 0.05, Some(0.166996063)), (0.1, 0.4, Some(0.130509668)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.162898332)), (0.45, -0.1, Some(0.101967734)), (0.0, 0.2, Some(0.186642422)), (0.7, 0.1, None)]),
            (Shape { pattern: "fastener".into(), corner: 0.2, border: 0.12, depth: 0.2, cell: 0.05, amount: 0.15, outline: None, closed: false, profile: None, head: Some("pan".into()), drive: Some("square".into()), washer: true }, 0.5, 0.5, vec![(0.02, 0.01, Some(0.101517543)), (0.3, 0.05, Some(0.204921691)), (0.1, 0.4, Some(0.0440000000)), (0.6, 0.6, None), (-0.2, -0.25, Some(0.188098110)), (0.45, -0.1, Some(0.0440000000)), (0.0, 0.2, Some(0.241466640)), (0.7, 0.1, None)]),
            (Shape { pattern: "pad".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: -0.02, outline: None, closed: false, profile: Some("round".into()), head: None, drive: None, washer: false }, 0.5, 0.4, vec![(0.0, 0.0, Some(-0.0200000000)), (0.45, 0.1, Some(-0.0162446572)), (0.42, 0.35, Some(-0.00713947621)), (0.47, 0.37, None), (0.6, 0.0, None), (0.3, 0.39, Some(-0.00799305254))]),
            (Shape { pattern: "pad".into(), corner: 0.2, border: 0.12, depth: 0.03, cell: 0.05, amount: -0.02, outline: None, closed: false, profile: Some("chamfer".into()), head: None, drive: None, washer: false }, 0.5, 0.4, vec![(0.0, 0.0, Some(-0.0200000000)), (0.45, 0.1, Some(-0.0185185185)), (0.42, 0.35, Some(-0.00292824921)), (0.47, 0.37, None), (0.6, 0.0, None), (0.3, 0.39, Some(-0.00370370370))]),
        ];
        for (sh, hw, hh, pts) in &cases {
            for &(x, y, w) in pts {
                let h = layers::shape_height(sh, x, y, *hw, *hh);
                assert!(same(h, w), "{} at ({x}, {y}): engine {h:?}, editor {w:?}", sh.pattern);
            }
        }
        // every kind covers something: none of the pinned cases is all None
        assert!(cases.iter().all(|c| c.3.iter().any(|p| p.2.is_some())));
    }

    /// Wrapping unfolds the surface (paint.ts `expMap`): a strip bent 90° over an edge, its far face's corners one unit
    /// past the fold, exactly as the editor places them.
    #[test]
    fn wrap_map_unfolds_a_fold() {
        let fold = [0., 0., 0., 1., 0., 0., 1., 1., 0., 0., 0., 0., 1., 1., 0., 0., 1., 0., 1., 0., 0., 1., 0., -1., 1., 1., -1., 1., 0., 0., 1., 1., -1., 1., 1., 0.];
        let m = layers::exp_map(&fold, [0.5, 0.5, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], 5.0);
        let want = [-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 1.5, -0.5, 1.5, 0.5, 0.5, -0.5, 1.5, 0.5, 0.5, 0.5];
        for (k, (a, b)) in m.iter().zip(want).enumerate() { assert!((a - b).abs() < 1e-9, "corner {}: engine {a}, editor {b}", k / 2); }
    }

    /// A unit cube (12 triangles, each face its own UV cell in a 3×2 grid), painted red at 64² by hand, plus edge
    /// wear, rendered at 256².
    #[test]
    fn renders_a_project_at_four_times_its_working_size() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(format!("texture-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (mut pos, mut uv) = (vec![], vec![]);
        let faces: [([f32; 3], [f32; 3], [f32; 3]); 6] = [
            ([0., 0., 1.], [1., 0., 0.], [0., 1., 0.]), ([0., 0., -1.], [-1., 0., 0.], [0., 1., 0.]), ([1., 0., 0.], [0., 0., -1.], [0., 1., 0.]),
            ([-1., 0., 0.], [0., 0., 1.], [0., 1., 0.]), ([0., 1., 0.], [1., 0., 0.], [0., 0., -1.]), ([0., -1., 0.], [1., 0., 0.], [0., 0., 1.]),
        ];
        for (f, (n, u, v)) in faces.iter().enumerate() {
            let c = |a: f32, b: f32| [0, 1, 2].map(|k| n[k] * 0.5 + u[k] * (a - 0.5) + v[k] * (b - 0.5));
            let (cu, cv) = ((f % 3) as f32 / 3.0, (f / 3) as f32 / 2.0);
            let m = 0.02;
            for (a, b) in [(0., 0.), (1., 0.), (1., 1.), (0., 0.), (1., 1.), (0., 1.)] {
                pos.extend(c(a, b));
                uv.extend([cu + m + a * (1.0 / 3.0 - 2.0 * m), cv + m + b * (0.5 - 2.0 * m)]);
            }
        }
        let wn = 64;
        let mut red = vec![0u8; wn * wn * 4];
        for px in red.chunks_exact_mut(4) { px.copy_from_slice(&[220, 20, 20, 255]); }
        let f32s = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
        let mut blobs = vec![("out/0/positions".to_string(), f32s(&pos)), ("part/0/uv".to_string(), f32s(&uv))];
        // one tile (64 < 256): the whole layer
        blobs.push(("set/0/1/color/0_0".into(), red));
        let doc = serde_json::json!({
            "parts": [{ "name": "Cube", "visible": true }],
            "sets": [{ "size": wn, "channels": ["color", "rough", "metal"], "active": 1, "layers": [
                { "id": 1, "name": "Paint", "visible": true, "opacity": 1, "px": ["color"], "mask": false },
                { "id": 2, "name": "Edge Wear", "visible": true, "opacity": 1, "px": [], "mask": false,
                  "gen": { "kind": "edge", "amount": 0.6, "soft": 0.15, "width": 0.05, "grunge": 0, "scale": 0.03, "color": "#ffffff", "rough": 0.35, "metal": 1, "clip": false } }
            ] }]
        });
        let project = dir.join("cube.barista");
        save(&project, &Pack { json: doc.to_string(), blobs }).unwrap();
        let req = serde_json::json!({ "project": project.display().to_string(), "out": dir.display().to_string(), "size": 256, "base": "t" });
        let done = export(&Pack { json: req.to_string(), blobs: vec![] }.encode()).unwrap().unwrap();
        for f in ["t-Cube-BaseColor.png", "t-Cube-Roughness.png", "t-Cube-Metallic.png", "t-Cube-AmbientOcclusion.png", "t-Cube-ORM.png"] {
            assert!(done.files.iter().any(|x| x == f), "{f} missing from {:?}", done.files);
        }
        let img = image::open(dir.join("t-Cube-BaseColor.png")).unwrap().to_rgb8();
        // the middle of the first face (u 1/6, v 1/4; images flip v): red, upsampled from 64² unchanged
        let mid = img.get_pixel(256 / 6, 256 - 1 - 256 / 4);
        assert_eq!(mid.0, [220, 20, 20], "face centre");
        // next to a cube edge the wear is white-ish and metallic
        let near_edge = img.get_pixel((256.0 * (0.02 + 0.005)) as u32, 256 - 1 - 256 / 4);
        assert!(near_edge.0[1] > 120, "edge wear at the border: {:?}", near_edge.0);
        let metal = image::open(dir.join("t-Cube-Metallic.png")).unwrap().to_luma8();
        assert_eq!(metal.get_pixel(256 / 6, 256 - 1 - 256 / 4).0[0], 0, "no wear mid-face");
        // padding: two texels past the island's right edge (u = 1/3 − 0.02) take its edge texel (worn white); the middle,
        // more than max(4, n/64) texels from either island, stays bare
        let gap = img.get_pixel((256.0 * (1.0 / 3.0 - 0.02)) as u32 + 2, 256 - 1 - 256 / 4);
        assert_ne!(gap.0, [188, 188, 188], "the gutter is padded");
        assert_eq!(img.get_pixel(256 / 3, 256 - 1 - 256 / 4).0, [188, 188, 188], "beyond the padding");
        std::fs::remove_dir_all(dir).ok();
    }

    /// A set carrying AO baked from a high poly (`highAo`) exports that AO, not its own fresh occlusion.
    #[test]
    fn high_poly_ao_goes_out_as_baked() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(format!("texture-hao-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // one quad over the whole UV square
        let pos = [0., 0., 0., 1., 0., 0., 1., 1., 0., 0., 0., 0., 1., 1., 0., 0., 1., 0.0f32];
        let uv = [0., 0., 1., 0., 1., 1., 0., 0., 1., 1., 0., 1.0f32];
        let f32s = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
        let wn = 64;
        let ao: Vec<u8> = (0..wn * wn).flat_map(|_| [77u8, 255]).collect();
        let blobs = vec![("out/0/positions".to_string(), f32s(&pos)), ("part/0/uv".to_string(), f32s(&uv)), ("set/0/0/ao/0_0".to_string(), ao)];
        let doc = serde_json::json!({
            "parts": [{ "name": "Q", "visible": true }],
            "sets": [{ "size": wn, "channels": ["color"], "active": 0, "highAo": true, "layers": [
                { "id": 1, "name": "Layer 1", "visible": true, "opacity": 1, "px": [], "mask": false }
            ] }]
        });
        let project = dir.join("q.barista");
        save(&project, &Pack { json: doc.to_string(), blobs }).unwrap();
        let req = serde_json::json!({ "project": project.display().to_string(), "out": dir.display().to_string(), "size": 128, "base": "t" });
        export(&Pack { json: req.to_string(), blobs: vec![] }.encode()).unwrap().unwrap();
        let img = image::open(dir.join("t-Q-AmbientOcclusion.png")).unwrap().to_luma8();
        // an open flat quad would be 255 by its own occlusion
        assert_eq!(img.get_pixel(64, 64).0[0], 77);
        std::fs::remove_dir_all(dir).ok();
    }

    /// One atlas: two parts sharing one UV square (a quad each, left half and right half) go out as one set of maps
    /// named after the base alone, each part's paint on its own half, nothing per part.
    #[test]
    fn an_atlas_exports_one_set_of_maps() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(format!("atlas-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f32s = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
        let quad = |x0: f32, u0: f32| {
            let (mut pos, mut uv) = (vec![], vec![]);
            for (a, b) in [(0., 0.), (1., 0.), (1., 1.), (0., 0.), (1., 1.), (0., 1.)] {
                pos.extend([x0 + a, b, 0.0]);
                uv.extend([u0 + 0.05 + a * 0.4, 0.05 + b * 0.9]);
            }
            (pos, uv)
        };
        let ((p0, u0), (p1, u1)) = (quad(0.0, 0.0), quad(2.0, 0.5));
        let wn = 64;
        let solid = |c: [u8; 3]| [c[0], c[1], c[2], 255].repeat(wn * wn);
        let blobs = vec![
            ("out/0/positions".to_string(), f32s(&p0)), ("part/0/uv".to_string(), f32s(&u0)), ("set/0/1/color/0_0".into(), solid([220, 20, 20])),
            ("out/1/positions".to_string(), f32s(&p1)), ("part/1/uv".to_string(), f32s(&u1)), ("set/1/1/color/0_0".into(), solid([20, 200, 20])),
        ];
        let set = serde_json::json!({ "size": wn, "channels": ["color"], "active": 0, "layers": [{ "id": 1, "name": "Paint", "visible": true, "opacity": 1, "px": ["color"], "mask": false }] });
        let doc = serde_json::json!({ "parts": [{ "name": "Left" }, { "name": "Right" }], "sets": [set, set] });
        let project = dir.join("atlas.barista");
        save(&project, &Pack { json: doc.to_string(), blobs }).unwrap();
        let req = serde_json::json!({ "project": project.display().to_string(), "out": dir.display().to_string(), "size": 128, "base": "a", "preset": "unity-urp", "atlas": true });
        let done = export(&Pack { json: req.to_string(), blobs: vec![] }.encode()).unwrap().unwrap();
        assert!(done.files.iter().any(|f| f == "a-BaseColor.png"), "{:?}", done.files);
        assert!(!done.files.iter().any(|f| f.contains("Left") || f.contains("Right")), "no per-part maps: {:?}", done.files);
        let img = image::open(dir.join("a-BaseColor.png")).unwrap().to_rgb8();
        assert_eq!(img.get_pixel(128 / 4, 64).0, [220, 20, 20], "the left part on its half");
        assert_eq!(img.get_pixel(3 * 128 / 4, 64).0, [20, 200, 20], "the right part on its half");

        // a .glb naming the maps by URI comes out with them inside; one not written keeps its URI
        let json = br#"{"asset":{"version":"2.0"},"images":[{"uri":"a-BaseColor.png"},{"uri":"a-Missing.png"}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":4}],"buffers":[{"byteLength":4}]}"#;
        let mut glb = vec![];
        let pad = json.len().div_ceil(4) * 4;
        for w in [0x4654_6c67u32, 2, (28 + pad + 4) as u32, pad as u32, 0x4e4f_534a] { glb.extend(w.to_le_bytes()); }
        glb.extend(json);
        glb.resize(20 + pad, b' ');
        for w in [4u32, 0x004e_4942] { glb.extend(w.to_le_bytes()); }
        glb.extend([1, 2, 3, 4]);
        let req = serde_json::json!({ "project": project.display().to_string(), "out": dir.display().to_string(), "size": 128, "base": "a", "atlas": true, "glb": "a.glb" });
        let done = export(&Pack { json: req.to_string(), blobs: vec![("glb".into(), glb)] }.encode()).unwrap().unwrap();
        assert!(done.files.iter().any(|f| f == "a.glb"), "{:?}", done.files);
        let out = std::fs::read(dir.join("a.glb")).unwrap();
        let word = |i: usize| u32::from_le_bytes(out[i..i + 4].try_into().unwrap()) as usize;
        assert_eq!(word(8), out.len(), "the header's length is the file's");
        let jl = word(12);
        let j: serde_json::Value = serde_json::from_slice(&out[20..20 + jl]).unwrap();
        let bin = &out[28 + jl..];
        assert_eq!(&bin[..4], &[1, 2, 3, 4], "the mesh data stays first");
        let v = &j["bufferViews"][j["images"][0]["bufferView"].as_u64().unwrap() as usize];
        let at = v["byteOffset"].as_u64().unwrap() as usize;
        assert_eq!(&bin[at..at + 8], b"\x89PNG\r\n\x1a\n", "the base colour is inside");
        assert_eq!(done.files, ["a.glb"], "a glTF export is the one file");
        assert!(!dir.join("a-ORM.png").exists(), "the embedded maps aren't left beside it");
        assert!(image::load_from_memory(&bin[at..at + v["byteLength"].as_u64().unwrap() as usize]).is_ok(), "a whole PNG");
        assert_eq!(j["images"][1]["uri"], "a-Missing.png");
        assert_eq!(j["buffers"][0]["byteLength"].as_u64().unwrap() as usize, bin.len());
        std::fs::remove_dir_all(dir).ok();
    }

    /// The blend set and the mask levels: the same numbers as paint.check.ts, so the export cannot drift from the
    /// editor (the GPU shader carries the same table, gpucomp.ts).
    #[test]
    fn blend_modes_and_mask_levels_match_the_editor() {
        let (d, s) = (128.0 / 255.0, 64.0 / 255.0);
        for (mode, want) in [
            ("normal", 64.0), ("darken", 64.0), ("multiply", 32.0), ("color-burn", 0.0), ("linear-burn", 0.0),
            ("lighten", 128.0), ("screen", 160.0), ("color-dodge", 171.0), ("add", 192.0), ("overlay", 65.0),
            ("soft-light", 96.0), ("hard-light", 64.0), ("linear-light", 1.0), ("difference", 64.0),
            ("exclusion", 128.0), ("subtract", 64.0),
        ] {
            let got = blended(d, s, mode) * 255.0;
            assert!((got - want).abs() <= 1.5, "{mode}: {got} is not {want}");
        }
        let fx = |invert, white, gamma| MaskFx { invert, black: None, white, gamma };
        assert_eq!(fx(false, Some(0.5), None).apply(128.0 / 255.0), 1.0);
        assert!((fx(false, None, Some(2.0)).apply(128.0 / 255.0) - 0.251).abs() < 0.002);
        assert_eq!(fx(true, None, None).apply(0.0), 1.0);
        assert_eq!(fx(false, None, None).apply(0.4), 0.4);
    }

    /// Per-map export: only the asked-for maps are written, and a Blender-ready export (whose FBX links them) keeps
    /// every map whatever the selection says.
    #[test]
    fn export_writes_only_the_maps_asked_for() {
        let dir = std::env::temp_dir().join(format!("barista-export-maps-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = Out { color: vec![[1, 2, 3]; 4], emissive: vec![[11, 12, 13]; 4], rough: vec![4; 4], metal: vec![5; 4], normal: vec![[6, 7, 8]; 4], height: vec![9; 4], user: vec![14; 4], opacity: vec![15; 4], ao: vec![10; 4], covered: vec![true; 4], owner: vec![] };
        let channels: Vec<String> = ["normal", "height"].iter().map(|s| s.to_string()).collect();
        let req: ExportReq = serde_json::from_value(serde_json::json!({
            "project": "p", "out": null, "size": 4, "base": "p", "fbx": null, "glb": null, "showcase": null,
            "maps": ["Normal", "Height"],
        })).unwrap();
        let mut files = vec![];
        write_maps(&dir, &req, &out, 2, "T", &channels, false, &mut files).unwrap();
        assert_eq!(files, ["T-Normal.png", "T-Height.png"]);
        assert!(!dir.join("T-BaseColor.png").exists(), "a map not asked for is not written");
        let blender: ExportReq = serde_json::from_value(serde_json::json!({
            "project": "p", "out": null, "size": 4, "base": "p", "preset": "blender", "fbx": "p.fbx", "glb": null,
            "showcase": null, "maps": ["Normal"],
        })).unwrap();
        let mut files = vec![];
        write_maps(&dir, &blender, &out, 2, "B", &channels, false, &mut files).unwrap();
        assert!(files.iter().any(|f| f == "B-BaseColor.png") && files.iter().any(|f| f == "B-ORM.png"), "the FBX's maps stay whole: {files:?}");
        // Opacity is the coverage channel: generic set only, and only where asked (or by default there)
        let opac: ExportReq = serde_json::from_value(serde_json::json!({
            "project": "p", "out": null, "size": 4, "base": "p", "fbx": null, "glb": null, "showcase": null,
            "preset": "generic", "maps": ["Opacity"],
        })).unwrap();
        let mut files = vec![];
        write_maps(&dir, &opac, &out, 2, "O", &channels, false, &mut files).unwrap();
        assert_eq!(files, ["O-Opacity.png"]);
        let px = image::open(dir.join("O-Opacity.png")).unwrap().to_luma8();
        assert_eq!(px.get_pixel(0, 0)[0], 255, "covered texels are white");
        // a painted Opacity channel rides in BaseColor's alpha (what the .glb and the FBX's TransparentColor read)
        let cut: Vec<String> = ["opacity"].iter().map(|s| s.to_string()).collect();
        let mut files = vec![];
        write_maps(&dir, &blender, &out, 2, "A", &cut, false, &mut files).unwrap();
        let px = image::open(dir.join("A-BaseColor.png")).unwrap().to_rgba8();
        assert_eq!(px.get_pixel(0, 0).0, [1, 2, 3, 15]);
        std::fs::remove_dir_all(dir).ok();
    }
}
