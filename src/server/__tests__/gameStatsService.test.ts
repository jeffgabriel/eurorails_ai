import { GameStatsService } from '../services/gameStatsService';
import { db } from '../db';

jest.mock('../db', () => ({ db: { query: jest.fn() } }));

const mockQuery = db.query as jest.Mock;

const GAME_ID = '11111111-1111-4111-8111-111111111111';

function playerRow(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: id,
    color: '#ff0000',
    is_bot: false,
    money: 50,
    debt_owed: 0,
    train_type: 'freight',
    track_sections: 0,
    track_cost: '0',
    ...overrides,
  };
}

/** Queue the three reads the service makes: game, players, action log. */
function mockGame(
  game: Record<string, unknown> | null,
  players: Array<Record<string, unknown>> = [],
  actionRows: Array<Record<string, unknown>> = [],
): void {
  mockQuery.mockResolvedValueOnce({ rows: game ? [game] : [] });
  if (game) {
    mockQuery.mockResolvedValueOnce({ rows: players });
    mockQuery.mockResolvedValueOnce({ rows: actionRows });
  }
}

describe('GameStatsService.getGameStats', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  it('returns null when the game does not exist', async () => {
    mockGame(null);

    expect(await GameStatsService.getGameStats(GAME_ID)).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('reports cash, debt, train and track from the player and track rows', async () => {
    mockGame(
      { status: 'completed', winner_id: 'alice' },
      [
        playerRow('alice', { money: 262, train_type: 'superfreight', track_sections: 84, track_cost: '163' }),
        playerRow('bot', { is_bot: true, money: 120, debt_owed: 20 }),
      ],
    );

    const stats = await GameStatsService.getGameStats(GAME_ID);

    expect(stats).toMatchObject({ gameId: GAME_ID, status: 'completed', winnerPlayerId: 'alice' });
    expect(stats?.players.map((p) => p.playerId)).toEqual(['alice', 'bot']);
    expect(stats?.players[0]).toMatchObject({
      isWinner: true, isBot: false, cash: 262, debtOwed: 0, trainType: 'superfreight', trackSections: 84, trackCost: 163,
    });
    expect(stats?.players[1]).toMatchObject({ isWinner: false, isBot: true, cash: 120, debtOwed: 20 });
  });

  it('totals deliveries across turns and keeps the highest payout', async () => {
    mockGame(
      { status: 'completed', winner_id: null },
      [playerRow('alice'), playerRow('bob')],
      [
        {
          player_id: 'alice',
          actions: [
            { kind: 'pickup', city: 'Paris', loadType: 'Wine' },
            { kind: 'deliver', city: 'Berlin', loadType: 'Wine', payment: 22, repayment: 0 },
          ],
        },
        {
          player_id: 'alice',
          actions: [
            { kind: 'deliver', city: 'Madrid', loadType: 'Cheese', payment: 41, repayment: 10 },
            { kind: 'deliver', city: 'Wien', loadType: 'Oil', payment: 9, repayment: 0 },
          ],
        },
      ],
    );

    const stats = await GameStatsService.getGameStats(GAME_ID);

    expect(stats?.players[0]).toMatchObject({
      loadsDelivered: 3,
      totalPayout: 72,
      highestPayout: { loadType: 'Cheese', city: 'Madrid', payment: 41 },
    });
    expect(stats?.players[1]).toMatchObject({ loadsDelivered: 0, totalPayout: 0, highestPayout: null });
    expect(stats?.winnerPlayerId).toBeNull();
    expect(stats?.players.some((p) => p.isWinner)).toBe(false);
  });

  it('credits track-use fees to the payer and to each owner paid', async () => {
    mockGame(
      { status: 'active', winner_id: null },
      [playerRow('alice'), playerRow('bob'), playerRow('carol')],
      [
        {
          player_id: 'alice',
          actions: [
            {
              kind: 'move',
              feeTotal: 8,
              ownersPaid: [{ playerId: 'bob', amount: 4 }, { playerId: 'carol', amount: 4 }],
            },
            { kind: 'move', feeTotal: 0, ownersPaid: [] },
          ],
        },
        { player_id: 'bob', actions: [{ kind: 'move', feeTotal: 4, ownersPaid: [{ playerId: 'alice', amount: 4 }] }] },
      ],
    );

    const stats = await GameStatsService.getGameStats(GAME_ID);

    expect(stats?.players.map((p) => [p.feesPaid, p.feesReceived])).toEqual([[8, 4], [4, 4], [0, 4]]);
  });

  it('ignores malformed log rows and players who are no longer in the game', async () => {
    mockGame(
      { status: 'completed', winner_id: null },
      [playerRow('alice')],
      [
        { player_id: 'alice', actions: null },
        { player_id: 'alice', actions: [null, { kind: 'deliver', city: 'Roma', loadType: 'Marble' }, { kind: 'move' }] },
        { player_id: 'gone', actions: [{ kind: 'deliver', city: 'Roma', loadType: 'Marble', payment: 30 }] },
        { player_id: 'alice', actions: [{ kind: 'move', feeTotal: 4, ownersPaid: [{ playerId: 'gone', amount: 4 }] }] },
      ],
    );

    const stats = await GameStatsService.getGameStats(GAME_ID);

    expect(stats?.players).toHaveLength(1);
    expect(stats?.players[0]).toMatchObject({
      loadsDelivered: 1, totalPayout: 0, feesPaid: 4, feesReceived: 0,
    });
  });
});
