//! Barista's unwrap engine: cut meshes into islands that each flatten with no flips, no overlap and little stretch.
//!
//! 1. weld + orient each part (`mesh`)
//! 2. charts (`region`): smooth simple regions stay whole; boxy and tangled ones go to the side of the shell's box
//!    frame they face, small walls and bevels joining the face they're cut into (a slide's flank and its grooves)
//! 3. per chart (`chart::solve`): closed → open along its shortest loops · with holes → projected and relaxed
//!    without overlap (`flatten::flatten_slim`), else holes seamed to the border · LSCM + ARAP (`flatten`) ·
//!    unfolds flat but folds over itself → carve it into pieces that don't overlap · stretched cone tip → seam to the border.
//!    Past `tol`, try splitting it and keep whichever costs less: the stretch, or the halves plus `seam_weight` ×
//!    the new seam.
//! 4. join each part's islands into nets: hang islands off each other along shared edges, never overlapping (`join`)
//! 5. pack each part's nets into its own unit square (or all parts into one, `one_atlas`) at one texel density (`pack`)
pub mod abf;
pub mod chart;
pub mod copies;
pub mod edit;
pub mod flatten;
pub mod ideal;
pub mod join;
pub mod judge;
pub mod mesh;
pub mod symmetry;
pub mod texture;
pub mod pack;
pub mod project;
pub mod quads;
pub mod region;
pub mod shapes;
pub mod stroke;
pub mod topology;
pub mod torus;

/// Request bodies, the same for the server's routes (src/main.rs) and the desktop app's commands (src-tauri).
pub mod req {
    use crate::edit::{IslandIn, ReseamIn};
    use crate::{Params, PartIn};
    use serde::Deserialize;

    #[derive(Deserialize)]
    pub struct UnwrapReq { pub parts: Vec<PartIn>, #[serde(default)] pub params: Params }

    /// One part after a seam change: just the islands it touches solved again (`edit::reseam`).
    #[derive(Deserialize)]
    pub struct ReseamReq { pub part: ReseamIn, #[serde(default)] pub params: Params }

    /// u,v per corner, one list per island.
    #[derive(Deserialize)]
    pub struct PackReq { pub islands: Vec<Vec<f32>>, #[serde(default)] pub rotate: bool }

    /// Islands as the editor holds them (xyz and uv per corner), each relaxed on its own.
    #[derive(Deserialize)]
    pub struct IslandsReq { pub islands: Vec<IslandIn> }

    #[derive(Deserialize)]
    pub struct EdgeLoopReq { pub positions: Vec<f32>, pub edge: Vec<f32> }
}

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::time::Instant;

#[derive(Deserialize, Serialize, Clone, Copy, Debug)]
#[serde(default)]
pub struct Params {
    /// Edges bending more than this (degrees) are always seams.
    pub sharp: f64,
    /// Mean stretch an island may have without even trying a split (0.08 = 8%).
    pub tol: f64,
    /// What a unit of seam costs against a unit of stretch × area: higher means fewer, more stretched islands.
    pub seam_weight: f64,
    /// Join islands into nets (a cube's faces into its cross) where they fit without overlapping.
    pub join: bool,
    /// How far the atlas may break a net up again, 0..1. A net saves seams but spends its own box: one that fills
    /// little of the smallest box round it (a band folding back across itself, a flank with an arm sticking out)
    /// leaves more texture unused than the seam it saves is worth. 0 keeps every net (a paper model, the cube's
    /// cross); above it, a net filling under 80% × `atlas` of its box is cut at the hinges that pay (`loosen`); at 1
    /// every island on its own is tried too. Whatever is tried is packed, and kept only if it fills the square better.
    /// From 0.5 the islands also stop standing upright in the square and take whichever quarter turn packs best.
    pub atlas: f64,
    /// Pack every part into one shared atlas; otherwise each part gets its own 0..1 square.
    pub one_atlas: bool,
    /// Texels a side that surface nothing can see gets, against the rest (`Mesh::seen`: inside a well, a face pressed
    /// against another part). 1 = the same as everything else; 0.5 = half a side, a quarter of the area, which the
    /// seen surface then has for itself. A net is dimmed whole, and only when nearly all of it is unseen.
    pub unseen: f64,
}

impl Default for Params {
    fn default() -> Self { Params { sharp: 45., tol: 0.08, seam_weight: 0.1, join: true, atlas: 0., one_atlas: false, unseen: 0.5 } }
}

#[derive(Deserialize, Default)]
pub struct PartIn {
    #[serde(default)]
    pub name: String,
    /// xyz per corner, three corners per triangle.
    pub positions: Vec<f32>,
    /// Edges that must be seams: two xyz endpoints (6 numbers) each.
    #[serde(default)]
    pub seams: Vec<f32>,
    /// Per input triangle, the file's polygon it belongs to (empty: triangles): no seam runs inside a polygon.
    #[serde(default)]
    pub polys: Vec<u32>,
    /// A symmetry plane the artist drew, as a point on it and its normal (6 numbers) in input units: empty means
    /// auto-detect. Honoured as drawn (`symmetry::hand`), also when the auto-detect declines (a near-symmetric model,
    /// one with many planes); a plane that mirrors under half the part is ignored, so a stray plane can't wreck a part.
    #[serde(default)]
    pub symmetry: Vec<f32>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Stats {
    pub islands: usize,
    pub tris: usize,
    pub flips: usize,
    /// Area-weighted mean of max(|ln σ1|, |ln σ2|): 0.05 ≈ 5% stretch.
    pub mean_stretch: f64,
    pub max_stretch: f64,
    /// Share of the area stretched under 5%.
    pub good_area: f64,
    /// Share of used texels claimed twice (512² raster of the final atlas; the worst part's, one atlas per part).
    pub overlap: f64,
    /// UV area of all triangles over the atlas area: how much of the square the packing fills (mean over parts,
    /// one atlas per part).
    pub efficiency: f64,
    /// The seams themselves (`judge`): how long, how much of them is out of sight, where they dead-end and turn.
    /// Measured on the charts before `join` hangs them into nets (a net's border is not a cut).
    pub seams: judge::Seams,
    pub ms: f64,
    /// How many of the `islands` are a mirrored half's image (`symmetry`): islands − twins counts each pair once.
    /// Engine-side only (not sent to the editor).
    #[serde(skip)]
    pub twins: usize,
}

/// Per corner (3 per triangle): `positions` xyz in the input's units, `uvs`. Per triangle: `stretch` (−1 = flipped),
/// `island` (numbered across all parts), `source` (its index in the input soup: the editor maps it to the file's polygons).
#[derive(Serialize)]
pub struct PartOut {
    pub positions: Vec<f32>,
    pub uvs: Vec<f32>,
    pub stretch: Vec<f32>,
    pub island: Vec<u32>,
    pub source: Vec<u32>,
}

#[derive(Serialize)]
pub struct Output {
    pub parts: Vec<PartOut>,
    pub stats: Stats,
}

/// Pack whole nets, in real units, so every part gets the same texel density: all into one square, or each part's
/// into its own; a mirrored net packs with its image beside it.
/// Least share of a net's area that nothing can see for the net to be dimmed (`Params::unseen`).
const DIM: f64 = 0.9;

/// The size a net packs at: `unseen` when nearly all of it is out of sight, else 1.
fn dim(m: &mesh::Mesh, isl: &[chart::Island], ms: &[usize], unseen: f64) -> f64 {
    let Some(seen) = m.seen.get() else { return 1. };
    let (mut dark, mut all) = (0., 0.);
    for &t in ms.iter().flat_map(|&i| &isl[i].l.tris) {
        all += m.a[t as usize];
        if !seen[t as usize] { dark += m.a[t as usize]; }
    }
    if all > 0. && dark >= DIM * all { unseen.clamp(0.05, 1.) } else { 1. }
}

/// `dim` for every net, a mirrored net and its image alike (dimmed only if both are).
fn dims(meshes: &[mesh::Mesh], isl: &[chart::Island], members: &[Vec<usize>], twins: &[(usize, usize)], unseen: f64) -> Vec<f64> {
    let mut k: Vec<f64> = members.iter().map(|ms| ms.first().map_or(1., |&i| dim(&meshes[isl[i].part], isl, ms, unseen))).collect();
    for &(a, b) in twins { let both = k[a].max(k[b]); (k[a], k[b]) = (both, both); }
    k
}

fn uv_set(m: &mesh::Mesh, isl: &[chart::Island], ms: &[usize], k: f64) -> pack::UvSet {
    let mut set = pack::UvSet { u: vec![], v: vec![], outline: vec![], tris: vec![], along: None, xyz: vec![] };
    for &i in ms {
        let (s, r) = (&isl[i], m.radius * k);
        let off = set.u.len();
        // the net's biggest book sets its turn: spine along an axis, pages either side, as in a mockup
        if let (None, Some([a, b])) = (set.along, s.spine) {
            let (a, b) = (a as usize, b as usize);
            set.along = Some((s.f.v[b] - s.f.v[a]).atan2(s.f.u[b] - s.f.u[a]));
        }
        set.outline.push(s.l.loops[0].iter().map(|&k| k as usize + off).collect());
        set.tris.extend(s.l.t.iter().map(|t| t.map(|k| k as usize + off)));
        set.u.extend(s.f.u.iter().map(|x| x * r));
        set.v.extend(s.f.v.iter().map(|x| x * r));
        set.xyz.extend(s.l.orig.iter().map(|&o| m.pt(o).map(|x| x * r)));
    }
    set
}

/// How much of its square a part's islands fill when packed on their own, a mirrored net with its image beside it
/// (`twins`, as the real pack lays them): what that part's atlas will be worth.
fn fill(m: &mesh::Mesh, isl: &[chart::Island], nets: &[usize], twins: &[(usize, usize)], p: &Params) -> f64 {
    let n = nets.iter().max().map_or(0, |x| x + 1);
    let mut members = vec![Vec::new(); n];
    for (i, &g) in nets.iter().enumerate() { members[g].push(i); }
    // sized as the real pack sizes them (`dims`; the islands' part isn't set yet, so `m` is given)
    let mut k: Vec<f64> = members.iter().map(|ms| dim(m, isl, ms, p.unseen)).collect();
    for &(a, b) in twins { let both = k[a].max(k[b]); (k[a], k[b]) = (both, both); }
    let mut slots: Vec<Option<pack::UvSet>> = members.iter().zip(&k).map(|(ms, &k)| Some(uv_set(m, isl, ms, k))).collect();
    let gap = pack::gap(slots.iter().flatten());
    let twin: mesh::Map<usize, usize> = twins.iter().copied().collect();
    let image: mesh::Set<usize> = twins.iter().map(|t| t.1).collect();
    let mut sets: Vec<pack::UvSet> = (0..n).filter(|g| !image.contains(g)).map(|g| {
        let s = slots[g].take().unwrap();
        match twin.get(&g) { Some(&h) => pack::twin(s, slots[h].take().unwrap(), gap), None => s }
    }).collect();
    pack::pack_in(&mut sets, true, p.atlas >= ANY_TURN, 8);
    sets.iter().map(pack::area).sum()
}

/// How much better the loose islands must pack than the nets before a net is broken up.
const NETS_PAY: f64 = 1.02;

/// From this `atlas` on, islands pack at whichever quarter turn fills best instead of standing upright.
const ANY_TURN: f64 = 0.5;

/// The share of its own smallest box a net has to fill at `atlas` = 1 to be left alone (`loosen`); `atlas` scales it.
const NET_FULL: f64 = 0.8;
/// How much a cut has to raise a net's box fill to be made.
const CUT_PAYS: f64 = 1.02;

/// Cut the nets that don't pack at their hinges. A net is measured by the box it will be placed in; one filling under
/// `NET_FULL × atlas` of it is cut in two at the hinge that leaves the two pieces filling their own boxes best (the
/// arm that sticks out of a flank comes off, the flank stays whole), and each piece is looked at again. A hinge is
/// a seam `join` closed, so opening it puts back a seam and nothing else: the islands stay as they are (same layout,
/// same count), each piece keeps its members where they lie — only net numbers change, so this costs a pack, not
/// a solve.
fn loosen(isl: &[chart::Island], nets: &[usize], atlas: f64) -> Vec<usize> {
    if !(atlas > 0.) { return nets.to_vec(); }
    let target = NET_FULL * atlas.min(1.);
    let n = nets.iter().max().map_or(0, |x| x + 1);
    let mut members = vec![Vec::new(); n];
    for (i, &g) in nets.iter().enumerate() { members[g].push(i); }
    // hinged: two islands of one net whose copies of a shared edge lie on each other
    let mut at: mesh::Map<u64, Vec<(usize, [f64; 4])>> = mesh::Map::default();
    for (i, s) in isl.iter().enumerate() {
        if members[nets[i]].len() < 2 { continue; }
        for lp in &s.l.loops {
            for k in 0..lp.len() {
                let (a, b) = (lp[k] as usize, lp[(k + 1) % lp.len()] as usize);
                let (a, b) = if s.l.orig[a] < s.l.orig[b] { (a, b) } else { (b, a) };
                at.entry(mesh::ek(s.l.orig[a], s.l.orig[b])).or_default().push((i, [s.f.u[a], s.f.v[a], s.f.u[b], s.f.v[b]]));
            }
        }
    }
    let mut hinged: Vec<mesh::Set<usize>> = vec![mesh::Set::default(); isl.len()];
    for list in at.values() {
        let [(i, p), (j, q)] = list[..] else { continue };
        let eps = 1e-6 * (p[2] - p[0]).hypot(p[3] - p[1]);
        if i != j && nets[i] == nets[j] && (0..4).all(|k| (p[k] - q[k]).abs() <= eps) { hinged[i].insert(j); hinged[j].insert(i); }
    }
    let (mut out, mut next, mut todo) = (vec![0usize; nets.len()], 0usize, members);
    while let Some(ms) = todo.pop() {
        if ms.is_empty() { continue; }
        let (area, bx) = join::net_box(isl, &ms);
        let mut best: Option<(f64, Vec<usize>, Vec<usize>)> = None;
        if ms.len() > 1 && area / bx < target {
            let inside: mesh::Set<usize> = ms.iter().copied().collect();
            for &i in &ms {
                for &j in hinged[i].iter().filter(|&&j| i < j && inside.contains(&j)) {
                    // i's side of the net without the hinge i–j; a net that holds together round it has no cut there
                    let (mut side, mut q) = (vec![i], 0);
                    let mut seen: mesh::Set<usize> = [i].into_iter().collect();
                    while q < side.len() {
                        let x = side[q];
                        q += 1;
                        for &y in &hinged[x] {
                            if inside.contains(&y) && !(x == i && y == j) && seen.insert(y) { side.push(y); }
                        }
                    }
                    if seen.contains(&j) { continue; }
                    let rest: Vec<usize> = ms.iter().copied().filter(|x| !seen.contains(x)).collect();
                    let fill = area / (join::net_box(isl, &side).1 + join::net_box(isl, &rest).1);
                    if best.as_ref().is_none_or(|b| fill > b.0) { best = Some((fill, side, rest)); }
                }
            }
        }
        match best {
            Some((fill, a, b)) if fill > CUT_PAYS * area / bx => todo.extend([a, b]),
            _ => { for &i in &ms { out[i] = next; } next += 1; }
        }
    }
    out
}

/// The nets as joined, or one of the looser assignments in `others`: pack each and keep whichever fills its square
/// best (the nets have to be beaten by `NETS_PAY`). All run over the same islands.
fn pick_nets(m: &mesh::Mesh, isl: &[chart::Island], nets: Vec<usize>, others: Vec<Vec<usize>>, p: &Params) -> Vec<usize> {
    let others: Vec<Vec<usize>> = others.into_iter().filter(|o| *o != nets).collect();
    if others.is_empty() { return nets; } // nothing broke up: no need to pack it twice
    let mut best = (fill(m, isl, &nets, &[], p) * NETS_PAY, nets);
    for o in others {
        let f = fill(m, isl, &o, &[], p);
        if f > best.0 { best = (f, o); }
    }
    best.1
}

/// The same choice where the two ways solve the part differently (a mirrored part: nets and loose halves are two
/// runs). `loose` is only called when the nets leave something on the table.
fn arbitrate(m: &mesh::Mesh, nets: (Vec<chart::Island>, Vec<usize>, Vec<(usize, usize)>),
             loose: impl FnOnce() -> (Vec<chart::Island>, Vec<usize>, Vec<(usize, usize)>), p: &Params) -> (Vec<chart::Island>, Vec<usize>, Vec<(usize, usize)>) {
    let a = fill(m, &nets.0, &nets.1, &nets.2, p);
    if a >= 0.5 { return nets; }
    let alt = loose();
    let b = fill(m, &alt.0, &alt.1, &alt.2, p);
    if b > a * NETS_PAY { alt } else { nets }
}

/// A face that under this share of its sky can see is seen from nowhere: depth-map noise where two parts touch, not a
/// view. Above it, however shaded (a groove, a trigger guard's inside), someone looking from the right side sees it.
const UNSEEN: f32 = 0.04;

/// Where a seam would be out of sight: per triangle, whether any of the sky round its face sees it with every part
/// of the model in the way (the exporter's own AO, `texture::bake::Occlusion`: 96 depth maps), at its middle and
/// halfway to each corner. Kept on each mesh as `Mesh::seen`, which prices seams (`chart::seam_cost`) and is what
/// `judge` reports as exposed. Shade is not hiding: pricing seams by how dark a spot is drew them into the trigger
/// guard and cut the gun's flank to get there.
fn see(parts: &[PartIn], meshes: &[mesh::Mesh]) {
    let occ = texture::bake::Occlusion::new(&parts.iter().map(|q| &q.positions[..]).collect::<Vec<_>>());
    meshes.par_iter().for_each(|m| {
        let seen = (0..m.f.len() as u32).into_par_iter().map(|t| {
            let (c, n) = (m.centroid(t), m.n[t as usize].map(|x| x as f32));
            let at = |q: mesh::V3| occ.ao(m.to_world(q), n);
            at(c).max(m.f[t as usize].iter().map(|&v| { let p = m.pt(v); at([0, 1, 2].map(|k| (c[k] + p[k]) / 2.)) }).fold(0., f32::max)) >= UNSEEN
        }).collect();
        let _ = m.seen.set(seen);
    });
}

/// The seams that show in the finished layout (`judge::Seams::shown`): every mesh edge whose two sides lie apart in
/// UV, by its length where it is in sight and its two faces are one smooth surface. A hinge inside a net is not one.
fn shown(meshes: &[mesh::Mesh], isl: &[chart::Island]) -> f64 {
    let mut sides: Vec<mesh::Map<u64, Vec<[f64; 4]>>> = meshes.iter().map(|_| mesh::Map::default()).collect();
    for s in isl {
        for t in &s.l.t {
            for k in 0..3 {
                let (a, b) = (t[k] as usize, t[(k + 1) % 3] as usize);
                let (a, b) = if s.l.orig[a] < s.l.orig[b] { (a, b) } else { (b, a) };
                sides[s.part].entry(mesh::ek(s.l.orig[a], s.l.orig[b])).or_default().push([s.f.u[a], s.f.v[a], s.f.u[b], s.f.v[b]]);
            }
        }
    }
    let (mut len, mut area) = (0., 0.);
    for (m, sides) in meshes.iter().zip(&sides) {
        area += m.a.iter().sum::<f64>() * m.radius * m.radius;
        for (&key, uv) in sides {
            let ([p, q], [s, t]) = (&uv[..], &m.edges[&key][..]) else { continue };
            if (0..4).all(|k| (p[k] - q[k]).abs() < 1e-6) || mesh::dot(m.n[*s as usize], m.n[*t as usize]) <= chart::SMOOTH.to_radians().cos() { continue; }
            len += m.sight(key) * mesh::dist(m.pt((key >> 32) as u32), m.pt((key & 0xffff_ffff) as u32)) * m.radius;
        }
    }
    if area > 0. { len / area.sqrt() } else { 0. }
}

pub fn unwrap(parts: &[PartIn], p: Params) -> Result<Output, String> {
    let t0 = Instant::now();
    if parts.is_empty() {
        return Err("no parts".into());
    }
    let named = |i: usize, e: String| if parts.len() > 1 { format!("{}: {e}", if parts[i].name.is_empty() { format!("part {}", i + 1) } else { parts[i].name.clone() }) } else { e };
    let meshes = parts.par_iter().enumerate()
        .map(|(i, q)| mesh::Mesh::from_soup(&q.positions).map(|mut m| { m.set_polys(&q.polys); m }).map_err(|e| named(i, e)))
        .collect::<Result<Vec<_>, _>>()?;
    see(parts, &meshes);
    #[allow(clippy::type_complexity)]
    let hand: Vec<mesh::Set<u64>> = meshes.par_iter().zip(parts).map(|(m, q)| m.edges_at(&q.seams)).collect();
    // a part that is another moved and turned (a box of identical cases) takes that part's islands, not a solve of its own
    let copy_of = copies::find(&meshes, &hand);
    let solved: Vec<Option<(Vec<chart::Island>, Vec<usize>, Vec<(usize, usize)>, judge::Raw)>> = meshes.par_iter().enumerate().map(|(i, m)| {
        if copy_of[i].is_some() { return None; }
        let seams = hand[i].clone();
        // a part with a left and a right comes out as two mirrored halves (`symmetry`). The mirror seam may not run
        // inside a polygon: a quad read back from a soup is one too, and mirroring it split more charts than it saved
        // on the gun benchmark (156 nets and 69 dead ends against 131 and 37 with symmetry held off there).
        let draw = &parts[i].symmetry;
        let sym = match draw[..] {
            // the plane the artist drew wins over the guess; it is dropped when it doesn't fit (under half mirrors)
            [px, py, pz, nx, ny, nz] if [px, py, pz, nx, ny, nz].iter().all(|x| x.is_finite()) && (nx != 0. || ny != 0. || nz != 0.) => {
                let p = m.to_local([px, py, pz]);
                symmetry::hand(m, p, [nx as f64, ny as f64, nz as f64])
                    .filter(|s| s.splits() && s.coverage(m) >= 0.5 && s.keeps(&seams))
                    .or_else(|| symmetry::find(m))
            }
            _ => symmetry::find(m),
        }
        .filter(|s| s.keeps(&seams) && !s.seam(m).iter().any(|&k| m.inside(k)));
        let (mut v, nets, twins, judge) = match sym {
            Some(s) => {
                let joined = symmetry::unwrap(m, &s, &seams, &p);
                // a net is a paper-model convenience; the atlas pays for its empty corners. Solve the part both
                // ways and keep whichever fills its square better (`arbitrate`).
                let (v, nets, twins) = if p.join && p.atlas > 0. {
                    let mut loose = p;
                    loose.join = false;
                    arbitrate(m, joined, || symmetry::unwrap(m, &s, &seams, &loose), &p)
                } else { joined };
                // the halves' cuts are the part's cuts; the size change doesn't move them
                let j = judge::measure(m, &v);
                (v, nets, twins, j)
            }
            None => {
                let mut v = chart::unwrap(m, &seams, &p);
                // before `join`: after it the charts' shared borders are no longer cuts
                let j = judge::measure(m, &v);
                if !p.join { let n = v.len(); (v, (0..n).collect(), vec![], j) } else {
                    let nets = join::join(m, &mut v, p.tol);
                    // cut at the hinges that pay; at full `atlas` every island on its own is tried as well
                    let mut looser = vec![loosen(&v, &nets, p.atlas)];
                    if p.atlas >= 1. { looser.push((0..v.len()).collect()); }
                    let nets = if p.atlas > 0. { pick_nets(m, &v, nets, looser, &p) } else { nets };
                    (v, nets, vec![], j)
                }
            }
        };
        for s in &mut v { s.part = i; }
        Some((v, nets, twins, judge))
    }).collect();
    let per_part: Vec<_> = (0..meshes.len()).map(|i| match &copy_of[i] {
        Some((a, map)) => {
            let (v, nets, twins, judge) = solved[*a].as_ref().unwrap();
            (copies::islands(&meshes[*a], &meshes[i], map, v, i), nets.clone(), twins.clone(), *judge)
        }
        None => solved[i].clone().unwrap(),
    }).collect();
    // number nets across parts; an island's id in the output is its net's
    let (mut isl, mut net, mut twins, mut count, mut seams) = (Vec::new(), Vec::new(), Vec::new(), 0, judge::Raw::default());
    for (v, g, t, j) in per_part {
        net.extend(g.iter().map(|x| x + count));
        twins.extend(t.iter().map(|&(a, b)| (a + count, b + count)));
        count += g.iter().max().map_or(0, |x| x + 1);
        isl.extend(v);
        seams.add(j);
    }

    // pack whole nets, in real units, so every part gets the same texel density: all into one square, or each
    // part's into its own; a mirrored net packs with its image beside it
    let mut members = vec![Vec::new(); count];
    for (i, &g) in net.iter().enumerate() { members[g].push(i); }
    let image: mesh::Map<usize, usize> = twins.iter().map(|&(a, b)| (b, a)).collect();
    let twin: mesh::Map<usize, usize> = twins.iter().copied().collect();
    let atlases: Vec<Vec<usize>> = if p.one_atlas { vec![(0..count).filter(|g| !image.contains_key(g)).collect()] } else {
        (0..meshes.len()).map(|k| (0..count).filter(|&g| isl[members[g][0]].part == k && !image.contains_key(&g)).collect()).collect()
    };
    let k = dims(&meshes, &isl, &members, &twins, p.unseen);
    let sets: Vec<pack::UvSet> = members.iter().zip(&k).map(|(ms, &k)| uv_set(&meshes[isl[ms[0]].part], &isl, ms, k)).collect();
    let mut slots: Vec<Option<pack::UvSet>> = sets.into_iter().map(Some).collect();
    let mut uv: Vec<(Vec<f64>, Vec<f64>)> = vec![Default::default(); count];
    for a in &atlases {
        let gap = pack::gap(a.iter().chain(a.iter().filter_map(|g| twin.get(g))).map(|&g| slots[g].as_ref().unwrap()));
        let mut group: Vec<pack::UvSet> = a.iter().map(|&g| {
            let s = slots[g].take().unwrap();
            match twin.get(&g) { Some(&h) => pack::twin(s, slots[h].take().unwrap(), gap), None => s }
        }).collect();
        if !group.is_empty() { pack::pack(&mut group, true, p.atlas >= ANY_TURN); }
        for (&g, mut set) in a.iter().zip(group) {
            if let Some(&h) = twin.get(&g) {
                let n = members[g].iter().map(|&i| isl[i].f.u.len()).sum();
                uv[h] = (set.u.split_off(n), set.v.split_off(n));
            }
            uv[g] = (set.u, set.v);
        }
    }
    for (ms, set) in members.iter().zip(uv) {
        let mut off = 0;
        for &i in ms {
            let k = isl[i].f.u.len();
            isl[i].f.u = set.0[off..off + k].to_vec();
            isl[i].f.v = set.1[off..off + k].to_vec();
            off += k;
        }
    }

    let mut out: Vec<PartOut> = meshes.iter().map(|_| PartOut { positions: vec![], uvs: vec![], stretch: vec![], island: vec![], source: vec![] }).collect();
    let (mut n, mut flips, mut sum_e, mut sum_a, mut good, mut max_e) = (0, 0, 0., 0., 0., 0f64);
    for (si, s) in isl.iter().enumerate() {
        let (m, o) = (&meshes[s.part], &mut out[s.part]);
        for (i, tri) in s.l.t.iter().enumerate() {
            for &lv in tri {
                let q = m.pt(s.l.orig[lv as usize]);
                o.positions.extend((0..3).map(|k| (q[k] * m.radius + m.center[k]) as f32));
                o.uvs.extend([s.f.u[lv as usize] as f32, s.f.v[lv as usize] as f32]);
            }
            let (e, a) = (s.f.e[i], m.a[s.l.tris[i] as usize] * m.radius * m.radius);
            if e.is_finite() {
                sum_e += e * a;
                sum_a += a;
                max_e = max_e.max(e);
                if e < 0.05 { good += a; }
                o.stretch.push(e as f32);
            } else {
                flips += 1;
                o.stretch.push(-1.);
            }
            o.island.push(net[si] as u32);
            o.source.push(m.src[s.l.tris[i] as usize]);
            n += 1;
        }
    }
    let (overlap, efficiency) = if p.one_atlas {
        let all: Vec<f32> = out.iter().flat_map(|o| o.uvs.iter().copied()).collect();
        (pack::overlap(&all, 512), pack::efficiency(&all))
    } else {
        let per: Vec<(f64, f64)> = out.par_iter().map(|o| (pack::overlap(&o.uvs, 512), pack::efficiency(&o.uvs))).collect();
        (per.iter().map(|x| x.0).fold(0., f64::max), per.iter().map(|x| x.1).sum::<f64>() / per.len() as f64)
    };
    let area: f64 = meshes.iter().map(|m| m.a.iter().sum::<f64>()).sum();
    let stats = Stats {
        islands: count, tris: n, flips, overlap, efficiency, twins: twins.len(),
        seams: judge::Seams { shown: shown(&meshes, &isl), ..seams.seams(area.sqrt()) },
        mean_stretch: if sum_a > 0. { sum_e / sum_a } else { 0. },
        max_stretch: max_e,
        good_area: if sum_a > 0. { good / sum_a } else { 0. },
        ms: t0.elapsed().as_secs_f64() * 1e3,
    };
    Ok(Output { parts: out, stats })
}

/// One part, no seams: the shapes and tests use this.
pub fn unwrap_soup(soup: &[f32], p: Params) -> Result<Output, String> {
    unwrap(&[PartIn { positions: soup.to_vec(), ..Default::default() }], p)
}

/// Pack islands given as u,v pairs per corner, as they are now (after hand edits): sizes kept, no rotation unless asked.
pub fn repack(islands: Vec<Vec<f32>>, rotate: bool) -> Vec<Vec<f32>> {
    let mut sets: Vec<pack::UvSet> = islands.iter().map(|c| {
        let (u, v): (Vec<f64>, Vec<f64>) = c.chunks_exact(2).map(|p| (p[0] as f64, p[1] as f64)).unzip();
        let outline = vec![(0..u.len()).collect()];
        let tris = (0..u.len() / 3).map(|t| [3 * t, 3 * t + 1, 3 * t + 2]).collect();
        pack::UvSet { u, v, outline, tris, along: None, xyz: vec![] }
    }).collect();
    if sets.iter().any(|s| s.u.is_empty()) { return islands; }
    pack::pack(&mut sets, rotate, false);
    sets.into_iter().map(|s| s.u.iter().zip(&s.v).flat_map(|(&u, &v)| [u as f32, v as f32]).collect()).collect()
}

#[derive(Serialize, Debug)]
pub struct CheckRow {
    pub shape: &'static str,
    pub pass: bool,
    /// The ideal this shape is held to, in words.
    pub ideal: &'static str,
    pub stats: Stats,
}

/// Each core shape against its known ideal unwrap (`ideal`), at the given params. Everything: no flips, no
/// overlap. Cube: the Latin cross. Cylinder: the tin can. Cone: sector with the disc on its arc. All three at 0%
/// stretch, one piece. Torus and knot: one seamless strip. Sphere and capsule (no flat ideal): one piece or a
/// few, at most 12% stretch.
pub fn check(p: Params) -> Vec<CheckRow> {
    shapes::NAMES.par_iter().map(|&shape| {
        let out = unwrap_soup(&shapes::get(shape).unwrap(), p).expect("core shape");
        let (s, part) = (out.stats, &out.parts[0]);
        let flat = |ok: bool| s.islands == 1 && s.mean_stretch < 0.005 && ok;
        let (ideal, ok) = match shape {
            "cube" => ("Latin cross", flat(ideal::cube_cross(part))),
            "cylinder" => ("tin can: strip + caps on its long sides", flat(ideal::tin_can(part))),
            "cone" => ("sector + disc on its arc", flat(ideal::cone_net(part))),
            "torus" => ("one seamless rectangle", s.islands == 1 && ideal::rectangle(part)),
            "knot" => ("one seamless strip", s.islands == 1),
            _ => ("≤ 4 pieces, ≤ 12% stretch", s.islands <= 4 && s.mean_stretch <= 0.12),
        };
        let pass = s.flips == 0 && s.overlap < 0.001 && ok;
        CheckRow { shape, pass, ideal, stats: s }
    }).collect()
}
