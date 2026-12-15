/* Design library: named designs kept in localStorage, each with a small thumbnail and
 * metadata. Save / overwrite / rename / duplicate / delete, open into the editor, and
 * export / import the whole library (or single entries) as JSON.
 *
 * Storage: one localStorage key holding { format, version, entries: [...] }.
 * Entry: { id, name, created, modified, thumb (data URL), design, reference? }.
 * Trace images are large, so they are only stored when the trace card's "Save in file"
 * box is ticked, with a size warning; a quota error falls back to saving without it.
 */
(function () {
  const { S } = WS;
  const KEY = 'wall-spinner-designer:library';
  const CURRENT_KEY = 'wall-spinner-designer:library-current';
  const LIB_TAG = 'wall-spinner-library';
  const THUMB_PX = 144;
  const BIG_REF = 300 * 1024; // warn above this many characters of trace image
  const L = {};

  let entries = [];
  let currentId = null; // the entry the editor's design was last opened from / saved to
  const dlg = {}; // dialog elements

  const $ = (sel, root = document) => root.querySelector(sel);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const newId = () => 'lib-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const now = () => new Date().toISOString();
  const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
  const kb = (n) => (n < 1024 * 1024 ? Math.round(n / 1024) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB');
  const fmtDate = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '—' : d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const slug = (s) => (s || 'spinner').trim().replace(/[^\w\-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'spinner';

  function toast(msg, isErr) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'toast' + (isErr ? ' err' : '');
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 3000);
  }

  // ---------------- storage ----------------
  function loadStore() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      entries = raw && Array.isArray(raw.entries) ? raw.entries.filter((e) => e && e.id && e.design) : [];
      currentId = localStorage.getItem(CURRENT_KEY);
    } catch (e) {
      entries = [];
    }
    if (!find(currentId)) currentId = null;
  }

  const storeString = (list) => JSON.stringify({ format: LIB_TAG, version: 1, entries: list });

  // Write the library; on failure (quota) the in-memory list is rolled back and false returned.
  function persist(prev) {
    try {
      localStorage.setItem(KEY, storeString(entries));
      return true;
    } catch (e) {
      if (prev) entries = prev;
      toast('Library is full: browser storage quota exceeded. Export and delete some entries.', true);
      return false;
    }
  }

  function setCurrent(id) {
    currentId = id;
    try {
      if (id) localStorage.setItem(CURRENT_KEY, id);
      else localStorage.removeItem(CURRENT_KEY);
    } catch (e) { /* ignore */ }
  }

  const find = (id) => entries.find((e) => e.id === id);
  const byName = (name) => entries.find((e) => e.name.toLowerCase() === String(name).trim().toLowerCase());
  function uniqueName(base) {
    if (!byName(base)) return base;
    const stem = base.replace(/\s*\(\d+\)$/, '');
    for (let i = 2; ; i++) if (!byName(`${stem} (${i})`)) return `${stem} (${i})`;
  }

  // ---------------- thumbnails ----------------
  // Paint any design into a small canvas with the shared disc painter. R.paintDisc reads its
  // path cache from S.design / S.version, so swap them in briefly (no events fire).
  function renderThumb(design) {
    const saved = { design: S.design, version: S.version, raster: R.raster };
    const cv = document.createElement('canvas');
    cv.width = cv.height = THUMB_PX;
    try {
      S.design = design;
      S.version = -1 - Math.floor(Math.random() * 1e9);
      R.raster = null; // paint mode's bitmap belongs to the editor's design only
      const ctx = cv.getContext('2d');
      ctx.fillStyle = design.colors.wall;
      ctx.fillRect(0, 0, THUMB_PX, THUMB_PX);
      const ext = Math.max(design.disc.diameter / 2, R.extent(design)) * 1.04;
      const sc = THUMB_PX / (2 * ext);
      const layer = (color, flip, alpha) => {
        const c = document.createElement('canvas');
        c.width = c.height = THUMB_PX;
        const x = c.getContext('2d');
        x.setTransform(sc, 0, 0, flip ? -sc : sc, THUMB_PX / 2, THUMB_PX / 2);
        R.paintDisc(x, design, color);
        ctx.globalAlpha = alpha;
        ctx.drawImage(c, 0, 0);
        ctx.globalAlpha = 1;
      };
      layer('back', true, 0.9); // back disc is mounted flipped, as in the preview
      ctx.shadowColor = 'rgba(0,0,0,0.3)';
      ctx.shadowBlur = 3;
      ctx.shadowOffsetY = 1.5;
      layer('front', false, 1);
      ctx.shadowColor = 'transparent';
    } catch (e) {
      /* a broken design gets a blank thumbnail */
    } finally {
      S.design = saved.design;
      S.version = saved.version;
      R.raster = saved.raster;
    }
    let url = cv.toDataURL('image/webp', 0.82);
    if (!url.startsWith('data:image/webp')) url = cv.toDataURL('image/png');
    return url;
  }

  // ---------------- entries ----------------
  const currentDesign = () => clone(S.design);
  const currentReference = () => (S.ref && S.ref.include ? Reference.toJSON() : null);

  function makeEntry(name, design, reference) {
    design.name = name;
    const e = { id: newId(), name, created: now(), modified: now(), thumb: renderThumb(design), design };
    if (reference) e.reference = reference;
    return e;
  }

  const NOREF = ' without its trace image (not enough browser storage)';

  // Store an entry write, retrying once without the trace image if the quota is hit.
  function commitWithRefFallback(prev, entry) {
    try {
      localStorage.setItem(KEY, storeString(entries));
      return true;
    } catch (err) {
      if (entry && entry.reference) {
        delete entry.reference;
        return persist(prev) ? 'noref' : false;
      }
      return persist(prev);
    }
  }

  function refWarning(ref) {
    if (!ref || !ref.src || ref.src.length < BIG_REF) return true;
    return confirm(`The trace image (${kb(ref.src.length)}) is embedded because “Save in file” is ticked. ` +
      'Browser storage is small (about 5 MB for everything). Store it in the library anyway?\n\nCancel saves the design without the image.');
  }

  L.saveNew = (name) => {
    name = String(name || S.design.name || 'Untitled spinner').trim() || 'Untitled spinner';
    if (byName(name) && !confirm(`An entry called “${name}” already exists. Save another copy as “${uniqueName(name)}”?`)) return null;
    name = uniqueName(name);
    let ref = currentReference();
    if (ref && !refWarning(ref)) ref = null;
    const prev = entries.slice();
    const e = makeEntry(name, currentDesign(), ref);
    entries.unshift(e);
    const ok = commitWithRefFallback(prev, e);
    if (!ok) return null;
    setCurrent(e.id);
    if (S.design.name !== name) { S.design.name = name; WS.changed(true); }
    toast(`Saved “${name}” to the library` + (ok === 'noref' ? NOREF : ''), ok === 'noref');
    return e;
  };

  // Replace an entry's design with the editor's current design (keeps name, created date).
  L.overwrite = (id) => {
    const e = find(id);
    if (!e) return null;
    let ref = currentReference();
    if (ref && !refWarning(ref)) ref = null;
    const prev = entries.map((x) => (x === e ? Object.assign({}, x) : x));
    const design = currentDesign();
    design.name = e.name;
    Object.assign(e, { design, modified: now(), thumb: renderThumb(design) });
    if (ref) e.reference = ref; else delete e.reference;
    const ok = commitWithRefFallback(prev, e);
    if (!ok) return null;
    setCurrent(e.id);
    if (S.design.name !== e.name) { S.design.name = e.name; WS.changed(true); }
    toast(`Updated “${e.name}”` + (ok === 'noref' ? NOREF : ''), ok === 'noref');
    return e;
  };

  L.rename = (id, name) => {
    const e = find(id);
    name = String(name || '').trim();
    if (!e || !name || name === e.name) return false;
    const other = byName(name);
    if (other && other !== e) { toast(`“${name}” is already in the library`, true); return false; }
    const prev = entries.map((x) => (x === e ? clone(x) : x));
    e.name = name;
    e.design.name = name;
    e.modified = now();
    if (!persist(prev)) return false;
    if (id === currentId && S.design.name !== name) { S.design.name = name; WS.changed(true); }
    return true;
  };

  L.duplicate = (id) => {
    const e = find(id);
    if (!e) return null;
    const copy = clone(e);
    copy.id = newId();
    copy.name = uniqueName(e.name.replace(/\s*\(\d+\)$/, '') + ' copy');
    copy.design.name = copy.name;
    copy.created = copy.modified = now();
    const prev = entries.slice();
    entries.splice(entries.indexOf(e) + 1, 0, copy);
    return persist(prev) ? copy : null;
  };

  L.remove = (id) => {
    const prev = entries.slice();
    entries = entries.filter((e) => e.id !== id);
    if (!persist(prev)) return false;
    if (id === currentId) setCurrent(null);
    return true;
  };

  L.open = (id) => {
    const e = find(id);
    if (!e) return Promise.reject(new Error('Entry not found'));
    const d = WS.normalizeDesign(clone(e.design));
    d.name = e.name;
    WS.setDesign(d, false); // previous design stays reachable with Undo
    setCurrent(e.id);
    const done = () => d;
    return e.reference && e.reference.src ? Reference.set(e.reference).then(done, done) : Promise.resolve(d);
  };

  // ---------------- export / import ----------------
  const entryForFile = (e) => {
    const out = clone(e);
    delete out.thumb; // regenerated on import; keeps files small and diff-able
    return out;
  };

  L.exportAll = () => {
    if (!entries.length) { toast('The library is empty', true); return; }
    const data = { format: LIB_TAG, version: 1, exportedAt: now(), entries: entries.map(entryForFile) };
    Exporter.download(JSON.stringify(data, null, 2), `spinner-library-${new Date().toLocaleDateString('sv')}.json`, 'application/json');
  };

  // A single entry exports as an ordinary design file, so it also opens with Open….
  L.exportEntry = (id) => {
    const e = find(id);
    if (!e) return;
    const data = Object.assign({}, e.design, { format: WS.FILE_TAG, version: 1, name: e.name, savedAt: e.modified, createdAt: e.created });
    if (e.reference) data.reference = e.reference;
    Exporter.download(JSON.stringify(data, null, 2), `${slug(e.name)}.spinner.json`, 'application/json');
  };

  // Accepts a library file or a single design file. clash: 'rename' | 'replace' | 'skip'.
  L.importData = (raw, clash = 'rename') => {
    let incoming;
    if (raw && raw.format === LIB_TAG && Array.isArray(raw.entries)) incoming = raw.entries;
    else if (raw && Array.isArray(raw.shapes)) {
      incoming = [{ name: raw.name, created: raw.createdAt || raw.savedAt, modified: raw.savedAt, design: raw, reference: raw.reference }];
    } else throw new Error('Not a spinner library or design file');

    const prev = entries.slice();
    const stats = { added: 0, replaced: 0, skipped: 0, renamed: 0, bad: 0 };
    for (const inc of incoming) {
      let design;
      try { design = WS.normalizeDesign(inc.design); } catch (err) { stats.bad++; continue; }
      const name = String(inc.name || design.name || 'Untitled spinner').trim() || 'Untitled spinner';
      const sameId = inc.id && find(inc.id);
      // the exact same entry (same id, same modified time) is already here
      if (sameId && sameId.modified === inc.modified) { stats.skipped++; continue; }
      const e = {
        id: sameId ? newId() : inc.id || newId(),
        name,
        created: inc.created || now(),
        modified: inc.modified || now(),
        design,
      };
      if (inc.reference && inc.reference.src) e.reference = inc.reference;
      const existing = byName(name);
      if (existing) {
        if (clash === 'skip') { stats.skipped++; continue; }
        if (clash === 'replace') {
          e.id = existing.id;
          e.created = existing.created;
          entries[entries.indexOf(existing)] = e;
          stats.replaced++;
        } else {
          e.name = uniqueName(name);
          stats.renamed++;
          entries.push(e);
          stats.added++;
        }
      } else {
        entries.push(e);
        stats.added++;
      }
      e.design.name = e.name;
      e.thumb = renderThumb(e.design);
    }
    if (!persist(prev)) throw new Error('not enough browser storage for the imported entries');
    return stats;
  };

  L.importFile = (file, clash) => file.text().then((txt) => L.importData(JSON.parse(txt), clash));

  L.usage = () => {
    try { return (localStorage.getItem(KEY) || '').length; } catch (e) { return 0; }
  };

  L.list = () => entries.slice();

  // ---------------- dialog ----------------
  const specs = (d) => {
    const disc = d.disc || {};
    const parts = [
      `Ø ${Units.mm(+disc.diameter)}`,
      `${disc.spokes} arm${disc.spokes === 1 ? '' : 's'}`,
      `${Units.mm(+disc.thickness)} thick`,
      `hub Ø ${Units.mm(+disc.hubDiameter)}`,
    ];
    const shapes = d.shapes || [];
    if (shapes.some((s) => s.cut)) parts.push(`${disc.cutouts}× cutouts`);
    if (disc.boltCount > 0) parts.push(`${disc.boltCount} bolt holes`);
    parts.push(`${shapes.length} shape${shapes.length === 1 ? '' : 's'}`);
    return parts.join(' · ');
  };

  const isDirty = () => {
    const e = find(currentId);
    if (!e) return false;
    const a = clone(S.design), b = clone(e.design);
    a.name = b.name = '';
    return JSON.stringify(a) !== JSON.stringify(b);
  };

  function buildDialog() {
    const el = document.createElement('dialog');
    el.id = 'library-dialog';
    el.className = 'dialog lib-dialog';
    el.innerHTML = `
      <header><h2>Design library</h2><button type="button" class="icon-btn" data-lib="close" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></header>
      <div class="lib-save">
        <div class="lib-current muted"></div>
        <div class="row gap">
          <input type="text" class="lib-name grow" spellcheck="false" placeholder="Name for the current design" />
          <button type="button" data-lib="save-new" class="primary">Save as new</button>
          <button type="button" data-lib="save-over" hidden>Update</button>
        </div>
      </div>
      <div class="lib-tools row gap">
        <input type="search" class="lib-filter grow" placeholder="Filter by name" />
        <select class="lib-sort" title="Sort">
          <option value="modified">Last modified</option>
          <option value="created">Date created</option>
          <option value="name">Name</option>
          <option value="diameter">Diameter</option>
        </select>
      </div>
      <div class="lib-list"></div>
      <footer class="lib-foot row gap">
        <span class="lib-usage muted grow"></span>
        <label class="muted" title="What to do when an imported entry has the same name as one already here">Name clash
          <select class="lib-clash"><option value="rename">Keep both</option><option value="replace">Replace</option><option value="skip">Skip</option></select></label>
        <button type="button" data-lib="import">Import…</button>
        <button type="button" data-lib="export-all">Export all</button>
      </footer>
      <input type="file" class="lib-file" accept=".json,application/json" hidden />`;
    document.body.appendChild(el);
    Object.assign(dlg, {
      el,
      name: $('.lib-name', el), filter: $('.lib-filter', el), sort: $('.lib-sort', el),
      list: $('.lib-list', el), usage: $('.lib-usage', el), clash: $('.lib-clash', el),
      file: $('.lib-file', el), current: $('.lib-current', el), over: $('[data-lib="save-over"]', el),
    });

    el.addEventListener('click', (ev) => {
      if (ev.target === el) { el.close(); return; } // backdrop
      const b = ev.target.closest('[data-lib]');
      if (!b) return;
      const id = b.closest('[data-id]') && b.closest('[data-id]').dataset.id;
      onAction(b.dataset.lib, id);
    });
    el.addEventListener('dblclick', (ev) => {
      const card = ev.target.closest('.lib-thumb');
      if (card) onAction('open', card.closest('[data-id]').dataset.id);
    });
    dlg.name.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); onAction('save-new'); } });
    dlg.filter.addEventListener('input', renderList);
    dlg.sort.addEventListener('change', renderList);
    dlg.file.addEventListener('change', () => {
      const f = dlg.file.files[0];
      dlg.file.value = '';
      if (!f) return;
      L.importFile(f, dlg.clash.value)
        .then((s) => {
          const bits = [`${s.added} added`];
          if (s.replaced) bits.push(`${s.replaced} replaced`);
          if (s.renamed) bits.push(`${s.renamed} renamed`);
          if (s.skipped) bits.push(`${s.skipped} skipped`);
          if (s.bad) bits.push(`${s.bad} unreadable`);
          toast('Imported: ' + bits.join(', '));
          render();
        })
        .catch((err) => toast('Could not import: ' + err.message, true));
    });
    // keys typed in the dialog must not reach the editor's shortcuts
    el.addEventListener('keydown', (ev) => { if (ev.key !== 'Escape') ev.stopPropagation(); });
  }

  function onAction(act, id) {
    const e = id && find(id);
    switch (act) {
      case 'close': dlg.el.close(); break;
      case 'save-new': if (L.saveNew(dlg.name.value)) render(); break;
      case 'save-over': if (L.overwrite(currentId)) render(); break;
      case 'import': dlg.file.click(); break;
      case 'export-all': L.exportAll(); break;
      case 'open':
        if (!e) break;
        if (isDirty() && !confirm('The current design has changes not saved to the library. Open anyway? (Undo brings it back.)')) break;
        L.open(id).then((d) => { toast(`Opened “${d.name}”`); dlg.el.close(); });
        break;
      case 'overwrite':
        if (e && confirm(`Replace “${e.name}” with the design currently in the editor?`)) { L.overwrite(id); render(); }
        break;
      case 'rename': {
        if (!e) break;
        const n = prompt('Rename entry', e.name);
        if (n != null && L.rename(id, n)) render();
        break;
      }
      case 'duplicate': if (e && L.duplicate(id)) render(); break;
      case 'export': L.exportEntry(id); break;
      case 'delete':
        if (e && confirm(`Delete “${e.name}” from the library? This cannot be undone (export it first to keep a copy).`)) { L.remove(id); render(); }
        break;
    }
  }

  function renderList() {
    const q = dlg.filter.value.trim().toLowerCase();
    const sort = dlg.sort.value;
    const list = entries.filter((e) => !q || e.name.toLowerCase().includes(q));
    const cmp = {
      modified: (a, b) => (b.modified || '').localeCompare(a.modified || ''),
      created: (a, b) => (b.created || '').localeCompare(a.created || ''),
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
      diameter: (a, b) => (+b.design.disc.diameter || 0) - (+a.design.disc.diameter || 0),
    }[sort];
    list.sort(cmp);
    if (!list.length) {
      dlg.list.innerHTML = `<div class="lib-empty muted">${entries.length ? 'No entries match the filter.' : 'The library is empty. Name the current design above and press “Save as new”.'}</div>`;
      return;
    }
    dlg.list.innerHTML = list.map((e) => `
      <div class="lib-item${e.id === currentId ? ' current' : ''}" data-id="${esc(e.id)}">
        <button type="button" class="lib-thumb" data-lib="open" title="Open in the editor">${e.thumb ? `<img src="${esc(e.thumb)}" alt="" width="${THUMB_PX / 2}" height="${THUMB_PX / 2}">` : ''}</button>
        <div class="lib-meta">
          <div class="lib-title">${esc(e.name)}${e.id === currentId ? ' <span class="lib-badge">in editor</span>' : ''}${e.reference ? ' <span class="lib-badge" title="Includes a trace image">image</span>' : ''}</div>
          <div class="muted">${esc(specs(e.design))}</div>
          <div class="muted">Created ${esc(fmtDate(e.created))} · modified ${esc(fmtDate(e.modified))}</div>
          <div class="lib-actions">
            <button type="button" data-lib="open" class="primary">Open</button>
            <button type="button" data-lib="overwrite" title="Replace this entry with the design in the editor">Overwrite</button>
            <button type="button" data-lib="rename">Rename</button>
            <button type="button" data-lib="duplicate">Duplicate</button>
            <button type="button" data-lib="export" title="Download as a .spinner.json design file">Export</button>
            <button type="button" data-lib="delete" class="lib-del">Delete</button>
          </div>
        </div>
      </div>`).join('');
  }

  function render() {
    const cur = find(currentId);
    dlg.name.value = cur ? uniqueName(cur.name) : S.design.name || '';
    dlg.over.hidden = !cur;
    if (cur) dlg.over.textContent = `Update “${cur.name}”`;
    dlg.current.textContent = cur
      ? `Editor design is linked to “${cur.name}”${isDirty() ? ' · has unsaved changes' : ' · saved'}`
      : 'Editor design is not in the library yet.';
    const used = L.usage();
    dlg.usage.textContent = `${entries.length} design${entries.length === 1 ? '' : 's'} · ~${kb(used)} of ~5 MB browser storage`;
    renderList();
  }

  L.show = () => {
    if (window.Paint && Paint.active) { WS.emit('toast', 'Finish painting first: press Done or Cancel'); return; }
    loadStore(); // pick up changes from other tabs
    render();
    if (!dlg.el.open) dlg.el.showModal();
    dlg.name.select();
  };

  L.init = () => {
    loadStore();
    buildDialog();
    document.querySelectorAll('[data-lib-open]').forEach((b) => b.addEventListener('click', L.show));
    window.addEventListener('keydown', (ev) => {
      // Ctrl/Cmd+Shift+L opens the library
      if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === 'l') { ev.preventDefault(); L.show(); }
    });
  };

  window.Library = L;
  document.addEventListener('DOMContentLoaded', L.init);
})();
