# ArcMotion — Building & sharing the Windows app

## Prerequisites
- Node 20+ (developed on Node 24) and `npm install` once in the repo root.

## Commands
| Command | What it does |
|---|---|
| `npm test` | Runs the full automated suite (must be green before shipping). |
| `npm run make-icon` | Regenerates `build/icon.ico` (only needed if you change the mark). |
| `npm run pack` | Fast unpacked build → `dist/win-unpacked/ArcMotion.exe` (for smoke-testing the packaged layout). |
| `npm run dist` | Full Windows build → NSIS installer + portable exe under `dist/`. |

## Output artifacts (`npm run dist`)
- `dist/ArcMotion-Setup-1.0.2.exe` — NSIS installer: per-user (no admin needed),
  lets the user change the install directory, creates desktop + start-menu shortcuts.
- `dist/ArcMotion-Portable-1.0.2.exe` — single-file portable build, no install.

Share either file directly. The ffmpeg encoder is bundled (unpacked from the asar
archive automatically via `asarUnpack`), so MP4/WebM export works out of the box on
machines without ffmpeg. The optional `uiohook-napi` click hook is not bundled; the
app falls back to dwell-based auto-zoom.

## Code signing (optional but recommended)
Builds are **unsigned by default**. Unsigned executables trigger the Windows
SmartScreen warning ("Windows protected your PC") on first run — users must click
*More info → Run anyway*. Signing with a paid code-signing certificate (OV, or EV for
instant reputation) removes this friction.

To sign, set the standard electron-builder environment variables before `npm run dist`:

```powershell
$env:CSC_LINK = "C:\path\to\certificate.pfx"   # or a base64 data: URL
$env:CSC_KEY_PASSWORD = "your-pfx-password"
npm run dist
```

Alternatively configure `win.certificateFile` / `win.certificateSubjectName` in the
`build` block of `package.json`. No config changes are needed to stay unsigned.
