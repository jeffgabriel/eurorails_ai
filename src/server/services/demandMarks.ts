/**
 * The demands a player has checked on their cards (#380).
 *
 * These are private planning notes with no effect on play. They are kept out of
 * PlayerService.getPlayers on purpose: that result is broadcast to every player.
 */

import { db } from "../db";
import { DemandMarks, isDemandIndex } from "../../shared/types/DemandCard";

/** True for a value that names a demand on a card, or null for "none checked". */
export function isDemandIndexOrNull(value: unknown): value is number | null {
  return value === null || isDemandIndex(value);
}

/**
 * The checked demands of a user's player in a game.
 *
 * Marks of cards that have left the hand are deleted here first. Otherwise a
 * card that is discarded and drawn again after a reshuffle would come back
 * with its old check.
 */
export async function getDemandMarks(gameId: string, userId: string): Promise<DemandMarks> {
  const pruned = await db.query(
    `UPDATE players
     SET demand_marks = (
       SELECT COALESCE(jsonb_object_agg(mark.key, mark.value), '{}'::jsonb)
       FROM jsonb_each(players.demand_marks) AS mark
       WHERE mark.key::int = ANY(players.hand)
     )
     WHERE game_id = $1 AND user_id = $2 AND is_deleted = false
       AND EXISTS (
         SELECT 1 FROM jsonb_object_keys(players.demand_marks) AS card
         WHERE NOT (card::int = ANY(players.hand))
       )
     RETURNING demand_marks`,
    [gameId, userId],
  );
  if (pruned.rows[0]) return pruned.rows[0].demand_marks;

  const result = await db.query(
    "SELECT demand_marks FROM players WHERE game_id = $1 AND user_id = $2 AND is_deleted = false",
    [gameId, userId],
  );
  return result.rows[0]?.demand_marks ?? {};
}

/**
 * Check one demand on a card in the player's hand, or clear the card's check.
 * Marks of cards no longer in the hand are dropped on the way.
 *
 * One card at a time, in one statement, so two devices cannot overwrite each
 * other's checks on different cards.
 *
 * With `onlyIfUnset`, a card that already has a check keeps it. That is for a
 * browser bringing over checks it saved before marks moved to the server: they
 * must not replace a newer choice.
 *
 * @returns all of the player's marks, or null when the card is not in their hand.
 */
export async function setDemandMark(
  gameId: string,
  userId: string,
  cardId: number,
  demandIndex: number | null,
  onlyIfUnset: boolean = false,
): Promise<DemandMarks | null> {
  const result = await db.query(
    `UPDATE players
     SET demand_marks = (
       SELECT COALESCE(jsonb_object_agg(mark.key, mark.value), '{}'::jsonb)
       FROM jsonb_each(
         CASE WHEN $4::int IS NULL THEN players.demand_marks - ($3::int)::text
              WHEN $5::boolean AND players.demand_marks ? ($3::int)::text THEN players.demand_marks
              ELSE players.demand_marks || jsonb_build_object(($3::int)::text, $4::int)
         END
       ) AS mark
       WHERE mark.key::int = ANY(players.hand)
     )
     WHERE game_id = $1 AND user_id = $2 AND is_deleted = false AND $3::int = ANY(hand)
     RETURNING demand_marks`,
    [gameId, userId, cardId, demandIndex, onlyIfUnset],
  );
  return result.rows[0]?.demand_marks ?? null;
}
