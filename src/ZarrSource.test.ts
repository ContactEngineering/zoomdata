import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from './http.js';
import { PyramidGeometry } from './PyramidGeometry.js';
import { normalizeFloat64, ZarrSource } from './ZarrSource.js';

const FIXTURES = resolve(__dirname, '../test/fixtures');

function file(fixture: string): Uint8Array {
  return new Uint8Array(readFileSync(resolve(FIXTURES, fixture, 'pyramid.ozx')));
}

/** Reference level (row-major (y, x), physical units) written by generate.py */
function referenceLevel(fixture: string, level: number) {
  const index = JSON.parse(
    readFileSync(resolve(FIXTURES, fixture, 'reference/levels.json'), 'utf8'),
  );
  const b = readFileSync(resolve(FIXTURES, fixture, 'reference/levels.f64'));
  const { width, height, offset } = index.levels[level];
  const buffer = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return { width, height, data: new Float64Array(buffer, offset, width * height) };
}

interface Request {
  url: string;
  range: string | null;
  ifMatch: string | null;
}

interface ServerOptions {
  etag?: string | null;
  /** Answer range requests (default: true) */
  ranges?: boolean;
  /** Expose Content-Range (default: true) */
  contentRange?: boolean;
  /** State Content-Length in answers without a range (default: true) */
  contentLength?: boolean;
  /** Status to answer a request with instead of the file */
  reject?: (url: string) => number | undefined;
}

/** Serve a file at any URL, with range requests and an ETag */
function serve(bytes: Uint8Array, options: ServerOptions = {}): Request[] {
  const { etag = '"v1"', ranges = true, contentRange = true, contentLength = true } = options;
  const log: Request[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const request = { url, range: headers.get('Range'), ifMatch: headers.get('If-Match') };
      log.push(request);
      const status = options.reject?.(url);
      if (status) return new Response(null, { status, statusText: 'Rejected' });
      // If-Match compares strongly: a weak ETag never matches
      if (request.ifMatch && (request.ifMatch !== etag || etag.startsWith('W/'))) {
        return new Response(null, { status: 412, statusText: 'Precondition Failed' });
      }
      const h = new Headers();
      if (etag) h.set('ETag', etag);
      const m = request.range && /^bytes=(\d+)-(\d+)$/.exec(request.range);
      if (!ranges || !m) {
        if (contentLength) h.set('Content-Length', String(bytes.length));
        return new Response(bytes.slice(), { status: 200, headers: h });
      }
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), bytes.length - 1);
      if (contentRange) h.set('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      return new Response(bytes.slice(start, end + 1), { status: 206, headers: h });
    }),
  );
  return log;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ZarrSource', () => {
  it('reads the descriptor from the OME-Zarr and zoomdata attributes', async () => {
    serve(file('pattern-ov1'));
    const d = await new ZarrSource('/pyramid.ozx').descriptor();
    expect(d.format).toBe('zarr');
    expect(d.formatVersion).toBe(1);
    expect(d.size).toEqual({ Width: 150, Height: 100 });
    expect(d.tileSize).toBe(32);
    expect(d.overlap).toBe(1);
    // Levels 8 (150 x 100) down to 5 (19 x 13, a single tile) are stored
    expect(d.minLevel).toBe(5);
    expect(d.unit).toBe('um');
    expect(d.colorbarTitle).toBe('Height (µm)');
    expect(d.downsample).toBe('mean');
    // Pixel size 0.5 µm
    expect(d.pixelsPerMeter!.Width).toBeCloseTo(2e6, 3);
    expect(d.pixelsPerMeter!.Height).toBeCloseTo(2e6, 3);
    const { Minimum, Maximum } = d.colorbarRange!;
    expect(d.encoding.addOffset).toBeCloseTo((Minimum + Maximum) / 2, 12);
    expect(d.encoding.scaleFactor).toBeCloseTo(Maximum - Minimum, 12);
  });

  it('takes the unit and pixel size from axes in megametres', async () => {
    serve(file('units-mm'));
    const d = await new ZarrSource('/pyramid.ozx').descriptor();
    expect(d.unit).toBe('Mm');
    // 40 x 24 pixels over 8 x 4.8 Mm: 0.2 Mm per pixel
    expect(d.pixelsPerMeter!.Width).toBeCloseTo(5e-6, 15);
    expect(d.pixelsPerMeter!.Height).toBeCloseTo(5e-6, 15);
  });

  it('reads a pyramid without a unit', async () => {
    serve(file('units-none'));
    const source = new ZarrSource('/pyramid.ozx');
    const d = await source.descriptor();
    expect(d.unit).toBeNull();
    expect(d.pixelsPerMeter).toBeNull();
    const geometry = new PyramidGeometry(d.size, d.tileSize, d.overlap, d.minLevel);
    const tile = await source.readTile(geometry.maxLevel, 0, 0);
    expect(tile.unit).toBeNull();
    expect(tile.values.some((v) => Number.isFinite(v))).toBe(true);
  });

  for (const [fixture, overlap] of [
    ['pattern-ov1', 1],
    ['pattern-ov1', 0],
    ['pattern-ov1', 2],
    ['nan-v2', 1],
  ] as const) {
    it(`${fixture}, overlap ${overlap}: tiles hold the reference levels`, async () => {
      serve(file(fixture));
      const source = new ZarrSource('/pyramid.ozx', { overlap, prefixBytes: 1024 });
      const d = await source.descriptor();
      const geometry = new PyramidGeometry(d.size, d.tileSize, d.overlap, d.minLevel);
      const span = d.colorbarRange!.Maximum - d.colorbarRange!.Minimum;
      for (let level = d.minLevel; level <= geometry.maxLevel; level++) {
        const ref = referenceLevel(fixture, level);
        const { cols, rows } = geometry.tileCount(level);
        for (let row = 0; row < rows; row++) {
          for (let col = 0; col < cols; col++) {
            const tile = await source.readTile(level, col, row);
            const e = geometry.tileExtent(level, col, row);
            expect([tile.width, tile.height]).toEqual([e.x1 - e.x0, e.y1 - e.y0]);
            const { addOffset, scaleFactor } = tile.encoding!;
            for (let y = 0; y < tile.height; y++) {
              for (let x = 0; x < tile.width; x++) {
                const expected = ref.data[(e.y0 + y) * ref.width + e.x0 + x];
                const actual = addOffset + scaleFactor * tile.values[y * tile.width + x];
                if (Number.isNaN(expected)) {
                  expect(actual).toBeNaN();
                } else {
                  expect(Math.abs(actual - expected)).toBeLessThan(1e-6 * span);
                }
              }
            }
          }
        }
      }
    });
  }

  it('fetches the metadata at once and every chunk once', async () => {
    const log = serve(file('noise-zarr'));
    const source = new ZarrSource('/pyramid.ozx');
    await source.descriptor();
    // Size and metadata, then the end with the central directory
    expect(log.map((r) => r.range)).toEqual(['bytes=0-65535', expect.stringMatching(/^bytes=/)]);
    expect(log[1].range).toMatch(new RegExp(`-${file('noise-zarr').length - 1}$`));
    // All tiles of the finest level: neighbouring tiles share chunks
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 7; col++) await source.readTile(8, col, row);
    }
    expect(log.length).toBeGreaterThan(2);
    const ranges = log.slice(2).map((r) => r.range);
    expect(new Set(ranges).size).toBe(ranges.length);
    // Later requests are tied to the version of the file
    expect(log.slice(1).every((r) => r.ifMatch === '"v1"')).toBe(true);
  });

  it('fetches every chunk once when tiles load at the same time', async () => {
    const bytes = file('noise-zarr');
    const log = serve(bytes);
    // Answers take a while, as those of a real server
    const immediate = globalThis.fetch;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      await new Promise((r) => setTimeout(r, 2));
      return immediate(...args);
    });
    const source = new ZarrSource('/pyramid.ozx');
    await source.descriptor();
    const before = log.length;
    // Six at a time, as the loader does; neighbouring tiles share chunks
    const tiles: [number, number][] = [];
    for (let row = 0; row < 5; row++) for (let col = 0; col < 7; col++) tiles.push([col, row]);
    const worker = async () => {
      for (let t = tiles.shift(); t; t = tiles.shift()) await source.readTile(8, ...t);
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    let fetched = 0;
    for (const { range } of log.slice(before)) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range!)!;
      fetched += Number(end) - Number(start) + 1;
    }
    const ranges = log.slice(before).map((r) => r.range);
    expect(new Set(ranges).size).toBe(ranges.length);
    expect(fetched).toBeLessThanOrEqual(bytes.length);
  });

  it('reads tiles below the coarsest stored level as an error', async () => {
    serve(file('pattern-ov1'));
    const source = new ZarrSource('/pyramid.ozx');
    await expect(source.readTile(4, 0, 0)).rejects.toThrow('Level 4 is not stored');
  });

  it('works with a server that ignores ranges', async () => {
    serve(file('pattern-ov1'), { ranges: false, etag: null });
    const source = new ZarrSource('/pyramid.ozx', { prefixBytes: 1024 });
    const tile = await source.readTile(8, 1, 1);
    expect([tile.width, tile.height]).toEqual([34, 34]);
  });

  it('reads from a server that exposes neither Content-Range nor ETag', async () => {
    const log = serve(file('noise-zarr'), { contentRange: false, etag: null });
    const source = new ZarrSource('/pyramid.ozx', { prefixBytes: 1024 });
    await expect(source.readTile(8, 0, 0)).resolves.toMatchObject({ width: 33, height: 33 });
    // One plain request, for the size of the file
    expect(log.filter((r) => r.range === null)).toHaveLength(1);
    expect(log.every((r) => r.ifMatch === null)).toBe(true);
  });

  it('needs no request for the size of a file shorter than the first range', async () => {
    const log = serve(file('pattern-ov1'), { contentRange: false });
    const source = new ZarrSource('/pyramid.ozx', { prefixBytes: 1 << 20 });
    await expect(source.descriptor()).resolves.toMatchObject({ format: 'zarr' });
    expect(log).toHaveLength(1);
  });

  it('explains that the size of the file is not known', async () => {
    serve(file('pattern-ov1'), { contentRange: false, contentLength: false });
    await expect(
      new ZarrSource('/pyramid.ozx', { prefixBytes: 1024 }).descriptor(),
    ).rejects.toThrow('expose the Content-Range header');
  });

  it('fails if the file changed on the server', async () => {
    const bytes = file('noise-zarr');
    serve(bytes);
    const source = new ZarrSource('/pyramid.ozx', { prefixBytes: 1024 });
    await source.descriptor();
    serve(bytes, { etag: '"v2"' });
    await expect(source.readTile(8, 0, 0)).rejects.toThrow('changed on the server');
  });

  it('does not send a weak ETag as If-Match', async () => {
    const log = serve(file('noise-zarr'), { etag: 'W/"v1"' });
    const source = new ZarrSource('/pyramid.ozx', { prefixBytes: 1024 });
    await expect(source.readTile(8, 0, 0)).resolves.toMatchObject({ width: 33, height: 33 });
    expect(log.length).toBeGreaterThan(1);
    expect(log.every((r) => r.ifMatch === null)).toBe(true);
  });

  it('replaces a URL that expired before opening', async () => {
    let issued = 1;
    const urls = {
      url: vi.fn(async () => `/pyramid.ozx?sig=${issued}`),
      invalidate: vi.fn(() => (issued = 2)),
    };
    serve(file('pattern-ov1'), { reject: (url) => (url.endsWith('sig=2') ? undefined : 403) });
    const source = new ZarrSource(urls);
    await expect(source.descriptor()).resolves.toMatchObject({ format: 'zarr' });
    expect(urls.invalidate).toHaveBeenCalledOnce();
  });

  it('keeps the current URL when an older one is rejected late', async () => {
    // The answer to the first request arrives after the URL was replaced twice
    let issued = 1;
    const urls = {
      url: vi.fn(async () => `/pyramid.ozx?sig=${issued}`),
      invalidate: vi.fn(() => issued++),
    };
    serve(file('pattern-ov1'), { reject: (url) => (url.endsWith('sig=1') ? 403 : undefined) });
    const answer = globalThis.fetch;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      if (first) {
        first = false;
        await held;
      }
      return answer(...args);
    });
    const source = new ZarrSource(urls);
    const opening = source.descriptor();
    await vi.waitFor(() => expect(first).toBe(false));
    issued = 3;
    release();
    await expect(opening).resolves.toMatchObject({ format: 'zarr' });
    expect(urls.invalidate).not.toHaveBeenCalled();
  });

  it('fails on a rejected URL without an invalidator, and retries only once', async () => {
    serve(file('pattern-ov1'), { reject: () => 403 });
    await expect(new ZarrSource('/pyramid.ozx').descriptor()).rejects.toBeInstanceOf(HttpError);
    const urls = { url: async () => '/pyramid.ozx', invalidate: vi.fn() };
    await expect(new ZarrSource(urls).descriptor()).rejects.toBeInstanceOf(HttpError);
    expect(urls.invalidate).toHaveBeenCalledOnce();
  });

  it('replaces an expired URL once for all requests in flight', async () => {
    // The URL source hands out the same URL until it is invalidated; the
    // server accepts only the newest signature
    let valid = 1;
    let issued = 1;
    const urls = {
      url: vi.fn(async () => `/pyramid.ozx?sig=${issued}`),
      invalidate: vi.fn(() => (issued = valid)),
    };
    serve(file('noise-zarr'), {
      reject: (url) => (url.endsWith(`sig=${valid}`) ? undefined : 403),
    });
    const source = new ZarrSource(urls, { prefixBytes: 1024 });
    await source.descriptor();
    valid = 2; // the URL expires
    const tiles = [
      [0, 0],
      [1, 0],
      [2, 1],
      [3, 2],
    ].map(([col, row]) => source.readTile(8, col, row));
    await expect(Promise.all(tiles)).resolves.toHaveLength(4);
    expect(urls.invalidate).toHaveBeenCalledOnce();
  });

  it('opens again after a failed open', async () => {
    serve(file('pattern-ov1'), { reject: () => 503 });
    const source = new ZarrSource('/pyramid.ozx');
    await expect(source.descriptor()).rejects.toBeInstanceOf(HttpError);
    serve(file('pattern-ov1'));
    await expect(source.descriptor()).resolves.toMatchObject({ format: 'zarr' });
  });

  it('rejects a file that is not a zoomdata pyramid', async () => {
    serve(new Uint8Array(100));
    await expect(new ZarrSource('/pyramid.ozx').descriptor()).rejects.toThrow();
  });

  it('rejects an invalid overlap', () => {
    expect(() => new ZarrSource('/pyramid.ozx', { overlap: -1 })).toThrow('Invalid overlap');
  });
});

describe('normalizeFloat64', () => {
  it('keeps differences that float32 cannot hold', () => {
    const data = Float64Array.of(1e9, 1e9 + 1, NaN, 1e9 + 4);
    const stored = { scaleFactor: 2, addOffset: 10 };
    const { values, encoding } = normalizeFloat64(data, stored);
    expect(Math.min(values[0], values[1], values[3])).toBe(-0.5);
    expect(Math.max(values[0], values[1], values[3])).toBe(0.5);
    expect(values[2]).toBeNaN();
    for (const i of [0, 1, 3]) {
      const actual = encoding.addOffset + encoding.scaleFactor * values[i];
      expect(actual).toBeCloseTo(stored.addOffset + stored.scaleFactor * data[i], 5);
    }
  });

  it('handles constant and undefined tiles', () => {
    const identity = { scaleFactor: 1, addOffset: 0 };
    const flat = normalizeFloat64(Float64Array.of(1e9 + 1, 1e9 + 1), identity);
    expect(Array.from(flat.values)).toEqual([0, 0]);
    expect(flat.encoding).toEqual({ scaleFactor: 1, addOffset: 1e9 + 1 });
    const empty = normalizeFloat64(Float64Array.of(NaN, NaN), identity);
    expect(Array.from(empty.values)).toEqual([NaN, NaN]);
    expect(empty.encoding).toEqual(identity);
  });
});
