import { TrackDrawingManager } from '../components/TrackDrawingManager';
import { MapRenderer } from '../components/MapRenderer';
import { FullGameState, GridPoint, TerrainType, TrainType } from '../../shared/types/GameTypes';
import { PlayerTrackState, TrackSegment } from '../../shared/types/TrackTypes';

jest.mock('../utils/deviceDiagnostics', () => ({
  diag: { log: jest.fn(), isEnabled: () => false },
}));

const H = MapRenderer.HORIZONTAL_SPACING;
const V = MapRenderer.VERTICAL_SPACING;
const M = MapRenderer.GRID_MARGIN;

/** Where the limited city sits; row 2 is even, so its neighbours are listed below. */
const CITY = { row: 2, col: 2 };
/** Hex neighbours of an even-row milepost (row 2, col 2). */
const CITY_NEIGHBORS: Array<[number, number]> = [[1, 1], [1, 2], [2, 1], [2, 3], [3, 1], [3, 2]];

/**
 * Grid laid out like the real map (odd rows offset by half a column), with one
 * city at (2,2). `cityTerrain` is the milepost's terrain; `cityType` is the
 * type in its city data — they differ for Dublin and Belfast.
 */
function buildGrid(cityTerrain: TerrainType, cityType: TerrainType): GridPoint[][] {
  const grid: GridPoint[][] = [];
  for (let row = 0; row < 6; row++) {
    grid[row] = [];
    for (let col = 0; col < 6; col++) {
      const isCity = row === CITY.row && col === CITY.col;
      grid[row][col] = {
        id: `${row}-${col}`,
        x: M + col * H + (row % 2 === 1 ? H / 2 : 0),
        y: M + row * V,
        row,
        col,
        terrain: isCity ? cityTerrain : TerrainType.Clear,
        ...(isCity ? { city: { type: cityType, name: 'Test City', availableLoads: [] } } : {}),
      } as GridPoint;
    }
  }
  return grid;
}

function makeGraphics(): Record<string, jest.Mock> {
  return {
    setDepth: jest.fn(),
    lineStyle: jest.fn(),
    beginPath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    strokePath: jest.fn(),
    clear: jest.fn(),
    fillStyle: jest.fn(),
    fillCircle: jest.fn(),
    strokeCircle: jest.fn(),
    setAlpha: jest.fn(),
    destroy: jest.fn(),
  };
}

describe('TrackDrawingManager city section limit (#320)', () => {
  let manager: TrackDrawingManager;
  let grid: GridPoint[][];

  const gameState = {
    id: 'g',
    players: [
      {
        id: 'p1',
        name: 'P1',
        color: '#FF0000',
        money: 50,
        trainType: TrainType.Freight,
        turnNumber: 3,
        trainState: { position: null, movementHistory: [], remainingMovement: 9, loads: [] },
        hand: [],
      },
    ],
    currentPlayerIndex: 0,
    status: 'active',
    maxPlayers: 6,
  } as unknown as FullGameState;

  const pointerAt = (p: { x: number; y: number }) => ({ x: p.x, y: p.y, leftButtonDown: () => true, event: null });

  function createManager(cityTerrain: TerrainType, cityType: TerrainType): void {
    const scene = {
      add: { graphics: () => makeGraphics() },
      events: { on: jest.fn(), emit: jest.fn() },
      input: { on: jest.fn(), off: jest.fn(), keyboard: null },
      cameras: { main: { zoom: 1, getWorldPoint: jest.fn((x: number, y: number) => ({ x, y })) } },
      scale: { width: 1280, height: 2000 },
      tweens: { add: jest.fn(() => ({ stop: jest.fn() })) },
    };
    grid = buildGrid(cityTerrain, cityType);
    manager = new TrackDrawingManager(scene as any, { add: jest.fn() } as any, gameState, grid);
    (manager as any).isDrawingMode = true;
    (manager as any).updateValidConnectionPoints = jest.fn();
  }

  const city = (): GridPoint => grid[CITY.row][CITY.col];
  const neighbor = (index: number): GridPoint => grid[CITY_NEIGHBORS[index][0]][CITY_NEIGHBORS[index][1]];

  const section = (from: GridPoint, to: GridPoint): TrackSegment => ({
    from: { x: from.x, y: from.y, row: from.row, col: from.col, terrain: from.terrain },
    to: { x: to.x, y: to.y, row: to.row, col: to.col, terrain: to.terrain },
    cost: 1,
  });

  /** Gives the player saved track made of the given sections. */
  function saveTrack(segments: TrackSegment[]): PlayerTrackState {
    const state: PlayerTrackState = {
      playerId: 'p1',
      gameId: 'g',
      segments,
      totalCost: segments.length,
      turnBuildCost: 0,
      lastBuildTimestamp: new Date(),
    };
    (manager as any).playerTracks.set('p1', state);
    return state;
  }

  const exceeds = (from: GridPoint, to: GridPoint, state?: PlayerTrackState): boolean =>
    (manager as any).exceedsCitySectionLimit(from, to, state);

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  for (const terrain of [TerrainType.SmallCity, TerrainType.MediumCity]) {
    it(`allows a third section at a ${TerrainType[terrain]} and refuses a fourth`, () => {
      createManager(terrain, terrain);

      const two = saveTrack([section(neighbor(0), city()), section(city(), neighbor(1))]);
      expect(exceeds(city(), neighbor(2), two)).toBe(false);

      const three = saveTrack([...two.segments, section(city(), neighbor(2))]);
      expect(exceeds(city(), neighbor(3), three)).toBe(true);
      // Into the city counts the same as out of it.
      expect(exceeds(neighbor(3), city(), three)).toBe(true);
    });
  }

  it('counts sections drawn this session that are not saved yet', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    const saved = saveTrack([section(neighbor(0), city())]);
    (manager as any).currentSegments = [section(city(), neighbor(1)), section(city(), neighbor(2))];

    expect(exceeds(city(), neighbor(3), saved)).toBe(true);
  });

  it('counts a new section the path arrived on when it leaves the city', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    const two = saveTrack([section(neighbor(0), city()), section(city(), neighbor(1))]);
    const arrival = [{ from: neighbor(2), to: city() }];

    // Leaving is the third section on its own, the fourth after a new arrival.
    expect((manager as any).exceedsCitySectionLimit(city(), neighbor(3), two)).toBe(false);
    expect((manager as any).exceedsCitySectionLimit(city(), neighbor(3), two, arrival)).toBe(true);
  });

  it('applies to a city whose milepost has ferry-port terrain (Dublin, Belfast)', () => {
    createManager(TerrainType.FerryPort, TerrainType.SmallCity);
    const three = saveTrack([
      section(neighbor(0), city()),
      section(city(), neighbor(1)),
      section(city(), neighbor(2)),
    ]);

    expect(exceeds(city(), neighbor(3), three)).toBe(true);
  });

  it('does not limit a major city or a plain milepost', () => {
    createManager(TerrainType.MajorCity, TerrainType.MajorCity);
    const three = saveTrack([
      section(neighbor(0), city()),
      section(city(), neighbor(1)),
      section(city(), neighbor(2)),
    ]);
    expect(exceeds(city(), neighbor(3), three)).toBe(false);

    // (2,3) is clear terrain with three sections of its own.
    const plain = neighbor(3);
    const atPlain = saveTrack([
      section(plain, grid[1][3]),
      section(plain, grid[2][4]),
      section(plain, grid[3][3]),
    ]);
    expect(exceeds(plain, grid[3][2], atPlain)).toBe(false);
  });

  it('routes the preview around a city that already has three sections', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    // The player's track reaches the city from (1,1), (1,2) and (2,1).
    saveTrack([
      section(neighbor(0), city()),
      section(city(), neighbor(1)),
      section(city(), neighbor(2)),
    ]);
    // (3,2) touches the player's network only at the city, so the cheapest
    // route would be a fourth section straight out of it.
    const target = grid[3][2];
    (manager as any).lastClickedPoint = neighbor(2);

    const path: GridPoint[] | null = (manager as any).findPreviewPath(target);

    expect(path).not.toBeNull();
    const route = path as GridPoint[];
    expect(route[route.length - 1]).toBe(target);
    expect(route.length).toBeGreaterThan(2);
    expect(route.some((p: GridPoint) => p.row === CITY.row && p.col === CITY.col)).toBe(false);
  });

  it('refuses to commit a path that would be the fourth section, and says why', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    saveTrack([
      section(neighbor(0), city()),
      section(city(), neighbor(1)),
      section(city(), neighbor(2)),
    ]);
    const hint = jest.fn();
    manager.setOnDrawingHint(hint);
    const target = neighbor(3);
    (manager as any).lastClickedPoint = city();
    (manager as any).previewPath = [city(), target];
    jest.spyOn(manager as any, 'isValidCost').mockReturnValue(true);
    jest.spyOn(manager as any, 'calculateTrackCost').mockReturnValue(1);
    const draw = jest.spyOn(manager as any, 'drawTrackSegment').mockImplementation(() => undefined);

    (manager as any).handleDrawingClick(pointerAt(target));

    expect(draw).not.toHaveBeenCalled();
    expect((manager as any).currentSegments).toHaveLength(0);
    expect(hint).toHaveBeenCalledTimes(1);
    expect(hint.mock.calls[0][0]).toMatch(/3 track sections/);
  });

  it('refuses to commit a path through a city that already has two sections', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    saveTrack([section(neighbor(0), city()), section(city(), neighbor(1))]);
    // In at (2,1), out at (2,3): two new sections, four in total.
    const entry = neighbor(2);
    const exit = neighbor(3);
    (manager as any).lastClickedPoint = entry;
    (manager as any).previewPath = [entry, city(), exit];
    jest.spyOn(manager as any, 'isValidCost').mockReturnValue(true);
    jest.spyOn(manager as any, 'calculateTrackCost').mockReturnValue(1);
    const draw = jest.spyOn(manager as any, 'drawTrackSegment').mockImplementation(() => undefined);

    (manager as any).handleDrawingClick(pointerAt(exit));

    expect(draw).not.toHaveBeenCalled();
    expect((manager as any).currentSegments).toHaveLength(0);
  });

  it('commits the third section', () => {
    createManager(TerrainType.SmallCity, TerrainType.SmallCity);
    saveTrack([section(neighbor(0), city()), section(city(), neighbor(1))]);
    const target = neighbor(3);
    (manager as any).lastClickedPoint = city();
    (manager as any).previewPath = [city(), target];
    jest.spyOn(manager as any, 'isValidCost').mockReturnValue(true);
    jest.spyOn(manager as any, 'calculateTrackCost').mockReturnValue(1);
    jest.spyOn(manager as any, 'drawTrackSegment').mockImplementation(() => undefined);

    (manager as any).handleDrawingClick(pointerAt(target));

    expect((manager as any).currentSegments).toHaveLength(1);
  });
});
