/* Millimetres are the working unit everywhere; this adds the inch readouts beside them. */
(function () {
  const U = {};

  // Inches as text: more decimals for small sizes, so a 0.15 mm kerf doesn't round away.
  U.num = (mm) => {
    const v = mm / 25.4, a = Math.abs(v);
    return v === 0 ? '0' : v.toFixed(a < 0.1 ? 4 : a < 1 ? 3 : 2);
  };
  U.inch = (mm) => `${U.num(mm)} in`;

  // "400 mm (15.75 in)". d = fixed decimals for the mm part (default: up to 2).
  const mmNum = (v, d) => (d == null ? String(Math.round(v * 100) / 100) : v.toFixed(d));
  U.mm = (v, d) => `${mmNum(v, d)} mm (${U.inch(v)})`;
  U.size = (w, h, d) => `${mmNum(w, d)} × ${mmNum(h, d)} mm (${U.num(w)} × ${U.num(h)} in)`;

  // Number boxes marked data-mm get an inch note: the .in element right after the box if the page
  // has one (data-pre = text before the inches), otherwise one added underneath.
  // data-mm="/s" makes it a speed.
  function noteFor(el) {
    const next = el.nextElementSibling;
    if (next && next.classList.contains('in')) return next;
    const wrap = document.createElement('span');
    const note = document.createElement('span');
    wrap.className = 'mm-box';
    note.className = 'in';
    el.replaceWith(wrap);
    wrap.append(el, note);
    return note;
  }
  U.refresh = (root = document) => {
    root.querySelectorAll('input[data-mm]').forEach((el) => {
      const note = noteFor(el), v = parseFloat(el.value);
      note.textContent = (note.dataset.pre || '') + (isFinite(v) ? U.inch(v) + el.dataset.mm : '– in');
    });
  };

  // keep up with typing; code that writes to the boxes calls U.refresh itself
  document.addEventListener('input', () => U.refresh());
  document.addEventListener('change', () => U.refresh());
  document.addEventListener('DOMContentLoaded', () => U.refresh());

  window.Units = U;
})();
