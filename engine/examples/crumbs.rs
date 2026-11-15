//! Which islands are crumbs: `cargo run --release --example crumbs -- ../testdata/gun.soup <part>...` lists, per part,
//! every island after `join` that is thin (mean width under 2% of √area) or tiny (under 1% of the part), with its
//! net, size, share of hidden triangles and stretch. For chasing the hairlines and 1-triangle islands `join` leaves.
use barista::{chart, join, mesh::*, Params};
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let b = std::fs::read(&a[1]).unwrap();
    let word = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap()) as usize;
    let mut at = 4;
    for k in 0..word(0) {
        let n = word(at);
        let pos: Vec<f32> = b[at + 4..at + 4 + n * 4].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
        at += 4 + n * 4;
        if !a[2..].iter().any(|x| x.parse() == Ok(k)) { continue; }
        let m = Mesh::from_soup(&pos).unwrap();
        let p = Params::default();
        let mut isl = chart::unwrap(&m, &Default::default(), &p);
        let before = isl.len();
        let nets = join::join(&m, &mut isl, p.tol);
        let total: f64 = m.a.iter().sum();
        println!("part{k}: {before} charts -> {} islands in {} nets", isl.len(), nets.iter().max().unwrap() + 1);
        for (i, s) in isl.iter().enumerate() {
            let ar: f64 = s.l.tris.iter().map(|&t| m.a[t as usize]).sum();
            let per: f64 = s.l.loops.iter().flat_map(|lp| (0..lp.len()).map(move |k| (lp[k], lp[(k + 1) % lp.len()]))).map(|(x, y)| dist(m.pt(s.l.orig[x as usize]), m.pt(s.l.orig[y as usize]))).sum();
            let width = 2. * ar / per / total.sqrt();
            let round = 4. * std::f64::consts::PI * ar / (per * per);
            if width < 0.02 || ar < 0.01 * total {
                let hid = m.hidden.get().map_or(0, |h| s.l.tris.iter().filter(|&&t| h[t as usize]).count());
                println!("  isl {i:3} net {:3} tris {:4} area {:5.2}% width {:.4} round {:.3} loops {} hidden {}/{} stretch {:.3}", nets[i], s.l.tris.len(), 100. * ar / total, width, round, s.l.loops.len(), hid, s.l.tris.len(), s.f.mean_e);
            }
        }
    }
}
