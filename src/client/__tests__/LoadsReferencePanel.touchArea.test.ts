import { LoadsReferencePanel } from '../components/LoadsReferencePanel';
import { isWheelBlocked } from '../utils/wheelBlocker';

jest.mock('../lobby/shared/api', () => ({
  api: {
    getLoadState: jest.fn(async () => [
      { loadType: 'Oil', cities: ['Aberdeen'], totalCount: 4, availableCount: 4 },
    ]),
  },
}));

const CELL_WIDTH = 100;
const CELL_HEIGHT = 70;

/** A chainable stand-in for any Phaser or rexUI game object. */
function makeObject(x = 0, y = 0, width = 0, height = 0): any {
  const obj: any = { x, y, width, height, visible: true, children: [], handlers: {} };
  const chain = (name: string, effect: (...args: any[]) => void = () => undefined): void => {
    obj[name] = jest.fn((...args: any[]) => {
      effect(...args);
      return obj;
    });
  };
  [
    'setDepth', 'setOrigin', 'setStrokeStyle', 'setRotation', 'setMask', 'setColor', 'setFillStyle',
    'sendToBack', 'remove', 'removeAll', 'layout', 'addBackground', 'setPosition', 'setTexture',
    'setScale', 'clear', 'fillStyle', 'fillRect', 'destroy', 'once',
  ].forEach((name) => chain(name));
  chain('setInteractive', (config) => { obj.inputConfig = config ?? {}; });
  chain('setVisible', (visible) => { obj.visible = visible; });
  chain('setSize', (w, h) => { obj.width = w; obj.height = h; });
  chain('add', (child) => { obj.children.push(...(Array.isArray(child) ? child : [child])); });
  chain('on', (event, handler) => { obj.handlers[event] = handler; });
  obj.getBounds = () => ({ x: 0, y: 0, width: obj.width, height: obj.height });
  obj.createGeometryMask = () => ({});
  return obj;
}

async function createPanel(): Promise<{ panel: any; cell: any; toggle: () => void }> {
  const cells: any[] = [];
  const scene: any = {
    scale: { width: 426, height: 820 },
    cameras: { main: { ignore: jest.fn() } },
    input: { on: jest.fn() },
    textures: { exists: () => false },
    tweens: { add: ({ targets, x }: any) => { targets.x = x; } },
    game: { canvas: { getBoundingClientRect: () => ({ left: 0, top: 0 }) } },
    add: {
      container: (x: number, y: number) => makeObject(x, y),
      rectangle: (x: number, y: number, w: number, h: number) => makeObject(x, y, w, h),
      text: (x: number, y: number) => makeObject(x, y, 60, 16),
      image: () => makeObject(),
      graphics: () => makeObject(),
    },
    rexUI: {
      add: {
        roundRectangle: () => makeObject(),
        overlapSizer: () => makeObject(),
        gridSizer: () => makeObject(0, 0, 340, 700),
        sizer: ({ width = 0, height = 0 }: any) => {
          const cell = makeObject(0, 0, width, height);
          if (width) cells.push(cell);
          return cell;
        },
      },
    },
  };

  const panel: any = new LoadsReferencePanel(scene, [
    { key: 'r', label: 'By Resource', type: 'resource' },
    { key: 'c', label: 'By City', type: 'city' },
    { key: 'p', label: 'Cards', type: 'cards' },
  ]);
  panel.create();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { panel, cell: cells[0], toggle: () => panel.handleBg.handlers.pointerdown() };
}

/** Run the cell's hit test at its center, with the cell centered at (x, y) on screen. */
function hitsCellAt(cell: any, x: number, y: number): boolean {
  const { hitArea, hitAreaCallback } = cell.inputConfig;
  const target = { getWorldTransformMatrix: () => ({ tx: x, ty: y }) };
  return hitAreaCallback(hitArea, CELL_WIDTH / 2, CELL_HEIGHT / 2, target);
}

describe('LoadsReferencePanel touch area', () => {
  let panel: any;
  let cell: any;
  let toggle: () => void;

  beforeEach(async () => {
    ({ panel, cell, toggle } = await createPanel());
  });

  afterEach(() => {
    panel.destroy();
  });

  it('should size the background input area to the whole panel when open and closed', () => {
    expect(panel.background.setSize).toHaveBeenLastCalledWith(panel.panelWidth, panel.panelHeight);
    const closedHeight = panel.panelHeight;

    toggle();

    expect(panel.panelHeight).toBeGreaterThan(closedHeight);
    expect(panel.background.setSize).toHaveBeenLastCalledWith(panel.panelWidth, panel.panelHeight);
  });

  it('should let a visible cell be tapped while the panel is open', () => {
    toggle();

    expect(hitsCellAt(cell, 80, panel.root.y + 200)).toBe(true);
  });

  it('should ignore touches on cells clipped above or below the open panel', () => {
    toggle();

    expect(hitsCellAt(cell, 80, panel.root.y + 20)).toBe(false);
    expect(hitsCellAt(cell, 80, panel.root.y + panel.panelHeight + 20)).toBe(false);
  });

  it('should ignore touches on cells clipped at the right edge of the content mask', () => {
    toggle();
    const [maskX, , maskWidth] = panel.contentMaskGraphics.fillRect.mock.lastCall;
    const maskRight = maskX + maskWidth;
    const y = panel.root.y + 200;

    expect(hitsCellAt(cell, maskRight - 1, y)).toBe(true);
    expect(hitsCellAt(cell, maskRight + 1, y)).toBe(false);
  });

  it('should ignore touches on cells once the panel is closed again', () => {
    toggle();
    toggle();

    expect(hitsCellAt(cell, 15, panel.root.y + 200)).toBe(false);
    expect(hitsCellAt(cell, 15, panel.root.y + panel.panelHeight + 100)).toBe(false);
  });

  it('should only show the tabs, which can be wider than the closed panel, while open', () => {
    const tabsBar = panel.root.__loadsTabsBar;
    expect(tabsBar.visible).toBe(false);
    toggle();
    expect(tabsBar.visible).toBe(true);
    toggle();
    expect(tabsBar.visible).toBe(false);
  });

  it.each([0, 1, 2])('should block wheel zoom over tab %i only while open', (tab) => {
    const point = { x: 150, y: 400 };
    toggle();
    panel.setActivePage(tab);
    expect(isWheelBlocked(point)).toBe(true);
    toggle();
    expect(isWheelBlocked(point)).toBe(false);
  });
});
