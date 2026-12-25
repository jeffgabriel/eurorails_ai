/**
 * Unit tests for PlayerService × EventCardService integration (BE-005).
 *
 * Verifies that:
 * - deliverLoadForUser calls EventCardService.processEventCard when an event card is drawn
 * - discardHandCore calls EventCardService.processEventCard for each event card drawn during
 *   the 3-card replacement loop
 * - After processEventCard returns, the event card is discarded and exactly one replacement
 *   card is drawn (for single-draw paths like deliverLoadForUser)
 */

import { PlayerService } from '../services/playerService';
// DemandDeckService is mocked below; alias the shared mock instance the factory exposes.
const demandDeckService = jest.requireMock('../services/demandDeckService').demandDeckService as Record<string, jest.Mock>;
import { EventCardService } from '../services/EventCardService';
import { emitToGame } from '../services/socketService';

// Mock socketService to prevent real socket emissions
jest.mock('../services/socketService', () => ({
  emitTurnChange: jest.fn(),
  emitStatePatch: jest.fn().mockResolvedValue(undefined),
  emitEventCardDrawn: jest.fn(),
  emitEventEffectApplied: jest.fn(),
  emitEventEffectExpired: jest.fn(),
  emitToGame: jest.fn(),
}));

const mockEmitToGame = emitToGame as jest.Mock;

// Mock the database module
jest.mock('../db/index', () => {
  const mockClient = {
    query: jest.fn(),
    release: jest.fn(),
  };
  return {
    db: {
      connect: jest.fn().mockResolvedValue(mockClient),
      // Default: return empty rows so activeEffectManager queries don't fail
      query: jest.fn().mockResolvedValue({ rows: [] }),
    },
    __mockClient: mockClient,
  };
});

// Mock DemandDeckService
jest.mock('../services/demandDeckService', () => {
  // getCard is a static definitional accessor; share one fn so tests that
  // configure it (via the instance alias) also drive the static call.
  const getCard = jest.fn();
  const instance = {
    discardCard: jest.fn(),
    discardEventCard: jest.fn(),
    drawCard: jest.fn(),
    getCard,
    persist: jest.fn(),
  };
  return {
    demandDeckService: instance,
    DemandDeckService: {
      getCard,
      loadForGame: jest.fn(async () => instance),
      destroyInstance: jest.fn(),
      destroyAllInstances: jest.fn(),
    },
  };
});

// Mock EventCardService — prevents real DB calls during event card processing
jest.mock('../services/EventCardService', () => ({
  EventCardService: {
    processEventCard: jest.fn().mockResolvedValue({
      cardId: 0,
      cardType: 'Strike',
      drawingPlayerId: '',
      affectedZone: [],
      perPlayerEffects: [],
      floodSegmentsRemoved: [],
    }),
  },
}));

const { __mockClient: mockClient } = jest.requireMock('../db/index') as {
  __mockClient: { query: jest.Mock; release: jest.Mock };
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDemandCard(id: number, city = 'Paris', resource = 'Coal', payment = 10) {
  return {
    type: 'demand' as const,
    card: { id, demands: [{ city, resource, payment }] },
  };
}

function makeEventCard(id: number) {
  return {
    type: 'event' as const,
    card: {
      id,
      type: 'Strike' as const,
      title: 'Strike!',
      description: 'Test event card',
      effectConfig: { type: 'Strike' as const, variant: 'coastal' as const, coastalRadius: 3 },
    },
  };
}

// ── Tests: discardHandCore (via discardHandForPlayer) ─────────────────────────
// These tests use discardHandForPlayer which has simpler DB setup requirements

describe('PlayerService.discardHandForPlayer × EventCardService (BE-005)', () => {
  const gameId = 'game-002';
  const playerId = 'player-002';

  beforeEach(() => {
    jest.clearAllMocks();
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return Promise.resolve();
      // SELECT hand FOR UPDATE
      if (sql.includes('SELECT hand')) {
        return Promise.resolve({ rows: [{ hand: [1, 2, 3] }] });
      }
      if (sql.includes('UPDATE players')) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  it('calls EventCardService.processEventCard when an event card is drawn during hand replacement', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    await PlayerService.discardHandForPlayer(gameId, playerId);

    expect(EventCardService.processEventCard).toHaveBeenCalledTimes(1);
    expect(EventCardService.processEventCard).toHaveBeenCalledWith(
      gameId,
      expect.objectContaining({ id: 121 }),
      playerId,
      expect.anything(), // client
    );
  });

  it('calls EventCardService.processEventCard for each event card in the replacement loop', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeEventCard(122))
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    await PlayerService.discardHandForPlayer(gameId, playerId);

    expect(EventCardService.processEventCard).toHaveBeenCalledTimes(2);
    expect(EventCardService.processEventCard).toHaveBeenCalledWith(
      gameId,
      expect.objectContaining({ id: 121 }),
      playerId,
      expect.anything(),
    );
    expect(EventCardService.processEventCard).toHaveBeenCalledWith(
      gameId,
      expect.objectContaining({ id: 122 }),
      playerId,
      expect.anything(),
    );
  });

  it('discards each event card after processing it', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    await PlayerService.discardHandForPlayer(gameId, playerId);

    expect(demandDeckService.discardEventCard).toHaveBeenCalledWith(121);
  });

  it('continues drawing demand cards after event card until 3 are collected', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(125))
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    const result = await PlayerService.discardHandForPlayer(gameId, playerId);

    expect(result.newHandIds).toEqual([10, 20, 30]);
    // drawCard: 1 event + 3 demand = 4 calls total
    expect(demandDeckService.drawCard).toHaveBeenCalledTimes(4);
  });

  it('does not call EventCardService.processEventCard when only demand cards are drawn', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    await PlayerService.discardHandForPlayer(gameId, playerId);

    expect(EventCardService.processEventCard).not.toHaveBeenCalled();
  });

  it('passes the active transaction client to processEventCard', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(125))
      .mockReturnValueOnce(makeDemandCard(10))
      .mockReturnValueOnce(makeDemandCard(20))
      .mockReturnValueOnce(makeDemandCard(30));

    await PlayerService.discardHandForPlayer(gameId, playerId);

    const callArgs = (EventCardService.processEventCard as jest.Mock).mock.calls[0];
    // 4th argument should be the mockClient (the active PoolClient transaction)
    expect(callArgs[3]).toBe(mockClient);
  });
});

// ── Tests: deliverLoadForUser ─────────────────────────────────────────────────
// These tests use deliverLoadForUser with full DB mock setup for its validation path

describe('PlayerService.deliverLoadForUser × EventCardService (BE-005)', () => {
  const gameId = 'game-001';
  const userId = 'user-001';
  const city = 'Paris';
  const resource = 'Coal';
  const cardId = 5;
  const playerId = 'player-001';

  beforeEach(() => {
    jest.clearAllMocks();

    // Set up getCard mock to return a valid demand card matching the delivery
    (demandDeckService.getCard as jest.Mock).mockReturnValue({
      id: cardId,
      demands: [{ city, resource, payment: 10 }],
    });

    // Set up comprehensive DB mock for deliverLoadForUser path
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      // Player row with FOR UPDATE
      if (sql.includes('SELECT id, money')) {
        return Promise.resolve({
          rows: [{
            id: playerId,
            money: 50,
            debtOwed: 0,
            hand: [cardId, 2, 3],
            loads: [resource],
            turnNumber: 1,
            // The train is in Paris: deliveries require it (#312)
            position_row: 29,
            position_col: 32,
          }],
        });
      }
      // Game row for current_player_index
      if (sql.includes('SELECT current_player_index')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      // Active player query
      if (sql.includes('SELECT id FROM players WHERE game_id')) {
        return Promise.resolve({ rows: [{ id: playerId }] });
      }
      // The hand write reads back the settled money/loads/debt.
      if (sql.includes('RETURNING money')) {
        return Promise.resolve({ rows: [{ money: 100, loads: [], debt_owed: 0 }] });
      }
      // UPDATE players, INSERT INTO turn_actions
      if (sql.includes('UPDATE players') || sql.includes('INSERT INTO turn_actions')) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    });
  });

  it('calls EventCardService.processEventCard when an event card is drawn during hand replacement', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    expect(EventCardService.processEventCard).toHaveBeenCalledTimes(1);
    expect(EventCardService.processEventCard).toHaveBeenCalledWith(
      gameId,
      expect.objectContaining({ id: 121 }),
      playerId,
      expect.anything(), // client
    );
  });

  it('settles the delivery before the draw and does not overwrite what a drawn event changed', async () => {
    // Excess Profit Tax / Derailment rewrite the drawer's money and loads inside
    // processEventCard. Writing pre-draw values afterwards would undo them.
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(124))
      .mockReturnValueOnce(makeDemandCard(99));

    const order: string[] = [];
    const baseQuery = mockClient.query.getMockImplementation() as (sql: string) => Promise<unknown>;
    mockClient.query.mockImplementation((sql: string) => {
      if (sql.includes('RETURNING money')) {
        order.push('hand-write');
        // The tax (20M) already came off the settled 60M.
        return Promise.resolve({ rows: [{ money: 40, loads: [], debt_owed: 0 }] });
      }
      if (sql.includes('UPDATE players')) {
        order.push(sql.includes('money = $1') ? 'settle-write' : 'other-player-write');
      }
      return baseQuery(sql);
    });
    (EventCardService.processEventCard as jest.Mock).mockImplementationOnce(async () => {
      order.push('event');
      return { cardId: 124, affectedZone: [], perPlayerEffects: [] };
    });

    const result = await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    expect(order).toEqual(['settle-write', 'event', 'hand-write']);
    const settleCall = mockClient.query.mock.calls.find(
      ([sql]: [string]) => sql.includes('UPDATE players') && sql.includes('money = $1'),
    );
    // 50M + 10M payoff, the delivered load removed.
    expect(settleCall[1].slice(0, 3)).toEqual([60, [], 0]);
    const handCall = mockClient.query.mock.calls.find(([sql]: [string]) => sql.includes('RETURNING money'));
    expect(handCall[0]).not.toMatch(/SET[^;]*money\s*=/);
    expect(result).toEqual(expect.objectContaining({ updatedMoney: 40, updatedLoads: [] }));
  });

  it('keeps a load lost to a drawn Derailment off the train and out of the response', async () => {
    // The train carries a second load; the Derailment drawn as the replacement
    // card takes it. The row after the event has no loads.
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(125))
      .mockReturnValueOnce(makeDemandCard(99));

    const baseQuery = mockClient.query.getMockImplementation() as (sql: string) => Promise<unknown>;
    mockClient.query.mockImplementation((sql: string) => {
      if (sql.includes('SELECT id, money')) {
        return Promise.resolve({
          rows: [{
            id: playerId, money: 50, debtOwed: 0, hand: [cardId, 2, 3],
            loads: [resource, 'Wine'], turnNumber: 1, position_row: 29, position_col: 32,
          }],
        });
      }
      if (sql.includes('RETURNING money')) {
        return Promise.resolve({ rows: [{ money: 60, loads: [], debt_owed: 0 }] });
      }
      return baseQuery(sql);
    });

    const result = await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    // Before the draw: the delivered load is off, the other is still aboard.
    const settleCall = mockClient.query.mock.calls.find(
      ([sql]: [string]) => sql.includes('UPDATE players') && sql.includes('money = $1'),
    );
    expect(settleCall[1][1]).toEqual(['Wine']);
    // After the draw: the hand write must not put loads back.
    const handCall = mockClient.query.mock.calls.find(([sql]: [string]) => sql.includes('RETURNING money'));
    expect(handCall[0]).not.toMatch(/SET[^;]*loads\s*=/);
    expect(result).toEqual(expect.objectContaining({ updatedLoads: [], loadsLostToEvents: ['Wine'] }));
  });

  it('records the event cards a delivery drew, and refuses to undo that delivery', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(124))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    const actionCall = mockClient.query.mock.calls.find(
      ([sql]: [string]) => sql.includes('INSERT INTO turn_actions'),
    );
    const recorded = JSON.parse(actionCall[1][3]);
    expect(recorded[0]).toEqual(expect.objectContaining({ kind: 'deliver', eventCardIdsDrawn: [124] }));

    // Undo: the tax has already been applied to every player, so reversing the
    // payoff alone could even drive money negative (0M + 51M payoff - 20M tax).
    const baseQuery = mockClient.query.getMockImplementation() as (sql: string) => Promise<unknown>;
    mockClient.query.mockImplementation((sql: string) => {
      if (sql.includes('FROM turn_actions')) {
        return Promise.resolve({ rows: [{ actions: recorded }] });
      }
      return baseQuery(sql);
    });
    mockClient.query.mockClear();

    await expect(PlayerService.undoLastActionForUser(gameId, userId)).rejects.toThrow('not undoable');
    const wrotePlayer = mockClient.query.mock.calls.some(([sql]: [string]) => sql.includes('UPDATE players'));
    expect(wrotePlayer).toBe(false);
  });

  it('discards the event card after processing it', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    expect(demandDeckService.discardEventCard).toHaveBeenCalledWith(121);
  });

  it('keeps drawing until a demand card is found', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeEventCard(130))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    expect(EventCardService.processEventCard).toHaveBeenCalledTimes(2);
    expect(demandDeckService.drawCard).toHaveBeenCalledTimes(3);
  });

  it('does not call EventCardService.processEventCard when only demand cards are drawn', async () => {
    (demandDeckService.drawCard as jest.Mock).mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    expect(EventCardService.processEventCard).not.toHaveBeenCalled();
  });

  it('passes the active transaction client to processEventCard', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(130))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    const callArgs = (EventCardService.processEventCard as jest.Mock).mock.calls[0];
    // 4th argument should be the mockClient (the active PoolClient transaction)
    expect(callArgs[3]).toBe(mockClient);
  });

  it('throws when deck is exhausted after processing an event card', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(null); // deck exhausted after event

    await expect(
      PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId),
    ).rejects.toThrow('Failed to draw new card');
  });

  it('emits track:updated for each player whose segments were removed by a flood event', async () => {
    // Flood event removes track from two players — post-COMMIT flush must notify
    // both so their in-memory track state re-syncs with the DB (prevents stale
    // saveTrackState from resurrecting the removed segments).
    (EventCardService.processEventCard as jest.Mock).mockResolvedValueOnce({
      cardId: 140,
      cardType: 'Flood',
      drawingPlayerId: playerId,
      affectedZone: [],
      perPlayerEffects: [],
      floodedRiver: 'Donau',
      floodSegmentsRemoved: [
        { playerId: 'player-A', removedCount: 2, removedMileposts: ['10,5', '10,6'] },
        { playerId: 'player-B', removedCount: 1, removedMileposts: ['12,3'] },
      ],
    });

    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(140))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    const trackUpdates = mockEmitToGame.mock.calls.filter(([, event]) => event === 'track:updated');
    expect(trackUpdates).toHaveLength(2);
    expect(mockEmitToGame).toHaveBeenCalledWith(
      gameId,
      'track:updated',
      expect.objectContaining({ gameId, playerId: 'player-A' }),
    );
    expect(mockEmitToGame).toHaveBeenCalledWith(
      gameId,
      'track:updated',
      expect.objectContaining({ gameId, playerId: 'player-B' }),
    );
  });

  it('does not emit track:updated when no flood segments were removed', async () => {
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(makeEventCard(121))
      .mockReturnValueOnce(makeDemandCard(99));

    await PlayerService.deliverLoadForUser(gameId, userId, city, resource as any, cardId);

    const trackUpdates = mockEmitToGame.mock.calls.filter(([, event]) => event === 'track:updated');
    expect(trackUpdates).toHaveLength(0);
  });
});
