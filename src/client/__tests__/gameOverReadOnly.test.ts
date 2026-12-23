import { GameStateService } from '../services/GameStateService';
import { PlayerStateService } from '../services/PlayerStateService';
import { FullGameState, GameStatus, Player } from '../../shared/types/GameTypes';

jest.mock('../services/authenticatedFetch', () => ({
  authenticatedFetch: jest.fn(),
}));

jest.mock('../config/apiConfig', () => ({
  config: { apiBaseUrl: 'http://test' },
}));

const LOCAL_USER_ID = 'user-local';

function createPlayer(id: string, userId: string): Player {
  return {
    id,
    userId,
    name: id,
    color: '#ff0000',
    money: 50,
    trainState: { position: null, remainingMovement: 0, movementHistory: [], loads: [] },
    hand: [],
  } as unknown as Player;
}

function createGameState(status: GameStatus): FullGameState {
  return {
    id: 'game-1',
    players: [createPlayer('local-1', LOCAL_USER_ID), createPlayer('other-1', 'user-other')],
    // The local player is the "current" player the finished game stopped on.
    currentPlayerIndex: 0,
    status,
    maxPlayers: 4,
  };
}

describe('a finished game is view-only', () => {
  let playerStateService: PlayerStateService;

  beforeEach(() => {
    (localStorage.getItem as jest.Mock).mockImplementation((key: string) =>
      key === 'eurorails.user' ? JSON.stringify({ id: LOCAL_USER_ID }) : null,
    );
    playerStateService = new PlayerStateService();
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  function serviceFor(status: GameStatus): { service: GameStateService; gameState: FullGameState } {
    const gameState = createGameState(status);
    expect(playerStateService.initializeLocalPlayer(gameState.players)).toBe(true);
    const service = new GameStateService(gameState);
    service.setPlayerStateService(playerStateService);
    return { service, gameState };
  }

  it('treats the local player as active on their turn in a game in progress', () => {
    const { service, gameState } = serviceFor('active');

    expect(service.isGameOver()).toBe(false);
    expect(service.isLocalPlayerActive()).toBe(true);
    expect(playerStateService.isCurrentPlayer(gameState.currentPlayerIndex, gameState.players)).toBe(true);
  });

  it.each<GameStatus>(['completed', 'abandoned'])('gives nobody a turn once the game is %s', (status) => {
    const { service, gameState } = serviceFor(status);
    playerStateService.setGameOver(service.isGameOver());

    expect(service.isGameOver()).toBe(true);
    expect(service.isLocalPlayerActive()).toBe(false);
    expect(playerStateService.isCurrentPlayer(gameState.currentPlayerIndex, gameState.players)).toBe(false);
  });

  it('turns play off when a game in progress ends', () => {
    const { service, gameState } = serviceFor('active');

    gameState.status = 'completed';
    playerStateService.setGameOver(true);

    expect(service.isLocalPlayerActive()).toBe(false);
    expect(playerStateService.isCurrentPlayer(gameState.currentPlayerIndex, gameState.players)).toBe(false);
  });
});
