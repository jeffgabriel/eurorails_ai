import {
  computeDropConfirmLayout,
  computeLoadDialogLayout,
  LoadDialogLayout,
  LoadDialogRect,
  LoadDialogRowCounts,
  LOAD_DIALOG_TOUCH_BUTTON_HEIGHT,
  LOAD_DIALOG_VIEWPORT_MARGIN,
} from '../utils/loadDialogLayout';

interface Viewport {
  name: string;
  width: number;
  height: number;
}

const VIEWPORTS: Viewport[] = [
  { name: 'phone portrait', width: 390, height: 700 },
  { name: 'issue #346 screenshot', width: 495, height: 536 },
  { name: 'phone landscape', width: 700, height: 390 },
  { name: 'desktop', width: 1920, height: 1080 },
];

const ROW_MIXES: LoadDialogRowCounts[] = [
  { pickup: 1, deliver: 0, drop: 2 },
  { pickup: 3, deliver: 1, drop: 2 },
  { pickup: 3, deliver: 3, drop: 3 },
  { pickup: 5, deliver: 0, drop: 0 },
  { pickup: 0, deliver: 0, drop: 0 },
];

/** Every rectangle the player needs to see or tap, in dialog-local coordinates. */
function allRects(layout: LoadDialogLayout): LoadDialogRect[] {
  const rects: LoadDialogRect[] = [
    layout.closeButton,
    {
      x: layout.title.x - layout.title.maxWidth / 2,
      y: layout.title.y - 12,
      width: layout.title.maxWidth,
      height: 24,
    },
    {
      x: -layout.panelWidth / 2,
      y: -layout.panelHeight / 2,
      width: layout.panelWidth,
      height: layout.panelHeight,
    },
  ];
  Object.values(layout.sections).forEach((section) => {
    if (!section) return;
    rects.push(section.header, ...section.buttons);
  });
  return rects;
}

/** Convert a dialog-local rectangle to screen coordinates. */
function toScreen(rect: LoadDialogRect, layout: LoadDialogLayout, viewport: Viewport): LoadDialogRect {
  return {
    x: viewport.width / 2 + rect.x * layout.scale,
    y: viewport.height / 2 + rect.y * layout.scale,
    width: rect.width * layout.scale,
    height: rect.height * layout.scale,
  };
}

function overlaps(a: LoadDialogRect, b: LoadDialogRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

describe('computeLoadDialogLayout', () => {
  describe.each(VIEWPORTS)('on a $width x $height viewport ($name)', (viewport) => {
    it.each(ROW_MIXES)(
      'keeps everything on screen with pickup=$pickup deliver=$deliver drop=$drop',
      (rowCounts) => {
        const layout = computeLoadDialogLayout(viewport.width, viewport.height, rowCounts);
        const tolerance = 0.001;

        allRects(layout).forEach((rect) => {
          const screen = toScreen(rect, layout, viewport);
          expect(screen.x).toBeGreaterThanOrEqual(LOAD_DIALOG_VIEWPORT_MARGIN - tolerance);
          expect(screen.y).toBeGreaterThanOrEqual(LOAD_DIALOG_VIEWPORT_MARGIN - tolerance);
          expect(screen.x + screen.width).toBeLessThanOrEqual(
            viewport.width - LOAD_DIALOG_VIEWPORT_MARGIN + tolerance,
          );
          expect(screen.y + screen.height).toBeLessThanOrEqual(
            viewport.height - LOAD_DIALOG_VIEWPORT_MARGIN + tolerance,
          );
        });
      },
    );

    it.each(ROW_MIXES)(
      'does not overlap buttons, headers or the close button with pickup=$pickup deliver=$deliver drop=$drop',
      (rowCounts) => {
        const layout = computeLoadDialogLayout(viewport.width, viewport.height, rowCounts);
        const rects: LoadDialogRect[] = [layout.closeButton];
        Object.values(layout.sections).forEach((section) => {
          if (section) rects.push(section.header, ...section.buttons);
        });

        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            expect(overlaps(rects[i], rects[j])).toBe(false);
          }
        }
      },
    );

    it('keeps the error line inside the panel and below the buttons', () => {
      const layout = computeLoadDialogLayout(viewport.width, viewport.height, { pickup: 3, deliver: 3, drop: 3 });
      const lowestButtonBottom = Math.max(
        ...Object.values(layout.sections).flatMap((section) =>
          (section ? section.buttons : []).map((button) => button.y + button.height),
        ),
      );

      expect(layout.error.y).toBeGreaterThan(lowestButtonBottom);
      expect(layout.error.y).toBeLessThan(layout.panelHeight / 2);
      expect(layout.error.wrapWidth).toBeLessThan(layout.panelWidth);
    });
  });

  describe('narrow viewports', () => {
    it.each([
      [390, 700],
      [495, 536],
    ])('stacks the sections at %i x %i with touch-sized buttons and no scaling', (width, height) => {
      const layout = computeLoadDialogLayout(width, height, { pickup: 1, deliver: 1, drop: 2 });

      expect(layout.mode).toBe('narrow');
      expect(layout.scale).toBe(1);
      expect(layout.panelWidth).toBe(width - 2 * LOAD_DIALOG_VIEWPORT_MARGIN);

      const { pickup, deliver, drop } = layout.sections;
      expect(pickup && deliver && drop).toBeTruthy();
      // Stacked: each section starts below the previous one's last button.
      const pickupBottom = Math.max(...pickup!.buttons.map((button) => button.y + button.height));
      const deliverBottom = Math.max(...deliver!.buttons.map((button) => button.y + button.height));
      expect(deliver!.header.y).toBeGreaterThan(pickupBottom);
      expect(drop!.header.y).toBeGreaterThan(deliverBottom);

      [...pickup!.buttons, ...deliver!.buttons, ...drop!.buttons].forEach((button) => {
        expect(button.height).toBeGreaterThanOrEqual(LOAD_DIALOG_TOUCH_BUTTON_HEIGHT);
        expect(button.width).toBeGreaterThanOrEqual(150);
      });
    });

    it('wraps buttons two per row on a 390-wide phone', () => {
      const layout = computeLoadDialogLayout(390, 700, { pickup: 3, deliver: 0, drop: 0 });
      const [first, second, third] = layout.sections.pickup!.buttons;

      expect(second.y).toBe(first.y);
      expect(second.x).toBeGreaterThan(first.x + first.width);
      expect(third.y).toBeGreaterThan(first.y + first.height);
      expect(third.x).toBe(first.x);
    });

    it('falls back to a single column when the viewport is very narrow', () => {
      const layout = computeLoadDialogLayout(320, 700, { pickup: 2, deliver: 0, drop: 0 });
      const [first, second] = layout.sections.pickup!.buttons;

      expect(second.x).toBe(first.x);
      expect(second.y).toBeGreaterThan(first.y + first.height);
    });
  });

  describe('wide viewports', () => {
    it('lays the sections out as three columns at full size on desktop', () => {
      const layout = computeLoadDialogLayout(1920, 1080, { pickup: 2, deliver: 1, drop: 2 });
      const { pickup, deliver, drop } = layout.sections;

      expect(layout.mode).toBe('wide');
      expect(layout.scale).toBe(1);
      expect(layout.panelWidth).toBe(700);
      expect(layout.panelHeight).toBe(420);
      expect(pickup!.header.y).toBe(deliver!.header.y);
      expect(deliver!.header.y).toBe(drop!.header.y);
      expect(pickup!.header.x).toBeLessThan(deliver!.header.x);
      expect(deliver!.header.x).toBeLessThan(drop!.header.x);
      // Rows run down a column.
      expect(pickup!.buttons[1].x).toBe(pickup!.buttons[0].x);
      expect(pickup!.buttons[1].y).toBeGreaterThan(pickup!.buttons[0].y);
    });

    it('keeps each section in its own column when another is empty', () => {
      const withDeliver = computeLoadDialogLayout(1920, 1080, { pickup: 1, deliver: 1, drop: 1 });
      const withoutDeliver = computeLoadDialogLayout(1920, 1080, { pickup: 1, deliver: 0, drop: 1 });

      expect(withoutDeliver.sections.drop!.header.x).toBe(withDeliver.sections.drop!.header.x);
    });

    it('grows the panel when a column has more rows than fit in the default height', () => {
      const layout = computeLoadDialogLayout(1920, 1080, { pickup: 8, deliver: 0, drop: 0 });

      expect(layout.panelHeight).toBeGreaterThan(420);
      expect(layout.scale).toBe(1);
    });
  });

  describe('scaling', () => {
    it('shrinks the spare panel height instead of scaling on a landscape phone', () => {
      const viewport = { width: 700, height: 390 };
      const layout = computeLoadDialogLayout(viewport.width, viewport.height, { pickup: 2, deliver: 1, drop: 2 });

      expect(layout.mode).toBe('wide');
      expect(layout.scale).toBe(1);
      expect(layout.panelHeight).toBe(viewport.height - 2 * LOAD_DIALOG_VIEWPORT_MARGIN);
    });

    it('scales the whole dialog down when its content is taller than a landscape phone', () => {
      const viewport = { width: 700, height: 390 };
      const layout = computeLoadDialogLayout(viewport.width, viewport.height, { pickup: 6, deliver: 1, drop: 2 });

      expect(layout.mode).toBe('wide');
      expect(layout.scale).toBeLessThan(1);
      expect(layout.panelHeight * layout.scale).toBeCloseTo(viewport.height - 2 * LOAD_DIALOG_VIEWPORT_MARGIN);
    });

    it('does not scale when the content already fits', () => {
      expect(computeLoadDialogLayout(390, 700, { pickup: 3, deliver: 3, drop: 3 }).scale).toBe(1);
    });
  });

  describe('empty sections', () => {
    it('omits sections with no rows', () => {
      const layout = computeLoadDialogLayout(390, 700, { pickup: 0, deliver: 0, drop: 2 });

      expect(layout.sections.pickup).toBeNull();
      expect(layout.sections.deliver).toBeNull();
      expect(layout.sections.drop!.buttons).toHaveLength(2);
    });

    it('takes no vertical space for an omitted section in the stacked layout', () => {
      const all = computeLoadDialogLayout(390, 700, { pickup: 2, deliver: 2, drop: 2 });
      const dropOnly = computeLoadDialogLayout(390, 700, { pickup: 0, deliver: 0, drop: 2 });
      const pickupOnly = computeLoadDialogLayout(390, 700, { pickup: 2, deliver: 0, drop: 0 });

      expect(dropOnly.panelHeight).toBeLessThan(all.panelHeight);
      // With nothing above it, the drop section sits where the first section would.
      expect(dropOnly.sections.drop!.header.y - -dropOnly.panelHeight / 2).toBe(
        pickupOnly.sections.pickup!.header.y - -pickupOnly.panelHeight / 2,
      );
    });
  });
});

describe('computeDropConfirmLayout', () => {
  it.each([[320, 480], [390, 700], [700, 390], [1920, 1080]])(
    'keeps the question and both buttons apart and on screen at %i x %i',
    (width, height) => {
      const layout = computeDropConfirmLayout(width, height);
      const { cancelButton, closeButton, confirmButton, message, scale } = layout;

      expect(layout.panelWidth * scale).toBeLessThanOrEqual(width);
      expect(layout.panelHeight * scale).toBeLessThanOrEqual(height);
      expect(cancelButton.x).toBeGreaterThanOrEqual(-layout.panelWidth / 2);
      expect(cancelButton.x + cancelButton.width).toBeLessThan(confirmButton.x);
      expect(confirmButton.x + confirmButton.width).toBeLessThanOrEqual(layout.panelWidth / 2);
      expect(confirmButton.y + confirmButton.height).toBeLessThanOrEqual(layout.panelHeight / 2);
      expect(message.y).toBeLessThan(cancelButton.y);
      expect(closeButton.y).toBeGreaterThanOrEqual(-layout.panelHeight / 2);
      expect(closeButton.y + closeButton.height).toBeLessThan(message.y);
      expect(closeButton.x + closeButton.width).toBeLessThanOrEqual(layout.panelWidth / 2);
    },
  );
});
