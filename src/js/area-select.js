// area-select.js — fullscreen overlay for choosing a capture area.
// Draggable/resizable rect with 8 handles, rule-of-thirds guides, dimmed
// outside. Enter confirms (sends the rect in window CSS px == display DIP),
// Esc cancels. Runs as a plain (non-module) script.

(function () {
  const MIN = 48;
  const sel = document.getElementById('sel');
  const dims = document.getElementById('dims');
  const shades = {
    t: document.getElementById('shade-t'),
    b: document.getElementById('shade-b'),
    l: document.getElementById('shade-l'),
    r: document.getElementById('shade-r'),
  };

  const W = () => window.innerWidth;
  const H = () => window.innerHeight;

  // Initial rect: restore a previous (normalized) selection when re-editing,
  // else a centered box at ~60% of the display.
  let rect;
  const initial = window.motion && window.motion.areaInitial ? window.motion.areaInitial() : null;
  if (initial && initial.w > 0 && initial.h > 0) {
    rect = {
      x: Math.round(initial.x * W()),
      y: Math.round(initial.y * H()),
      w: Math.round(initial.w * W()),
      h: Math.round(initial.h * H()),
    };
  } else {
    const w = Math.round(W() * 0.6);
    const h = Math.round(H() * 0.6);
    rect = { x: Math.round((W() - w) / 2), y: Math.round((H() - h) / 2), w, h };
  }

  function clampRect() {
    rect.w = Math.max(MIN, Math.min(rect.w, W()));
    rect.h = Math.max(MIN, Math.min(rect.h, H()));
    rect.x = Math.max(0, Math.min(rect.x, W() - rect.w));
    rect.y = Math.max(0, Math.min(rect.y, H() - rect.h));
  }

  function render() {
    clampRect();
    sel.style.left = rect.x + 'px';
    sel.style.top = rect.y + 'px';
    sel.style.width = rect.w + 'px';
    sel.style.height = rect.h + 'px';
    dims.textContent = `${Math.round(rect.w)} × ${Math.round(rect.h)}`;
    // Keep the dims tag on-screen near the top edge.
    dims.style.top = rect.y < 40 ? '6px' : '-34px';

    shades.t.style.cssText += `;left:0;top:0;width:${W()}px;height:${rect.y}px;`;
    shades.b.style.cssText += `;left:0;top:${rect.y + rect.h}px;width:${W()}px;height:${H() - rect.y - rect.h}px;`;
    shades.l.style.cssText += `;left:0;top:${rect.y}px;width:${rect.x}px;height:${rect.h}px;`;
    shades.r.style.cssText += `;left:${rect.x + rect.w}px;top:${rect.y}px;width:${W() - rect.x - rect.w}px;height:${rect.h}px;`;
  }

  // ---- drag / resize ----
  let drag = null; // { mode, startX, startY, orig }

  sel.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.handle');
    drag = {
      mode: handle ? handle.dataset.h : 'move',
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...rect },
    };
    e.preventDefault();
  });

  // Click-drag on the empty (shade) region draws a fresh rectangle.
  document.body.addEventListener('pointerdown', (e) => {
    if (e.target === sel || sel.contains(e.target)) return;
    drag = {
      mode: 'draw',
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...rect },
    };
    rect = { x: e.clientX, y: e.clientY, w: MIN, h: MIN };
    render();
    e.preventDefault();
  });

  document.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const o = drag.orig;
    const m = drag.mode;

    if (m === 'move') {
      rect.x = o.x + dx;
      rect.y = o.y + dy;
    } else if (m === 'draw') {
      rect.x = Math.min(drag.startX, e.clientX);
      rect.y = Math.min(drag.startY, e.clientY);
      rect.w = Math.abs(e.clientX - drag.startX);
      rect.h = Math.abs(e.clientY - drag.startY);
    } else {
      if (m.includes('e')) rect.w = o.w + dx;
      if (m.includes('s')) rect.h = o.h + dy;
      if (m.includes('w')) {
        rect.w = Math.max(MIN, o.w - dx);
        rect.x = o.x + (o.w - rect.w);
      }
      if (m.includes('n')) {
        rect.h = Math.max(MIN, o.h - dy);
        rect.y = o.y + (o.h - rect.h);
      }
    }
    render();
  });

  document.addEventListener('pointerup', () => { drag = null; });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      window.motion.areaConfirm({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.round(rect.w),
        h: Math.round(rect.h),
      });
    } else if (e.key === 'Escape') {
      window.motion.areaCancel();
    } else if (e.key.startsWith('Arrow')) {
      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') rect.x -= step;
      if (e.key === 'ArrowRight') rect.x += step;
      if (e.key === 'ArrowUp') rect.y -= step;
      if (e.key === 'ArrowDown') rect.y += step;
      render();
      e.preventDefault();
    }
  });

  // Double-click inside the selection also confirms (mouse-only flow).
  sel.addEventListener('dblclick', () => {
    window.motion.areaConfirm({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.w),
      h: Math.round(rect.h),
    });
  });

  window.addEventListener('resize', render);
  render();
})();
