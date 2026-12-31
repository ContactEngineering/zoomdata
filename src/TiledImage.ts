import { valueRange } from './PyramidDescriptor.js';
import type { ZoomConfiguration } from './ZoomConfiguration.js';
import { footprint, isPlain, type Camera } from './camera.js';
import type { PixelRect, TileAddress } from './PyramidGeometry.js';
import { lengthInMeters, type ReliefOptions } from './relief.js';
import { sampleAt, type Sample } from './sampling.js';
import { Tile } from './Tile.js';
import { TileCache } from './TileCache.js';
import { TileLoader, type TileLoaderOptions, type TileRequest } from './TileLoader.js';
import {
  WebGLRenderer,
  type RendererOptions,
  type TileTexture,
  type ViewTransform,
} from './WebGLRenderer.js';
import { TileState, type RenderCallback } from './types.js';

/**
 * Manages rendering of a tiled zoomable image using WebGL.
 * Handles tile caching, GPU texture management, and fallback rendering.
 */
export class TiledImage {
  private readonly config: ZoomConfiguration;
  private readonly tileCache: TileCache;

  private readonly loader: TileLoader;
  private renderer: WebGLRenderer | null = null;
  private textureCache: Map<string, TileTexture> = new Map();
  private colorRange: [number, number] = [0, 1];
  private verticalExaggeration = 1;
  // Unit of the values as the first loaded tile states it
  private tileUnit: string | null = null;
  // Keys of the tiles the last rendered view shows or helpers asked for
  private viewTiles: Set<string> = new Set();
  // Tiles the last rendered view is drawn from, without those of helpers
  private drawnTiles: Tile[] = [];
  // The tile of the base level, which stands in for tiles that are missing
  private baseTile: Tile | null = null;
  // Tiles wanted beyond the view, by owner
  private extraTiles = new Map<string, TileAddress[]>();

  /** Callback invoked when tiles finish loading and need re-render */
  onTilesLoaded: RenderCallback | null = null;
  /** Callback invoked when a tile could not be loaded, after all retries */
  onTileError: ((error: Error) => void) | null = null;
  /** Callback invoked when isLoading() changes */
  onLoadingChange: ((loading: boolean) => void) | null = null;

  /**
   * Create a new TiledImage
   * @param config - The zoom configuration
   * @param cacheBytes - Memory budget for tiles, CPU and GPU (default: 256 MiB)
   * @param loaderOptions - Concurrency and retries of tile requests
   */
  constructor(config: ZoomConfiguration, cacheBytes?: number, loaderOptions?: TileLoaderOptions) {
    this.config = config;
    const baseLevel = config.geometry.baseLevel;
    this.tileCache = new TileCache({
      maxBytes: cacheBytes,
      sizeOf: (key, tile) => tile.byteSize() + (this.textureCache.get(key)?.bytes ?? 0),
      // Never evict the base level, so there is always something to draw,
      // nor the tiles of the current view: evicting those would refetch
      // them on the next frame, forever, if they exceed the budget
      isPinned: (key) =>
        Number(key.slice(0, key.indexOf('/'))) <= baseLevel || this.viewTiles.has(key),
    });
    this.tileCache.onEvict = (key, tile) => {
      this.deleteTexture(key);
      tile.clearCache();
    };
    this.loader = new TileLoader(config.reader, loaderOptions);
    this.loader.onSettled = (request, error) => {
      this.tileUnit ??= request.tile.unit;
      this.tileCache.updateSize(request.key);
      this.onTilesLoaded?.();
      if (error) this.onTileError?.(error);
    };
    this.loader.onLoadingChange = (loading) => this.onLoadingChange?.(loading);
  }

  /**
   * Initialize the WebGL renderer for a canvas
   */
  initRenderer(
    canvas: HTMLCanvasElement,
    palette: number[],
    minValue: number,
    maxValue: number,
    colors: RendererOptions = {},
  ): void {
    this.renderer = new WebGLRenderer(canvas, palette, colors);
    this.colorRange = [minValue, maxValue];
    // Textures died with the context; re-upload from the CPU cache on demand
    this.renderer.onContextRestored = () => {
      this.textureCache.clear();
      this.onTilesLoaded?.();
    };
  }

  /**
   * Update the color palette
   */
  setPalette(palette: number[]): void {
    this.renderer?.setPalette(palette);
  }

  /**
   * Update the value range mapped onto the palette, in physical units.
   * Tile textures hold stored values and are not re-uploaded.
   */
  setValueRange(minValue: number, maxValue: number): void {
    this.colorRange = [minValue, maxValue];
  }

  /**
   * Light the map from one direction (null: off)
   */
  setRelief(relief: Required<ReliefOptions> | null): void {
    this.renderer?.setRelief(relief);
  }

  /**
   * Height of one unit of the values, as a number of image pixels along x
   * and y: the factor that turns a difference of values between
   * neighbouring image pixels into a slope.
   *
   * It follows from the unit of the values and the pixel size. Where either
   * is unknown, the range of the values is taken to be a tenth of the
   * smaller side of the map, which gives a readable relief but no true
   * slopes.
   */
  pixelsPerUnit(): { x: number; y: number } {
    const { descriptor, geometry } = this.config;
    const ppm = descriptor.pixelsPerMeter;
    // Pyramids without the unit in the descriptor state it in their tiles
    const meters = lengthInMeters(descriptor.unit ?? this.tileUnit);
    if (ppm && meters !== null) {
      return { x: meters * ppm.Width, y: meters * ppm.Height };
    }
    const range = descriptor.colorbarRange;
    const span = range ? range.Maximum - range.Minimum : descriptor.encoding.scaleFactor;
    const assumed = span > 0 ? (0.1 * Math.min(geometry.width, geometry.height)) / span : 0;
    // Keep the aspect ratio of the pixels if it is known
    return { x: assumed, y: ppm ? (assumed * ppm.Height) / ppm.Width : assumed };
  }

  /**
   * Vertical exaggeration of the surface in the tilted view (default: 1)
   */
  setVerticalExaggeration(exaggeration: number): void {
    this.verticalExaggeration = exaggeration;
  }

  /**
   * Height of the surface above the reference plane in the tilted view, in
   * image pixels: z = (h - reference) * scale for a value h. The reference
   * is the middle of the range of the values; zMin and zMax bound z.
   */
  surfaceHeight(exaggeration = this.verticalExaggeration): {
    scale: number;
    reference: number;
    zMin: number;
    zMax: number;
  } {
    const [min, max] = valueRange(this.config.descriptor);
    const reference = (min + max) / 2;
    const scale = this.pixelsPerUnit().x * exaggeration;
    return { scale, reference, zMin: (min - reference) * scale, zMax: (max - reference) * scale };
  }

  /**
   * Level whose resolution best matches the view scale k (screen pixels per
   * image pixel)
   */
  levelForScale(k: number): number {
    const { minLevel, maxLevel } = this.config.geometry;
    return Math.max(minLevel, Math.min(maxLevel, Math.round(maxLevel + Math.log2(k))));
  }

  private deleteTexture(key: string): void {
    const texture = this.textureCache.get(key);
    if (texture) {
      this.renderer?.deleteTileTexture(texture);
      this.textureCache.delete(key);
    }
  }

  /**
   * Get or create a WebGL texture for a tile
   */
  private getTileTexture(tile: Tile, cacheKey: string): TileTexture | null {
    if (!this.renderer) return null;
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;
    const data = tile.getData();
    if (!data) return null;
    const texture = this.renderer.createTileTexture(data, tile.width, tile.height);
    this.textureCache.set(cacheKey, texture);
    this.tileCache.updateSize(cacheKey);
    return texture;
  }

  /**
   * Get a tile from the cache, creating it (pending) if needed
   */
  private getOrCreateTile({ level, col, row }: TileAddress): Tile {
    const cacheKey = TileCache.makeKey(level, row, col);
    let tile = this.tileCache.get(cacheKey);
    if (!tile) {
      const extent = this.config.geometry.tileExtent(level, col, row);
      tile = new Tile({
        expectedShape: { width: extent.x1 - extent.x0, height: extent.y1 - extent.y0 },
        encoding: this.config.descriptor.encoding,
      });
      this.tileCache.set(cacheKey, tile);
    }
    return tile;
  }

  private request(address: TileAddress, priority: number): TileRequest {
    return {
      key: TileCache.makeKey(address.level, address.row, address.col),
      ...address,
      priority,
      tile: this.getOrCreateTile(address),
    };
  }

  /**
   * Draw the part `clip` (image pixels) of the image from a ready tile
   */
  private drawTile(tile: Tile, address: TileAddress, clip: PixelRect): boolean {
    if (!this.renderer || !tile.isReady()) return false;
    const { level, col, row } = address;
    const texture = this.getTileTexture(tile, TileCache.makeKey(level, row, col));
    if (!texture) return false;
    const geometry = this.config.geometry;
    const extent = geometry.tileExtent(level, col, row);
    const { scaleFactor, addOffset } = tile.getEncoding();
    // t = (h - min) / (max - min) with h = addOffset + scaleFactor * v
    const [min, max] = this.colorRange;
    const width = max - min;
    const stride = geometry.stride(level);
    const perUnit = this.pixelsPerUnit();
    const surface = this.surfaceHeight();
    this.renderer.drawTile(texture, {
      stride,
      originX: extent.x0,
      originY: extent.y0,
      clip,
      scale: width > 0 ? scaleFactor / width : 0,
      offset: width > 0 ? (addOffset - min) / width : 0,
      // Neighbouring texels are `stride` image pixels apart
      slopeX: (scaleFactor * perUnit.x) / stride,
      slopeY: (scaleFactor * perUnit.y) / stride,
      // z = (h - reference) * scale with h = addOffset + scaleFactor * v
      heightScale: scaleFactor * surface.scale,
      heightOffset: (addOffset - surface.reference) * surface.scale,
    });
    return true;
  }

  /** Part of the image a tile's core covers, in image pixels */
  private coreInImage({ level, col, row }: TileAddress): PixelRect {
    const geometry = this.config.geometry;
    const core = geometry.tileCore(level, col, row);
    const s = geometry.stride(level);
    return {
      x0: core.x0 * s,
      y0: core.y0 * s,
      x1: Math.min(core.x1 * s, geometry.width),
      y1: Math.min(core.y1 * s, geometry.height),
    };
  }

  /**
   * Draw the region of a missing tile from the nearest cached coarser level
   */
  private drawFallback(address: TileAddress, clip: PixelRect): boolean {
    const geometry = this.config.geometry;
    for (let level = address.level - 1; level >= 0; level--) {
      // Tile cores at coarser levels contain whole cores of finer levels
      const s = geometry.stride(level);
      const parent = geometry.tileAt(level, clip.x0 / s, clip.y0 / s);
      const tile = this.tileCache.get(TileCache.makeKey(level, parent.row, parent.col));
      if (tile && this.drawTile(tile, parent, clip)) return true;
    }
    return false;
  }

  /**
   * Render the view `screen = k * image + (tx, ty)` to the canvas
   */
  render(canvas: HTMLCanvasElement, view: ViewTransform): void {
    if (!this.renderer) {
      throw new Error('TiledImage.render: renderer not initialized');
    }
    const geometry = this.config.geometry;
    const camera: Camera = { rotation: 0, tilt: 0, ...view };
    const surface = this.surfaceHeight();
    this.renderer.beginFrame(
      camera,
      geometry,
      Math.hypot(geometry.width, geometry.height) + (surface.zMax - surface.zMin),
    );

    const level = this.levelForScale(view.k);
    // In the tilted view, high and low points show away from their position
    const visible = isPlain(camera)
      ? footprint(camera, canvas.width, canvas.height)
      : footprint(camera, canvas.width, canvas.height, surface.zMin, surface.zMax);
    const addresses = geometry.tilesInRect(level, visible);
    // Pin the tiles in view and those helpers asked for before touching the
    // cache, or they could be evicted and refetched
    this.viewTiles = new Set(
      [...addresses, ...[...this.extraTiles.values()].flat()].map((a) =>
        TileCache.makeKey(a.level, a.row, a.col),
      ),
    );

    // The base level loads first, then visible tiles from the centre out
    const requests: TileRequest[] = [];
    const base = geometry.baseLevel;
    this.baseTile = null;
    if (level > base) {
      const request = this.request({ level: base, col: 0, row: 0 }, -1);
      this.baseTile = request.tile;
      requests.push(request);
    }
    const cx = (visible.x0 + visible.x1) / 2;
    const cy = (visible.y0 + visible.y1) / 2;
    for (const address of addresses) {
      const clip = this.coreInImage(address);
      const dx = (clip.x0 + clip.x1) / 2 - cx;
      const dy = (clip.y0 + clip.y1) / 2 - cy;
      const request = this.request(address, dx * dx + dy * dy);
      requests.push(request);
      if (!this.drawTile(request.tile, address, clip)) {
        this.drawFallback(address, clip);
      }
    }
    this.drawnTiles = requests.map((r) => r.tile).filter((tile) => tile !== this.baseTile);
    // Tiles helpers need beyond the view load after the visible ones
    const wanted = new Set(requests.map((r) => r.key));
    let priority = Number.MAX_SAFE_INTEGER / 2;
    for (const addresses of this.extraTiles.values()) {
      for (const address of addresses) {
        const request = this.request(address, priority++);
        if (!wanted.has(request.key)) {
          wanted.add(request.key);
          requests.push(request);
        }
      }
    }
    this.renderer.endFrame();
    this.loader.update(requests);
    // Tiles that left the view are no longer pinned
    this.tileCache.trim();
  }

  /**
   * Smooth the tilted or rotated view (see WebGLRenderer.setAntialias)
   */
  setAntialias(antialias: boolean): void {
    this.renderer?.setAntialias(antialias);
  }

  /**
   * Keep tiles loaded beyond the view, e.g. along a cross-section. Replaces
   * the tiles previously requested by the same owner.
   */
  setExtraTiles(owner: string, addresses: TileAddress[]): void {
    if (addresses.length === 0) this.extraTiles.delete(owner);
    else this.extraTiles.set(owner, addresses);
  }

  /**
   * Whether tiles are on their way, for the view or for helpers: queued, or
   * requested. Requests that were cancelled because their tiles left the
   * view do not count.
   */
  isLoading(): boolean {
    return this.loader.loading;
  }

  /**
   * Whether tiles the last rendered view is drawn from are still to load.
   * Unlike isLoading(), this ignores the tiles of helpers and requests of
   * earlier views that have not ended yet.
   */
  isViewLoading(): boolean {
    const loading = (tile: Tile) => {
      const state = tile.getState();
      return state === TileState.Pending || state === TileState.Loading;
    };
    if (this.drawnTiles.some(loading)) return true;
    // The base level only shows where a tile could not be loaded
    return (
      this.baseTile !== null &&
      loading(this.baseTile) &&
      this.drawnTiles.some((tile) => !tile.isReady())
    );
  }

  /** Whether the WebGL context is lost, so that nothing can be drawn */
  isContextLost(): boolean {
    return this.renderer?.contextLost ?? true;
  }

  /**
   * Load tiles that failed again when they are next drawn
   */
  retryFailed(): void {
    for (const tile of this.tileCache.values()) {
      if (tile.getState() === TileState.Error) tile.setState(TileState.Pending);
    }
  }

  /**
   * Clear the tile cache
   */
  clearCache(): void {
    this.tileCache.clear();
    this.clearTextureCache();
  }

  /**
   * Clear only the texture cache (keeps tile data)
   */
  private clearTextureCache(): void {
    if (this.renderer) {
      for (const texture of this.textureCache.values()) {
        this.renderer.deleteTileTexture(texture);
      }
    }
    this.textureCache.clear();
  }

  /**
   * Value at an image position from the finest level in memory; does not
   * fetch tiles or change their recency in the cache
   */
  sampleAt(imageX: number, imageY: number, maxLevel?: number): Sample | null {
    return sampleAt(
      this.config.geometry,
      (level, col, row) => this.tileCache.peek(TileCache.makeKey(level, row, col)),
      imageX,
      imageY,
      maxLevel,
    );
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { tileCount: number; textureCount: number; bytes: number } {
    return {
      tileCount: this.tileCache.size,
      textureCount: this.textureCache.size,
      bytes: this.tileCache.bytes,
    };
  }

  /**
   * Clean up resources
   */
  dispose(releaseContext = false): void {
    this.loader.dispose();
    this.clearCache();
    // These hold the decoded values of the last view
    this.drawnTiles = [];
    this.baseTile = null;
    this.renderer?.dispose(releaseContext);
    this.renderer = null;
  }
}
