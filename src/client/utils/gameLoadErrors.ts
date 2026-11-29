/**
 * Turns a failed attempt to open a game into a message a player can act on.
 *
 * Opening `/game/:id` can legitimately fail: the link belongs to a game this
 * user never joined, the id is mistyped, or the session expired. Those are
 * expected outcomes, so they get plain wording rather than a status code and a
 * raw response body.
 */

const NOT_A_PLAYER =
  'You are not a player in this game.\nAsk the host for the join code, or return to the lobby.';
const NOT_FOUND =
  'This game could not be found.\nCheck the link, or return to the lobby.';
const SIGNED_OUT =
  'Your session has expired.\nReturn to the lobby and sign in again.';
const GENERIC =
  'The game could not be loaded.\nReturn to the lobby and try again.';

const MESSAGES_BY_CODE: ReadonlyMap<string, string> = new Map([
  ['401', SIGNED_OUT],
  ['HTTP_401', SIGNED_OUT],
  ['UNAUTHORIZED', SIGNED_OUT],
  ['403', NOT_A_PLAYER],
  ['HTTP_403', NOT_A_PLAYER],
  ['FORBIDDEN', NOT_A_PLAYER],
  ['404', NOT_FOUND],
  ['HTTP_404', NOT_FOUND],
  ['GAME_NOT_FOUND', NOT_FOUND],
]);

/**
 * @param failure an HTTP status, or whatever a failed request threw. The lobby
 * API client rejects with `{ error: 'FORBIDDEN', ... }`-shaped objects, so the
 * `error` code of such an object is read too.
 */
export function gameLoadErrorMessage(failure: unknown): string {
  if (typeof failure === 'number' || typeof failure === 'string') {
    return MESSAGES_BY_CODE.get(String(failure)) ?? GENERIC;
  }
  if (failure !== null && typeof failure === 'object' && 'error' in failure) {
    const code = (failure as { error: unknown }).error;
    if (typeof code === 'string') {
      return MESSAGES_BY_CODE.get(code) ?? GENERIC;
    }
  }
  return GENERIC;
}
