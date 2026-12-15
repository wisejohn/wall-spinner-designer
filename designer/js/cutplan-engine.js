/* Cut planner engine: split a spinner design into pieces that fit a laser bed.
 *
 * See docs/large-spinner-plan.md. Per-layer ring seams (staggered between layers), sector
 * seams, drawn cut lines, dovetail / knob / inset-pad joints, alignment pins, kerf
 * compensation, fit and stiffness checks, raster nesting, engraved labels, SVG / DXF / ZIP.
 *
 * Everything is raster-based like the designer's own cut outline: a band of the disc is
 * painted with R.paintDisc, masked to the ring, and traced with marching squares. Pieces that
 * are rotated copies of each other (the design is K-fold symmetric) are found at low
 * resolution, and one of each kind is traced at high resolution and rotated for the rest.
 */
(function () {
  const { S } = WS;
  const TAU = Math.PI * 2;
  const CP = {};

  CP.defaults = () => ({
    material: { layerThickness: 3, density: 700, kerf: 0.15, bed: { w: 600, h: 500, margin: 8 }, gap: 4 },
    discs: { count: 2, mirrorBack: true },
    layers: [
      { id: 'face', name: 'Face', rings: [225], joint: 'dovetail', inset: 0, cuts: [] },
      { id: 'back', name: 'Back', rings: [170], joint: 'butt', inset: 0, cuts: [] },
    ],
    // dovetail tabs on seams of layers with joint 'dovetail'
    // shape: 'dovetail' | 'knob' (a round head on a neck)
    dovetail: { neck: 0.4, angle: 12, fit: 0.05, minArm: 18, relief: 0.3, wall: 3, shape: 'dovetail' },
    pins: { enabled: true, diameter: 3, wall: 3 },
    // engraved piece IDs with an arrow to the disc centre, on glue faces only. The back layer is
    // cut glue side up; labelling the face layer means cutting it flipped (glue side up too).
    labels: { back: true, face: false },
    // group: 'layer' | 'disc' (each disc's layer on its own panels) | 'all' (maximum packing: face
    // and back pieces share panels; needs both layers cut from the same stock). grain: how far (degrees) a piece
    // may turn away from its grain-true angle, besides the free 180° turn.
    nest: { grid: 2, group: 'layer', grain: 0 },
    speed: { cut: 20, engrave: 100 }, // mm/s, for the time estimate
    // Radial seams, only in ring bands with a piece too big for the bed (a rim, or arms that
    // touch). mode: 'auto' (fewest sectors that fit), 'off', or a count. Odd layers are offset
    // by half a sector so no seam lines up with another.
    sectors: { mode: 'auto' },
    // warn when arm reach past the core seam / mean arm width exceeds this (calibrate after the
    // first build)
    stiffness: { ratio: 8 },
    res: 0.08, // mm per pixel for piece outlines
  });

  // ---------- helpers ----------
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  // Symmetry order: arms repeat N times, cutouts M times; the whole design repeats gcd(N, M).
  CP.symmetry = (design) => {
    const N = R.spokes(design);
    return design.shapes.some((s) => s.cut) ? gcd(N, R.cutRepeats(design)) : N;
  };

  // How far out the cutouts reach (0 if none). Outside this radius the disc repeats once per arm
  // even when the cutouts' count breaks the full symmetry (5 cutouts with 6 arms, say).
  CP.cutoutReach = (design) => {
    let reach = 0;
    for (const s of design.shapes) {
      if (!s.cut) continue;
      for (const n of G.allNodes(s)) {
        const h = Math.max(n.hi ? Math.hypot(n.hi.x, n.hi.y) : 0, n.ho ? Math.hypot(n.ho.x, n.ho.y) : 0);
        reach = Math.max(reach, Math.hypot(n.x, n.y) + h + (n.w || 0) / 2);
      }
    }
    return reach;
  };

  const rotPt = (p, a) => G.rotate(p, a);
  const rotLoop = (pts, a) => pts.map((p) => rotPt(p, a));
  const mirLoop = (pts) => pts.map((p) => ({ x: -p.x, y: p.y })).reverse();

  function centroid(pts) {
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const f = pts[j].x * pts[i].y - pts[i].x * pts[j].y;
      a += f; cx += (pts[j].x + pts[i].x) * f; cy += (pts[j].y + pts[i].y) * f;
    }
    if (Math.abs(a) < 1e-9) return { x: pts[0].x, y: pts[0].y };
    return { x: cx / (3 * a), y: cy / (3 * a) };
  }

  function bbox(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
  }

  // Paint design ∩ annulus(r0, r1) into a window [x0, y0, w, h] (mm) at px mm/pixel.
  // Returns RGBA data plus the pixel size.
  // joints.ops: [{ op: 'add' | 'sub', polys }] applied in order to the band's region (tabs and
  // pads reaching across its seams); joints.seams / joints.wedge: sector seams.
  function paintBand(design, r0, r1, win, px, joints) {
    const W = Math.ceil(win.w / px), H = Math.ceil(win.h / px);
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const toPx = (c) => c.setTransform(1 / px, 0, 0, 1 / px, -win.x / px, -win.y / px);
    toPx(ctx);
    R.paintDisc(ctx, design, '#000');
    // region mask: the ring, plus tabs reaching out of it, minus sockets reaching into it
    const mk = document.createElement('canvas');
    mk.width = W; mk.height = H;
    const m = mk.getContext('2d');
    toPx(m);
    m.fillStyle = '#000';
    m.beginPath();
    m.arc(0, 0, Math.max(r1, 0.001), 0, TAU);
    if (r0 > 0) m.arc(0, 0, r0, 0, TAU, true);
    m.fill('evenodd');
    const polyPath = (list) => {
      const p = new Path2D();
      for (const pts of list) { pts.forEach((q, i) => (i ? p.lineTo(q.x, q.y) : p.moveTo(q.x, q.y))); p.closePath(); }
      return p;
    };
    for (const o of (joints && joints.ops) || []) {
      if (!o.polys.length) continue;
      m.globalCompositeOperation = o.op === 'sub' ? 'destination-out' : 'source-over';
      m.fill(polyPath(o.polys));
    }
    if (joints && joints.cuts && joints.cuts.length) {
      // drawn cut lines: a thin cut (one pixel at full resolution, so each side loses half a pixel);
      // the tab's outline is cut at the fit clearance
      const base = px > 0.2 ? 2 * px : px;
      m.globalCompositeOperation = 'destination-out';
      m.strokeStyle = '#000';
      m.lineCap = 'round'; m.lineJoin = 'round';
      for (const c of joints.cuts) {
        m.lineWidth = c.fit ? Math.max(base, joints.fit || 0) : base;
        m.beginPath();
        c.pts.forEach((q, i) => (i ? m.lineTo(q.x, q.y) : m.moveTo(q.x, q.y)));
        m.stroke();
      }
    }
    if (joints && joints.seams) {
      // sector seams as thin cuts (enough to separate the pieces for finding them)
      const sm = joints.seams;
      m.globalCompositeOperation = 'destination-out';
      m.lineWidth = sm.w;
      m.strokeStyle = '#000';
      m.beginPath();
      for (const a of sm.angles) {
        const p0 = rotPt({ x: 0, y: -Math.max(0, sm.r0 - 2) }, a), p1 = rotPt({ x: 0, y: -(sm.r1 + 40) }, a);
        m.moveTo(p0.x, p0.y); m.lineTo(p1.x, p1.y);
      }
      m.stroke();
    }
    if (joints && joints.wedge) {
      // keep one sector only: the seams fall exactly on the wedge's sides
      const { a0, a1, r } = joints.wedge;
      const wp = [{ x: 0, y: 0 }];
      const n = Math.max(2, Math.ceil((a1 - a0) / 0.02));
      for (let i = 0; i <= n; i++) wp.push(rotPt({ x: 0, y: -r }, a0 + ((a1 - a0) * i) / n));
      m.globalCompositeOperation = 'destination-in';
      m.fill(polyPath([wp]));
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mk, 0, 0);
    mk.width = mk.height = 1;
    const data = ctx.getImageData(0, 0, W, H).data;
    cv.width = cv.height = 1;
    return { data, W, H };
  }

  // Trace design ∩ band inside a window. Returns classified loops (R.classifyLoops).
  function traceBand(design, r0, r1, win, px, joints) {
    const { data, W, H } = paintBand(design, r0, r1, win, px, joints);
    const loops = R.marchLoops(data, W, H, win.x, win.y, px)
      .map((l) => G.simplifyClosed(l, px * 0.3))
      .filter((l) => l.length >= 3 && Math.abs(G.polyArea(l)) > px * px * 20);
    return R.classifyLoops(loops);
  }

  // Low-resolution alpha sampler of the whole design, for pin placement.
  function designSampler(design, ext) {
    const px = Math.max(0.25, (2 * ext) / 3000);
    const win = { x: -ext, y: -ext, w: 2 * ext, h: 2 * ext };
    const { data, W, H } = paintBand(design, 0, ext, win, px);
    return (p) => {
      const i = Math.floor((p.x - win.x) / px), j = Math.floor((p.y - win.y) / px);
      if (i < 0 || j < 0 || i >= W || j >= H) return 0;
      return data[(j * W + i) * 4 + 3];
    };
  }

  const distToSeg = (p, a, b) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const L = dx * dx + dy * dy;
    let t = L ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  };
  const distToLoop = (p, pts) => {
    let d = Infinity;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, distToSeg(p, pts[j], pts[i]));
    return d;
  };

  // Offset a closed loop by d mm away from the material (outer loops grow, holes shrink).
  function offsetLoop(pts, d, isOuter) {
    if (!d) return pts;
    const n = pts.length;
    const off = (sign) => pts.map((p, i) => {
      const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
      const n1 = G.norm({ x: p.y - a.y, y: a.x - p.x });
      const n2 = G.norm({ x: b.y - p.y, y: p.x - b.x });
      let m = G.norm(G.add(n1, n2));
      if (!m.x && !m.y) m = n1;
      const c = Math.max(0.5, G.dot(m, n1)); // miter, limited to 2x
      return { x: p.x + (sign * d * m.x) / c, y: p.y + (sign * d * m.y) / c };
    });
    const a0 = Math.abs(G.polyArea(pts));
    const plus = off(1);
    const grew = Math.abs(G.polyArea(plus)) > a0;
    return grew === isOuter ? plus : off(-1);
  }

  const circleLoop = (c, r, segs = 24) => {
    const out = [];
    for (let k = 0; k < segs; k++) {
      const a = (k / segs) * TAU;
      out.push({ x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r });
    }
    return out;
  };

  // Stretches of material crossing the circle of radius r: [{ a0, a1, mid, arc }], angles in
  // radians clockwise from 12 o'clock. Empty for a full ring (rim).
  function circleIntervals(sample, r) {
    const steps = Math.max(720, Math.ceil((TAU * r) / 0.25));
    const inside = [];
    for (let k = 0; k < steps; k++) inside.push(sample(rotPt({ x: 0, y: -r }, (k / steps) * TAU)) > 127);
    if (inside.every(Boolean) || !inside.some(Boolean)) return [];
    const start = inside.indexOf(false);
    const out = [];
    let runStart = -1;
    for (let q = 1; q <= steps; q++) {
      const k = (start + q) % steps;
      if (inside[k] && runStart < 0) runStart = q;
      if (!inside[k] && runStart >= 0) {
        const a0 = ((start + runStart) / steps) * TAU, a1 = ((start + q) / steps) * TAU;
        const mid = (a0 + a1) / 2;
        out.push({ a0, a1, mid: ((mid % TAU) + TAU) % TAU, arc: (a1 - a0) * r });
        runStart = -1;
      }
    }
    return out;
  }

  // Keep the items of one symmetry sector [0, 2π/K) and copy them round, so every sector gets
  // exactly the same features (low-resolution sampling would otherwise differ slightly).
  function symmetric(intervals, K) {
    return intervals.filter((iv) => iv.mid < TAU / K - 1e-9);
  }
  const replicate = (make, K) => {
    const out = [];
    for (let k = 0; k < K; k++) out.push(...make((k * TAU) / K));
    return out;
  };

  // Pin centres on a circle: the middle of every crossing wide enough for a pin with `wall`
  // of material either side.
  function pinsOnCircle(sample, r, pinD, wall, K) {
    const base = symmetric(circleIntervals(sample, r), K).filter((iv) => iv.arc >= pinD + 2 * wall);
    return replicate((a) => base.map((iv) => rotPt({ x: 0, y: -r }, iv.mid + a)), K);
  }

  // Round the corner at pts[i] with radius rr (a short arc replaces the point).
  function roundCorner(pts, i, rr) {
    const n = pts.length;
    const P = pts[i], A = pts[(i - 1 + n) % n], B = pts[(i + 1) % n];
    const u = G.norm(G.sub(A, P)), v = G.norm(G.sub(B, P));
    const th = Math.acos(Math.max(-1, Math.min(1, G.dot(u, v))));
    if (th < 1e-3 || th > Math.PI - 1e-3) return [P];
    const cut = Math.min(rr / Math.tan(th / 2), G.dist(A, P) / 2, G.dist(B, P) / 2);
    const t1 = G.add(P, G.mul(u, cut)), t2 = G.add(P, G.mul(v, cut));
    const arc = [];
    for (let k = 0; k <= 6; k++) {
      const t = k / 6, mt = 1 - t;
      arc.push({ x: mt * mt * t1.x + 2 * mt * t * P.x + t * t * t2.x, y: mt * mt * t1.y + 2 * mt * t * P.y + t * t * t2.y });
    }
    return arc;
  }

  // Dovetail tabs for a seam of radius r: one per arm crossing in the first sector, copied round.
  // Each tab points outwards along the arm; returns { tabs: [pts], sockets: [pts], skipped }.
  // Tab outline in a local frame: at(u, v) maps u (out along the arm) and v (across) to mm.
  // Neck n wide at u = 0, reaching L; the base starts at u0 (inside the core).
  function makeTab(at, n, L, u0, dv) {
    const tanA = Math.tan((dv.angle * Math.PI) / 180);
    if (dv.shape === 'knob') {
      // mushroom: a neck and a round head
      const hr = Math.max(n * 1.6, n + 4) / 2;
      L = Math.max(L, 2 * hr + 2);
      const uc = L - hr, un = uc - Math.sqrt(Math.max(0, hr * hr - (n / 2) * (n / 2)));
      const start = Math.atan2(-n / 2, un - uc), endA = Math.atan2(n / 2, un - uc);
      const pts = [at(u0, -n / 2), at(un, -n / 2)];
      for (let i = 1; i < 32; i++) {
        const t = start + ((endA - start) * i) / 32; // round the far side of the head
        pts.push(at(uc + hr * Math.cos(t), hr * Math.sin(t)));
      }
      pts.push(at(un, n / 2), at(u0, n / 2));
      // relief where the neck meets the head
      const out = [];
      pts.forEach((p, i) => out.push(...(i === 1 || i === pts.length - 2 ? roundCorner(pts, i, Math.max(dv.relief, 0.8)) : [p])));
      return out;
    }
    const h = n / 2 + L * tanA;
    const pts = [at(u0, -n / 2), at(0, -n / 2), at(L, -h), at(L, h), at(0, n / 2), at(u0, n / 2)];
    // relief: round the tab's head corners so it seats in the laser-rounded socket corners
    const rounded = [];
    pts.forEach((p, i) => rounded.push(...(i === 2 || i === 3 ? roundCorner(pts, i, dv.relief) : [p])));
    return rounded;
  }

  // A cut line drawn on one arm (disc space): the strokes to cut, copied to every arm, with an
  // optional tab where the line crosses the arm, pointing away from the centre, and a pin either
  // side. Returns { strokes: [{ pts, fit }], pins, tab, width }.
  function drawnCut(sample, cut, K, dv, pinsOn) {
    let pts = cut.pts.map((p) => ({ x: p.x, y: p.y }));
    if (pts.length < 2) return null;
    // stretch the ends a little so a line drawn to the edge cuts right through
    const ext = (a, b) => G.add(a, G.mul(G.norm(G.sub(a, b)), 2));
    pts[0] = ext(pts[0], pts[1]);
    pts[pts.length - 1] = ext(pts[pts.length - 1], pts[pts.length - 2]);
    const segLen = pts.slice(1).map((p, i) => G.dist(p, pts[i]));
    const total = segLen.reduce((a, b) => a + b, 0);
    // halfway along the line
    let i = 0, acc = 0;
    while (i < segLen.length - 1 && acc + segLen[i] < total / 2) acc += segLen[i++];
    const a = pts[i], b = pts[i + 1];
    const t = G.norm(G.sub(b, a));
    let c = G.add(a, G.mul(t, total / 2 - acc));
    let nrm = { x: -t.y, y: t.x };
    if (G.dot(nrm, c) < 0) nrm = G.mul(nrm, -1); // away from the centre
    // the stretch of material along the line through c, and its middle
    const inside = (p) => sample(p) > 127;
    let lo = 0, hi = 0;
    while (lo < 400 && inside(G.sub(c, G.mul(t, lo + 0.25)))) lo += 0.25;
    while (hi < 400 && inside(G.add(c, G.mul(t, hi + 0.25)))) hi += 0.25;
    const width = lo + hi;
    const shift = (hi - lo) / 2, uc = G.dot(G.sub(c, a), t) + shift;
    if (uc > 0 && uc < segLen[i]) c = G.add(a, G.mul(t, uc));
    const out = { strokes: [], pins: [], tab: false, width };
    let tabPts = null, L = 0;
    if (cut.tab !== false && width >= dv.minArm) {
      const tanA = Math.tan((dv.angle * Math.PI) / 180);
      let n = dv.neck * width;
      L = Math.max(5, Math.min(14, 0.9 * n));
      const knob = dv.shape === 'knob';
      const headW = (nn) => (knob ? Math.max(nn * 1.6, nn + 4) : nn + 2 * L * tanA);
      const maxHead = width - 2 * dv.wall;
      if (headW(n) > maxHead) n = Math.max(4, knob ? Math.min(maxHead / 1.6, maxHead - 4) : maxHead - 2 * L * tanA);
      if (headW(n) <= maxHead + 1e-9) {
        const at = (u, v) => G.add(c, G.add(G.mul(nrm, u), G.mul(t, v)));
        tabPts = makeTab(at, n, L, 0, dv);
        if (knob) L = Math.max(L, headW(n) + 2);
      }
    }
    if (tabPts) {
      // the line up to the tab, round the tab, then on
      const A = tabPts[0], B = tabPts[tabPts.length - 1];
      const pre = pts.slice(0, i + 1).concat([A]), post = [B].concat(pts.slice(i + 1));
      out.strokes.push({ pts: pre }, { pts: tabPts, fit: true }, { pts: post });
      out.tab = true;
    } else out.strokes.push({ pts });
    if (pinsOn) {
      const pinR = pinsOn.diameter / 2, wall = pinsOn.wall;
      const solid = (p) => inside(p) && Array.from({ length: 8 }, (_, k) => G.add(p, G.mul(rotPt({ x: 0, y: -1 }, (k * TAU) / 8), pinR + wall))).every(inside);
      for (const p of [G.sub(c, G.mul(nrm, 12)), G.add(c, G.mul(nrm, L + 12))]) if (solid(p)) out.pins.push(p);
    }
    // every arm
    out.strokes = replicate((ang) => out.strokes.map((st) => ({ pts: rotLoop(st.pts, ang), fit: st.fit })), K);
    out.pins = replicate((ang) => out.pins.map((p) => rotPt(p, ang)), K);
    return out;
  }

  // Joint features where a seam of radius r crosses each arm (first sector, copied round).
  //  - inset > 0: the arm piece carries a pad sunk into the core, so the joint line is a straight
  //    chord `inset` mm inside the seam circle, with the pad's sides continuing the arm's edges.
  //  - withTab: a tab (dovetail or round knob) from the core reaching out into the arm piece.
  // Returns mask operations for the band inside the seam (core side) and outside (arm side):
  // { inner: [{ op: 'add' | 'sub', polys }], outer: [...], count, skipped, pads, tabs }.
  function seamJoints(sample, r, K, dv, inset, withTab) {
    const ivs = symmetric(circleIntervals(sample, r), K);
    const tabs = [], pads = [];
    let skipped = 0, thin = 0;
    const dirDelta = 6;
    const near = (list, p) => list.reduce((best, iv) => {
      const q = rotPt({ x: 0, y: -1 }, iv.mid);
      const d = G.dist(q, G.norm(p));
      return !best || d < best.d ? { iv, d } : best;
    }, null);
    const inner = circleIntervals(sample, r - dirDelta), outer = circleIntervals(sample, r + dirDelta);
    const tanA = Math.tan((dv.angle * Math.PI) / 180);
    for (const iv of ivs) {
      const m = rotPt({ x: 0, y: -r }, iv.mid);
      const radial = G.norm(m);
      // the arm's direction where it crosses the seam
      let d = radial;
      const a = inset > 0 ? null : near(inner, m), b = near(outer, m);
      if (b && b.d < 0.3) {
        const pb = rotPt({ x: 0, y: -(r + dirDelta) }, b.iv.mid);
        const pa = a && a.d < 0.3 ? rotPt({ x: 0, y: -(r - dirDelta) }, a.iv.mid) : m;
        const dd = G.norm(G.sub(pb, pa));
        if (G.dot(dd, radial) > 0.25) d = dd;
      }
      const w = { x: -d.y, y: d.x };
      const width = iv.arc * Math.abs(G.dot(d, radial)); // across the arm
      // origin of the tab: the seam point, or the middle of the chord for an inset pad
      let o = m;
      if (inset > 0) {
        const P0 = rotPt({ x: 0, y: -r }, iv.a0), P1 = rotPt({ x: 0, y: -r }, iv.a1);
        o = G.sub(m, G.mul(d, inset));
        // chord line through o, perpendicular to d; pad corners are the seam crossings dropped onto it
        const drop = (P) => G.sub(P, G.mul(d, G.dot(G.sub(P, o), d)));
        const ext = 4; // overlap past the seam circle so no sliver is left between pad and arm
        pads.push([G.add(P0, G.mul(d, ext)), drop(P0), drop(P1), G.add(P1, G.mul(d, ext))]);
        // the ring must keep some material behind the chord
        const behind = G.sub(o, G.mul(d, dv.wall));
        if (!(sample(behind) > 127 && sample(G.add(behind, G.mul(w, width / 2 - 1))) > 127 && sample(G.sub(behind, G.mul(w, width / 2 - 1))) > 127)) thin++;
      }
      if (!withTab) continue;
      if (width < dv.minArm) { skipped++; continue; }
      let n = dv.neck * width;
      let L = Math.max(5, Math.min(14, 0.9 * n));
      const knob = dv.shape === 'knob';
      // keep the socket's walls in the arm piece at least dv.wall thick
      const maxHead = width - 2 * dv.wall;
      const headW = (nn) => (knob ? Math.max(nn * 1.6, nn + 4) : nn + 2 * L * tanA);
      if (headW(n) > maxHead) {
        n = Math.max(4, knob ? Math.min(maxHead / 1.6, maxHead - 4) : maxHead - 2 * L * tanA);
        if (headW(n) > maxHead + 1e-9) { skipped++; continue; }
      }
      const at = (u, v) => ({ x: o.x + d.x * u + w.x * v, y: o.y + d.y * u + w.y * v });
      // start far enough back that the base sits inside the core
      let u0 = -1;
      if (inset > 0) u0 = -3;
      else while (u0 > -25 && (G.len(at(u0, -n / 2)) > r - 0.3 || G.len(at(u0, n / 2)) > r - 0.3)) u0 -= 0.5;
      tabs.push(makeTab(at, n, L, u0, dv));
    }
    const all = (list) => replicate((a) => list.map((t) => rotLoop(t, a)), K);
    const allTabs = all(tabs), allPads = all(pads);
    const sockets = allTabs.map((t) => offsetLoop(t, dv.fit, true));
    const innerOps = [], outerOps = [];
    if (allPads.length) { innerOps.push({ op: 'sub', polys: allPads }); outerOps.push({ op: 'add', polys: allPads }); }
    if (allTabs.length) { innerOps.push({ op: 'add', polys: allTabs }); outerOps.push({ op: 'sub', polys: sockets }); }
    return { inner: innerOps, outer: outerOps, tabs: allTabs, pads: allPads, skipped: skipped * K, thin: thin * K, count: allTabs.length };
  }

  // ---------- main ----------
  // Returns { classes, layers, pins, warnings, sym, ext }.
  // A class is one kind of piece: { id, layer, band, count, loops (disc space, kerf applied,
  // representative copy), angles (rotation of each copy), area, mass, ... }.
  CP.split = (design, plan, onProgress) => {
    const saved = { design: S.design, version: S.version };
    S.design = design;
    S.version = -1e9 - Math.floor(Math.random() * 1e6);
    try {
      return splitInner(design, plan, onProgress || (() => {}));
    } finally {
      S.design = saved.design;
      S.version = saved.version;
    }
  };

  function splitInner(design, plan, progress) {
    const warnings = [];
    const K = CP.symmetry(design);
    const N = R.spokes(design);
    const cutReach = CP.cutoutReach(design);
    // symmetry to use at radius r: once per arm outside the cutouts
    const symAt = (r) => (N !== K && r > cutReach + 3 ? N : K);
    const ext = Math.max(design.disc.diameter / 2, R.extent(design)) + 2;
    const sample = designSampler(design, ext);
    const lowPx = Math.max(0.3, (2 * ext) / 2500);
    const hiPx = plan.res || 0.08;
    const m = plan.material;
    const kerf2 = (m.kerf || 0) / 2;

    // Alignment pins: in each lap band between staggered seams, and just past the outer seam.
    const pins = [];
    if (plan.pins.enabled && plan.layers.length > 1) {
      const radii = new Set();
      const all = plan.layers.map((l) => l.rings.slice().sort((a, b) => a - b));
      const n = Math.max(...all.map((r) => r.length));
      for (let i = 0; i < n; i++) {
        const rs = all.map((r) => r[i]).filter((r) => r > 0).sort((a, b) => a - b);
        if (rs.length < 2) continue;
        const lo = rs[0], hi = rs[rs.length - 1];
        if (hi - lo < plan.pins.diameter + 2 * plan.pins.wall) continue;
        radii.add((lo + hi) / 2);
        radii.add(hi + (hi - lo) / 2);
      }
      for (const r of radii) if (r < ext) pins.push(...pinsOnCircle(sample, r, plan.pins.diameter, plan.pins.wall, symAt(r - 6)));
    }

    // Dovetail joints on the seams of layers that use them.
    const joints = new Map(); // `${layerIndex}:${radius}` -> { tabs, sockets }
    const dv = plan.dovetail;
    plan.layers.forEach((layer, li) => {
      const withTab = layer.joint === 'dovetail', inset = +layer.inset || 0;
      if (!withTab && !(inset > 0)) return;
      const rs = layer.rings.filter((r) => r > 0 && r < ext);
      rs.forEach((r, i) => {
        if (inset > 0 && i > 0 && r - inset <= rs[i - 1] + 2) warnings.push(`${layer.name} seam at r ${Units.mm(r)}: the ${Units.mm(inset)} inset reaches past the seam inside it.`);
        const j = seamJoints(sample, r, symAt(r - inset - 20), dv, inset, withTab);
        joints.set(`${li}:${r}`, j);
        const tabName = dv.shape === 'knob' ? 'knob' : 'dovetail';
        if (withTab && !j.count) warnings.push(`${layer.name} seam at r ${Units.mm(r)}: no arm is wide enough for a ${tabName} (minimum ${Units.mm(dv.minArm)}), so it's a plain seam.`);
        else if (j.skipped) warnings.push(`${layer.name} seam at r ${Units.mm(r)}: ${j.skipped} narrow crossing(s) got a plain seam instead of a ${tabName}.`);
        if (j.thin) warnings.push(`${layer.name} seam at r ${Units.mm(r)}: the ${Units.mm(inset)} inset leaves less than ${Units.mm(dv.wall)} of the core behind ${j.thin} pad(s). Reduce the inset or move the seam out.`);
      });
    });
    // a band's region: the ops of the seam at its outer edge (core side), then its inner edge (arm side)
    // cut lines drawn by hand, per layer
    const drawn = plan.layers.map((layer) => (layer.cuts || []).map((c, ci) => {
      // a cut drawn on one arm goes on every arm
      const d = drawnCut(sample, c, N, dv, plan.pins.enabled && plan.layers.length > 1 ? plan.pins : null);
      if (d && N !== K && Math.min(...c.pts.map((p) => Math.hypot(p.x, p.y))) < cutReach + 2) {
        warnings.push(`${layer.name} cut ${ci + 1} runs through the cutouts, which don't repeat with the arms, so its copies won't all cut the same shape.`);
      }
      if (d && c.tab !== false && !d.tab) warnings.push(`${layer.name} cut ${ci + 1}: the arm is only ${Units.mm(d.width, 0)} wide along the line, too narrow for a tab (minimum ${Units.mm(dv.minArm)}), so it's a plain cut.`);
      if (d) pins.push(...d.pins);
      return d;
    }).filter(Boolean));
    const jointsFor = (li, r0, r1) => {
      const out = joints.get(`${li}:${r1}`), inn = joints.get(`${li}:${r0}`);
      return { ops: [].concat(out ? out.inner : [], inn ? inn.outer : []), reach: out ? 30 : 0,
        cuts: drawn[li].flatMap((d) => d.strokes), fit: dv.fit };
    };

    // ---- sector seams ----
    const uwB = m.bed.w - 2 * m.bed.margin, uhB = m.bed.h - 2 * m.bed.margin;
    const fitsBed = (f) => Math.max(f.w, f.h) <= Math.max(uwB, uhB) && Math.min(f.w, f.h) <= Math.min(uwB, uhB);
    const angleOf = (p) => Math.atan2(p.x, -p.y);
    const mod = (a, n) => ((a % n) + n) % n;
    const sectorCfg = plan.sectors || { mode: 'auto' };
    const annularSector = (r0, r1, d) => {
      const pts = [];
      for (let i = 0; i <= 24; i++) pts.push(rotPt({ x: 0, y: -r1 }, (d * i) / 24));
      for (let i = 24; i >= 0; i--) pts.push(rotPt({ x: 0, y: -Math.max(r0, 0.01) }, (d * i) / 24));
      return pts;
    };
    // Fewest sectors whose annular piece fits the bed: divisors of the symmetry first (every
    // sector identical), then multiples (S/K kinds of piece, K of each, still balanced).
    const sectorCount = (r0, r1) => {
      if (sectorCfg.mode === 'off') return 0;
      if (+sectorCfg.mode > 0) return +sectorCfg.mode;
      const cands = [];
      for (let k = 1; k <= K; k++) if (K % k === 0) cands.push(k);
      for (let k = 2 * K; k <= 72; k += K) cands.push(k);
      return cands.find((S) => S > 1 && fitsBed(CP.minRect(annularSector(r0, r1 + 1, TAU / S)))) || 0;
    };
    // Seam angle with the least material to cut through, for each sector count. Layers share it;
    // odd layers add half a sector.
    const phases = new Map();
    const rayCost = (a, r0, r1) => { let c = 0; for (let r = r0 + 0.5; r < r1; r += 1) if (sample(rotPt({ x: 0, y: -r }, a)) > 127) c++; return c; };
    const phaseFor = (S, r0, r1) => {
      if (!phases.has(S)) {
        const d = TAU / S, steps = Math.max(60, Math.ceil(d / ((0.25 * Math.PI) / 180)));
        const cost = [];
        // the back layer's seams sit half a sector on, so count both
        const both = plan.layers.length > 1;
        for (let i = 0; i < steps; i++) {
          let c = 0;
          for (let j = 0; j < S; j++) {
            c += rayCost((i / steps) * d + j * d, r0, r1);
            if (both) c += rayCost((i / steps) * d + j * d + d / 2, r0, r1);
          }
          cost.push(c);
        }
        const min = Math.min(...cost);
        // middle of the longest run of (near-)cheapest angles, wrapping round
        let bestLen = 0, bestMid = 0;
        for (let i = 0; i < steps; i++) {
          if (cost[i] > min + 1 || cost[(i - 1 + steps) % steps] <= min + 1 && i > 0) continue;
          let L = 0;
          while (L < steps && cost[(i + L) % steps] <= min + 1) L++;
          if (L > bestLen) { bestLen = L; bestMid = i + (L - 1) / 2; }
        }
        if (!bestLen) bestMid = cost.indexOf(min);
        phases.set(S, mod((bestMid / steps) * d, d));
      }
      return phases.get(S);
    };
    const sectors = [];

    const classes = [];
    plan.layers.forEach((layer, li) => {
      const rings = layer.rings.filter((r) => r > 0 && r < ext).sort((a, b) => a - b);
      const edges = [0].concat(rings, [ext + 5]);
      for (let bi = 0; bi < edges.length - 1; bi++) {
        const r0 = edges[bi], r1 = edges[bi + 1];
        progress(`Splitting ${layer.name} layer, ring ${bi + 1} of ${edges.length - 1}…`);
        const bandJoints = jointsFor(li, r0, r1);
        const tabReach = bandJoints.reach;
        const lowWin = { x: -r1 - 2 - tabReach, y: -r1 - 2 - tabReach, w: 2 * (r1 + 2 + tabReach), h: 2 * (r1 + 2 + tabReach) };
        // lowAll keeps the holes too, for pieces that keep their low-res outline (draft, oversized)
        let lowAll = traceBand(design, r0, r1, lowWin, lowPx, bandJoints);
        let low = lowAll.filter((l) => l.outer);
        if (!low.length) continue;
        // pieces too big for the bed in an outer band: add sector seams
        const big = bi > 0 ? low.filter((l) => !fitsBed(CP.minRect(l.pts))) : [];
        if (big.length) {
          const radii = big.flatMap((l) => l.pts.map((p) => G.len(p)));
          // seams run from the ring seam out through all material (an outline's own points
          // miss a ring's inner edge, which is a hole loop)
          const rIn = r0, rOut = Math.min(r1, Math.max(...radii));
          const S = sectorCount(rIn, rOut);
          if (S) {
            const d = TAU / S;
            const phi = mod(phaseFor(S, rIn, rOut) + (li % 2) * (d / 2), TAU);
            bandJoints.seams = { angles: Array.from({ length: S }, (_, j) => phi + j * d), r0: rIn, r1: rOut, w: lowPx * 2.5 };
            bandJoints.sector = { S, phi, d, r0: rIn, r1: rOut };
            sectors.push({ layerIndex: li, layer, band: bi, S, phi, d, r0: rIn, r1: rOut });
            lowAll = traceBand(design, r0, r1, lowWin, lowPx, bandJoints);
            low = lowAll.filter((l) => l.outer);
            if (S % K && K % S) warnings.push(`${layer.name} ring ${bi}: ${S} sectors doesn't match the ${K}-fold symmetry, so the sector pieces aren't all identical.`);
            // seams that can't all fall between arms cut arms up: suggest sectoring only the rim
            if (S > K) {
              let rim = 0;
              for (let r = r0 + 5; r < rOut; r += 2) {
                const onAll = Array.from({ length: 180 }, (_, q) => sample(rotPt({ x: 0, y: -r }, (q * TAU) / 180)) > 127).every(Boolean);
                if (onAll) { rim = r; break; }
              }
              if (rim && rim - 8 > r0 + 20) sectors[sectors.length - 1].hint = Math.floor(rim - 6);
            }
          } else if (sectorCfg.mode !== 'off') {
            warnings.push(`${layer.name} ring ${bi}: no sector count makes these pieces fit; add a ring seam further out.`);
          }
        }
        // group into classes of rotated copies
        const used = new Set();
        low.forEach((c) => (c.c = centroid(c.pts)));
        for (const rep of low) {
          if (used.has(rep)) continue;
          used.add(rep);
          const members = [{ loop: rep, angle: 0 }];
          // copies repeat once per arm when the piece is clear of the cutouts, else only K times
          const clear = N !== K && Math.min(...rep.pts.map((p) => Math.hypot(p.x, p.y))) > cutReach + 3;
          const n = clear ? N : K;
          for (let k = 1; k < n; k++) {
            const target = rotPt(rep.c, (k * TAU) / n);
            const hit = low.find((o) => !used.has(o) &&
              Math.abs(Math.abs(o.area) - Math.abs(rep.area)) < Math.max(2, Math.abs(rep.area) * 0.02) &&
              G.dist(o.c, target) < Math.max(1.5, lowPx * 3));
            if (hit) { used.add(hit); members.push({ loop: hit, angle: (k * TAU) / n }); }
          }
          classes.push(traceClass(design, layer, li, bi, r0, r1, rep, members, hiPx, lowPx, lowAll, plan, bandJoints));
        }
      }
    });

    // pins either side of each sector seam, a quarter sector away (so they sit under the other
    // layer's solid middle), on the longest stretch of material along the seam
    if (plan.pins.enabled && plan.layers.length > 1) {
      const pinR = plan.pins.diameter / 2, wall = plan.pins.wall;
      const solid = (p) => sample(p) > 127 && Array.from({ length: 8 }, (_, k) => G.add(p, G.mul(rotPt({ x: 0, y: -1 }, (k * TAU) / 8), pinR + wall))).every((q) => sample(q) > 127);
      for (const sc of sectors) {
        const g = gcd(sc.S, K), P = TAU / g;
        const base = [];
        for (let j = 0; j * sc.d < P - 1e-9; j++) {
          const th = sc.phi + j * sc.d;
          let run = null, cur = null;
          for (let r = sc.r0; r <= sc.r1; r += 0.5) {
            const on = sample(rotPt({ x: 0, y: -r }, th)) > 127;
            if (on && !cur) cur = { a: r, b: r };
            if (on) cur.b = r;
            if ((!on || r + 0.5 > sc.r1) && cur) { if (!run || cur.b - cur.a > run.b - run.a) run = cur; cur = null; }
          }
          if (!run) continue;
          const rp = (run.a + run.b) / 2;
          for (const side of [-1, 1]) {
            const p = rotPt({ x: 0, y: -rp }, th + (side * sc.d) / 4);
            if (solid(p)) base.push(p);
          }
        }
        for (let k = 0; k < g; k++) for (const p of base) pins.push(rotPt(p, k * P));
      }
    }

    // stiffness: arm reach past the face layer's core seam against the mean arm width
    let stiffness = null;
    const coreSeam = Math.min(...plan.layers[0].rings.filter((r) => r > 0 && r < ext));
    if (isFinite(coreSeam)) {
      let rimAt = 0, sumW = 0, nW = 0, reach = 0;
      for (let r = coreSeam; r < ext; r += 5) {
        const ivs = circleIntervals(sample, r);
        const inside = sample(rotPt({ x: 0, y: -r }, 0.1)) > 127;
        if (!ivs.length && inside) { rimAt = r; break; } // a full ring of material: a rim
        if (!ivs.length) continue;
        reach = r - coreSeam;
        sumW += ivs.reduce((t, iv) => t + iv.arc, 0) / ivs.length; nW++;
      }
      if (!rimAt && nW) {
        const width = sumW / nW, ratio = reach / Math.max(1, width);
        stiffness = { reach, width, ratio, limit: plan.stiffness.ratio };
        if (ratio > plan.stiffness.ratio) {
          warnings.push(`Arms reach ${Units.mm(reach, 0)} past the core seam and average ${Units.mm(width, 0)} wide (ratio ${ratio.toFixed(1)}, limit ${plan.stiffness.ratio}). A ${Units.mm(plan.layers.length * m.layerThickness)} laminate may flutter or warp: try wider or more arms, a rim, or less sweep.`);
        }
      } else if (rimAt) stiffness = { rim: rimAt };
    }

    // label ids, add pins, kerf, measure
    const layerCount = {};
    for (const c of classes) {
      const key = c.layer.id + c.band;
      layerCount[key] = (layerCount[key] || 0) + 1;
      const letter = String.fromCharCode(64 + layerCount[key]);
      // inside the first ring the centre piece is the core; anything else there was split off by a
      // drawn cut line (an arm piece)
      const isCore = c.band === 0 && c.count === 1;
      c.id = `${c.layer.name[0]}${isCore ? 'C' : c.band}${isCore && layerCount[key] === 1 ? '' : letter}`;
      c.name = isCore ? `${c.layer.name} core` : c.band === 0 ? `${c.layer.name} arm · ${letter}` : `${c.layer.name} ring ${c.band} · ${letter}`;

      // pins that fall inside this piece (representative copy), with material all round
      const outer = c.raw.find((l) => l.outer);
      const holes = c.raw.filter((l) => !l.outer);
      c.pins = [];
      const pinR = plan.pins.diameter / 2;
      if (outer) {
        for (const p of pins) {
          if (!G.pointInPoly(p, outer.pts) || holes.some((h) => G.pointInPoly(p, h.pts))) continue;
          const clear = Math.min(distToLoop(p, outer.pts), ...holes.map((h) => distToLoop(p, h.pts)));
          if (clear >= pinR + Math.min(plan.pins.wall, 1.5)) c.pins.push(p);
        }
      }
      // cut loops: piece outline + its holes + pin holes, kerf-compensated
      c.loops = c.raw.map((l) => ({ pts: offsetLoop(l.pts, kerf2, l.outer), outer: l.outer }))
        .concat(c.pins.map((p) => ({ pts: offsetLoop(circleLoop(p, pinR), kerf2, false), outer: false, pin: true })));
      c.area = c.raw.reduce((s, l) => s + (l.outer ? 1 : -1) * Math.abs(l.area), 0) - c.pins.length * Math.PI * pinR * pinR;
      c.mass = (c.area * m.layerThickness * 1e-9) * m.density * 1000; // grams
      const allPts = c.loops.filter((l) => l.outer).flatMap((l) => l.pts);
      c.fit = CP.minRect(allPts);
      c.label = labelPoint(c.raw);
      c.mark = markLayout(c, plan);
      const uw = m.bed.w - 2 * m.bed.margin, uh = m.bed.h - 2 * m.bed.margin;
      c.fits = c.fit.w <= uw && c.fit.h <= uh;
      if (!c.fits) {
        warnings.push(`${c.id} (${c.name}) is ${Units.size(c.fit.w, c.fit.h, 0)} and doesn't fit the ${Units.size(uw, uh)} usable bed. ` +
          (c.band === 0 ? 'Move this layer’s core ring inwards.' : sectorCfg.mode === 'auto' ? 'Add another ring seam further out.' : 'Set sector seams to Auto, or add another ring seam further out.'));
      }
      if (c.mismatch) warnings.push(`${c.id}: ${c.mismatch}`);
      if (c.fits && (c.fit.h < 25 || c.area < 1500)) warnings.push(`${c.id} (${c.name}) is only ${Units.mm(c.fit.h, 0)} wide: a sliver that's fragile to cut and glue. Move a seam so it doesn't graze the material.`);
    }
    if (plan.pins.enabled && !pins.length && plan.layers.length > 1) warnings.push('No alignment pins could be placed: the parts are too narrow at the pin radii, or the ring seams are too close together.');
    return { classes, pins, warnings, draft: !!plan.draft, sym: K, arms: N, cutReach, ext, sectors, stiffness, joints: [...joints.entries()].map(([k, j]) => ({ key: k, count: j.count, tabs: j.tabs })) };
  }

  // High-resolution outline of one class, from its representative low-res component.
  function traceClass(design, layer, li, bi, r0, r1, rep, members, hiPx, lowPx, low, plan, bandJoints) {
    const b = bbox(rep.pts);
    // a piece that can't fit the bed anyway isn't worth a slow high-resolution trace
    // (a draft split skips it for every piece: sizes to within about a pixel, much faster)
    const bed = plan.material.bed, mr = CP.minRect(rep.pts);
    if (plan.draft || mr.w > bed.w - 2 * bed.margin + 10 || mr.h > bed.h - 2 * bed.margin + 10) {
      const raw = [rep].concat(low.filter((l) => !l.outer && l.parent === rep));
      return { layer, layerIndex: li, band: bi, r0, r1, raw, count: members.length, angles: members.map((mm) => mm.angle), res: lowPx, rough: true };
    }
    const pad = lowPx * 4 + 2;
    let px = hiPx;
    const span = Math.max(b.w, b.h) + 2 * pad;
    if (span / px > 9000) px = span / 9000; // keep the canvas reasonable
    const win = { x: b.minX - pad, y: b.minY - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
    let hiJoints = bandJoints;
    if (bandJoints && bandJoints.sector) {
      const sc = bandJoints.sector;
      const a = Math.atan2(rep.c.x, -rep.c.y);
      const j = Math.floor((((a - sc.phi) % TAU) + TAU) % TAU / sc.d);
      hiJoints = Object.assign({}, bandJoints, { seams: null, wedge: { a0: sc.phi + j * sc.d, a1: sc.phi + (j + 1) * sc.d, r: r1 + 60 } });
    }
    const loops = traceBand(design, r0, r1, win, px, hiJoints);
    // the high-res outer loop that matches the low-res component
    const outers = loops.filter((l) => l.outer);
    let best = null, bestScore = Infinity;
    for (const o of outers) {
      const score = G.dist(centroid(o.pts), rep.c) + Math.abs(Math.abs(o.area) - Math.abs(rep.area)) / Math.max(1, Math.abs(rep.area)) * 50;
      if (score < bestScore) { bestScore = score; best = o; }
    }
    const raw = best ? [best].concat(loops.filter((l) => !l.outer && l.parent === best)) : [];
    const cls = { layer, layerIndex: li, band: bi, r0, r1, raw, count: members.length, angles: members.map((mm) => mm.angle), res: px };
    // congruence check: every copy should have the same area as the representative
    const areas = members.map((mm) => Math.abs(mm.loop.area));
    const spread = (Math.max(...areas) - Math.min(...areas)) / Math.max(1, Math.max(...areas));
    if (spread > 0.03) cls.mismatch = `copies differ in area by ${(spread * 100).toFixed(1)}%, so the pieces may not be identical`;
    return cls;
  }

  // A point well inside the piece, for the label.
  function labelPoint(raw) {
    const outer = raw.find((l) => l.outer);
    if (!outer) return { x: 0, y: 0 };
    const holes = raw.filter((l) => !l.outer);
    const b = bbox(outer.pts);
    let best = centroid(outer.pts), bestD = -1;
    const n = 24, cands = [];
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n; j++) {
        const p = { x: b.minX + (b.w * i) / n, y: b.minY + (b.h * j) / n };
        if (!G.pointInPoly(p, outer.pts) || holes.some((h) => G.pointInPoly(p, h.pts))) continue;
        const d = Math.min(distToLoop(p, outer.pts), ...holes.map((h) => distToLoop(p, h.pts)));
        cands.push({ p, d });
        if (d > bestD) { bestD = d; best = p; }
      }
    }
    cands.sort((a, b2) => b2.d - a.d);
    return Object.assign({ x: best.x, y: best.y }, { room: bestD, cands: cands.slice(0, 10).map((c) => c.p) });
  }

  // ---------- labels: a single-stroke font, so labels engrave as vector lines ----------
  // Glyphs on a 4 × 6 grid (y down), as polylines.
  const FONT = {
    0: [[0, 0, 4, 0, 4, 6, 0, 6, 0, 0], [4, 0, 0, 6]], 1: [[1, 1, 2, 0, 2, 6], [1, 6, 3, 6]],
    2: [[0, 1, 1, 0, 3, 0, 4, 1, 4, 2, 0, 6, 4, 6]], 3: [[0, 0, 4, 0, 2, 2.5, 3, 2.5, 4, 3.5, 4, 5, 3, 6, 1, 6, 0, 5]],
    4: [[3, 6, 3, 0, 0, 4, 4, 4]], 5: [[4, 0, 0, 0, 0, 2.5, 3, 2.5, 4, 3.5, 4, 5, 3, 6, 0, 6]],
    6: [[3, 0, 1, 0, 0, 1, 0, 5, 1, 6, 3, 6, 4, 5, 4, 3.5, 3, 2.5, 0, 2.5]], 7: [[0, 0, 4, 0, 1.5, 6]],
    8: [[1, 0, 3, 0, 4, 1, 4, 2, 3, 3, 1, 3, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 3, 3], [1, 3, 0, 2, 0, 1, 1, 0]],
    9: [[4, 3.5, 1, 3.5, 0, 2.5, 0, 1, 1, 0, 3, 0, 4, 1, 4, 5, 3, 6, 1, 6]],
    A: [[0, 6, 0, 2, 2, 0, 4, 2, 4, 6], [0, 3.5, 4, 3.5]], B: [[0, 0, 0, 6, 3, 6, 4, 5, 4, 4, 3, 3, 0, 3], [0, 0, 3, 0, 4, 1, 4, 2, 3, 3]],
    C: [[4, 1, 3, 0, 1, 0, 0, 1, 0, 5, 1, 6, 3, 6, 4, 5]], D: [[0, 0, 0, 6, 2.5, 6, 4, 4.5, 4, 1.5, 2.5, 0, 0, 0]],
    E: [[4, 0, 0, 0, 0, 6, 4, 6], [0, 3, 3, 3]], F: [[4, 0, 0, 0, 0, 6], [0, 3, 3, 3]],
    G: [[4, 1, 3, 0, 1, 0, 0, 1, 0, 5, 1, 6, 3, 6, 4, 5, 4, 3.5, 2, 3.5]], H: [[0, 0, 0, 6], [4, 0, 4, 6], [0, 3, 4, 3]],
    I: [[1, 0, 3, 0], [2, 0, 2, 6], [1, 6, 3, 6]], J: [[4, 0, 4, 5, 3, 6, 1, 6, 0, 5]],
    K: [[0, 0, 0, 6], [4, 0, 0, 3.5], [1.3, 2.6, 4, 6]], L: [[0, 0, 0, 6, 4, 6]],
    M: [[0, 6, 0, 0, 2, 3, 4, 0, 4, 6]], N: [[0, 6, 0, 0, 4, 6, 4, 0]],
    O: [[1, 0, 3, 0, 4, 1, 4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0]], P: [[0, 6, 0, 0, 3, 0, 4, 1, 4, 2, 3, 3, 0, 3]],
    Q: [[1, 0, 3, 0, 4, 1, 4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0], [2.5, 4.5, 4, 6]],
    R: [[0, 6, 0, 0, 3, 0, 4, 1, 4, 2, 3, 3, 0, 3], [2, 3, 4, 6]],
    S: [[4, 1, 3, 0, 1, 0, 0, 1, 0, 2, 1, 3, 3, 3, 4, 4, 4, 5, 3, 6, 1, 6, 0, 5]], T: [[0, 0, 4, 0], [2, 0, 2, 6]],
    U: [[0, 0, 0, 5, 1, 6, 3, 6, 4, 5, 4, 0]], V: [[0, 0, 2, 6, 4, 0]], W: [[0, 0, 1, 6, 2, 3, 3, 6, 4, 0]],
    X: [[0, 0, 4, 6], [4, 0, 0, 6]], Y: [[0, 0, 2, 3, 4, 0], [2, 3, 2, 6]], Z: [[0, 0, 4, 0, 0, 6, 4, 6]],
    '-': [[0.5, 3, 3.5, 3]], '+': [[2, 1.5, 2, 4.5], [0.5, 3, 3.5, 3]], '.': [[1.6, 5.4, 2.4, 5.4, 2.4, 6, 1.6, 6, 1.6, 5.4]],
    ' ': [],
  };
  const ADV = 5.5; // advance per glyph, in grid units
  const textWidth = (text, size) => ((text.length * ADV - 1.5) * size) / 6;
  // Polylines for `text` centred at c, reading along unit vector ax (down = ax turned 90°).
  CP.strokeText = (text, c, size, ax = { x: 1, y: 0 }) => {
    const k = size / 6, w = textWidth(text, size), dn = { x: -ax.y, y: ax.x };
    const out = [];
    [...String(text).toUpperCase()].forEach((ch, i) => {
      for (const g of FONT[ch] || []) {
        const pts = [];
        for (let q = 0; q < g.length; q += 2) {
          const u = (i * ADV + g[q]) * k - w / 2, v = g[q + 1] * k - size / 2;
          pts.push({ x: c.x + ax.x * u + dn.x * v, y: c.y + ax.y * u + dn.y * v });
        }
        out.push(pts);
      }
    });
    return out;
  };
  const arrowLines = (from, to) => {
    const d = G.norm(G.sub(to, from)), L = G.dist(from, to) * 0.35;
    const head = (a) => { const r = G.rotate(d, a); return G.sub(to, G.mul(r, L)); };
    return [[from, to], [head(0.45), to, head(-0.45)]];
  };

  // Longest label this class will carry (D2-F1A-12 and so on).
  const maxLabel = (c) => `D9-${c.id}${c.count > 1 ? '-' + String(c.count).replace(/\d/g, '9') : ''}`;

  // Choose where the label goes and how big, in disc space: text plus an arrow to the centre,
  // as large as fits inside the piece away from edges, holes and pins. Two layouts: inline (text
  // then arrow, along the arrow) and stacked (text across, arrow beside it).
  function markLayout(c, plan) {
    const outer = c.raw.find((l) => l.outer);
    if (!outer) return null;
    const holes = c.raw.filter((l) => !l.outer);
    const pinR = plan.pins.diameter / 2;
    const margin = 1.2 + (plan.material.kerf || 0);
    const ok = (p) => G.pointInPoly(p, outer.pts) && !holes.some((h) => G.pointInPoly(p, h.pts)) &&
      distToLoop(p, outer.pts) >= margin && holes.every((h) => distToLoop(p, h.pts) >= margin) &&
      c.pins.every((q) => G.dist(p, q) >= pinR + margin);
    const label = maxLabel(c);
    let best = null;
    const cands = [c.label].concat(c.label.cands || []);
    for (const at of cands) {
      const toC = G.len(at) > 1e-6 ? G.norm(G.mul(at, -1)) : { x: 0, y: -1 };
      const across = { x: -toC.y, y: toC.x };
      for (let size = 10; size >= 2.5; size -= 0.5) {
        if (best && size <= best.size) break;
        const w = textWidth(label, size), aLen = Math.max(4, 1.4 * size), gap = 0.5 * size;
        const layouts = [
          // inline: [text][gap][arrow→centre] along toC, centred on `at`
          { tc: G.add(at, G.mul(toC, -(gap + aLen) / 2)), tax: toC, tw: w, th: size,
            a0: G.add(at, G.mul(toC, w / 2 - (gap + aLen) / 2 + gap)), a1: G.add(at, G.mul(toC, (w + gap + aLen) / 2)) },
          // stacked: text across the arrow, arrow on the centre side of the text
          { tc: G.add(at, G.mul(toC, -(gap + aLen) / 2)), tax: across, tw: w, th: size,
            a0: G.add(at, G.mul(toC, size / 2 - (gap + aLen) / 2 + gap)), a1: G.add(at, G.mul(toC, size / 2 + (gap + aLen) / 2)) },
        ];
        for (const L of layouts) {
          const dn = { x: -L.tax.y, y: L.tax.x };
          const pts = [];
          for (let i = 0; i <= 6; i++) for (let j = 0; j <= 2; j++) {
            pts.push(G.add(L.tc, G.add(G.mul(L.tax, (i / 6 - 0.5) * L.tw), G.mul(dn, (j / 2 - 0.5) * L.th))));
          }
          for (let i = 0; i <= 4; i++) pts.push(G.lerp(L.a0, L.a1, i / 4));
          const hw = G.dist(L.a0, L.a1) * 0.35 * Math.sin(0.45);
          pts.push(G.add(L.a1, G.mul(across, hw + 0.5)), G.add(L.a1, G.mul(across, -hw - 0.5)));
          if (pts.every(ok)) { best = Object.assign({ size }, L); break; }
        }
      }
    }
    return best;
  }

  // ---------- fit: minimum-area bounding rectangle (rotating calipers on the hull) ----------
  function hull(pts) {
    const p = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [], upper = [];
    for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
    return lower.slice(0, -1).concat(upper.slice(0, -1));
  }

  // { w >= h, angle }: rotating the piece by `angle` makes it axis-aligned in a w × h box.
  CP.minRect = (pts) => {
    const h = hull(pts);
    let best = null;
    for (let i = 0; i < h.length; i++) {
      const a = h[i], b = h[(i + 1) % h.length];
      const ang = -Math.atan2(b.y - a.y, b.x - a.x);
      const bb = bbox(rotLoop(h, ang));
      if (!best || bb.w * bb.h < best.area) best = { area: bb.w * bb.h, angle: ang, w: bb.w, h: bb.h };
    }
    if (!best) return { w: 0, h: 0, angle: 0 };
    if (best.h > best.w) best = { area: best.area, angle: best.angle + Math.PI / 2, w: best.h, h: best.w };
    return best;
  };

  // ---------- instances & nesting ----------
  // Every physical piece: one per class copy, per disc. Disc 2 is the mirror image when the
  // back disc is mirrored (so its good face also points at the viewer).
  CP.instances = (result, plan) => {
    const out = [];
    const discs = plan.discs.count;
    for (let d = 0; d < discs; d++) {
      const mirror = d === 1 && plan.discs.mirrorBack;
      for (const c of result.classes) {
        c.angles.forEach((a, k) => {
          out.push({ id: `D${d + 1}-${c.id}${c.count > 1 ? '-' + (k + 1) : ''}`, cls: c, disc: d, copy: k, mirror, angle: a });
        });
      }
    }
    return out;
  };

  // Shape of a piece on the sheet (before placement): representative, mirrored if needed,
  // rotated so its minimum rectangle is axis-aligned, moved to start at (0, 0).
  // Every copy of a class uses the same rotation, so the grain runs the same way along each arm.
  // A piece is cut flipped when its disc is mirrored, or when its layer is cut glue side up for
  // labels (the face layer), but not both.
  CP.isFlipped = (inst, plan) => !!inst.mirror !== !!(inst.cls.layerIndex === 0 && plan && plan.labels.face);

  CP.sheetShape = (inst, plan, extra = 0) => {
    const c = inst.cls;
    const flip = CP.isFlipped(inst, plan);
    const tf = (pts) => {
      let q = flip ? mirLoop(pts) : pts;
      return rotLoop(q, (flip ? -c.fit.angle : c.fit.angle) + extra);
    };
    const loops = c.loops.map((l) => ({ pts: tf(l.pts), outer: l.outer, pin: l.pin }));
    const lab = tf([c.label])[0];
    const b = bbox(loops.filter((l) => l.outer).flatMap((l) => l.pts));
    const move = (p) => ({ x: p.x - b.minX, y: p.y - b.minY });
    const shape = { loops: loops.map((l) => Object.assign(l, { pts: l.pts.map(move) })), w: b.w, h: b.h, label: move(lab), flip, extra };
    if (c.mark) {
      const M = c.mark;
      const [tc, tx, a0, a1] = tf([M.tc, G.add(M.tc, M.tax), M.a0, M.a1]).map(move);
      shape.mark = { tc, tx, a0, a1, size: M.size };
    }
    return shape;
  };

  // Turn a sheet shape by 180° (keeps the grain direction) and move it back to (0, 0).
  function turn180(shape) {
    const t = (p) => ({ x: shape.w - p.x, y: shape.h - p.y });
    const out = { loops: shape.loops.map((l) => Object.assign({}, l, { pts: l.pts.map(t) })), w: shape.w, h: shape.h, label: t(shape.label), flip: shape.flip, extra: shape.extra, turned: true };
    if (shape.mark) { const M = shape.mark; out.mark = { tc: t(M.tc), tx: t(M.tx), a0: t(M.a0), a1: t(M.a1), size: M.size }; }
    return out;
  }

  // Occupancy raster of a shape, grown by half the gap: per row, a list of [from, to) cell spans.
  function shapeCells(shape, g, grow) {
    const pad = Math.ceil(grow / g) + 1;
    const W = Math.ceil(shape.w / g) + 2 * pad, H = Math.ceil(shape.h / g) + 2 * pad;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.setTransform(1 / g, 0, 0, 1 / g, pad, pad);
    const p = new Path2D();
    for (const l of shape.loops) {
      if (!l.outer) continue;
      l.pts.forEach((q, i) => (i ? p.lineTo(q.x, q.y) : p.moveTo(q.x, q.y)));
      p.closePath();
    }
    ctx.fillStyle = ctx.strokeStyle = '#000';
    ctx.fill(p);
    ctx.lineWidth = 2 * grow;
    ctx.lineJoin = 'round';
    ctx.stroke(p);
    const data = ctx.getImageData(0, 0, W, H).data;
    const rows = [];
    for (let j = 0; j < H; j++) {
      const spans = [];
      let from = -1;
      for (let i = 0; i <= W; i++) {
        const on = i < W && data[(j * W + i) * 4 + 3] > 0;
        if (on && from < 0) from = i;
        if (!on && from >= 0) { spans.push([from, i]); from = -1; }
      }
      rows.push(spans);
    }
    return { rows, pad, W, H };
  }

  // Raster first-fit nesting, one layer at a time, onto as few sheets as possible.
  // Pieces may turn 180° (grain stays the same way); larger pieces go first.
  CP.nest = (instances, plan) => {
    const m = plan.material;
    const uw = m.bed.w - 2 * m.bed.margin, uh = m.bed.h - 2 * m.bed.margin;
    const g = (plan.nest && plan.nest.grid) || 2; // mm per cell
    const byDisc = plan.nest && plan.nest.group === 'disc';
    const mixed = plan.nest && plan.nest.group === 'all';
    const MIXED = { id: 'mixed', name: 'Face + back' };
    const GW = Math.floor(uw / g), GH = Math.floor(uh / g);
    const grow = m.gap / 2;
    const sheets = [];
    const unplaced = [];
    const byLayer = new Map(); // group key -> pieces
    for (const inst of instances) {
      const k = mixed ? 0 : inst.cls.layerIndex * 100 + (byDisc ? inst.disc : 0);
      if (!byLayer.has(k)) byLayer.set(k, []);
      byLayer.get(k).push(inst);
    }
    // the raster of a shape depends only on its class, disc mirroring and turn
    const cellCache = new Map();
    const cellsFor = (inst, shape) => {
      const key = inst.cls.id + '|' + !!shape.flip + '|' + !!shape.turned + '|' + shape.extra;
      if (!cellCache.has(key)) cellCache.set(key, shapeCells(shape, g, grow));
      return cellCache.get(key);
    };

    for (const [key, list] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
      const li = mixed ? null : Math.floor(key / 100), disc = byDisc ? key % 100 : null;
      const tol = Math.max(0, +(plan.nest && plan.nest.grain) || 0);
      const extras = [0];
      for (let a = 5; a <= tol + 1e-9; a += 5) extras.push(a, -a);
      const variantCache = new Map();
      list.forEach((inst) => {
        inst.shape = CP.sheetShape(inst, plan);
        const key = inst.cls.id + '|' + inst.shape.flip;
        if (!variantCache.has(key)) {
          variantCache.set(key, extras.flatMap((e) => { const v = e ? CP.sheetShape(inst, plan, (e * Math.PI) / 180) : inst.shape; return [v, turn180(v)]; }));
        }
        inst.variants = variantCache.get(key);
      });
      // try a couple of orders and keep whichever needs fewer panels
      const orders = [
        (a, b) => b.cls.area - a.cls.area,
        (a, b) => Math.max(b.shape.w, b.shape.h) - Math.max(a.shape.w, a.shape.h) || b.cls.area - a.cls.area,
      ];
      if (mixed) {
        // more tries when packing for the fewest panels
        orders.push(
          (a, b) => Math.min(b.shape.w, b.shape.h) - Math.min(a.shape.w, a.shape.h) || b.cls.area - a.cls.area,
          (a, b) => b.shape.w * b.shape.h - a.shape.w * a.shape.h,
          (a, b) => b.shape.w + b.shape.h - (a.shape.w + a.shape.h) || b.cls.area - a.cls.area);
      }
      let bestRun = null;
      for (const ord of orders) {
        const run = packGroup(list.slice().sort(ord), li, disc);
        if (!bestRun || run.sheets.length < bestRun.sheets.length ||
          (run.sheets.length === bestRun.sheets.length && run.unplaced.length < bestRun.unplaced.length)) bestRun = run;
      }
      bestRun.sheets.forEach((sh) => {
        // a maximum-packing sheet that happens to hold one layer only is named after it
        const lis = new Set(sh.items.map((p) => p.inst.cls.layerIndex));
        if (sh.layerIndex == null && lis.size === 1) { sh.layerIndex = [...lis][0]; sh.layer = plan.layers[sh.layerIndex]; }
        const used = sh.items.reduce((s, p) => s + p.inst.cls.area, 0);
        sh.utilisation = used / (m.bed.w * m.bed.h);
        delete sh.occ; delete sh.pre;
      });
      sheets.push(...bestRun.sheets);
      unplaced.push(...bestRun.unplaced);
    }
    sheets.forEach((sh, i) => (sh.index = i + 1));
    return { sheets, unplaced };

    function packGroup(items, li, disc) {
      const unplaced = [];
      const layerSheets = [];
      const newSheet = () => {
        const occ = Array.from({ length: GH }, () => new Uint8Array(GW));
        const pre = Array.from({ length: GH }, () => new Int32Array(GW + 1));
        const sh = { layerIndex: li, layer: li == null ? MIXED : plan.layers[li], disc, items: [], occ, pre };
        layerSheets.push(sh);
        return sh;
      };
      const free = (sh, rows, cx, cy) => {
        for (let j = 0; j < rows.length; j++) {
          const y = cy + j;
          const spans = rows[j];
          if (!spans.length) continue;
          if (y < 0 || y >= GH) continue; // only gap growth can stick out
          const pr = sh.pre[y];
          for (const [a, b] of spans) {
            const x0 = Math.max(0, cx + a), x1 = Math.min(GW, cx + b);
            if (x1 > x0 && pr[x1] - pr[x0] > 0) return false;
          }
        }
        return true;
      };
      const mark = (sh, rows, cx, cy) => {
        for (let j = 0; j < rows.length; j++) {
          const y = cy + j;
          if (y < 0 || y >= GH || !rows[j].length) continue;
          const o = sh.occ[y];
          for (const [a, b] of rows[j]) for (let x = Math.max(0, cx + a); x < Math.min(GW, cx + b); x++) o[x] = 1;
          const pr = sh.pre[y];
          for (let x = 0; x < GW; x++) pr[x + 1] = pr[x] + o[x];
        }
      };
      // first fit: lowest row, then leftmost column; the piece's true outline must stay on the bed
      const findSpot = (sh, cells, shape) => {
        const cxMin = cells.pad, cyMin = cells.pad;
        const cxMax = Math.floor((uw - shape.w) / g), cyMax = Math.floor((uh - shape.h) / g);
        for (let y = 0; y <= cyMax; y++) {
          for (let x = 0; x <= cxMax; x++) {
            if (free(sh, cells.rows, x - cxMin, y - cyMin)) return { x, y };
          }
        }
        return null;
      };

      for (const it of items) {
        const variants = it.variants.filter((v) => v.w <= uw + 1e-6 && v.h <= uh + 1e-6);
        if (!variants.length) { unplaced.push(it); continue; }
        let done = false;
        for (const sh of layerSheets.concat([null])) {
          const target = sh || newSheet();
          let best = null;
          for (const v of variants) {
            const cells = cellsFor(it, v);
            const spot = findSpot(target, cells, v);
            if (spot && (!best || spot.y < best.spot.y || (spot.y === best.spot.y && spot.x < best.spot.x))) best = { spot, v, cells };
          }
          if (best) {
            mark(target, best.cells.rows, best.spot.x - best.cells.pad, best.spot.y - best.cells.pad);
            target.items.push({ inst: it, shape: best.v, x: best.spot.x * g, y: best.spot.y * g });
            done = true;
            break;
          }
          if (!sh) { layerSheets.pop(); break; } // a fresh sheet couldn't take it either
        }
        if (!done) unplaced.push(it);
      }
      return { sheets: layerSheets, unplaced };
    }
  };

  // ---------- export ----------
  const f3 = (v) => (Math.round(v * 1000) / 1000).toString();

  // Geometry of a sheet in bed coordinates: [{ pts, kind: 'cut' | 'engrave' }], plus texts.
  CP.sheetGeometry = (sheet, plan) => {
    const m = plan.material;
    const ox = m.bed.margin, oy = m.bed.margin;
    const cuts = [], engrave = [];

    let unlabelled = 0;
    for (const p of sheet.items) {
      const s = p.shape || p.inst.shape;
      const at = (q) => ({ x: q.x + p.x + ox, y: q.y + p.y + oy });
      for (const l of s.loops) cuts.push(l.pts.map(at));
      if (!plan.labels[p.inst.cls.layer.id]) continue;
      if (!s.mark) { unlabelled++; continue; }
      const M = s.mark;
      // read left to right whichever way the piece lies (text is never mirrored)
      let ax = G.norm(G.sub(M.tx, M.tc));
      if (ax.x < -1e-6 || (Math.abs(ax.x) <= 1e-6 && ax.y > 0)) ax = G.mul(ax, -1);
      engrave.push(...CP.strokeText(p.inst.id, at(M.tc), M.size, ax), ...arrowLines(at(M.a0), at(M.a1)));
    }
    const len = (list, closed) => list.reduce((s, pts) => s + G.polyLength(pts) + (closed ? G.dist(pts[0], pts[pts.length - 1]) : 0), 0);
    return { cuts, engrave, w: m.bed.w, h: m.bed.h, cutLength: len(cuts, true), engraveLength: len(engrave, false), unlabelled };
  };

  // Cut and engrave lengths per sheet, and a time estimate from plan.speed.
  CP.sheetStats = (sheet, plan) => {
    const g = CP.sheetGeometry(sheet, plan);
    const sp = plan.speed || { cut: 20, engrave: 100 };
    return { cut: g.cutLength, engrave: g.engraveLength, seconds: g.cutLength / sp.cut + g.engraveLength / sp.engrave, unlabelled: g.unlabelled };
  };

  CP.sheetSVG = (sheet, plan, opts = {}) => {
    const g = CP.sheetGeometry(sheet, plan);
    const path = g.cuts.map((pts) => 'M' + pts.map((p) => `${f3(p.x)} ${f3(p.y)}`).join('L') + 'Z').join('');
    const eng = g.engrave.map((pts) => 'M' + pts.map((p) => `${f3(p.x)} ${f3(p.y)}`).join('L')).join('');
    const texts = eng ? `<path d="${eng}" fill="none" stroke="#0000ff" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round"/>` : '';
    const bed = opts.bed !== false ? `<rect x="0" y="0" width="${g.w}" height="${g.h}" fill="none" stroke="#000000" stroke-width="0.1"/>` : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${esc(plan.designName || 'spinner')} · sheet ${sheet.index} · ${esc(sheet.layer.name)}${sheet.layer.id === 'mixed' ? '' : ' layer'}. Red = cut, blue = score/engrave lines (labels, arrow points to the disc centre), black = bed outline (don't cut). -->
<svg xmlns="http://www.w3.org/2000/svg" width="${g.w}mm" height="${g.h}mm" viewBox="0 0 ${g.w} ${g.h}">
  ${bed}
  <path d="${path}" fill="none" stroke="#ff0000" stroke-width="0.1"/>
  ${texts}
</svg>
`;
  };

  CP.sheetDXF = (sheet, plan) => {
    const g = CP.sheetGeometry(sheet, plan);
    const out = [];
    const w = (code, val) => out.push(String(code), String(val));
    w(0, 'SECTION'); w(2, 'HEADER');
    w(9, '$ACADVER'); w(1, 'AC1009');
    w(9, '$INSUNITS'); w(70, 4);
    w(0, 'ENDSEC');
    w(0, 'SECTION'); w(2, 'TABLES');
    w(0, 'TABLE'); w(2, 'LAYER'); w(70, 2);
    w(0, 'LAYER'); w(2, 'CUT'); w(70, 0); w(62, 1); w(6, 'CONTINUOUS');
    w(0, 'LAYER'); w(2, 'ENGRAVE'); w(70, 0); w(62, 5); w(6, 'CONTINUOUS');
    w(0, 'ENDTAB');
    w(0, 'ENDSEC');
    w(0, 'SECTION'); w(2, 'ENTITIES');
    for (const pts of g.cuts) {
      w(0, 'POLYLINE'); w(8, 'CUT'); w(66, 1); w(70, 1);
      w(10, 0); w(20, 0); w(30, 0);
      for (const p of pts) { w(0, 'VERTEX'); w(8, 'CUT'); w(10, p.x.toFixed(4)); w(20, (g.h - p.y).toFixed(4)); w(30, 0); }
      w(0, 'SEQEND'); w(8, 'CUT');
    }
    for (const pts of g.engrave) {
      w(0, 'POLYLINE'); w(8, 'ENGRAVE'); w(66, 1); w(70, 0);
      w(10, 0); w(20, 0); w(30, 0);
      for (const p of pts) { w(0, 'VERTEX'); w(8, 'ENGRAVE'); w(10, p.x.toFixed(4)); w(20, (g.h - p.y).toFixed(4)); w(30, 0); }
      w(0, 'SEQEND'); w(8, 'ENGRAVE');
    }
    w(0, 'ENDSEC');
    w(0, 'EOF');
    return out.join('\r\n') + '\r\n';
  };

  // ---------- zip (stored, no compression) ----------
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  // files: [{ name, data: string | Uint8Array }] -> Blob
  CP.zip = (files) => {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let off = 0;
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      const crc = crc32(data);
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true);
      head.setUint16(8, 0, true); head.setUint16(10, time, true); head.setUint16(12, date, true);
      head.setUint32(14, crc, true); head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
      head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
      parts.push(head.buffer, name, data);
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true); cd.setUint16(12, time, true); cd.setUint16(14, date, true);
      cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
      cd.setUint16(28, name.length, true); cd.setUint32(42, off, true);
      central.push(cd.buffer, name);
      off += 30 + name.length + data.length;
    }
    const cdSize = central.reduce((s, b) => s + b.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  };

  // ---------- test coupon ----------
  // Trace whatever draw(ctx) paints (in mm) inside a window, at px mm per pixel.
  function rasterLoops(win, px, draw) {
    const W = Math.ceil(win.w / px), H = Math.ceil(win.h / px);
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.setTransform(1 / px, 0, 0, 1 / px, -win.x / px, -win.y / px);
    ctx.fillStyle = '#000';
    draw(ctx);
    const data = ctx.getImageData(0, 0, W, H).data;
    cv.width = cv.height = 1;
    return R.classifyLoops(R.marchLoops(data, W, H, win.x, win.y, px).map((l) => G.simplifyClosed(l, px * 0.3)).filter((l) => l.length >= 3));
  }

  // Offset a loop by a signed amount: + grows the material, − shrinks it.
  const grow = (pts, d) => (d >= 0 ? offsetLoop(pts, d, true) : offsetLoop(pts, -d, false));

  // A strip of dovetail pairs at several clearances plus a pin-hole gauge, to cut once per batch
  // of ply and pick the fit and kerf that work. Tab size matches a typical arm crossing.
  CP.couponSVG = (plan) => {
    const dv = plan.dovetail, kerf2 = (plan.material.kerf || 0) / 2;
    const fits = [-0.05, 0, 0.05, 0.1];
    const knob = dv.shape === 'knob';
    const bw = knob ? 42 : 30, bh = 24, n = 10, L = knob ? 18 : 9, gap = 6, rowGap = 8;
    const c = bh / 2;
    const tabAt = (x, y) => makeTab((u, v) => ({ x: x + u, y: y + c + v }), n, L, -2, dv);
    const poly = (ctx, pts) => { ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y))); ctx.closePath(); };
    const loops = [], texts = [];
    const add = (ls) => ls.forEach((l) => loops.push(offsetLoop(l.pts, kerf2, l.outer)));
    const bx = bw + L + gap;
    fits.forEach((fit, i) => {
      const y = i * (bh + rowGap);
      add(rasterLoops({ x: -1, y: y - 1, w: bw + L + 2, h: bh + 2 }, 0.02, (ctx) => {
        ctx.fillRect(0, y, bw, bh); poly(ctx, tabAt(bw, y)); ctx.fill();
      }));
      add(rasterLoops({ x: bx - 1, y: y - 1, w: bw + 2, h: bh + 2 }, 0.02, (ctx) => {
        ctx.fillRect(bx, y, bw, bh);
        ctx.globalCompositeOperation = 'destination-out';
        poly(ctx, grow(tabAt(bx, y), fit)); ctx.fill();
      }));
      texts.push({ x: bw / 2 - 3, y: y + c, text: 'A', size: 5 });
      texts.push({ x: bx + L + (bw - L) / 2 + 1, y: y + c, text: (fit > 0 ? '+' : '') + fit.toFixed(2), size: 4 });
    });
    // pin gauge: holes at the pin size and around it
    const pinD = plan.pins.diameter, deltas = [-0.1, 0, 0.1, 0.2];
    const gy = fits.length * (bh + rowGap), gw = deltas.length * 16 + 4, gh = 22;
    add(rasterLoops({ x: -1, y: gy - 1, w: gw + 2, h: gh + 2 }, 0.02, (ctx) => {
      ctx.fillRect(0, gy, gw, gh);
      ctx.globalCompositeOperation = 'destination-out';
      deltas.forEach((d, i) => { ctx.beginPath(); ctx.arc(10 + i * 16, gy + 8, (pinD + d) / 2, 0, TAU); ctx.fill(); });
    }));
    deltas.forEach((d, i) => texts.push({ x: 10 + i * 16, y: gy + 17, text: (d > 0 ? '+' : '') + d.toFixed(1), size: 3 }));
    const W = Math.ceil(bx + bw + 2), H = Math.ceil(gy + gh + 2);
    const path = loops.map((pts) => 'M' + pts.map((p) => `${f3(p.x + 1)} ${f3(p.y + 1)}`).join('L') + 'Z').join('');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Dovetail test coupon. Rows: clearance per side ${fits.join(' / ')} mm (tab piece A, socket piece labelled with its clearance).
     Bottom: pin holes at ${pinD} mm ${deltas.map((d) => (d > 0 ? '+' : '') + d).join(' / ')}. Kerf ${plan.material.kerf} mm, flare ${dv.angle}°, relief ${dv.relief} mm.
     Red = cut, blue = engrave. -->
<svg xmlns="http://www.w3.org/2000/svg" width="${W + 2}mm" height="${H + 2}mm" viewBox="0 0 ${W + 2} ${H + 2}">
  <path d="${path}" fill="none" stroke="#ff0000" stroke-width="0.1"/>
  <path d="${texts.flatMap((t) => CP.strokeText(t.text, { x: t.x + 1, y: t.y + 1 }, t.size)).map((pts) => 'M' + pts.map((p) => `${f3(p.x)} ${f3(p.y)}`).join('L')).join('')}" fill="none" stroke="#0000ff" stroke-width="0.1" stroke-linecap="round"/>
</svg>
`;
  };

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  CP.esc = esc;
  CP.bbox = bbox;
  CP.rotLoop = rotLoop;
  CP.mirLoop = mirLoop;

  window.CutPlan = CP;
})();
