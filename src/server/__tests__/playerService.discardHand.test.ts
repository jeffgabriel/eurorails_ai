import { db } from '../db/index';
import { PlayerService } from '../services/playerService';
// DemandDeckService is mocked below; alias the shared mock instance the factory exposes.
const demandDeckService = jest.requireMock('../services/demandDeckService').demandDeckService as Record<string, jest.Mock>;
import { EventCardService } from '../services/EventCardService';
import { activeEffectManager } from '../services/ActiveEffectManager';
import { emitEventCardDrawn, emitEventEffectExpired, emitTurnChange } from '../services/socketService';

// Mock socketService to prevent real socket emissions
jest.mock('../services/socketService', () => ({
  emitTurnChange: jest.fn(),
  emitStatePatch: jest.fn().mockResolvedValue(undefined),
  emitEventCardDrawn: jest.fn(),
  emitEventEffectApplied: jest.fn(),
  emitEventEffectExpired: jest.fn(),
}));

// Mock the database module
jest.mock('../db/index', () => {
  const mockClient = {
    query: jest.fn(),
    release: jest.fn(),
  };
  return {
    db: {
      connect: jest.fn().mockResolvedValue(mockClient),
      query: jest.fn(),
    },
    __mockClient: mockClient,
  };
});

// Mock DemandDeckService
jest.mock('../services/demandDeckService', () => {
  const instance = {
    discardCard: jest.fn(),
    discardEventCard: jest.fn(),
    drawCard: jest.fn(),
    persist: jest.fn(),
  };
  return {
    demandDeckService: instance,
    DemandDeckService: {
      loadForGame: jest.fn(async () => instance),
      destroyInstance: jest.fn(),
      destroyAllInstances: jest.fn(),
    },
  };
});

// Mock EventCardService — prevents real DB calls when event cards are drawn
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

/** Helper to create a demand CardDrawResult mock value */
function demandResult(id: number) {
  return { type: 'demand' as const, card: { id, demands: [] } };
}

describe('PlayerService.discardHandForPlayer', () => {
  const gameId = 'game-123';
  const playerId = 'player-456';

  beforeEach(() => {
    jest.clearAllMocks();

    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      return Promise.resolve({ rows: [] });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('happy path', () => {
    it('should discard hand and draw 3 new cards', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({
            rows: [{ hand: [1, 2, 3] }],
          });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(result.newHandIds).toEqual([10, 20, 30]);
      expect(mockClient.query).toHaveBeenCalledWith('BEGIN');
      expect(mockClient.query).toHaveBeenCalledWith('COMMIT');
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('should discard each old card via demandDeckService', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [5, 6, 7] }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(demandDeckService.discardCard).toHaveBeenCalledTimes(3);
      expect(demandDeckService.discardCard).toHaveBeenCalledWith(5);
      expect(demandDeckService.discardCard).toHaveBeenCalledWith(6);
      expect(demandDeckService.discardCard).toHaveBeenCalledWith(7);
    });

    it('should use FOR UPDATE row locking', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [] }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      await PlayerService.discardHandForPlayer(gameId, playerId);

      const selectCall = mockClient.query.mock.calls.find(
        (call: any[]) => typeof call[0] === 'string' && call[0].includes('SELECT hand'),
      );
      expect(selectCall![0]).toContain('FOR UPDATE');
    });

    it('should NOT advance the game turn', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [1, 2, 3] }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      await PlayerService.discardHandForPlayer(gameId, playerId);

      // No turn advancement queries should be made
      const turnCalls = mockClient.query.mock.calls.filter(
        (call: any[]) => typeof call[0] === 'string' && (
          call[0].includes('current_turn_number') ||
          call[0].includes('current_player_index')
        ),
      );
      expect(turnCalls).toHaveLength(0);
    });

    it('should handle null hand gracefully', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: null }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(result.newHandIds).toEqual([10, 20, 30]);
      // No cards to discard
      expect(demandDeckService.discardCard).not.toHaveBeenCalled();
    });
  });

  describe('player not found', () => {
    it('should throw when player does not exist', async () => {
      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });

      await expect(
        PlayerService.discardHandForPlayer(gameId, playerId),
      ).rejects.toThrow('Player not found in game');
    });
  });

  describe('draw failure', () => {
    it('should throw when deck is empty', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(null); // deck exhausted

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [1, 2, 3] }] });
        }
        return Promise.resolve({ rows: [] });
      });

      await expect(
        PlayerService.discardHandForPlayer(gameId, playerId),
      ).rejects.toThrow('Failed to draw new demand card');
    });
  });

  describe('event card stub behavior', () => {
    function eventResult(id: number) {
      return {
        type: 'event' as const,
        card: {
          id,
          type: 'Strike' as const, // EventCardType.Strike
          title: 'Strike!',
          description: 'Test event',
          effectConfig: { type: 'Strike' as const, variant: 'coastal' as const, coastalRadius: 3 },
        },
      };
    }

    beforeEach(() => {
      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [1, 2, 3] }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      });
    });

    it('should discard event cards and draw again until 3 demand cards are collected', async () => {
      // First draw: event card, then 3 demand cards
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(eventResult(121))
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      const result = await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(result.newHandIds).toEqual([10, 20, 30]);
      expect(demandDeckService.discardEventCard).toHaveBeenCalledTimes(1);
      expect(demandDeckService.discardEventCard).toHaveBeenCalledWith(121);
      // drawCard is called 4 times: 1 event + 3 demand
      expect(demandDeckService.drawCard).toHaveBeenCalledTimes(4);
    });

    it('should discard multiple consecutive event cards and keep drawing', async () => {
      // Two event cards before 3 demand cards
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(eventResult(121))
        .mockReturnValueOnce(eventResult(122))
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      const result = await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(result.newHandIds).toEqual([10, 20, 30]);
      expect(demandDeckService.discardEventCard).toHaveBeenCalledTimes(2);
      expect(demandDeckService.discardEventCard).toHaveBeenCalledWith(121);
      expect(demandDeckService.discardEventCard).toHaveBeenCalledWith(122);
    });

    it('should log an info message when an event card is drawn', async () => {
      const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});

      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(eventResult(125))
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(infoSpy).toHaveBeenCalledTimes(1);
      const infoMessage = infoSpy.mock.calls[0][0] as string;
      expect(infoMessage).toContain('125');
    });

    it('should not call discardEventCard when only demand cards are drawn', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      await PlayerService.discardHandForPlayer(gameId, playerId);

      expect(demandDeckService.discardEventCard).not.toHaveBeenCalled();
    });
  });

  describe('transaction rollback on DB failure', () => {
    it('should rollback when hand UPDATE fails', async () => {
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));

      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.resolve({ rows: [{ hand: [1, 2, 3] }] });
        }
        if (sql.includes('UPDATE players')) {
          return Promise.reject(new Error('DB write error'));
        }
        return Promise.resolve({ rows: [] });
      });

      await expect(
        PlayerService.discardHandForPlayer(gameId, playerId),
      ).rejects.toThrow('DB write error');

      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('should rollback when SELECT fails', async () => {
      mockClient.query.mockImplementation((sql: string) => {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') return Promise.resolve();
        if (sql.includes('SELECT hand')) {
          return Promise.reject(new Error('DB read error'));
        }
        return Promise.resolve({ rows: [] });
      });

      await expect(
        PlayerService.discardHandForPlayer(gameId, playerId),
      ).rejects.toThrow('DB read error');

      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(mockClient.release).toHaveBeenCalled();
    });
  });
});

describe('PlayerService.discardHandForUser — regression', () => {
  const gameId = 'game-123';
  const userId = 'user-789';
  const playerId = 'player-456';

  beforeEach(() => {
    jest.clearAllMocks();

    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      return Promise.resolve({ rows: [] });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  let storedPlayerIndex = 0;

  function setupHappyPath(): void {
    storedPlayerIndex = 0;
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce(demandResult(10))
      .mockReturnValueOnce(demandResult(20))
      .mockReturnValueOnce(demandResult(30));

    mockClient.query.mockImplementation((sql: string, params?: any[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve();
      // Player lookup by user_id
      if (sql.includes('SELECT') && sql.includes('user_id')) {
        return Promise.resolve({
          rows: [{ id: playerId, hand: [1, 2, 3], turnNumber: 1 }],
        });
      }
      // Game state — reflects the index written by the turn advance
      if (sql.includes('SELECT current_player_index')) {
        return Promise.resolve({
          rows: [{ current_player_index: storedPlayerIndex, status: 'active' }],
        });
      }
      // Active player check
      if (sql.includes('SELECT id FROM players') && sql.includes('OFFSET')) {
        return Promise.resolve({
          rows: [{ id: playerId }],
        });
      }
      // Turn lifecycle lookups (lost-turn check and turn-change emit)
      if (sql.includes('SELECT id, current_turn_number')) {
        return Promise.resolve({ rows: [{ id: 'next-player-id', current_turn_number: 1 }] });
      }
      // Track build cost check
      if (sql.includes('turn_build_cost')) {
        return Promise.resolve({ rows: [{ turn_build_cost: 0 }] });
      }
      // Turn actions check
      if (sql.includes('turn_actions')) {
        return Promise.resolve({ rows: [] });
      }
      // Hand UPDATE
      if (sql.includes('UPDATE players') && sql.includes('hand')) {
        return Promise.resolve({ rows: [] });
      }
      // Turn number increment
      if (sql.includes('current_turn_number')) {
        return Promise.resolve({ rows: [] });
      }
      // Player count
      if (sql.includes('COUNT')) {
        return Promise.resolve({ rows: [{ count: 2, cnt: 2 }] });
      }
      // Advance game turn
      if (sql.includes('UPDATE games') && sql.includes('current_player_index')) {
        storedPlayerIndex = Number(params?.[0]);
        return Promise.resolve({ rows: [] });
      }
      // Next player lookup
      if (sql.includes('SELECT id, name FROM players')) {
        return Promise.resolve({
          rows: [{ id: 'next-player-id', name: 'Next Player' }],
        });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it('should advance the game turn (increment current_player_index)', async () => {
    setupHappyPath();

    const result = await PlayerService.discardHandForUser(gameId, userId);

    expect(result.currentPlayerIndex).toBe(1); // (0 + 1) % 2
    expect(result.nextPlayerId).toBe('next-player-id');

    // Verify turn advancement queries were made
    const turnNumberCall = mockClient.query.mock.calls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].includes('current_turn_number'),
    );
    expect(turnNumberCall).toBeDefined();

    const gameUpdateCall = mockClient.query.mock.calls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].includes('UPDATE games'),
    );
    expect(gameUpdateCall).toBeDefined();
  });

  it('should expire effects for the turn just finished and check the next player for a lost turn', async () => {
    setupHappyPath();
    const cleanupSpy = jest
      .spyOn(activeEffectManager, 'cleanupExpiredEffects')
      .mockResolvedValue({ expiredCardIds: [] });
    const lostTurnSpy = jest.spyOn(activeEffectManager, 'consumeLostTurn').mockResolvedValue(false);

    await PlayerService.discardHandForUser(gameId, userId);

    // Player index 0 discarded during turn 1 (the pre-increment number).
    expect(cleanupSpy).toHaveBeenCalledWith(gameId, 0, 1, mockClient);
    expect(lostTurnSpy).toHaveBeenCalledWith(gameId, 'next-player-id', mockClient);
    expect(emitTurnChange).toHaveBeenCalledTimes(1);
    expect(emitTurnChange).toHaveBeenCalledWith(gameId, 1, 'next-player-id');
  });

  describe('notifications and the transaction', () => {
    /** Makes the COMMIT of an otherwise successful discard fail. */
    function failCommit(): void {
      const happyPath = mockClient.query.getMockImplementation() as (sql: string, params?: any[]) => Promise<unknown>;
      mockClient.query.mockImplementation((sql: string, params?: any[]) => {
        if (sql === 'COMMIT') return Promise.reject(new Error('commit failed'));
        if (sql === 'ROLLBACK') return Promise.resolve();
        return happyPath(sql, params);
      });
    }

    it('should announce the turn change and expired effects only after the commit', async () => {
      setupHappyPath();
      jest.spyOn(activeEffectManager, 'cleanupExpiredEffects').mockResolvedValue({ expiredCardIds: [121] });
      jest.spyOn(activeEffectManager, 'consumeLostTurn').mockResolvedValue(false);

      await PlayerService.discardHandForUser(gameId, userId);

      const commitCall = mockClient.query.mock.calls.findIndex((call: any[]) => call[0] === 'COMMIT');
      const commitOrder = mockClient.query.mock.invocationCallOrder[commitCall];
      expect(commitCall).toBeGreaterThanOrEqual(0);
      expect((emitTurnChange as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(commitOrder);
      expect((emitEventEffectExpired as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(commitOrder);
      expect(emitEventEffectExpired).toHaveBeenCalledWith(gameId, expect.objectContaining({ cardId: 121 }));
    });

    it('should announce nothing when the commit fails', async () => {
      setupHappyPath();
      jest.spyOn(activeEffectManager, 'cleanupExpiredEffects').mockResolvedValue({ expiredCardIds: [121] });
      jest.spyOn(activeEffectManager, 'consumeLostTurn').mockResolvedValue(false);
      failCommit();

      await expect(PlayerService.discardHandForUser(gameId, userId)).rejects.toThrow('commit failed');

      expect(emitTurnChange).not.toHaveBeenCalled();
      expect(emitEventEffectExpired).not.toHaveBeenCalled();
      expect(emitEventCardDrawn).not.toHaveBeenCalled();
      expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    });

    it('should drop only its own game\'s queued event broadcasts when it rolls back', async () => {
      setupHappyPath();
      (demandDeckService.drawCard as jest.Mock).mockReset();
      (demandDeckService.drawCard as jest.Mock)
        .mockReturnValueOnce({ type: 'event', card: { id: 121, type: 'Strike' } })
        .mockReturnValueOnce(demandResult(10))
        .mockReturnValueOnce(demandResult(20))
        .mockReturnValueOnce(demandResult(30));
      failCommit();
      // Another game's request has queued a broadcast and not yet committed.
      const otherGame = { gameId: 'other-game', eventResult: {}, drawingPlayerName: 'Other', card: { id: 130 } };
      (PlayerService as any).pendingEmissions = [otherGame];

      await expect(PlayerService.discardHandForUser(gameId, userId)).rejects.toThrow('commit failed');

      expect((PlayerService as any).pendingEmissions).toEqual([otherGame]);
      (PlayerService as any).pendingEmissions = [];
    });
  });

  it('should broadcast an event card drawn while refilling the hand', async () => {
    setupHappyPath();
    (demandDeckService.drawCard as jest.Mock).mockReset();
    (demandDeckService.drawCard as jest.Mock)
      .mockReturnValueOnce({ type: 'event', card: { id: 121, type: 'Strike' } })
      .mockReturnValueOnce(demandResult(10))
      .mockReturnValueOnce(demandResult(20))
      .mockReturnValueOnce(demandResult(30));
    (db.query as jest.Mock).mockResolvedValue({ rows: [] });

    await PlayerService.discardHandForUser(gameId, userId);

    expect(emitEventCardDrawn).toHaveBeenCalledTimes(1);
    expect((emitEventCardDrawn as jest.Mock).mock.calls[0][0]).toBe(gameId);
  });

  it('should discard old cards and draw 3 new ones', async () => {
    setupHappyPath();

    await PlayerService.discardHandForUser(gameId, userId);

    expect(demandDeckService.discardCard).toHaveBeenCalledTimes(3);
    expect(demandDeckService.discardCard).toHaveBeenCalledWith(1);
    expect(demandDeckService.discardCard).toHaveBeenCalledWith(2);
    expect(demandDeckService.discardCard).toHaveBeenCalledWith(3);
    expect(demandDeckService.drawCard).toHaveBeenCalledTimes(3);
  });

  it('should reject when not the active player', async () => {
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return Promise.resolve();
      if (sql.includes('SELECT') && sql.includes('user_id')) {
        return Promise.resolve({
          rows: [{ id: playerId, hand: [1, 2, 3], turnNumber: 1 }],
        });
      }
      if (sql.includes('SELECT current_player_index')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      if (sql.includes('SELECT id FROM players') && sql.includes('OFFSET')) {
        return Promise.resolve({ rows: [{ id: 'different-player' }] });
      }
      return Promise.resolve({ rows: [] });
    });

    await expect(
      PlayerService.discardHandForUser(gameId, userId),
    ).rejects.toThrow('Not your turn');
  });

  it('should rollback on failure and release client', async () => {
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return Promise.resolve();
      if (sql.includes('SELECT') && sql.includes('user_id')) {
        return Promise.reject(new Error('DB error'));
      }
      return Promise.resolve({ rows: [] });
    });

    await expect(
      PlayerService.discardHandForUser(gameId, userId),
    ).rejects.toThrow('DB error');

    expect(mockClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(mockClient.release).toHaveBeenCalled();
  });
});
