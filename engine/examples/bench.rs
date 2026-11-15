//! The scoreboard: our auto unwrap beside the file's own UVs and Blender's, every layout measured the same way.
//! `cargo run --release --example bench -- ../testdata/bench` over the `.bench` files `tools/unwrap-bench.py` writes
//! (its header has the layout). One row per mesh and method:
//!
//!  * `isl`     islands (triangles joined where both ends of a shared edge carry the same UV)
//!  * `seam`    Σ length of cut edges / √area, as `judge` counts it
//!  * `str`     area-weighted mean of max(|ln σ1|, |ln σ2|), each island at its own mean texel scale (its shape alone:
//!              an artist giving one island more texels is not stretch); a triangle is capped at `CAP` so one
//!              collapsed face can't own the mean
//!  * `hot`     share of the area stretched past 50% (the editor's full red)
//!  * `dens`    how unevenly texels are shared out: area-weighted mean |ln(island scale / part scale)|
//!  * `flip`    share of the area wound against its island (a mirrored island is not flipped)
//!  * `over`    texels claimed twice, worst part (an artist stacking mirrored halves shows up here, by design)
//!  * `fill`    UV area over the square, mean over parts (overstated where `over` is high)
use barista::{pack, unwrap, Params, PartIn};
use std::collections::HashMap;

const CAP: f64 = 2.;
const HOT: f64 = 0.405_465;

#[derive(Default)]
struct Row { isl: usize, seam: f64, e: f64, hot: f64, area: f64, flips: f64, dens: f64, over: f64, fill: f64, parts: usize, ms: f64 }

/// One part's layout (xyz and uv per corner) added to the row.
fn measure(r: &mut Row, pos: &[f32], uv: &[f32]) {
    let nt = pos.len() / 9;
    if nt == 0 || uv.len() != nt * 6 { return; }
    let p = |c: usize| [pos[c * 3] as f64, pos[c * 3 + 1] as f64, pos[c * 3 + 2] as f64];
    let q = |c: usize| [uv[c * 2] as f64, uv[c * 2 + 1] as f64];
    // corners welded by position, and by position + uv
    let (mut vid, mut cid): (HashMap<[u32; 3], u32>, HashMap<(u32, [i64; 2]), u32>) = Default::default();
    let (mut v, mut c) = (vec![0u32; nt * 3], vec![0u32; nt * 3]);
    for i in 0..nt * 3 {
        let n = vid.len() as u32;
        v[i] = *vid.entry([pos[i * 3].to_bits(), pos[i * 3 + 1].to_bits(), pos[i * 3 + 2].to_bits()]).or_insert(n);
        let n = cid.len() as u32;
        c[i] = *cid.entry((v[i], q(i).map(|x| (x * 1e5).round() as i64))).or_insert(n);
    }
    // per welded edge its triangles' sides, as (triangle, the two uv-corners in vertex order)
    let mut edges: HashMap<(u32, u32), Vec<(usize, [u32; 2])>> = HashMap::new();
    for t in 0..nt {
        for k in 0..3 {
            let (a, b) = (t * 3 + k, t * 3 + (k + 1) % 3);
            let (a, b) = if v[a] < v[b] { (a, b) } else { (b, a) };
            if v[a] != v[b] { edges.entry((v[a], v[b])).or_default().push((t, [c[a], c[b]])); }
        }
    }
    let mut par: Vec<usize> = (0..nt).collect();
    fn find(par: &mut [usize], mut x: usize) -> usize { while par[x] != x { par[x] = par[par[x]]; x = par[x]; } x }
    let dist = |a: [f64; 3], b: [f64; 3]| ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt();
    let mut where_at: HashMap<u32, usize> = HashMap::new();
    for i in 0..nt * 3 { where_at.entry(v[i]).or_insert(i); }
    for (&(a, b), sides) in &edges {
        if sides.len() != 2 { continue; }
        if sides[0].1 == sides[1].1 {
            let (x, y) = (find(&mut par, sides[0].0), find(&mut par, sides[1].0));
            par[x] = y;
        } else {
            r.seam += dist(p(where_at[&a]), p(where_at[&b]));
        }
    }
    // areas, the part's texel scale, each island's winding
    let cross = |a: [f64; 3], b: [f64; 3]| [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    let sub = |a: [f64; 3], b: [f64; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    let norm = |a: [f64; 3]| (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    let a3: Vec<f64> = (0..nt).map(|t| norm(cross(sub(p(t * 3 + 1), p(t * 3)), sub(p(t * 3 + 2), p(t * 3)))) / 2.).collect();
    let det: Vec<f64> = (0..nt).map(|t| {
        let (a, b, c) = (q(t * 3), q(t * 3 + 1), q(t * 3 + 2));
        ((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2.
    }).collect();
    let (sa3, suv): (f64, f64) = (a3.iter().sum(), det.iter().map(|d| d.abs()).sum());
    if !(sa3 > 0. && suv > 0.) { return; }
    let s = (sa3 / suv).sqrt();
    // per island: signed uv area, |uv| area, 3D area
    let mut wind: HashMap<usize, [f64; 3]> = HashMap::new();
    for t in 0..nt { let w = wind.entry(find(&mut par, t)).or_default(); w[0] += det[t]; w[1] += det[t].abs(); w[2] += a3[t]; }
    r.isl += wind.len();
    for w in wind.values() { if w[1] > 0. && w[2] > 0. { r.dens += w[2] * ((w[2] / w[1]).sqrt() / s).ln().abs(); } }
    for t in 0..nt {
        if !(a3[t] > 0.) { continue; }
        r.area += a3[t];
        let w = wind[&find(&mut par, t)];
        if det[t] * w[0] < 0. { r.flips += a3[t]; }
        let s = if w[1] > 0. { (w[2] / w[1]).sqrt() } else { s };
        // J = U · X⁻¹ in the triangle's own frame, as `flatten::measure`
        let (e1, e2) = (sub(p(t * 3 + 1), p(t * 3)), sub(p(t * 3 + 2), p(t * 3)));
        let x1 = norm(e1);
        let (x2, y2) = ((e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / x1, 2. * a3[t] / x1);
        let (a, b, c) = (q(t * 3), q(t * 3 + 1), q(t * 3 + 2));
        let (ja, jc) = ((b[0] - a[0]) / x1, (b[1] - a[1]) / x1);
        let (jb, jd) = ((c[0] - a[0] - ja * x2) / y2, (c[1] - a[1] - jc * x2) / y2);
        let (m, n) = (((ja + jd) / 2.).hypot((jc - jb) / 2.), ((ja - jd) / 2.).hypot((jc + jb) / 2.));
        let e = ((m + n) * s).ln().abs().max(((m - n).abs() * s).max(1e-12).ln().abs()).min(CAP);
        r.e += e * a3[t];
        if e >= HOT { r.hot += a3[t]; }
    }
    r.over = r.over.max(pack::overlap(uv, 512));
    r.fill += pack::efficiency(uv);
    r.parts += 1;
}

fn main() {
    let dir = std::env::args().nth(1).unwrap_or(concat!(env!("CARGO_MANIFEST_DIR"), "/../testdata/bench").into());
    let mut files: Vec<_> = std::fs::read_dir(&dir).expect("bench dir").flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "bench")).collect();
    files.sort();
    println!("| mesh | tris | method | isl | seam | str % | hot % | dens % | flip % | over % | fill % | ms |");
    println!("|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    let mut total: [Row; 4] = Default::default();
    let names = ["barista", "artist", "smart", "sharp"];
    let line = |mesh: &str, tris: usize, name: &str, r: &Row| {
        if r.parts == 0 { return; }
        println!("| {mesh} | {tris} | {name} | {} | {:.1} | {:.2} | {:.2} | {:.1} | {:.2} | {:.2} | {:.1} | {:.0} |",
            r.isl, r.seam / r.area.sqrt(), 100. * r.e / r.area, 100. * r.hot / r.area, 100. * r.dens / r.area, 100. * r.flips / r.area, 100. * r.over, 100. * r.fill / r.parts as f64, r.ms);
    };
    for f in files {
        let b = std::fs::read(&f).expect("bench file");
        let mesh = f.file_stem().unwrap().to_string_lossy().to_string();
        let mut at = 0;
        let word =|at: &mut usize| { *at += 4; u32::from_le_bytes(b[*at - 4..*at].try_into().unwrap()) as usize };
        let floats = |at: &mut usize, n: usize| -> Vec<f32> { *at += n * 4; b[*at - n * 4..*at].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect() };
        let mut rows: [Row; 4] = Default::default();
        let (mut parts, mut tris) = (vec![], 0);
        for k in 0..word(&mut at) {
            let n = word(&mut at);
            let positions = floats(&mut at, n);
            tris += n / 9;
            for r in rows.iter_mut().skip(1) {
                r.ms += floats(&mut at, 1)[0] as f64;
                let n = word(&mut at);
                let uv = floats(&mut at, n);
                measure(r, &positions, &uv);
            }
            parts.push(PartIn { name: format!("part{k}"), positions, ..Default::default() });
        }
        // ATLAS=<0..1>: the atlas-over-nets dial
        let atlas = std::env::var("ATLAS").ok().and_then(|v| v.parse().ok()).unwrap_or(0.);
        match unwrap(&parts, Params { atlas, ..Params::default() }) {
            Ok(out) => {
                rows[0].ms = out.stats.ms;
                for p in &out.parts { measure(&mut rows[0], &p.positions, &p.uvs); }
            }
            Err(e) => eprintln!("{mesh}: {e}"),
        }
        for (i, r) in rows.iter().enumerate() {
            line(&mesh, tris, names[i], r);
            // the totals only over meshes every method laid out, so the columns compare
            if rows.iter().all(|r| r.parts > 0) {
                let t = &mut total[i];
                (t.isl, t.seam, t.e, t.hot, t.dens, t.area, t.flips, t.fill, t.parts, t.ms) = (t.isl + r.isl, t.seam + r.seam / r.area.sqrt(), t.e + r.e / r.area, t.hot + r.hot / r.area, t.dens + r.dens / r.area, t.area + 1., t.flips + r.flips / r.area, t.fill + r.fill, t.parts + r.parts, t.ms + r.ms);
                t.over = t.over.max(r.over);
            }
        }
    }
    // per-mesh means (every mesh weighs the same), islands / ms summed
    println!("\n| mean over {} meshes | isl | seam | str % | hot % | dens % | flip % | worst over % | fill % | ms |", total[0].area);
    println!("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (i, t) in total.iter().enumerate() {
        if t.area == 0. { continue; }
        println!("| {} | {} | {:.1} | {:.2} | {:.2} | {:.1} | {:.2} | {:.2} | {:.1} | {:.0} |", names[i], t.isl, t.seam / t.area, 100. * t.e / t.area, 100. * t.hot / t.area, 100. * t.dens / t.area, 100. * t.flips / t.area, 100. * t.over, 100. * t.fill / t.parts as f64, t.ms);
    }
}
