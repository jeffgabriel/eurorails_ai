import { db } from '../db';
import { PlayerService } from '../services/playerService';
import { v4 as uuidv4 } from 'uuid';
import '@jest/globals';
import { LoadType } from '../../shared/types/LoadTypes';
import { cleanDatabase } from '../db/index';
import { TerrainType, TrainType } from '../../shared/types/GameTypes';
import { DemandDeckService } from '../services/demandDeckService';
import { TrackService } from '../services/trackService';
import { TurnGuardError, TurnGuardErrorCode } from '../services/turnGuard';
import { loadGridPoints } from '../services/MapTopology';
import { isCityMilepostOf } from '../services/trainMovement';
import { activeEffectManager } from '../services/ActiveEffectManager';
import { EventCardType, PerPlayerEffect } from '../../shared/types/EventCard';

// Force Jest to run this test file serially
export const test = { concurrent: false };

/** Asserts a deliverLoadForUser result is a successful delivery (not restricted). */
function expectDeliverySuccess(result: { restricted: true; reason: string } | { restricted?: false; payment: number; repayment: number; updatedMoney: number; updatedDebtOwed: number; updatedLoads: LoadType[]; newCard: any }): asserts result is { payment: number; repayment: number; updatedMoney: number; updatedDebtOwed: number; updatedLoads: LoadType[]; newCard: any } {
    expect('restricted' in result && result.restricted).toBeFalsy();
}

/** Puts a player's train on a milepost of the named city (deliveries require it). */
async function placeTrainAtCity(playerId: string, cityName: string): Promise<void> {
    for (const point of loadGridPoints().values()) {
        if (isCityMilepostOf(point.row, point.col, cityName)) {
            await db.query(
                'UPDATE players SET position_row = $1, position_col = $2 WHERE id = $3',
                [point.row, point.col, playerId]
            );
            return;
        }
    }
    throw new Error(`No city milepost found for ${cityName}`);
}

// Helper to run a query with automatic connection management
async function runQuery<T = any>(queryFn: (client: any) => Promise<T>): Promise<T> {
    const client = await db.connect();
    try {
        return await queryFn(client);
    } finally {
        client.release();
    }
}

describe('PlayerService Integration Tests', () => {
    let gameId: string;

    beforeEach(async () => {
        gameId = uuidv4();
        DemandDeckService.destroyAllInstances();
        await runQuery(async (client) => {
            await client.query(
                'INSERT INTO games (id, status, current_player_index, max_players) VALUES ($1, $2, $3, $4)',
                [gameId, 'active', 0, 6]
            );
        });
    });

    afterEach(async () => {
        await runQuery(async (client) => {
            // Delete in dependency order to avoid constraint errors
            await client.query('DELETE FROM turn_actions');
            await client.query('DELETE FROM movement_history');
            await client.query('DELETE FROM player_tracks');
            await client.query('DELETE FROM games'); // Delete games first (they reference players)
            await client.query('DELETE FROM players');
            await client.query('DELETE FROM users');
        });
    });

    describe('Player Operations', () => {
        it('should create a new player', async () => {
            const player = {
                id: uuidv4(),
                name: 'Test Player',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player);
            const result = await db.query('SELECT * FROM players WHERE id = $1', [player.id]);
            expect(result.rows.length).toBe(1);
            expect(result.rows[0].loads).toEqual([]);
        });

        it('should prevent duplicate colors in the same game', async () => {
            const player1 = {
                id: uuidv4(),
                name: 'Player 1',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player1);

            const player2 = {
                id: uuidv4(),
                name: 'Player 2',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await expect(PlayerService.createPlayer(gameId, player2))
                .rejects.toThrow('Color already taken by another player');
        });

        it('should validate color format', async () => {
            const player = {
                id: uuidv4(),
                name: 'Test Player',
                color: 'invalid-color',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await expect(PlayerService.createPlayer(gameId, player))
                .rejects.toThrow('Invalid color format');
        });
    });

    describe('Track usage fees (move-train + undo)', () => {
        it('charges ECU 4M per distinct opponent per turn and supports undo reversal', async () => {
            const user1 = uuidv4();
            const user2 = uuidv4();
            await runQuery(async (client) => {
                await client.query(
                    `INSERT INTO users (id, username, email, password_hash)
                     VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
                    [
                        user1, 'u1', 'u1@example.com', 'hash',
                        user2, 'u2', 'u2@example.com', 'hash'
                    ]
                );
            });

            const p1Id = uuidv4();
            const p2Id = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: p1Id,
                userId: user1,
                name: 'P1',
                color: '#ff0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 1000, col: 1000 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[],
                },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: p2Id,
                userId: user2,
                name: 'P2',
                color: '#00ff00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 1000, col: 1003 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[],
                },
                hand: []
            } as any);

            // Track graph (use out-of-map coordinates to avoid accidental major-city public edges):
            // P1 owns 1000,1000-1000,1001; P2 owns 1000,1001-1000,1002 and 1000,1002-1000,1003
            await TrackService.saveTrackState(gameId, p1Id, {
                playerId: p1Id,
                gameId,
                segments: [
                    {
                        from: { x: 0, y: 0, row: 1000, col: 1000, terrain: TerrainType.Clear },
                        to: { x: 0, y: 0, row: 1000, col: 1001, terrain: TerrainType.Clear },
                        cost: 1,
                    }
                ],
                totalCost: 1,
                turnBuildCost: 0,
                lastBuildTimestamp: new Date() as any,
            } as any);
            await TrackService.saveTrackState(gameId, p2Id, {
                playerId: p2Id,
                gameId,
                segments: [
                    {
                        from: { x: 0, y: 0, row: 1000, col: 1001, terrain: TerrainType.Clear },
                        to: { x: 0, y: 0, row: 1000, col: 1002, terrain: TerrainType.Clear },
                        cost: 1,
                    },
                    {
                        from: { x: 0, y: 0, row: 1000, col: 1002, terrain: TerrainType.Clear },
                        to: { x: 0, y: 0, row: 1000, col: 1003, terrain: TerrainType.Clear },
                        cost: 1,
                    }
                ],
                totalCost: 2,
                turnBuildCost: 0,
                lastBuildTimestamp: new Date() as any,
            } as any);

            const move1 = await PlayerService.moveTrainForUser({
                gameId,
                userId: user1,
                to: { row: 1000, col: 1002, x: 0, y: 0 }
            });
            expect(move1.feeTotal).toBe(4);
            expect(move1.ownersPaid.map(o => o.playerId)).toEqual([p2Id]);

            const afterMove1P1 = await db.query('SELECT money, position_row, position_col FROM players WHERE id = $1', [p1Id]);
            const afterMove1P2 = await db.query('SELECT money FROM players WHERE id = $1', [p2Id]);
            expect(afterMove1P1.rows[0].money).toBe(46);
            expect(afterMove1P1.rows[0].position_row).toBe(1000);
            expect(afterMove1P1.rows[0].position_col).toBe(1002);
            expect(afterMove1P2.rows[0].money).toBe(54);

            // Second move in same turn over same opponent should not charge again
            const move2 = await PlayerService.moveTrainForUser({
                gameId,
                userId: user1,
                to: { row: 1000, col: 1003, x: 0, y: 0 }
            });
            expect(move2.feeTotal).toBe(0);

            // Movement history should be persisted server-side for refresh rehydration
            // (directionality / reversal checks are client-side but depend on this state after refresh).
            const mh = await db.query(
                `SELECT movement_path
                 FROM movement_history
                 WHERE player_id = $1 AND game_id = $2 AND turn_number = $3`,
                [p1Id, gameId, 1]
            );
            expect(mh.rows.length).toBe(1);
            const path = mh.rows[0].movement_path;
            expect(Array.isArray(path)).toBe(true);
            expect(path).toHaveLength(2);
            expect(path[0]?.from?.row).toBe(1000);
            expect(path[0]?.from?.col).toBe(1000);
            expect(path[0]?.to?.col).toBe(1002);
            expect(path[1]?.to?.col).toBe(1003);

            // Undo second move (no fee) -> position back to 0,2, money unchanged
            const undo2 = await PlayerService.undoLastActionForUser(gameId, user1);
            expect((undo2 as any).kind).toBe('move');
            const afterUndo2P1 = await db.query('SELECT money, position_row, position_col FROM players WHERE id = $1', [p1Id]);
            const afterUndo2P2 = await db.query('SELECT money FROM players WHERE id = $1', [p2Id]);
            expect(afterUndo2P1.rows[0].money).toBe(46);
            expect(afterUndo2P1.rows[0].position_col).toBe(1002);
            expect(afterUndo2P2.rows[0].money).toBe(54);

            // Undo first move -> reverse fee and restore to 0,0
            const undo1 = await PlayerService.undoLastActionForUser(gameId, user1);
            expect((undo1 as any).kind).toBe('move');
            const afterUndo1P1 = await db.query('SELECT money, position_row, position_col FROM players WHERE id = $1', [p1Id]);
            const afterUndo1P2 = await db.query('SELECT money FROM players WHERE id = $1', [p2Id]);
            expect(afterUndo1P1.rows[0].money).toBe(50);
            expect(afterUndo1P1.rows[0].position_col).toBe(1000);
            expect(afterUndo1P2.rows[0].money).toBe(50);
        });

        it('getPlayers returns the latest movementHistory by timestamps (not UUID ordering)', async () => {
            const userId = uuidv4();
            await runQuery(async (client) => {
                await client.query(
                    `INSERT INTO users (id, username, email, password_hash)
                     VALUES ($1, $2, $3, $4)`,
                    [userId, 'mh_user', 'mh_user@example.com', 'hash']
                );
            });

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MH',
                color: '#ff0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 1, col: 1 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[],
                },
                hand: []
            } as any);

            const olderId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
            const newerId = '00000000-0000-0000-0000-000000000000';
            const olderPath = [{ from: { row: 1, col: 1 }, to: { row: 1, col: 2 }, cost: 0 }];
            const newerPath = [{ from: { row: 1, col: 2 }, to: { row: 1, col: 3 }, cost: 0 }];

            // Insert two movement_history rows for the same player. The "older" row has a higher UUID,
            // which would have been incorrectly selected by `ORDER BY id DESC`.
            await db.query(
                `INSERT INTO movement_history (id, player_id, game_id, movement_path, turn_number, created_at, updated_at)
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5, $6, $6)`,
                [olderId, playerId, gameId, JSON.stringify(olderPath), 1, '2000-01-01T00:00:00Z']
            );
            await db.query(
                `INSERT INTO movement_history (id, player_id, game_id, movement_path, turn_number, created_at, updated_at)
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5, $6, $6)`,
                [newerId, playerId, gameId, JSON.stringify(newerPath), 2, '2000-01-02T00:00:00Z']
            );

            // Update player to turn 2 so the query fetches the turn 2 movement history
            await db.query(
                `UPDATE players SET current_turn_number = 2 WHERE id = $1`,
                [playerId]
            );

            const players = await PlayerService.getPlayers(gameId, userId);
            const me = players.find(p => p.id === playerId);
            expect(me).toBeTruthy();
            expect(Array.isArray((me as any).trainState?.movementHistory)).toBe(true);
            expect((me as any).trainState.movementHistory).toEqual(newerPath);
        });

        it('rejects move when payer cannot afford new track-usage fees', async () => {
            const user1 = uuidv4();
            const user2 = uuidv4();
            await runQuery(async (client) => {
                await client.query(
                    `INSERT INTO users (id, username, email, password_hash)
                     VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
                    [
                        user1, 'u1b', 'u1b@example.com', 'hash',
                        user2, 'u2b', 'u2b@example.com', 'hash'
                    ]
                );
            });

            const p1Id = uuidv4();
            const p2Id = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: p1Id,
                userId: user1,
                name: 'P1',
                color: '#ff0000',
                money: 3,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 1000, col: 1000 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[],
                },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: p2Id,
                userId: user2,
                name: 'P2',
                color: '#00ff00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 1000, col: 1002 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[],
                },
                hand: []
            } as any);

            await TrackService.saveTrackState(gameId, p1Id, {
                playerId: p1Id,
                gameId,
                segments: [
                    {
                        from: { x: 0, y: 0, row: 1000, col: 1000, terrain: TerrainType.Clear },
                        to: { x: 0, y: 0, row: 1000, col: 1001, terrain: TerrainType.Clear },
                        cost: 1,
                    }
                ],
                totalCost: 1,
                turnBuildCost: 0,
                lastBuildTimestamp: new Date() as any,
            } as any);
            await TrackService.saveTrackState(gameId, p2Id, {
                playerId: p2Id,
                gameId,
                segments: [
                    {
                        from: { x: 0, y: 0, row: 1000, col: 1001, terrain: TerrainType.Clear },
                        to: { x: 0, y: 0, row: 1000, col: 1002, terrain: TerrainType.Clear },
                        cost: 1,
                    }
                ],
                totalCost: 1,
                turnBuildCost: 0,
                lastBuildTimestamp: new Date() as any,
            } as any);

            await expect(PlayerService.moveTrainForUser({
                gameId,
                userId: user1,
                to: { row: 1000, col: 1002, x: 0, y: 0 }
            })).rejects.toThrow('Insufficient funds for track usage fees');
        });
    });

    describe('Train purchases (upgrade / crossgrade)', () => {
        it('should allow Freight -> FastFreight upgrade for 20M when no track spent this turn', async () => {
            const playerId = uuidv4();
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            const player = {
                id: playerId,
                userId,
                name: 'Upgrader',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            const updated = await PlayerService.purchaseTrainType(
                gameId,
                userId,
                'upgrade',
                TrainType.FastFreight
            );

            expect(updated.trainType).toBe(TrainType.FastFreight);
            expect(updated.money).toBe(30);
        });

        it('should block upgrade if turn_build_cost > 0', async () => {
            const playerId = uuidv4();
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            const player = {
                id: playerId,
                userId,
                name: 'Blocked',
                color: '#00FF00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            // Simulate track spend this turn
            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())`,
                [gameId, playerId, JSON.stringify([]), 0, 1]
            );

            await expect(
                PlayerService.purchaseTrainType(gameId, userId, 'upgrade', TrainType.FastFreight)
            ).rejects.toThrow('Cannot upgrade after building track this turn');
        });

        it('should block crossgrade after any track was built this turn', async () => {
            const playerId = uuidv4();
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            const player = {
                id: playerId,
                userId,
                name: 'Crossgrader',
                color: '#0000FF',
                money: 50,
                trainType: TrainType.FastFreight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 12,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())`,
                [gameId, playerId, JSON.stringify([]), 0, 12]
            );

            await expect(
                PlayerService.purchaseTrainType(gameId, userId, 'crossgrade', TrainType.HeavyFreight)
            ).rejects.toThrow('Cannot crossgrade after building track this turn');
        });

        it('should block crossgrade if turn_build_cost > 15', async () => {
            const playerId = uuidv4();
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            const player = {
                id: playerId,
                userId,
                name: 'CrossgradeBlocked',
                color: '#000000',
                money: 50,
                trainType: TrainType.HeavyFreight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())`,
                [gameId, playerId, JSON.stringify([]), 0, 16]
            );

            await expect(
                PlayerService.purchaseTrainType(gameId, userId, 'crossgrade', TrainType.FastFreight)
            ).rejects.toThrow('Cannot crossgrade after building track this turn');
        });

        it('should block crossgrade if current loads exceed target capacity', async () => {
            const playerId = uuidv4();
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            const player = {
                id: playerId,
                userId,
                name: 'OverCapacity',
                color: '#8B4513',
                money: 50,
                trainType: TrainType.HeavyFreight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [LoadType.Wheat, LoadType.Coal, LoadType.Oil] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            // Crossgrade heavy -> fast would reduce capacity to 2, but player has 3 loads.
            await expect(
                PlayerService.purchaseTrainType(gameId, userId, 'crossgrade', TrainType.FastFreight)
            ).rejects.toThrow('Cannot crossgrade: too many loads for target train capacity');
        });
    });

    describe('Default Game', () => {
        it('should initialize default game with correct values', async () => {
            const defaultGameId = await PlayerService.initializeDefaultGame();
            const result = await db.query('SELECT * FROM games WHERE id = $1', [defaultGameId]);
            expect(result.rows.length).toBe(1);
            expect(result.rows[0].status).toBe('setup');
        });
    });

    describe('Load Delivery', () => {
        it('should deliver a load immediately server-side and prevent double delivery', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            const player = {
                id: playerId,
                userId,
                name: 'Deliverer',
                color: '#123456',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            expect(card).toBeTruthy();
            if (!card) {
                throw new Error('Expected demand card to exist');
            }
            const demand = card.demands[0];

            // Ensure the player is carrying the required load and has baseline money
            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const result = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );

            expectDeliverySuccess(result);
            expect(result.payment).toBe(demand.payment);
            expect(result.newCard.id).toBeDefined();
            expect(result.updatedLoads).toEqual([]);
            expect(result.updatedMoney).toBe(50 + demand.payment);

            const after = await db.query('SELECT money, loads, hand FROM players WHERE id = $1', [playerId]);
            expect(after.rows[0].money).toBe(50 + demand.payment);
            expect(after.rows[0].loads).toEqual([]);
            expect(after.rows[0].hand).toHaveLength(3);
            expect(after.rows[0].hand).not.toContain(cardId);
            expect(after.rows[0].hand).toContain(result.newCard.id);

            // Drawing the replacement card above can randomly surface a coastal Strike
            // event card, which processEventCard persists as an active effect on the game.
            // deliverLoadForUser checks Strike restrictions BEFORE the hand check, so a
            // lingering Strike would short-circuit with a `{ restricted: true }` result and
            // mask the "card not in hand" behavior this test targets. Clear any incidental
            // active effect so the second attempt is isolated to the double-delivery guard.
            await db.query('UPDATE games SET active_event = NULL WHERE id = $1', [gameId]);

            // Second attempt should fail because the demand card has already been replaced
            await expect(
                PlayerService.deliverLoadForUser(gameId, userId, demand.city, demand.resource, cardId)
            ).rejects.toThrow('Demand card not in hand');
        });

        it('should undo the last delivery and restore money, load, and the discarded demand card', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            const player = {
                id: playerId,
                userId,
                name: 'UndoDeliverer',
                color: '#654321',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            expect(card).toBeTruthy();
            if (!card) throw new Error('Expected demand card to exist');

            const demand = card.demands[0];
            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const delivered = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );
            expectDeliverySuccess(delivered);
            expect(delivered.updatedMoney).toBe(50 + demand.payment);
            expect(delivered.updatedLoads).toEqual([]);
            expect(delivered.newCard.id).toBeDefined();

            const undone = await PlayerService.undoLastActionForUser(gameId, userId);
            expect(undone.kind).toBe('deliver');
            expect(undone.updatedMoney).toBe(50);
            if (undone.kind !== 'deliver') throw new Error('Expected deliver undo');
            expect(undone.updatedLoads).toEqual([demand.resource]);
            expect(undone.removedCardId).toBe(delivered.newCard.id);
            expect(undone.restoredCard.id).toBe(cardId);

            const after = await db.query('SELECT money, loads, hand FROM players WHERE id = $1', [playerId]);
            expect(after.rows[0].money).toBe(50);
            expect(after.rows[0].loads).toEqual([demand.resource]);
            expect(after.rows[0].hand).toHaveLength(3);
            expect(after.rows[0].hand).toContain(cardId);
            expect(after.rows[0].hand).not.toContain(delivered.newCard.id);

            // The card should no longer be considered dealt after undo.
            expect(DemandDeckService.getInstanceForGame(gameId).returnDealtCardToTop(delivered.newCard.id)).toBe(false);
        });

        it('should correctly undo delivery when debt was repaid from the payoff', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            const player = {
                id: playerId,
                userId,
                name: 'UndoDebtDeliverer',
                color: '#111111',
                money: 100,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: {x: 0, y: 0, row: 0, col: 0},
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            };
            await PlayerService.createPlayer(gameId, player as any);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            expect(card).toBeTruthy();
            if (!card) throw new Error('Expected demand card to exist');

            const demand = card.demands[0];

            // Set player with debt (40M) and load
            await db.query(
                'UPDATE players SET loads = $1, money = $2, debt_owed = $3 WHERE id = $4',
                [[demand.resource], 100, 40, playerId]
            );

            // Deliver load - the payment should partially repay the debt
            await placeTrainAtCity(playerId, demand.city);
            const delivered = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );

            // Verify debt repayment logic: payment goes to debt first
            expectDeliverySuccess(delivered);
            const expectedRepayment = Math.min(demand.payment, 40);
            const expectedNetPayment = demand.payment - expectedRepayment;
            expect(delivered.repayment).toBe(expectedRepayment);
            expect(delivered.updatedMoney).toBe(100 + expectedNetPayment);
            expect(delivered.updatedDebtOwed).toBe(40 - expectedRepayment);
            expect(delivered.updatedLoads).toEqual([]);

            // Undo the delivery
            const undone = await PlayerService.undoLastActionForUser(gameId, userId);
            expect(undone.kind).toBe('deliver');
            if (undone.kind !== 'deliver') throw new Error('Expected deliver undo');

            // Verify undo restored debt and money correctly:
            // - Debt should be restored (40M)
            // - Money should have net payment removed (back to 100M)
            expect(undone.updatedDebtOwed).toBe(40);
            expect(undone.updatedMoney).toBe(100);
            expect(undone.updatedLoads).toEqual([demand.resource]);
            expect(undone.removedCardId).toBe(delivered.newCard.id);
            expect(undone.restoredCard.id).toBe(cardId);

            // Verify database state
            const after = await db.query('SELECT money, debt_owed, loads, hand FROM players WHERE id = $1', [playerId]);
            expect(after.rows[0].money).toBe(100);
            expect(after.rows[0].debt_owed).toBe(40);
            expect(after.rows[0].loads).toEqual([demand.resource]);
            expect(after.rows[0].hand).toHaveLength(3);
            expect(after.rows[0].hand).toContain(cardId);
            expect(after.rows[0].hand).not.toContain(delivered.newCard.id);
        });
    });

    describe('Discard hand (skip turn)', () => {
        it('should discard all 3 cards, draw 3 new cards, and advance the turn', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();

            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'Discarder',
                color: '#AA0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'Other',
                color: '#00AA00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            const beforeDeck = DemandDeckService.getInstanceForGame(gameId).getDeckState();
            const beforePlayerRow = await db.query('SELECT hand, current_turn_number FROM players WHERE id = $1', [playerId1]);
            const oldHand: number[] = beforePlayerRow.rows[0].hand;
            const oldTurnNumber: number = beforePlayerRow.rows[0].current_turn_number;
            expect(Array.isArray(oldHand)).toBe(true);
            expect(oldHand).toHaveLength(3);

            const result = await PlayerService.discardHandForUser(gameId, userId1);
            expect(result.currentPlayerIndex).toBe(1);

            const afterDeck = DemandDeckService.getInstanceForGame(gameId).getDeckState();
            // At least 3 cards discarded (old hand); may be more if event cards were drawn and discarded
            expect(afterDeck.discardPileSize).toBeGreaterThanOrEqual(beforeDeck.discardPileSize + 3);
            // All dealt cards should be accounted for (3 new hand cards dealt, same net count)
            expect(afterDeck.dealtCardsCount).toBe(beforeDeck.dealtCardsCount);

            const afterPlayerRow = await db.query('SELECT hand, current_turn_number FROM players WHERE id = $1', [playerId1]);
            const newHand: number[] = afterPlayerRow.rows[0].hand;
            const newTurnNumber: number = afterPlayerRow.rows[0].current_turn_number;
            expect(newHand).toHaveLength(3);
            expect(newTurnNumber).toBe(oldTurnNumber + 1);
            // Old hand should not remain intact (high probability); enforce at least one different id.
            const overlap = newHand.filter((id) => oldHand.includes(id));
            expect(overlap.length).toBeLessThan(3);

            const gameRow = await db.query('SELECT current_player_index FROM games WHERE id = $1', [gameId]);
            expect(gameRow.rows[0].current_player_index).toBe(1);
        });

        it('should reject discard when it is not your turn', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            // Force current player index to 1 (P2's turn)
            await db.query('UPDATE games SET current_player_index = 1 WHERE id = $1', [gameId]);

            await expect(
                PlayerService.discardHandForUser(gameId, userId1)
            ).rejects.toThrow('Not your turn');
        });

        it('should reject discard when turn_build_cost > 0', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            // Simulate track spend this turn for P1
            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())`,
                [gameId, playerId1, JSON.stringify([]), 0, 1]
            );

            await expect(
                PlayerService.discardHandForUser(gameId, userId1)
            ).rejects.toThrow('Cannot discard hand after building track this turn');
        });

        it('should reject discard when server-tracked actions exist this turn', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            const row = await db.query('SELECT current_turn_number FROM players WHERE id = $1', [playerId1]);
            const turnNumber: number = row.rows[0].current_turn_number;

            await db.query(
                `INSERT INTO turn_actions (player_id, game_id, turn_number, actions)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [playerId1, gameId, turnNumber, JSON.stringify([{ kind: 'deliver', payment: 0 }])]
            );

            await expect(
                PlayerService.discardHandForUser(gameId, userId1)
            ).rejects.toThrow('Cannot discard hand after performing actions this turn');
        });
    });

    describe('Movement state persistence', () => {
        it('should load movement history for current turn only, not previous turns', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MovementTester',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 2, // Current turn is 2
                trainState: {
                    position: { x: 100, y: 100, row: 5, col: 5 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Insert movement history for turn 1 (previous turn)
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 1, JSON.stringify([
                    { from: { row: 0, col: 0 }, to: { row: 1, col: 1 }, cost: 3 }
                ])]
            );

            // Insert movement history for turn 2 (current turn)
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 2, JSON.stringify([
                    { from: { row: 5, col: 5 }, to: { row: 6, col: 6 }, cost: 2 }
                ])]
            );

            // getPlayers should return movement history for turn 2 only
            const players = await PlayerService.getPlayers(gameId, userId);
            const player = players.find(p => p.id === playerId);

            expect(player).toBeDefined();
            expect(player!.trainState.movementHistory).toHaveLength(1);
            expect(player!.trainState.movementHistory[0].from.row).toBe(5);
            expect(player!.trainState.movementHistory[0].to.row).toBe(6);
            expect(player!.trainState.movementHistory[0].cost).toBe(2);
        });

        it('should calculate remainingMovement from movement history costs', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MovementCalc',
                color: '#00FF00',
                money: 50,
                trainType: TrainType.Freight, // 9 movement points max
                turnNumber: 1,
                trainState: {
                    position: { x: 100, y: 100, row: 5, col: 5 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Insert movement history with costs totaling 5 movement points
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 1, JSON.stringify([
                    { from: { row: 5, col: 5 }, to: { row: 6, col: 6 }, cost: 2 },
                    { from: { row: 6, col: 6 }, to: { row: 7, col: 7 }, cost: 3 }
                ])]
            );

            const players = await PlayerService.getPlayers(gameId, userId);
            const player = players.find(p => p.id === playerId);

            expect(player).toBeDefined();
            // Max movement (9) - costs used (2 + 3 = 5) = 4 remaining
            expect(player!.trainState.remainingMovement).toBe(4);
        });

        it('should return full movement when no movement history exists for current turn', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'NoMovement',
                color: '#0000FF',
                money: 50,
                trainType: TrainType.FastFreight, // 12 movement points max
                turnNumber: 1,
                trainState: {
                    position: { x: 100, y: 100, row: 5, col: 5 },
                    movementHistory: [],
                    remainingMovement: 12,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // No movement history inserted - should have full movement

            const players = await PlayerService.getPlayers(gameId, userId);
            const player = players.find(p => p.id === playerId);

            expect(player).toBeDefined();
            expect(player!.trainState.remainingMovement).toBe(12); // Full FastFreight speed
        });

        it('should not count previous turn movement against current turn remaining movement', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'TurnBoundary',
                color: '#FF00FF',
                money: 50,
                trainType: TrainType.Freight, // 9 movement points max
                turnNumber: 3, // Current turn is 3
                trainState: {
                    position: { x: 100, y: 100, row: 5, col: 5 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Insert movement history for previous turns (should be ignored)
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 1, JSON.stringify([
                    { from: { row: 0, col: 0 }, to: { row: 1, col: 1 }, cost: 5 }
                ])]
            );
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 2, JSON.stringify([
                    { from: { row: 1, col: 1 }, to: { row: 2, col: 2 }, cost: 7 }
                ])]
            );

            // Insert movement for current turn (turn 3) with cost 2
            await db.query(
                `INSERT INTO movement_history (player_id, game_id, turn_number, movement_path)
                 VALUES ($1, $2, $3, $4)`,
                [playerId, gameId, 3, JSON.stringify([
                    { from: { row: 5, col: 5 }, to: { row: 6, col: 6 }, cost: 2 }
                ])]
            );

            const players = await PlayerService.getPlayers(gameId, userId);
            const player = players.find(p => p.id === playerId);

            expect(player).toBeDefined();
            // Should only count turn 3's cost (2), not turn 1 (5) or turn 2 (7)
            expect(player!.trainState.remainingMovement).toBe(7); // 9 - 2 = 7
            expect(player!.trainState.movementHistory).toHaveLength(1);
        });
    });

    describe('Restart (reset) - mercy rule', () => {
        it('should restart the active player: reset money/train/loads/position, replace hand, and clear track (without ending turn)', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'Restarter',
                color: '#AA0000',
                money: 50,
                trainType: TrainType.FastFreight,
                turnNumber: 1,
                trainState: {
                    position: { x: 10, y: 20, row: 1, col: 2 },
                    movementHistory: [],
                    remainingMovement: 12,
                    loads: [LoadType.Wheat, LoadType.Coal] as LoadType[]
                },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'Other',
                color: '#00AA00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Mutate player 1 to a non-default state in DB to ensure restart really resets it.
            await db.query(
                `UPDATE players
                 SET money = 123,
                     train_type = $1,
                     loads = $2,
                     position_x = 999,
                     position_y = 888,
                     position_row = 77,
                     position_col = 66
                 WHERE id = $3`,
                [TrainType.Superfreight, [LoadType.Oil, LoadType.Coal], playerId1]
            );

            // Give player 1 track to clear
            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())
                 ON CONFLICT (game_id, player_id)
                 DO UPDATE SET segments = EXCLUDED.segments, total_cost = EXCLUDED.total_cost, turn_build_cost = EXCLUDED.turn_build_cost, last_build_timestamp = EXCLUDED.last_build_timestamp`,
                [gameId, playerId1, JSON.stringify([{ from: { row: 0, col: 0 }, to: { row: 0, col: 1 } }]), 42, 0]
            );

            const before = await db.query(
                'SELECT hand, current_turn_number FROM players WHERE id = $1',
                [playerId1]
            );
            const oldHand: number[] = before.rows[0].hand;
            const oldTurnNumber: number = before.rows[0].current_turn_number;
            expect(oldHand).toHaveLength(3);

            const gameBefore = await db.query('SELECT current_player_index FROM games WHERE id = $1', [gameId]);
            expect(gameBefore.rows[0].current_player_index).toBe(0);

            const restarted = await PlayerService.restartForUser(gameId, userId1);
            expect(restarted.money).toBe(50);
            expect(restarted.trainType).toBe(TrainType.Freight);
            expect(Array.isArray(restarted.trainState?.loads) ? restarted.trainState.loads : []).toEqual([]);
            expect(restarted.trainState?.position).toBeUndefined();
            expect(restarted.hand).toHaveLength(3);

            const after = await db.query(
                'SELECT money, train_type, loads, position_x, position_y, position_row, position_col, hand, current_turn_number FROM players WHERE id = $1',
                [playerId1]
            );
            expect(after.rows[0].money).toBe(50);
            expect(after.rows[0].train_type).toBe(TrainType.Freight);
            expect(after.rows[0].loads).toEqual([]);
            expect(after.rows[0].position_x).toBeNull();
            expect(after.rows[0].position_y).toBeNull();
            expect(after.rows[0].position_row).toBeNull();
            expect(after.rows[0].position_col).toBeNull();
            expect(after.rows[0].hand).toHaveLength(3);
            expect(after.rows[0].current_turn_number).toBe(oldTurnNumber);

            const trackAfter = await db.query(
                'SELECT segments, total_cost, turn_build_cost FROM player_tracks WHERE game_id = $1 AND player_id = $2',
                [gameId, playerId1]
            );
            expect(trackAfter.rows.length).toBe(1);
            const segs = typeof trackAfter.rows[0].segments === 'string'
                ? JSON.parse(trackAfter.rows[0].segments || '[]')
                : (trackAfter.rows[0].segments || []);
            expect(segs).toEqual([]);
            expect(Number(trackAfter.rows[0].total_cost)).toBe(0);
            expect(Number(trackAfter.rows[0].turn_build_cost)).toBe(0);

            const gameAfter = await db.query('SELECT current_player_index FROM games WHERE id = $1', [gameId]);
            expect(gameAfter.rows[0].current_player_index).toBe(0);

            // Old hand should have been discarded; enforce that at least one card differs.
            const newHand: number[] = after.rows[0].hand;
            const overlap = newHand.filter((id) => oldHand.includes(id));
            expect(overlap.length).toBeLessThan(3);
        });

        it('should reject restart when it is not your turn', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            // Force current player index to 1 (P2's turn)
            await db.query('UPDATE games SET current_player_index = 1 WHERE id = $1', [gameId]);

            await expect(
                PlayerService.restartForUser(gameId, userId1)
            ).rejects.toThrow('Not your turn');
        });

        it('should reject restart when turn_build_cost > 0', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            // Simulate track spend this turn for P1
            await db.query(
                `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost, last_build_timestamp)
                 VALUES ($1, $2, $3, $4, $5, NOW())`,
                [gameId, playerId1, JSON.stringify([]), 0, 1]
            );

            await expect(
                PlayerService.restartForUser(gameId, userId1)
            ).rejects.toThrow('Cannot restart after building track this turn');
        });

        it('should reject restart when server-tracked actions exist this turn', async () => {
            DemandDeckService.destroyAllInstances();

            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#111111',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#222222',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            const row = await db.query('SELECT current_turn_number FROM players WHERE id = $1', [playerId1]);
            const turnNumber: number = row.rows[0].current_turn_number;
            await db.query(
                `INSERT INTO turn_actions (player_id, game_id, turn_number, actions)
                 VALUES ($1, $2, $3, $4::jsonb)`,
                [playerId1, gameId, turnNumber, JSON.stringify([{ kind: 'deliver', payment: 0 }])]
            );

            await expect(
                PlayerService.restartForUser(gameId, userId1)
            ).rejects.toThrow('Cannot restart after performing actions this turn');
        });
    });

    describe('Mercy Borrowing - borrowForUser', () => {
        it('should borrow 10 ECU and incur 20 ECU debt', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'Borrower',
                color: '#FF0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            const result = await PlayerService.borrowForUser(gameId, userId, 10);

            expect(result.borrowedAmount).toBe(10);
            expect(result.debtIncurred).toBe(20); // 2x borrowed
            expect(result.updatedMoney).toBe(60); // 50 + 10
            expect(result.updatedDebtOwed).toBe(20);

            // Verify database state
            const after = await db.query('SELECT money, debt_owed FROM players WHERE id = $1', [playerId]);
            expect(after.rows[0].money).toBe(60);
            expect(after.rows[0].debt_owed).toBe(20);
        });

        it('should allow borrowing minimum amount (1 ECU)', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MinBorrower',
                color: '#00FF00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            const result = await PlayerService.borrowForUser(gameId, userId, 1);

            expect(result.borrowedAmount).toBe(1);
            expect(result.debtIncurred).toBe(2);
            expect(result.updatedMoney).toBe(51);
            expect(result.updatedDebtOwed).toBe(2);
        });

        it('should allow borrowing maximum amount (20 ECU)', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MaxBorrower',
                color: '#0000FF',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            const result = await PlayerService.borrowForUser(gameId, userId, 20);

            expect(result.borrowedAmount).toBe(20);
            expect(result.debtIncurred).toBe(40);
            expect(result.updatedMoney).toBe(70);
            expect(result.updatedDebtOwed).toBe(40);
        });

        it('should accumulate debt with multiple borrows', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'MultiBorrower',
                color: '#FFFF00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // First borrow
            const result1 = await PlayerService.borrowForUser(gameId, userId, 10);
            expect(result1.updatedMoney).toBe(60);
            expect(result1.updatedDebtOwed).toBe(20);

            // Second borrow (debt accumulates)
            const result2 = await PlayerService.borrowForUser(gameId, userId, 5);
            expect(result2.updatedMoney).toBe(65);
            expect(result2.updatedDebtOwed).toBe(30); // 20 + 10
        });

        it('should reject borrow amount of 0', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'ZeroBorrower',
                color: '#FF00FF',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await expect(
                PlayerService.borrowForUser(gameId, userId, 0)
            ).rejects.toThrow('Amount must be between 1 and 20');
        });

        it('should reject borrow amount over 20', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'OverBorrower',
                color: '#00FFFF',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await expect(
                PlayerService.borrowForUser(gameId, userId, 21)
            ).rejects.toThrow('Amount must be between 1 and 20');
        });

        it('should reject negative borrow amount', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'NegBorrower',
                color: '#808080',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await expect(
                PlayerService.borrowForUser(gameId, userId, -5)
            ).rejects.toThrow('Amount must be between 1 and 20');
        });

        it('should reject non-integer borrow amount', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'FloatBorrower',
                color: '#C0C0C0',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await expect(
                PlayerService.borrowForUser(gameId, userId, 5.5)
            ).rejects.toThrow('Amount must be an integer');
        });

        it('should reject NaN borrow amount', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'NaNBorrower',
                color: '#404040',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            await expect(
                PlayerService.borrowForUser(gameId, userId, NaN)
            ).rejects.toThrow('Amount must be an integer');
        });

        it('should reject borrow when not player turn', async () => {
            const userId1 = uuidv4();
            const userId2 = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId1, `user_${userId1.slice(0, 8)}`, `user_${userId1.slice(0, 8)}@test.local`, 'hash']
            );
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId2, `user_${userId2.slice(0, 8)}`, `user_${userId2.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId1 = uuidv4();
            const playerId2 = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId1,
                userId: userId1,
                name: 'P1',
                color: '#AA0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            await PlayerService.createPlayer(gameId, {
                id: playerId2,
                userId: userId2,
                name: 'P2',
                color: '#00AA00',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);

            // Force current player index to 1 (P2's turn)
            await db.query('UPDATE games SET current_player_index = 1 WHERE id = $1', [gameId]);

            await expect(
                PlayerService.borrowForUser(gameId, userId1, 10)
            ).rejects.toThrow('Not your turn');
        });

        it('should reject borrow when player not found in game', async () => {
            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            // Player is not created in the game

            await expect(
                PlayerService.borrowForUser(gameId, userId, 10)
            ).rejects.toThrow('Player not found in game');
        });
    });

    describe('Turn guard (shared by the *ForUser actions)', () => {
        async function createSoloPlayer(): Promise<{ userId: string; playerId: string }> {
            const userId = uuidv4();
            const playerId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'Solo',
                color: '#AA0000',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                hand: []
            } as any);
            return { userId, playerId };
        }

        it.each(['setup', 'completed', 'abandoned'])(
            'should reject an action with a typed 409 while the game is %s',
            async (status) => {
                const { userId, playerId } = await createSoloPlayer();
                await db.query('UPDATE games SET status = $1 WHERE id = $2', [status, gameId]);

                await expect(
                    PlayerService.borrowForUser(gameId, userId, 10)
                ).rejects.toMatchObject({
                    name: 'TurnGuardError',
                    code: TurnGuardErrorCode.WrongStatus,
                    httpStatus: 409,
                });

                const row = await db.query('SELECT money, debt_owed FROM players WHERE id = $1', [playerId]);
                expect(row.rows[0].money).toBe(50);
                expect(Number(row.rows[0].debt_owed)).toBe(0);
            }
        );

        it('should allow mercy actions during initialBuild but not movement', async () => {
            const { userId } = await createSoloPlayer();
            await db.query('UPDATE games SET status = $1 WHERE id = $2', ['initialBuild', gameId]);

            const borrowed = await PlayerService.borrowForUser(gameId, userId, 5);
            expect(borrowed.updatedMoney).toBe(55);

            await expect(
                PlayerService.moveTrainForUser({ gameId, userId, to: { row: 1, col: 1 } })
            ).rejects.toMatchObject({ code: TurnGuardErrorCode.WrongStatus });
        });

        it('should reject a soft-deleted player with a typed 403', async () => {
            const { userId, playerId } = await createSoloPlayer();
            await db.query('UPDATE players SET is_deleted = true WHERE id = $1', [playerId]);

            await expect(
                PlayerService.borrowForUser(gameId, userId, 10)
            ).rejects.toMatchObject({
                name: 'TurnGuardError',
                code: TurnGuardErrorCode.NotAMember,
                httpStatus: 403,
            });
        });

        it('should reject a train purchase when it is not the player\'s turn', async () => {
            const { userId } = await createSoloPlayer();
            // Index 1 points past the only player, so nobody is the current player.
            await db.query('UPDATE games SET current_player_index = 1 WHERE id = $1', [gameId]);

            await expect(
                PlayerService.purchaseTrainType(gameId, userId, 'upgrade', TrainType.FastFreight)
            ).rejects.toBeInstanceOf(TurnGuardError);
        });
    });

    describe('End turn - endTurnForUser (#304)', () => {
        async function createTwoPlayers(): Promise<{ userIds: string[]; playerIds: string[] }> {
            const userIds = [uuidv4(), uuidv4()];
            const playerIds = [uuidv4(), uuidv4()];
            for (let i = 0; i < 2; i++) {
                await db.query(
                    'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                    [userIds[i], `user_${userIds[i].slice(0, 8)}`, `user_${userIds[i].slice(0, 8)}@test.local`, 'hash']
                );
                await PlayerService.createPlayer(gameId, {
                    id: playerIds[i],
                    userId: userIds[i],
                    name: `P${i + 1}`,
                    color: i === 0 ? '#AA0000' : '#00AA00',
                    money: 50,
                    trainType: TrainType.Freight,
                    turnNumber: 1,
                    trainState: { position: { x: 0, y: 0, row: 0, col: 0 }, movementHistory: [], remainingMovement: 9, loads: [] as LoadType[] },
                    hand: []
                } as any);
                // Pin created_at so the turn order is deterministic.
                await db.query(
                    "UPDATE players SET created_at = NOW() + ($1 || ' seconds')::interval WHERE id = $2",
                    [String(i), playerIds[i]]
                );
                await db.query(
                    `INSERT INTO player_tracks (game_id, player_id, segments, total_cost, turn_build_cost)
                     VALUES ($1, $2, '[]', 7, 7)
                     ON CONFLICT (game_id, player_id) DO UPDATE SET turn_build_cost = 7`,
                    [gameId, playerIds[i]]
                );
            }
            return { userIds, playerIds };
        }

        async function readState(playerId: string): Promise<{ index: number; turnNumber: number; turnBuildCost: number; money: number }> {
            const game = await db.query('SELECT current_player_index FROM games WHERE id = $1', [gameId]);
            const player = await db.query('SELECT current_turn_number, money FROM players WHERE id = $1', [playerId]);
            const track = await db.query(
                'SELECT turn_build_cost FROM player_tracks WHERE game_id = $1 AND player_id = $2',
                [gameId, playerId]
            );
            return {
                index: Number(game.rows[0].current_player_index),
                turnNumber: Number(player.rows[0].current_turn_number),
                turnBuildCost: Number(track.rows[0].turn_build_cost),
                money: Number(player.rows[0].money),
            };
        }

        it('should advance the turn, increment the turn number, and charge and reset the build cost', async () => {
            const { userIds, playerIds } = await createTwoPlayers();

            const result = await PlayerService.endTurnForUser(gameId, userIds[0]);

            expect(result).toEqual({ playerId: playerIds[0], turnNumber: 2, currentPlayerIndex: 1 });
            expect(await readState(playerIds[0])).toEqual({ index: 1, turnNumber: 2, turnBuildCost: 0, money: 43 });
            // The next player's bookkeeping is untouched.
            expect(await readState(playerIds[1])).toEqual({ index: 1, turnNumber: 1, turnBuildCost: 7, money: 50 });
        });

        it('should charge the build cost once when it is settled before the turn ends', async () => {
            const { userIds, playerIds } = await createTwoPlayers();

            const first = await PlayerService.settleBuildCostForUser(gameId, userIds[0]);
            expect(first).toEqual({ playerId: playerIds[0], charged: 7, money: 43 });
            // The turn has not ended: only money and the build cost moved.
            expect(await readState(playerIds[0])).toEqual({ index: 0, turnNumber: 1, turnBuildCost: 0, money: 43 });

            // A retry (e.g. after a failed end-turn request and a page reload) charges nothing.
            const second = await PlayerService.settleBuildCostForUser(gameId, userIds[0]);
            expect(second).toEqual({ playerId: playerIds[0], charged: 0, money: 43 });

            await PlayerService.endTurnForUser(gameId, userIds[0]);
            expect(await readState(playerIds[0])).toEqual({ index: 1, turnNumber: 2, turnBuildCost: 0, money: 43 });
        });

        it('should refuse to settle the build cost of a player who is not the current player', async () => {
            const { userIds, playerIds } = await createTwoPlayers();

            await expect(
                PlayerService.settleBuildCostForUser(gameId, userIds[1])
            ).rejects.toMatchObject({ code: TurnGuardErrorCode.NotYourTurn, httpStatus: 403 });

            expect(await readState(playerIds[1])).toEqual({ index: 0, turnNumber: 1, turnBuildCost: 7, money: 50 });
        });

        it('should reject a player who is not the current player and change nothing', async () => {
            const { userIds, playerIds } = await createTwoPlayers();

            await expect(
                PlayerService.endTurnForUser(gameId, userIds[1])
            ).rejects.toMatchObject({
                name: 'TurnGuardError',
                code: TurnGuardErrorCode.NotYourTurn,
                httpStatus: 403,
            });

            expect(await readState(playerIds[1])).toEqual({ index: 0, turnNumber: 1, turnBuildCost: 7, money: 50 });
        });

        it('should reject a second end-turn from the same player', async () => {
            const { userIds, playerIds } = await createTwoPlayers();

            await PlayerService.endTurnForUser(gameId, userIds[0]);
            await expect(
                PlayerService.endTurnForUser(gameId, userIds[0])
            ).rejects.toMatchObject({ code: TurnGuardErrorCode.NotYourTurn });

            expect((await readState(playerIds[0])).turnNumber).toBe(2);
        });

        describe('event effect expiry (#320)', () => {
            // Not a real card id, so a card drawn from the deck can never collide with it.
            const SEEDED_CARD_ID = 9130;

            /** Stores an effect as if `playerIds[drawerIndex]` drew it during their current turn. */
            async function seedEffect(
                playerIds: string[],
                drawerIndex: number,
                cardType: EventCardType,
                perPlayerEffects: PerPlayerEffect[] = [],
            ): Promise<void> {
                const turnRow = await db.query('SELECT current_turn_number FROM players WHERE id = $1', [playerIds[drawerIndex]]);
                const drawTurn = Number(turnRow.rows[0].current_turn_number);
                await runQuery(async (client) => {
                    await client.query('BEGIN');
                    await activeEffectManager.addActiveEffect(
                        gameId,
                        {
                            cardId: SEEDED_CARD_ID,
                            drawingPlayerId: playerIds[drawerIndex],
                            drawingPlayerIndex: drawerIndex,
                            expiresAfterTurnNumber: drawTurn + 1,
                            affectedZone: ['10,10'],
                        },
                        cardType,
                        perPlayerEffects,
                        client,
                    );
                    await client.query('COMMIT');
                });
            }

            async function isSeededEffectActive(): Promise<boolean> {
                const row = await db.query('SELECT active_event FROM games WHERE id = $1', [gameId]);
                const records: Array<{ cardId: number }> = row.rows[0].active_event ?? [];
                return records.some((record) => record.cardId === SEEDED_CARD_ID);
            }

            async function clearBuildCosts(): Promise<void> {
                await db.query('UPDATE player_tracks SET turn_build_cost = 0 WHERE game_id = $1', [gameId]);
            }

            it('should keep an event drawn by a human active until the end of that player\'s next turn', async () => {
                const { userIds, playerIds } = await createTwoPlayers();
                await seedEffect(playerIds, 0, EventCardType.Snow);

                // The drawing player finishes the turn the card was drawn in.
                await PlayerService.endTurnForUser(gameId, userIds[0]);
                expect(await isSeededEffectActive()).toBe(true);

                // The other player plays a full turn under the effect.
                await PlayerService.endTurnForUser(gameId, userIds[1]);
                expect(await isSeededEffectActive()).toBe(true);

                // It is discarded when the drawing player's next turn ends.
                await PlayerService.endTurnForUser(gameId, userIds[0]);
                expect(await isSeededEffectActive()).toBe(false);
            });

            it('should expire events when the drawing player ends a turn by discarding their hand', async () => {
                const { userIds, playerIds } = await createTwoPlayers();
                await clearBuildCosts();
                await seedEffect(playerIds, 0, EventCardType.Snow);

                await PlayerService.discardHandForUser(gameId, userIds[0]);
                expect(await isSeededEffectActive()).toBe(true);

                await PlayerService.endTurnForUser(gameId, userIds[1]);
                expect(await isSeededEffectActive()).toBe(true);

                await PlayerService.discardHandForUser(gameId, userIds[0]);
                expect(await isSeededEffectActive()).toBe(false);
            });

            it('should make the next player lose a turn to a Derailment drawn by a human', async () => {
                const { userIds, playerIds } = await createTwoPlayers();
                await seedEffect(playerIds, 0, EventCardType.Derailment, [
                    { playerId: playerIds[1], effectType: 'turn_lost', details: 'Derailment' },
                ]);

                const result = await PlayerService.endTurnForUser(gameId, userIds[0]);

                // P2's turn is skipped, so play returns to P1.
                expect(result.currentPlayerIndex).toBe(0);
                expect((await readState(playerIds[1])).turnNumber).toBe(1);
            });

            it('should make the next player lose a turn when the turn ends with a discard', async () => {
                const { userIds, playerIds } = await createTwoPlayers();
                await clearBuildCosts();
                await seedEffect(playerIds, 0, EventCardType.Derailment, [
                    { playerId: playerIds[1], effectType: 'turn_lost', details: 'Derailment' },
                ]);

                const result = await PlayerService.discardHandForUser(gameId, userIds[0]);

                expect(result.currentPlayerIndex).toBe(0);
                expect(result.nextPlayerId).toBe(playerIds[0]);
            });
        });

        it('should follow the initial build order during initialBuild', async () => {
            const { userIds, playerIds } = await createTwoPlayers();
            // Round 2 runs in reverse: P2 then P1, and P1 (last) starts the active phase.
            await db.query(
                `UPDATE games
                 SET status = 'initialBuild', initial_build_round = 2,
                     initial_build_order = $1, current_player_index = 1
                 WHERE id = $2`,
                [JSON.stringify([playerIds[1], playerIds[0]]), gameId]
            );

            await expect(
                PlayerService.endTurnForUser(gameId, userIds[0])
            ).rejects.toMatchObject({ code: TurnGuardErrorCode.NotYourTurn });

            const afterP2 = await PlayerService.endTurnForUser(gameId, userIds[1]);
            expect(afterP2.currentPlayerIndex).toBe(0);
            expect(await readState(playerIds[1])).toEqual({ index: 0, turnNumber: 2, turnBuildCost: 0, money: 43 });

            const afterP1 = await PlayerService.endTurnForUser(gameId, userIds[0]);
            expect(afterP1.currentPlayerIndex).toBe(0);
            const game = await db.query('SELECT status FROM games WHERE id = $1', [gameId]);
            expect(game.rows[0].status).toBe('active');
        });

        describe('endTurnForPlayer - auto-run (#336)', () => {
            it('should do the same bookkeeping as a manual end-turn, over several turns', async () => {
                const { userIds, playerIds } = await createTwoPlayers();

                // Round 1: P1 auto-runs, P2 ends manually.
                const first = await PlayerService.endTurnForPlayer(gameId, playerIds[0]);
                expect(first).toEqual({ playerId: playerIds[0], turnNumber: 2, currentPlayerIndex: 1 });
                expect(await readState(playerIds[0])).toEqual({ index: 1, turnNumber: 2, turnBuildCost: 0, money: 43 });
                await PlayerService.endTurnForUser(gameId, userIds[1]);

                // Rounds 2 and 3: the turn number keeps counting, nothing is charged twice.
                await PlayerService.endTurnForPlayer(gameId, playerIds[0]);
                await PlayerService.endTurnForUser(gameId, userIds[1]);
                await PlayerService.endTurnForPlayer(gameId, playerIds[0]);

                expect(await readState(playerIds[0])).toEqual({ index: 1, turnNumber: 4, turnBuildCost: 0, money: 43 });
            });

            it('should reject a player whose turn has already moved on and change nothing', async () => {
                const { playerIds } = await createTwoPlayers();

                await expect(
                    PlayerService.endTurnForPlayer(gameId, playerIds[1])
                ).rejects.toMatchObject({ name: 'TurnGuardError', code: TurnGuardErrorCode.NotYourTurn });

                expect(await readState(playerIds[1])).toEqual({ index: 0, turnNumber: 1, turnBuildCost: 7, money: 50 });
            });
        });

        it.each(['setup', 'completed'])('should reject ending a turn while the game is %s', async (status) => {
            const { userIds } = await createTwoPlayers();
            await db.query('UPDATE games SET status = $1 WHERE id = $2', [status, gameId]);

            await expect(
                PlayerService.endTurnForUser(gameId, userIds[0])
            ).rejects.toMatchObject({ code: TurnGuardErrorCode.WrongStatus, httpStatus: 409 });
        });
    });

    describe('Mercy Borrowing - deliverLoadForUser debt repayment', () => {
        it('should apply full payment to money when no debt exists', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'NoDebtDeliverer',
                color: '#112233',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Set debt_owed to 0 explicitly
            await db.query('UPDATE players SET debt_owed = 0 WHERE id = $1', [playerId]);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            if (!card) throw new Error('Expected demand card to exist');
            const demand = card.demands[0];

            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const result = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );
            expectDeliverySuccess(result);

            expect(result.payment).toBe(demand.payment);
            expect(result.repayment).toBe(0);
            expect(result.updatedMoney).toBe(50 + demand.payment);
            expect(result.updatedDebtOwed).toBe(0);
        });

        it('should clear debt and give excess to money when debt < payment', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'SmallDebtDeliverer',
                color: '#223344',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Set debt_owed to 5 (less than any demand payment which are typically 7+)
            await db.query('UPDATE players SET debt_owed = 5 WHERE id = $1', [playerId]);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            if (!card) throw new Error('Expected demand card to exist');
            const demand = card.demands[0];

            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const result = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );
            expectDeliverySuccess(result);

            // With 5 debt and payment >= 7, repayment = 5, excess = payment - 5
            expect(result.payment).toBe(demand.payment);
            expect(result.repayment).toBe(5);
            expect(result.updatedMoney).toBe(50 + (demand.payment - 5));
            expect(result.updatedDebtOwed).toBe(0);
        });

        it('should reduce debt and give nothing to money when debt > payment', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'BigDebtDeliverer',
                color: '#334455',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Set debt_owed to 100 (more than any typical demand payment)
            await db.query('UPDATE players SET debt_owed = 100 WHERE id = $1', [playerId]);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            if (!card) throw new Error('Expected demand card to exist');
            const demand = card.demands[0];

            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const result = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );
            expectDeliverySuccess(result);

            // With 100 debt and payment (e.g., 15), repayment = 15, money unchanged
            expect(result.payment).toBe(demand.payment);
            expect(result.repayment).toBe(demand.payment);
            expect(result.updatedMoney).toBe(50); // No money added
            expect(result.updatedDebtOwed).toBe(100 - demand.payment);
        });

        it('should clear debt exactly when debt == payment', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'ExactDebtDeliverer',
                color: '#445566',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            if (!card) throw new Error('Expected demand card to exist');
            const demand = card.demands[0];

            // Set debt_owed to exactly match the payment
            await db.query('UPDATE players SET debt_owed = $1 WHERE id = $2', [demand.payment, playerId]);

            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            const result = await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );
            expectDeliverySuccess(result);

            expect(result.payment).toBe(demand.payment);
            expect(result.repayment).toBe(demand.payment);
            expect(result.updatedMoney).toBe(50); // No money added
            expect(result.updatedDebtOwed).toBe(0); // Debt cleared
        });

        it('should persist debt changes to database after delivery', async () => {
            DemandDeckService.destroyAllInstances();

            const userId = uuidv4();
            await db.query(
                'INSERT INTO users (id, username, email, password_hash) VALUES ($1, $2, $3, $4)',
                [userId, `user_${userId.slice(0, 8)}`, `user_${userId.slice(0, 8)}@test.local`, 'hash']
            );

            const playerId = uuidv4();
            await PlayerService.createPlayer(gameId, {
                id: playerId,
                userId,
                name: 'PersistDebtDeliverer',
                color: '#556677',
                money: 50,
                trainType: TrainType.Freight,
                turnNumber: 1,
                trainState: {
                    position: { x: 0, y: 0, row: 0, col: 0 },
                    movementHistory: [],
                    remainingMovement: 9,
                    loads: [] as LoadType[]
                },
                hand: []
            } as any);

            // Set initial debt
            await db.query('UPDATE players SET debt_owed = 30 WHERE id = $1', [playerId]);

            const playerRow = await db.query('SELECT hand FROM players WHERE id = $1', [playerId]);
            const cardId: number = playerRow.rows[0].hand[0];
            const card = DemandDeckService.getCard(cardId);
            if (!card) throw new Error('Expected demand card to exist');
            const demand = card.demands[0];

            await db.query(
                'UPDATE players SET loads = $1, money = $2 WHERE id = $3',
                [[demand.resource], 50, playerId]
            );

            await placeTrainAtCity(playerId, demand.city);
            await PlayerService.deliverLoadForUser(
                gameId,
                userId,
                demand.city,
                demand.resource,
                cardId
            );

            // Verify database state after delivery
            const after = await db.query('SELECT money, debt_owed FROM players WHERE id = $1', [playerId]);
            const expectedDebt = Math.max(0, 30 - demand.payment);
            const expectedMoney = 50 + Math.max(0, demand.payment - 30);

            expect(after.rows[0].debt_owed).toBe(expectedDebt);
            expect(after.rows[0].money).toBe(expectedMoney);
        });
    });
}); 