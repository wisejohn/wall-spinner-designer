/* Paint mode: edit the arm as pixels with a brush and eraser, then turn it back into vectors.
 *
 * On entry the arm's shapes (not the hub cutouts) are painted into a mask bitmap in arm space
 * (the master arm at 12 o'clock). R.paintDisc draws that mask in place of the shapes, so the
 * painting shows live on every arm, in the preview and in the cut check. You can paint on any
 * arm: each stroke maps back into the master arm. On "Done" the mask is traced with marching
 * squares and curve-fitted (Schneider) into outline shapes, with holes kept as hole subpaths.
 */
(function () {
  const { S } = WS;
  const TAU = Math.PI * 2;
  const MAX_PX = 2048; // mask size limit (pixels per side)
  const UNDO_LIMIT = 40;
  const $ = (sel) => document.querySelector(sel);

  const P = { active: false };
  const opts = { mode: 'paint', size: 8, mirror: false, tol: 0.25, showOutline: true };

  let mask = null, mctx = null; // the bitmap
  let before = null, bctx = null; // copy taken at stroke start, for undo
  let stroke = null; // { k, last, dirty }
  let undoStack = [], redoStack = [];
  let dirtyCount = 0; // strokes since entering (warn before leaving)
  let lastBump = 0;
  let outline = null; // { path: Path2D, nodes } vector preview
  let outlineTimer = null;

  // ---------- coordinates ----------
  const ras = () => R.raster;
  const toPx = (p) => ({ x: (p.x - ras().x0) / ras().px, y: (p.y - ras().y0) / ras().px });

  // Map a world point into master-arm space, using the arm sector k chosen at stroke start.
  const sectorOf = (w) => {
    const N = R.spokes(S.design);
    let th = Math.atan2(w.x, -w.y);
    if (th < 0) th += TAU;
    return Math.round(th / (TAU / N)) % N;
  };
  const toArm = (w, k) => G.rotate(w, (-k * TAU) / R.spokes(S.design));

  // ---------- enter / leave ----------
  P.enter = () => {
    if (P.active) return;
    if (Editor.hasPenDraft()) Editor.cancelDraft();
    const d = S.design;
    const E = Math.max(d.disc.diameter / 2, R.extent(d)) * 1.15 + 5;
    const px = Math.max(0.08, (2 * E) / MAX_PX);
    const size = Math.ceil((2 * E) / px);
    mask = document.createElement('canvas');
    mask.width = mask.height = size;
    mctx = mask.getContext('2d', { willReadFrequently: true });
    before = document.createElement('canvas');
    before.width = before.height = size;
    bctx = before.getContext('2d');
    const x0 = (-size / 2) * px;
    // paint the current arm shapes into the mask
    mctx.setTransform(1 / px, 0, 0, 1 / px, size / 2, size / 2);
    mctx.fillStyle = '#000';
    for (const it of R.getCache().items) {
      if (it.cut) continue;
      mctx.fill(it.path);
      if (it.mpath) mctx.fill(it.mpath);
    }
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    R.raster = { canvas: mask, x0, y0: x0, px, E, reach: R.extent(d) };
    undoStack = []; redoStack = [];
    dirtyCount = 0;
    outline = null;
    P.active = true;
    WS.select(null, -1);
    S.tool = 'paint';
    Editor.setTool('paint');
    syncBar();
    bump(true);
    scheduleOutline();
  };

  function leave() {
    P.active = false;
    R.raster = null;
    mask = mctx = before = bctx = null;
    undoStack = []; redoStack = [];
    outline = null;
    clearTimeout(outlineTimer);
    Editor.setTool('select');
    syncBar();
  }

  P.cancel = () => {
    if (!P.active) return;
    if (dirtyCount && !confirm('Discard your painting and keep the arm as it was?')) return;
    leave();
    WS.changed(false);
  };

  P.apply = () => {
    if (!P.active) return;
    const shapes = vectorize(opts.tol).shapes;
    S.design.shapes = S.design.shapes.filter((s) => s.cut).concat(shapes);
    leave();
    WS.changed(true);
    WS.emit('toast', shapes.length ? `Converted to ${shapes.length} outline shape(s)` : 'The arm is empty');
  };

  // Tell the preview, path cache and cut check that the picture changed.
  function bump(full) {
    S.version++;
    if (full) WS.changed(false);
    else Editor.draw();
  }

  // ---------- painting ----------
  function dab(a, b, width) {
    const r = ras();
    mctx.setTransform(1 / r.px, 0, 0, 1 / r.px, -r.x0 / r.px, -r.y0 / r.px);
    mctx.globalCompositeOperation = opts.mode === 'erase' ? 'destination-out' : 'source-over';
    mctx.strokeStyle = mctx.fillStyle = '#000';
    mctx.lineCap = mctx.lineJoin = 'round';
    mctx.lineWidth = width;
    const segs = [[a, b]];
    if (opts.mirror) segs.push([{ x: -a.x, y: a.y }, { x: -b.x, y: b.y }]);
    for (const [p, q] of segs) {
      mctx.beginPath();
      if (p === q || (p.x === q.x && p.y === q.y)) {
        mctx.arc(p.x, p.y, width / 2, 0, TAU);
        mctx.fill();
      } else {
        mctx.moveTo(p.x, p.y);
        mctx.lineTo(q.x, q.y);
        mctx.stroke();
      }
      grow(stroke.dirty, p, width);
      grow(stroke.dirty, q, width);
      if (opts.mode !== 'erase') r.reach = Math.max(r.reach, Math.hypot(q.x, q.y) + width / 2, Math.hypot(p.x, p.y) + width / 2);
    }
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.globalCompositeOperation = 'source-over';
  }

  function grow(box, p, width) {
    const q = toPx(p), rr = width / 2 / ras().px + 2;
    box.x0 = Math.min(box.x0, q.x - rr); box.y0 = Math.min(box.y0, q.y - rr);
    box.x1 = Math.max(box.x1, q.x + rr); box.y1 = Math.max(box.y1, q.y + rr);
  }

  const pressureWidth = (e) => opts.size * (e.pointerType === 'pen' && e.pressure > 0 ? 0.25 + e.pressure * 1.5 : 1);

  P.down = (w, e) => {
    bctx.clearRect(0, 0, before.width, before.height);
    bctx.drawImage(mask, 0, 0);
    const k = sectorOf(w);
    const p = toArm(w, k);
    stroke = { k, last: p, dirty: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity } };
    dab(p, p, pressureWidth(e));
    bump(false);
  };

  P.move = (w, e) => {
    if (!stroke) return;
    const p = toArm(w, stroke.k);
    if (G.dist(p, stroke.last) * S.view.zoom < 1) return;
    dab(stroke.last, p, pressureWidth(e));
    stroke.last = p;
    const now = performance.now();
    if (now - lastBump > 120) { lastBump = now; bump(false); }
    else Editor.draw();
  };

  P.up = () => {
    if (!stroke) return;
    const b = stroke.dirty;
    stroke = null;
    const x = Math.max(0, Math.floor(b.x0)), y = Math.max(0, Math.floor(b.y0));
    const x1 = Math.min(mask.width, Math.ceil(b.x1)), y1 = Math.min(mask.height, Math.ceil(b.y1));
    if (x1 > x && y1 > y) pushUndo(x, y, x1 - x, y1 - y);
    bump(true);
    scheduleOutline();
  };

  function pushUndo(x, y, w, h) {
    undoStack.push({ x, y, before: bctx.getImageData(x, y, w, h), after: mctx.getImageData(x, y, w, h) });
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack = [];
    dirtyCount++;
    syncBar();
  }

  P.undo = () => {
    const u = undoStack.pop();
    if (!u) return;
    mctx.putImageData(u.before, u.x, u.y);
    redoStack.push(u);
    afterHistory();
  };
  P.redo = () => {
    const u = redoStack.pop();
    if (!u) return;
    mctx.putImageData(u.after, u.x, u.y);
    undoStack.push(u);
    afterHistory();
  };
  P.clear = () => {
    bctx.clearRect(0, 0, before.width, before.height);
    bctx.drawImage(mask, 0, 0);
    mctx.clearRect(0, 0, mask.width, mask.height);
    pushUndo(0, 0, mask.width, mask.height);
    afterHistory();
  };
  function afterHistory() {
    syncBar();
    bump(true);
    scheduleOutline();
  }

  // ---------- overlay ----------
  P.drawOverlay = (ctx, v) => {
    const { toScreen, zoom, dpr, cursor } = v;
    if (outline && opts.showOutline && !stroke) {
      // vector preview on the master arm
      const o = toScreen({ x: 0, y: 0 });
      ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * o.x, dpr * o.y);
      ctx.strokeStyle = '#e0242b';
      ctx.lineWidth = 1.2 / zoom;
      ctx.stroke(outline.path);
    }
    if (!cursor) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const c = toScreen(cursor);
    const r = Math.max(1.5, (opts.size / 2) * zoom);
    ctx.lineWidth = 1;
    for (const [color, rr] of [['rgba(255,255,255,0.9)', r + 1], ['rgba(0,0,0,0.75)', r]]) {
      ctx.strokeStyle = color;
      ctx.setLineDash(opts.mode === 'erase' ? [4, 3] : []);
      ctx.beginPath(); ctx.arc(c.x, c.y, rr, 0, TAU); ctx.stroke();
    }
    ctx.setLineDash([]);
    if (opts.mirror) {
      // where the mirrored dab lands, on the same arm
      const k = stroke ? stroke.k : sectorOf(cursor);
      const a = toArm(cursor, k);
      const m = toScreen(G.rotate({ x: -a.x, y: a.y }, (k * TAU) / R.spokes(S.design)));
      ctx.strokeStyle = 'rgba(31,122,224,0.8)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(m.x, m.y, r, 0, TAU); ctx.stroke();
      ctx.setLineDash([]);
    }
  };

  // ---------- vectorizing ----------
  function scheduleOutline() {
    clearTimeout(outlineTimer);
    if (!opts.showOutline) { outline = null; syncBar(); return; }
    outlineTimer = setTimeout(() => {
      if (!P.active) return;
      const v = vectorize(opts.tol);
      let d = '';
      for (const s of v.shapes) d += G.shapePathData(s);
      outline = { path: new Path2D(d), nodes: v.nodes };
      syncBar();
      Editor.draw();
    }, 250);
  }

  // Trace the mask and fit curves. Returns { shapes, nodes }.
  function vectorize(tol) {
    const r = ras();
    const W = mask.width, H = mask.height;
    const data = mctx.getImageData(0, 0, W, H).data;
    // empty a 2-pixel border so every traced loop closes
    for (let j = 0; j < H; j++) {
      const edgeRow = j < 2 || j >= H - 2;
      for (let i = 0; i < W; i++) {
        if (edgeRow || i < 2 || i >= W - 2) data[(j * W + i) * 4 + 3] = 0;
        else if (i === 2) i = W - 3; // jump over the interior of the row
      }
    }
    const minArea = Math.max(0.5, tol * tol * 4); // drop specks
    const loops = R.marchLoops(data, W, H, r.x0, r.y0, r.px)
      .map((l) => smoothLoop(l, 1))
      .filter((l) => Math.abs(G.polyArea(l)) >= minArea);
    const info = R.classifyLoops(loops);
    const shapes = [];
    let nodes = 0;
    for (const o of info.filter((l) => l.outer)) {
      const shape = { id: WS.newId(), type: 'outline', closed: true, mirror: false, nodes: fitLoop(o.pts, tol, r.px) };
      const holes = info.filter((l) => !l.outer && l.parent === o).map((h) => fitLoop(h.pts, tol, r.px)).filter((h) => h.length >= 3);
      if (holes.length) shape.holes = holes;
      if (shape.nodes.length < 3) continue;
      nodes += G.allNodes(shape).length;
      shapes.push(shape);
    }
    return { shapes, nodes };
  }

  // light [1 2 1] smoothing of a closed polyline
  function smoothLoop(pts, passes) {
    let cur = pts;
    for (let k = 0; k < passes; k++) {
      const n = cur.length;
      cur = cur.map((p, i) => {
        const a = cur[(i - 1 + n) % n], b = cur[(i + 1) % n];
        return { x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4 };
      });
    }
    return cur;
  }

  // Find corner indices: points where the direction turns sharply over a short distance.
  function findCorners(pts, reach) {
    const n = pts.length;
    if (n < 8) return [];
    const maxSteps = Math.floor(n / 4);
    const score = new Float64Array(n);
    const steps = new Int32Array(n);
    const cosLimit = Math.cos((55 * Math.PI) / 180);
    for (let i = 0; i < n; i++) {
      let a = i, b = i, s = 0, da = 0, db = 0;
      while (s < maxSteps && (da < reach || db < reach)) {
        s++;
        if (da < reach) { const na = (a - 1 + n) % n; da += G.dist(pts[a], pts[na]); a = na; }
        if (db < reach) { const nb = (b + 1) % n; db += G.dist(pts[b], pts[nb]); b = nb; }
      }
      steps[i] = s;
      const v1 = G.norm(G.sub(pts[i], pts[a])), v2 = G.norm(G.sub(pts[b], pts[i]));
      const c = G.dot(v1, v2);
      if (c < cosLimit) score[i] = 1 - c;
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      if (!score[i]) continue;
      // keep local maxima only; on a tie the earlier point wins
      let best = true;
      for (let d = 1; d <= steps[i]; d++) {
        const l = score[(i - d + n) % n], r = score[(i + d) % n];
        if (l >= score[i] || r > score[i]) { best = false; break; }
      }
      if (best) out.push(i);
    }
    return out;
  }

  // Fit a closed polyline with cubic Béziers; returns editor nodes.
  function fitLoop(pts, tol, px) {
    const n = pts.length;
    if (n < 8) return pts.map((p) => ({ x: p.x, y: p.y, hi: null, ho: null, smooth: false, w: 10 }));
    const err = tol * tol;
    const corners = findCorners(pts, Math.max(3 * px, 0.8, tol * 3));
    const beziers = []; // { b: [p0,c1,c2,p3], cornerStart }
    if (!corners.length) {
      // a smooth loop: split it into four runs joined with matching tangents, so even a
      // small circle keeps enough nodes to stay round and editable
      const tan = (i) => G.norm(G.sub(pts[(i + 3) % n], pts[(i - 3 + n) % n]));
      const splits = [0, 1, 2, 3].map((q) => Math.floor((q * n) / 4));
      for (let q = 0; q < 4; q++) {
        const i0 = splits[q], i1 = splits[(q + 1) % 4];
        const run = [];
        for (let i = i0; ; i = (i + 1) % n) {
          run.push(pts[i]);
          if (i === i1 && run.length > 1) break;
        }
        const out = [];
        fitCubic(run, 0, run.length - 1, tan(i0), G.mul(tan(i1), -1), err, out);
        out.forEach((bz) => beziers.push({ b: bz, corner: false }));
      }
    } else {
      for (let c = 0; c < corners.length; c++) {
        const i0 = corners[c], i1 = corners[(c + 1) % corners.length];
        const run = [];
        for (let i = i0; ; i = (i + 1) % n) {
          run.push(pts[i]);
          if (i === i1 && run.length > 1) break;
        }
        const m = run.length - 1;
        const k = Math.min(3, m);
        const t1 = G.norm(G.sub(run[k], run[0]));
        const t2 = G.norm(G.sub(run[m - k], run[m]));
        const out = [];
        fitCubic(run, 0, m, t1, t2, err, out);
        out.forEach((b, j) => beziers.push({ b, corner: j === 0 }));
      }
    }
    const L = beziers.length;
    const handle = (v) => (G.len(v) < 1e-4 ? null : v);
    const round = (v) => Math.round(v * 1000) / 1000;
    const rv = (v) => (v ? { x: round(v.x), y: round(v.y) } : null);
    return beziers.map(({ b, corner }, i) => {
      const prev = beziers[(i - 1 + L) % L].b;
      return {
        x: round(b[0].x), y: round(b[0].y),
        hi: rv(handle(G.sub(prev[2], prev[3]))),
        ho: rv(handle(G.sub(b[1], b[0]))),
        smooth: !corner,
        w: 10,
      };
    });
  }

  // ---- Schneider's curve fitting (Graphics Gems, "An Algorithm for Automatically Fitting Digitized Curves")
  function fitCubic(d, first, last, t1, t2, err, out, depth = 0) {
    const nPts = last - first + 1;
    if (nPts === 2 || depth > 40) {
      const dist = G.dist(d[first], d[last]) / 3;
      out.push([d[first], G.add(d[first], G.mul(t1, dist)), G.add(d[last], G.mul(t2, dist)), d[last]]);
      return;
    }
    let u = chordParams(d, first, last);
    let bez = generateBezier(d, first, last, u, t1, t2);
    let e = maxError(d, first, last, bez, u);
    if (e.max < err) { out.push(bez); return; }
    if (e.max < err * 4) {
      for (let it = 0; it < 4; it++) {
        u = reparameterize(d, first, last, u, bez);
        bez = generateBezier(d, first, last, u, t1, t2);
        e = maxError(d, first, last, bez, u);
        if (e.max < err) { out.push(bez); return; }
      }
    }
    const s = e.split;
    let tc = G.norm(G.sub(d[s - 1], d[s + 1]));
    if (!tc.x && !tc.y) tc = G.norm(G.sub(d[s - 1], d[s]));
    fitCubic(d, first, s, t1, tc, err, out, depth + 1);
    fitCubic(d, s, last, G.mul(tc, -1), t2, err, out, depth + 1);
  }

  function chordParams(d, first, last) {
    const u = [0];
    for (let i = first + 1; i <= last; i++) u.push(u[u.length - 1] + G.dist(d[i], d[i - 1]));
    const total = u[u.length - 1] || 1;
    return u.map((v) => v / total);
  }

  function generateBezier(d, first, last, u, t1, t2) {
    const p0 = d[first], p3 = d[last];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = 0; i < u.length; i++) {
      const t = u[i], mt = 1 - t;
      const b0 = mt * mt * mt, b1 = 3 * t * mt * mt, b2 = 3 * t * t * mt, b3 = t * t * t;
      const a1 = G.mul(t1, b1), a2 = G.mul(t2, b2);
      c00 += G.dot(a1, a1); c01 += G.dot(a1, a2); c11 += G.dot(a2, a2);
      const tmp = G.sub(d[first + i], G.add(G.mul(p0, b0 + b1), G.mul(p3, b2 + b3)));
      x0 += G.dot(a1, tmp); x1 += G.dot(a2, tmp);
    }
    const det = c00 * c11 - c01 * c01;
    let al = det === 0 ? 0 : (x0 * c11 - x1 * c01) / det;
    let ar = det === 0 ? 0 : (c00 * x1 - c01 * x0) / det;
    const seg = G.dist(p0, p3);
    const eps = 1e-6 * seg;
    if (al < eps || ar < eps || al > seg * 2 || ar > seg * 2) al = ar = seg / 3;
    return [p0, G.add(p0, G.mul(t1, al)), G.add(p3, G.mul(t2, ar)), p3];
  }

  function maxError(d, first, last, bez, u) {
    let max = 0, split = Math.floor((last - first + 1) / 2) + first;
    for (let i = first + 1; i < last; i++) {
      const p = G.bez(bez[0], bez[1], bez[2], bez[3], u[i - first]);
      const dd = (p.x - d[i].x) ** 2 + (p.y - d[i].y) ** 2;
      if (dd >= max) { max = dd; split = i; }
    }
    split = Math.min(last - 1, Math.max(first + 1, split));
    return { max, split };
  }

  function reparameterize(d, first, last, u, bez) {
    const q1 = [0, 1, 2].map((i) => G.mul(G.sub(bez[i + 1], bez[i]), 3));
    const q2 = [0, 1].map((i) => G.mul(G.sub(q1[i + 1], q1[i]), 2));
    return u.map((t, i) => {
      const p = d[first + i];
      const qu = G.bez(bez[0], bez[1], bez[2], bez[3], t);
      const mt = 1 - t;
      const q1u = G.add(G.add(G.mul(q1[0], mt * mt), G.mul(q1[1], 2 * mt * t)), G.mul(q1[2], t * t));
      const q2u = G.add(G.mul(q2[0], mt), G.mul(q2[1], t));
      const diff = G.sub(qu, p);
      const num = G.dot(diff, q1u);
      const den = G.dot(q1u, q1u) + G.dot(diff, q2u);
      if (!den) return t;
      return Math.min(1, Math.max(0, t - num / den));
    });
  }

  // ---------- paint bar ----------
  function syncBar() {
    const bar = $('#paint-bar');
    if (!bar) return;
    bar.hidden = !P.active;
    $('#paint-mode-btn').classList.toggle('active', P.active);
    if (!P.active) return;
    bar.querySelectorAll('[data-pm]').forEach((b) => b.classList.toggle('active', b.dataset.pm === opts.mode));
    $('#pb-size').value = opts.size;
    $('#pb-size-out').textContent = Units.mm(opts.size);
    $('#pb-mirror').checked = opts.mirror;
    $('#pb-outline').checked = opts.showOutline;
    $('#pb-tol').value = opts.tol;
    $('#pb-tol-out').textContent = Units.mm(opts.tol);
    $('#pb-undo').disabled = !undoStack.length;
    $('#pb-redo').disabled = !redoStack.length;
    $('#pb-nodes').textContent = outline && opts.showOutline ? `${outline.nodes} nodes` : '';
    $('#tool-hint').textContent = '';
  }

  P.setMode = (m) => { opts.mode = m; syncBar(); Editor.draw(); };
  P.setSize = (v) => { opts.size = Math.max(0.5, Math.min(120, Math.round(v * 2) / 2)); syncBar(); Editor.draw(); };

  // Keys while painting. Returns true if handled.
  P.onKey = (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (!P.active) {
      if (!ctrl && !e.altKey && k === 'r') { e.preventDefault(); P.enter(); return true; }
      return false;
    }
    if (ctrl && k === 'z') { e.preventDefault(); e.shiftKey ? P.redo() : P.undo(); return true; }
    if (ctrl && k === 'y') { e.preventDefault(); P.redo(); return true; }
    if (ctrl) { e.preventDefault(); return true; } // no saving, opening or exporting mid-paint
    switch (e.key) {
      case 'b': case 'B': P.setMode('paint'); return true;
      case 'e': case 'E': P.setMode('erase'); return true;
      case 'x': case 'X': P.setMode(opts.mode === 'erase' ? 'paint' : 'erase'); return true;
      case '[': P.setSize(opts.size / 1.2); return true;
      case ']': P.setSize(opts.size * 1.2); return true;
      case 'm': case 'M': opts.mirror = !opts.mirror; syncBar(); Editor.draw(); return true;
      case 'Enter': e.preventDefault(); P.apply(); return true;
      case 'Escape': P.cancel(); return true;
      case 'r': case 'R': return true;
    }
    // block the vector tools and shape shortcuts; let view keys (Space, F, +, −, Tab) through
    return 'vplhd'.includes(k) || e.key === 'Delete' || e.key === 'Backspace' || e.key.startsWith('Arrow');
  };

  P.init = () => {
    $('#paint-mode-btn').addEventListener('click', () => (P.active ? P.apply() : P.enter()));
    $('#paint-bar').querySelectorAll('[data-pm]').forEach((b) => b.addEventListener('click', () => P.setMode(b.dataset.pm)));
    $('#pb-size').addEventListener('input', (e) => P.setSize(+e.target.value));
    $('#pb-mirror').addEventListener('change', (e) => { opts.mirror = e.target.checked; Editor.draw(); });
    $('#pb-outline').addEventListener('change', (e) => { opts.showOutline = e.target.checked; scheduleOutline(); Editor.draw(); });
    $('#pb-tol').addEventListener('input', (e) => { opts.tol = +e.target.value; syncBar(); scheduleOutline(); });
    $('#pb-undo').addEventListener('click', P.undo);
    $('#pb-redo').addEventListener('click', P.redo);
    $('#pb-clear').addEventListener('click', P.clear);
    $('#pb-cancel').addEventListener('click', P.cancel);
    $('#pb-apply').addEventListener('click', P.apply);
    WS.on('tool', syncBar);
    window.addEventListener('beforeunload', (e) => {
      if (P.active && dirtyCount) { e.preventDefault(); e.returnValue = ''; }
    });
    syncBar();
  };

  // for testing from the console
  P._vectorize = (tol = opts.tol) => vectorize(tol);
  P._fitLoop = fitLoop;

  window.Paint = P;
  document.addEventListener('DOMContentLoaded', () => P.init());
})();
