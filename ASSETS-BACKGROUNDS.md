# ArcMotion — Bundled Image Backgrounds + Animated Backgrounds

Runs AFTER Phase 5, BEFORE the Design-DNA refresh. Adds shippable image wallpapers and
animated-background support to the background system. No new npm deps. Preserve the
deterministic compositor contract (preview === export at full scale).

## A. Bundle the provided images as selectable wallpapers

Source files (user-provided, already saved) live in:
`C:\Users\user\.cursor\projects\c-Users-user-Documents-jjj\assets\` (12 PNGs, the
`image-*.png` set just added).

Steps:
1. Create `src/assets/backgrounds/` in the app and COPY the image files there with clean,
   human-readable kebab-case names based on their look, e.g.:
   - abstract/gradient wallpapers → `raycast-coral.png`, `dusk-blue.png`, `prism-glow.png`,
     `obsidian-flare.png`, `peach-soft.png`, `noise-spectrum.png`
   - macOS-style → `bigsur-sunset.png`, `monterey-wave.png`
   - scenery → `green-hills.png`
   - illustrated/animation-frame stills → `illus-hands.png`, `illus-sleeper.png`,
     `illus-melt.png`
   (Inspect each image to name it sensibly; the above are examples.)
2. Register them in `engine/backgrounds.js` as an **image-wallpaper** preset category
   (distinct from the procedural gradient presets). Each entry: `{ id, name, category:'photo',
   src: 'assets/backgrounds/<file>.png' }`. Load lazily via an `Image`/`ImageBitmap` cache;
   the painter draws cover-fit (object-fit: cover) into the target canvas at any resolution,
   with the existing `bgBlur` honored.
3. Surface them in the editor Background panel under the Wallpaper tab as a new
   category chip (e.g. "Photos" / "Featured") alongside macOS / Vivid. Swatches show a small
   thumbnail (downscaled draw of the loaded image), selected = accent ring.
4. Determinism: image backgrounds must render identically in preview and export — ensure the
   image is fully decoded (`await img.decode()` / ImageBitmap) before an export frame is drawn;
   the exporter must preload all needed background images before starting.

LICENSING NOTE (surface to the user, do not block): several provided images resemble
copyrighted wallpapers (macOS/Raycast/Windows). They are bundled as-is per user request for
personal use; for public distribution these should be replaced with original or
appropriately-licensed art. Keep them in a clearly-labeled folder so they're easy to swap.

## B. Animated backgrounds (new background type)

Add an **Animated** background type so the video can sit on a moving backdrop.
1. Two sources of animation:
   - **Procedural animated gradients** (preferred, zero assets, fully deterministic): extend
     the gradient/mesh painters to accept the current time `tMs` and slowly drift color-stop
     positions / blob centers via sin/cos of tMs. Add ~4 presets (e.g. "Aurora Drift",
     "Ember Flow", "Ocean Breathe", "Prism Slow"). Because they're a pure function of tMs,
     preview === export automatically.
   - **Looping video/GIF backgrounds** (optional): support `settings.bgVideo` (a user-picked
     mp4/webm). In preview, draw from a hidden looping `<video>`; in EXPORT, the frame-by-frame
     exporter (Phase 5) must sample the background video at the correct looped timestamp for
     each output frame so it stays deterministic. If Phase 5 kept a real-time export path,
     gate video-backgrounds to the frame-by-frame path only. GIF: decode is non-trivial without
     deps — SKIP GIF unless trivial; document it.
   Note: the provided still PNGs are static; "animated" applies to the procedural presets and
   any user-supplied video, not the bundled stills.
2. Editor: add the Animated category with its presets + a "Use video file…" picker. Keep it
   OFF by default (static backgrounds remain the default for performance).
3. Performance: animated backgrounds honor the Phase 5 preview render-scale so weak PCs stay
   smooth while editing.

## C. Verification
- `node --check` all touched JS; confirm images copied and paths resolve from the renderer
  (CSP/file access — they're local files under src/, loaded via relative URL).
- Launch `npm start` and `npm start -- --editor` with --enable-logging: zero renderer console
  errors; background swatches render; selecting an image/animated bg updates the preview.
- Confirm the exporter preloads image/video backgrounds so exported frames aren't blank.
- Report: files added/changed, the final preset list (names), determinism approach for
  animated/video backgrounds, and the licensing note echoed to the user.
