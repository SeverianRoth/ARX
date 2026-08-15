#!/usr/bin/env python3
"""Generate the ARX vector masters, PNG exports, preview, and Windows ICO."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parent
PNG_DIR = ROOT / "png"
TRANSPARENT_PNG_DIR = PNG_DIR / "transparent"

VIEWBOX = 1024.0

# The original raster was fitted to a fourfold-symmetric cubic outline. Keeping
# these as named geometry parameters makes later optical adjustments controlled
# and reproducible.
CONTROL_OFFSET = 9.60
CONTROL_DEPTH = 357.77

BACKGROUND = "#0A0A0B"
FOREGROUND = "#FFFFFF"

APP_PLATE_INSET = 16.0
APP_PLATE_RADIUS = 224.0
APP_MARK_INSET = 196.0
# Six-percent clear space prevents the sharp tips from touching the raster
# canvas after antialiasing, including at the 16 px export.
TRANSPARENT_MARK_INSET = 64.0

PNG_SIZES = (16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024)
ICO_SIZES = (16, 20, 24, 32, 40, 48, 64, 128, 256)


def mark_path() -> str:
    """Return the canonical four-curve SVG path."""
    near = VIEWBOX / 2 - CONTROL_OFFSET
    far = VIEWBOX / 2 + CONTROL_OFFSET
    inverse_depth = VIEWBOX - CONTROL_DEPTH

    return (
        f"M 0 0 "
        f"C {near:.2f} {CONTROL_DEPTH:.2f}, "
        f"{far:.2f} {CONTROL_DEPTH:.2f}, {VIEWBOX:.0f} 0 "
        f"C {inverse_depth:.2f} {near:.2f}, "
        f"{inverse_depth:.2f} {far:.2f}, {VIEWBOX:.0f} {VIEWBOX:.0f} "
        f"C {far:.2f} {inverse_depth:.2f}, "
        f"{near:.2f} {inverse_depth:.2f}, 0 {VIEWBOX:.0f} "
        f"C {CONTROL_DEPTH:.2f} {far:.2f}, "
        f"{CONTROL_DEPTH:.2f} {near:.2f}, 0 0 Z"
    )


def write_svg(filename: str, fill: str) -> None:
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <title>ARX mark</title>
  <path fill="{fill}" d="{mark_path()}"/>
</svg>
"""
    (ROOT / filename).write_text(svg, encoding="utf-8", newline="\n")


def write_app_icon_svg() -> None:
    scale = (VIEWBOX - 2 * APP_MARK_INSET) / VIEWBOX
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <title>ARX app icon</title>
  <rect
    x="{APP_PLATE_INSET:.0f}"
    y="{APP_PLATE_INSET:.0f}"
    width="{VIEWBOX - 2 * APP_PLATE_INSET:.0f}"
    height="{VIEWBOX - 2 * APP_PLATE_INSET:.0f}"
    rx="{APP_PLATE_RADIUS:.0f}"
    fill="{BACKGROUND}"
  />
  <path
    fill="{FOREGROUND}"
    transform="translate({APP_MARK_INSET:.0f} {APP_MARK_INSET:.0f}) scale({scale:.8f})"
    d="{mark_path()}"
  />
</svg>
"""
    (ROOT / "arx-app-icon.svg").write_text(svg, encoding="utf-8", newline="\n")


def cubic(
    p0: tuple[float, float],
    p1: tuple[float, float],
    p2: tuple[float, float],
    p3: tuple[float, float],
    steps: int = 192,
) -> list[tuple[float, float]]:
    points: list[tuple[float, float]] = []
    for index in range(steps):
        t = index / steps
        omt = 1.0 - t
        x = (
            omt**3 * p0[0]
            + 3 * omt**2 * t * p1[0]
            + 3 * omt * t**2 * p2[0]
            + t**3 * p3[0]
        )
        y = (
            omt**3 * p0[1]
            + 3 * omt**2 * t * p1[1]
            + 3 * omt * t**2 * p2[1]
            + t**3 * p3[1]
        )
        points.append((x, y))
    return points


def mark_polygon() -> list[tuple[float, float]]:
    near = VIEWBOX / 2 - CONTROL_OFFSET
    far = VIEWBOX / 2 + CONTROL_OFFSET
    inverse_depth = VIEWBOX - CONTROL_DEPTH

    top_left = (0.0, 0.0)
    top_right = (VIEWBOX, 0.0)
    bottom_right = (VIEWBOX, VIEWBOX)
    bottom_left = (0.0, VIEWBOX)

    points: list[tuple[float, float]] = []
    points.extend(
        cubic(
            top_left,
            (near, CONTROL_DEPTH),
            (far, CONTROL_DEPTH),
            top_right,
        )
    )
    points.extend(
        cubic(
            top_right,
            (inverse_depth, near),
            (inverse_depth, far),
            bottom_right,
        )
    )
    points.extend(
        cubic(
            bottom_right,
            (far, inverse_depth),
            (near, inverse_depth),
            bottom_left,
        )
    )
    points.extend(
        cubic(
            bottom_left,
            (CONTROL_DEPTH, far),
            (CONTROL_DEPTH, near),
            top_left,
        )
    )
    return points


def rgba(hex_color: str) -> tuple[int, int, int, int]:
    value = hex_color.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4)) + (255,)


def render_master(size: int = 4096) -> Image.Image:
    scale = size / VIEWBOX
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    plate = tuple(round(value * scale) for value in (
        APP_PLATE_INSET,
        APP_PLATE_INSET,
        VIEWBOX - APP_PLATE_INSET,
        VIEWBOX - APP_PLATE_INSET,
    ))
    draw.rounded_rectangle(
        plate,
        radius=round(APP_PLATE_RADIUS * scale),
        fill=rgba(BACKGROUND),
    )

    mark_scale = (VIEWBOX - 2 * APP_MARK_INSET) / VIEWBOX
    transformed = [
        (
            (APP_MARK_INSET + x * mark_scale) * scale,
            (APP_MARK_INSET + y * mark_scale) * scale,
        )
        for x, y in mark_polygon()
    ]
    draw.polygon(transformed, fill=rgba(FOREGROUND))
    return image


def render_transparent_mark(fill: str, size: int = 4096) -> Image.Image:
    scale = size / VIEWBOX
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    mark_scale = (VIEWBOX - 2 * TRANSPARENT_MARK_INSET) / VIEWBOX
    transformed = [
        (
            (TRANSPARENT_MARK_INSET + x * mark_scale) * scale,
            (TRANSPARENT_MARK_INSET + y * mark_scale) * scale,
        )
        for x, y in mark_polygon()
    ]
    draw.polygon(transformed, fill=rgba(fill))
    return image


def export_pngs(master: Image.Image) -> dict[int, Image.Image]:
    PNG_DIR.mkdir(parents=True, exist_ok=True)
    rendered: dict[int, Image.Image] = {}
    for size in PNG_SIZES:
        icon = master.resize((size, size), Image.Resampling.LANCZOS)
        icon.save(PNG_DIR / f"arx-{size}.png", optimize=True)
        rendered[size] = icon
    return rendered


def export_transparent_pngs() -> dict[str, Image.Image]:
    TRANSPARENT_PNG_DIR.mkdir(parents=True, exist_ok=True)
    variants = {
        "white": render_transparent_mark(FOREGROUND),
        "black": render_transparent_mark("#000000"),
    }
    for variant, master in variants.items():
        for size in PNG_SIZES:
            mark = master.resize((size, size), Image.Resampling.LANCZOS)
            alpha = mark.getchannel("A").point(lambda value: 0 if value < 4 else value)
            mark.putalpha(alpha)
            mark.save(
                TRANSPARENT_PNG_DIR / f"arx-mark-{variant}-{size}.png",
                optimize=True,
            )
    return variants


def export_ico(master: Image.Image) -> None:
    master.save(
        ROOT / "arx.ico",
        format="ICO",
        sizes=[(size, size) for size in ICO_SIZES],
        bitmap_format="png",
    )


def export_preview(rendered: dict[int, Image.Image]) -> None:
    canvas = Image.new("RGB", (1200, 720), (238, 238, 236))
    draw = ImageDraw.Draw(canvas)

    large = rendered[512]
    canvas.paste(large, (64, 64), large)
    draw.text((64, 594), "512 px", fill=(30, 30, 32))

    large_samples = (
        (256, 640, 64),
        (128, 640, 382),
    )
    for size, x, y in large_samples:
        icon = rendered[size]
        canvas.paste(icon, (x, y), icon)
        draw.text((x + size + 18, y + size // 2 - 6), f"{size} px", fill=(30, 30, 32))

    small_samples = (
        (64, 640),
        (48, 738),
        (40, 820),
        (32, 894),
        (24, 960),
        (20, 1018),
        (16, 1072),
    )
    baseline = 570
    for size, x in small_samples:
        icon = rendered[size]
        y = baseline + (64 - size)
        canvas.paste(icon, (x, y), icon)
        draw.text((x, baseline + 76), f"{size}", fill=(30, 30, 32))
    draw.text((1120, baseline + 76), "px", fill=(30, 30, 32))

    canvas.save(ROOT / "preview.png", optimize=True)


def main() -> None:
    write_svg("arx-mark.svg", "currentColor")
    write_svg("arx-mark-white.svg", FOREGROUND)
    write_svg("arx-mark-black.svg", "#000000")
    write_app_icon_svg()

    master = render_master()
    rendered = export_pngs(master)
    transparent_masters = export_transparent_pngs()
    export_ico(transparent_masters["white"])
    export_preview(rendered)

    print(f"Generated ARX assets in {ROOT}")


if __name__ == "__main__":
    main()
