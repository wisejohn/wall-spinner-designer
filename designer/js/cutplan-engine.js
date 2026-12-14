/* Cut planner engine: split a spinner design into pieces that fit a laser bed.
 *
 * Phase 1 of docs/large-spinner-plan.md: ring seams only (butt joints), per-layer ring radii
 * (staggered between layers), alignment pins, kerf compensation, fit check and shelf nesting.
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
      { id: 'face', name: 'Face', rings: [225], joint: 'dovetail' },
      { id: 'back', name: 'Back', rings: [170], joint: 'butt' },
    ],
    // dovetail tabs on seams of layers with joint 'dovetail'
    dovetail: { neck: 0.4, angle: 12, fit: 0.05, minArm: 18, relief: 0.3, wall: 3 },
    pins: { enabled: true, diameter: 3, wall: 3 },
    labels: { back: true },
    res: 0.08, // mm per pixel for piece outlines
  });

  // ---------- helpers ----------
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  // Symmetry order: arms repeat N times, cutouts M times; the whole design repeats gcd(N, M).
  CP.symmetry = (design) => {
    const N = R.spokes(design);
    return design.shapes.some((s) => s.cut) ? gcd(N, R.cutRepeats(design)) : N;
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
  // joints: { add: [pts...] } tab outlines added at the outer seam (r1), { sub: [pts...] }
  // socket outlines removed at the inner seam (r0).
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
    if (joints && joints.add && joints.add.length) m.fill(polyPath(joints.add));
    if (joints && joints.sub && joints.sub.length) {
      m.globalCompositeOperation = 'destination-out';
      m.fill(polyPath(joints.sub));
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
  function dovetailsAt(sample, r, K, dv) {
    const ivs = symmetric(circleIntervals(sample, r), K);
    const tabs = [];
    let skipped = 0;
    const dirDelta = 6;
    const near = (list, p) => list.reduce((best, iv) => {
      const q = rotPt({ x: 0, y: -1 }, iv.mid);
      const d = G.dist(q, G.norm(p));
      return !best || d < best.d ? { iv, d } : best;
    }, null);
    const inner = circleIntervals(sample, r - dirDelta), outer = circleIntervals(sample, r + dirDelta);
    for (const iv of ivs) {
      const m = rotPt({ x: 0, y: -r }, iv.mid);
      const radial = G.norm(m);
      // the arm's direction where it crosses the seam
      let d = radial;
      const a = near(inner, m), b = near(outer, m);
      if (a && b && a.d < 0.3 && b.d < 0.3) {
        const pa = rotPt({ x: 0, y: -(r - dirDelta) }, a.iv.mid), pb = rotPt({ x: 0, y: -(r + dirDelta) }, b.iv.mid);
        const dd = G.norm(G.sub(pb, pa));
        if (G.dot(dd, radial) > 0.25) d = dd;
      }
      const width = iv.arc * Math.abs(G.dot(d, radial)); // across the arm
      if (width < dv.minArm) { skipped++; continue; }
      const tanA = Math.tan((dv.angle * Math.PI) / 180);
      let n = dv.neck * width;
      let L = Math.max(5, Math.min(14, 0.9 * n));
      // keep the socket's walls in the arm piece at least dv.wall thick
      const maxHead = width - 2 * dv.wall;
      if (n + 2 * L * tanA > maxHead) {
        n = Math.max(4, maxHead - 2 * L * tanA);
        if (n + 2 * L * tanA > maxHead) { skipped++; continue; }
      }
      const h = n / 2 + L * tanA;
      const w = { x: -d.y, y: d.x };
      const at = (u, v) => ({ x: m.x + d.x * u + w.x * v, y: m.y + d.y * u + w.y * v });
      // start far enough back that the base sits inside the core
      let u0 = -1;
      while (u0 > -25 && (G.len(at(u0, -n / 2)) > r - 0.3 || G.len(at(u0, n / 2)) > r - 0.3)) u0 -= 0.5;
      let pts = [at(u0, -n / 2), at(0, -n / 2), at(L, -h), at(L, h), at(0, n / 2), at(u0, n / 2)];
      // relief: round the tab's head corners so it seats in the laser-rounded socket corners
      const rounded = [];
      pts.forEach((p, i) => rounded.push(...(i === 2 || i === 3 ? roundCorner(pts, i, dv.relief) : [p])));
      tabs.push(rounded);
    }
    const allTabs = replicate((a) => tabs.map((t) => rotLoop(t, a)), K);
    const sockets = allTabs.map((t) => offsetLoop(t, dv.fit, true));
    return { tabs: allTabs, sockets, skipped: skipped * K, count: allTabs.length };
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
      for (const r of radii) if (r < ext) pins.push(...pinsOnCircle(sample, r, plan.pins.diameter, plan.pins.wall, K));
    }

    // Dovetail joints on the seams of layers that use them.
    const joints = new Map(); // `${layerIndex}:${radius}` -> { tabs, sockets }
    const dv = plan.dovetail;
    plan.layers.forEach((layer, li) => {
      if (layer.joint !== 'dovetail') return;
      for (const r of layer.rings) {
        if (!(r > 0 && r < ext)) continue;
        const j = dovetailsAt(sample, r, K, dv);
        joints.set(`${li}:${r}`, j);
        if (!j.count) warnings.push(`${layer.name} seam at r ${r}: no arm is wide enough for a dovetail (minimum ${dv.minArm} mm), so it's a plain butt seam.`);
        else if (j.skipped) warnings.push(`${layer.name} seam at r ${r}: ${j.skipped} narrow crossing(s) got a plain butt seam instead of a dovetail.`);
      }
    });
    const jointsFor = (li, r0, r1) => {
      const out = joints.get(`${li}:${r1}`), inn = joints.get(`${li}:${r0}`);
      return { add: out ? out.tabs : [], sub: inn ? inn.sockets : [] };
    };

    const classes = [];
    plan.layers.forEach((layer, li) => {
      const rings = layer.rings.filter((r) => r > 0 && r < ext).sort((a, b) => a - b);
      const edges = [0].concat(rings, [ext + 5]);
      for (let bi = 0; bi < edges.length - 1; bi++) {
        const r0 = edges[bi], r1 = edges[bi + 1];
        progress(`Splitting ${layer.name} layer, ring ${bi + 1} of ${edges.length - 1}…`);
        const bandJoints = jointsFor(li, r0, r1);
        const tabReach = bandJoints.add.length ? 30 : 0;
        const lowWin = { x: -r1 - 2 - tabReach, y: -r1 - 2 - tabReach, w: 2 * (r1 + 2 + tabReach), h: 2 * (r1 + 2 + tabReach) };
        const low = traceBand(design, r0, r1, lowWin, lowPx, bandJoints).filter((l) => l.outer);
        if (!low.length) continue;
        // group into classes of rotated copies
        const used = new Set();
        low.forEach((c) => (c.c = centroid(c.pts)));
        for (const rep of low) {
          if (used.has(rep)) continue;
          used.add(rep);
          const members = [{ loop: rep, angle: 0 }];
          for (let k = 1; k < K; k++) {
            const target = rotPt(rep.c, (k * TAU) / K);
            const hit = low.find((o) => !used.has(o) &&
              Math.abs(Math.abs(o.area) - Math.abs(rep.area)) < Math.max(2, Math.abs(rep.area) * 0.02) &&
              G.dist(o.c, target) < Math.max(1.5, lowPx * 3));
            if (hit) { used.add(hit); members.push({ loop: hit, angle: (k * TAU) / K }); }
          }
          classes.push(traceClass(design, layer, li, bi, r0, r1, rep, members, hiPx, lowPx, low, plan, bandJoints));
        }
      }
    });

    // label ids, add pins, kerf, measure
    const layerCount = {};
    for (const c of classes) {
      const key = c.layer.id + c.band;
      layerCount[key] = (layerCount[key] || 0) + 1;
      const letter = String.fromCharCode(64 + layerCount[key]);
      c.id = `${c.layer.name[0]}${c.band === 0 ? 'C' : c.band}${c.band === 0 && layerCount[key] === 1 ? '' : letter}`;
      c.name = c.band === 0 ? `${c.layer.name} core` : `${c.layer.name} ring ${c.band} · ${letter}`;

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
      const uw = m.bed.w - 2 * m.bed.margin, uh = m.bed.h - 2 * m.bed.margin;
      c.fits = c.fit.w <= uw && c.fit.h <= uh;
      if (!c.fits) {
        warnings.push(`${c.id} (${c.name}) is ${c.fit.w.toFixed(0)} × ${c.fit.h.toFixed(0)} mm and doesn't fit the ${uw} × ${uh} mm usable bed. ` +
          (c.band === 0 ? 'Move this layer’s core ring inwards.' : c.count === 1 ? 'It’s a full ring (rim): sector seams come in a later phase; for now add another ring seam or drop the rim.' : 'Add another ring seam further out.'));
      }
      if (c.mismatch) warnings.push(`${c.id}: ${c.mismatch}`);
    }
    if (plan.pins.enabled && !pins.length && plan.layers.length > 1) warnings.push('No alignment pins could be placed: the parts are too narrow at the pin radii, or the ring seams are too close together.');
    return { classes, pins, warnings, sym: K, ext, joints: [...joints.entries()].map(([k, j]) => ({ key: k, count: j.count, tabs: j.tabs })) };
  }

  // High-resolution outline of one class, from its representative low-res component.
  function traceClass(design, layer, li, bi, r0, r1, rep, members, hiPx, lowPx, low, plan, bandJoints) {
    const b = bbox(rep.pts);
    // a piece that can't fit the bed anyway isn't worth a slow high-resolution trace
    const bed = plan.material.bed, mr = CP.minRect(rep.pts);
    if (mr.w > bed.w - 2 * bed.margin + 10 || mr.h > bed.h - 2 * bed.margin + 10) {
      const raw = [rep].concat(low.filter((l) => !l.outer && l.parent === rep));
      return { layer, layerIndex: li, band: bi, r0, r1, raw, count: members.length, angles: members.map((mm) => mm.angle), res: lowPx, rough: true };
    }
    const pad = lowPx * 4 + 2;
    let px = hiPx;
    const span = Math.max(b.w, b.h) + 2 * pad;
    if (span / px > 9000) px = span / 9000; // keep the canvas reasonable
    const win = { x: b.minX - pad, y: b.minY - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
    const loops = traceBand(design, r0, r1, win, px, bandJoints);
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
    const n = 24;
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= n; j++) {
        const p = { x: b.minX + (b.w * i) / n, y: b.minY + (b.h * j) / n };
        if (!G.pointInPoly(p, outer.pts) || holes.some((h) => G.pointInPoly(p, h.pts))) continue;
        const d = Math.min(distToLoop(p, outer.pts), ...holes.map((h) => distToLoop(p, h.pts)));
        if (d > bestD) { bestD = d; best = p; }
      }
    }
    return Object.assign(best, { room: bestD });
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
  CP.sheetShape = (inst) => {
    const c = inst.cls;
    const tf = (pts) => {
      let q = inst.mirror ? mirLoop(pts) : pts;
      return rotLoop(q, inst.mirror ? -c.fit.angle : c.fit.angle);
    };
    const loops = c.loops.map((l) => ({ pts: tf(l.pts), outer: l.outer, pin: l.pin }));
    const lab = tf([c.label])[0];
    const b = bbox(loops.filter((l) => l.outer).flatMap((l) => l.pts));
    const move = (p) => ({ x: p.x - b.minX, y: p.y - b.minY });
    return { loops: loops.map((l) => Object.assign(l, { pts: l.pts.map(move) })), w: b.w, h: b.h, label: move(lab) };
  };

  // Turn a sheet shape by 180° (keeps the grain direction) and move it back to (0, 0).
  function turn180(shape) {
    const t = (p) => ({ x: shape.w - p.x, y: shape.h - p.y });
    return { loops: shape.loops.map((l) => Object.assign({}, l, { pts: l.pts.map(t) })), w: shape.w, h: shape.h, label: t(shape.label), turned: true };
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
    const g = plan.nestGrid || 2; // mm per cell
    const GW = Math.floor(uw / g), GH = Math.floor(uh / g);
    const grow = m.gap / 2;
    const sheets = [];
    const unplaced = [];
    const byLayer = new Map();
    for (const inst of instances) {
      const k = inst.cls.layerIndex;
      if (!byLayer.has(k)) byLayer.set(k, []);
      byLayer.get(k).push(inst);
    }
    // the raster of a shape depends only on its class, disc mirroring and turn
    const cellCache = new Map();
    const cellsFor = (inst, shape) => {
      const key = inst.cls.id + '|' + inst.mirror + '|' + !!shape.turned;
      if (!cellCache.has(key)) cellCache.set(key, shapeCells(shape, g, grow));
      return cellCache.get(key);
    };

    for (const [li, list] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
      const items = list.map((inst) => Object.assign(inst, { shape: CP.sheetShape(inst) }))
        .sort((a, b) => b.cls.area - a.cls.area);
      const layerSheets = [];
      const newSheet = () => {
        const occ = Array.from({ length: GH }, () => new Uint8Array(GW));
        const pre = Array.from({ length: GH }, () => new Int32Array(GW + 1));
        const sh = { layerIndex: li, layer: plan.layers[li], items: [], occ, pre };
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
        const variants = [it.shape, turn180(it.shape)];
        if (it.shape.w > uw + 1e-6 || it.shape.h > uh + 1e-6) { unplaced.push(it); continue; }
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
      layerSheets.forEach((sh) => {
        const used = sh.items.reduce((s, p) => s + p.inst.cls.area, 0);
        sh.utilisation = used / (m.bed.w * m.bed.h);
        delete sh.occ; delete sh.pre;
      });
      sheets.push(...layerSheets);
    }
    sheets.forEach((sh, i) => (sh.index = i + 1));
    return { sheets, unplaced };
  };

  // ---------- export ----------
  const f3 = (v) => (Math.round(v * 1000) / 1000).toString();

  // Geometry of a sheet in bed coordinates: [{ pts, kind: 'cut' | 'engrave' }], plus texts.
  CP.sheetGeometry = (sheet, plan) => {
    const m = plan.material;
    const ox = m.bed.margin, oy = m.bed.margin;
    const cuts = [], texts = [];
    const labels = plan.labels[sheet.layer.id];
    for (const p of sheet.items) {
      const s = p.shape || p.inst.shape;
      for (const l of s.loops) cuts.push(l.pts.map((q) => ({ x: q.x + p.x + ox, y: q.y + p.y + oy })));
      if (labels) {
        const room = p.inst.cls.label.room || 6;
        texts.push({ x: s.label.x + p.x + ox, y: s.label.y + p.y + oy, text: p.inst.id, size: Math.max(3, Math.min(8, room * 0.6)) });
      }
    }
    return { cuts, texts, w: m.bed.w, h: m.bed.h };
  };

  CP.sheetSVG = (sheet, plan, opts = {}) => {
    const g = CP.sheetGeometry(sheet, plan);
    const path = g.cuts.map((pts) => 'M' + pts.map((p) => `${f3(p.x)} ${f3(p.y)}`).join('L') + 'Z').join('');
    const texts = g.texts.map((t) =>
      `<text x="${f3(t.x)}" y="${f3(t.y)}" font-size="${f3(t.size)}" text-anchor="middle" dominant-baseline="central" font-family="Arial, sans-serif" fill="#0000ff">${t.text}</text>`).join('\n  ');
    const bed = opts.bed !== false ? `<rect x="0" y="0" width="${g.w}" height="${g.h}" fill="none" stroke="#000000" stroke-width="0.1"/>` : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${esc(plan.designName || 'spinner')} · sheet ${sheet.index} · ${esc(sheet.layer.name)} layer. Red = cut, blue = engrave (labels), black = bed outline (don't cut). -->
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
    for (const t of g.texts) {
      w(0, 'TEXT'); w(8, 'ENGRAVE'); w(10, t.x.toFixed(3)); w(20, (g.h - t.y).toFixed(3)); w(30, 0);
      w(40, t.size.toFixed(2)); w(1, t.text); w(72, 1); w(73, 2); w(11, t.x.toFixed(3)); w(21, (g.h - t.y).toFixed(3)); w(31, 0);
    }
    w(0, 'ENDSEC');
    w(0, 'EOF');
    return out.join('\r\n') + '\r\n';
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
    const bw = 30, bh = 24, n = 10, L = 9, gap = 6, rowGap = 8;
    const tanA = Math.tan((dv.angle * Math.PI) / 180), h = n / 2 + L * tanA, c = bh / 2;
    const tabAt = (x, y) => {
      const pts = [[-2, -n / 2], [0, -n / 2], [L, -h], [L, h], [0, n / 2], [-2, n / 2]].map(([u, v]) => ({ x: x + u, y: y + c + v }));
      const out = [];
      pts.forEach((p, i) => out.push(...(i === 2 || i === 3 ? roundCorner(pts, i, dv.relief) : [p])));
      return out;
    };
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
      texts.push({ x: bx + bw / 2 + 4, y: y + c, text: (fit > 0 ? '+' : '') + fit.toFixed(2), size: 4 });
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
  ${texts.map((t) => `<text x="${f3(t.x + 1)}" y="${f3(t.y + 1)}" font-size="${t.size}" text-anchor="middle" dominant-baseline="central" font-family="Arial, sans-serif" fill="#0000ff">${t.text}</text>`).join('\n  ')}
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
