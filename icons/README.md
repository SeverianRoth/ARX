# ARX icon assets

The canonical ARX mark is a fourfold-symmetric path built from four cubic
Bezier curves. It was reconstructed from the selected raster concept and
regularized into exact production geometry.

## Files

- `arx-mark.svg` - transparent mark using `currentColor`
- `arx-mark-white.svg` - explicit white mark
- `arx-mark-black.svg` - explicit black mark
- `arx-app-icon.svg` - white mark on a near-black rounded-square plate
- `arx.ico` - multi-resolution transparent white Windows icon
- `png/arx-*.png` - raster app icons from 16 through 1024 pixels
- `png/transparent/arx-mark-white-*.png` - transparent white mark exports
- `png/transparent/arx-mark-black-*.png` - transparent black mark exports
- `preview.png` - visual size comparison
- `generate_icons.py` - reproducible asset generator

Run `python3 generate_icons.py` from this directory to regenerate every
derived asset. The generator requires Python 3 and Pillow.
