import { PlayerHandScene } from '../scenes/PlayerHandScene';
import { canPickStartingCity } from '../utils/startingCity';
import { Player } from '../../shared/types/GameTypes';

// These pull in the rex UI plugin (ES modules Jest cannot load) and are not
// involved in the rule under test.
jest.mock('../components/ActiveEffectHUD');
jest.mock('../components/DemandCard', () => ({ DemandCard: jest.fn() }));
jest.mock('../components/TrainCard', () => ({ TrainCard: jest.fn() }));
jest.mock('../components/CitySelectionManager', () => ({ CitySelectionManager: jest.fn() }));
jest.mock('../components/TrainInteractionManager', () => ({ TrainInteractionManager: jest.fn() }));
jest.mock('../utils/deviceDiagnostics', () => ({
  diag: { log: jest.fn(), isEnabled: () => false },
}));

const BERLIN = { x: 1, y: 1, row: 24, col: 52 };

function makePlayer(position: typeof BERLIN | null, canChangeStartingCity?: boolean): Player {
  return { id: 'p1', trainState: { position, canChangeStartingCity } } as unknown as Player;
}

describe('canPickStartingCity', () => {
  it('should allow a pick while the train is off the board', () => {
    expect(canPickStartingCity(makePlayer(null))).toBe(true);
  });

  it('should follow the server once the train is on the board', () => {
    expect(canPickStartingCity(makePlayer(BERLIN, true))).toBe(true);
    expect(canPickStartingCity(makePlayer(BERLIN, false))).toBe(false);
    expect(canPickStartingCity(makePlayer(BERLIN))).toBe(false);
  });
});

describe('PlayerHandScene starting city list', () => {
  let scene: any;
  let current: Player;
  let gameOver: boolean;

  beforeEach(() => {
    current = makePlayer(null);
    gameOver = false;
    scene = Object.create(PlayerHandScene.prototype);
    scene.rootSizer = {};
    scene.canUndo = (): boolean => false;
    scene.gameStateService = {
      getLocalPlayerId: (): string => 'p1',
      getCurrentPlayer: (): Player => current,
      isLocalPlayerActive: (): boolean => true,
      isGameOver: (): boolean => gameOver,
    };
    scene.ensureDemandMarksLoaded = jest.fn();
    scene.refreshDynamicUI = jest.fn();
    // Rebuilding the panel records whether the list was shown.
    scene.createUI = jest.fn((): void => {
      scene.citySelectionShown = scene.shouldShowCitySelection();
    });
    update();
    scene.createUI.mockClear();
  });

  function update(): void {
    scene.updateSceneData({ players: [current], currentPlayerIndex: 0 }, false, 0);
  }

  it('should stay after the train is placed', () => {
    current = makePlayer(BERLIN, true);
    update();

    expect(scene.citySelectionShown).toBe(true);
    expect(scene.createUI).not.toHaveBeenCalled();
  });

  it('should go away once the city can no longer be changed', () => {
    current = makePlayer(BERLIN, false);
    update();

    expect(scene.createUI).toHaveBeenCalledTimes(1);
    expect(scene.citySelectionShown).toBe(false);
  });

  it('should not show on another player\'s turn', () => {
    current = { ...makePlayer(null), id: 'p2' };
    expect(scene.shouldShowCitySelection()).toBe(false);
  });

  it('should not show in a finished game, even with no train placed', () => {
    expect(scene.shouldShowCitySelection()).toBe(true);
    gameOver = true;
    expect(scene.shouldShowCitySelection()).toBe(false);
  });
});
