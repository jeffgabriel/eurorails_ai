import { db } from '../db';
import { GameStats, PlayerGameStats } from '../../shared/types/GameStats';

/** The parts of a `turn_actions` entry the stats read. Other kinds are ignored. */
interface LoggedAction {
  kind?: unknown;
  city?: unknown;
  loadType?: unknown;
  payment?: unknown;
  feeTotal?: unknown;
  ownersPaid?: unknown;
}

/** A finite number, or 0 for anything else an old or malformed log entry holds. */
function amountOf(value: unknown): number {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Per-player participation stats for a game.
 *
 * Everything is read from state that is already keyed by game in the database:
 * the `players` rows (cash, debt, train), `player_tracks` (the track on the
 * board) and `turn_actions` (the server-authored log of deliveries and moves).
 * Undone actions are popped from that log when they are undone, so they are
 * not counted.
 */
export class GameStatsService {
  /** Stats for the game, or null when the game does not exist. */
  static async getGameStats(gameId: string): Promise<GameStats | null> {
    const gameResult = await db.query(
      'SELECT status, winner_id FROM games WHERE id = $1',
      [gameId],
    );
    if (gameResult.rows.length === 0) {
      return null;
    }
    const game = gameResult.rows[0];
    const winnerPlayerId: string | null = game.winner_id ?? null;

    // Same ordering as PlayerService.getPlayers, so rows line up with the board.
    const playersResult = await db.query(
      `SELECT p.id, p.name, p.color, p.is_bot, p.money, p.debt_owed, p.train_type,
              COALESCE(jsonb_array_length(pt.segments), 0) AS track_sections,
              COALESCE((
                SELECT SUM((segment->>'cost')::numeric)
                FROM jsonb_array_elements(pt.segments) AS segment
              ), 0) AS track_cost
       FROM players p
       LEFT JOIN player_tracks pt
         ON pt.game_id = p.game_id AND pt.player_id = p.id
       WHERE p.game_id = $1
       ORDER BY p.created_at ASC`,
      [gameId],
    );

    const statsByPlayerId = new Map<string, PlayerGameStats>();
    const players: PlayerGameStats[] = playersResult.rows.map((row): PlayerGameStats => {
      const stats: PlayerGameStats = {
        playerId: row.id,
        name: row.name,
        color: row.color,
        isBot: row.is_bot === true,
        isWinner: winnerPlayerId !== null && row.id === winnerPlayerId,
        cash: amountOf(row.money),
        debtOwed: amountOf(row.debt_owed),
        trainType: row.train_type,
        trackSections: amountOf(row.track_sections),
        trackCost: amountOf(row.track_cost),
        loadsDelivered: 0,
        totalPayout: 0,
        highestPayout: null,
        feesPaid: 0,
        feesReceived: 0,
      };
      statsByPlayerId.set(stats.playerId, stats);
      return stats;
    });

    const actionsResult = await db.query(
      'SELECT player_id, actions FROM turn_actions WHERE game_id = $1',
      [gameId],
    );
    for (const row of actionsResult.rows) {
      const stats = statsByPlayerId.get(row.player_id);
      if (!stats || !Array.isArray(row.actions)) continue;
      for (const action of row.actions as Array<LoggedAction | null>) {
        if (action?.kind === 'deliver') {
          GameStatsService.addDelivery(stats, action);
        } else if (action?.kind === 'move') {
          GameStatsService.addMoveFees(stats, action, statsByPlayerId);
        }
      }
    }

    return { gameId, status: game.status, winnerPlayerId, players };
  }

  private static addDelivery(stats: PlayerGameStats, action: LoggedAction): void {
    const payment = amountOf(action.payment);
    stats.loadsDelivered += 1;
    stats.totalPayout += payment;
    if (!stats.highestPayout || payment > stats.highestPayout.payment) {
      stats.highestPayout = {
        loadType: typeof action.loadType === 'string' ? action.loadType : '',
        city: typeof action.city === 'string' ? action.city : '',
        payment,
      };
    }
  }

  private static addMoveFees(
    stats: PlayerGameStats,
    action: LoggedAction,
    statsByPlayerId: Map<string, PlayerGameStats>,
  ): void {
    stats.feesPaid += amountOf(action.feeTotal);
    if (!Array.isArray(action.ownersPaid)) return;
    for (const paid of action.ownersPaid as Array<{ playerId?: unknown; amount?: unknown } | null>) {
      const owner = typeof paid?.playerId === 'string' ? statsByPlayerId.get(paid.playerId) : undefined;
      if (owner) {
        owner.feesReceived += amountOf(paid?.amount);
      }
    }
  }
}
