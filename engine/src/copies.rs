//! Parts that are copies of each other (moved and turned, same mesh): a copy takes the original's islands instead of
//! being unwrapped again, so twenty identical cartridge cases get twenty identical nets, not twenty coin tosses.
use crate::chart::Island;
use crate::mesh::*;

/// Per part: the earlier part it copies, with its vertex → that part's vertex. Same vertex and triangle counts, same
/// size, a proper rotation (none first, then the principal axes) taking every vertex onto one, and the same edges,
/// polygons and hand seams under that map.
pub fn find(ms: &[Mesh], seams: &[Set<u64>]) -> Vec<Option<(usize, Vec<u32>)>> {
    let mut out: Vec<Option<(usize, Vec<u32>)>> = vec![None; ms.len()];
    for j in 1..ms.len() {
        out[j] = (0..j).filter(|&i| out[i].is_none())
            .find_map(|i| matching(&ms[i], &ms[j], &seams[i], &seams[j]).map(|v| (i, v)));
    }
    out
}

fn world(m: &Mesh, v: usize) -> V3 { [0, 1, 2].map(|k| m.p[v][k] * m.radius + m.center[k]) }

/// Vertex mean and principal axes (columns), in input units.
fn frame(m: &Mesh) -> (V3, [f64; 3], [V3; 3]) {
    let n = m.p.len() as f64;
    let c = (0..m.p.len()).fold([0.; 3], |s, v| { let q = world(m, v); [s[0] + q[0] / n, s[1] + q[1] / n, s[2] + q[2] / n] });
    let mut a = [[0.; 3]; 3];
    for v in 0..m.p.len() {
        let d = sub(world(m, v), c);
        for x in 0..3 { for y in 0..3 { a[x][y] += d[x] * d[y] / n; } }
    }
    let (l, e) = crate::symmetry::eigen(a);
    (c, l, e)
}

/// `b`'s vertices onto `a`'s, if `b` is `a` moved and turned.
fn matching(a: &Mesh, b: &Mesh, sa: &Set<u64>, sb: &Set<u64>) -> Option<Vec<u32>> {
    if a.p.len() != b.p.len() || a.f.len() != b.f.len() || sa.len() != sb.len() || (a.radius - b.radius).abs() > 1e-4 * a.radius { return None; }
    let ((ca, la, ea), (cb, lb, eb)) = (frame(a), frame(b));
    // identity first (a copy only moved), then x ↦ Σ ea_k s_k (eb_k · x) for sign choices of a proper rotation;
    // eigenvalues too close to tell apart leave the axes arbitrary, so only identity is tried there
    // ponytail: a copy turned about a round part's own axis (cylinder: two equal eigenvalues) is missed; match by a feature vertex if that shows up
    let distinct = |l: [f64; 3]| { let s = l.iter().sum::<f64>().max(1e-30); (0..3).all(|i| (0..i).all(|k| (l[i] - l[k]).abs() > 1e-3 * s)) };
    let mut turns: Vec<Box<dyn Fn(V3) -> V3>> = vec![Box::new(|d| d)];
    if distinct(la) && distinct(lb) && la.iter().zip(&lb).all(|(x, y)| (x - y).abs() <= 1e-3 * (x.abs() + y.abs()).max(1e-30)) {
        let det = |e: [V3; 3]| dot(e[0], cross(e[1], e[2]));
        for s in [[1., 1., 1.], [1., -1., -1.], [-1., 1., -1.], [-1., -1., 1.]] {
            let s2 = if det(ea) * det(eb) < 0. { [s[0], s[1], -s[2]] } else { s };
            turns.push(Box::new(move |d| (0..3).fold([0.; 3], |o, k| { let w = s2[k] * dot(eb[k], d); [o[0] + ea[k][0] * w, o[1] + ea[k][1] * w, o[2] + ea[k][2] * w] })));
        }
    }
    turns.iter().find_map(|turn| {
        let map: Vec<u32> = (0..b.p.len()).map(|v| {
            let d = turn(sub(world(b, v), cb));
            a.vertex_at([ca[0] + d[0], ca[1] + d[1], ca[2] + d[2]])
        }).collect::<Option<_>>()?;
        let mut hit = vec![false; a.p.len()];
        for &v in &map { if std::mem::replace(&mut hit[v as usize], true) { return None; } }
        let same = b.edges.keys().all(|&k| {
            let k2 = ek(map[(k >> 32) as usize], map[(k & 0xffff_ffff) as usize]);
            a.edges.contains_key(&k2) && a.inside(k2) == b.inside(k) && sa.contains(&k2) == sb.contains(&k)
        });
        same.then_some(map)
    })
}

/// `a`'s islands laid on its copy `b` (`map`: `b`'s vertex → `a`'s): the same flat layout, `b`'s vertices and triangles.
pub fn islands(a: &Mesh, b: &Mesh, map: &[u32], isl: &[Island], part: usize) -> Vec<Island> {
    let mut back = vec![0u32; map.len()];
    for (v, &w) in map.iter().enumerate() { back[w as usize] = v as u32; }
    let key = |t: [u32; 3]| { let mut s = t; s.sort(); s };
    let tri: Map<[u32; 3], u32> = b.f.iter().enumerate().map(|(i, &t)| (key(t), i as u32)).collect();
    isl.iter().map(|s| {
        let mut c = s.clone();
        c.part = part;
        c.l.orig = s.l.orig.iter().map(|&o| back[o as usize]).collect();
        c.l.tris = s.l.tris.iter().map(|&t| tri[&key(a.f[t as usize].map(|v| back[v as usize]))]).collect();
        c
    }).collect()
}
