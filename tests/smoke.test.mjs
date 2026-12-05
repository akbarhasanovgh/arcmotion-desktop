// Smoke tests:
//  1. every DOM-free module import-loads cleanly (catches syntax/ref errors),
//  2. the ID/class cross-check scripts (tests/idcheck.mjs and
//     scripts/verify-ui-hooks.mjs, kept from earlier phases) pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('engine modules import without errors', async () => {
  // compositor.js builds its vector cursor Path2D shapes at module scope
  // (a browser canvas API); a no-op stub is enough for an import smoke test.
  if (typeof globalThis.Path2D === 'undefined') {
    globalThis.Path2D = class Path2D {
      moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {}
      arc() {} closePath() {} rect() {}
    };
  }
  for (const m of [
    '../src/js/engine/springs.js',
    '../src/js/engine/autozoom.js',
    '../src/js/engine/backgrounds.js',
    '../src/js/engine/segments.js',
    '../src/js/engine/history.js',
    '../src/js/engine/redactions.js',
    '../src/js/engine/keystrokes.js',
    '../src/js/engine/audiomaster.js',
    '../src/js/engine/clicksfx.js',
    '../src/js/engine/waveform.js',
    '../src/js/engine/audiopreview.js',
    '../src/js/engine/motionfx.js',
    '../src/js/engine/webcamstudio.js',
    '../src/js/engine/templates.js',
    '../src/js/engine/branding.js',
    '../src/js/engine/annotations.js',
    '../src/js/engine/chapters.js',
    '../src/js/engine/exportmath.js',
    '../src/js/engine/compositor.js',
    '../src/js/engine/capturehealth.js',
    '../src/js/recorder.js',
  ]) {
    const mod = await import(m);
    assert.ok(Object.keys(mod).length > 0, `${m} exports something`);
  }
});

test('idcheck: every element id referenced by JS exists in the markup', async () => {
  const { stdout } = await run(process.execPath, ['tests/idcheck.mjs'], { cwd: root });
  assert.match(stdout, /ALL IDs OK/);
});

test('verify-ui-hooks: every JS-referenced id/class exists in HTML/CSS', async () => {
  const { stdout } = await run(process.execPath, ['scripts/verify-ui-hooks.mjs'], { cwd: root });
  assert.match(stdout, /OK: all JS-referenced IDs\/classes are present\./);
});
