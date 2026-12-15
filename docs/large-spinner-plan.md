# Large spinner cut plan (planning doc)

Status: Phases 0–3 and 5 built (`designer/cutplan.html`, 2026-12-14). Phase 4 (balance and assembly) was cancelled on 2026-12-14: weighing, arrangement and correction are done by hand. Phase 5 added sector seams, inset pad joints with dovetail or round-knob tabs, a stiffness warning and an exploded 3D view. Written 2026-12-12.

Implementation note: instead of vendoring a polygon-clipping library, the planner reuses the designer's paint-and-trace approach. Each band of the disc is masked to its ring, traced at low resolution to find pieces and their rotated copies, and one of each kind is traced at 0.08 mm. Kerf is a vertex-normal offset, and pins are circles placed where an arm crosses the pin radius with enough material.

## Goal

Build wall spinners up to 900–1220 mm (3–4 ft) in diameter from **2 ft × 2 ft (≈ 610 × 610 mm) ply panels**. The laser can cut about **600 × 500 mm** of each panel: the full width one way, but not the full 2 ft the other way. Take a design from the designer, split each disc into pieces that fit the bed, add joints, nest the pieces onto sheets, and give an assembly and balancing guide. The finished spinner must stay balanced and rotationally symmetric.

### Your choices (answers so far)

| Question | Answer | What it drives |
| --- | --- | --- |
| Stock and bed | 2 ft × 2 ft panels; cuttable area 600 × 500 mm | Usable area about 584 × 484 mm with an 8 mm margin. Each panel is one "sheet" for nesting. |
| Ply build | 2 × 3 mm Baltic birch, laminated, per disc | 2 layers, seams staggered between them |
| Joint look | Decorative **dovetail** joints | A visible dovetail tab on the face layer wherever a seam crosses an arm |
| Finish and hanging | Painted or stained; 3D-printed bearing holder | Seams and glue lines can be hidden or picked out in paint. The planner doesn't make any hub or bearing parts: it cuts the centre hole (and bolt circle) exactly as set in the design. |

## Recommendation in one paragraph

Split every disc into **concentric rings** (a round core plus outer pieces), and also into **identical sectors** when the outer area is joined all the way round (a rim). Laminate **two 3 mm layers** with the seams **staggered**. On the face layer, the core seam sits at about r = 225 mm. On the hidden back layer, it sits at about r = 170 mm. The 55 mm band between them is a glued **lap joint** that carries the load. Where the face-layer seam crosses an arm, it gets a **decorative dovetail tab**. All the pieces in one layer are congruent, so the assembly is balanced by symmetry. What symmetry can't fix is real-world variation in ply density, thickness and glue. The tool handles that with a **weigh-and-arrange worksheet** and a **correction-mass calculator**. Build it as a **separate "Cut planner" page in this repo**. It reads `.spinner.json`, not the exported SVG, and reuses the designer's geometry and render scripts.

---

## 1. What the designer produces (input format)

`.spinner.json` (`format: "wall-spinner-design"`, `version: 1`), from `designer/js/state.js`:

- `disc`: `spokes` (arm count N), `cutouts` (repeat count M for cutout shapes), `diameter`, `hubDiameter`, `holeDiameter`, `rimWidth`, `clipToDisc`, `thickness`, `boltCount`, `boltDiameter`, `boltCircle`.
- `colors`: display only. The planner ignores them: colour has no effect on the cuts.
- `shapes[]`: the master arm in arm space (mm, origin at the centre, +y down, arm pointing to 12 o'clock). Each shape is a `stroke` (variable-width spine) or an `outline` (closed Bézier). It can have `mirror` (a mirrored copy about the arm axis) and `cut` (subtracted, repeated M times instead of N).
- Optional `reference` (trace image). The planner ignores it.

**Cut geometry**: `R.traceCut(design, res)` in `designer/js/render.js` paints the whole disc and traces it with marching squares. It returns `loops[]` with `outer`/`parent` nesting, plus area and cut length. Two limits matter at large sizes:

1. The trace canvas is capped at 7000 px. At 1220 mm that is about **0.35 mm per px**, which is too coarse for joints that must fit. The fix is to trace one sector window at 0.05–0.1 mm and rotate copies of it, which is exact because the design is N-fold symmetric.
2. There is no polygon boolean or offset library, so there is no kerf compensation, splitting or joint union yet.

The design is fully described by N-fold rotational symmetry plus the hub, rim, holes and cutouts. That is why the planner should read the **design JSON**, not the flat SVG/DXF: it needs N, M, the hub and the rim to choose seams on symmetry lines and to check that the pieces are congruent.

## 2. Approaches considered

### A. Core plus outer pieces, single layer, puzzle joints

One 6 mm layer. The core is cut out at r ≈ 225 mm and the arms are attached with jigsaw or dovetail joints.
- ➕ Fewest pieces, simple to cut.
- ➖ The joint is the only thing holding each arm, at its most stressed point (the root). Puzzle joints in plywood are weak in out-of-plane bending, and a 1.2 m spinner flexes. The joints need splice plates on the back anyway, and those are effectively a second layer done badly.

### B. Laminated layers with staggered seams (brick-laid) — **recommended**

Two (or more) thin layers. Each layer is split into pieces, and no seam in one layer lines up with a seam in the next. Every seam is backed by solid material, and the glued overlap transfers the load.
- ➕ Strong. The glue area is large, and every joint becomes a lap joint. Thin ply cuts fast and cleanly with little char, and 3 mm parts nest well. Each layer stays fully congruent, so balance holds. The face layer can carry decorative joints, while the structure comes from the lap.
- ➖ Twice the pieces, and glue-up takes care. Glue adds mass, a little unevenly, so the final balancing step is needed.

### C. Splice plates (fish plates) on the back

Single layer with butt seams, plus extra plates glued across each seam on the wall side.
- ➕ Quick to add to approach A.
- ➖ Adds local mass at each seam (identical per sector, so it stays balanced), looks bulky through the gaps between arms, and is weaker than a full lap. Not used: you chose to stay at 2 layers, and the back layer already acts as a full-width splice.

### D. Dowels or registration pins only

- Pins **locate**, they don't carry load in a 6 mm build. The plan uses them for **alignment during glue-up** (3 mm holes, with bamboo skewers or 3 mm brass or steel rod), not as the joint.

### E. Finger or box joints

Finger joints join **edges at angles**, not flat panels in-plane. A flat finger joint (a "zipper" seam) is just a jigsaw seam with many small teeth, so it's offered as one decorative style. It has the most cut length and the tightest fit tolerance.

### Joint styles for the face layer (decorative)

**Chosen: dovetail tab.** The other styles stay in the table as alternatives the planner could add later.

Dovetail details:
- One tab per arm crossing, centred on the arm. The neck is about 35–50% of the local arm width, with a flare angle of about 10–14° (roughly 1:5 to 1:4).
- The tab points **outwards**, from the core into the arm piece. The arm piece then hooks onto the core and can't pull straight out, even before the glue sets.
- Arms narrower than `minArmWidth` (about 18 mm) get a plain seam, because a tab that small would be fragile in 3 mm ply.
- Inside corners get a small relief radius (about 0.3 mm, roughly the beam width) so the tab seats fully.
- Because it sits on a painted face, the joint gets about 0.05 mm clearance per side for paint. Pick the final value from the test coupon.

| Style | Look | Fit difficulty | Notes |
| --- | --- | --- | --- |
| **Dovetail tab** (chosen) | Crisp trapezoid key across each arm | Medium | One per arm crossing, sized to the arm width (about 35–50% of the width) |
| **Bow-tie (butterfly) inlay key** | Separate key piece over a straight seam | Medium | Can be cut from contrasting ply or painted a different colour. All keys are identical, so balance holds. |
| **Jigsaw knob** | Classic puzzle | Low | Most forgiving to fit, and the most "toy-like" |
| **Zipper (finger) seam** | Row of small square teeth | High | Most cut time. A strong feature line. |

## 3. Geometry of the split

### Seams are rings and sectors

- **Ring seams**: circles at radii `r1 < r2 < …`. They don't break symmetry at any radius.
- **Sector seams**: radial lines at `φ0 + j·360°/S`. They are only needed when material is joined all the way round (a rim, or arms that touch their neighbours), or when a ring band piece is still too big.
- **Symmetry rule**: S must **divide N** (arm count) so that every sector is congruent. If cutouts cross a seam, S must also divide M. A ring seam must not cut through a hub cutout (or the planner warns).
- **Stagger**: each layer has its own ring radii and its own sector offset `φ0`. Every layer's pieces stay congruent within that layer, because the design is invariant under 360°/S for any `φ0`. Default: the back layer's ring seams sit about 55 mm inside the face layer's, and its sector seams are offset by half a sector.

A piece is `design ∩ band(r_i, r_i+1) ∩ sector(j)`, with joint features added along the seams. Each connected component becomes a piece. Without a rim, the arms beyond the core fall apart into one piece per arm automatically.

### Sizes that fit the 584 × 484 mm usable area

The core is a disc of r ≤ about 237 mm, including the dovetail tabs that stick out (450 mm core + 2 × 12 mm tabs ≈ 474 mm). That fits the 484 mm side. Worst case for the outer pieces is a **full annular sector** (rim designs) from r = 225 mm to R, at its best rotation:

| Diameter | S=4 | S=5 | S=6 | S=7 | S=8 |
| --- | --- | --- | --- | --- | --- |
| 900 mm (3 ft) | 450×450 ✓ | 529×268 ✓ | 450×255 ✓ | ✓ | ✓ |
| 1067 mm (3.5 ft) | 754×374 ✗ | 507×464 ✓ | 533×339 ✓ | ✓ | ✓ |
| 1220 mm (4 ft) | ✗ | 717×428 ✗ | 553×481 ✓ (3 mm spare) | 529×407 ✓ | 467×402 ✓ |

S = 3 doesn't fit at any of these sizes. At 4 ft, a rim design needs **7 or more sectors** to be comfortable (6 fits with only 3 mm to spare).

Arm-only designs (no rim) give much smaller pieces than these. But a long, sweeping blade at 1220 mm may need a **second ring seam** (for example at r ≈ 420 mm) or more sectors. The planner computes each piece's minimum bounding rectangle and suggests the fix. When S can't be raised (for example N = 3, 4 or 5 at 4 ft), the answer is more ring seams.

**Rough panel count** (to be replaced by the real nesting result): a 4 ft, 6-arm design with no rim needs about 1 panel for the core plus about 3 panels for the arms, per layer. That is about 16 panels for 2 layers × 2 discs, plus spares for the test coupon.

### Layer stack (default for your 2 × 3 mm choice)

```
radius →   0        170        225                    R
face  (3) [==== core =========)(key)[=== arm piece ====]   visible: decorative key at r=225
back  (3) [=== core ===)[========= arm piece ==========]   hidden: plain butt seam at r=170
                       |<- lap ->|  glued overlap carries the load
```

Builds are fixed at **2 layers** (your choice). Internally the data model still holds a list of layers, so the code doesn't hard-code two, but the UI offers only face + back.

### Kerf and fit

- Kerf for 3 mm Baltic birch is typically 0.1–0.2 mm (measure it). The planner offsets outer boundaries **outwards** and holes **inwards** by kerf/2.
- Joints get a separate **fit** setting (+ is looser, − is tighter, default 0.05 mm clearance per side for paint). Paint adds about 0.05 mm per coat, so joints that will be painted need clearance.
- **Test coupon**: export a small strip of the chosen joint at fits −0.05 / 0 / +0.05 / +0.10 mm, plus a pin-hole gauge. Cut it once per material batch and pick the best fit.

### Alignment

- **Datum**: the axle hole on every layer, plus a cut **centring disc** that sits in it during glue-up.
- **Pins**: 2 × Ø3 mm holes per outer piece, in the lap band (r 170–225) and in the outer overlap, passing through both layers at the same positions. Skewers or rod hold the layers in register while the glue sets. Each pin position is symmetric (identical in every sector).
- **Labels** (optional engrave layer, blue): the piece ID and an arrow pointing to the centre, placed on **glue faces only**, so nothing shows after assembly.
- **Paper layout**: reuse the existing tiled print template at 1:1 as a glue-up mat, with sector lines and piece IDs printed.

### Grain and the back disc

- Nesting allows each piece only **0° or 180°** relative to the sheet grain. Every piece of a layer then has the same grain direction relative to its arm, which keeps stiffness and stain appearance uniform. Rotating by 180° keeps the grain direction.
- The back disc is the front disc flipped. To keep the better face (the laser top side) towards the viewer on **both** discs, the planner emits the back disc's pieces **mirrored**, in their own files. This is optional; flipping the cut pieces works too when everything is painted.

## 4. Balance and symmetry

1. **By design**: all S pieces in each layer are congruent, seams lie on symmetry lines, joint features and pins are copied per sector, and inlay keys are identical. The planner checks this by comparing area and centroid radius per piece, within a tolerance, and refuses to export if pieces that should match don't.
2. **Material**: Baltic birch density varies about ±5–10% between panels, and thickness by ±0.1–0.2 mm. With 2 ft panels, one layer's arm pieces are spread over several panels. So: buy all panels from **one batch**, weigh each panel before cutting, and give the closest-matched panels to the same layer. The nester keeps each layer's pieces on as few panels as possible.
3. **Weigh and arrange**: weigh each piece (to 0.1 g) and type the weights into the planner. It searches for the slot assignment, pairing face and back pieces per sector, that minimises the imbalance vector `U = Σ mⱼ·rⱼ·e^{iθⱼ}`. It uses brute force for S ≤ 8 and a greedy search with swaps above that. The output is a placement map ("put F3 in slot 1 with B5").
4. **Glue**: use a consistent amount per piece (weigh glue, or use a notched spreader). There is roughly 100 g/m² of wet PVA, so a 1220 mm disc can take 30–50 g of glue, and unevenness here is real.
5. **Final static balance**: hang the finished disc on its bearing. Mark the low point, then add mass opposite it, or remove mass at the low point. The planner's calculator gives the correction mass for a chosen radius, `m = |U| / r`. Brass screws into blind holes at a pre-drilled symmetric "balance circle" on the back layer make this neat. Each disc is balanced on its own, because they spin independently.

## 5. Stiffness and weight (sanity check)

- Baltic birch is about 680–720 kg/m³. A 1220 mm disc at 35% fill is about 0.41 m² × 6 mm ≈ **1.7 kg**, plus glue. Two discs make about 3.5 kg on the axle. That is a useful number for sizing your printed bearing holder.
- **Out-of-plane stiffness** is the weak point at 4 ft. A 6 mm laminate with about 385 mm arms beyond the core may flutter or warp. You chose to stay at 2 layers, so a thicker build is not an option. Mitigations are in the design instead: a rim (if the design allows it), wider arms or more arms, arms that sweep less far past the core, and sealing or painting both faces equally against moisture warp. The planner warns when arm reach / arm width goes beyond a threshold, to be calibrated after the first build.
- **Hub**: out of scope. The bearing holder is 3D-printed separately. The planner takes the centre hole (`holeDiameter`) and any bolt circle from the design unchanged, and cuts them through every layer of the core. They also serve as the alignment datum for glue-up.

## 6. Where it lives: designer vs a separate tool

**Decision: a separate page in this repo (`designer/cutplan.html`), sharing the designer's scripts.**

- It needs the design semantics (N, M, hub, rim), not the flat outline. Reading `.spinner.json` keeps one source of truth. A copy of the design JSON is embedded in the cut plan, so a plan always reproduces.
- It loads `geometry.js` and `render.js` directly (no build step), so shape logic isn't duplicated. It adds its own modules.
- It keeps the designer focused, and avoids clashes with the UI pass, design library and raster-editing work happening in other sessions. The designer gets one small change: an **"Open in cut planner"** button that hands the current design over through `localStorage` (or later, the design library).
- It is deployed by the same GitHub Pages workflow (the `designer/` folder is already what gets served).

A cut-planner "mode" inside the designer was rejected. It would double the UI surface of a page under active redesign, and the work (settings, sheets, weights) is a different job from drawing arms.

## 7. Data model

`.cutplan.json`:

```jsonc
{
  "format": "wall-spinner-cutplan", "version": 1,
  "design": { /* full embedded .spinner.json */ },
  "material": {
    "layerThickness": 3, "density": 700,            // kg/m³, for estimates
    "kerf": 0.15, "fit": 0.05,                      // mm
    "bed": { "w": 600, "h": 500, "margin": 8 },     // cuttable area of a 2 ft × 2 ft panel
    "grainAxis": "x", "allowRotate": [0, 180]
  },
  "discs": { "front": true, "back": true, "mirrorBack": true },
  "layers": [                                        // index 0 = viewer side
    { "id": "face", "rings": [225], "sectors": 1, "sectorOffset": 0,
      "joint": { "style": "dovetail", "size": 0.4, "minArmWidth": 18 } },
    { "id": "back", "rings": [170], "sectors": 1, "sectorOffset": 0.5,
      "joint": { "style": "butt" } }
  ],
  "pins": { "diameter": 3.0, "perPiece": 2, "band": "lap" },
  "labels": { "engrave": true, "face": "glue" },
  "balance": { "circleRadius": 300, "weights": { "F-face-1": 61.4 } }
}
```

Derived (computed, not saved, except for the cache):

```
Piece   { id, disc, layer, kind: core|ring|key|hub|coupon, ring, sector,
          loops (kerf-compensated, mm), engrave[], pins[], area, centroid,
          mass, minRect {w,h,angle}, congruenceGroup }
Sheet   { index, layer, placements: [{ pieceId, x, y, rot }], utilisation }
```

## 8. Pipeline

1. **Load**: read `.spinner.json` and normalise it with `WS.normalizeDesign`.
2. **Trace one sector at high resolution**: paint only the window covering one 360°/gcd(N, M) wedge plus a margin, at 0.05–0.1 mm. This needs a windowed variant of `R.traceCut` (a viewport parameter). Rotate copies to get the full outline, and cache it.
3. **Vector booleans**: vendor a single-file polygon clipping library, consistent with the vendored `earcut.js`. The candidate is the Clipper JS port (Boost licence): integer coordinates at 1 µm, with union, intersection, difference and offset.
4. **Build region masks per layer**: band × sector polygons. Find where each seam crosses material, giving intervals along the seam. Insert a dovetail at each crossing wider than `minArmWidth`: the tab on the core side and the socket on the arm side, with `fit` applied.
5. **Split**: piece = design ∩ region, then connected components. Classify and ID the pieces. Run the congruence check.
6. **Add holes and marks**: pin holes in the lap bands, the balance circle, the axle, labels on the glue face.
7. **Kerf offset** on cut loops only, never on engrave marks.
8. **Fit check**: minimum bounding rectangle per piece against the bed. If a piece doesn't fit, suggest another ring seam or a higher S.
9. **Nest**: one layer at a time, onto as few 600 × 500 panels as possible, using weight-matched panels. Phase 1 uses a bounding-box shelf pack with 180° interlock pairs. Phase 3 uses a raster bottom-left fill (1 mm grid, rotation limited to the grain).
10. **Export**: per sheet, SVG (red = cut, blue = engrave, black = alignment) and DXF (`CUT` / `ENGRAVE` layers). Also a printable **assembly guide** (exploded piece map, glue order, pin placement, balance worksheet) and a **test coupon**.

## 9. Phased implementation

| Phase | Scope | Done when |
| --- | --- | --- |
| **0. Prerequisites** (designer) | Windowed high-resolution `traceCut`. "Open in cut planner" handoff. Vendor the clipping library. | A 1220 mm design traces at ≤ 0.1 mm via one sector, and its area matches the full trace within 0.5% |
| **1. MVP planner** | New page: load the design, set layers / ring radii / stagger / kerf, butt seams, pins, fit check, one piece per sheet SVG/DXF, piece list with mass estimates | The 2 × 3 mm, 900 mm test build can be cut and glued from its output |
| **2. Decorative joints** | Dovetail tabs on the face layer (other styles later if wanted). Fit setting, test coupon. | The coupon cuts and press-fits at the chosen fit |
| **3. Nesting and labels** | Grain-constrained nesting, same-sheet grouping, engrave labels, utilisation report | All pieces for a 1220 mm, 6-arm design nest without manual moves |
| ~~**4. Balance and assembly**~~ | **Cancelled 2026-12-14.** Weight entry, optimal arrangement, correction calculator, printable assembly guide and glue-up mat | – |
| **5. Extras** | Sector seams for rim designs, multiple rings, exploded 3D preview, stiffness warning, inset pad joints | Rim designs at 4 ft split into congruent sectors with staggered seams |

**Phase 5 notes.**
- Sector seams go only into ring bands with a piece too big for the bed. Auto picks the fewest sectors that fit: divisors of the symmetry first (all sectors identical), then multiples (S/K kinds of piece, K of each, still balanced). Seam angles are chosen where the face and the half-sector-offset back seams cut the least material. Pins sit a quarter sector either side of each seam. When more sectors than arms are needed, some seams cross arms; the planner then suggests a ring seam just inside the rim so only the rim is sectored.
- Inset pad joints: with an inset depth on a layer, each arm piece carries a flat-bottomed pad sunk into the core, so the joint line is a straight chord inside the seam circle, with the pad's sides continuing the arm's edges. The tab (dovetail or round knob) reaches from the core up into the pad. The planner warns when the pad leaves less than the wall thickness of core behind it.
- Stiffness: reach past the face core seam over mean arm width, warned above a ratio (default 8, to calibrate after the first build). Skipped when the design has a rim.

Suggested first real build: **900 mm, 2 × 3 mm, no rim, one ring seam**, before going to 4 ft.

## 10. Decisions from you

- Stock: 2 ft × 2 ft panels, 600 × 500 mm cuttable area.
- Build: 2 × 3 mm Baltic birch per disc, laminated, **2 layers only** (no stiffening layer).
- Joints: decorative dovetails on the face layer.
- Visible core seam ring at r ≈ 225 mm (about 450 mm across), kept as a design line.
- Finish: painted or stained. The bearing holder is 3D-printed separately; the centre hole and bolt circle come from the design.

No open questions remain. The next step is Phase 0.
