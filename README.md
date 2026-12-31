# zoomdata

TypeScript library for zoomable visualization of two-dimensional scientific data maps, similar to deep zoom image formats but showing the data values. Pyramids are a single zipped OME-Zarr file, read with HTTP range requests, or a directory of NetCDF tiles.

## Installation

```bash
npm install zoomdata
```

## Quick Start

```typescript
import { ZoomData, Palettes } from 'zoomdata';

const viewer = new ZoomData({
  rootUrl: 'http://localhost:8000/data/',
  colorPalette: Palettes.inferno(256),
});

await viewer.start('canvasId');
```

`rootUrl` is the URL of a zipped OME-Zarr pyramid if it ends in `.ozx`
(`source: new ZarrSource(rootUrl)`), and else the root URL of a NetCDF
pyramid (`source: new StaticTileSource(rootUrl)`).

A Zarr pyramid is one file, so a presigned URL covers all of it. If the URL
can expire, pass a source of URLs; `invalidate` is called when storage
rejects the URL, and the next `url` call should return a fresh one:

```typescript
const source = new ZarrSource({
  url: () => api.signedPyramidUrl(), // cache the URL until invalidated
  invalidate: () => api.forgetSignedPyramidUrl(),
});
const viewer = new ZoomData({ source });
```

The server must answer range requests. For cross-origin requests, it should
expose the response headers `Content-Range` and `ETag` and allow the request
headers `Range` and `If-Match` (on S3, in the bucket's CORS rules). Without
`Content-Range` the reader takes one more request, for the size of the file;
without `ETag` it does not notice that a file was replaced while in use.

To serve NetCDF tiles from elsewhere, e.g. with a presigned URL per tile,
implement the `TileSource` interface:

```typescript
const source: TileSource = {
  descriptor: () => fetch(descriptorUrl).then((r) => r.json()),
  tileUrl: (level, col, row) => api.signedTileUrl(level, col, row),
};
const viewer = new ZoomData({ source });
```

The viewer needs WebGL2; check with `supportsWebGL2()` to fall back.

## Development

### Prerequisites

- Node.js 22.12 or later
- Python 3 with SurfaceTopography (for the demo data)

### Setup

```bash
# Install dependencies
npm install
```

### Running the Demo

The demo is a [Vue](https://vuejs.org/) application in `demo/`. Its data is
not part of the repository; create it once with SurfaceTopography (after
v1.28.0, with its `zarr` extra):

```bash
pip install SurfaceTopography[zarr]
npm run demo:data          # python demo/make_demo_data.py
npm run dev
```

The demo surface is an egg box with roughness on top: the overview shows
only the egg box, and the roughness appears when zooming in, because coarse
levels hold block averages and the colour scale follows the values in view.
`python demo/make_demo_data.py --help` lists the parameters of the surface;
datasets written with another `--name` are added to the demo's menu. The
data goes to `demo/data/`, which git ignores and the dev server serves at
`/data/`. Any other pyramid can be shown with `?data=<root URL>`.

`demo/src/components/HeightMapViewer.vue` shows how to embed the engine in
a component: it creates a `ZoomEngine` on a canvas, adds the
`DefaultController` and `CrossSections`, and reports values through events.

### Tests

```bash
# Unit tests (happy-dom)
npm test

# Render tests: render the fixture pyramids in headless Chromium and compare
# every pixel with an image computed from reference data
npx playwright install chromium   # once
npm run test:render

# Both, with coverage of the library; the HTML report is in coverage/
npm run test:coverage
```

On a mismatch, the render tests write the actual, expected and diff images
to `test/render/__output__/`. The rules for the expected image are documented
in `test/render/harness.ts`.

The fixtures in `test/fixtures/` are tile pyramids written by
SurfaceTopography, together with reference data computed independently of
the writer. Regenerate them with `python test/fixtures/generate.py`.

### Building the Library

```bash
# Type check
npm run typecheck

# Unused files, exports and dependencies
npm run lint:unused

# Build for production
npm run build
```

The built library will be in `dist/`.

## Data Format

The preferred format is a single zipped OME-Zarr file (`.ozx`), as written
by SurfaceTopography's `to_zarr_pyramid`: a Zarr v3 array per level,
chunked into tiles and grouped into shards, in a ZIP archive. It is read
with [zarrita](https://github.com/manzt/zarrita.js).

The library also reads a Deep Zoom Image (DZI) style directory of NetCDF tiles:

```
data/
  dzdata.json              # Metadata file
  dzdata_files/
    0/                     # Zoom level 0 (most zoomed out)
      0_0.nc
    1/                     # Zoom level 1
      0_0.nc
      0_1.nc
      1_0.nc
      1_1.nc
    ...
```

The level and tile geometry, the zipped OME-Zarr layout, and the
descriptor fields and tile layout of NetCDF pyramids (format versions 1
and 2) are specified in [docs/pyramid-format.md](docs/pyramid-format.md).

## Generating Example Data

Use the [SurfaceTopography](https://github.com/ContactEngineering/SurfaceTopography) Python library:

```python
from SurfaceTopography.Generation import fourier_synthesis

# Generate synthetic surface
t = fourier_synthesis((1024, 1024), (1.0, 1.0), 0.8, rms_slope=0.1, unit='mm')

# Export as a zipped OME-Zarr pyramid (needs SurfaceTopography[zarr])
t.to_zarr_pyramid('output_dir/pyramid.ozx')

# Or as DZI with NetCDF tiles
t.to_dzi('dzdata', 'output_dir', format='nc', meta_format='json', nc_version=2)
```

## API Reference

### ZoomData

Main entry point for creating a zoomable viewer.

```typescript
const viewer = new ZoomData(options: ZoomDataOptions);
```

#### Options

| Option                 | Type                            | Default                 | Description                                                |
| ---------------------- | ------------------------------- | ----------------------- | ---------------------------------------------------------- |
| `source`               | `PyramidReader` or `TileSource` | –                       | Where descriptor and tiles come from, e.g. a `ZarrSource`  |
| `rootUrl`              | `string`                        | –                       | Shortcut for a `ZarrSource` (`.ozx`) or `StaticTileSource` |
| `colorPalette`         | `number[]`                      | `Palettes.inferno(256)` | Color palette array                                        |
| `minValue`             | `number`                        | data minimum            | Value of the first palette entry, in physical units        |
| `maxValue`             | `number`                        | data maximum            | Value of the last palette entry, in physical units         |
| `noDataColor`          | `number`                        | transparent             | Colour of undefined points (ABGR)                          |
| `backgroundColor`      | `number`                        | light grey              | Colour behind the image (ABGR)                             |
| `relief`               | `boolean` or options            | off                     | Relief shading, see below                                  |
| `verticalExaggeration` | `number`                        | `1`                     | Height scale of the surface in the tilted view             |
| `antialias`            | `boolean`                       | `true`                  | Smooth the turned or tilted view                           |
| `zoomLevelIncrement`   | `number`                        | `0.25`                  | Zoom change per wheel notch                                |

#### Methods

- `start(canvas: HTMLCanvasElement | string): Promise<void>` - Start rendering (a string is the canvas' id)
- `stop(): void` - Stop rendering and cleanup
- `getZoomLevel(): number` - Get current zoom level
- `setZoomLevel(level: number): void` - Set zoom level
- `getMaxZoomLevel(): number` - Get maximum zoom level
- `resetView(): void` - Reset to initial view
- `setColorRange(min: number, max: number): void` - Update color mapping

#### Events

- `onZoomChange: (level: number) => void` - Called when zoom level changes
- `onError: (error: Error) => void` - Called on errors

### ZoomEngine

`ZoomData` is a ready-made viewer. Applications that bring their own UI
use the engine directly: it draws for a view transform set from outside
and has no input handling and no DOM lookups.

```typescript
import { ZoomEngine, DefaultController } from 'zoomdata';

const engine = await ZoomEngine.create(canvas, { source });
// screen = k * image + (x, y), in CSS pixels of the canvas
engine.setView({ k: 0.5, x: 10, y: 20 });
engine.onViewChange = (view) => {
  /* update overlays */
};
const value = engine.sampleAt(imageX, imageY); // physical units, no fetch

// Optional: mouse, touch (drag, pinch) and keyboard input
const controller = new DefaultController(engine, {
  onDoubleClick: (x, y) => console.log('image position', x, y),
});
```

Tiles that cannot be loaded, retries included, show coarser data. The engine
reports them, and loads them again on request:

```typescript
engine.on('error', (error) => showMessage(error));
engine.retryFailed();
```

While tiles are on their way, the map is about to get sharper or more
complete. The engine tells when that starts and ends, for a host that wants
to say so:

```typescript
engine.on('loading', (loading) => (indicator.hidden = !loading));
```

Tiles load in a fraction of a second on a fast connection: an indicator that
waits a moment before it shows does not flicker.

A picture of the view, e.g. to save it, and the length for a scale bar to
draw on it:

```typescript
const picture = await engine.capture(); // a canvas, once all tiles are loaded
const { width, label } = scaleBarLength(pixelsPerMeter.Width, engine.view.k);
```

When a viewer is removed from a page that shows many,
`engine.dispose({ releaseContext: true })` frees its WebGL context at once;
browsers allow about 16 per page.

Relief shading lights the map from one direction, which shows fine
structure that the colours alone do not resolve. Like the colour range, it
is applied when drawing and changes instantly:

```typescript
engine.setRelief(true); // light from the top left, 45° above the horizon
engine.setRelief({ azimuth: 315, altitude: 45, exaggeration: 4, ambient: 0.3 });
engine.setRelief(false);
```

Slopes are true slopes if the pyramid states the unit of its heights and
its pixel size; `exaggeration` multiplies them. Slopes come from the level
in view, so the relief of an overview is that of the averaged surface.

The map can also be shown as a surface, turned and tilted, in an
orthographic view. The scale stays the same everywhere, so zooming, levels
and the scale bar work as in the plain view:

```typescript
// Turn by 30° and tip back by 55°, about the centre of the canvas
engine.setView(engine.orbitView(30, 55));
engine.setVerticalExaggeration(10);
const { x, y, sample } = engine.pick(canvasX, canvasY); // point of the surface there
engine.setView(engine.fitView()); // back to the plain view
```

A host with a mode in which the map is looked at as a surface starts it
like this:

```typescript
// Most measured surfaces are flat to the eye at their true proportions:
// make this one a tenth as high as its longer side
engine.setVerticalExaggeration(engine.verticalExaggerationFor(0.1));
// The whole surface in the canvas, at this orientation
engine.setView(engine.fitView({ rotation: 30, tilt: 55 }));
// Dragging now turns and tilts the map; the right button or Shift moves it
controller.setDrag('orbit');
```

The tilt is at most 75°, measured from looking straight down. At a vertical
exaggeration of 1, heights and lateral distances have the same scale if the
pyramid states the unit of its heights and its pixel size. With the default
controller, dragging with the right mouse button or with Shift turns and
tilts the map, and twisting two fingers turns it; `orbit: false` switches
this off. Tiles need an overlap of
at least one pixel to join without steps in this view and for relief shading
without seams.

The turned or tilted view is anti-aliased: each pixel shows the mean of four
samples, which smooths the edges of the surface and the borders between
values where they are smaller than a pixel. This takes four times the fill
work and memory of that view; switch it off with `antialias: false` or
`engine.setAntialias(false)`. Canvases beyond about 10 megapixels are drawn
without. The plain view is never smoothed: every pixel shows one value.

Cross-sections through a crosshair are an optional helper:

```typescript
import { CrossSections } from 'zoomdata';

const sections = new CrossSections(engine, {
  overlayCanvas, // transparent canvas on top of the engine's canvas
  horizontalCanvas,
  verticalCanvas,
});
sections.place(imageX, imageY);
const profile = sections.horizontalProfile(); // values in physical units
```

A host can draw the profiles itself, e.g. as plots next to the map that
line up with it. It leaves out the two profile canvases and reads the
profiles whenever they may have changed:

```typescript
const sections = new CrossSections(engine, {
  overlayCanvas,
  onProfilesChange: () => requestAnimationFrame(drawMyPlots),
});
```

The engine sizes the canvas' drawing buffer to its CSS size times the
device pixel ratio and follows changes of either (`autoResize: true`). A
view that fits the image is fitted to the new size. Any other view keeps
the point at the centre of the canvas, or with `resizeAnchor: 'top-left'`
the point at its top left corner, for a host that makes room beside the
canvas and wants the map to stay where it is on the page.

#### What a host can rely on

Hosts that draw next to the map, such as a scale bar, plots of
cross-sections or a readout, build on these rules. A change to one of them
is a breaking change.

1. **View transform.** In the plain view (no rotation, no tilt), a point of
   the image shows at `screen = k * image + (x, y)`, in CSS pixels of the
   canvas, with `{ k, x, y } = engine.view`. `engine.visibleImageRect()` is
   then the image position of the edges of the canvas: `x0` and `y0` show
   at its left and top edge, `x1` and `y1` at its right and bottom edge. It
   is not cut off at the image.
2. **Profiles.** Value `i` of a `Profile` stands for the image pixels
   `positions[i]` to `positions[i] + stride` along the line, cut off at the
   edge of the image. `level` and `stride` describe this grid, which is
   that of the level drawn for the view, not where a value came from:
   where that level is not loaded yet, the value is read from a coarser
   level that is, and replaced when the tiles arrive. Values are in
   physical units, and `NaN` where the data is undefined or no level is
   loaded. The profiles of `CrossSections` are cut along the line only: the
   one along x covers the columns in view (`x0` to `x1` of
   `visibleImageRect()`, within the image), the one along y the rows in
   view, also if the crosshair itself is out of view.
3. **Events.** `view` fires after every change of the view and after every
   change of the size of the canvas or the pixel ratio of the screen, also
   if the transform stays the same.
   `tiles` fires after tiles finished loading, when values that were not
   loaded may have become available. `onProfilesChange` of `CrossSections`
   covers both, and the crosshair.

4. **The surface view.** With a rotation or a tilt, `engine.isTilted` is
   true and rule 1 does not hold. `engine.pick(x, y)` is then the point of
   the surface at a canvas position, and `engine.imageToScreen(x, y, value)`
   the canvas position of a point of the surface. `visibleImageRect()` is
   the box around everything that can show, so the profiles of
   `CrossSections` can reach beyond what is seen: a host plots them against
   their own `positions` and does not line them up with the map. The view is
   orthographic: `k` remains the scale along the horizontal of the screen,
   in CSS pixels per image pixel, whatever the rotation and tilt. A scale
   bar drawn there stays right if the pixels of the image are square; if
   `PixelsPerMeter.Width` and `.Height` differ, its length depends on the
   rotation, which decides how much of the horizontal runs along x and how
   much along y. A pyramid that states the unit of its values only in its
   tiles has an assumed height until the first tile is loaded, so
   `verticalExaggerationFor()` and a fit at an orientation are to be asked
   for again after the first `tiles` event. Both take the height of the
   surface from the range of values the pyramid states; without one they
   take the limits of its encoding, which the data need not keep to.
   `fitView()` with an
   orientation shows the whole surface, and a view fitted so is fitted
   again when the canvas changes size.

The helpers that draw for the demo, `LineScanRenderer`, `Colorbar` and
`Scalebar`, are conveniences without such a promise; a host with its own
design draws these itself (`scaleBarLength()` gives the length for a scale
bar).

### Color Palettes

Built-in perceptually uniform colormaps (from matplotlib):

```typescript
import { Palettes, inferno, viridis, magma, plasma, grayscale } from 'zoomdata';

// Using the Palettes namespace
const palette1 = Palettes.inferno(256);
const palette2 = Palettes.viridis(128);

// Or import functions directly
const palette3 = inferno(256);
const palette4 = grayscale(64);
```

Available palettes:

- `inferno(n)` - Black to yellow through red (good for heat/intensity)
- `viridis(n)` - Purple to yellow through green (colorblind-friendly)
- `magma(n)` - Black to white through pink
- `plasma(n)` - Blue to yellow through pink
- `grayscale(n)` - Black to white

## License

MIT
