# Performance testing

How to measure game load time and tab memory, and the baseline every PR in the
performance epic (#394) compares against.

Each PR in the epic repeats the steps below and reports its numbers next to the
baseline. In this document 1 MB = 1,048,576 bytes.

## Test setup

Keep these the same for every run, so only the code under test changes.

- **Browser:** desktop Chrome, a new Incognito window with no extensions, window
  maximised. Note the Chrome version and the machine.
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

Texture bytes are an estimate: width x height x 4. They leave out text objects,
which each hold a canvas outside the texture manager, and anything the browser
allocates on top (mipmaps, decoded image copies). Use Chrome Task Manager for
the real total.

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

### In-browser numbers (not yet recorded)

These need a signed-in browser session on a deployed build, and the `?diag=1`
report only exists from this change onward. Record them from the deploy of the
PR that adds this document, or from production once it has merged, and **before
#396 or #397 deploy** — after that, production no longer shows the baseline.

| Measure | Cold load | Warm load |
| --- | ---: | ---: |
| Network: requests | | |
| Network: transferred | | |
| Network: resources | | |
| Network: Finish | | |
| `chunkLoadMs` | | |
| `preloadMs` | | |
| `createMs` | | |
| `totalMs` | | |

| Measure | After load | After 20 turns |
| --- | ---: | ---: |
| Task Manager: Memory footprint | | |
| Task Manager: GPU memory | | |
| Task Manager: JavaScript memory | | |
| Heap snapshot size | | |
| `perf.textureTotal`: count | | |
| `perf.textureTotal`: totalMB | | |

| Lighthouse (desktop) | Value |
| --- | ---: |
| Performance score | |
| First Contentful Paint | |
| Largest Contentful Paint | |
| Total Blocking Time | |

Run details to note with the numbers: date, Chrome version, machine, connection,
and the commit of the build tested.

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
