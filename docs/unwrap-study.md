# Auto unwrap: where it stands, what others do, where to go next

Study of 2026-11-15. Three inputs: a read of the pipeline (`engine/src`: `region`, `chart`, `flatten`, `join`, `pack`,
`judge`, `lib`), a fresh run of the gun benchmark with its images, and a survey of papers and tools.

How far to trust each part:
- **Code and benchmark**: read and run today.
- **Papers and tools**: from search results and abstracts, not full texts. Items marked *(recall)* are from memory and
  were not re-checked today.
- **No competitor was run.** Every "we are behind / ahead" below is a reasoned guess until §4.1 exists.

## 1. Today's numbers (gun.soup, default params)

| | value | read |
|---|---|---|
| flips / overlap | 0 / 0.001% | solid |
| mean stretch | 2.21% (88.9% of area under 5%) | very good |
| red area (`hot`) | ≤ 0.94% on every part | very good |
| islands | 130 over 10 parts | fair; see small islands |
| **atlas fill** | **45.3%** (parts: 22–55%) | **the weak number** |
| seam length | 29.7 √A, 17% hidden | no baseline to judge by |
| spurs | 36 | should trend to 0 |
| staircase share | 6.5% (part3 7.9%, part5 11%) | visible in the layouts |
| seam inside a polygon | 0.28% | the spec says 0 |
| small islands | part3: 18 of 31; part4: 37 of 48; part9: 5 of 8 | too many crumbs |
| time | 2.3 s | fine |

From the images:
- **part4 (slide)**: flanks are whole and read well, but nets carry long thin arms and tails, so each net's box is half
  empty and the packer cannot recover it.
- **part3, part9**: hairline islands, one triangle wide, run as long curved threads across the square. They are
  unpaintable, each pays padding on both sides, and they block the space they cross. I did not trace which stage
  leaves them; `join`'s `THIN` / `SLIVER` fills evidently do not catch them.
- **part3**: big parallelogram islands sit slanted. `pack::turns` puts "upright" ahead of the tightest box. That is a
  deliberate readability choice, and it costs fill.
- **part0 (frame)**: the butterfly is good. One island (top right) is a spiky fan.

## 2. What we do well

1. **Distortion and validity.** 0 flips, ~0 overlap, 2% stretch on a real model. LSCM → ARAP on a prefactored
   Cholesky, SLIM for charts with holes, `carve` for self-overlap, `cool` for hot spots. This is at or past what the
   seam-learning papers report as "comparable distortion".
2. **A seam cost that knows what an artist knows** (`chart::seam_cost`, `turn_path`): cheaper in concave creases and on
   hidden surface, ×1000 inside a file polygon, bends priced so a cut follows an edge loop. xatlas and Blender's Smart
   UV Project have nothing like it. They cut by normal angle alone *(recall)*.
3. **Hard-surface charting by box frame** (`region`): flat faces vote a frame, patches take the side they face, a Potts
   pass keeps groove walls on their flank. PartUV (SIGGRAPH Asia 2025) lists nearly the same heuristic: label faces by
   alignment with the part's oriented box normals, then take connected components. We got there independently, and our
   Potts smoothing is a step beyond it.
4. **Stretch against seam as one price** (`seam_weight` in `solve`, `reattach`, `ring_split`). This is OptCuts' idea
   (distortion bound + seam length), done as discrete choices instead of a joint optimisation. It is fast, 2.3 s for
   29k triangles; OptCuts takes minutes *(recall)*.
5. **Things nobody else ships together**: seamless torus maps, mirror symmetry solved once, identical parts sharing one
   layout, quads and n-gons exported whole, hand seams re-solved locally, Blender-exact manual unwrap.
6. **`judge.rs`.** Measuring spurs, staircases and hidden share is rare. The 2026 learned-seam papers themselves say
   there is no accepted metric for seam quality and fall back on user studies. This is an asset; use it harder.
7. **The rules**: core shapes as spec, no special-casing, judge by image.

## 3. What others do

### Learned seams (the 2025–26 wave)
ArtUV, SeamGPT (Hunyuan3D Studio), SeamCrafter, DreamUV, SeamGen, SeamFlow: models trained on artist-made UV sets that
predict which edges are seams (autoregressive, then flow matching over edge probabilities), followed by a classical
flattener. Reported gains are in seam and island counts close to artist references, not in distortion.

Caveats: SeamFlow is listed at ~712M parameters. SeamGen's own limitations say it "may occasionally produce invalid UV
atlases" and needs a classical fallback. I found no hard-surface or quad-loop evaluation.

**Verdict: watch, do not build.** Our pipeline already has the socket for it: an edge-probability map is just one more
factor in `seam_cost`. If a small open model appears, it plugs in there as an optional prior, and the engine still
guarantees validity.

### PartUV (2025)
A learned part tree (PartField), then a top-down search for the fewest charts under a distortion threshold, with
geometric heuristics per part. It reports fewer charts and shorter seams than xatlas and Blender, in tens of seconds.

We already get parts for free from the FBX and from loose shells. The idea worth taking is the **search**: try
candidate chartings and keep the one with the fewest charts under `tol`. We commit to a single `region` charting.

### Classical cut optimisation
- **OptCuts** (2018): alternates cutting and merging seams with relaxing, under a distortion bound. `cool` is its
  interior split. We lack its **merge move** on a finished layout: glue two islands along a seam and keep the result
  if it stays under `tol`. `reattach` and `join`'s fills do this only for small orphans.
- **Autocuts**, **Variational Surface Cutting** (2017–18): continuous versions of the same. Slow and
  conformal-leaning. Nothing to take.
- **D-Charts / developable fitting** (Julius 2005, *recall*): grow charts that fit a developable proxy (plane,
  cylinder, cone, general ruled). This is the general form of what `ring_split` and the "simple curved region" rule do
  case by case. It is a candidate replacement for `split`'s two-means on normals, which is the crudest step we have.

### Flattening
Blender 4.3 added SLIM as "Minimum Stretch". We already run SLIM. Scaffold-based bijective maps (Jiang 2017) and
follow-ups prevent global overlap inside the solve, where we carve after it. At 2.2% stretch and 0 flips there is
little left to win here. **Skip.**

### Packing
- **xatlas / Blender 3.6 "Exact Shape"**: bitmap raster, bottom-left placement. This is what `pack.rs` does.
- **UVPackmaster** (commercial): time-budgeted search over orderings and rotations, plus stacking of similar islands
  *(recall)*. The TABI paper measured it failing or overlapping on some inputs, so it is not flawless.
- **Box Cutter** (2018) and **Atlas Refinement with Bounded Packing Efficiency** (2019): improve fill by **cutting
  charts**. Box Cutter finds big empty boxes and cuts the charts round them. It reports +68% fill on average for at
  most 50% more boundary. The 2019 paper squares charts up into rectangles and guarantees a fill, 80% in its results,
  at about 79% more boundary.
- **TABI / FastAtlas** (2025–26): real-time packers for texture-space shading. Not our problem.

### Commercial unwrappers
Ministry of Flat (in Cinema 4D) says it detects 20+ topology types and treats each differently, with separate hard and
soft surface stages. That is the opposite of our no-special-case rule, and closed. RizomUV's autoseams (Pelt, Mosaic,
Box) are also closed. Neither publishes anything to learn from. They only matter as baselines to beat.

## 4. Where we can improve, in order of gain per effort

### 4.1 A scoreboard first (small)
One gun and seven primitives is a narrow view, and we have never run a competitor. Add 8–12 models: more hard surface,
two organic, two CAD (ABC or Thingi10k are free). Extend `examples/gun.rs` to print one table row per model. Run the
same models through xatlas and Blender (Smart UV Project, and seams-from-sharp + Minimum Stretch;
`tools/blender-unwrap-ref.py` already drives Blender headless) and measure them with our own `Stats` and `judge`.
Everything below gets judged on that table.

### 4.2 Atlas fill, 45% → 65%+ (the biggest visible win)
The packer is not the problem. It is raster-exact and already fills holes. The shapes it is given are. In order:
1. **Cut a net at its worst hinge, not all or nothing.** `loosen` breaks a whole net or keeps it, and `atlas`
   defaults to 0, so nothing breaks. Box Cutter's lesson in our terms: a net's hinges are free cuts (already seams
   before `join`), so drop the one hinge whose removal most raises box fill and repeat while it pays. The slide's long
   arms come off and the flank stays whole.
2. **Texel density tiers.** One density for everything is strict. Artists shrink what is never seen. `Mesh::hidden`
   already marks it, so scale hidden islands by a factor (0.5 → a quarter of the area) behind a param.
3. **Stack twins and copies** (option, off by default). Mirrored halves and identical parts on the same texels is
   standard game practice and nearly doubles density on a symmetric gun. It breaks unique paint (a one-sided decal),
   so it must be the user's choice. `copies.rs` already notes "no stacking" as its ceiling.
4. **More packing trials.** 32 trials vary only width and two orderings. Add shuffled orders within size classes and
   the tight-box turn as a candidate next to "upright" for islands with no clear up. Cheap, a few points.

### 4.3 Crumbs: hairlines, spurs, small islands (medium)
- Find which stage leaves the one-triangle-wide threads (part3, part9) and fold them into a neighbour. A bevel strip
  belongs to the face it rounds.
- A final OptCuts-style **merge pass**: for every seam between two islands, try gluing (`book` as a fill already does
  the work) and keep it if clean and under `tol`. This goes for `small` (37 on the slide) and `spurs` (36).
- `inside` 0.28% → 0: some path still cuts a polygon. Tighten `tests/seams.rs` to assert it on the gun.

### 4.4 Real visibility instead of five rays (medium, reuses existing code)
`region::hidden` is five rays from one triangle per region, a yes/no. The texture exporter already has `Occlusion`
(96 depth maps of the visible parts). Use it per triangle as a 0..1 visibility. Three payoffs:
- `seam_cost` falls continuously in grooves, undersides and between parts. Today a seam on a part's face that is
  pressed against another part costs full price, because `hidden` only sees its own part.
- The density tiers of 4.2 get a real signal.
- `judge`'s hidden share becomes meaningful across parts.

Optional addition: a mild prior for down- and back-facing surface, where artists hide seams.

### 4.5 Developable proxies for curved charts (larger, research)
Replace `split`'s two-means on normals with growth toward the best-fitting developable (plane → cylinder → cone).
Expect fewer staircase seams on part3 / part5 and fewer pieces on turned parts. It must pass the core shapes unaided,
and it is the general algorithm that makes `ring_split` a consequence, not a rule. Try it only after 4.1 shows where
curved regions lose.

### 4.6 Candidate search over chartings (larger)
PartUV's point: solve two or three chartings per part (the box frame as now, a looser `sharp`, proxy growth) and keep
the cheapest by the cost `solve` already returns. Parts solve in parallel and take 2 s in total, so the budget exists.

### Not worth doing
- Swapping flatteners (ABF, BFF, scaffold maps): stretch is already 2%.
- Real-time packers (TABI, FastAtlas): wrong problem.
- Training our own seam model: no data, and the public ones are large and not yet reliable.

## 5. Sources
- PartUV: https://arxiv.org/abs/2511.16659
- ArtUV: https://arxiv.org/pdf/2509.20710
- Hunyuan3D Studio / SeamGPT: https://arxiv.org/pdf/2509.12815
- SeamGen: https://arxiv.org/html/2607.12379
- SeamFlow: https://www.alphaxiv.org/abs/2609.04751
- DreamUV: https://arxiv.org/pdf/2606.22445
- OptCuts: https://www.cs.ubc.ca/labs/imager/tr/2018/OptCuts/
- Variational Surface Cutting: https://ri.cmu.edu/publications/variational-surface-cutting
- Box Cutter: https://www.cs.ubc.ca/labs/imager/tr/2018/BoxCutter
- Atlas Refinement with Bounded Packing Efficiency: https://ustc-gcl-f.github.io/projects/AAAtlas/index.html
- TABI: https://arxiv.org/abs/2602.07782v1
- Blender 4.3 Minimum Stretch (SLIM): https://developer.blender.org/docs/release_notes/4.3/modeling/
- Blender 3.6 packing shapes: https://wiki.blender.org/release_notes/3.6/modeling/
- Ministry of Flat: https://www.quelsolaar.com/ministry_of_flat
- Houdini Labs RizomUV Unwrap (Pelt / Mosaic / Box): https://www.sidefx.com/docs/houdini/nodes/sop/labs--rizomuv_unwrap-1.0.html

## 6. Scoreboard (added 2026-11-15, after the study)

§4.1 is built. `tools/unwrap-bench.py` (Blender, headless) turns every mesh in a folder into a `.bench` file: one part
per material, welded, triangulated, with three UV sets — the file's own (**artist**), Smart UV Project 66° (**smart**),
and seams at 45° + Minimum Stretch + Average Islands Scale + Pack Islands exact shape (**sharp**).
`engine/examples/bench.rs` unwraps the same triangles with default params and measures all four layouts with one
function, so the columns compare. Run:

    blender -b --factory-startup --python tools/unwrap-bench.py -- testdata/bench/src testdata/bench
    cd engine && CARGO_TARGET_DIR=target/check cargo run --release --example bench -- ../testdata/bench

Meshes: 15 from Khronos glTF-Sample-Assets (CC0 or CC-BY 4.0, in the git-ignored `testdata/bench/src`): AntiqueCamera,
Avocado, BarramundiFish, BoomBox, CommercialRefrigerator, Corset, DamagedHelmet, IridescenceLamp, Lantern,
MaterialsVariantsShoe, PotOfCoals, SheenChair, SunglassesKhronos, ToyCar, WaterBottle. 525k triangles. All are
triangulated game assets, so the polygon-aware seam rules are not exercised here; the gun stays the test for those.

Mean over the 15 meshes (each mesh weighs the same; islands and ms are sums):

| method | islands | seam / √A | stretch % | red % | flipped % | fill % | ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| barista | 1838 | 15.0 | 3.41 | 0.25 | 0.00 | 48.3 | 54 222 |
| artist | 4882 | 18.4 | 23.75 | 14.83 | 0.51 | (see below) | n/a |
| Blender smart | 9633 | 39.5 | 11.44 | 2.40 | 0.00 | 42.3 | 1 612 |
| Blender sharp | 3280 | 22.5 | 43.59 | 34.52 | 0.02 | 52.6 | 39 175 |

How to read the artist row: five files tile or stack their UVs on purpose (Refrigerator, Corset, DamagedHelmet,
SheenChair, Sunglasses: overlap 23–100%, "fill" over 100%), which also inflates their stretch. On the ten files with a
clean single atlas the artists fill **26.8–78.4%, mean 60%**; we fill 42.0–60.2%, mean 51% on the same ten.

What it says:
1. **Stretch: we lead by a wide margin** (3.4% against 11% and 44%), with no flipped area and no overlap.
2. **Seams: shortest on average and fewest islands**, about a fifth of Smart UV's count.
3. **But on round and organic shapes artists cut about half as much as we do**: Avocado 2.1 vs our 5.5, WaterBottle
   2.5 vs 6.1, PotOfCoals 2.7 vs 8.3, IridescenceLamp 4.9 vs 9.0, Corset 7.0 vs 14.1. They accept 8–17% stretch there;
   our `tol` of 8% does not. New item: try a looser `tol` / higher `seam_weight` on smooth regions and judge the images.
4. **Fill: about 9 points behind artists** (51% vs 60% on clean atlases), level with Blender's exact-shape pack. §4.2
   stands. Worst: SunglassesKhronos 28%, IridescenceLamp 42%.
5. **Speed is a weakness the gun hid.** ToyCar (109k triangles) 23 s, Refrigerator (209k) 14 s, Sunglasses 4 s for
   13k, PotOfCoals 2.8 s for 18k. Smart UV does the whole set in 1.6 s. New item: profile ToyCar and Sunglasses.
6. Outlier to look at: BoomBox, our stretch 10.4%.

Limits: one run, Blender 5.2 at mostly default settings, margins only roughly matched (Blender 0.005, ours 3 texels of
512). xatlas was not run (not installed; Blender's exact-shape pack is the same family). `judge`'s hidden / spur /
staircase numbers are ours only, so they are not in the table.

## 7. Atlas fill, first pass (2026-11-15)

§4.2 items 1 and 4, all behind the existing `atlas` dial ("Atlas over nets" in the Dock). **The default (0) is
unchanged**, byte for byte: the cube's cross and every other net stay as they were.

What changed (`lib.rs` `loosen` / `fill` / `pick_nets`, `pack.rs` `turns`):
- **Nets are cut at a hinge, not broken whole.** A net filling under 80% × `atlas` of its smallest box is cut at the
  hinge that leaves both pieces filling their own boxes best, and each piece is looked at again. Before, `atlas` broke
  a share of the nets under 48% into all their islands.
- **At 1, every island on its own is tried as well**, and whichever candidate really packs best is kept.
- **The fill estimate now packs a mirrored net with its twin**, as the real pack does. It measured the half alone, so a
  mirrored part never loosened (gun part1 sat at 23% whatever the dial said; it now reaches 70% at 1).
- **From 0.5, islands take whichever quarter turn packs best** instead of standing upright, with the tightest box's
  turns tried beside the squared-up ones. Mirrored halves then no longer face each other in the square.

| `atlas` | gun fill | gun islands | gun time | 15-mesh fill | 15-mesh islands | 15-mesh seam | 15-mesh time |
|---|---:|---:|---:|---:|---:|---:|---:|
| 0 (default) | 45.3% | 130 | 2.4 s | 48.3% | 1838 | 15.0 | 44 s |
| 0.5 | 49.1% | 130 | 5.8 s | | | | |
| 0.8 | 53.5% | 138 | 5.5 s | 51.7% | 1918 | 15.4 | 85 s |
| 1 | 61.3% | 173 | 6.7 s | 53.8% | 2314 | 17.3 | 112 s |

Stretch, flips and overlap do not move (the islands are the same). Biggest gains at 1: Lantern 54 → 75%, Sunglasses
28 → 39%, AntiqueCamera 57 → 65%, Refrigerator 56 → 63%. No change: Shoe, Lamp, BoomBox (few nets to cut).

Tried and dropped: 128 packing trials instead of 32 (+0.6 points for twice the time); 16 trials with free turns (the
slide lost 5 points).

Still open:
- Artists average 60% on clean atlases; we reach 54% at the full dial. What is left is island shape (the frame's
  flank with its trigger-guard hole, L-shaped flanks) and the unused levers of §4.2: lower density on hidden surface,
  stacking twins and copies.
- The pack is the cost: free turns double the masks tried. `Atlas::find` is a brute-force scan (marked `ponytail:`).
- Mirrored parts still loosen all or nothing (`arbitrate`); hinge cuts would have to be made on both twins alike.

## 8. Hiding seams (2026-11-15)

§4.4, done the narrow way after two wider ways failed by eye.

**What shipped.** `lib::see` asks the exporter's AO (`Occlusion`, 96 depth maps of every part) one question per
triangle: can anything outside the model see it? That is `Mesh::seen`, and `seam_cost` quarters a seam where the
answer is no. Before, "hidden" was five rays from one triangle per region, against the part alone; now it is per
triangle and other parts count, so the face a part presses against its neighbour is a place to hide a seam.
`judge` reports two new numbers: `exposed` (seam length that can be seen at all) and `bare` (seen *and* on smooth
surface, no hard edge to run along — the seams that actually show).

Gun, same measure before and after: seam length 29.68 → 28.96, bare seam length −4%, staircases 6.5% → 4.2%,
islands 130 → 125, stretch 2.21% → 2.10%, fill 45.3% → 45.9%; spurs 36 → 40 (worse). The frame's two flanks stay
whole and matched. The 15-mesh scoreboard is level (seam 15.0 → 14.9, fill 48.3 → 47.6, stretch 3.41 → 3.64): they
are mostly single parts with nothing unseen, so this has nothing to act on there.

**What failed, and why it matters.**
1. *Pricing by how shaded a spot is* (AO as a 0..1 weight). The inside of the trigger guard is dark but in plain
   view; seams were drawn there and a split across the visible flank became "cheap". Shade is not hiding.
2. *Charging chart borders for crossing smooth visible surface* (in `region`'s Potts labelling). The number improved
   (bare −17%) and the picture got worse: the left flank was cut in two and no longer matched the right, because one
   side of the gun has other parts against it and the other doesn't. A measure that rewards an asymmetric layout on
   a symmetric part is missing a term.

**What this says about the idea.** Most seams on a hard-surface model are not a choice: they sit on hard edges, where
they belong. On the gun, 68% of seam length can be seen and only 18% is bare. Hiding only has room to act on the
discretionary cuts (cone tips, hole seams, splits), which is why the gain is a few percent. The bigger wins left:
- **Close the visible seams first when joining nets.** `join` picks hinges by flatness and length; a hinge on a
  bare seam should rank first, since joining removes it from the texture.
- **Smooth, single-part meshes** (the avocado, the bottle): nothing is unseen, so hiding means the underside and the
  back, or a crease. That needs a view prior (where the model is looked at from), which is the user's to give — a
  "front" per model — not something to guess.
- **Symmetry as a term in the measure**, so `judge` stops preferring layouts like failure 2.

## 9. Joining by sight, and the crumbs (2026-11-15)

**New measure, kept.** `Stats.seams.shown` (`lib::shown`): the seams that show in the *finished* layout — mesh edges
whose two sides lie apart in UV after nets are joined and packed, by their length where they are in sight and on
smooth surface, over √area in real units. The other seam numbers are taken before `join` and with every part scaled
to the same size, so this is the one to quote. Gun: 6.83 with nets off, 6.16 with them (nets close 10% of it).

**Tried, not kept: ranking net joins by the visible seam they close.** `shown` stayed at 6.16. The joins that close
smooth seams are already taken first (flattest first), and most smooth visible seams are between charts that were cut
*because* they would not flatten together, so no rigid hinge can close them.

**Crumbs: traced, not fixed.** `cargo run --release --example crumbs -- ../testdata/gun.soup 3 9` lists them. On
part3, 28 of 43 islands are crumbs: about 20 of 1–10 triangles (nearly all on hidden surface, each its own net) and
a few long hidden strips one triangle wide (part9: 112 triangles, 0.57% of the area, width 0.4% of √area). They cost
little atlas; they cost tidiness and island count.

Why they stay: `join` does try to fill each back into its neighbour (`chart::book` as a fill). On part3 that fails
93 times at the same point — pinned along the border it shares, the piece does not fit as it lies (it crosses the
parent's outline, or one triangle flips), and `refill`, which reopens the notch round it, fails too. The long strip on
part9 misses by one flipped triangle in 112.

The fix that follows from that, for a session of its own: **a partial fill**. Where a pinned piece fails on a few
triangles, fill the part that fits and leave only the failing triangles behind, instead of refusing the whole piece.
It needs `book` to hand back leftovers, in the most delicate code of the engine. Not done: splitting a failed orphan
in two and retrying is simpler but can leave eight crumbs where there was one.

## 10. Partial fill (2026-11-15)

The fix §9 named, done: `chart::book_part`. When an orphan of 8 triangles or more fails to fill into its neighbour,
it is pinned along their shared border as before and grown from that border over the triangles that lie clean (not
flipped, clear of the parent's outline, not on the parent, not on each other). The biggest clean piece is filled in;
the rest stays out as islands where it lay, and is looked at again on the next pass.

| | before | after |
|---|---:|---:|
| gun nets | 125 | 118 |
| gun part3 nets | 33 | 27 |
| gun part3, share of the square under small islands | 14.4% | 3.3% |
| gun part9, the same | 19.1% | 3.9% |
| gun stretch, mean / max | 2.10% / 3.42 | 2.12% / 5.35 |
| 15-mesh seam length (finished layout) | 14.9 | 14.1 |
| 15-mesh stretch | 3.64% | 3.73% |
| 15-mesh fill | 47.6% | 47.8% |

Largest seam drops: IridescenceLamp 9.7 → 7.7, SheenChair 13.1 → 11.3, DamagedHelmet 19.0 → 16.9, AntiqueCamera
43.8 → 40.4, ToyCar 18.3 → 16.8. The long threads across part3's layout are gone. The price is a little stretch on
the filled pieces (a fill may squash its orphan, `FILL_STRETCH`), which is where the gun's max went.

No test of its own: it runs under the suite's invariants (no flips, no overlap, the core shapes, `gun_packs_tightly`)
and the scoreboard. A small constructed case would be worth having.

**Still there: part9's threads.** Two fixes were tried on them and removed, each built on a wrong guess about what
they were:
1. *Thin strips may hang on a net only along a quarter of their outline.* Changed nothing on part9 and broke up nets
   elsewhere (118 → 127).
2. *Cut a thin strip where it leaves its parent's border before filling it.* 118 → 138 islands, threads unchanged.

What they are (seen with `JOIN=0`): hidden rim strips one triangle wide that leave charting already shaped like the
outline they run round, some of them closed loops. They are charts in their own right before `join` sees them, so
the place to deal with them is `region` — a hidden rim that thin should go to the face it borders when the charts
are made, not be repaired afterwards.

## 11. Hidden surface, mesh cleaning, and where the time goes (2026-11-15)

**Hidden surface gets fewer texels (shipped, default on).** `Params.unseen` (the Dock's "Hidden surface", default
50%): a net of which 90% or more is surface nothing outside the model can see packs at that share of the side, so a
quarter of the area. A mirrored net and its twin are sized alike. What it buys is texels on the surface that is
seen, measured as the biggest island scale x sqrt(area) (`texel` in the gun benchmark):

| gun part | texel, 100% | texel, 50% | gain a side |
|---|---:|---:|---:|
| part4 (slide) | 0.717 | 0.872 | +22% |
| part0 (frame) | 0.707 | 0.749 | +6% |
| part3 | 0.757 | 0.768 | +1.5% |
| the other seven | | | none: no net is wholly unseen |

25% gives nothing more than 50% (the pack is the limit by then). "Fill" falls slightly by its own definition, since
it counts UV area and the hidden nets now take less. Only whole nets are dimmed, so a hidden rim hung on a seen face
keeps full size; `atlas` > 0 frees more of them.

**Mesh cleaning, studied, not built.** Hard Ops' Clean Mesh (read from the installed add-on) is four stock Blender
operators in a row: Merge by Distance 0.001, Limited Dissolve 0.5 degrees, Degenerate Dissolve, and optionally Delete
Interior Faces (Blender's own, which only finds faces whose edges each carry more than two faces, not a part inside
another). Clean Edges dissolves a vertex with two edges meeting past 179 degrees; Clean Border the same on a
selection's outline. Poly Doc has all but the interior-face step (`weld`, Limited Dissolve as a regroup, Clean
Vertices, `degen`, `clean`). The useful gap is "surface nothing can see" — which the engine now knows — but deleting
it is wrong for a model that moves (a slide, a magazine). Giving it fewer texels, above, takes the atlas gain
without the risk. A Poly Doc view of unseen surface is still worth having as a look-and-select tool.

**Where the time goes** (stage timers, not kept in the code):

| mesh | total | where |
|---|---:|---|
| SunglassesKhronos, 13k triangles | 4.0 s | packing 3.7 s; solving 0.3 s |
| ToyCar, 109k | 17 s | flattening one 17.6k-triangle part 13.4 s; the 88.8k part: flattening 7.8 s, joining 5.2 s; packing 2 s |
| PotOfCoals, 18k | 2.0 s | flattening the 12.9k part 1.6 s |

Two different problems. *Packing* is slow on long thin islands laid diagonally: their masks are nearly the whole
grid, and `Atlas::find` tries every position (the `ponytail:` note there). *Flattening* is slow on big smooth charts:
the envelope Cholesky grows with the chart's width squared, and a chart that won't flatten is solved again at each
cut and split. Neither has a small safe fix; each is a session with a profiler.

**Not done this round:** the 40 dead-end seams, the 0.28% of seam length inside polygons, part9's threads (traced
again: its strip is filled in 109 triangles of 112, yet the threads still draw — they are something not yet
identified).
