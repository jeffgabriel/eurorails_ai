/**
 * GameStateLogCapture — reads the whole position of a game for the bot game
 * log (`stateBefore`), and writes the log's closing `game_end` line.
 *
 * Read-only with respect to the game: every query here is a SELECT.
 */

import { db } from '../../db/index';
import { GameService } from '../gameService';
import { TrackService } from '../trackService';
import { ActiveEffectManager } from '../ActiveEffectManager';
import { loadService } from '../loadService';
import { getConnectedMajorCities } from './connectedMajorCities';
import { appendGameEnd } from './GameLogger';
import type { FullGameState } from '../../../shared/types/GameTypes';
import type { PlayerTrackState } from '../../../shared/types/TrackTypes';
import type { ActiveEffect } from '../../../shared/types/EventCard';
import type { LoadType } from '../../../shared/types/LoadTypes';

/**
 * The position before a bot turn, in the JSON the game's own routes return,
 * so a client that already parses those routes can parse this.
 */
export interface GameLogStateBefore {
  /** Body of `GET /api/game/:id`. */
  game: FullGameState | null;
  /** Body of `GET /api/tracks/:id`. */
  tracks: PlayerTrackState[];
  /** The `activeEffects` array of `GET /api/game/:id/active-effects`. */
  activeEffects: Array<Omit<ActiveEffect, 'affectedZone'> & { affectedZone: string[] }>;
  /** Body of `GET /api/loads/dropped?gameId=`. */
  droppedLoads: Array<{ city_name: string; type: LoadType }>;
  /** `games.deck_draw_pile` as stored: the next card drawn is the last entry. Null if the game has no stored deck yet. */
  drawPile: number[] | null;
  /** `games.deck_discard_pile` as stored. Null if the game has no stored deck yet. */
  discardPile: number[] | null;
}

/**
 * Whether bot turn lines carry `stateBefore`. Off unless GAME_LOG_FULL_STATE
 * is set to 1/true: the snapshot costs five reads per bot turn and makes each
 * line much larger (the track list grows through the game).
 */
export function isFullStateLoggingEnabled(): boolean {
  const value = (process.env.GAME_LOG_FULL_STATE ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

/** Read the game's whole position. Throws if a read fails; the caller decides what to log. */
export async function captureStateBefore(gameId: string): Promise<GameLogStateBefore> {
  const [game, tracks, effects, droppedLoads, deck] = await Promise.all([
    GameService.getGame(gameId, ''),
    TrackService.getAllTracks(gameId),
    new ActiveEffectManager().getActiveEffects(gameId),
    loadService.getDroppedLoads(gameId),
    db.query('SELECT deck_draw_pile, deck_discard_pile FROM games WHERE id = $1', [gameId]),
  ]);
  const deckRow = deck.rows[0];
  const toPile = (pile: unknown): number[] | null => (Array.isArray(pile) ? pile.map(Number) : null);
  return {
    game,
    tracks,
    activeEffects: effects.map(e => ({ ...e, affectedZone: Array.from(e.affectedZone) })),
    droppedLoads,
    drawPile: toPile(deckRow?.deck_draw_pile),
    discardPile: toPile(deckRow?.deck_discard_pile),
  };
}

/**
 * Append the closing `game_end` line to the log of a game that has just been
 * won. Does nothing for a game without bots (it has no log). Best-effort:
 * never throws, so it cannot stop a victory from resolving.
 */
export async function logGameEnd(gameId: string, winnerPlayerId: string | null): Promise<void> {
  try {
    const playersResult = await db.query(
      `SELECT id, is_bot, money, debt_owed, current_turn_number
       FROM players
       WHERE game_id = $1
       ORDER BY created_at ASC`,
      [gameId],
    );
    const rows: Array<{
      id: string;
      is_bot: boolean | null;
      money: number;
      debt_owed: number | null;
      current_turn_number: number | null;
    }> = playersResult?.rows ?? [];
    if (!rows.some(row => row.is_bot === true)) return;

    const tracks = await TrackService.getAllTracks(gameId);
    const players = rows.map((row, seat) => {
      const segments = tracks.find(t => t.playerId === row.id)?.segments ?? [];
      return {
        playerId: row.id,
        seat,
        isBot: row.is_bot === true,
        money: Number(row.money),
        debt: Number(row.debt_owed ?? 0),
        connectedMajorCities: segments.length > 0 ? getConnectedMajorCities(segments).length : 0,
        turns: Number(row.current_turn_number ?? 0),
      };
    });

    appendGameEnd(gameId, {
      type: 'game_end',
      timestamp: new Date().toISOString(),
      winnerPlayerId,
      turns: players.reduce((max, p) => Math.max(max, p.turns), 0),
      players,
    });
  } catch (err) {
    console.error(`[GameStateLogCapture] Failed to log game end for game ${gameId}:`, err instanceof Error ? err.message : err);
  }
}
