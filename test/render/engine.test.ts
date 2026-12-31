/**
 * What a host needs of the engine besides drawing: following the layout,
 * pictures of the view, and tiles that cannot be loaded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZoomEngine } from '../../src/ZoomEngine';
import { BACKGROUND, createDriver, NO_DATA, readPixels, type Driver } from './driver';
import {
  compare,
  expectedImage,
  fixtureUrl,
  formatComparison,
  loadReference,
  testPalette,
} from './harness';

const OPTIONS = { background: BACKGROUND, noData: NO_DATA };
const cleanup: (() => void)[] = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function driver(fixture = 'pattern-ov1'): Promise<Driver> {
  const d = await createDriver(await loadReference(fixture));
  cleanup.push(() => d.dispose());
  return d;
}

const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

describe('resizing the canvas', () => {
  it('fits the image again if the view fits it', async () => {
    const { engine, canvas } = await driver();
    const onView = vi.fn();
    engine.on('view', onView);
    canvas.style.width = '300px';
    canvas.style.height = '100px';
    await expect.poll(() => engine.size).toEqual({ width: 300, height: 100 });
    expect(engine.view).toEqual(engine.fitView());
    expect(engine.view.k).toBe(1);
    expect(onView).toHaveBeenCalledWith(engine.view);
  });

  it('fits the image when a canvas created hidden is shown', async () => {
    const parent = document.createElement('div');
    parent.style.display = 'none';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display: block; width: 450px; height: 330px';
    parent.appendChild(canvas);
    document.body.appendChild(parent);
    const engine = await ZoomEngine.create(canvas, { source: fixtureUrl('pattern-ov1') });
    cleanup.push(() => {
      engine.dispose();
      parent.remove();
    });
    parent.style.display = '';
    await expect.poll(() => engine.size).toEqual({ width: 450, height: 330 });
    // 150 x 100 pixels
    expect(engine.view).toMatchObject({ k: 3, x: 0, y: 15 });

    // Hiding and showing it again changes nothing
    engine.setView({ k: 2, x: 7, y: 9 });
    parent.style.display = 'none';
    await frame();
    parent.style.display = '';
    await frame();
    expect(engine.view).toMatchObject({ k: 2, x: 7, y: 9 });
  });

  it('keeps the centre of any other view', async () => {
    const { engine, canvas } = await driver();
    engine.setView({ k: 2, x: -30, y: -20 });
    const centre = engine.screenToImage(100, 80);
    canvas.style.width = '260px';
    canvas.style.height = '120px';
    await expect.poll(() => engine.size).toEqual({ width: 260, height: 120 });
    const after = engine.screenToImage(130, 60);
    expect(after.x).toBeCloseTo(centre.x, 9);
    expect(after.y).toBeCloseTo(centre.y, 9);
    expect(engine.view.k).toBe(2);
  });

  it('keeps the top left corner instead if asked to, and still reports the view', async () => {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display: block; width: 200px; height: 160px';
    document.body.appendChild(canvas);
    const engine = await ZoomEngine.create(canvas, {
      source: fixtureUrl('pattern-ov1'),
      resizeAnchor: 'top-left',
    });
    cleanup.push(() => {
      engine.dispose();
      canvas.remove();
    });
    engine.setView({ k: 2, x: -30, y: -20 });
    const onView = vi.fn();
    engine.on('view', onView);
    canvas.style.width = '260px';
    canvas.style.height = '120px';
    await expect.poll(() => engine.size).toEqual({ width: 260, height: 120 });
    expect(engine.view).toMatchObject({ k: 2, x: -30, y: -20 });
    // The visible part changed, though the transform did not
    expect(onView).toHaveBeenCalledWith(engine.view);
    expect(engine.visibleImageRect()).toMatchObject({ x0: 15, y0: 10, x1: 145, y1: 70 });

    // A view that fits the image is fitted again
    engine.setView(engine.fitView());
    canvas.style.width = '300px';
    canvas.style.height = '100px';
    await expect.poll(() => engine.size).toEqual({ width: 300, height: 100 });
    expect(engine.view).toEqual(engine.fitView());
  });

  it('reports the view if only the pixel ratio of the screen changed', async () => {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display: block; width: 200px; height: 160px';
    document.body.appendChild(canvas);
    const engine = await ZoomEngine.create(canvas, { source: fixtureUrl('pattern-ov1') });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
    cleanup.push(() => {
      engine.dispose();
      canvas.remove();
      if (original) Object.defineProperty(globalThis, 'devicePixelRatio', original);
      else delete (globalThis as { devicePixelRatio?: number }).devicePixelRatio;
    });
    engine.setView({ k: 0.5, x: 10, y: 10 });
    const level = engine.level;
    const onView = vi.fn();
    engine.on('view', onView);

    // As when the window moves to a screen with another density
    const ratio = (globalThis.devicePixelRatio ?? 1) * 2;
    Object.defineProperty(globalThis, 'devicePixelRatio', { value: ratio, configurable: true });
    (engine as unknown as { handleResize(): void }).handleResize();

    // Same size, same transform, but more device pixels: a finer level, with a higher number
    expect(engine.size).toEqual({ width: 200, height: 160 });
    expect(engine.view).toMatchObject({ k: 0.5, x: 10, y: 10 });
    expect(engine.level).toBeGreaterThan(level);
    expect(onView).toHaveBeenCalledWith(engine.view);

    // Nothing changed: nothing to report
    onView.mockClear();
    (engine as unknown as { handleResize(): void }).handleResize();
    expect(onView).not.toHaveBeenCalled();
  });

  it('still refits a fitted surface after its exaggeration and the pixel ratio changed', async () => {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display: block; width: 200px; height: 160px';
    document.body.appendChild(canvas);
    const engine = await ZoomEngine.create(canvas, { source: fixtureUrl('pattern-ov1') });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
    cleanup.push(() => {
      engine.dispose();
      canvas.remove();
      if (original) Object.defineProperty(globalThis, 'devicePixelRatio', original);
      else delete (globalThis as { devicePixelRatio?: number }).devicePixelRatio;
    });
    const orientation = { rotation: 30, tilt: 55 };
    engine.setView(engine.fitView(orientation));
    // The view is no longer the fit of the higher surface, but was fitted
    engine.setVerticalExaggeration(2 * engine.verticalExaggerationFor(1));
    expect(engine.view).not.toEqual(engine.fitView(orientation));

    const ratio = (globalThis.devicePixelRatio ?? 1) * 2;
    Object.defineProperty(globalThis, 'devicePixelRatio', { value: ratio, configurable: true });
    (engine as unknown as { handleResize(): void }).handleResize();

    canvas.style.width = '300px';
    await expect.poll(() => engine.size).toEqual({ width: 300, height: 160 });
    expect(engine.view).toEqual(engine.fitView(orientation));
  });
});

describe('the surface, turned and tilted', () => {
  it('fits into the canvas at any orientation, with its heights', async () => {
    const d = await driver();
    const engine = d.engine;
    const { width, height } = engine.config.geometry;
    engine.setVerticalExaggeration(engine.verticalExaggerationFor(0.25));
    for (const [rotation, tilt] of [
      [0, 0],
      [30, 55],
      [200, 75],
      [90, 0],
    ]) {
      engine.setView(engine.fitView({ rotation, tilt }));
      expect(engine.view).toMatchObject({ rotation, tilt });
      // The corners of the box around the surface are in the canvas, and
      // it touches two opposite edges
      const size = engine.size;
      const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      const range = engine.config.descriptor.colorbarRange!;
      const [low, high] = [range.Minimum, range.Maximum];
      for (const value of [low, high]) {
        for (const [u, v] of [
          [0, 0],
          [width, 0],
          [0, height],
          [width, height],
        ]) {
          const p = engine.imageToScreen(u, v, value);
          box.x0 = Math.min(box.x0, p.x);
          box.y0 = Math.min(box.y0, p.y);
          box.x1 = Math.max(box.x1, p.x);
          box.y1 = Math.max(box.y1, p.y);
        }
      }
      expect(box.x0).toBeGreaterThanOrEqual(-1e-6);
      expect(box.y0).toBeGreaterThanOrEqual(-1e-6);
      expect(box.x1).toBeLessThanOrEqual(size.width + 1e-6);
      expect(box.y1).toBeLessThanOrEqual(size.height + 1e-6);
      const touches =
        (Math.abs(box.x0) < 1e-6 && Math.abs(box.x1 - size.width) < 1e-6) ||
        (Math.abs(box.y0) < 1e-6 && Math.abs(box.y1 - size.height) < 1e-6);
      expect(touches).toBe(true);
      // Centred
      expect(box.x0 + box.x1).toBeCloseTo(size.width, 6);
      expect(box.y0 + box.y1).toBeCloseTo(size.height, 6);
    }
    // Angles are brought into their ranges
    expect(engine.fitView({ rotation: -90, tilt: 120 })).toMatchObject({ rotation: 270, tilt: 75 });
    expect(engine.fitView({})).toEqual(engine.fitView());
  });

  it('stays fitted, at its orientation, when the canvas changes size', async () => {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display: block; width: 200px; height: 160px';
    document.body.appendChild(canvas);
    const engine = await ZoomEngine.create(canvas, { source: fixtureUrl('pattern-ov1') });
    cleanup.push(() => {
      engine.dispose();
      canvas.remove();
    });
    engine.setView(engine.fitView({ rotation: 30, tilt: 55 }));
    canvas.style.width = '300px';
    await expect.poll(() => engine.size).toEqual({ width: 300, height: 160 });
    expect(engine.view).toEqual(engine.fitView({ rotation: 30, tilt: 55 }));

    // A full turn with the scale and place of the plain fit is not that
    // fit: it is drawn as a surface, and keeps its angle
    const full = { ...engine.fitView(), rotation: 360 };
    engine.setView(full);
    canvas.style.width = '260px';
    await expect.poll(() => engine.size).toEqual({ width: 260, height: 160 });
    expect(engine.view.rotation).toBe(360);
    expect(engine.isTilted).toBe(true);
  });

  it('suggests a vertical exaggeration from the range of values', async () => {
    const d = await driver();
    const engine = d.engine;
    const { width, height } = engine.config.geometry;
    const exaggeration = engine.verticalExaggerationFor(0.1);
    expect(exaggeration).toBeGreaterThan(0);
    // The same whatever the exaggeration is now
    engine.setVerticalExaggeration(7);
    expect(engine.verticalExaggerationFor(0.1)).toBeCloseTo(exaggeration, 9);
    expect(engine.verticalExaggerationFor(0.2)).toBeCloseTo(2 * exaggeration, 9);
    engine.setVerticalExaggeration(0);
    expect(engine.verticalExaggerationFor(0.1)).toBeCloseTo(exaggeration, 9);
    // At that exaggeration the surface is a tenth of the longer side high:
    // seen from the side, its lowest and highest value are that far apart
    engine.setVerticalExaggeration(exaggeration);
    engine.setView({ k: 1, x: 0, y: 0, rotation: 0, tilt: 75 });
    const range = engine.config.descriptor.colorbarRange!;
    const low = engine.imageToScreen(0, 0, range.Minimum);
    const high = engine.imageToScreen(0, 0, range.Maximum);
    const sin = Math.sin((75 * Math.PI) / 180);
    expect((low.y - high.y) / sin).toBeCloseTo(0.1 * Math.max(width, height), 6);
    expect(engine.verticalExaggerationFor(0)).toBe(1);
  });
});

describe('capture', () => {
  it('waits for the tiles in view and copies what is drawn', async () => {
    const ref = await loadReference('pattern-ov1');
    const { engine, blockTiles } = await driver();
    const release = blockTiles(/dzdata_files\/8\//);
    engine.setView({ k: 1, x: 5, y: 3 });
    const picture = engine.capture();
    await frame();
    release();
    const copy = await picture;
    expect([copy.width, copy.height]).toEqual([200, 160]);
    const pixels = copy.getContext('2d')!.getImageData(0, 0, 200, 160).data;
    const expected = expectedImage(ref, { k: 1, tx: 5, ty: 3 }, 200, 160);
    const result = compare(new Uint8Array(pixels.buffer), expected, 200, OPTIONS);
    expect(result.mismatches, formatComparison(result)).toBe(0);
  });

  it('does not wait for tiles that are not in view', async () => {
    const { engine, blockTiles } = await driver();
    const release = blockTiles(/dzdata_files\/8\/0_0/);
    engine.tiles.setExtraTiles('test', [{ level: 8, col: 0, row: 0 }]);
    // The lower right corner of the image
    engine.setView({ k: 4, x: -400, y: -240 });
    await engine.capture();
    expect(engine.isLoading()).toBe(true);
    release();
  });

  it('finishes when the view moves to where all tiles are loaded', async () => {
    const { engine, blockTiles } = await driver();
    engine.setView({ k: 4, x: -400, y: -240 });
    await engine.capture();
    const release = blockTiles(/dzdata_files\/8\/0_0/);
    engine.setView({ k: 4, x: 0, y: 0 });
    const picture = engine.capture();
    await frame();
    engine.setView({ k: 4, x: -400, y: -240 });
    await picture;
    release();
  });

  it('does not wait for the base level if the view is complete', async () => {
    const { engine, blockTiles } = await driver();
    engine.setView({ k: 1, x: 5, y: 3 });
    await engine.capture();
    // The base level is requested again, and does not arrive
    const release = blockTiles(/dzdata_files\/[0-7]\//);
    engine.tiles.clearCache();
    await engine.capture();
    release();
  });

  it('fails if the WebGL context is lost', async () => {
    const { engine, canvas } = await driver();
    const lost = new Promise((r) => canvas.addEventListener('webglcontextlost', r, { once: true }));
    canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
    await lost;
    await expect(engine.capture()).rejects.toThrow('context was lost');
  });

  it('fails if the engine is disposed meanwhile', async () => {
    const { engine, blockTiles } = await driver();
    const release = blockTiles(/dzdata_files\/8\//);
    engine.setView({ k: 1, x: 5, y: 3 });
    const picture = engine.capture();
    engine.dispose();
    release();
    await expect(picture).rejects.toThrow('disposed');
  });
});

describe('loading', () => {
  it('is reported when it starts and when it ends, after the last tiles', async () => {
    const { engine, blockTiles } = await driver();
    const events: (string | boolean)[] = [];
    engine.on('tiles', () => events.push('tiles'));
    engine.on('loading', (loading) => events.push(loading));
    const changes = () => events.filter((event) => event !== 'tiles');

    // The base level arrives, the tiles of the view do not
    const release = blockTiles(/dzdata_files\/8\//);
    engine.setView({ k: 1, x: 5, y: 3 });
    await frame();
    expect(changes()).toEqual([true]);
    expect(engine.isLoading()).toBe(true);
    release();
    await expect.poll(() => events.at(-1)).toBe(false);
    expect(events.at(-2)).toBe('tiles');
    expect(changes()).toEqual([true, false]);
    expect(engine.isLoading()).toBe(false);
  });

  it('ends when the view moves to where all tiles are loaded', async () => {
    const { engine, blockTiles } = await driver();
    engine.setView({ k: 4, x: -400, y: -240 });
    await engine.capture();
    await expect.poll(() => engine.isLoading()).toBe(false);
    const changes: boolean[] = [];
    engine.on('loading', (loading) => changes.push(loading));

    const release = blockTiles(/dzdata_files\/8\/0_0/);
    engine.setView({ k: 4, x: 0, y: 0 });
    await frame();
    engine.setView({ k: 4, x: -400, y: -240 });
    await frame();
    expect(changes).toEqual([true, false]);
    release();
  });

  it('includes the tiles helpers asked for', async () => {
    const { engine, blockTiles } = await driver();
    engine.setView({ k: 4, x: -400, y: -240 });
    await engine.capture();
    await expect.poll(() => engine.isLoading()).toBe(false);
    const changes: boolean[] = [];
    engine.on('loading', (loading) => changes.push(loading));

    const release = blockTiles(/dzdata_files\/8\/0_0/);
    engine.requestTiles('test', [{ level: 8, col: 0, row: 0 }]);
    await frame();
    expect(changes).toEqual([true]);
    release();
    await expect.poll(() => changes).toEqual([true, false]);
  });
});

describe('tiles that cannot be loaded', () => {
  it('are reported, drawn from coarser data, and loaded again on request', async () => {
    const ref = await loadReference('pattern-ov1');
    const { engine, canvas, rejectTiles } = await driver();
    const errors: Error[] = [];
    engine.on('error', (e) => errors.push(e));
    const accept = rejectTiles(/dzdata_files\/8\/1_1/, 404);
    engine.setView({ k: 1, x: 5, y: 3 });
    // Does not wait for the failed tile for ever
    await engine.capture();
    expect(errors.map((e) => e.message)).toEqual([expect.stringContaining('HTTP 404')]);

    accept();
    engine.retryFailed();
    await engine.capture();
    engine.render();
    const expected = expectedImage(ref, { k: 1, tx: 5, ty: 3 }, 200, 160);
    const result = compare(readPixels(canvas), expected, 200, OPTIONS);
    expect(result.mismatches, formatComparison(result)).toBe(0);
  });
});

describe('dispose', () => {
  it('can give up the WebGL context, and ignores later calls', async () => {
    const canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    cleanup.push(() => canvas.remove());
    const engine = await ZoomEngine.create(canvas, {
      source: fixtureUrl('flat-v2'),
      colorPalette: testPalette(),
    });
    const gl = canvas.getContext('webgl2')!;
    engine.dispose({ releaseContext: true });
    expect(gl.isContextLost()).toBe(true);
    engine.dispose();
    // Nothing is drawn any more
    engine.setView({ k: 1, x: 0, y: 0 });
    await frame();
  });
});
