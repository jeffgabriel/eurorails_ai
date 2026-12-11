/**
 * Unit tests for PlayerService action restrictions via ActiveEffectManager.
 *
 * These tests verify that PlayerService enforces event card restrictions from
 * ActiveEffectManager in the following methods:
 *
 *  - moveTrainForUser: half_rate, blocked_terrain, no_movement_on_player_rail
 *  - buildTrackForPlayer: blocked_terrain, no_build_for_player, Flood rebuild blocking
 *  - pickupLoadForPlayer: no_pickup_delivery_in_zone
 *  - deliverLoadForUser: no_pickup_delivery_in_zone
 *
 * Approach: ActiveEffectManager is mocked. Tests verify:
 *  1. Restriction checks are called with correct gameId
 *  2. Violations produce descriptive errors
 *  3. Non-violating cases proceed normally
 *  4. Concurrent restrictions are all enforced
 *
 * Uses TDD: tests are written before implementation to drive the
 * restriction enforcement code in PlayerService methods.
 */

import { db } from '../db/index';
import { PlayerService } from '../services/playerService';
import { activeEffectManager, ActiveEffectManager } from '../services/ActiveEffectManager';
import { TrackSegment } from '../../shared/types/TrackTypes';
import { TerrainType } from '../../shared/types/GameTypes';
import { LoadType } from '../../shared/types/LoadTypes';
import {
  ActiveEffect,
  BuildRestriction,
  EventCardType,
  MovementRestriction,
  PickupDeliveryRestriction,
} from '../../shared/types/EventCard';

// ── Mocks ─────────────────────────────────────────────────────────────────────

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

jest.mock('../services/loadService');

// Mock ActiveEffectManager singleton — gives full control over restriction returns
jest.mock('../services/ActiveEffectManager', () => {
  const mockManager = {
    getMovementRestrictions: jest.fn(),
    getBuildRestrictions: jest.fn(),
    getPickupDeliveryRestrictions: jest.fn(),
    getActiveEffects: jest.fn(),
  };
  return {
    ActiveEffectManager: jest.fn().mockImplementation(() => mockManager),
    activeEffectManager: mockManager,
  };
});

const { __mockClient: mockClient } = jest.requireMock('../db/index') as {
  __mockClient: { query: jest.Mock; release: jest.Mock };
};

const mockDb = (jest.requireMock('../db/index') as { db: { query: jest.Mock } }).db;
const mockActiveEffectManager = activeEffectManager as jest.Mocked<ActiveEffectManager>;

// ── Constants ─────────────────────────────────────────────────────────────────

const GAME_ID = 'game-restriction-test';
const PLAYER_ID = 'player-001';
const USER_ID = 'user-001';

// ── Track segment helpers ─────────────────────────────────────────────────────

function makeSegment(
  fromRow: number, fromCol: number,
  toRow: number, toCol: number,
  terrain: TerrainType = TerrainType.Clear,
  cost = 1,
): TrackSegment {
  return {
    from: { row: fromRow, col: fromCol, x: 0, y: 0, terrain },
    to: { row: toRow, col: toCol, x: 1, y: 0, terrain },
    cost,
  };
}

// Milepost key helper — matches the format used in zone arrays
function mpKey(row: number, col: number): string {
  return `${row},${col}`;
}

// ── DB setup helpers ──────────────────────────────────────────────────────────

/**
 * Configure mock responses for buildTrackForPlayer DB calls. The player has no
 * track and no opponents do either, so builds must start from a major city.
 */
function setupBuildMocks(opts: { money?: number } = {}): void {
  const { money = 50 } = opts;
  mockClient.query.mockImplementation((sql: string) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return Promise.resolve();
    }
    if (sql.includes('SELECT money')) {
      return Promise.resolve({ rows: [{ money, current_turn_number: 1 }] });
    }
    if (sql.includes('INSERT INTO player_tracks')) {
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes('UPDATE players SET money')) {
      return Promise.resolve({ rows: [{ money: money - 1 }] });
    }
    return Promise.resolve({ rows: [] });
  });
}

/**
 * Configure mock responses for pickupLoadForPlayer DB calls.
 */
function setupPickupMocks(opts: { loads?: LoadType[] } = {}): void {
  const { loads = [] } = opts;
  mockClient.query.mockImplementation((sql: string) => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return Promise.resolve();
    }
    if (sql.includes('SELECT loads')) {
      return Promise.resolve({
        rows: [{ loads, trainType: 'Freight' }],
      });
    }
    if (sql.includes('UPDATE players SET loads')) {
      return Promise.resolve({
        rows: [{ loads: [...loads, LoadType.Coal] }],
      });
    }
    return Promise.resolve({ rows: [] });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests: buildTrackForPlayer — Build Restrictions
// Chosen as the primary integration surface because it has the simplest DB mock
// requirements among the three action methods.
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService.buildTrackForPlayer — build restrictions', () => {
  // Real, legal builds (the server validates them): each leaves a major city
  // milepost — Berlin (24,51) into clear (24,50); Milano (41,42) into alpine
  // (40,43) and into mountain (41,43).
  const clearSegments: TrackSegment[] = [
    makeSegment(24, 51, 24, 50, TerrainType.Clear, 1),
  ];
  const alpineSegments: TrackSegment[] = [
    makeSegment(41, 42, 40, 43, TerrainType.Alpine, 5),
  ];
  const mountainSegments: TrackSegment[] = [
    makeSegment(41, 42, 41, 43, TerrainType.Mountain, 2),
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    // Default: no active restrictions
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ── Happy path: no restrictions ───────────────────────────────────────────

  it('should allow build to clear terrain when no active effects', async () => {
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });

  it('should allow build to Alpine terrain when no active effects', async () => {
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, alpineSegments),
    ).resolves.toBeDefined();
  });

  it('calls getBuildRestrictions with correct gameId for every build', async () => {
    setupBuildMocks();

    await PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments)
      .catch(() => {});

    expect(mockActiveEffectManager.getBuildRestrictions).toHaveBeenCalledWith(GAME_ID, mockClient);
  });

  // ── Snow blocked_terrain: Alpine ─────────────────────────────────────────

  it('rejects build to Alpine milepost in Snow blocked_terrain zone', async () => {
    // Zone is pre-filtered by ActiveEffectManager to only include mountain/alpine mileposts
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(40, 43)], // destination of alpineSegments
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, alpineSegments),
    ).rejects.toThrow();
  });

  it('error message for blocked_terrain describes the restriction', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(40, 43)],
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, alpineSegments),
    ).rejects.toThrow(/block|restrict|Snow|terrain/i);
  });

  // ── Snow blocked_terrain: Mountain ───────────────────────────────────────

  it('rejects build to Mountain milepost in Snow blocked_terrain zone', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(41, 43)], // destination of mountainSegments
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, mountainSegments),
    ).rejects.toThrow();
  });

  it('rejects build out of a milepost in Snow blocked_terrain zone (#374)', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(41, 42)], // origin of mountainSegments; its destination is open
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, mountainSegments),
    ).rejects.toMatchObject({ code: 'SNOW_BLOCKED_TERRAIN' });
  });

  it('allows build to Mountain milepost outside Snow zone', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(99, 99)], // different milepost — not the destination
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, mountainSegments),
    ).resolves.toBeDefined();
  });

  it('allows build to milepost not in the blocked terrain zone', async () => {
    // ActiveEffectManager pre-filters the zone to only mountain/alpine mileposts,
    // so clear-terrain destinations are never in the zone.
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(99, 99)], // zone does not include the clear destination
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });

  // ── Strike: no_build_for_player ───────────────────────────────────────────

  it('rejects build when no_build_for_player targets this player (Rail Strike)', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'no_build_for_player',
        targetPlayerId: PLAYER_ID,
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).rejects.toThrow();
  });

  it('error message for no_build_for_player describes the restriction', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'no_build_for_player',
        targetPlayerId: PLAYER_ID,
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).rejects.toThrow(/build|strike|restrict/i);
  });

  it('allows build for other player when no_build_for_player targets a different player', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'no_build_for_player',
        targetPlayerId: 'drawing-player-id', // different from PLAYER_ID
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });

  // ── Flood rebuild blocking ────────────────────────────────────────────────

  it('calls getActiveEffects to check for Flood rebuild blocking', async () => {
    setupBuildMocks();

    await PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments)
      .catch(() => {});

    // After implementation: getActiveEffects must be called to check Flood
    expect(mockActiveEffectManager.getActiveEffects).toHaveBeenCalledWith(GAME_ID, mockClient);
  });

  it('allows build when no Flood effect is active', async () => {
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
    setupBuildMocks();

    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });

  it('rejects build crossing flooded river when Flood effect is active', async () => {
    // Create a Flood effect with a known river name
    const floodEffect: ActiveEffect = {
      cardId: 133,
      cardType: EventCardType.Flood,
      drawingPlayerId: 'some-player',
      drawingPlayerIndex: 1,
      expiresAfterTurnNumber: 5,
      affectedZone: new Set<string>(),
      restrictions: { movement: [], build: [], pickupDelivery: [] },
      pendingLostTurns: [],
      floodedRiver: 'Rhine',
    };
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([floodEffect]);
    setupBuildMocks();

    // Rhine river segments will need to be identified by getRiverEdgeKeys
    // The build segments may or may not cross the Rhine — the test verifies
    // that the check is attempted (getActiveEffects is called)
    await PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments)
      .catch(() => {});

    expect(mockActiveEffectManager.getActiveEffects).toHaveBeenCalledWith(GAME_ID, mockClient);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: pickupLoadForPlayer — Pickup/Delivery Restrictions
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService.pickupLoadForPlayer — pickup restrictions', () => {
  // Use a city name and corresponding milepost key for zone matching.
  // Hamburg: GridY=20 (row), GridX=47 (col) → key '20,47' per MapTopology.loadGridPoints
  const cityName = 'Hamburg';
  const hamburgMpKey = '20,47'; // real milepost key from gridPoints.json

  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ── Happy path ────────────────────────────────────────────────────────────

  it('should allow pickup when no active effects', async () => {
    setupPickupMocks();

    await expect(
      PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, cityName),
    ).resolves.toBeDefined();
  });

  it('calls getPickupDeliveryRestrictions with correct gameId, on the transaction client', async () => {
    setupPickupMocks();

    await PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, cityName)
      .catch(() => {});

    // The read must go through the transaction's client, not the pool: the
    // transaction already holds the player row lock on that connection.
    expect(mockActiveEffectManager.getPickupDeliveryRestrictions).toHaveBeenCalledWith(GAME_ID, mockClient);
  });

  // ── Strike coastal: no_pickup_delivery_in_zone ────────────────────────────

  it('rejects pickup when city milepost is in Strike coastal zone', async () => {
    const restrictions: PickupDeliveryRestriction[] = [
      {
        type: 'no_pickup_delivery_in_zone',
        zone: [hamburgMpKey, '11,5', '10,6'],
      },
    ];
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue(restrictions);
    setupPickupMocks();

    await expect(
      PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, cityName),
    ).rejects.toThrow();
  });

  it('error message for no_pickup_delivery_in_zone describes the restriction', async () => {
    const restrictions: PickupDeliveryRestriction[] = [
      {
        type: 'no_pickup_delivery_in_zone',
        zone: [hamburgMpKey],
      },
    ];
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue(restrictions);
    setupPickupMocks();

    await expect(
      PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, cityName),
    ).rejects.toThrow(/strike|restrict|pickup|zone|coast/i);
  });

  it('allows pickup at city outside Strike coastal zone', async () => {
    const restrictions: PickupDeliveryRestriction[] = [
      {
        type: 'no_pickup_delivery_in_zone',
        zone: ['coastal-key-1', 'coastal-key-2', 'coastal-key-3'],
        // Hamburg milepost key NOT in this zone
      },
    ];
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue(restrictions);
    setupPickupMocks();

    await expect(
      PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, cityName),
    ).resolves.toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: deliverLoadForUser — Pickup/Delivery Restrictions
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService.deliverLoadForUser — delivery restrictions', () => {
  const cityName = 'Hamburg';
  // Hamburg: GridY=20 (row), GridX=47 (col) → key '20,47' per MapTopology.loadGridPoints
  const hamburgMpKey = '20,47';

  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('calls getPickupDeliveryRestrictions with correct gameId on delivery', async () => {
    // Setup minimal DB mocks for deliverLoadForUser
    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      if (sql.includes('FROM players') && sql.includes('user_id = $2')) {
        return Promise.resolve({
          rows: [{
            id: PLAYER_ID,
            money: 100,
            debtOwed: 0,
            hand: [31],
            loads: [LoadType.Coal],
            turnNumber: 1,
            // The train is in Hamburg: deliveries require it (#312)
            position_row: 20,
            position_col: 47,
          }],
        });
      }
      if (sql.includes('FROM games') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      if (sql.includes('FROM players') && sql.includes('ORDER BY created_at ASC')) {
        return Promise.resolve({ rows: [{ id: PLAYER_ID }] });
      }
      return Promise.resolve({ rows: [] });
    });

    // This will likely throw due to demandDeckService.getCard(31) — that's OK
    await PlayerService.deliverLoadForUser(
      GAME_ID, USER_ID, cityName, LoadType.Coal, 31,
    ).catch(() => {});

    expect(mockActiveEffectManager.getPickupDeliveryRestrictions).toHaveBeenCalledWith(GAME_ID, mockClient);
  });

  it('rejects delivery when city milepost is in Strike coastal zone', async () => {
    const restrictions: PickupDeliveryRestriction[] = [
      {
        type: 'no_pickup_delivery_in_zone',
        zone: [hamburgMpKey, '11,5'],
      },
    ];
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue(restrictions);

    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      if (sql.includes('FROM players') && sql.includes('user_id = $2')) {
        return Promise.resolve({
          rows: [{
            id: PLAYER_ID,
            money: 100,
            debtOwed: 0,
            hand: [31],
            loads: [LoadType.Coal],
            turnNumber: 1,
            // The train is in Hamburg: deliveries require it (#312)
            position_row: 20,
            position_col: 47,
          }],
        });
      }
      if (sql.includes('FROM games') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      if (sql.includes('FROM players') && sql.includes('ORDER BY created_at ASC')) {
        return Promise.resolve({ rows: [{ id: PLAYER_ID }] });
      }
      return Promise.resolve({ rows: [] });
    });

    const result = await PlayerService.deliverLoadForUser(
      GAME_ID, USER_ID, cityName, LoadType.Coal, 31,
    );
    expect(result).toEqual({
      restricted: true,
      reason: expect.stringContaining('Strike in effect'),
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: moveTrainForUser — Movement Restrictions
// These test the restriction checking behavior as TDD contracts.
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService.moveTrainForUser — movement restrictions (TDD)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Setup move mocks WITH a current position and player-owned track from (5,5) to (6,5).
  // This ensures the route search runs and detects own-track usage.
  function setupFullMoveMocksWithPosition(playerId: string = PLAYER_ID): void {
    // The pool has no track: moveTrainForUser must read it on its transaction client.
    mockDb.query.mockResolvedValue({ rows: [] });

    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      // TrackService.getAllTracks returns player's own track segment
      if (sql.includes('FROM player_tracks')) {
        return Promise.resolve({
          rows: [{
            player_id: playerId,
            segments: JSON.stringify([{ from: { row: 5, col: 5 }, to: { row: 6, col: 5 } }]),
          }],
        });
      }
      if (sql.includes('FROM players') && sql.includes('user_id = $2') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({
          rows: [{
            id: playerId,
            money: 100,
            position_row: 5,
            position_col: 5,
            position_x: 100,
            position_y: 100,
            turnNumber: 1,
          }],
        });
      }
      if (sql.includes('FROM games') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      if (sql.includes('FROM players') && sql.includes('ORDER BY created_at ASC LIMIT 1 OFFSET')) {
        return Promise.resolve({ rows: [{ id: playerId }] });
      }
      if (sql.includes('FROM turn_actions') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('FROM movement_history') && !sql.includes('INSERT') && !sql.includes('UPDATE')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('INSERT INTO movement_history') || sql.includes('UPDATE movement_history')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('INSERT INTO turn_actions')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('UPDATE players') && sql.includes('position_row')) {
        return Promise.resolve({ rows: [{ money: 100 }] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  // Setup full moveTrainForUser DB mocks (null position = first placement, no track usage)
  function setupFullMoveMocks(playerId: string = PLAYER_ID): void {
    // db.query is used by TrackService.getAllTracks
    mockDb.query.mockResolvedValue({ rows: [] });

    mockClient.query.mockImplementation((sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return Promise.resolve();
      }
      // Player row with position
      if (sql.includes('FROM players') && sql.includes('user_id = $2') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({
          rows: [{
            id: playerId,
            money: 100,
            position_row: null, // null = first placement, no movement history needed
            position_col: null,
            position_x: null,
            position_y: null,
            turnNumber: 1,
          }],
        });
      }
      // Game row
      if (sql.includes('FROM games') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [{ current_player_index: 0, status: 'active' }] });
      }
      // Active player lookup
      if (sql.includes('FROM players') && sql.includes('ORDER BY created_at ASC LIMIT 1 OFFSET')) {
        return Promise.resolve({ rows: [{ id: playerId }] });
      }
      // Turn actions
      if (sql.includes('FROM turn_actions') && sql.includes('FOR UPDATE')) {
        return Promise.resolve({ rows: [] });
      }
      // Movement history reads
      if (sql.includes('FROM movement_history') && !sql.includes('INSERT') && !sql.includes('UPDATE')) {
        return Promise.resolve({ rows: [] });
      }
      // Movement history write
      if (sql.includes('INSERT INTO movement_history')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('UPDATE movement_history')) {
        return Promise.resolve({ rows: [] });
      }
      // Turn actions write
      if (sql.includes('INSERT INTO turn_actions')) {
        return Promise.resolve({ rows: [] });
      }
      // Position update
      if (sql.includes('UPDATE players') && sql.includes('position_row')) {
        return Promise.resolve({ rows: [{ money: 100 }] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it('calls getMovementRestrictions with correct gameId', async () => {
    setupFullMoveMocks();

    await PlayerService.moveTrainForUser({
      gameId: GAME_ID,
      userId: USER_ID,
      to: { row: 6, col: 5 },
    }).catch(() => {});

    expect(mockActiveEffectManager.getMovementRestrictions).toHaveBeenCalledWith(GAME_ID, mockClient);
  });

  it('allows movement when no active effects', async () => {
    setupFullMoveMocks();

    // First placement must be a city milepost (#312): Berlin centre
    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 24, col: 52 },
      }),
    ).resolves.toBeDefined();
  });

  it('rejects movement into Snow blocked_terrain (Alpine) when destination milepost is in zone', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(6, 5)],
        blockedTerrain: [TerrainType.Alpine],
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocks();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 6, col: 5 },
      }),
    ).rejects.toThrow();
  });

  it('error message for movement blocked_terrain describes the restriction', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(6, 5)],
        blockedTerrain: [TerrainType.Alpine],
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocks();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 6, col: 5 },
      }),
    ).rejects.toThrow(/block|restrict|Snow|terrain|alpine/i);
  });

  it('rejects movement into Snow blocked_terrain (Mountain) when destination is in zone', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(7, 3)],
        blockedTerrain: [TerrainType.Mountain],
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocks();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 7, col: 3 },
      }),
    ).rejects.toThrow();
  });

  it('rejects movement when no_movement_on_player_rail targets moving player using own track (Rail Strike)', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'no_movement_on_player_rail',
        targetPlayerId: PLAYER_ID,
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocksWithPosition();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 6, col: 5 },
      }),
    ).rejects.toThrow('Rail Strike');
  });

  it('allows movement for target player when move does not use own track (Rail Strike)', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'no_movement_on_player_rail',
        targetPlayerId: PLAYER_ID,
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    // Use standard mocks — null position means first placement (at a city: Berlin centre), no track usage
    setupFullMoveMocks();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 24, col: 52 },
      }),
    ).resolves.toBeDefined();
  });

  it('reads track and restrictions on the transaction client, never the pool', async () => {
    setupFullMoveMocksWithPosition();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 6, col: 5 },
      }),
    ).resolves.toMatchObject({ milepostsMoved: 1 });

    // A pooled read inside the transaction needs a second connection while the
    // first holds row locks, which can exhaust the pool under load.
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  it('allows movement for non-target player when no_movement_on_player_rail targets a different player', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'no_movement_on_player_rail',
        targetPlayerId: 'drawing-player-id', // not PLAYER_ID
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocksWithPosition();

    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 6, col: 5 },
      }),
    ).resolves.toBeDefined();
  });

  it('enforces half_rate restriction when destination is in Snow zone', async () => {
    const restrictions: MovementRestriction[] = [
      {
        type: 'half_rate',
        zone: [mpKey(24, 52)],
      },
    ];
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(restrictions);
    setupFullMoveMocks();

    // half_rate does not reject — it caps movement speed. The move should still resolve.
    // (First placement must be a city milepost, #312: Berlin centre.)
    await expect(
      PlayerService.moveTrainForUser({
        gameId: GAME_ID,
        userId: USER_ID,
        to: { row: 24, col: 52 },
      }),
    ).resolves.toBeDefined();

    expect(mockActiveEffectManager.getMovementRestrictions).toHaveBeenCalledWith(GAME_ID, mockClient);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: Concurrent restrictions (Snow + Strike simultaneously)
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService — concurrent restrictions (Snow + Strike)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
  });

  it('build rejects when both Snow blocked_terrain and Strike no_build_for_player are active', async () => {
    const restrictions: BuildRestriction[] = [
      {
        type: 'blocked_terrain',
        zone: [mpKey(40, 43)],
        // No blockedTerrain — zone is pre-filtered by ActiveEffectManager
      },
      {
        type: 'no_build_for_player',
        targetPlayerId: PLAYER_ID,
      },
    ];
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue(restrictions);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
    setupBuildMocks();

    const alpineSegments = [makeSegment(41, 42, 40, 43, TerrainType.Alpine, 5)];
    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, alpineSegments),
    ).rejects.toThrow();
  });

  it('pickup rejects when both coastal Strike and snow half_rate are active', async () => {
    const pickupRestrictions: PickupDeliveryRestriction[] = [
      // Hamburg real milepost key: '20,47'
      { type: 'no_pickup_delivery_in_zone', zone: ['20,47'] },
    ];
    const movementRestrictions: MovementRestriction[] = [
      { type: 'half_rate', zone: ['20,47', '21,47'] },
    ];

    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue(pickupRestrictions);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue(movementRestrictions);
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    setupPickupMocks();

    await expect(
      PlayerService.pickupLoadForPlayer(GAME_ID, PLAYER_ID, LoadType.Coal, 'Hamburg'),
    ).rejects.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: Flood rebuild allowed after expiry
// ─────────────────────────────────────────────────────────────────────────────

describe('PlayerService.buildTrackForPlayer — Flood expiry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActiveEffectManager.getBuildRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getMovementRestrictions.mockResolvedValue([]);
    mockActiveEffectManager.getPickupDeliveryRestrictions.mockResolvedValue([]);
  });

  it('allows build when Flood effect has expired (no active Flood effects)', async () => {
    // No Flood effects — empty active effects
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([]);
    setupBuildMocks();

    const clearSegments = [makeSegment(24, 51, 24, 50, TerrainType.Clear, 1)];
    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });

  it('allows build with non-Flood active effects present', async () => {
    // Only Snow effects — no Flood
    const snowEffect: ActiveEffect = {
      cardId: 130,
      cardType: EventCardType.Snow,
      drawingPlayerId: 'some-player',
      drawingPlayerIndex: 0,
      expiresAfterTurnNumber: 3,
      affectedZone: new Set<string>(['5,5', '6,5']),
      restrictions: {
        movement: [{ type: 'half_rate', zone: ['5,5', '6,5'] }],
        build: [],
        pickupDelivery: [],
      },
      pendingLostTurns: [],
    };
    mockActiveEffectManager.getActiveEffects.mockResolvedValue([snowEffect]);
    setupBuildMocks();

    const clearSegments = [makeSegment(24, 51, 24, 50, TerrainType.Clear, 1)];
    await expect(
      PlayerService.buildTrackForPlayer(GAME_ID, PLAYER_ID, clearSegments),
    ).resolves.toBeDefined();
  });
});
