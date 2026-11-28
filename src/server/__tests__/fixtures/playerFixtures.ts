import { v4 as uuidv4 } from 'uuid';
import { db } from '../../db';
import { PlayerService } from '../../services/playerService';
import { Player, TrainType } from '../../../shared/types/GameTypes';
import { LoadType } from '../../../shared/types/LoadTypes';

/** What a test may vary about a fixture player; everything else is the game's starting state. */
export interface TestPlayerOptions {
  id?: string;
  /** The owning user. `createTestPlayer` generates one when omitted. */
  userId?: string;
  name?: string;
  /** Hex colour. Must be unique within a game, so set it when a test creates two players. */
  color?: string;
  money?: number;
  trainType?: TrainType;
  turnNumber?: number;
  /** Train position; screen `x`/`y` default to 0. */
  position?: { row: number; col: number; x?: number; y?: number };
  remainingMovement?: number;
  loads?: LoadType[];
}

/**
 * A player as the game starts them: ECU 50M, a Freight, no loads, turn 1, at
 * milepost (0, 0). `PlayerService.createPlayer` deals the hand, so it is empty here.
 */
export function buildTestPlayer(options: TestPlayerOptions = {}): Player {
  const position = options.position ?? { row: 0, col: 0 };
  return {
    id: options.id ?? uuidv4(),
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    name: options.name ?? 'Test Player',
    color: options.color ?? '#FF0000',
    money: options.money ?? 50,
    trainType: options.trainType ?? TrainType.Freight,
    turnNumber: options.turnNumber ?? 1,
    trainState: {
      position: { x: position.x ?? 0, y: position.y ?? 0, row: position.row, col: position.col },
      movementHistory: [],
      remainingMovement: options.remainingMovement ?? 9,
      loads: options.loads ?? [],
    },
    hand: [],
  };
}

/** Insert a `users` row with a username and email derived from the id. */
export async function createTestUser(userId: string = uuidv4()): Promise<string> {
  await db.query(
    'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
    [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash'],
  );
  return userId;
}

/**
 * Insert a user and create their player in `gameId` through
 * `PlayerService.createPlayer` (which deals the opening hand).
 */
export async function createTestPlayer(
  gameId: string,
  options: TestPlayerOptions = {},
): Promise<{ userId: string; playerId: string }> {
  const userId = await createTestUser(options.userId);
  const player = buildTestPlayer({ ...options, userId });
  await PlayerService.createPlayer(gameId, player);
  return { userId, playerId: player.id };
}

export interface TestPlayerTrackOptions {
  /** Stored as given; tests that only need a cost can leave it empty. */
  segments?: unknown[];
  totalCost?: number;
  /** Track spend not yet settled this turn. */
  turnBuildCost?: number;
  /** `'now'` stamps the row as built just now; `null` (default) leaves it unbuilt. */
  lastBuildTimestamp?: 'now' | null;
}

/** Insert a player's `player_tracks` row, replacing the row if one already exists. */
export async function seedPlayerTrack(
  gameId: string,
  playerId: string,
  options: TestPlayerTrackOptions = {},
): Promise<void> {
  await db.query(
    `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN NOW() ELSE NULL END)
     ON CONFLICT (game_id, player_id)
     DO UPDATE SET segments = EXCLUDED.segments, total_cost = EXCLUDED.total_cost,
                   turn_build_cost = EXCLUDED.turn_build_cost, last_build_timestamp = EXCLUDED.last_build_timestamp`,
    [
      gameId,
      playerId,
      JSON.stringify(options.segments ?? []),
      options.totalCost ?? 0,
      options.turnBuildCost ?? 0,
      options.lastBuildTimestamp === 'now',
    ],
  );
}
