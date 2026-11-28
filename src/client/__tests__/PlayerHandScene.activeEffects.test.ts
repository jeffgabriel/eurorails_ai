import { PlayerHandScene } from '../scenes/PlayerHandScene';
import { ActiveEffectHUD } from '../components/ActiveEffectHUD';
import { useGameStore } from '../lobby/store/game.store';
import type { ActiveEffectSummary, EventCardDrawnPayload } from '../../shared/types/EventCard';

jest.mock('../components/ActiveEffectHUD');
// These pull in the rex UI plugin (ES modules Jest cannot load) and are not
// involved in the store subscription under test.
jest.mock('../components/DemandCard', () => ({ DemandCard: jest.fn() }));
jest.mock('../components/TrainCard', () => ({ TrainCard: jest.fn() }));
jest.mock('../components/CitySelectionManager', () => ({ CitySelectionManager: jest.fn() }));
jest.mock('../components/TrainInteractionManager', () => ({ TrainInteractionManager: jest.fn() }));
jest.mock('../utils/deviceDiagnostics', () => ({
  diag: { log: jest.fn(), isEnabled: () => false },
}));

/**
 * The hand scene listens to the game store for active-effect changes. The
 * store outlives the scene, and a listener that throws aborts the store update
 * that triggered it — so a listener left running against a stopped scene broke
 * the event card overlay (never shown to the drawing player, and an error on
 * dismiss).
 */
describe('PlayerHandScene active effects subscription', () => {
  let scene: any;
  let hud: { updateEffects: jest.Mock; getSizer: jest.Mock; destroy: jest.Mock };
  let sceneActive: boolean;

  const effect = (cardId: number): ActiveEffectSummary =>
    ({
      cardId,
      cardType: 'Snow',
      drawingPlayerId: 'p1',
      drawingPlayerName: 'P1',
      expiresAfterTurnNumber: 3,
      affectedZone: [],
      effectSummary: 'Snow',
    }) as unknown as ActiveEffectSummary;

  const drawnCard = (cardId: number): EventCardDrawnPayload =>
    ({
      gameId: 'g',
      card: { id: cardId, type: 'Snow' },
      drawingPlayerId: 'p1',
      drawingPlayerName: 'P1',
      affectedZone: [],
      affectedPlayerIds: [],
      effectSummary: 'Snow',
      duration: 'persistent',
    }) as unknown as EventCardDrawnPayload;

  beforeEach(() => {
    jest.useFakeTimers();
    useGameStore.setState({ activeEffects: [], pendingEventOverlay: null, eventOverlayQueue: [] });

    hud = { updateEffects: jest.fn(), getSizer: jest.fn(() => ({})), destroy: jest.fn() };
    (ActiveEffectHUD as unknown as jest.Mock).mockImplementation(() => hud);

    sceneActive = true;
    scene = Object.create(PlayerHandScene.prototype);
    scene.sys = { isActive: () => sceneActive };
    scene.rootSizer = { layout: jest.fn() };
    scene.activeEffectHUD = null;
    scene.unsubActiveEffects = null;
    scene.createActiveEffectsSection({ add: jest.fn() });
    hud.updateEffects.mockClear();
  });

  afterEach(() => {
    scene.stopActiveEffectsSubscription();
    useGameStore.getState().dismissEventOverlay();
    jest.useRealTimers();
  });

  it('redraws the HUD when the active effects change', () => {
    useGameStore.getState().addActiveEffect(effect(130));

    expect(hud.updateEffects).toHaveBeenCalledTimes(1);
    expect(hud.updateEffects).toHaveBeenCalledWith([expect.objectContaining({ cardId: 130 })]);
    expect(scene.rootSizer.layout).toHaveBeenCalledTimes(1);
  });

  it('ignores store changes that leave the active effects untouched', () => {
    useGameStore.setState({ pendingEventOverlay: drawnCard(130) });
    useGameStore.setState({ pendingEventOverlay: null });

    expect(hud.updateEffects).not.toHaveBeenCalled();
    expect(scene.rootSizer.layout).not.toHaveBeenCalled();
  });

  describe('after the scene has stopped and its game objects are destroyed', () => {
    beforeEach(() => {
      sceneActive = false;
      const destroyed = (): never => {
        throw new TypeError("Cannot read properties of undefined (reading 'hidden')");
      };
      hud.updateEffects.mockImplementation(destroyed);
      scene.rootSizer.layout.mockImplementation(destroyed);
    });

    it('still shows the event card overlay when a card is drawn', () => {
      expect(() => useGameStore.getState().showEventOverlay(drawnCard(130))).not.toThrow();

      expect(useGameStore.getState().pendingEventOverlay).toMatchObject({ card: { id: 130 } });
      expect(useGameStore.getState().activeEffects).toHaveLength(1);
    });

    it('dismisses the overlay without an error', () => {
      useGameStore.getState().showEventOverlay(drawnCard(130));

      expect(() => useGameStore.getState().dismissEventOverlay()).not.toThrow();
      expect(useGameStore.getState().pendingEventOverlay).toBeNull();
    });

    it('does not touch the destroyed HUD when an effect expires', () => {
      useGameStore.getState().addActiveEffect(effect(130));

      expect(() => useGameStore.getState().removeActiveEffect(130)).not.toThrow();
      expect(hud.updateEffects).not.toHaveBeenCalled();
    });
  });

  it('stops listening when the subscription is stopped', () => {
    scene.stopActiveEffectsSubscription();

    useGameStore.getState().addActiveEffect(effect(130));

    expect(hud.updateEffects).not.toHaveBeenCalled();
    expect(scene.unsubActiveEffects).toBeNull();
  });
});
