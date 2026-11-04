//! A picture for a project saved before the editor stored one: its visible parts drawn on the CPU from what the file
//! already holds — the unwrapped mesh (`out/<i>/positions`), the UVs laid out with it (`out/<i>/uvs`: `part/<i>/uv` is in the soup's order) and the saved
//! composite's colour (`set/<i>/0/comp_color/<tx>_<ty>`, 256 px RGBA tiles, row = v · size); a part with no saved
//! composite is plain grey. Seen as matview.ts `modelShot` sees it (30° lens from the front-right above), lit by one key
//! and an ambient fill, drawn at twice the size and halved for smooth edges.
use rusqlite::Connection;
use std::collections::HashMap;

const TILE: usize = 256;
const GREY: [f32; 3] = [0.74, 0.74, 0.74];
/// The material view's empty texture space (matview.ts `EMPTY`).
const GROUND: [u8; 3] = [0x3a, 0x3b, 0x3d];

fn blob(c: &Connection, name: &str) -> Option<Vec<u8>> {
    let packed: Vec<u8> = c.query_row("SELECT data FROM blob WHERE name = ?1", [name], |r| r.get(0)).ok()?;
    lz4_flex::decompress_size_prepended(&packed).ok()
}

fn floats(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
}

/// A part's saved composite colour, its tiles unpacked as they are first read.
struct Paint<'a> {
    c: &'a Connection,
    part: usize,
    size: usize,
    tiles: HashMap<(usize, usize), Option<Vec<u8>>>,
}

impl Paint<'_> {
    fn at(&mut self, u: f32, v: f32) -> [f32; 3] {
        let n = self.size;
        let x = ((u.rem_euclid(1.0) * n as f32) as usize).min(n - 1);
        let y = ((v.rem_euclid(1.0) * n as f32) as usize).min(n - 1);
        let t = TILE.min(n);
        let (c, part) = (self.c, self.part);
        let tile = self.tiles.entry((x / t, y / t)).or_insert_with(|| blob(c, &format!("set/{part}/0/comp_color/{}_{}", x / t, y / t)));
        match tile {
            Some(d) if d.len() >= t * t * 4 => {
                let i = ((y % t) * t + x % t) * 4;
                let a = d[i + 3] as f32 / 255.0;
                // uncovered texels are the unpainted base
                std::array::from_fn(|k| (d[i + k] as f32 / 255.0) * a + GREY[k] * (1.0 - a))
            }
            _ => GREY,
        }
    }
}

struct Part<'a> {
    pos: Vec<f32>,
    uv: Vec<f32>,
    paint: Option<Paint<'a>>,
}

type V3 = [f32; 3];
fn sub(a: V3, b: V3) -> V3 { [a[0] - b[0], a[1] - b[1], a[2] - b[2]] }
fn dot(a: V3, b: V3) -> f32 { a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
fn cross(a: V3, b: V3) -> V3 { [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] }
fn norm(a: V3) -> V3 {
    let l = dot(a, a).sqrt().max(1e-20);
    [a[0] / l, a[1] / l, a[2] / l]
}

/// The project at `c` drawn `n` px square, or None when it holds no unwrapped mesh.
pub fn draw(c: &Connection, n: u32) -> Option<image::RgbaImage> {
    let doc: String = c.query_row("SELECT value FROM meta WHERE key = 'doc'", [], |r| r.get(0)).ok()?;
    let doc: serde_json::Value = serde_json::from_str(&doc).ok()?;
    let parts_doc = doc["parts"].as_array()?;
    let mut parts = Vec::new();
    for (i, p) in parts_doc.iter().enumerate() {
        if p["visible"] == false {
            continue;
        }
        let Some(pos) = blob(c, &format!("out/{i}/positions")).map(|b| floats(&b)) else { continue };
        let uv = blob(c, &format!("out/{i}/uvs")).map(|b| floats(&b)).unwrap_or_default();
        let set = &doc["sets"][i];
        let paint = (uv.len() * 3 == pos.len() * 2 && set["comp"] == true)
            .then(|| set["size"].as_u64())
            .flatten()
            .map(|size| Paint { c, part: i, size: size as usize, tiles: HashMap::new() });
        parts.push(Part { pos, uv, paint });
    }
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for p in &parts {
        for v in p.pos.chunks_exact(3) {
            for k in 0..3 {
                lo[k] = lo[k].min(v[k]);
                hi[k] = hi[k].max(v[k]);
            }
        }
    }
    if lo[0] > hi[0] {
        return None;
    }
    // the camera of `modelShot`: the bounding sphere filling a 30° lens, from the front-right above
    let centre: V3 = std::array::from_fn(|k| (lo[k] + hi[k]) / 2.0);
    let radius = (dot(sub(hi, lo), sub(hi, lo)).sqrt() / 2.0).max(1e-6);
    let back = norm([1.0, 0.7, 1.3]);
    let dist = radius / (15f32.to_radians()).sin() * 1.02;
    let eye: V3 = std::array::from_fn(|k| centre[k] + back[k] * dist);
    let right = norm(cross([0.0, 1.0, 0.0], back));
    let up = cross(back, right);
    let focal = 1.0 / (15f32.to_radians()).tan();
    let key = norm([-0.5, 0.8, 0.35]);

    let s = (n * 2) as usize;
    let mut depth = vec![f32::MAX; s * s];
    let mut rgb = vec![[GROUND[0] as f32 / 255.0, GROUND[1] as f32 / 255.0, GROUND[2] as f32 / 255.0]; s * s];
    let half = s as f32 / 2.0;
    for p in &mut parts {
        for t in 0..p.pos.len() / 9 {
            let w: [V3; 3] = std::array::from_fn(|j| std::array::from_fn(|k| p.pos[t * 9 + j * 3 + k]));
            let nrm = norm(cross(sub(w[1], w[0]), sub(w[2], w[0])));
            // camera space: x right, y up, z distance in front
            let cam: [V3; 3] = std::array::from_fn(|j| {
                let d = sub(w[j], eye);
                [dot(d, right), dot(d, up), -dot(d, back)]
            });
            if cam.iter().any(|v| v[2] <= radius * 0.05) {
                continue;
            }
            let scr: [[f32; 2]; 3] = std::array::from_fn(|j| [half + cam[j][0] / cam[j][2] * focal * half, half - cam[j][1] / cam[j][2] * focal * half]);
            let area = (scr[1][0] - scr[0][0]) * (scr[2][1] - scr[0][1]) - (scr[2][0] - scr[0][0]) * (scr[1][1] - scr[0][1]);
            if area.abs() < 1e-12 {
                continue;
            }
            // double sided, as the material view draws: light the side facing the eye
            let facing = if dot(nrm, sub(eye, w[0])) < 0.0 { [-nrm[0], -nrm[1], -nrm[2]] } else { nrm };
            let light = 0.35 + 0.75 * dot(facing, key).max(0.0);
            let x0 = scr.iter().map(|q| q[0]).fold(f32::MAX, f32::min).floor().max(0.0) as usize;
            let x1 = (scr.iter().map(|q| q[0]).fold(f32::MIN, f32::max).ceil() as isize).min(s as isize - 1);
            let y0 = scr.iter().map(|q| q[1]).fold(f32::MAX, f32::min).floor().max(0.0) as usize;
            let y1 = (scr.iter().map(|q| q[1]).fold(f32::MIN, f32::max).ceil() as isize).min(s as isize - 1);
            if x1 < 0 || y1 < 0 {
                continue;
            }
            for y in y0..=y1 as usize {
                for x in x0..=x1 as usize {
                    let (px, py) = (x as f32 + 0.5, y as f32 + 0.5);
                    let e = |a: [f32; 2], b: [f32; 2]| ((b[0] - a[0]) * (py - a[1]) - (px - a[0]) * (b[1] - a[1])) / area;
                    let b = [e(scr[1], scr[2]), e(scr[2], scr[0]), e(scr[0], scr[1])];
                    if b.iter().any(|&v| v < 0.0) {
                        continue;
                    }
                    // perspective-correct weights
                    let q: [f32; 3] = std::array::from_fn(|j| b[j] / cam[j][2]);
                    let qs = q[0] + q[1] + q[2];
                    let z = 1.0 / qs;
                    let i = y * s + x;
                    if z >= depth[i] {
                        continue;
                    }
                    depth[i] = z;
                    let base = match &mut p.paint {
                        Some(paint) => {
                            let uv = |k: usize| (0..3).map(|j| q[j] * p.uv[t * 6 + j * 2 + k]).sum::<f32>() / qs;
                            paint.at(uv(0), uv(1))
                        }
                        None => GREY,
                    };
                    rgb[i] = base.map(|c| c * light);
                }
            }
        }
    }
    Some(image::RgbaImage::from_fn(n, n, |x, y| {
        let mut sum = [0f32; 3];
        for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            let c = rgb[(y as usize * 2 + dy) * s + x as usize * 2 + dx];
            for k in 0..3 {
                sum[k] += c[k];
            }
        }
        let [r, g, b] = sum.map(|v| (v / 4.0 * 255.0).clamp(0.0, 255.0) as u8);
        image::Rgba([r, g, b, 255])
    }))
}
