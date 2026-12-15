/* Cut planner page: pick a design, set layers / seams / material, see the split, the piece list
 * and the nested sheets, and download SVG / DXF per sheet. */
(function () {
  const CP = window.CutPlan;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const SETTINGS_KEY = 'wall-spinner-designer:cutplan-settings';
  const HANDOFF_KEY = 'wall-spinner-designer:cutplan-design';
  const AUTOSAVE_KEY = 'wall-spinner-designer:autosave';
  const LIBRARY_KEY = 'wall-spinner-designer:library';
  const TAU = Math.PI * 2;

  let plan = CP.defaults();
  let design = null;
  let result = null, nested = null, instances = [];
  let viewLayer = -1; // layer index, -1 every layer side by side, -2 exploded 3D
  let showSeams = false; // seam lines over the split view
  let explode = 0.5;
  let drawing = null; // { layer, pts } while drawing a cut line
  let hover = null; // pointer position in disc mm
  let view = null; // { W, H, panels: [{ li, z, cx, cy, pw, ph }] } of the split canvas
  let timer = null;

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const setPath = (o, p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };
  const slug = (s) => (s || 'spinner').trim().replace(/[^\w\-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'spinner';
  const fmt = (v, d = 0) => (Math.round(v * 10 ** d) / 10 ** d).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });

  function toast(msg, isErr) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (isErr ? ' err' : '');
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 3200);
  }

  function download(data, filename, type) {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ---------- settings ----------
  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (raw) plan = mergePlan(raw);
    } catch (e) { /* defaults */ }
  }
  function mergePlan(raw) {
    const d = CP.defaults();
    const out = Object.assign(d, raw);
    out.material = Object.assign(CP.defaults().material, raw.material || {});
    out.material.bed = Object.assign(CP.defaults().material.bed, (raw.material || {}).bed || {});
    out.discs = Object.assign(CP.defaults().discs, raw.discs || {});
    out.pins = Object.assign(CP.defaults().pins, raw.pins || {});
    out.labels = Object.assign(CP.defaults().labels, raw.labels || {});
    out.dovetail = Object.assign(CP.defaults().dovetail, raw.dovetail || {});
    out.nest = Object.assign(CP.defaults().nest, raw.nest || {});
    out.speed = Object.assign(CP.defaults().speed, raw.speed || {});
    out.sectors = Object.assign(CP.defaults().sectors, raw.sectors || {});
    out.stiffness = Object.assign(CP.defaults().stiffness, raw.stiffness || {});
    if (!Array.isArray(raw.layers) || raw.layers.length < 2) out.layers = CP.defaults().layers;
    out.layers.forEach((l, i) => {
      if (!l.joint) l.joint = (CP.defaults().layers[i] || {}).joint || 'butt';
      if (!(l.inset >= 0)) l.inset = 0;
      if (!Array.isArray(l.cuts)) l.cuts = [];
    });
    return out;
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(plan)); } catch (e) { /* ignore */ }
  }

  function writeInputs() {
    $$('[data-set]').forEach((el) => {
      const v = getPath(plan, el.dataset.set);
      if (el.type === 'checkbox') el.checked = !!v;
      else if (document.activeElement !== el) el.value = v;
    });
    $$('[data-joint]').forEach((el) => (el.value = plan.layers[+el.dataset.joint].joint));
    $('#cp-dovetail').hidden = !plan.layers.some((l) => l.joint === 'dovetail');
    $$('[data-rings]').forEach((el) => {
      const li = +el.dataset.rings;
      if (document.activeElement !== el) el.value = plan.layers[li].rings.join(', ');
      $(`[data-ring-dia="${li}"]`).textContent = plan.layers[li].rings.length ? 'Ø ' + plan.layers[li].rings.map((r) => fmt(2 * r)).join(', ') + `\n${plan.layers[li].rings.map((r) => Units.num(2 * r)).join(', ')} in` : '';
      $(`[data-ring-in="${li}"]`).textContent = plan.layers[li].rings.length ? `r ${plan.layers[li].rings.map(Units.num).join(', ')} in` : '';
    });
    Units.refresh();
  }

  function bindInputs() {
    $$('[data-set]').forEach((el) => {
      el.addEventListener('change', () => {
        let v = el.type === 'checkbox' ? el.checked : el.type === 'number' || (el.tagName === 'SELECT' && /^-?[\d.]+$/.test(el.value)) ? parseFloat(el.value) : el.value;
        if (typeof v === 'number' && !isFinite(v)) { writeInputs(); return; }
        setPath(plan, el.dataset.set, v);
        changed();
      });
    });
    $$('[data-joint]').forEach((el) => {
      el.addEventListener('change', () => { plan.layers[+el.dataset.joint].joint = el.value; changed(); });
    });
    $('[data-cp="coupon"]').addEventListener('click', () => download(CP.couponSVG(plan), 'dovetail-test-coupon.svg', 'image/svg+xml'));
    $$('[data-rings]').forEach((el) => {
      el.addEventListener('change', () => {
        const rings = el.value.split(/[,;\s]+/).map(parseFloat).filter((r) => r > 0).sort((a, b) => a - b);
        plan.layers[+el.dataset.rings].rings = rings;
        changed();
      });
    });
  }

  // Settings edits don't re-run anything; they mark the pieces and sheets stale until a button is pressed.
  function changed() {
    saveSettings();
    writeInputs();
    markStale();
  }

  function markStale() {
    if (!design) return;
    $('#cp-status').textContent = 'Settings changed · press Run layout';
    $('#cp-run').classList.add('stale');
  }

  // ---------- design sources ----------
  function readJSON(key) {
    try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
  }
  function libraryEntries() {
    const lib = readJSON(LIBRARY_KEY);
    return lib && Array.isArray(lib.entries) ? lib.entries.filter((e) => e && e.design) : [];
  }

  function fillSources(selected) {
    const sel = $('#cp-source');
    const lib = libraryEntries();
    sel.innerHTML = `<option value="editor">Design in the designer</option>` +
      (lib.length ? `<optgroup label="Library">${lib.map((e) => `<option value="lib:${CP.esc(e.id)}">${CP.esc(e.name)}</option>`).join('')}</optgroup>` : '') +
      (selected === 'file' ? '<option value="file">Opened file</option>' : '');
    sel.value = selected || 'editor';
  }

  function useSource(src) {
    let raw = null;
    if (src === 'editor') raw = readJSON(HANDOFF_KEY) || readJSON(AUTOSAVE_KEY);
    else if (src.startsWith('lib:')) {
      const e = libraryEntries().find((x) => 'lib:' + x.id === src);
      raw = e && Object.assign({}, e.design, { name: e.name });
    }
    if (!raw) { toast('No design found there. Open a design file instead.', true); return; }
    setDesign(raw, src);
  }

  function setDesign(raw, src) {
    try {
      design = WS.normalizeDesign(raw);
    } catch (e) {
      toast('Not a spinner design: ' + e.message, true);
      return;
    }
    fillSources(src);
    const d = design.disc;
    $('#cp-design-name').innerHTML = `<b>${CP.esc(design.name)}</b> · Ø ${fmt(d.diameter)} mm (${fmt(d.diameter / 25.4, 1)} in) · ${R.spokes(design)} arms`;
    schedule(true);
  }

  // ---------- compute ----------
  // Draft by default: pieces traced coarsely (quick). With "Full resolution" ticked every piece is
  // traced at plan.res (slow), which the cut files need.
  function schedule(now) {
    clearTimeout(timer);
    if (!design) return;
    $('#cp-status').textContent = 'Working…';
    setBusy(true);
    // let the overlay paint before the (blocking) split starts
    timer = setTimeout(() => {
      // after the next paint, or straight away if the tab is hidden (no frames are drawn then)
      let done = false;
      const go = () => { if (!done) { done = true; compute($('#cp-full').checked); } };
      requestAnimationFrame(() => requestAnimationFrame(go));
      setTimeout(go, 120);
    }, now ? 30 : 350);
  }

  function setBusy(on) {
    $('#cp-busy').hidden = !on;
    document.body.classList.toggle('cp-is-busy', on);
  }

  function compute(full) {
    if (!design) { setBusy(false); return; }
    const t0 = performance.now();
    try {
      plan.designName = design.name;
      nested = null;
      result = CP.split(design, full ? plan : Object.assign({}, plan, { draft: true }));
      instances = CP.instances(result, plan);
      nested = CP.nest(instances, plan);
    } catch (e) {
      console.error(e);
      $('#cp-status').textContent = 'Failed: ' + e.message;
      setBusy(false);
      return;
    }
    setBusy(false);
    $('#cp-run').classList.remove('stale');
    const exp = $('[data-cp="export-all"]');
    exp.disabled = result.draft;
    exp.title = result.draft ? DRAFT_NOTE : exp.dataset.title;
    $('#cp-status').textContent = `${full ? '' : 'Draft · '}${result.arms !== result.sym ? `${result.arms} arms, ${result.sym}-fold overall` : `${result.sym}-fold symmetric`} · ${((performance.now() - t0) / 1000).toFixed(1)} s`;
    renderAll();
  }

  // ---------- rendering ----------
  const DRAFT_NOTE = 'Draft outlines: tick Full resolution and run the layout to export cut files';
  const classColor = (i, a = 1) => `hsla(${(i * 67 + 25) % 360}, 62%, 58%, ${a})`;

  function renderAll() {
    renderLayerSeg();
    drawSplit();
    renderWarnings();
    renderPieces();
    renderSheets();
  }

  function renderLayerSeg() {
    const seg = $('#cp-layer-seg');
    seg.innerHTML = `<button type="button" data-layer="-1" class="${viewLayer === -1 ? 'active' : ''}" title="Every layer, side by side">${plan.layers.map((l) => CP.esc(l.name)).join(' & ')}</button>` +
      plan.layers.map((l, i) => `<button type="button" data-layer="${i}" class="${i === viewLayer ? 'active' : ''}">${CP.esc(l.name)} layer</button>`).join('') +
      `<button type="button" data-layer="-2" class="${viewLayer === -2 ? 'active' : ''}" title="Every piece, pulled apart in 3D">Exploded</button>`;
    $('#cp-explode-wrap').hidden = viewLayer !== -2;
    $('#cp-seams-wrap').hidden = viewLayer === -2;
    $$('button', seg).forEach((b) => b.addEventListener('click', () => {
      viewLayer = +b.dataset.layer;
      if (viewLayer === -2) drawing = null;
      else if (drawing && viewLayer >= 0) drawing.layer = viewLayer;
      renderLayerSeg(); drawSplit();
    }));
    renderCuts();
  }

  // ---------- drawn cut lines ----------
  function renderCuts() {
    const btn = $('#cp-draw-cut');
    btn.classList.toggle('active', !!drawing);
    btn.textContent = drawing ? 'Finish cut' : '✎ Draw cut';
    const hint = $('#cp-draw-hint');
    hint.hidden = !drawing;
    hint.textContent = drawing ? `${drawing.pts.length || viewLayer >= 0 || hover ? plan.layers[drawing.layer].name + ' layer' : 'Click on a layer'}: click points across one arm · double-click or Enter to finish · Backspace undoes a point · Esc cancels` : '';
    const lis = viewLayer >= 0 ? [viewLayer] : viewLayer === -1 ? plan.layers.map((_, i) => i) : [];
    const el = $('#cp-cuts');
    el.innerHTML = lis.filter((li) => plan.layers[li].cuts.length).map((li) =>
      `<span class="muted">${CP.esc(plan.layers[li].name)} cuts:</span> ` + plan.layers[li].cuts.map((c, i) => `
      <span class="cp-cut-chip">Cut ${i + 1}
        <label title="A tab across the cut, pointing away from the centre"><input type="checkbox" data-cut-tab="${li}:${i}" ${c.tab !== false ? 'checked' : ''}> tab</label>
        <button type="button" data-cut-del="${li}:${i}" title="Delete this cut">✕</button></span>`).join('')).join(' ');
    const at = (s) => s.split(':').map(Number);
    $$('[data-cut-tab]', el).forEach((cb) => cb.addEventListener('change', () => { const [li, i] = at(cb.dataset.cutTab); plan.layers[li].cuts[i].tab = cb.checked; changed(); }));
    $$('[data-cut-del]', el).forEach((b) => b.addEventListener('click', () => { const [li, i] = at(b.dataset.cutDel); plan.layers[li].cuts.splice(i, 1); renderCuts(); changed(); drawSplit(); }));
  }

  function startDrawing() {
    if (!result) return;
    if (viewLayer === -2) { viewLayer = -1; renderLayerSeg(); }
    // side by side: the first click picks the layer
    drawing = { layer: viewLayer >= 0 ? viewLayer : 0, pts: [] };
    renderCuts(); drawSplit();
  }
  function finishDrawing() {
    if (!drawing) return;
    const pts = drawing.pts.filter((p, i, a) => !i || G.dist(p, a[i - 1]) > 0.5);
    const li = drawing.layer;
    drawing = null;
    if (pts.length >= 2) {
      plan.layers[li].cuts.push({ pts: pts.map((p) => ({ x: +p.x.toFixed(2), y: +p.y.toFixed(2) })), tab: true });
      changed();
    }
    renderCuts(); drawSplit();
  }
  function cancelDrawing() { drawing = null; renderCuts(); drawSplit(); }
  // pointer to disc mm in the panel under it (or, once a cut has points, the panel it's on)
  const toDisc = (e) => {
    if (!view) return null;
    const r = $('#cp-canvas').getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const pn = drawing && drawing.pts.length ? view.panels.find((p) => p.li === drawing.layer)
      : view.panels.find((p) => Math.abs(sx - p.cx) <= p.pw / 2 && Math.abs(sy - p.cy) <= p.ph / 2);
    return pn ? { x: (sx - pn.cx) / pn.z, y: (sy - pn.cy) / pn.z, li: pn.li } : null;
  };

  // cut lines of one layer: the drawn one bold, its copies on the other arms faint
  function drawCuts(ctx, z, li) {
    const K = result.arms || result.sym; // drawn cuts repeat once per arm
    const line = (pts, a) => { ctx.beginPath(); pts.forEach((q, i) => { const p = G.rotate(q, a); i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y); }); ctx.stroke(); };
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const c of plan.layers[li].cuts) {
      for (let k = 1; k < K; k++) { ctx.strokeStyle = 'rgba(160,0,40,0.35)'; ctx.lineWidth = 1.5 / z; line(c.pts, (k * TAU) / K); }
      ctx.strokeStyle = '#a00028'; ctx.lineWidth = 2.5 / z; line(c.pts, 0);
    }
    if (drawing && drawing.layer === li) {
      const pts = drawing.pts.concat(hover && hover.li === li ? [hover] : []);
      ctx.strokeStyle = '#a00028'; ctx.lineWidth = 2 / z; ctx.setLineDash([6 / z, 4 / z]);
      line(pts, 0);
      ctx.setLineDash([]);
      for (let k = 1; k < K; k++) { ctx.strokeStyle = 'rgba(160,0,40,0.3)'; ctx.lineWidth = 1.2 / z; line(pts, (k * TAU) / K); }
      ctx.fillStyle = '#a00028';
      for (const p of drawing.pts) { ctx.beginPath(); ctx.arc(p.x, p.y, 3.5 / z, 0, TAU); ctx.fill(); }
    }
  }

  // ring and sector seams of every layer: this panel's own solid red, the other layers' dashed blue
  function drawSeams(ctx, z, own) {
    const order = plan.layers.map((_, i) => i).sort((a, b) => (a === own) - (b === own));
    for (const li of order) {
      const mine = li === own;
      ctx.strokeStyle = mine ? '#e0242b' : '#1f7ae0';
      ctx.lineWidth = (mine ? 2 : 1.5) / z;
      ctx.setLineDash(mine ? [] : [6 / z, 4 / z]);
      for (const r of plan.layers[li].rings) { ctx.beginPath(); ctx.arc(0, 0, r, 0, TAU); ctx.stroke(); }
      for (const sc of result.sectors.filter((q) => q.layerIndex === li)) {
        ctx.beginPath();
        for (let j = 0; j < sc.S; j++) {
          const a = sc.phi + j * sc.d;
          ctx.moveTo(Math.sin(a) * sc.r0, -Math.cos(a) * sc.r0);
          ctx.lineTo(Math.sin(a) * (sc.r1 + 5), -Math.cos(a) * (sc.r1 + 5));
        }
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
  }

  // one disc view per layer on show: side by side across a wide canvas, stacked on a tall one
  function panels(W, H) {
    const lis = viewLayer >= 0 ? [viewLayer] : plan.layers.map((_, i) => i);
    const n = lis.length, across = W >= H;
    const pw = across ? W / n : W, ph = across ? H : H / n;
    const z = (Math.min(pw, ph) * (n > 1 ? 0.45 : 0.47)) / result.ext;
    return lis.map((li, i) => ({ li, z, pw, ph, cx: across ? pw * (i + 0.5) : W / 2, cy: across ? H / 2 : ph * (i + 0.5) }));
  }

  function drawSplit() {
    const cv = $('#cp-canvas');
    const wrap = cv.parentElement;
    const dpr = window.devicePixelRatio || 1;
    const W = wrap.clientWidth, H = wrap.clientHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#e9e5de';
    ctx.fillRect(0, 0, cv.width, cv.height);
    view = null;
    if (!result) return;
    const clsIdx = new Map(result.classes.map((c, i) => [c, i]));
    const path = (loops) => {
      const p = new Path2D();
      for (const l of loops) {
        l.pts.forEach((q, i) => (i ? p.lineTo(q.x, q.y) : p.moveTo(q.x, q.y)));
        p.closePath();
      }
      return p;
    };
    if (viewLayer === -2) { drawExploded(ctx, path, clsIdx, W, H, dpr); return; }
    view = { W, H, panels: panels(W, H) };
    for (const pn of view.panels) drawPanel(ctx, pn, dpr, path, clsIdx);
  }

  function drawPanel(ctx, pn, dpr, path, clsIdx) {
    const { li, z } = pn;
    const mine = result.classes.filter((k) => k.layerIndex === li);
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath(); ctx.rect(pn.cx - pn.pw / 2, pn.cy - pn.ph / 2, pn.pw, pn.ph); ctx.clip();
    ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * pn.cx, dpr * pn.cy);
    for (const c of mine) {
      const base = path(c.loops);
      c.angles.forEach((a, k) => {
        ctx.save();
        ctx.rotate(a);
        ctx.fillStyle = classColor(clsIdx.get(c), k === 0 ? 0.95 : 0.75);
        ctx.fill(base, 'evenodd');
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineWidth = 0.8 / z;
        ctx.stroke(base);
        ctx.restore();
      });
    }
    if (showSeams) drawSeams(ctx, z, li);
    // pins
    ctx.fillStyle = '#111';
    for (const p of result.pins) { ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(plan.pins.diameter / 2, 2.5 / z), 0, TAU); ctx.fill(); }
    drawCuts(ctx, z, li);
    // labels
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const c of mine) {
      c.angles.forEach((a, k) => {
        const p = G.rotate(c.label, a);
        const sx = pn.cx + p.x * z, sy = pn.cy + p.y * z;
        const txt = c.id + (c.count > 1 ? '-' + (k + 1) : '');
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.strokeText(txt, sx, sy);
        ctx.fillStyle = c.fits ? '#111' : '#c81e1e'; ctx.fillText(txt, sx, sy);
      });
    }
    if (view.panels.length > 1) {
      ctx.font = '600 13px system-ui, sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillStyle = '#333';
      ctx.fillText(`${plan.layers[li].name} layer`, pn.cx - pn.pw / 2 + 10, pn.cy - pn.ph / 2 + 8);
    }
    ctx.restore();
  }

  // Every piece of one disc in an oblique view, layers lifted apart and outer pieces pulled out.
  function drawExploded(ctx, path, clsIdx, W, H, dpr) {
    const n = plan.layers.length;
    const tilt = 0.45; // vertical squash
    const lift = result.ext * 1.1 * explode + 20; // between layers, in mm
    const z = Math.min(W / (2 * result.ext * (1 + explode * 0.5) + 40), H / (2 * result.ext * tilt * (1 + explode * 0.5) + lift * (n - 1) + 60));
    const thick = Math.max(2, plan.material.layerThickness * 1.5) / tilt;
    for (let li = n - 1; li >= 0; li--) {
      const oy = (li - (n - 1) / 2) * lift;
      for (const c of result.classes.filter((k) => k.layerIndex === li)) {
        const outer = c.raw.find((l) => l.outer);
        const dir = outer ? G.norm(centroid(outer.pts)) : { x: 0, y: 0 };
        const push = c.band * explode * 40;
        const base = path(c.loops);
        c.angles.forEach((a) => {
          const off = G.mul(G.rotate(dir, a), push);
          const place = (dy) => {
            ctx.setTransform(dpr * z, 0, 0, dpr * z * tilt, (dpr * W) / 2, (dpr * H) / 2 + dpr * z * (oy + dy));
            ctx.translate(off.x, off.y);
            ctx.rotate(a);
          };
          place(thick); // edge
          ctx.fillStyle = 'rgba(90,60,35,0.9)';
          ctx.fill(base, 'evenodd');
          place(0);
          ctx.fillStyle = classColor(clsIdx.get(c), 0.95);
          ctx.fill(base, 'evenodd');
          ctx.strokeStyle = 'rgba(0,0,0,0.55)';
          ctx.lineWidth = 0.8 / z;
          ctx.stroke(base);
        });
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#333';
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText(`${plan.layers.map((l) => l.name).join(' over ')} · one disc`, 10, H - 10);
  }
  const centroid = (pts) => { let x = 0, y = 0; for (const p of pts) { x += p.x; y += p.y; } return { x: x / pts.length, y: y / pts.length }; };

  function renderWarnings() {
    const w = result.warnings.slice();
    if (nested && nested.unplaced.length) w.push(`${nested.unplaced.length} piece(s) are too big for the bed and are left off the sheets.`);
    const info = [];
    const tabs = result.joints.reduce((s, j) => s + j.count, 0);
    if (tabs) info.push(`${tabs} ${plan.dovetail.shape === 'knob' ? 'knob' : 'dovetail'} tab(s) per disc, at ${Units.mm(plan.dovetail.fit)} clearance per side. Cut the test coupon first to check the fit.`);
    for (const sc of result.sectors) {
      info.push(`${sc.layer.name} ring ${sc.band}: ${sc.S} sector seams${sc.layerIndex % 2 ? ', offset half a sector from the face' : ''}.` +
        (sc.hint ? ` Some cross the arms; a ${sc.layer.name.toLowerCase()} seam at about r ${Units.mm(sc.hint)} (just inside the rim) would sector only the rim and keep the arms whole.` : ''));
    }
    if (plan.nest.group === 'all' && nested && nested.sheets.some((sh) => sh.layer.id === 'mixed') && plan.layers.some((l) => !plan.labels[l.id])) {
      info.push(`Maximum packing puts face and back pieces on the same panels. Turn on labels for ${plan.layers.filter((l) => !plan.labels[l.id]).map((l) => l.name.toLowerCase()).join(' and ')} pieces too, so they can be told apart after cutting.`);
    }
    const st = result.stiffness;
    if (st && st.rim) info.push(`Rim at r ${Units.mm(st.rim, 0)}: the arms are braced, so no stiffness check.`);
    else if (st && st.ratio <= st.limit) info.push(`Arm stiffness OK: reach ${Units.mm(st.reach, 0)} over mean width ${Units.mm(st.width, 0)} (ratio ${st.ratio.toFixed(1)}, limit ${st.limit}).`);
    $('#cp-warnings').innerHTML = w.map((t) => `<div class="cp-warn">⚠ ${CP.esc(t)}</div>`).join('') +
      (w.length || !nested ? '' : '<div class="cp-ok">✓ Every piece fits the bed.</div>') +
      info.map((t) => `<div class="cp-info">ℹ ${CP.esc(t)}</div>`).join('');
  }

  function renderPieces() {
    const discs = plan.discs.count;
    const rows = result.classes.map((c, i) => `
      <tr class="${c.fits ? '' : 'bad'}">
        <td><span class="swatch" style="background:${classColor(i)}"></span>${CP.esc(c.id)}</td>
        <td>${CP.esc(c.name)}</td>
        <td class="n">${c.count} × ${discs}</td>
        <td class="n">${fmt(c.fit.w)} × ${fmt(c.fit.h)}</td>
        <td class="n">${Units.num(c.fit.w)} × ${Units.num(c.fit.h)}</td>
        <td class="n">${c.fits ? '✓' : '✗'}</td>
        <td class="n">${c.pins.length}</td>
        <td class="n">${fmt(c.area / 100)}</td>
        <td class="n">${fmt(c.mass, 1)}</td>
      </tr>`).join('');
    $('#cp-pieces').innerHTML = `<thead><tr><th>ID</th><th>Piece</th><th class="n">Qty</th><th class="n">Size mm</th><th class="n">Size in</th><th class="n">Fits</th><th class="n">Pins</th><th class="n">cm²</th><th class="n">g each</th></tr></thead><tbody>${rows}</tbody>`;
    const perDisc = result.classes.reduce((s, c) => s + c.mass * c.count, 0);
    const pieces = result.classes.reduce((s, c) => s + c.count, 0);
    $('#cp-totals').textContent = `${pieces} per disc · ${pieces * discs} in all · about ${fmt(perDisc / 1000, 2)} kg per disc before glue`;
  }

  const mins = (s) => (s < 90 ? `${Math.round(s)} s` : `${fmt(s / 60)} min`);
  const sheetTitle = (sh) => `${sh.layer.name}${sh.layer.id === 'mixed' ? '' : ' layer'}${sh.disc != null ? ` · disc ${sh.disc + 1}` : ''}`;

  function renderSheets() {
    const el = $('#cp-sheets');
    if (!nested) {
      $('#cp-sheet-totals').textContent = '';
      $('#cp-report').innerHTML = '';
      el.innerHTML = '<div class="muted">Not laid out yet. Press <b>Run layout</b>.</div>';
      return;
    }
    const sheets = nested.sheets;
    const off = result.draft ? ` disabled title="${DRAFT_NOTE}"` : '';
    sheets.forEach((sh) => (sh.stats = CP.sheetStats(sh, plan)));
    const tot = sheets.reduce((a, sh) => ({ cut: a.cut + sh.stats.cut, eng: a.eng + sh.stats.engrave, t: a.t + sh.stats.seconds, u: a.u + sh.utilisation, nl: a.nl + sh.stats.unlabelled }), { cut: 0, eng: 0, t: 0, u: 0, nl: 0 });
    $('#cp-sheet-totals').textContent = `${sheets.length} panel(s) of ${Units.size(plan.material.bed.w, plan.material.bed.h)}`;
    $('#cp-report').innerHTML = sheets.length ? `
      <span><b>${sheets.length}</b> panels</span>
      <span><b>${Math.round((tot.u / sheets.length) * 100)}%</b> average use</span>
      <span><b>${fmt(tot.cut / 1000, 1)} m</b> cut</span>
      <span><b>${fmt(tot.eng / 1000, 1)} m</b> engrave</span>
      <span>about <b>${mins(tot.t)}</b> of laser time</span>
      ${tot.nl ? `<span class="cp-warn-inline">⚠ ${tot.nl} piece(s) too small for a label</span>` : ''}` : '';
    el.innerHTML = sheets.map((sh) => {
      const svg = CP.sheetSVG(sh, plan).replace(/^<\?xml[^>]*>\s*/, '').replace(/<!--[\s\S]*?-->\s*/, '')
        .replace('<svg ', '<svg class="cp-sheet-svg" ');
      return `<figure class="cp-sheet">
        <figcaption><b>Sheet ${sh.index}</b> · ${CP.esc(sheetTitle(sh))} · ${sh.items.length} piece(s) · ${Math.round(sh.utilisation * 100)}% used<br><span class="muted">${fmt(sh.stats.cut / 1000, 1)} m cut · ${mins(sh.stats.seconds)}</span></figcaption>
        ${svg}
        <div class="row gap"><button type="button" data-sheet-svg="${sh.index}" class="grow"${off}>SVG</button><button type="button" data-sheet-dxf="${sh.index}" class="grow"${off}>DXF</button></div>
      </figure>`;
    }).join('') || '<div class="muted">No sheets.</div>';
    $$('[data-sheet-svg]', el).forEach((b) => b.addEventListener('click', () => exportSheet(+b.dataset.sheetSvg, 'svg')));
    $$('[data-sheet-dxf]', el).forEach((b) => b.addEventListener('click', () => exportSheet(+b.dataset.sheetDxf, 'dxf')));
  }

  const sheetName = (sh, ext) => `${slug(design.name)}-sheet${String(sh.index).padStart(2, '0')}-${slug(sh.layer.name)}${sh.disc != null ? '-disc' + (sh.disc + 1) : ''}.${ext}`;

  function exportSheet(i, kind) {
    if (result.draft) return;
    const sh = nested.sheets.find((s) => s.index === i);
    if (!sh) return;
    if (kind === 'svg') download(CP.sheetSVG(sh, plan), sheetName(sh, 'svg'), 'image/svg+xml');
    else download(CP.sheetDXF(sh, plan), sheetName(sh, 'dxf'), 'application/dxf');
  }

  // One ZIP: every sheet as SVG and DXF, the test coupon, a sheet report and the plan itself.
  function exportAll() {
    if (!nested || !nested.sheets.length || result.draft) return;
    const files = [];
    const csv = [['sheet', 'layer', 'disc', 'pieces', 'used %', 'cut m', 'engrave m', 'minutes', 'piece ids']];
    for (const sh of nested.sheets) {
      files.push({ name: 'svg/' + sheetName(sh, 'svg'), data: CP.sheetSVG(sh, plan) });
      files.push({ name: 'dxf/' + sheetName(sh, 'dxf'), data: CP.sheetDXF(sh, plan) });
      const st = sh.stats || CP.sheetStats(sh, plan);
      csv.push([sh.index, sh.layer.name, sh.disc != null ? sh.disc + 1 : 'any', sh.items.length, Math.round(sh.utilisation * 100),
        (st.cut / 1000).toFixed(2), (st.engrave / 1000).toFixed(2), (st.seconds / 60).toFixed(1), sh.items.map((p) => p.inst.id).join(' ')]);
    }
    const q = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v);
    files.push({ name: 'sheets.csv', data: csv.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n' });
    files.push({ name: 'dovetail-test-coupon.svg', data: CP.couponSVG(plan) });
    files.push({ name: `${slug(design.name)}.cutplan.json`, data: JSON.stringify({ format: 'wall-spinner-cutplan', version: 1, savedAt: new Date().toISOString(), design, settings: plan }, null, 2) });
    const url = URL.createObjectURL(CP.zip(files));
    const a = document.createElement('a');
    a.href = url; a.download = `${slug(design.name)}-cut-files.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Downloaded ${nested.sheets.length} sheet(s) as one ZIP`);
  }

  // ---------- plan files ----------
  function savePlan() {
    if (!design) return;
    const data = { format: 'wall-spinner-cutplan', version: 1, savedAt: new Date().toISOString(), design, settings: plan };
    download(JSON.stringify(data, null, 2), `${slug(design.name)}.cutplan.json`, 'application/json');
  }

  function loadFile(file, asPlan) {
    file.text().then((txt) => {
      const raw = JSON.parse(txt);
      if (raw.format === 'wall-spinner-cutplan') {
        plan = mergePlan(raw.settings || {});
        saveSettings();
        writeInputs();
        setDesign(raw.design, 'file');
        toast('Plan loaded');
      } else if (asPlan) {
        throw new Error('not a .cutplan.json file');
      } else {
        setDesign(raw, 'file');
      }
    }).catch((e) => toast('Could not open: ' + e.message, true));
  }

  // ---------- boot ----------
  function boot() {
    loadSettings();
    writeInputs();
    bindInputs();
    $('#cp-source').addEventListener('change', (e) => useSource(e.target.value));
    const exp = $('[data-cp="export-all"]');
    exp.dataset.title = exp.title;
    $('#cp-run').addEventListener('click', () => schedule(true));
    $('#cp-full').addEventListener('change', markStale);
    $('#cp-show-seams').addEventListener('change', (e) => { showSeams = e.target.checked; drawSplit(); });
    $('#cp-explode').addEventListener('input', (e) => { explode = +e.target.value; drawSplit(); });
    $('#cp-draw-cut').addEventListener('click', () => (drawing ? finishDrawing() : startDrawing()));
    const cv = $('#cp-canvas');
    cv.addEventListener('click', (e) => { if (!drawing) return; const p = toDisc(e); if (p) { if (!drawing.pts.length) drawing.layer = p.li; drawing.pts.push({ x: p.x, y: p.y }); renderCuts(); drawSplit(); } });
    cv.addEventListener('dblclick', (e) => { if (!drawing) return; e.preventDefault(); finishDrawing(); });
    cv.addEventListener('mousemove', (e) => { if (!drawing) return; hover = toDisc(e); if (!drawing.pts.length) { if (hover) drawing.layer = hover.li; renderCuts(); } drawSplit(); });
    cv.addEventListener('mouseleave', () => { if (drawing) { hover = null; drawSplit(); } });
    window.addEventListener('keydown', (e) => {
      if (!drawing || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
      if (e.key === 'Escape') { e.preventDefault(); cancelDrawing(); }
      else if (e.key === 'Enter') { e.preventDefault(); finishDrawing(); }
      else if (e.key === 'Backspace') { e.preventDefault(); drawing.pts.pop(); drawSplit(); }
    });
    $('[data-cp="open"]').addEventListener('click', () => $('#cp-file').click());
    $('[data-cp="load-plan"]').addEventListener('click', () => $('#cp-plan-file').click());
    $('[data-cp="save-plan"]').addEventListener('click', savePlan);
    $('[data-cp="export-all"]').addEventListener('click', exportAll);
    $('#cp-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) loadFile(f, false); });
    $('#cp-plan-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) loadFile(f, true); });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) loadFile(f, false); });
    new ResizeObserver(() => result && drawSplit()).observe($('.cp-canvas-wrap'));
    // pick up a design sent from the designer while this tab is open
    window.addEventListener('storage', (e) => { if (e.key === HANDOFF_KEY && $('#cp-source').value === 'editor') useSource('editor'); });
    fillSources('editor');
    useSource('editor');
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
