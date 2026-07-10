// Unit tests for the backgrounds registry. Photographic wallpapers paint a
// placeholder in Node (no Image); solids / custom paths stay deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKGROUNDS,
  WALLPAPER_ASSETS,
  WALLPAPER_BACKGROUNDS,
  WALLPAPER_CATEGORIES,
  ANIMATED_BACKGROUNDS,
  DEFAULT_BACKGROUND_ID,
  paintBackground,
  paintCustomGradient,
  bgVideoLoopMs,
  CUSTOM_GRADIENT_ID,
  CUSTOM_COLOR_ID,
} from '../src/js/engine/backgrounds.js';

/** Minimal 2D-context stub that serializes every op into `ops`. */
function recordingCtx() {
  const ops = [];
  const gradient = (kind, args) => {
    const stops = [];
    ops.push([kind, ...args.map((n) => +n.toFixed(4))]);
    return {
      addColorStop(pos, color) {
        stops.push([pos, color]);
        ops.push(['stop', +pos.toFixed(4), color]);
      },
    };
  };
  return {
    ops,
    fillStyle: null,
    filter: 'none',
    createLinearGradient: (...a) => gradient('lin', a),
    createRadialGradient: (...a) => gradient('rad', a),
    fillRect(...a) {
      const fill = typeof this.fillStyle === 'string' ? this.fillStyle : '<gradient>';
      ops.push(['fill', fill, ...a]);
    },
    drawImage(...a) { ops.push(['img', ...a.slice(1)]); },
    save() { ops.push(['save']); },
    restore() { ops.push(['restore']); },
  };
}

test('registry: every preset has a unique id, a name and a painter', () => {
  const ids = new Set();
  for (const bg of BACKGROUNDS) {
    assert.ok(bg.id && typeof bg.id === 'string', 'id present');
    assert.ok(!ids.has(bg.id), `duplicate id ${bg.id}`);
    ids.add(bg.id);
    assert.ok(bg.name, `${bg.id} has a name`);
    assert.equal(typeof bg.paint, 'function', `${bg.id} paint is a function`);
    assert.ok(
      ['nature', 'space', 'art', 'solid'].includes(bg.category),
      `${bg.id} category ${bg.category}`
    );
  }
});

test('photographic wallpapers imported; macos/vivid/animated gone', () => {
  assert.equal(WALLPAPER_ASSETS.length, 56);
  assert.equal(WALLPAPER_BACKGROUNDS.length, 56);
  assert.equal(ANIMATED_BACKGROUNDS.length, 0);
  assert.ok(WALLPAPER_CATEGORIES.some((c) => c.id === 'all'));
  assert.ok(WALLPAPER_CATEGORIES.every((c) => !['macos', 'vivid', 'image', 'animated'].includes(c.id)));
  const by = (c) => WALLPAPER_BACKGROUNDS.filter((b) => b.category === c).length;
  assert.ok(by('nature') >= 1);
  assert.ok(by('space') >= 1);
  assert.ok(by('art') >= 1);
  assert.ok(DEFAULT_BACKGROUND_ID);
  assert.ok(BACKGROUNDS.some((b) => b.id === DEFAULT_BACKGROUND_ID));
  // No legacy procedural categories
  assert.equal(BACKGROUNDS.filter((b) => b.category === 'macos').length, 0);
  assert.equal(BACKGROUNDS.filter((b) => b.category === 'vivid').length, 0);
  assert.equal(BACKGROUNDS.filter((b) => b.category === 'animated').length, 0);
});

test('every preset id resolves through paintBackground without throwing', () => {
  for (const bg of BACKGROUNDS) {
    const ctx = recordingCtx();
    paintBackground(ctx, 1920, 1080, { backgroundId: bg.id }, 500);
    assert.ok(ctx.ops.length > 0, `${bg.id} painted something`);
  }
});

test('unknown backgroundId falls back to the first preset', () => {
  const a = recordingCtx();
  paintBackground(a, 1920, 1080, { backgroundId: 'no-such-preset' }, 0);
  const b = recordingCtx();
  paintBackground(b, 1920, 1080, { backgroundId: BACKGROUNDS[0].id }, 0);
  assert.equal(JSON.stringify(a.ops), JSON.stringify(b.ops));
});

test('solid painters are deterministic (same t → same ops)', () => {
  for (const bg of BACKGROUNDS.filter((b) => b.category === 'solid')) {
    const a = recordingCtx();
    const b = recordingCtx();
    bg.paint(a, 1920, 1080, 1234);
    bg.paint(b, 1920, 1080, 1234);
    assert.equal(JSON.stringify(a.ops), JSON.stringify(b.ops), `${bg.id} not deterministic`);
  }
});

test('custom gradient / custom color paths paint deterministically', () => {
  const g = recordingCtx();
  paintBackground(g, 800, 450, {
    backgroundId: CUSTOM_GRADIENT_ID,
    bgGradient: { c1: '#ff0000', c2: '#0000ff', angle: 90 },
  });
  assert.ok(JSON.stringify(g.ops).includes('#ff0000'));

  const c = recordingCtx();
  paintBackground(c, 800, 450, { backgroundId: CUSTOM_COLOR_ID, bgColor: '#123456' });
  assert.deepEqual(c.ops, [['fill', '#123456', 0, 0, 800, 450]]);

  const d = recordingCtx();
  paintCustomGradient(d, 800, 450, null);
  assert.ok(d.ops.length > 0);
});

test('bgVideoLoopMs: wraps, stays inside the file, guards bad durations', () => {
  assert.equal(bgVideoLoopMs(4000, 0), 0);
  assert.equal(bgVideoLoopMs(4000, 1500), 1500);
  assert.equal(bgVideoLoopMs(4000, 4000), 0);
  assert.equal(bgVideoLoopMs(4000, 4001), 1);
  assert.equal(bgVideoLoopMs(4000, 3999.5), 3999);
  assert.equal(bgVideoLoopMs(4000, 12_345), 345);
  assert.equal(bgVideoLoopMs(4000, -100), 3900);
  assert.equal(bgVideoLoopMs(0, 500), 0);
  assert.equal(bgVideoLoopMs(-5, 500), 0);
  assert.equal(bgVideoLoopMs(NaN, 500), 0);
  assert.equal(bgVideoLoopMs(Infinity, 500), 0);
});
