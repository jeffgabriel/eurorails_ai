import { PlayerStateService } from '../services/PlayerStateService';
import { authenticatedFetch } from '../services/authenticatedFetch';
import { FullGameState, Player } from '../../shared/types/GameTypes';

jest.mock('../services/authenticatedFetch', () => ({
  authenticatedFetch: jest.fn(),
}));

const mockFetch = authenticatedFetch as jest.Mock;

const BERLIN = { x: 10, y: 20, row: 24, col: 52 };
const MILANO = { x: 30, y: 40, row: 41, col: 42 };

function playerAt(position: typeof BERLIN): Player {
  return {
    id: 'p1',
    trainState: { position: { ...position }, remainingMovement: 9, movementHistory: [], loads: [] },
    hand: [],
  } as unknown as Player;
}

const ok = (body: unknown): unknown => ({ ok: true, json: async () => body });

/** #380: the player has the game open on two devices and plays on the other one. */
describe('PlayerStateService with the train moved on another device', () => {
  let service: PlayerStateService;
  let gameState: FullGameState;

  beforeEach(() => {
    service = new PlayerStateService();
    gameState = { id: 'game-1', players: [playerAt(BERLIN)] } as unknown as FullGameState;
    (service as any).localPlayerId = 'p1';
    service.updateLocalPlayer(gameState.players);
  });

  afterEach(() => {
    mockFetch.mockReset();
  });

  it('should take the new position from a refresh and report the sprite', async () => {
    mockFetch.mockResolvedValue(ok([playerAt(MILANO)]));

    const { spriteUpdates } = await service.refreshPlayersFromServer('game-1', gameState);

    expect(gameState.players[0].trainState.position).toEqual(MILANO);
    expect(spriteUpdates).toEqual([{ playerId: 'p1', ...MILANO }]);
  });

  it('should report no sprite when the train has not moved', async () => {
    mockFetch.mockResolvedValue(ok([playerAt(BERLIN)]));

    const { spriteUpdates } = await service.refreshPlayersFromServer('game-1', gameState);

    expect(spriteUpdates).toEqual([]);
  });

  it('should ignore a refresh that was overtaken by a move made here', async () => {
    let answerRefresh: (value: unknown) => void = () => undefined;
    mockFetch.mockImplementation((url: string) => (url.endsWith('/move-train')
      ? Promise.resolve(ok({ feeTotal: 0, ownersUsed: [], ownersPaid: [], updatedMoney: 50 }))
      : new Promise((resolve) => { answerRefresh = resolve; })));

    const refresh = service.refreshPlayersFromServer('game-1', gameState);
    await service.moveTrainWithFees(MILANO, 'game-1');
    answerRefresh(ok([playerAt(BERLIN)]));
    const { spriteUpdates } = await refresh;

    expect(gameState.players[0].trainState.position).toEqual(MILANO);
    expect(spriteUpdates).toEqual([]);
  });

  it('should report a train action as pending only until it is answered', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const move = service.moveTrainWithFees(MILANO, 'game-1');
    expect(service.isTrainActionPending()).toBe(true);
    await move;

    expect(service.isTrainActionPending()).toBe(false);
    logged.mockRestore();
  });
});
