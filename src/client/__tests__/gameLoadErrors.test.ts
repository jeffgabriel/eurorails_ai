import { gameLoadErrorMessage } from '../utils/gameLoadErrors';

describe('gameLoadErrorMessage', () => {
  it('tells a user following someone else\'s link that they are not a player', () => {
    expect(gameLoadErrorMessage(403)).toMatch(/not a player in this game/);
  });

  it('reads the error code of what the lobby API client rejects with', () => {
    const rejection = { error: 'FORBIDDEN', message: 'Forbidden', details: 'You are not a player in this game' };

    expect(gameLoadErrorMessage(rejection)).toBe(gameLoadErrorMessage(403));
    expect(gameLoadErrorMessage({ error: 'HTTP_404', message: 'Not Found' })).toBe(gameLoadErrorMessage(404));
  });

  it('says the game could not be found for an unknown or malformed id', () => {
    expect(gameLoadErrorMessage(404)).toMatch(/could not be found/);
    expect(gameLoadErrorMessage({ error: 'GAME_NOT_FOUND' })).toMatch(/could not be found/);
  });

  it('asks an expired session to sign in again', () => {
    expect(gameLoadErrorMessage(401)).toMatch(/sign in again/);
  });

  it.each([500, new Error('Failed to fetch'), { error: 42 }, 'constructor', { error: 'toString' }, null, undefined])(
    'falls back to a generic message without leaking details for %p',
    (failure) => {
      const message = gameLoadErrorMessage(failure);

      expect(message).toMatch(/could not be loaded/);
      expect(message).not.toMatch(/500|Failed to fetch|\{/);
    },
  );
});
