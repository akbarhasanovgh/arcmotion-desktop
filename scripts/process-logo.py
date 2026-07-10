"""Process ArcMotion source logo: remove black background, emit PNG/ICO assets."""
from __future__ import annotations

import collections
import struct
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SRC = Path(
    r"C:\Users\user\AppData\Roaming\Cursor\User\workspaceStorage"
    r"\empty-window\images\image-77e34754-f21b-4ed1-b74c-651e6619a23b.png"
)
WEBSITE = ROOT / "website"


def is_bg(r: int, g: int, b: int, threshold: int = 28) -> bool:
    return r <= threshold and g <= threshold and b <= threshold


def flood_remove_bg(im: Image.Image, threshold: int = 28) -> Image.Image:
    """Make edge-connected near-black pixels transparent; keep internal blacks."""
    im = im.convert("RGBA")
    w, h = im.size
    px = im.load()
    visited = [[False] * w for _ in range(h)]
    q: collections.deque[tuple[int, int]] = collections.deque()

    for x in range(w):
        for y in (0, h - 1):
            r, g, b, a = px[x, y]
            if a > 0 and is_bg(r, g, b, threshold):
                q.append((x, y))
                visited[y][x] = True
    for y in range(h):
        for x in (0, w - 1):
            if visited[y][x]:
                continue
            r, g, b, a = px[x, y]
            if a > 0 and is_bg(r, g, b, threshold):
                q.append((x, y))
                visited[y][x] = True

    while q:
        x, y = q.popleft()
        px[x, y] = (0, 0, 0, 0)
        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if nx < 0 or ny < 0 or nx >= w or ny >= h or visited[ny][nx]:
                continue
            r, g, b, a = px[nx, ny]
            if a > 0 and is_bg(r, g, b, threshold):
                visited[ny][nx] = True
                q.append((nx, ny))
    return im


def trim_transparent(im: Image.Image, pad: int = 8) -> Image.Image:
    bbox = im.getbbox()
    if not bbox:
        return im
    l, t, r, b = bbox
    l = max(0, l - pad)
    t = max(0, t - pad)
    r = min(im.width, r + pad)
    b = min(im.height, b + pad)
    return im.crop((l, t, r, b))


def invert_opaque(im: Image.Image) -> Image.Image:
    """Light-bg variant: invert RGB of opaque pixels (exact mark, swapped tones)."""
    out = im.copy()
    px = out.load()
    for y in range(out.height):
        for x in range(out.width):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            # Soft invert preserving anti-aliased edges via alpha
            px[x, y] = (255 - r, 255 - g, 255 - b, a)
    return out


def fit_mark(mark: Image.Image, size: int, margin_ratio: float = 0.12) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    inner = max(1, int(size * (1 - 2 * margin_ratio)))
    scaled = mark.copy()
    scaled.thumbnail((inner, inner), Image.Resampling.LANCZOS)
    x = (size - scaled.width) // 2
    y = (size - scaled.height) // 2
    canvas.paste(scaled, (x, y), scaled)
    return canvas


def app_tile(mark: Image.Image, size: int) -> Image.Image:
    """White mark on dark rounded square — Windows taskbar / installer icon."""
    bg = (28, 28, 30, 255)
    edge = (58, 58, 62, 255)
    tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(tile)
    rad = max(2, int(size * 0.22))
    inset = max(1, size // 32)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=rad, fill=edge)
    draw.rounded_rectangle(
        (inset, inset, size - 1 - inset, size - 1 - inset),
        radius=max(1, rad - inset),
        fill=bg,
    )
    mark_layer = fit_mark(mark, size, margin_ratio=0.16)
    tile = Image.alpha_composite(tile, mark_layer)
    return tile


def png_bytes(im: Image.Image) -> bytes:
    import io

    buf = io.BytesIO()
    im.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def write_ico(path: Path, images: list[Image.Image]) -> None:
    """ICO with PNG-compressed entries (Vista+)."""
    entries = []
    blobs = []
    offset = 6 + 16 * len(images)
    for im in images:
        data = png_bytes(im.convert("RGBA"))
        size = im.width
        e = bytearray(16)
        e[0] = 0 if size >= 256 else size
        e[1] = 0 if size >= 256 else size
        e[2] = 0
        e[3] = 0
        struct.pack_into("<HHII", e, 4, 1, 32, len(data), offset)
        entries.append(bytes(e))
        blobs.append(data)
        offset += len(data)
    header = struct.pack("<HHH", 0, 1, len(images))
    path.write_bytes(header + b"".join(entries) + b"".join(blobs))


def save(im: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, format="PNG", optimize=True)
    print(f"wrote {path} ({path.stat().st_size} bytes, {im.size[0]}x{im.size[1]})")


def main() -> None:
    if not SRC.exists():
        raise SystemExit(f"source logo missing: {SRC}")

    raw = Image.open(SRC)
    print(f"source {SRC} size={raw.size}")
    logo = trim_transparent(flood_remove_bg(raw))
    logo_dark = invert_opaque(logo)

    # Desktop assets
    save(logo, ROOT / "build" / "logo.png")
    save(logo, ROOT / "src" / "assets" / "logo.png")
    save(logo_dark, ROOT / "src" / "assets" / "logo-dark.png")

    # Website assets
    save(logo, WEBSITE / "public" / "logo.png")
    save(logo_dark, WEBSITE / "public" / "logo-dark.png")
    # OG / social: 1200×630 with exact mark centered on dark field (no stretch)
    og = Image.new("RGBA", (1200, 630), (28, 28, 30, 255))
    mark1200 = fit_mark(logo, 420, margin_ratio=0.08)
    og.paste(mark1200, ((1200 - 420) // 2, (630 - 420) // 2), mark1200)
    save(og, WEBSITE / "public" / "og-image.png")
    # Apple-touch: opaque dark tile with exact white mark
    save(app_tile(logo, 180), WEBSITE / "public" / "apple-touch-icon.png")

    sizes = [16, 24, 32, 48, 64, 128, 256]
    ico_imgs = [app_tile(logo, s) for s in sizes]
    ico_path = ROOT / "build" / "icon.ico"
    write_ico(ico_path, ico_imgs)
    print(f"wrote {ico_path} ({ico_path.stat().st_size} bytes)")

    fav_sizes = [16, 32, 48]
    write_ico(WEBSITE / "public" / "favicon.ico", [app_tile(logo, s) for s in fav_sizes])
    print(f"wrote {WEBSITE / 'public' / 'favicon.ico'}")

    # Also export a plain transparent favicon PNG for modern browsers
    save(fit_mark(logo_dark, 32, 0.08), WEBSITE / "public" / "favicon-32.png")


if __name__ == "__main__":
    main()
