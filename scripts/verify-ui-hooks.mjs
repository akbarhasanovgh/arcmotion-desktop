// Cross-checks that every element ID / class referenced by the renderer JS
// still exists in the HTML markup, is created dynamically by JS, or is
// styled in CSS. Run: node scripts/verify-ui-hooks.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const src = join(root, 'src');

const read = (p) => readFileSync(p, 'utf8');
const jsFiles = readdirSync(join(src, 'js')).filter((f) => f.endsWith('.js'))
  .map((f) => join(src, 'js', f));
const htmlFiles = ['index.html', 'toolbar.html', 'area-select.html', 'countdown.html', 'license.html']
  .map((f) => join(src, f));
const js = jsFiles.map(read).join('\n');
const html = htmlFiles.map(read).join('\n');
const css = read(join(src, 'styles.css')) + html; // toolbar/overlays have inline <style>

// --- IDs the JS looks up ---
const idRefs = new Set();
for (const m of js.matchAll(/\$\(\s*['"]#([\w-]+)['"]/g)) idRefs.add(m[1]);
for (const m of js.matchAll(/getElementById\(\s*['"]([\w-]+)['"]/g)) idRefs.add(m[1]);
for (const m of js.matchAll(/querySelector(?:All)?\(\s*['"]#([\w-]+)['"]/g)) idRefs.add(m[1]);
for (const m of js.matchAll(/querySelector(?:All)?\(['"][^'"]*#([\w-]+)/g)) idRefs.add(m[1]);

// IDs present in markup or assigned dynamically in JS (el.id = '...').
const idDefs = new Set();
for (const m of html.matchAll(/id="([\w-]+)"/g)) idDefs.add(m[1]);
for (const m of js.matchAll(/\.id\s*=\s*['"]([\w-]+)['"]/g)) idDefs.add(m[1]);
for (const m of js.matchAll(/id="([\w-]+)"/g)) idDefs.add(m[1]); // innerHTML templates
// Dynamic pattern: `#bg-page-${page}` / `#view-${name}`
for (const p of ['wallpaper', 'gradient', 'color']) idDefs.has(`bg-page-${p}`) || idRefs.add(`bg-page-${p}`);
for (const v of ['home', 'recording', 'editor']) idRefs.add(`view-${v}`);

// --- Classes the JS toggles/queries ---
const classRefs = new Set();
for (const m of js.matchAll(/classList\.(?:add|remove|toggle|contains)\(\s*['"]([\w -]+)['"]/g)) {
  m[1].split(/\s+/).forEach((c) => classRefs.add(c));
}
for (const m of js.matchAll(/\.className\s*=\s*['"`]([\w -]+)/g)) {
  m[1].split(/\s+/).forEach((c) => classRefs.add(c));
}
for (const m of js.matchAll(/closest\(\s*['"]\.([\w-]+)['"]/g)) classRefs.add(m[1]);
for (const m of js.matchAll(/querySelector(?:All)?\(\s*['"][^'"]*\.([\w-]+)/g)) classRefs.add(m[1]);

// Classes defined in CSS (incl. inline styles) or HTML markup.
const classDefs = new Set();
for (const m of css.matchAll(/\.([A-Za-z_][\w-]*)/g)) classDefs.add(m[1]);
for (const m of html.matchAll(/class="([^"]+)"/g)) m[1].split(/\s+/).forEach((c) => classDefs.add(c));

let fail = 0;
for (const id of [...idRefs].sort()) {
  if (!idDefs.has(id)) { console.log(`MISSING ID: #${id}`); fail++; }
}
const cssOnlyOk = new Set(['toast-msg', 'check']); // unstyled-by-design hooks
classRefs.delete('');
for (const c of [...classRefs].sort()) {
  if (!classDefs.has(c) && !cssOnlyOk.has(c)) { console.log(`MISSING CLASS: .${c}`); fail++; }
}
console.log(fail === 0 ? 'OK: all JS-referenced IDs/classes are present.' : `${fail} problems.`);
process.exit(fail === 0 ? 0 : 1);
