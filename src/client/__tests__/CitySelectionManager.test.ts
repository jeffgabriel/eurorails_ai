import { CitySelectionManager } from '../components/CitySelectionManager';
import { FullGameState, TerrainType } from '../../shared/types/GameTypes';

// The rex UI list is an ES module Jest cannot load; keep only what the manager uses.
jest.mock('phaser3-rex-plugins/templates/ui/simpledropdownlist/SimpleDropDownList', () => ({
  __esModule: true,
  default: class {
    public text: string = '';
    private handlers: Record<string, (...args: unknown[]) => unknown> = {};
    setInteractive(): void {}
    on(event: string, handler: (...args: unknown[]) => unknown): void {
      this.handlers[event] = handler;
    }
    emit(event: string, ...args: unknown[]): unknown {
      return this.handlers[event](...args);
    }
    setText(text: string): void {
      this.text = text;
    }
  },
}));

const BERLIN = { x: 1, y: 1, row: 24, col: 52 };
const MILANO = { x: 2, y: 2, row: 41, col: 42 };

describe('CitySelectionManager', () => {
  let gameState: FullGameState;
  let onCitySelected: jest.Mock;
  let list: any;

  /** Clicks Milano in the list, with the train standing in Berlin. */
  const pickMilano = (): Promise<void> => list.emit('button.click', null, null, { text: 'Milano', value: MILANO });

  beforeEach(() => {
    gameState = {
      currentPlayerIndex: 0,
      players: [{ id: 'p1', trainState: { position: BERLIN, canChangeStartingCity: true } }],
    } as unknown as FullGameState;
    const mapRenderer = {
      gridPoints: [[
        { ...BERLIN, city: { name: 'Berlin', type: TerrainType.MajorCity } },
        { ...MILANO, city: { name: 'Milano', type: TerrainType.MajorCity } },
      ]],
    };
    onCitySelected = jest.fn();
    list = new CitySelectionManager({} as any, gameState, mapRenderer as any, onCitySelected);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should show the picked city once the train is there', async () => {
    onCitySelected.mockImplementation(async (): Promise<void> => {
      gameState.players[0].trainState.position = MILANO;
    });

    await pickMilano();

    expect(onCitySelected).toHaveBeenCalledWith('p1', MILANO.x, MILANO.y, MILANO.row, MILANO.col);
    expect(list.text).toBe('Milano');
  });

  it('should go back to the train\'s city when the pick is refused', async () => {
    onCitySelected.mockResolvedValue(undefined);

    await pickMilano();

    expect(list.text).toBe('Berlin');
  });

  it('should go back to the train\'s city, without throwing, when the pick fails', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    onCitySelected.mockRejectedValue(new Error('offline'));

    await expect(pickMilano()).resolves.toBeUndefined();

    expect(list.text).toBe('Berlin');
    expect(logged).toHaveBeenCalled();
  });

  it('should leave a list destroyed during the request alone', async () => {
    onCitySelected.mockImplementation(async (): Promise<void> => {
      list.scene = undefined;
    });

    await pickMilano();

    expect(list.text).toBe('Milano');
  });
});
