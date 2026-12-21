import * as fs from 'fs';
import * as path from 'path';

import { ART_GROUPS, ArtGroupName, MAP_ART, artScale } from '../config/artAssets';

const ASSETS_DIR = path.resolve(__dirname, '../../../public/assets');
const SOURCE_DIR = path.resolve(__dirname, '../../../art-src');

/** Read a WebP file's pixel width from its VP8, VP8L or VP8X header. */
function webpWidth(filePath: string): number {
  const header = fs.readFileSync(filePath).subarray(0, 30);
  const format = header.toString('latin1', 12, 16);
  if (format === 'VP8X') return 1 + header.readUIntLE(24, 3);
  if (format === 'VP8L') return 1 + (header.readUInt16LE(21) & 0x3fff);
  return header.readUInt16LE(26) & 0x3fff;
}

/** Read a lossy (VP8) WebP file's pixel height. */
function webpHeight(filePath: string): number {
  return fs.readFileSync(filePath).subarray(0, 30).readUInt16LE(28) & 0x3fff;
}

function pngWidth(filePath: string): number {
  return fs.readFileSync(filePath).readUInt32BE(16);
}

describe('artAssets', () => {
  const groupNames = Object.keys(ART_GROUPS) as ArtGroupName[];

  it('should keep the drawn size when the shipped texture is smaller', () => {
    // A 1024 px wide card drawn at 0.165 is 168.96 px wide.
    const shippedWidth = 1024 * ART_GROUPS.trainCard.shrink;
    expect(shippedWidth * artScale('trainCard', 0.165)).toBeCloseTo(1024 * 0.165);
  });

  it('should leave the scale unchanged for art shipped at source size', () => {
    expect(artScale('loadsReference', 0.5)).toBe(0.5);
  });

  it.each(groupNames)('should have a converted file at the configured size for every %s image', (groupName) => {
    const group = ART_GROUPS[groupName];
    for (const name of group.names) {
      const sourceWidth = pngWidth(path.join(SOURCE_DIR, `${name}.png`));
      const shipped = path.join(ASSETS_DIR, `${name}.webp`);
      expect(fs.existsSync(shipped)).toBe(true);
      expect(webpWidth(shipped)).toBe(Math.round(sourceWidth * group.shrink));
    }
  });

  it.each(groupNames)('should ship %s art at no less than its largest drawn size', (groupName) => {
    const group = ART_GROUPS[groupName];
    expect(group.shrink).toBeGreaterThanOrEqual(group.maxDrawnScale);
  });

  it('should ship the map at the configured size, within the texture limit of every device', () => {
    const shipped = path.join(ASSETS_DIR, `${MAP_ART.name}.webp`);
    const sourceWidth = pngWidth(path.join(SOURCE_DIR, `${MAP_ART.name}.png`));

    expect(webpWidth(shipped)).toBe(Math.round(sourceWidth * MAP_ART.shrink));
    expect(webpWidth(shipped)).toBeLessThanOrEqual(MAP_ART.maxTextureSide);
    expect(webpHeight(shipped)).toBeLessThanOrEqual(MAP_ART.maxTextureSide);
  });
});
