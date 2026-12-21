/**
 * Convert the source art in `art-src/` to resized, lossy WebP in
 * `public/assets/`, and write a side-by-side review page.
 *
 * Sizes come from `src/client/config/artAssets.ts`: each group is shrunk to
 * about 2x its largest drawn size. Run this after adding or changing a source
 * PNG, review the page, then commit the `.webp` files.
 *
 * Needs the `cwebp` command (macOS: `brew install webp`).
 *
 * Usage: npx ts-node scripts/convertArt.ts
 *   Writes public/assets/<name>.webp for every file in ART_GROUPS and
 *   art-review/index.html (not committed). Open that page in a browser.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { ART_GROUPS, ArtGroup, ArtGroupName, MAP_ART } from '../src/client/config/artAssets';

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'art-src');
const OUTPUT_DIR = path.join(ROOT, 'public/assets');
const REVIEW_DIR = path.join(ROOT, 'art-review');

/** WebP quality, 0-100. At these sizes 90 costs little and leaves no visible artefacts. */
const QUALITY = 90;

interface ConvertedFile {
  group: ArtGroupName | 'map';
  name: string;
  sourceWidth: number;
  sourceHeight: number;
  sourceBytes: number;
  width: number;
  height: number;
  bytes: number;
}

/** Read a PNG's pixel size from its IHDR chunk. */
function pngSize(filePath: string): { width: number; height: number } {
  const header = Buffer.alloc(24);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, header, 0, 24, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header.toString('latin1', 1, 4) !== 'PNG') {
    throw new Error(`Not a PNG file: ${filePath}`);
  }
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

function convertFile(groupName: ArtGroupName | 'map', group: Pick<ArtGroup, 'shrink'>, name: string): ConvertedFile {
  const sourcePath = path.join(SOURCE_DIR, `${name}.png`);
  const outputPath = path.join(OUTPUT_DIR, `${name}.webp`);
  const source = pngSize(sourcePath);
  const width = Math.round(source.width * group.shrink);
  const height = Math.round(source.height * group.shrink);

  const args = ['-quiet', '-q', String(QUALITY), '-m', '6', '-sharp_yuv', '-alpha_q', '100'];
  if (group.shrink !== 1) {
    args.push('-resize', String(width), String(height));
  }
  args.push(sourcePath, '-o', outputPath);
  execFileSync('cwebp', args, { stdio: 'inherit' });

  return {
    group: groupName,
    name,
    sourceWidth: source.width,
    sourceHeight: source.height,
    sourceBytes: fs.statSync(sourcePath).size,
    width,
    height,
    bytes: fs.statSync(outputPath).size,
  };
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

/** Estimated texture memory once decoded: width x height x 4 bytes. */
function textureBytes(width: number, height: number): number {
  return width * height * 4;
}

/** Parts of the map to compare, as a fraction of its width and height. */
const MAP_REVIEW_SPOTS: { label: string; x: number; y: number }[] = [
  { label: 'Netherlands coast', x: 0.5, y: 0.4 },
  { label: 'Denmark', x: 0.76, y: 0.24 },
  { label: 'Alps and northern Italy', x: 0.63, y: 0.68 },
];

/** A window onto one spot of the map, drawn at `zoom` times its 1x screen size. */
function mapWindow(file: string, spot: { x: number; y: number }, zoom: number, alt: string): string {
  const width = Math.round((MAP_ART.drawnAtMaxZoom.width / 2) * zoom);
  const height = Math.round((MAP_ART.drawnAtMaxZoom.height / 2) * zoom);
  const view = { width: 520, height: 360 };
  const left = Math.round(spot.x * width - view.width / 2);
  const top = Math.round(spot.y * height - view.height / 2);
  return `<div class="window" style="width:${view.width}px;height:${view.height}px"><img src="${file}" alt="${alt}" style="width:${width}px;height:${height}px;max-width:none;margin:-${top}px 0 0 -${left}px"></div>`;
}

function mapSection(map: ConvertedFile): string {
  const png = `../art-src/${map.name}.png`;
  const webp = `../public/assets/${map.name}.webp`;
  const rows = [2, 1].map((zoom) => MAP_REVIEW_SPOTS.map((spot) => `
      <tr>
        <th scope="row">${spot.label}<br><small>${zoom}x zoom${zoom === 2 ? ' (maximum)' : ''}</small></th>
        <td>${mapWindow(png, spot, zoom, `${spot.label} original at ${zoom}x zoom`)}</td>
        <td>${mapWindow(webp, spot, zoom, `${spot.label} converted at ${zoom}x zoom`)}</td>
      </tr>`).join('')).join('');
  return `
  <section>
    <h2>map</h2>
    <p>${map.sourceWidth} x ${map.sourceHeight} → ${map.width} x ${map.height}, ${mb(map.sourceBytes)} → ${kb(map.bytes)}.
    Estimated texture memory ${mb(textureBytes(map.sourceWidth, map.sourceHeight))} → ${mb(textureBytes(map.width, map.height))}.
    Each window shows part of the map at the size it has on screen.</p>
    <div class="scroll">
    <table>
      <thead><tr><th>Spot</th><th>Original</th><th>WebP</th></tr></thead>
      <tbody>${rows}
      </tbody>
    </table>
    </div>
  </section>`;
}

function reviewPage(files: ConvertedFile[], map: ConvertedFile): string {
  const totalSource = files.reduce((sum, f) => sum + f.sourceBytes, 0);
  const totalOutput = files.reduce((sum, f) => sum + f.bytes, 0);
  const totalSourceTexture = files.reduce((sum, f) => sum + textureBytes(f.sourceWidth, f.sourceHeight), 0);
  const totalOutputTexture = files.reduce((sum, f) => sum + textureBytes(f.width, f.height), 0);

  const sections = (Object.keys(ART_GROUPS) as ArtGroupName[]).map((groupName) => {
    const group = ART_GROUPS[groupName];
    const rows = files.filter((f) => f.group === groupName).map((f) => {
      // Both images are shown at the same size, so any difference is the conversion's.
      const drawnWidth = Math.round(f.sourceWidth * group.maxDrawnScale);
      const zoomWidth = drawnWidth * 2;
      const png = `../art-src/${f.name}.png`;
      const webp = `../public/assets/${f.name}.webp`;
      return `
      <tr>
        <th scope="row">${f.name}<br><small>${f.sourceWidth} x ${f.sourceHeight} → ${f.width} x ${f.height}<br>${kb(f.sourceBytes)} → ${kb(f.bytes)}</small></th>
        <td><img src="${png}" width="${drawnWidth}" alt="${f.name} original, drawn size"></td>
        <td><img src="${webp}" width="${drawnWidth}" alt="${f.name} converted, drawn size"></td>
        <td><img src="${png}" width="${zoomWidth}" alt="${f.name} original, twice drawn size"></td>
        <td><img src="${webp}" width="${zoomWidth}" alt="${f.name} converted, twice drawn size"></td>
      </tr>`;
    }).join('');
    return `
  <section>
    <h2>${groupName}</h2>
    <p>Largest drawn size: ${group.drawnAt}. Shipped at ${group.shrink} of the source size.</p>
    <div class="scroll">
    <table>
      <thead>
        <tr><th>File</th><th>Original, as drawn</th><th>WebP, as drawn</th><th>Original, 2x</th><th>WebP, 2x</th></tr>
      </thead>
      <tbody>${rows}
      </tbody>
    </table>
    </div>
  </section>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Art conversion review</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 24px; color: #1c1c1c; background: #f4f1ea; }
  body.dark { background: #22262b; color: #e9e9e9; }
  h1 { font-size: 22px; margin: 0 0 8px; }
  h2 { font-size: 17px; margin: 32px 0 4px; }
  p { margin: 4px 0 12px; max-width: 70ch; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; }
  th, td { padding: 8px 12px; text-align: left; vertical-align: top; border-bottom: 1px solid #8884; }
  th[scope="row"] { font-weight: 600; white-space: nowrap; }
  small { font-weight: 400; opacity: 0.75; }
  img { display: block; }
  .window { overflow: hidden; border: 1px solid #8886; }
  button { font: inherit; padding: 6px 12px; margin-top: 8px; }
</style>
</head>
<body>
  <h1>Art conversion review</h1>
  <p>Original PNG next to the converted WebP, at the largest size the game draws each image and at twice that size.
  Quality ${QUALITY}. ${files.length} files, plus the map.</p>
  <p><strong>Download, without the map:</strong> ${mb(totalSource)} → ${mb(totalOutput)}.
  <strong>Estimated texture memory:</strong> ${mb(totalSourceTexture)} → ${mb(totalOutputTexture)}.</p>
  <button type="button" onclick="document.body.classList.toggle('dark')">Switch light / dark background</button>
  ${mapSection(map)}
  ${sections}
</body>
</html>
`;
}

function main(): void {
  const files: ConvertedFile[] = [];
  for (const groupName of Object.keys(ART_GROUPS) as ArtGroupName[]) {
    const group = ART_GROUPS[groupName];
    for (const name of group.names) {
      files.push(convertFile(groupName, group, name));
    }
  }

  fs.mkdirSync(REVIEW_DIR, { recursive: true });
  const reviewPath = path.join(REVIEW_DIR, 'index.html');
  const map = convertFile('map', MAP_ART, MAP_ART.name);
  fs.writeFileSync(reviewPath, reviewPage(files, map));
  files.push(map);

  for (const f of files) {
    console.log(`${f.name}: ${f.sourceWidth}x${f.sourceHeight} ${f.sourceBytes} B -> ${f.width}x${f.height} ${f.bytes} B`);
  }
  const totalSource = files.reduce((sum, f) => sum + f.sourceBytes, 0);
  const totalOutput = files.reduce((sum, f) => sum + f.bytes, 0);
  const sourceTexture = files.reduce((sum, f) => sum + textureBytes(f.sourceWidth, f.sourceHeight), 0);
  const outputTexture = files.reduce((sum, f) => sum + textureBytes(f.width, f.height), 0);
  console.log(`Total: ${files.length} files, ${totalSource} B (${mb(totalSource)}) -> ${totalOutput} B (${mb(totalOutput)})`);
  console.log(`Estimated texture memory: ${mb(sourceTexture)} -> ${mb(outputTexture)}`);
  console.log(`Review page: ${reviewPath}`);
}

main();
