# Performance testing

How to measure game load time and tab memory, and the baseline every PR in the
performance epic (#394) compares against.

Each PR in the epic repeats the steps below and reports its numbers next to the
baseline. In this document 1 MB = 1,048,576 bytes.

## Test setup

Keep these the same for every run, so only the code under test changes.

- **Browser:** desktop Chrome, a new Incognito window with no extensions, window
  maximised. Note the Chrome version and the machine. Check `chrome://extensions`
  first: an extension allowed in Incognito, or left on in a normal window, runs
  inside the page and is counted in every number (see "Correction" below).
- **Network:** no throttling, unless a run says otherwise. Note the connection.
- **Site:** the deployed build under test (production, or the PR deploy). Not
  `npm run dev` — the dev server is not what players get.
- **Game:** a new 2-player game, you plus one bot, default settings.
- **URL:** add `?diag=1` to the game URL. The flag stays on for the tab.

## Test steps

1. **Cold load.** Open DevTools → Network, tick "Disable cache", and load the
   game URL. Wait for the board and your hand to appear. Record the *Cold load*
   numbers below.
2. **Warm load.** Untick "Disable cache" and reload the page. Record the *Warm
   load* numbers.
3. **Memory after load.** Without touching the game for 30 seconds, record the
   *Memory* numbers and take heap snapshot 1 (DevTools → Memory → Heap
   snapshot).
4. **Play 20 turns.** Play 20 of your own turns: build track, move, pick up and
   deliver as the game allows, and open the hand, the loads panel and Settings
   at least once each.
5. **Memory after play.** Leave the game alone for 30 seconds, record the
   *Memory* numbers again and take heap snapshot 2.
6. **Lighthouse.** In a new Incognito window, run Lighthouse (DevTools →
   Lighthouse, Navigation, Desktop, Performance only) on the game URL.

## What to record

### From the `?diag=1` report

When the first full frame of the board has rendered, the game prints a report
to the browser console (lines starting `[perf]`) and sends the same data to the
server log as `perf.*` diagnostics entries
(`railway logs | grep client-diag | grep '"cat":"perf"'`).

| Entry | Fields | Meaning |
| --- | --- | --- |
| `perf.loadTimings` | `marks.*` | Milliseconds since navigation start for each milestone |
| | `chunkLoadMs` | Game code requested → evaluated (`game-chunk-requested` → `game-chunk-loaded`) |
| | `preloadMs` | Art download and decode (`preload-start` → `preload-end`) |
| | `createMs` | Game state fetch and board build (`preload-end` → `first-frame`) |
| | `totalMs` | Game code requested → first full frame |
| | `heapMB` | JS heap in use (Chrome only) |
| `perf.resources` | `count`, `transferBytes`, `decodedBytes`, `fromCache` | Totals of everything the page requested so far |
| `perf.textureTotal` | `count`, `totalBytes`, `totalMB`, `oversized` | Every texture in `game.textures`; `oversized` lists textures with a side above 4096 px |
| `perf.textures` | `list[]` of `key`, `w`, `h`, `bytes` | The per-texture list, largest first, 20 per entry |

Texture bytes are an estimate: width x height x 4. Each text object is listed
under a generated id at 1 x 1, whatever its real size (together they came to
0.4 MB when the baseline was taken). The estimate also leaves out anything the
browser allocates on top (mipmaps, decoded image copies). Use Chrome Task
Manager for the real total.

The milestones are also `performance.mark` entries named `eurorails:<milestone>`,
so they appear in the Timings track of a DevTools Performance recording, with
or without `?diag=1`. The report covers the first game load of the page only.

### From DevTools and Chrome

- **Network panel** (bottom status bar), for the cold and the warm load:
  requests, transferred, resources, Finish.
- **Chrome Task Manager** (Chrome menu → More tools → Task Manager; enable the
  "GPU memory" and "JavaScript memory" columns): the tab's Memory footprint, GPU
  memory and JavaScript memory.
- **Heap snapshots:** the total size of snapshots 1 and 2, and, in snapshot 2's
  Comparison view against snapshot 1, the three constructors with the largest
  positive size delta.
- **Lighthouse:** Performance score, First Contentful Paint, Largest Contentful
  Paint, Total Blocking Time.

## Baseline

### Static files (recorded)

Production (`https://www.eurorailsgame.com`, build of 2026-12-18), measured on
2026-12-21 with `curl`, sending Chrome's `Accept-Encoding`. "Network" is the
compressed size sent; "Uncompressed" is the size the browser parses or decodes.

**Scripts needed to start a game**

| File | Network (bytes) | Uncompressed (bytes) |
| --- | ---: | ---: |
| `vendors-…css-loader…` (entry) | 1,771,915 | 7,641,410 |
| `main` (entry) | 343,100 | 1,714,886 |
| `src_client_game_StandaloneGame_tsx` | 4,691 | 11,120 |
| `phaser` | 3,621,146 | 21,658,565 |
| `vendors-…phaser3-rex-plugins…` | 1,667,229 | 10,848,281 |
| `src_client_components_CameraController_ts-…` | 121,117 | 483,487 |
| `src_client_game_index_ts` | 724,953 | 2,895,035 |
| **Total (7 files)** | **8,254,151 (7.87 MB)** | **45,252,784 (43.16 MB)** |

- The build is a webpack development build: every file opens with the
  "eval-source-map devtool has been used" warning and is not minified.
- Loaded later, on demand: `SettingsScene` 30,246 / 117,047 and `WinnerScene`
  8,224 / 26,286.

**Art loaded by `GameScene.preload`**

| Group | Files | Network (bytes) | Size each (px) | Estimated texture memory |
| --- | ---: | ---: | --- | ---: |
| `map.png` | 1 | 2,116,887 | 5290 x 4109 | 82.9 MB |
| Train cards (`freight.png` etc.) | 4 | 12,789,905 | 1024 x 1536 | 24.0 MB |
| `demand.png` | 1 | 1,781,736 | 1024 x 1536 | 6.0 MB |
| `train_12_<colour>.png` | 6 | 3,446,327 | about 693 x 606 | 9.6 MB |
| `crayon_<colour>.png` | 6 | 1,582,969 | about 192 x 779 | 3.4 MB |
| `train_<colour>.png` | 6 | 946,049 | about 260 x 423 | 2.5 MB |
| Loads reference pages | 2 | 938,247 | about 556 x 1494 | 6.4 MB |
| **PNG total** | **26** | **23,602,120 (22.51 MB)** | | **134.9 MB** |
| Load SVGs (29 files, each requested twice) | 29 | 36,752 | rasterised at 2 sizes | from the `?diag=1` report |
| `ferry-port.svg` | 1 | 878 | | from the `?diag=1` report |

- PNG files are sent as they are, with no transfer compression.
- `map.png` is wider and taller than the 4096 px some devices accept.
- The five map layers generated at start (`ferry-connections`, `city-areas`,
  `land-points`, `mountain-points`, `hill-points`) are not files; their sizes
  come from the `?diag=1` report.

**Totals and caching**

| Measure | Value |
| --- | ---: |
| Static download to start a game, first visit | 31,894,526 bytes (30.4 MB) |
| Same, uncompressed | 68,928,839 bytes (65.7 MB) |
| `cache-control` on every file, hashed scripts included | `public, max-age=0` |

With `max-age=0`, a repeat visit sends a conditional request for every file and
gets `304 Not Modified` back (checked on `map.png`), so nothing is downloaded
again but nothing loads without a round trip either. The totals leave out API
calls and web fonts.

### In-browser numbers (partly recorded)

Recorded on 2026-12-21 from the PR #408 deploy (commit `f7443c79`, the same
development bundle production serves): Chrome 153 on macOS, 1512 x 828 window,
a new 2-player game with one bot and no track built, one warm load with
`?diag=1`.

The cold-load network numbers come from a HAR file saved from production on
the same day (Chrome, cache disabled, one game load).

The empty cells still need a run by hand: cold-load timings from the `?diag=1`
report, Chrome Task Manager, heap snapshots and Lighthouse. Record them from a
build without #396 and #397, which change what is being measured.

| Measure | Cold load | Warm load |
| --- | ---: | ---: |
| Network: requests | 105 | 102 |
| Network: transferred | 31,991,289 bytes (30.5 MB) | 30,600 bytes |
| Network: resources | 69,032,903 bytes (65.8 MB) | |
| Network: Finish | 9.2 s | |
| `chunkLoadMs` | | 106 |
| `preloadMs` | | 448 |
| `createMs` | | 1,945 |
| `totalMs` | | 2,628 |

Cold load by type (requests, transferred, uncompressed):

| Type | Requests | Transferred (bytes) | Uncompressed (bytes) |
| --- | ---: | ---: | ---: |
| Scripts | 7 | 8,259,670 | 45,252,784 |
| PNG (26 art files, favicon twice) | 28 | 23,643,464 | 23,610,896 |
| SVG (29 load icons twice, ferry port) | 59 | 81,571 | 143,780 |
| API calls | 9 | 5,770 | 24,257 |
| Page and websocket | 2 | 814 | 1,186 |

Cold-load timeline, seconds after navigation start:

| Time | Event |
| ---: | --- |
| 0.6 | Page loaded (`DOMContentLoaded` 0.61, `load` 0.62) |
| 0.75 – 1.06 | Game scripts downloaded |
| 1.97 – 2.88 | Art downloaded |
| 3.0 | Websocket opened |
| 7.1 – 7.5 | Tracks, load state, active effects and chat fetched |
| 9.2 | Last request finished |

Nothing was requested between 3.0 s and 7.1 s. On the PR #408 deploy the same
stretch of `GameScene.create` took under 2 s, so that wait is worth a second
measurement before it is treated as typical.

On the warm load every file was revalidated: 102 requests that each returned
headers only. `perf.resources.fromCache` counts files served with no request at
all, so it read 0.

| Measure | After load | After 20 turns |
| --- | ---: | ---: |
| Task Manager: Memory footprint | 840 MB | about 840 MB |
| Task Manager: GPU memory (tab row) | 32.2 MB | about 58 MB |
| Task Manager: JavaScript memory | | |
| Heap snapshot size | 463 MB (7,836,112 objects) | 463 MB (7,865,947 objects) |
| `perf.loadTimings`: heapMB | 583 | |
| `perf.textureTotal`: count | 191 | |
| `perf.textureTotal`: totalMB | 159.9 | |

Notes on the memory readings (taken by hand on 2026-12-21, on production):

- Memory footprint was read with DevTools closed, 30 seconds after a reload.
  With DevTools open and a heap snapshot just taken, the same tab read 2.2 GB,
  so always close DevTools first.
- Neither the footprint nor the heap grew over 20 turns: the heap gained about
  30,000 objects (0.4%) and no measurable size.
- The tab row's GPU memory is far below the texture estimate (159.9 MB) because
  the textures are held by the GPU Process row, not the tab's. Compare that row
  with the game tab open and closed for the real figure; this is not yet
  recorded.
- The saved heap snapshot was over 800 MB. The totals shown in DevTools are
  enough; there is no need to save the file.

Texture memory at the first frame, by group (`oversized`: `world-map`):

| Textures | Count | Size each (px) | Estimated memory |
| --- | ---: | --- | ---: |
| `world-map` | 1 | 5290 x 4109 | 82.9 MB |
| `train_card_*` | 4 | 1024 x 1536 | 24.0 MB |
| Generated map layers (`city-areas`, `ferry-connections`, `hill-points`, `land-points`, `mountain-points`) | 5 | 1512 x 828 | 24.0 MB |
| `train_12_*` | 6 | about 695 x 608 | 9.6 MB |
| `loads-reference-page-*` | 2 | about 573 x 1507 | 6.3 MB |
| `demand-template` | 1 | 1024 x 1536 | 6.0 MB |
| `crayon_*` | 6 | about 192 x 779 | 3.4 MB |
| `train_*` | 6 | about 263 x 422 | 2.5 MB |
| `loadtoken-*` | 29 | 102 x 102 | 1.2 MB |
| `load-*` and `ferry-port` | 30 | 31 x 31, 40 x 40 | 0.1 MB |
| Text objects | the rest | listed as 1 x 1 | 0.4 MB real |

The generated map layers are the size of the browser window, not of the map, so
their memory grows with the window: 4.8 MB each at 1512 x 828.

| Lighthouse (desktop) | Value |
| --- | ---: |
| Performance score | 60 |
| First Contentful Paint | 0.8 s |
| Largest Contentful Paint | 0.8 s |
| Total Blocking Time | 3,840 ms |

Run on production on 2026-12-21, Desktop mode, on the game URL; the report's
screenshots show the game board, so the numbers cover the full game load.

Run details to note with the numbers: date, Chrome version, machine, connection,
and the commit of the build tested.

## Results after each change

### After phase 1 (#396, #397)

Production on 2026-12-21, recorded by hand, cold load.

| Measure | Baseline | After phase 1 |
| --- | ---: | ---: |
| Lighthouse: Performance score | 60 | 60 |
| Lighthouse: First Contentful Paint | 0.8 s | 0.5 s |
| Lighthouse: Largest Contentful Paint | 0.8 s | 0.5 s |
| Lighthouse: Total Blocking Time | 3,840 ms | 7,060 ms |
| Heap snapshot size | 463 MB (7,836,112 objects) | 297 MB (8,003,917 objects) |
| Task Manager: Memory footprint | 840 MB | 853 MB |
| Task Manager: GPU memory (tab row) | 32.2 MB | 62 MB |

The score did not move because blocking time dominates it, and blocking time
comes from work on the main thread during game start, not from download size.
The heap still holds about 8 million objects. Neither is addressed by the art
issues (#398 – #402).

### After #398 (art as WebP at display size)

Measured from the files with `scripts/convertArt.ts`; `map.png` is unchanged.
"Before" is what production served. Stray marks beside the six `train_<colour>`
pawns were also removed from the source PNGs.

| Group | Files | Network before (bytes) | Network after (bytes) | Size after (px) | Texture memory before | after |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| Train cards | 4 | 12,789,905 | 165,050 | 384 x 576 | 24.0 MB | 3.4 MB |
| `demand` | 1 | 1,781,736 | 9,878 | 384 x 576 | 6.0 MB | 0.8 MB |
| `train_12_<colour>` | 6 | 3,446,327 | 27,250 | about 139 x 121 | 9.6 MB | 0.4 MB |
| `crayon_<colour>` | 6 | 1,582,969 | 52,106 | about 77 x 312 | 3.4 MB | 0.5 MB |
| `train_<colour>` | 6 | 946,049 | 46,944 | about 105 x 169 | 2.5 MB | 0.4 MB |
| Loads reference pages | 2 | 938,247 | 310,044 | unchanged | 6.3 MB | 6.3 MB |
| **Total** | **25** | **21,485,233 (20.49 MB)** | **611,272 (0.58 MB)** | | **51.8 MB** | **11.9 MB** |

`?diag=1` report from the PR #411 deploy on 2026-12-21: Chrome 159 on an
Android phone, 411 x 692 window, warm load (92 of 97 resources from cache).
Not comparable line for line with the desktop baseline: the five generated map
layers are window-sized (1.1 MB each here, 4.8 MB each on the baseline window).

| Measure | Baseline (desktop, warm) | PR #411 (phone, warm) |
| --- | ---: | ---: |
| `perf.textureTotal`: count | 191 | 191 |
| `perf.textureTotal`: totalMB | 159.9 | 101.5 |
| of which `world-map` | 82.9 | 82.9 |
| of which the 25 converted files | 51.8 | 11.9 |
| of which generated map layers | 24.0 | 5.4 |
| `chunkLoadMs` | 106 | 142 |
| `preloadMs` | 448 | 462 |
| `createMs` | 1,945 | 590 |
| `totalMs` | 2,628 | 1,401 |
| `perf.loadTimings`: heapMB | 583 | 76 |

Every converted texture loaded at its configured size (cards 384 x 576, pawns
about 105 x 169 and 139 x 121, crayons 77 x 312). `world-map` is now 86% of
the phone's texture memory (#399).

Still to be taken from the PR deploy on desktop: cold-load transferred, Chrome
Task Manager and Lighthouse.

### After #399 (map at 3260 x 2532, WebP)

Design check: the map is drawn 3260 x 2701 px at 1x camera zoom and 6520 x 5401
at the 2x maximum, so the 5290 x 4109 source was already stretched at full
zoom. The art is flat colour with thin lines and no text, and holds up when
enlarged. One smaller image was chosen over tiles: tiles save nothing when the
whole map is in view unless a second, low-detail copy is added as well.

| Measure | Before | After |
| --- | ---: | ---: |
| Size (px) | 5290 x 4109 | 3260 x 2532 |
| Network | 2,116,887 bytes (PNG) | 289,582 bytes (WebP, quality 90) |
| Estimated texture memory | 82.9 MB | 31.5 MB |
| Textures over 4096 px | `world-map` | none |
| Texture pixels per screen pixel at 1x zoom | 1.62 | 1.00 |
| Same at 2x zoom (maximum) | 0.81 | 0.50 |

Placement is unchanged: the map is sized with `setDisplaySize` from
`MAP_BACKGROUND_CALIBRATION`, which does not depend on the texture size.

In-browser numbers from the PR #412 deploy (which also has #398), recorded by
hand on 2026-12-21. The map lined up with mileposts, cities and track on a
phone and looked right.

| Measure | Baseline | After phase 1 | After #398 and #399 |
| --- | ---: | ---: | ---: |
| Lighthouse: Performance score | 60 | 60 | 61 |
| Lighthouse: First Contentful Paint | 0.8 s | 0.5 s | 0.3 s |
| Lighthouse: Largest Contentful Paint | 0.8 s | 0.5 s | 0.3 s |
| Lighthouse: Total Blocking Time | 3,840 ms | 7,060 ms | 6,800 ms |
| Heap snapshot size | 463 MB (7,836,112 objects) | 297 MB (8,003,917 objects) | 296 MB (7,963,689 objects) |
| Task Manager: Memory footprint | 840 MB | 853 MB | 690 MB |
| Task Manager: GPU memory (tab row) | 32.2 MB | 62 MB | 15.8 MB |

The art changes took 163 MB off the tab's memory footprint. Blocking time and
the heap are unchanged, as expected: both come from JavaScript run at game
start, and the 296 MB heap is now the largest part of the footprint.
### After #401 (unused reference pages removed)

The loads panel no longer has image pages (it shows the By Resource, By City
and Cards tabs), so `loads-reference-page-1` and `-2` were loaded at every game
start and never drawn. They are no longer loaded, and the files are removed.

| Measure | Before | After #401 |
| --- | ---: | ---: |
| Art files loaded at game start (WebP, map included) | 26 | 24 |
| Art download | 900,854 bytes | 590,810 bytes (0.56 MB) |
| Estimated texture memory of those files | 43.4 MB | 37.0 MB |

The debug and LLM transcript overlays stay in the game chunk. Both record
events from the start of the game, so loading them on first use would need a
buffer in front of them, to save about 60 KB of source before minification.

### Correction: desktop numbers before this point included a browser extension

Found on 2026-12-21. The desktop Chrome profile used for the runs above had the
Phaser Debugger extension enabled. It injects into every page and builds a
debug panel for each game object, all inside the page's own heap. A heap
snapshot showed its panel library (Tweakpane, which this project does not use)
holding most of the memory.

Production, in a running game, same machine:

| Measure | Extension on | Extension off |
| --- | ---: | ---: |
| Heap snapshot size | 383 MB (10,622,944 objects) | 53.0 MB (449,555 objects) |
| Lighthouse: Performance score | 61 | 98 |
| Lighthouse: First Contentful Paint | 0.3 s | 0.3 s |
| Lighthouse: Largest Contentful Paint | 0.3 s | 0.3 s |
| Lighthouse: Total Blocking Time | 6,800 ms | 0 ms |
| Task Manager: Memory footprint | 690 MB | 284 MB |
| Task Manager: GPU memory (tab row) | 15.8 MB | 52.9 MB |

The "extension on" Lighthouse and Task Manager figures are the ones recorded
after #399. GPU memory has varied between 15.8 MB and 62 MB across runs of
similar builds, so treat single readings of it as rough.

What this means for the tables above:

- **Not valid for the game:** every desktop heap snapshot size, `heapMB`,
  Lighthouse score and Total Blocking Time, in the baseline and in each "after"
  column. The 8-million-object heap and the multi-second blocking time were the
  extension's.
- **Partly valid:** Task Manager memory footprint. The absolute values include
  about 400 MB of extension; the drop from the art changes is real, but there
  is no extension-free "before" figure to measure it against.
- **Valid:** file counts and sizes, texture estimates, and all phone numbers.

The game's tab now uses 284 MB after a cold load, against a baseline reading of
840 MB that included the extension.

### After #402 (unused generated map layers removed)

`MapRenderer` baked five textures at game start (`city-areas`,
`ferry-connections`, `hill-points`, `land-points`, `mountain-points`), each the
size of the game window. Nothing drew them: Phaser's `generateTexture` returns
the Graphics object, not the texture, so the live Graphics objects were what
went on the map. The five calls are removed. The map is drawn exactly as
before.

| Measure | Before | After #402 |
| --- | ---: | ---: |
| Generated map layer textures | 5 | 0 |
| Their estimated memory, desktop (1512 x 828 window) | 24.0 MB | 0 |

On a phone the saving is smaller, since each texture was window-sized. In the
`?diag=1` report those five keys should no longer appear in `perf.textures`.
Not yet checked in a browser.

### Final phone check (production, after #399, #401 and #402)

`?diag=1` report from production on 2026-12-22: Chrome 159 on the same Android
phone, 411 x 692 window, warm load (90 of 95 resources from cache).

| Measure | PR #411 (phone, warm) | Production (phone, warm) |
| --- | ---: | ---: |
| `perf.textureTotal`: count | 191 | 184 |
| `perf.textureTotal`: totalMB | 101.5 | 38.3 |
| of which `world-map` | 82.9 | 31.5 |
| of which generated map layers | 5.4 | 0 |
| oversized textures (over 4096 px) | 1 (`world-map`) | 0 |
| `chunkLoadMs` | 142 | 90 |
| `preloadMs` | 462 | 277 |
| `createMs` | 590 | 833 |
| `totalMs` | 1,401 | 1,495 |
| `perf.loadTimings`: heapMB | 76 | 47.7 |

Texture memory on the phone is down 62% from the PR #411 reading. `world-map`
is 3260 x 2532 as configured, the five generated layer keys are gone, and the
two reference pages are gone. Warm start time is about 1.5 s in both runs; the
difference between them is within what one run each can show.

## Changing art

Source PNGs live in `art-src/`; the game loads the WebP files in
`public/assets/`. Sizes are set per group in `src/client/config/artAssets.ts`.

1. Add or replace the PNG in `art-src/` (and list a new file in `artAssets.ts`).
2. Run `npx ts-node scripts/convertArt.ts` (needs `cwebp`: `brew install webp`).
3. Open `art-review/index.html` and compare original against converted.
4. Commit the PNG and the `.webp`.

## Checking static files without a browser

No sign-in is needed to see what a deployed build serves:

```bash
BASE=https://www.eurorailsgame.com
# Script names are in the page; lazy chunk names are in the main script
# (search it for "__webpack_require__.u").
curl -s --compressed "$BASE/" | grep -o '<script[^>]*>'
# Network size, encoding and cache header of one file
curl -s -o /dev/null -D - -H 'Accept-Encoding: gzip, deflate, br, zstd' \
  -w 'network bytes: %{size_download}\n' "$BASE/assets/map.png" \
  | grep -i -E 'content-encoding|cache-control|network bytes'
# Uncompressed size
curl -s -o /dev/null -H 'Accept-Encoding: identity' -w '%{size_download}\n' "$BASE/assets/map.png"
```
