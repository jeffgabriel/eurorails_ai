import { useDemandMarksStore } from '../lobby/store/demandMarks.store';
import { authenticatedFetch } from '../services/authenticatedFetch';

jest.mock('../services/authenticatedFetch', () => ({
  authenticatedFetch: jest.fn(),
}));

const mockFetch = authenticatedFetch as jest.Mock;
const ok = (marks: object): unknown => ({ ok: true, json: async () => ({ marks }) });
const store = (): ReturnType<typeof useDemandMarksStore.getState> => useDemandMarksStore.getState();

describe('demand marks store (#380)', () => {
  beforeEach(() => {
    useDemandMarksStore.setState({ gameId: 'game-1', marks: {} });
  });

  afterEach(() => {
    mockFetch.mockReset();
  });

  it('should load the marks of a game', async () => {
    mockFetch.mockResolvedValue(ok({ 17: 2 }));

    await store().load('game-1');

    expect(mockFetch.mock.calls[0][0]).toContain('/api/players/game-1/demand-marks');
    expect(store().marks).toEqual({ 17: 2 });
  });

  it('should show a check at once and save it', async () => {
    mockFetch.mockResolvedValue(ok({ 17: 1 }));

    const saved = store().setMark(17, 1);

    expect(store().marks).toEqual({ 17: 1 });
    await saved;
    const [, init] = mockFetch.mock.calls[0];
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ cardId: 17, demandIndex: 1 });
  });

  it('should send quick taps in order and ignore what arrives in between', async () => {
    const answers: Array<(value: unknown) => void> = [];
    mockFetch.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));

    const first = store().setMark(17, 1);
    const second = store().setMark(17, null);
    await Promise.resolve();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    answers[0](ok({ 17: 1 }));
    await first;
    store().receive('game-1', { 17: 1 });
    expect(store().marks).toEqual({});

    await Promise.resolve();
    answers[1](ok({}));
    await second;
    expect(store().marks).toEqual({});
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({ cardId: 17, demandIndex: null });
  });

  it('should take marks from another device, but only for this game', () => {
    store().receive('game-1', { 5: 0 });
    store().receive('game-2', { 9: 2 });

    expect(store().marks).toEqual({ 5: 0 });
  });

  it('should drop a loaded answer that is older than a check made meanwhile', async () => {
    let answerLoad: (value: unknown) => void = () => undefined;
    mockFetch.mockImplementationOnce(() => new Promise((resolve) => { answerLoad = resolve; }));
    const load = store().load('game-1');
    mockFetch.mockResolvedValue(ok({ 17: 1 }));
    await store().setMark(17, 1);

    answerLoad(ok({}));
    await load;

    expect(store().marks).toEqual({ 17: 1 });
  });

  it('should keep the check, and keep working, when saving fails', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetch.mockRejectedValueOnce(new Error('offline'));

    await store().setMark(17, 1);
    expect(store().marks).toEqual({ 17: 1 });

    store().receive('game-1', { 5: 0 });
    expect(store().marks).toEqual({ 5: 0 });
    logged.mockRestore();
  });

  describe('checks saved in the browser before they moved to the server', () => {
    const key = 'eurorails.demandMarks.v1.game-1.player-1';
    const saveInBrowser = (marks: object): void => {
      window.localStorage.setItem(key, JSON.stringify({ v: 1, marks }));
    };
    const puts = (): Array<{ cardId: number; demandIndex: number }> =>
      mockFetch.mock.calls
        .filter(([, init]) => init?.method === 'PUT')
        .map(([, init]) => JSON.parse(init.body));

    // The test setup stubs browser storage with empty mocks; back it with a map here.
    let stored: Map<string, string>;
    const storage = window.localStorage as jest.Mocked<Storage>;

    beforeEach(() => {
      stored = new Map();
      storage.getItem.mockImplementation((k: string) => stored.get(k) ?? null);
      storage.setItem.mockImplementation((k: string, value: string) => { stored.set(k, value); });
      storage.removeItem.mockImplementation((k: string) => { stored.delete(k); });
    });

    afterEach(() => {
      storage.getItem.mockReset();
      storage.setItem.mockReset();
      storage.removeItem.mockReset();
    });

    it('should upload them once and forget the browser copy', async () => {
      saveInBrowser({ 17: 2, 30: 0 });
      mockFetch
        .mockResolvedValueOnce(ok({}))
        .mockResolvedValueOnce(ok({ 17: 2 }))
        .mockResolvedValueOnce(ok({ 17: 2, 30: 0 }));

      await store().load('game-1', 'player-1');

      expect(puts()).toEqual([{ cardId: 17, demandIndex: 2 }, { cardId: 30, demandIndex: 0 }]);
      expect(store().marks).toEqual({ 17: 2, 30: 0 });
      expect(window.localStorage.getItem(key)).toBeNull();

      mockFetch.mockResolvedValue(ok({ 17: 2, 30: 0 }));
      await store().load('game-1', 'player-1');
      expect(puts()).toHaveLength(2);
    });

    it('should keep the server check when both have one for a card', async () => {
      saveInBrowser({ 17: 2 });
      mockFetch.mockResolvedValueOnce(ok({ 17: 0 }));

      await store().load('game-1', 'player-1');

      expect(puts()).toEqual([]);
      expect(store().marks).toEqual({ 17: 0 });
      expect(window.localStorage.getItem(key)).toBeNull();
    });

    it('should skip cleared checks and cards that left the hand', async () => {
      saveInBrowser({ 17: null, 30: 1, 41: 2 });
      mockFetch
        .mockResolvedValueOnce(ok({}))
        .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({}) })
        .mockResolvedValueOnce(ok({ 41: 2 }));

      await store().load('game-1', 'player-1');

      expect(puts()).toEqual([{ cardId: 30, demandIndex: 1 }, { cardId: 41, demandIndex: 2 }]);
      expect(store().marks).toEqual({ 41: 2 });
      expect(window.localStorage.getItem(key)).toBeNull();
    });

    it('should keep the browser copy when the upload fails, to try again', async () => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      saveInBrowser({ 17: 2 });
      mockFetch.mockResolvedValueOnce(ok({})).mockRejectedValueOnce(new Error('offline'));

      await store().load('game-1', 'player-1');

      expect(window.localStorage.getItem(key)).not.toBeNull();
      logged.mockRestore();
    });

    it('should leave the browser copy alone when the marks could not be loaded', async () => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      saveInBrowser({ 17: 2 });
      mockFetch.mockRejectedValueOnce(new Error('offline'));

      await store().load('game-1', 'player-1');

      expect(puts()).toEqual([]);
      expect(window.localStorage.getItem(key)).not.toBeNull();
      logged.mockRestore();
    });
  });
});
