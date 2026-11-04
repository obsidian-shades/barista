//! Like parts get like layouts: a moved or turned copy gets the original's (`copies`), triangle for triangle, and a
//! turned part comes apart at its crease rings (`chart::ring_split`) however long its body or neck.
use barista::{copies, mesh::Mesh, shapes, unwrap, Params, PartIn};

fn moved(s: &[f32], scale: [f32; 3], turn: f32, by: [f32; 3]) -> Vec<f32> {
    let (c, n) = (turn.cos(), turn.sin());
    s.chunks(3).flat_map(|q| {
        let (x, y, z) = (q[0] * scale[0], q[1] * scale[1], q[2] * scale[2]);
        // a turn about a tilted axis: z then x
        let (x, y) = (c * x - n * y, n * x + c * y);
        let (y, z) = (c * y - n * z, n * y + c * z);
        [x + by[0], y + by[1], z + by[2]]
    }).collect()
}

fn part(s: Vec<f32>) -> PartIn { PartIn { positions: s, ..Default::default() } }

#[test]
fn copies_share_one_layout() {
    let (cube, cyl) = (shapes::get("cube").unwrap(), shapes::get("cylinder").unwrap());
    let parts = vec![
        part(moved(&cube, [1., 2., 3.], 0., [0.; 3])),
        part(moved(&cube, [1., 2., 3.], 0.7, [5., -2., 1.])), // turned and moved
        part(moved(&cube, [1., 2., 3.1], 0., [9., 0., 0.])),  // not a copy: a hair longer
        part(moved(&cyl, [1.; 3], 0., [0.; 3])),
        part(moved(&cyl, [1.; 3], 0., [3., 4., 5.])),          // moved only (round: no axes to turn by)
    ];
    let ms: Vec<Mesh> = parts.iter().map(|p| Mesh::from_soup(&p.positions).unwrap()).collect();
    let found: Vec<Option<usize>> = copies::find(&ms, &vec![Default::default(); ms.len()]).into_iter().map(|c| c.map(|x| x.0)).collect();
    assert_eq!(found, [None, Some(0), None, None, Some(3)]);

    // each part packs into its own square, so a copy's UVs are the original's, input triangle for input triangle
    let out = unwrap(&parts, Params::default()).unwrap();
    let by_src = |k: usize| {
        let o = &out.parts[k];
        let mut t: Vec<(u32, Vec<f32>)> = o.source.iter().enumerate().map(|(i, &s)| (s, o.uvs[i * 6..i * 6 + 6].to_vec())).collect();
        t.sort_by_key(|x| x.0);
        t
    };
    for (a, b) in [(0, 1), (3, 4)] {
        let (ta, tb) = (by_src(a), by_src(b));
        assert_eq!(ta.len(), tb.len());
        for ((sa, ua), (sb, ub)) in ta.iter().zip(&tb) {
            assert_eq!(sa, sb);
            // the copy's corners may start at another corner of the same triangle
            let mut x: Vec<[i64; 2]> = ua.chunks(2).map(|c| [(c[0] * 1e4).round() as i64, (c[1] * 1e4).round() as i64]).collect();
            let mut y: Vec<[i64; 2]> = ub.chunks(2).map(|c| [(c[0] * 1e4).round() as i64, (c[1] * 1e4).round() as i64]).collect();
            x.sort(); y.sort();
            assert_eq!(x, y, "part {b} triangle {sb}");
        }
    }
}

/// A turned tube, open at both ends: (radius, height) profile points, `n` sides.
fn lathe(profile: &[(f32, f32)], n: usize) -> Vec<f32> {
    let at = |(r, h): (f32, f32), k: usize| { let a = std::f32::consts::TAU * k as f32 / n as f32; [r * a.cos(), h, r * a.sin()] };
    let mut s = Vec::new();
    for w in profile.windows(2) {
        for k in 0..n {
            let (a, b, c, d) = (at(w[0], k), at(w[0], k + 1), at(w[1], k + 1), at(w[1], k));
            for q in [a, b, c, a, c, d] { s.extend(q); }
        }
    }
    s
}

#[test]
fn a_bottleneck_comes_apart_at_its_shoulder() {
    // body, shoulder, neck: each band unrolls flat on its own, together they can't
    let case = lathe(&[(0.5, 0.), (0.5, 2.), (0.25, 2.3), (0.25, 2.8)], 32);
    let s = unwrap(&[part(case)], Params::default()).unwrap().stats;
    assert!(s.mean_stretch < 0.01, "stretch {}", s.mean_stretch);
    assert_eq!(s.flips, 0);
}
