import express from 'express';
import request from 'supertest';
import gameRoutes from '../routes/gameRoutes';
import { db } from '../db';
import { GameService } from '../services/gameService';
import { GameStatsService } from '../services/gameStatsService';
import { PlayerService } from '../services/playerService';
import type { Request, Response, NextFunction } from 'express';
import type { User } from '../../shared/types/AuthTypes';
import type { GameStats } from '../../shared/types/GameStats';

jest.mock('../db', () => ({ db: { query: jest.fn() } }));
jest.mock('../services/gameService');
jest.mock('../services/gameStatsService');
jest.mock('../services/playerService');
jest.mock('../services/victoryService');
jest.mock('../services/socketService', () => ({
  emitVictoryTriggered: jest.fn(),
  emitGameOver: jest.fn(),
  emitTieExtended: jest.fn(),
  emitStatePatch: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/authMiddleware', () => ({
  authenticateToken: (req: Request, _res: Response, next: NextFunction): void => {
    req.user = { id: 'user' } as User;
    next();
  },
}));

const app = express();
app.use(express.json());
app.use('/api/game', gameRoutes);

const GAME_ID = '11111111-1111-4111-8111-111111111111';
const mockQuery = db.query as jest.Mock;

describe('GET /api/game/:gameId/stats', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  it('returns the stats to a player of the game', async () => {
    const stats: GameStats = { gameId: GAME_ID, status: 'completed', winnerPlayerId: null, players: [] };
    jest.mocked(PlayerService.isUserPlayerInGame).mockResolvedValueOnce(true);
    jest.mocked(GameStatsService.getGameStats).mockResolvedValueOnce(stats);

    const res = await request(app).get(`/api/game/${GAME_ID}/stats`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(stats);
    expect(PlayerService.isUserPlayerInGame).toHaveBeenCalledWith(GAME_ID, 'user');
  });

  it('refuses a user who is not a player of the game', async () => {
    jest.mocked(PlayerService.isUserPlayerInGame).mockResolvedValueOnce(false);

    const res = await request(app).get(`/api/game/${GAME_ID}/stats`);

    expect(res.status).toBe(403);
    expect(GameStatsService.getGameStats).not.toHaveBeenCalled();
  });

  it('returns 404 when the game is gone', async () => {
    jest.mocked(PlayerService.isUserPlayerInGame).mockResolvedValueOnce(true);
    jest.mocked(GameStatsService.getGameStats).mockResolvedValueOnce(null);

    const res = await request(app).get(`/api/game/${GAME_ID}/stats`);

    expect(res.status).toBe(404);
  });

  it('returns 500 without leaking the error when the stats cannot be read', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(PlayerService.isUserPlayerInGame).mockResolvedValueOnce(true);
    jest.mocked(GameStatsService.getGameStats).mockRejectedValueOnce(new Error('relation missing'));

    const res = await request(app).get(`/api/game/${GAME_ID}/stats`);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('relation missing');
    consoleError.mockRestore();
  });
});

describe('GET /api/game/:gameId for a finished game', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  it('loads a completed game for one of its players', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ status: 'completed' }] })
      .mockResolvedValueOnce({ rows: [{ is_deleted: false }] });
    jest.mocked(GameService.getGame).mockResolvedValueOnce(
      { id: GAME_ID, status: 'completed', players: [], currentPlayerIndex: 0, maxPlayers: 6 },
    );

    const res = await request(app).get(`/api/game/${GAME_ID}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(GameService.getGame).toHaveBeenCalledWith(GAME_ID, 'user');
  });

  it('does not load a completed game for someone who was not in it', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ status: 'completed' }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app).get(`/api/game/${GAME_ID}`);

    expect(res.status).toBe(403);
    expect(GameService.getGame).not.toHaveBeenCalled();
  });

  it('still refuses an abandoned game', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ status: 'abandoned' }] });

    const res = await request(app).get(`/api/game/${GAME_ID}`);

    expect(res.status).toBe(410);
    expect(GameService.getGame).not.toHaveBeenCalled();
  });
});
