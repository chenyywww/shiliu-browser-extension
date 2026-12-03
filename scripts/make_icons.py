"""Generate the extension icons (Python standard library only).

A blue rounded square with a white down-arrow over a tray, matching the
download button drawn on videos. Run: python scripts/make_icons.py
"""
from pathlib import Path
import struct
import zlib

OUT = Path(__file__).resolve().parents[1] / "extension" / "icons"
SIZES = (16, 32, 48, 128)
SAMPLES = 4  # supersampling per axis, for smooth edges
TOP, BOTTOM = (0x3B, 0x6C, 0xF0), (0x23, 0x49, 0xB8)


def in_rounded_square(x, y, radius=0.22):
    dx = max(radius - x, 0, x - (1 - radius))
    dy = max(radius - y, 0, y - (1 - radius))
    return dx * dx + dy * dy <= radius * radius


def segment_distance(px, py, ax, ay, bx, by):
    vx, vy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)))
    cx, cy = ax + t * vx, ay + t * vy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def in_triangle(px, py, a, b, c):
    def side(p1, p2):
        return (px - p2[0]) * (p1[1] - p2[1]) - (p1[0] - p2[0]) * (py - p2[1])
    d1, d2, d3 = side(a, b), side(b, c), side(c, a)
    return not ((d1 < 0 or d2 < 0 or d3 < 0) and (d1 > 0 or d2 > 0 or d3 > 0))


def in_glyph(x, y, stroke):
    # Arrow: stem and head.
    if segment_distance(x, y, 0.5, 0.20, 0.5, 0.50) <= stroke / 2:
        return True
    if in_triangle(x, y, (0.28, 0.45), (0.72, 0.45), (0.5, 0.67)):
        return True
    # Tray: a U under the arrow.
    tray = ((0.23, 0.60), (0.23, 0.78), (0.77, 0.78), (0.77, 0.60))
    return any(segment_distance(x, y, *tray[i], *tray[i + 1]) <= stroke / 2 for i in range(3))


def render(size):
    # Thicker strokes at small sizes so the glyph survives at 16 px.
    stroke = 0.15 if size <= 16 else 0.12 if size <= 32 else 0.10
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter type: none
        for px in range(size):
            cover = glyph = 0
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    x = (px + (sx + 0.5) / SAMPLES) / size
                    y = (py + (sy + 0.5) / SAMPLES) / size
                    if in_rounded_square(x, y):
                        cover += 1
                        if in_glyph(x, y, stroke):
                            glyph += 1
            total = SAMPLES * SAMPLES
            t = py / max(1, size - 1)
            base = [round(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3)]
            mix = glyph / cover if cover else 0
            color = [round(c + (255 - c) * mix) for c in base]
            row += bytes(color + [round(255 * cover / total)])
        rows.append(bytes(row))
    return png(size, b"".join(rows))


def png(size, raw):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        (OUT / f"icon{size}.png").write_bytes(render(size))
        print(f"icons/icon{size}.png")


if __name__ == "__main__":
    main()
