// Dev sanity script: every element id referenced by renderer JS must exist
// in the HTML (or be created dynamically by exporter.js). Run: node tests/idcheck.mjs
import fs from 'node:fs';

const html = ['index.html', 'toolbar.html', 'area-select.html', 'countdown.html']
  .map((f) => fs.readFileSync(`src/${f}`, 'utf8'))
  .join('\n');
const dyn = fs.readFileSync('src/js/exporter.js', 'utf8');

const files = ['app.js', 'editor.js', 'exporter.js', 'toolbar.js', 'recorder.js', 'area-select.js', 'countdown.js'];
const missing = [];
for (const f of files) {
  const src = fs.readFileSync(`src/js/${f}`, 'utf8');
  const ids = new Set(
    [...src.matchAll(/(?:\$\(\s*['"`]#|querySelector\(\s*['"`]#|getElementById\(\s*['"`])([A-Za-z0-9_-]+)['"`]/g)]
      .map((m) => m[1])
  );
  for (const id of ids) {
    if (!html.includes(`id="${id}"`) && !dyn.includes(`id="${id}"`)) {
      missing.push(`${f}: #${id}`);
    }
  }
}
if (missing.length) {
  console.error('MISSING IDs:\n' + missing.join('\n'));
  process.exit(1);
}
console.log('ALL IDs OK');
