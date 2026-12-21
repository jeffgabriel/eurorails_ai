/**
 * loadPerformance — game-load timing marks and a texture memory report.
 *
 * Marks are always recorded (one `performance.mark` each, so they also show in
 * the DevTools Performance panel). The report is only produced when device
 * diagnostics are on (`?diag=1`, see deviceDiagnostics.ts): it is printed to
 * the browser console and sent through the diagnostics log as `perf.*`
 * entries.
 *
 * How to use the numbers: docs/performance-testing.md.
 */

import { diag } from './deviceDiagnostics';

/** Prefix of every `performance.mark` this module writes. */
export const LOAD_MARK_PREFIX = 'eurorails:';

/** Game-load milestones, in the order they happen. */
export type LoadMark =
  | 'game-chunk-requested'
  | 'game-chunk-loaded'
  | 'preload-start'
  | 'preload-end'
  | 'first-frame';

const LOAD_MARKS: LoadMark[] = [
  'game-chunk-requested',
  'game-chunk-loaded',
  'preload-start',
  'preload-end',
  'first-frame',
];

/** Bytes per pixel of an uncompressed RGBA texture. */
const BYTES_PER_PIXEL = 4;
/** Largest texture side some devices accept; larger textures fail or are downscaled there. */
export const SAFE_TEXTURE_SIDE = 4096;
/** Entries per `perf.textures` diagnostics entry (the diagnostics log caps arrays at 20). */
const TEXTURE_LOG_CHUNK = 20;

/** Milliseconds since navigation start for each milestone, plus the spans between them. */
export interface LoadTimings {
  marks: Record<LoadMark, number | null>;
  /** game-chunk-requested → game-chunk-loaded */
  chunkLoadMs: number | null;
  /** preload-start → preload-end (asset download and decode) */
  preloadMs: number | null;
  /** preload-end → first-frame (game state fetch, board build) */
  createMs: number | null;
  /** game-chunk-requested → first-frame */
  totalMs: number | null;
}

/** One texture in the texture manager. */
export interface TextureMemoryEntry {
  key: string;
  width: number;
  height: number;
  /** Estimated bytes: width x height x 4, summed over the texture's sources. */
  bytes: number;
}

/** All textures in the texture manager, largest first. */
export interface TextureMemoryReport {
  count: number;
  totalBytes: number;
  totalMB: number;
  /** Keys of textures with a side above SAFE_TEXTURE_SIDE. */
  oversized: string[];
  textures: TextureMemoryEntry[];
}

/** Totals of the resources the page has requested so far (Resource Timing). */
export interface ResourceSummary {
  count: number;
  /** Bytes over the network; 0 for a resource served from cache. */
  transferBytes: number;
  /** Size after decompression. */
  decodedBytes: number;
  /** Resources served without a network transfer. */
  fromCache: number;
}

/** The part of Phaser's TextureManager this module reads. */
export interface TextureManagerLike {
  getTextureKeys: () => string[];
  get: (key: string) => { source?: Array<{ width: number; height: number }> } | null | undefined;
}

/** The part of Phaser.Game this module reads. */
export interface PerfGameLike {
  textures?: TextureManagerLike;
  events?: { once: (event: string, fn: () => void) => unknown };
}

const markTimes = new Map<LoadMark, number>();
/** True from the first reportAfterFirstFrame call on, so only one listener is ever registered. */
let firstFrameRequested = false;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function toMB(bytes: number): number {
  return round1(bytes / (1024 * 1024));
}

/**
 * Record a load milestone. Only the first call for each name counts, so a
 * scene restart does not overwrite the page's first load.
 */
export function markLoad(name: LoadMark): void {
  if (markTimes.has(name)) return;
  if (typeof performance === 'undefined' || typeof performance.now !== 'function') return;
  markTimes.set(name, performance.now());
  try {
    if (typeof performance.mark === 'function') performance.mark(`${LOAD_MARK_PREFIX}${name}`);
  } catch {
    // User Timing unavailable — the in-memory time is enough for the report.
  }
}

function span(from: LoadMark, to: LoadMark): number | null {
  const a = markTimes.get(from);
  const b = markTimes.get(to);
  return a === undefined || b === undefined ? null : round1(b - a);
}

/** Read the recorded milestones and the spans between them. */
export function collectLoadTimings(): LoadTimings {
  const marks = {} as Record<LoadMark, number | null>;
  for (const name of LOAD_MARKS) {
    const t = markTimes.get(name);
    marks[name] = t === undefined ? null : round1(t);
  }
  return {
    marks,
    chunkLoadMs: span('game-chunk-requested', 'game-chunk-loaded'),
    preloadMs: span('preload-start', 'preload-end'),
    createMs: span('preload-end', 'first-frame'),
    totalMs: span('game-chunk-requested', 'first-frame'),
  };
}

/** List every texture in the texture manager with its estimated memory, largest first. */
export function collectTextureReport(textures: TextureManagerLike): TextureMemoryReport {
  const entries: TextureMemoryEntry[] = [];
  for (const key of textures.getTextureKeys()) {
    const sources = textures.get(key)?.source ?? [];
    let width = 0;
    let height = 0;
    let bytes = 0;
    for (const source of sources) {
      width = Math.max(width, source.width);
      height = Math.max(height, source.height);
      bytes += source.width * source.height * BYTES_PER_PIXEL;
    }
    entries.push({ key, width, height, bytes });
  }
  entries.sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));
  const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  return {
    count: entries.length,
    totalBytes,
    totalMB: toMB(totalBytes),
    oversized: entries
      .filter((e) => e.width > SAFE_TEXTURE_SIDE || e.height > SAFE_TEXTURE_SIDE)
      .map((e) => e.key),
    textures: entries,
  };
}

/** Total the resources requested so far, or null where Resource Timing is unavailable. */
export function collectResourceSummary(): ResourceSummary | null {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return null;
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  const summary: ResourceSummary = { count: resources.length, transferBytes: 0, decodedBytes: 0, fromCache: 0 };
  for (const r of resources) {
    summary.transferBytes += r.transferSize || 0;
    summary.decodedBytes += r.decodedBodySize || 0;
    if (!r.transferSize && r.decodedBodySize) summary.fromCache += 1;
  }
  return summary;
}

/** JS heap in use, in MB (Chrome only), or null. */
function usedHeapMB(): number | null {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
  return typeof memory?.usedJSHeapSize === 'number' ? toMB(memory.usedJSHeapSize) : null;
}

/**
 * Print load timings and texture memory, and send them through the
 * diagnostics log. No-op unless diagnostics are enabled.
 */
export function reportLoadPerformance(game: PerfGameLike): void {
  if (!diag.isEnabled()) return;

  const timings = collectLoadTimings();
  const resources = collectResourceSummary();
  const heapMB = usedHeapMB();
  diag.log('perf', 'loadTimings', { ...timings, heapMB });
  if (resources) diag.log('perf', 'resources', { ...resources });
  console.log('[perf] load timings (ms)', timings);
  if (resources) console.log('[perf] resources', resources, 'JS heap MB', heapMB);

  if (!game.textures) return;
  const report = collectTextureReport(game.textures);
  diag.log('perf', 'textureTotal', {
    count: report.count,
    totalBytes: report.totalBytes,
    totalMB: report.totalMB,
    oversized: report.oversized,
  });
  for (let i = 0; i < report.textures.length; i += TEXTURE_LOG_CHUNK) {
    diag.log('perf', 'textures', {
      from: i,
      list: report.textures.slice(i, i + TEXTURE_LOG_CHUNK).map((e) => ({ key: e.key, w: e.width, h: e.height, bytes: e.bytes })),
    });
  }
  console.log(`[perf] textures: ${report.count}, estimated ${report.totalMB} MB`, { oversized: report.oversized });
  if (typeof console.table === 'function') console.table(report.textures);
}

/**
 * Mark the next rendered frame as the game's first frame, then report.
 * Call once the board has been built.
 */
export function reportAfterFirstFrame(game: PerfGameLike): void {
  if (firstFrameRequested || !game.events) return;
  firstFrameRequested = true;
  // 'postrender' is Phaser.Core.Events.POST_RENDER
  game.events.once('postrender', () => {
    markLoad('first-frame');
    reportLoadPerformance(game);
  });
}

/** Forget all recorded milestones (tests only). */
export function _resetLoadPerformanceForTests(): void {
  markTimes.clear();
  firstFrameRequested = false;
}
