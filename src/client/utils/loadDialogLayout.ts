/**
 * Layout math for the Load Operations dialog.
 *
 * All coordinates are local to the dialog container, whose origin is the
 * centre of the panel. Rectangles are given by their top-left corner. The
 * container is centred in the viewport and uniformly scaled by `scale`.
 *
 * Wide viewports get three side-by-side columns. Narrow viewports stack the
 * sections and wrap the buttons into a grid. Scaling is only a fallback for
 * when the reflowed panel is still larger than the viewport.
 */

/** Gap kept between the panel and the viewport edge. */
export const LOAD_DIALOG_VIEWPORT_MARGIN = 12;
/** Widest the panel ever gets. */
export const LOAD_DIALOG_MAX_WIDTH = 700;
/** Panels at least this wide use the three-column layout. */
export const LOAD_DIALOG_WIDE_MIN_WIDTH = 620;
/** Button height in the stacked (narrow) layout: a comfortable touch target. */
export const LOAD_DIALOG_TOUCH_BUTTON_HEIGHT = 44;

const MIN_PANEL_WIDTH = 200;
const WIDE_MIN_PANEL_HEIGHT = 420;
const PADDING = 20;
const TITLE_ROW_HEIGHT = 60;
const TITLE_GAP = 10;
const CLOSE_HIT_SIZE = 44;
const CLOSE_INSET = 8;
const HEADER_HEIGHT = 28;
const HEADER_GAP = 8;
const ERROR_GAP = 8;
const ERROR_AREA_HEIGHT = 44;
const BOTTOM_PADDING = 12;

const WIDE_COLUMN_GAP = 20;
const WIDE_BUTTON_MAX_WIDTH = 180;
const WIDE_BUTTON_HEIGHT = 40;
const WIDE_ROW_GAP = 10;

const NARROW_BUTTON_MIN_WIDTH = 150;
const NARROW_BUTTON_GAP = 10;
const NARROW_SECTION_GAP = 14;

const CONFIRM_MAX_WIDTH = 420;
const CONFIRM_MESSAGE_HEIGHT = 96;

export type LoadDialogLayoutMode = 'wide' | 'narrow';

export type LoadDialogSectionKey = 'pickup' | 'deliver' | 'drop';

const SECTION_ORDER: LoadDialogSectionKey[] = ['pickup', 'deliver', 'drop'];

export interface LoadDialogRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LoadDialogSectionLayout {
  /** Area for the section heading; the text is left-aligned inside it. */
  header: LoadDialogRect;
  /** One rectangle per load button, in display order. */
  buttons: LoadDialogRect[];
}

export interface LoadDialogRowCounts {
  pickup: number;
  deliver: number;
  drop: number;
}

export interface LoadDialogLayout {
  mode: LoadDialogLayoutMode;
  panelWidth: number;
  panelHeight: number;
  /** Uniform scale for the whole dialog; 1 unless the panel cannot fit. */
  scale: number;
  /** Centre point of the title and the widest it may be drawn. */
  title: { x: number; y: number; maxWidth: number };
  /** Hit area of the close button. */
  closeButton: LoadDialogRect;
  /** A section with nothing to offer is null and takes no space. */
  sections: Record<LoadDialogSectionKey, LoadDialogSectionLayout | null>;
  /** Centre point of the error line and its wrap width. */
  error: { x: number; y: number; wrapWidth: number };
}

/** Layout of the question asked before a drop that replaces the city's load. */
export interface DropConfirmLayout {
  panelWidth: number;
  panelHeight: number;
  /** Uniform scale for the whole dialog; 1 unless the panel cannot fit. */
  scale: number;
  /** Hit area of the close button. */
  closeButton: LoadDialogRect;
  /** Centre point of the question and its wrap width. */
  message: { x: number; y: number; wrapWidth: number };
  cancelButton: LoadDialogRect;
  confirmButton: LoadDialogRect;
}

/** Space the viewport offers a panel, and the panel width to use in it. */
function fitPanelWidth(
  viewportWidth: number,
  viewportHeight: number,
  maxWidth: number,
): { availableWidth: number; availableHeight: number; panelWidth: number } {
  const availableWidth = Math.max(1, viewportWidth - 2 * LOAD_DIALOG_VIEWPORT_MARGIN);
  const availableHeight = Math.max(1, viewportHeight - 2 * LOAD_DIALOG_VIEWPORT_MARGIN);
  const panelWidth = Math.max(MIN_PANEL_WIDTH, Math.min(maxWidth, availableWidth));
  return { availableWidth, availableHeight, panelWidth };
}

/** Hit area of the close button in a panel's top right corner. */
function closeButtonRect(panelWidth: number, panelHeight: number): LoadDialogRect {
  return {
    x: panelWidth / 2 - CLOSE_INSET - CLOSE_HIT_SIZE,
    y: -panelHeight / 2 + CLOSE_INSET,
    width: CLOSE_HIT_SIZE,
    height: CLOSE_HIT_SIZE,
  };
}

function buildWideSections(
  panelWidth: number,
  rowCounts: LoadDialogRowCounts,
): { sections: Array<LoadDialogSectionLayout | null>; contentHeight: number } {
  const innerWidth = panelWidth - 2 * PADDING;
  // One column per section, so adding a section keeps every column inside the panel.
  const columnCount = SECTION_ORDER.length;
  const columnWidth = (innerWidth - (columnCount - 1) * WIDE_COLUMN_GAP) / columnCount;
  const buttonWidth = Math.min(WIDE_BUTTON_MAX_WIDTH, columnWidth);
  const rowPitch = WIDE_BUTTON_HEIGHT + WIDE_ROW_GAP;
  let contentHeight = 0;

  // y values here are offsets from the top of the content area.
  const sections = SECTION_ORDER.map((key, columnIndex) => {
    const count = rowCounts[key];
    if (count <= 0) return null;
    const x = -panelWidth / 2 + PADDING + columnIndex * (columnWidth + WIDE_COLUMN_GAP);
    const buttons: LoadDialogRect[] = [];
    for (let row = 0; row < count; row++) {
      buttons.push({
        x,
        y: HEADER_HEIGHT + HEADER_GAP + row * rowPitch,
        width: buttonWidth,
        height: WIDE_BUTTON_HEIGHT,
      });
    }
    const height = HEADER_HEIGHT + HEADER_GAP + count * rowPitch - WIDE_ROW_GAP;
    contentHeight = Math.max(contentHeight, height);
    return { header: { x, y: 0, width: columnWidth, height: HEADER_HEIGHT }, buttons };
  });

  return { sections, contentHeight };
}

function buildNarrowSections(
  panelWidth: number,
  rowCounts: LoadDialogRowCounts,
): { sections: Array<LoadDialogSectionLayout | null>; contentHeight: number } {
  const innerWidth = panelWidth - 2 * PADDING;
  const columns = Math.max(
    1,
    Math.floor((innerWidth + NARROW_BUTTON_GAP) / (NARROW_BUTTON_MIN_WIDTH + NARROW_BUTTON_GAP)),
  );
  const buttonWidth = (innerWidth - (columns - 1) * NARROW_BUTTON_GAP) / columns;
  const rowPitch = LOAD_DIALOG_TOUCH_BUTTON_HEIGHT + NARROW_BUTTON_GAP;
  const left = -panelWidth / 2 + PADDING;
  let cursorY = 0;

  // y values here are offsets from the top of the content area.
  const sections = SECTION_ORDER.map((key) => {
    const count = rowCounts[key];
    if (count <= 0) return null;
    if (cursorY > 0) cursorY += NARROW_SECTION_GAP;
    const header: LoadDialogRect = { x: left, y: cursorY, width: innerWidth, height: HEADER_HEIGHT };
    const buttonsTop = cursorY + HEADER_HEIGHT + HEADER_GAP;
    const buttons: LoadDialogRect[] = [];
    for (let index = 0; index < count; index++) {
      buttons.push({
        x: left + (index % columns) * (buttonWidth + NARROW_BUTTON_GAP),
        y: buttonsTop + Math.floor(index / columns) * rowPitch,
        width: buttonWidth,
        height: LOAD_DIALOG_TOUCH_BUTTON_HEIGHT,
      });
    }
    const rows = Math.ceil(count / columns);
    cursorY = buttonsTop + rows * rowPitch - NARROW_BUTTON_GAP;
    return { header, buttons };
  });

  return { sections, contentHeight: cursorY };
}

function offsetSection(
  section: LoadDialogSectionLayout | null,
  offsetY: number,
): LoadDialogSectionLayout | null {
  if (!section) return null;
  return {
    header: { ...section.header, y: section.header.y + offsetY },
    buttons: section.buttons.map((button) => ({ ...button, y: button.y + offsetY })),
  };
}

/**
 * Lay out the Load Operations dialog for a viewport.
 *
 * @param viewportWidth  Width of the game canvas in pixels.
 * @param viewportHeight Height of the game canvas in pixels.
 * @param rowCounts      Number of buttons in each section.
 */
export function computeLoadDialogLayout(
  viewportWidth: number,
  viewportHeight: number,
  rowCounts: LoadDialogRowCounts,
): LoadDialogLayout {
  const { availableWidth, availableHeight, panelWidth } =
    fitPanelWidth(viewportWidth, viewportHeight, LOAD_DIALOG_MAX_WIDTH);
  const mode: LoadDialogLayoutMode = panelWidth >= LOAD_DIALOG_WIDE_MIN_WIDTH ? 'wide' : 'narrow';

  const built = mode === 'wide'
    ? buildWideSections(panelWidth, rowCounts)
    : buildNarrowSections(panelWidth, rowCounts);

  const chromeHeight = TITLE_ROW_HEIGHT + TITLE_GAP + ERROR_GAP + ERROR_AREA_HEIGHT + BOTTOM_PADDING;
  const naturalHeight = chromeHeight + built.contentHeight;
  // The wide panel keeps its roomy default height where there is space for it,
  // but gives the spare room up on a short viewport rather than being scaled down.
  const panelHeight = mode === 'wide'
    ? Math.max(naturalHeight, Math.min(WIDE_MIN_PANEL_HEIGHT, availableHeight))
    : naturalHeight;

  const top = -panelHeight / 2;
  const contentTop = top + TITLE_ROW_HEIGHT + TITLE_GAP;
  const [pickup, deliver, drop] = built.sections.map((section) => offsetSection(section, contentTop));

  const scale = Math.min(1, availableWidth / panelWidth, availableHeight / panelHeight);

  return {
    mode,
    panelWidth,
    panelHeight,
    scale,
    title: {
      x: 0,
      y: top + TITLE_ROW_HEIGHT / 2,
      // Centred title, so keep it clear of the close button on both sides.
      maxWidth: panelWidth - 2 * (CLOSE_INSET + CLOSE_HIT_SIZE + CLOSE_INSET),
    },
    closeButton: closeButtonRect(panelWidth, panelHeight),
    sections: { pickup, deliver, drop },
    error: {
      x: 0,
      y: panelHeight / 2 - BOTTOM_PADDING - ERROR_AREA_HEIGHT / 2,
      wrapWidth: panelWidth - 2 * PADDING,
    },
  };
}

/** Lay out the drop confirmation for a viewport. */
export function computeDropConfirmLayout(viewportWidth: number, viewportHeight: number): DropConfirmLayout {
  const { availableWidth, availableHeight, panelWidth } =
    fitPanelWidth(viewportWidth, viewportHeight, CONFIRM_MAX_WIDTH);
  const closeRowHeight = CLOSE_INSET + CLOSE_HIT_SIZE;
  const panelHeight = closeRowHeight + CONFIRM_MESSAGE_HEIGHT + PADDING + LOAD_DIALOG_TOUCH_BUTTON_HEIGHT + PADDING;
  const innerWidth = panelWidth - 2 * PADDING;
  const left = -panelWidth / 2 + PADDING;
  const top = -panelHeight / 2 + closeRowHeight;
  const button = {
    y: top + CONFIRM_MESSAGE_HEIGHT + PADDING,
    width: (innerWidth - NARROW_BUTTON_GAP) / 2,
    height: LOAD_DIALOG_TOUCH_BUTTON_HEIGHT,
  };

  return {
    panelWidth,
    panelHeight,
    scale: Math.min(1, availableWidth / panelWidth, availableHeight / panelHeight),
    closeButton: closeButtonRect(panelWidth, panelHeight),
    message: { x: 0, y: top + CONFIRM_MESSAGE_HEIGHT / 2, wrapWidth: innerWidth },
    cancelButton: { ...button, x: left },
    confirmButton: { ...button, x: left + button.width + NARROW_BUTTON_GAP },
  };
}
