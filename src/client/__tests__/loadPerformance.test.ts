import {
  _getStateForTests,
  _resetForTests,
  initDeviceDiagnostics,
} from '../utils/deviceDiagnostics';
import {
  _resetLoadPerformanceForTests,
  collectLoadTimings,
  collectTextureReport,
  markLoad,
  reportAfterFirstFrame,
  reportLoadPerformance,
  TextureManagerLike,
} from '../utils/loadPerformance';

jest.mock('../services/authenticatedFetch', () => ({
  authenticatedFetch: jest.fn(),
}));
jest.mock('../config/apiConfig', () => ({
  config: { apiBaseUrl: 'http://api.test' },
}));

function makeTextures(sizes: Record<string, Array<[number, number]>>): TextureManagerLike {
  return {
    getTextureKeys: (): string[] => Object.keys(sizes),
    get: (key: string) => ({ source: sizes[key].map(([width, height]) => ({ width, height })) }),
  };
}

function enableDiagnostics(): void {
  window.history.replaceState({}, '', '/game/11111111-2222-4333-8444-555555555555?diag=1');
  initDeviceDiagnostics({ attachListeners: false, showOverlay: false });
}

describe('loadPerformance', () => {
  let nowSpy: jest.SpyInstance<number, []>;
  let logSpy: jest.SpyInstance;
  let tableSpy: jest.SpyInstance;

  beforeEach(() => {
    _resetForTests();
    _resetLoadPerformanceForTests();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
    nowSpy = jest.spyOn(performance, 'now');
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    tableSpy = jest.spyOn(console, 'table').mockImplementation(() => undefined);
  });

  afterEach(() => {
    _resetForTests();
    _resetLoadPerformanceForTests();
    nowSpy.mockRestore();
    logSpy.mockRestore();
    tableSpy.mockRestore();
  });

  describe('load timings', () => {
    it('reports each milestone and the spans between them', () => {
      nowSpy.mockReturnValueOnce(100);
      markLoad('game-chunk-requested');
      nowSpy.mockReturnValueOnce(900);
      markLoad('game-chunk-loaded');
      nowSpy.mockReturnValueOnce(1000);
      markLoad('preload-start');
      nowSpy.mockReturnValueOnce(4000);
      markLoad('preload-end');
      nowSpy.mockReturnValueOnce(5500);
      markLoad('first-frame');

      expect(collectLoadTimings()).toEqual({
        marks: {
          'game-chunk-requested': 100,
          'game-chunk-loaded': 900,
          'preload-start': 1000,
          'preload-end': 4000,
          'first-frame': 5500,
        },
        chunkLoadMs: 800,
        preloadMs: 3000,
        createMs: 1500,
        totalMs: 5400,
      });
    });

    it('keeps the first time when a milestone is marked again', () => {
      nowSpy.mockReturnValueOnce(100);
      markLoad('preload-start');
      nowSpy.mockReturnValueOnce(7000);
      markLoad('preload-start');
      expect(collectLoadTimings().marks['preload-start']).toBe(100);
    });

    it('reports null for milestones that have not happened', () => {
      nowSpy.mockReturnValueOnce(100);
      markLoad('preload-start');
      const timings = collectLoadTimings();
      expect(timings.marks['preload-end']).toBeNull();
      expect(timings.preloadMs).toBeNull();
      expect(timings.totalMs).toBeNull();
    });
  });

  describe('texture report', () => {
    it('estimates width x height x 4 per texture, largest first, with a total', () => {
      const report = collectTextureReport(makeTextures({
        small: [[10, 10]],
        'world-map': [[5290, 4109]],
        medium: [[100, 50]],
      }));

      expect(report.textures).toEqual([
        { key: 'world-map', width: 5290, height: 4109, bytes: 5290 * 4109 * 4 },
        { key: 'medium', width: 100, height: 50, bytes: 20000 },
        { key: 'small', width: 10, height: 10, bytes: 400 },
      ]);
      expect(report.count).toBe(3);
      expect(report.totalBytes).toBe(5290 * 4109 * 4 + 20000 + 400);
      expect(report.totalMB).toBe(82.9);
    });

    it('lists textures with a side above 4096 px', () => {
      const report = collectTextureReport(makeTextures({
        wide: [[4097, 10]],
        tall: [[10, 5000]],
        atLimit: [[4096, 4096]],
      }));
      expect(report.oversized.sort()).toEqual(['tall', 'wide']);
    });

    it('sums every source of a multi-source texture', () => {
      const report = collectTextureReport(makeTextures({ atlas: [[10, 10], [20, 5]] }));
      expect(report.textures[0]).toEqual({ key: 'atlas', width: 20, height: 10, bytes: 800 });
    });
  });

  describe('reporting', () => {
    const textures = makeTextures(
      Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`t${i}`, [[i + 1, 1]] as Array<[number, number]>])),
    );

    it('does nothing when diagnostics are off', () => {
      reportLoadPerformance({ textures });
      expect(_getStateForTests().queue).toHaveLength(0);
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('logs timings, the texture total and every texture when diagnostics are on', () => {
      enableDiagnostics();
      reportLoadPerformance({ textures });

      const perf = _getStateForTests().queue.filter((e) => e.cat === 'perf');
      expect(perf.some((e) => e.ev === 'loadTimings')).toBe(true);
      const total = perf.find((e) => e.ev === 'textureTotal');
      expect(total?.data).toMatchObject({ count: 45, totalBytes: (45 * 46 / 2) * 4 });

      // Lists are split so the diagnostics log's 20-item array cap drops nothing.
      const listed = perf
        .filter((e) => e.ev === 'textures')
        .flatMap((e) => (e.data as { list: Array<{ key: string }> }).list);
      expect(listed).toHaveLength(45);
      expect(listed.every((entry) => typeof entry === 'object')).toBe(true);
      expect(tableSpy).toHaveBeenCalledTimes(1);
    });

    it('marks the first frame and reports once, on the next render', () => {
      enableDiagnostics();
      const listeners: Array<() => void> = [];
      const game = {
        textures,
        events: { once: jest.fn((_event: string, fn: () => void) => listeners.push(fn)) },
      };

      reportAfterFirstFrame(game);
      expect(game.events.once).toHaveBeenCalledWith('postrender', expect.any(Function));
      expect(collectLoadTimings().marks['first-frame']).toBeNull();

      // A scene restart before the frame renders must not add a second listener.
      reportAfterFirstFrame(game);
      expect(game.events.once).toHaveBeenCalledTimes(1);

      listeners[0]();
      expect(collectLoadTimings().marks['first-frame']).not.toBeNull();
      expect(_getStateForTests().queue.filter((e) => e.ev === 'textureTotal')).toHaveLength(1);

      // A scene restart must not report a second "first" frame.
      reportAfterFirstFrame(game);
      expect(game.events.once).toHaveBeenCalledTimes(1);
    });
  });
});
