import { Player } from "../../shared/types/GameTypes";

type Milepost = { row: number; col: number } | null | undefined;

/** True when both name the same milepost, or both are off the board. */
export function isSameMilepost(a: Milepost, b: Milepost): boolean {
  return a?.row === b?.row && a?.col === b?.col;
}

/**
 * Merge a server-authoritative player row into the locally-held player.
 *
 * Single source of truth for both sync paths (socket state:patch and HTTP
 * player refresh). Rules:
 * - Base: spread merge — server fields win, keys absent from the server row
 *   keep their local values (patches may carry partial rows).
 * - hand: server wins when provided (issue #176 — hands are public and
 *   server-authoritative).
 * - trainState, when the server row carries one:
 *   - local player whose train the server has somewhere else than this client:
 *     another of the player's devices moved it (#380), so the server trainState
 *     is taken as-is and this client's movement bookkeeping is dropped with it.
 *     Not while this client has a train action of its own under way
 *     (`trainActionPending`): the server then reports the result of that action
 *     before this client has applied it.
 *   - local player otherwise: server trainState wins EXCEPT the client-managed
 *     fields — position, movementHistory (local kept if non-empty; needed
 *     for direction-reversal checks), remainingMovement (server never manages
 *     it; critical for ferry half-rate), ferryState and justCrossedFerry
 *     (client-managed).
 *   - other players: server trainState taken as-is.
 * - trainState, when the server row omits it: local trainState kept. The HTTP
 *   refresh path's "reset non-local trainState to empty" is call-site policy
 *   in PlayerStateService, deliberately NOT applied here — the socket patch
 *   path must keep local state when a partial row omits trainState.
 *
 * Pure: neither input is mutated.
 */
export function mergeServerPlayerState(
  local: Player,
  server: Player,
  isLocalPlayer: boolean,
  trainActionPending: boolean = false,
): Player {
  const merged: Player = {
    ...local,
    ...server,
    hand: server.hand || local.hand,
    trainState: local.trainState,
  };

  if (!server.trainState) {
    return merged;
  }

  const movedElsewhere = !trainActionPending
    && !isSameMilepost(local.trainState?.position, server.trainState.position);

  if (isLocalPlayer && local.trainState && !movedElsewhere) {
    merged.trainState = {
      ...server.trainState,
      position: local.trainState.position || server.trainState.position,
      movementHistory: local.trainState.movementHistory?.length
        ? local.trainState.movementHistory
        : (server.trainState.movementHistory || []),
      remainingMovement: typeof local.trainState.remainingMovement === "number"
        ? local.trainState.remainingMovement
        : server.trainState.remainingMovement,
      ferryState: local.trainState.ferryState ?? server.trainState.ferryState,
      justCrossedFerry: local.trainState.justCrossedFerry ?? server.trainState.justCrossedFerry,
    };
  } else {
    merged.trainState = server.trainState;
  }

  return merged;
}
