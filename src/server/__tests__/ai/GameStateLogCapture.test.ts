import { db } from '../../db/index';
import { GameService } from '../../services/gameService';
import { TrackService } from '../../services/trackService';
import { loadService } from '../../services/loadService';
import { appendGameEnd } from '../../services/ai/GameLogger';
import { getConnectedMajorCities } from '../../services/ai/connectedMajorCities';
import {
  captureStateBefore,
  isFullStateLoggingEnabled,
  logGameEnd,
} from '../../services/ai/GameStateLogCapture';

jest.mock('../../db/index', () => ({
  db: { query: jest.fn() },
}));
jest.mock('../../services/gameService', () => ({
  GameService: { getGame: jest.fn() },
}));
jest.mock('../../services/trackService', () => ({
  TrackService: { getAllTracks: jest.fn() },
}));
jest.mock('../../services/loadService', () => ({
  loadService: { getDroppedLoads: jest.fn() },
}));
jest.mock('../../services/ActiveEffectManager', () => ({
  ActiveEffectManager: jest.fn().mockImplementation(() => ({
    getActiveEffects: jest.fn().mockResolvedValue([
      { cardId: 130, affectedZone: new Set(['1,2', '1,3']) },
    ]),
  })),
}));
jest.mock('../../services/ai/GameLogger', () => ({
  appendGameEnd: jest.fn(),
}));
jest.mock('../../services/ai/connectedMajorCities', () => ({
  getConnectedMajorCities: jest.fn(),
}));

const mockQuery = db.query as unknown as jest.Mock;
const mockGetGame = GameService.getGame as jest.Mock;
const mockGetAllTracks = TrackService.getAllTracks as jest.Mock;
const mockGetDroppedLoads = loadService.getDroppedLoads as jest.Mock;
const mockAppendGameEnd = appendGameEnd as jest.Mock;
const mockConnected = getConnectedMajorCities as jest.Mock;

describe('GameStateLogCapture', () => {
  const savedFlag = process.env.GAME_LOG_FULL_STATE;

  afterEach(() => {
    jest.clearAllMocks();
    if (savedFlag === undefined) delete process.env.GAME_LOG_FULL_STATE;
    else process.env.GAME_LOG_FULL_STATE = savedFlag;
  });

  describe('isFullStateLoggingEnabled', () => {
    it('is off unless GAME_LOG_FULL_STATE is 1 or true', () => {
      delete process.env.GAME_LOG_FULL_STATE;
      expect(isFullStateLoggingEnabled()).toBe(false);
      process.env.GAME_LOG_FULL_STATE = '0';
      expect(isFullStateLoggingEnabled()).toBe(false);
      process.env.GAME_LOG_FULL_STATE = '1';
      expect(isFullStateLoggingEnabled()).toBe(true);
      process.env.GAME_LOG_FULL_STATE = 'TRUE';
      expect(isFullStateLoggingEnabled()).toBe(true);
    });
  });

  describe('captureStateBefore', () => {
    it('returns the route bodies and the stored piles, reading only', async () => {
      const game = { id: 'game-1', players: [], currentPlayerIndex: 0 };
      const tracks = [{ playerId: 'p1', gameId: 'game-1', segments: [] }];
      const dropped = [{ city_name: 'Praha', type: 'Beer' }];
      mockGetGame.mockResolvedValue(game);
      mockGetAllTracks.mockResolvedValue(tracks);
      mockGetDroppedLoads.mockResolvedValue(dropped);
      mockQuery.mockResolvedValue({ rows: [{ deck_draw_pile: [5, -124, '87'], deck_discard_pile: [12] }] });

      const state = await captureStateBefore('game-1');

      expect(state).toEqual({
        game,
        tracks,
        activeEffects: [{ cardId: 130, affectedZone: ['1,2', '1,3'] }],
        droppedLoads: dropped,
        drawPile: [5, -124, 87],
        discardPile: [12],
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(String(mockQuery.mock.calls[0][0]).trim().startsWith('SELECT')).toBe(true);
    });

    it('reports null piles for a game with no stored deck', async () => {
      mockGetGame.mockResolvedValue(null);
      mockGetAllTracks.mockResolvedValue([]);
      mockGetDroppedLoads.mockResolvedValue([]);
      mockQuery.mockResolvedValue({ rows: [{ deck_draw_pile: null, deck_discard_pile: null }] });

      const state = await captureStateBefore('game-1');

      expect(state.drawPile).toBeNull();
      expect(state.discardPile).toBeNull();
    });
  });

  describe('logGameEnd', () => {
    it('writes one closing line with each seat in player order', async () => {
      mockQuery.mockResolvedValue({
        rows: [
          { id: 'human-1', is_bot: false, money: 120, debt_owed: null, current_turn_number: 110 },
          { id: 'bot-1', is_bot: true, money: 264, debt_owed: 0, current_turn_number: 111 },
        ],
      });
      mockGetAllTracks.mockResolvedValue([{ playerId: 'bot-1', segments: [{}] }]);
      mockConnected.mockReturnValue(new Array(7).fill({}));

      await logGameEnd('game-1', 'bot-1');

      expect(mockAppendGameEnd).toHaveBeenCalledTimes(1);
      expect(mockAppendGameEnd).toHaveBeenCalledWith('game-1', {
        type: 'game_end',
        timestamp: expect.any(String),
        winnerPlayerId: 'bot-1',
        turns: 111,
        players: [
          { playerId: 'human-1', seat: 0, isBot: false, money: 120, debt: 0, connectedMajorCities: 0, turns: 110 },
          { playerId: 'bot-1', seat: 1, isBot: true, money: 264, debt: 0, connectedMajorCities: 7, turns: 111 },
        ],
      });
    });

    it('writes nothing for a game without bots', async () => {
      mockQuery.mockResolvedValue({ rows: [{ id: 'human-1', is_bot: false, money: 250, debt_owed: 0, current_turn_number: 90 }] });

      await logGameEnd('game-1', 'human-1');

      expect(mockAppendGameEnd).not.toHaveBeenCalled();
    });

    it('never throws', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockQuery.mockRejectedValue(new Error('db down'));

      await expect(logGameEnd('game-1', 'bot-1')).resolves.toBeUndefined();

      expect(mockAppendGameEnd).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });
});
