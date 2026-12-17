import { Player } from "../../shared/types/GameTypes";

/**
 * True while the player may pick a starting city: their train is not on the
 * board yet, or the server says it can still be placed elsewhere this turn.
 */
export function canPickStartingCity(player: Player): boolean {
  return !player.trainState?.position || player.trainState.canChangeStartingCity === true;
}
