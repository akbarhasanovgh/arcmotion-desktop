# ArcMotion — Design DNA Refresh (Apple/Notion-clean, de-AI-ified)

Derived from Screen Studio / Motion reference screenshots. Goal: make the UI look like a
real, restrained, native-feeling pro app — NOT "AI slop". This is a VISUAL/CSS + light-markup
refactor only. Do not change app logic, IPC, IDs/classes JS depends on, or the deterministic
compositor. Read the CURRENT src/styles.css, src/index.html, and src/js/editor.js first —
the code is post-Phase-3; trust actual files.

## Core principles (the DNA)

1. **No gradients in chrome.** Remove gradient fills from panels, buttons, sliders, headers,
   playhead, timeline tracks. Gradients are allowed ONLY as: (a) user-selectable video
   BACKGROUND wallpapers in the compositor (that's content, not UI), and (b) nothing else.
   The single primary action button (Export) may be a solid accent color, not a gradient.
2. **Flat, calm surfaces.** Solid panels. One elevated surface color, one border color.
   Depth comes from a single subtle border + a very soft shadow, not glows or blur stacks.
   Drop the glassmorphism/backdrop-blur from the Phase-1 polish pass — replace with solid.
3. **Restrained palette** (Notion/Apple neutral, dark theme):
   - App bg `#1c1c1e` (or `#191919` Notion-dark). Panel/surface `#242426`. Elevated `#2c2c2e`.
   - Border `rgba(255,255,255,0.09)`; hairline dividers `rgba(255,255,255,0.06)`.
   - Text primary `#f2f2f5`, secondary `#a1a1a6`, tertiary `#6e6e73`.
   - Accent: ONE solid brand color — Apple-blue `#0a84ff` (or Motion violet `#7c5cff` if we
     want to keep brand). Use accent sparingly: primary button, active tab underline,
     selected control ring, slider fill. Never as large fills.
   - Semantic: record red `#ff453a`, success `#30d158`.
4. **Typography.** System stack: `-apple-system, "SF Pro Text", "Segoe UI", Inter, system-ui`.
   Sizes: 11/12/13/15/20. Weights 400/500/590. Tight but not cramped. Section labels are
   small, medium-weight, secondary-color, NOT uppercase-tracked (avoid the "dashboard" look);
   sentence case like Notion.
5. **Spacing & shape.** 8px grid. Panel padding 16px. Controls 28–32px tall. Corner radius:
   6px controls, 8px panels/cards, 10px modals. Consistent — no 14px-everywhere blobs.
6. **Icons.** Thin 1.5px stroke line icons (inline SVG), monochrome (currentColor), sized 16.
   Match the reference's quiet monochrome icon rail. No emoji in the chrome.
7. **Motion.** Subtle: 120–160ms ease-out on hover/opacity/background. NO scale-bounce on
   buttons, no pulsing glows (except the recording indicator). Selection = instant border/ring.

## Layout to match references (editor)

- **Left icon rail** (thin, ~52px): monochrome tool icons — Background, Cursor, Zoom,
  Camera, Captions, Audio, Share/Export settings. Active icon = accent, filled subtly.
  (Reference screenshot 3 shows this right-side rail; put ours consistently on ONE side.)
- **Settings panel** beside the rail: white-on-dark, flat cards, hairline dividers between
  rows. Segmented control for Background type (Wallpaper/Gradient/Color/Image) — pill segmented
  like macOS, solid selected segment (accent-tinted, not gradient). Wallpaper grid = rounded
  thumbnails, selected = 2px accent ring. Sliders = thin track, solid accent fill, small
  round knob with hairline border (no glow).
- **Top bar**: left avatar/app mark + "Preview mode"/project subtitle; center = project name
  chip (monospace filename ok, like `2028-07-06 …motion`); right = undo/redo, panel toggles,
  a plain "Save", and the ONE solid-accent "Export" button. Flat, 48px, hairline bottom border.
- **Preview area**: neutral dark stage, generous padding, video card centered.
- **Transport bar**: centered controls, monochrome icons, time readouts in tabular-nums,
  a thin scrubber, speed control, scissors/crop on the sides — all flat.
- **Timeline**: this is the ONE place the references use color: the Clip track is a solid
  calm green (`#3f9e5a`-ish) with a waveform, the Zoom track a solid indigo/violet bar —
  BOTH solid fills, rounded 8px, with quiet labels ("Clip 7s ·1×", "Zoom 2× · Auto"), NOT
  gradients. Ruler ticks are hairlines with small secondary-color second labels. Playhead =
  1px accent line with a small solid cap, no gradient/glow. Trim handles = solid accent grips
  at clip ends (see screenshot 3's yellow end-grips — use accent, tasteful).

## Home / classic view (if still reachable via --editor)
- Keep it clean and flat too: quiet source cards, hairline borders, one solid CTA. Remove the
  animated gradient CTA and grain from the polish pass.

## Explicit removals (de-slop)
- Remove: gradient buttons, glow shadows, glassmorphism blur panels, uppercase letter-spaced
  micro-labels, big rounded 14px everything, animated gradient CTA, grain overlay,
  press-scale bounce. Replace each with the flat equivalent above.

## Constraints
- CSS-first. Only touch markup to add the icon rail / segmented controls / restructure the top
  bar if needed — preserve every element ID/class that JS reads (grep editor.js, app.js,
  exporter.js, toolbar.js if present). Update mini-canvas swatch rendering only if colors change.
- Keep dark theme only (no light mode needed now).
- Verify: `npm start` launches clean, zero console errors, all controls still function.
- The compositor's VIDEO backgrounds (wallpaper gradients) stay colorful — that's the product.
  Only the surrounding INTERFACE goes flat/neutral.
