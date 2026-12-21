/**
 * Game art that ships as resized, lossy WebP.
 *
 * The source PNGs live in `art-src/`. `scripts/convertArt.ts` shrinks each one
 * by its group's `shrink` factor and writes `public/assets/<name>.webp`.
 *
 * Scales in the game code are written for the source PNG's pixel size (for
 * example a train card drawn at 0.165 of 1024 x 1536). Because the shipped
 * texture is smaller, pass those scales through `artScale()` so the drawn size
 * stays the same.
 *
 * No Phaser imports here: the conversion script loads this file under Node.
 */

/** Player colours that have crayon and pawn art. */
export const ART_COLORS: readonly string[] = ['red', 'blue', 'green', 'yellow', 'black', 'brown'];

/** Train card art file names (without extension), one per train type. */
export const TRAIN_CARD_NAMES: readonly string[] = ['freight', 'fastfreight', 'heavyfreight', 'superfreight'];

export type ArtGroupName = 'trainCard' | 'demandCard' | 'pawn' | 'pawn12' | 'crayon' | 'loadsReference';

export interface ArtGroup {
  /** File names without extension, as found in `art-src/` and `public/assets/`. */
  names: readonly string[];
  /** Shipped size divided by source size. About 2x the largest drawn size. */
  shrink: number;
  /** Where the largest drawn size comes from; shown on the review page. */
  drawnAt: string;
  /** Largest scale the source PNG is drawn at (camera zoom included); used by the review page. */
  maxDrawnScale: number;
}

export const ART_GROUPS: Record<ArtGroupName, ArtGroup> = {
  trainCard: {
    names: TRAIN_CARD_NAMES,
    shrink: 0.375,
    drawnAt: 'hand panel, scale 0.165 (169 x 253)',
    maxDrawnScale: 0.165,
  },
  demandCard: {
    names: ['demand'],
    shrink: 0.375,
    drawnAt: 'hand panel, 170 x 255',
    maxDrawnScale: 170 / 1024,
  },
  pawn: {
    names: ART_COLORS.map((color) => `train_${color}`),
    shrink: 0.4,
    drawnAt: 'map, scale 0.1 at up to 2x camera zoom',
    maxDrawnScale: 0.2,
  },
  pawn12: {
    names: ART_COLORS.map((color) => `train_12_${color}`),
    shrink: 0.2,
    drawnAt: 'map, scale 0.05 at up to 2x camera zoom',
    maxDrawnScale: 0.1,
  },
  crayon: {
    names: ART_COLORS.map((color) => `crayon_${color}`),
    shrink: 0.4,
    drawnAt: 'hand panel, scale up to 0.18',
    maxDrawnScale: 0.18,
  },
  loadsReference: {
    names: ['rules_loads_1', 'load_rules_2'],
    // Drawn at up to full size in the loads panel, so only the format changes.
    shrink: 1,
    drawnAt: 'loads panel, up to full size',
    maxDrawnScale: 1,
  },
};

/**
 * The world map background. It is placed with `setDisplaySize`, so its drawn
 * size does not depend on the texture size and no scale needs converting.
 *
 * Unlike the other art it ships below its largest drawn size: at the maximum
 * camera zoom (2x) the map covers 6520 x 5401 screen pixels, more than the
 * 5290 x 4109 source and more than the 4096 px texture limit of some devices.
 * It is shipped at one texture pixel per screen pixel at 1x zoom instead.
 */
export const MAP_ART = {
  /** File name without extension, as found in `art-src/` and `public/assets/`. */
  name: 'map',
  /** Shipped size divided by source size: 5290 x 4109 becomes 3260 x 2532. */
  shrink: 0.6163,
  /** Screen size of the whole map at the maximum camera zoom; used by the review page. */
  drawnAtMaxZoom: { width: 6520, height: 5401 },
  /** Largest texture side that every supported device accepts. */
  maxTextureSide: 4096,
} as const;

/**
 * Convert a scale written for the source PNG's size into the scale to apply
 * to the shipped texture, so the image is drawn at the same size as before.
 */
export function artScale(group: ArtGroupName, sourceScale: number): number {
  return sourceScale / ART_GROUPS[group].shrink;
}
