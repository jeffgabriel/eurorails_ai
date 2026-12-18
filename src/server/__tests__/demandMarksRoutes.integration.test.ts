/**
 * #380: the demands a player has checked on their cards, kept on the server.
 *   - GET /api/players/:gameId/demand-marks
 *   - PUT /api/players/:gameId/demand-marks  (body { cardId, demandIndex })
 */

import request from 'supertest';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import app from '../app';
import { db } from '../db';
import { PlayerService } from '../services/playerService';
import { emitToUserInGame } from '../services/socketService';

jest.mock('../services/socketService', () => ({
  ...jest.requireActual('../services/socketService'),
  emitToUserInGame: jest.fn(),
}));

const mockEmit = emitToUserInGame as jest.Mock;

function tokenFor(userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { userId, email: `${userId}@example.com`, username: userId, iat: now, exp: now + 15 * 60 },
    process.env.JWT_SECRET as string,
  );
}

describe('checked demands', () => {
  const ownerId = uuidv4();
  const otherId = uuidv4();
  const outsiderId = uuidv4();
  const userIds = [ownerId, otherId, outsiderId];
  let gameId: string;

  const read = (userId: string): request.Test =>
    request(app).get(`/api/players/${gameId}/demand-marks`).set('Authorization', `Bearer ${tokenFor(userId)}`);
  const check = (userId: string, cardId: unknown, demandIndex: unknown): request.Test =>
    request(app)
      .put(`/api/players/${gameId}/demand-marks`)
      .set('Authorization', `Bearer ${tokenFor(userId)}`)
      .send({ cardId, demandIndex });

  beforeAll(async () => {
    for (const id of userIds) {
      await db.query(
        'INSERT INTO users (id, username, email, password_hash, email_verified) VALUES ($1, $2, $3, $4, true)',
        [id, `dm-${id.slice(0, 8)}`, `${id}@example.com`, 'hash'],
      );
    }
  });

  beforeEach(async () => {
    mockEmit.mockClear();
    gameId = uuidv4();
    await db.query(
      "INSERT INTO games (id, status, current_player_index, created_by) VALUES ($1, 'active', 1, $2)",
      [gameId, ownerId],
    );
    // It is the other player's turn: checking a demand does not depend on whose turn it is.
    await db.query(
      `INSERT INTO players (id, user_id, game_id, name, color, money, hand, created_at)
       VALUES ($1, $2, $3, 'Owner', '#ff0000', 50, '{4,5,6}', NOW()),
              ($4, $5, $3, 'Other', '#0000ff', 50, '{7,8,9}', NOW() + interval '1 second')`,
      [uuidv4(), ownerId, gameId, uuidv4(), otherId],
    );
  });

  afterEach(async () => {
    await db.query('DELETE FROM players WHERE game_id = $1', [gameId]);
    await db.query('DELETE FROM games WHERE id = $1', [gameId]);
  });

  afterAll(async () => {
    await db.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  });

  it('should have none at first', async () => {
    const res = await read(ownerId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ marks: {} });
  });

  it('should keep one check per card, change it and clear it', async () => {
    await check(ownerId, 4, 0);
    await check(ownerId, 5, 1);
    expect((await check(ownerId, 4, 2)).body).toEqual({ marks: { 4: 2, 5: 1 } });
    expect((await check(ownerId, 5, null)).body).toEqual({ marks: { 4: 2 } });

    expect((await read(ownerId)).body).toEqual({ marks: { 4: 2 } });
  });

  it('should keep both checks when two devices check different cards at once', async () => {
    await Promise.all([check(ownerId, 4, 0), check(ownerId, 5, 1), check(ownerId, 6, 2)]);

    expect((await read(ownerId)).body).toEqual({ marks: { 4: 0, 5: 1, 6: 2 } });
  });

  it('should tell only the player\'s own devices', async () => {
    await check(ownerId, 4, 0);

    expect(mockEmit).toHaveBeenCalledTimes(1);
    expect(mockEmit).toHaveBeenCalledWith(gameId, ownerId, 'demand-marks:updated', { gameId, marks: { 4: 0 } });
  });

  it('should not show a player\'s checks to the others', async () => {
    await check(ownerId, 4, 0);

    expect((await read(otherId)).body).toEqual({ marks: {} });
    const players = await PlayerService.getPlayers(gameId, otherId);
    expect(JSON.stringify(players)).not.toMatch(/demand_?marks/i);
  });

  it('should drop the checks of cards that have left the hand', async () => {
    await check(ownerId, 4, 0);
    await db.query("UPDATE players SET hand = '{5,6,10}' WHERE game_id = $1 AND user_id = $2", [gameId, ownerId]);

    expect((await check(ownerId, 10, 1)).body).toEqual({ marks: { 10: 1 } });
  });

  it('should drop them when the checks are read, so a card drawn again comes back unchecked', async () => {
    await check(ownerId, 4, 0);
    await check(ownerId, 5, 1);
    await db.query("UPDATE players SET hand = '{5,6,10}' WHERE game_id = $1 AND user_id = $2", [gameId, ownerId]);
    expect((await read(ownerId)).body).toEqual({ marks: { 5: 1 } });

    await db.query("UPDATE players SET hand = '{4,5,6}' WHERE game_id = $1 AND user_id = $2", [gameId, ownerId]);
    expect((await read(ownerId)).body).toEqual({ marks: { 5: 1 } });
  });

  it('should leave an existing check alone when asked to set only an unset card', async () => {
    const bringOver = (cardId: number, demandIndex: number): request.Test =>
      request(app)
        .put(`/api/players/${gameId}/demand-marks`)
        .set('Authorization', `Bearer ${tokenFor(ownerId)}`)
        .send({ cardId, demandIndex, onlyIfUnset: true });
    await check(ownerId, 4, 0);

    expect((await bringOver(4, 2)).body).toEqual({ marks: { 4: 0 } });
    expect((await bringOver(5, 1)).body).toEqual({ marks: { 4: 0, 5: 1 } });
  });

  it('should limit how fast one user can write checks', async () => {
    const before = process.env.AUTH_RATE_LIMIT_ENABLED;
    process.env.AUTH_RATE_LIMIT_ENABLED = 'true';
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) {
        statuses.push((await check(ownerId, 4, i % 3)).status);
      }
      expect(statuses.slice(0, 120).every((status: number): boolean => status === 200)).toBe(true);
      expect(statuses[120]).toBe(429);
      // Counted per user: another player is not held back.
      expect((await check(otherId, 7, 0)).status).toBe(200);
    } finally {
      if (before === undefined) delete process.env.AUTH_RATE_LIMIT_ENABLED;
      else process.env.AUTH_RATE_LIMIT_ENABLED = before;
    }
  });

  it('should refuse a card that is not in the hand', async () => {
    expect((await check(ownerId, 7, 0)).status).toBe(409);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it.each([['4', 0], [4, 3], [4, -1], [4, 1.5], [4, undefined], [undefined, 0]])(
    'should refuse card %p with demand %p',
    async (cardId, demandIndex) => {
      expect((await check(ownerId, cardId, demandIndex)).status).toBe(400);
    },
  );

  it('should refuse a user who is not in the game', async () => {
    expect((await read(outsiderId)).status).toBe(403);
    expect((await check(outsiderId, 4, 0)).status).toBe(403);
  });
});
