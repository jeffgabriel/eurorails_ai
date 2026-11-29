#Intro
This is a test project for building with AI tools. Pretty much everything in this repo was coded by prompting the AI tools, including the rest of this readme. The current result is functional (but very much incomplete) and with little to no attempt to refactor other than what I've asked the AI tools to do.

# Eurorails Digital

A digital implementation of the Eurorails board game using modern web technologies.
## Game Lobby
![](https://drive.google.com/uc?export=view&id=1B1L6vP5cViqNsIGWMTHQ4Obdzga9ejdw)

## Game Setup
![](https://drive.google.com/uc?export=view&id=1-f-HbtPa971tQsdjerum9IHKKQ6catb2)

## Track Drawing
![](https://drive.google.com/uc?export=view&id=13aahnxy0Ov7hlK87-cJIvFCSj3ZRO_Et)

## Manage Load @ City
![](https://drive.google.com/uc?export=view&id=1LLX9KNwIYmOwaUtHTZ_ytHRqi8s_9c46)

## Tech Stack

- **Frontend:**
  - TypeScript
  - Phaser.js
  - HTML5 Canvas
  - Webpack

- **Backend:**
  - Node.js
  - Fastify
  - Socket.IO
  - PostgreSQL

## Prerequisites

- Node.js (v14 or higher)
- PostgreSQL (v12 or higher)
- npm (v6 or higher)

## Setup

1. Clone the repository:
```bash
git clone <repository-url>
cd eurorails_ai
```

2. Install dependencies:
```bash
npm install
```

3. Create a PostgreSQL database:
```bash
createdb eurorails
```

4. Configure environment variables:
- Copy `example.env` to `.env`
- Update the values according to your environment

See the [Environment Configuration](#environment-configuration) section for details on all environment variables.

## Development

Run the development server:
```bash
npm run dev
```

This will start:
- Frontend development server at http://localhost:3000
- Backend server at http://localhost:8080

### Testing on an Android emulator

With `npm run dev` running, test the game in Chrome on an Android Studio emulator:
```bash
npm run dev:android
```

This uses a running emulator or starts the newest virtual device, forwards ports 3000 and 3001 into it so `http://localhost:3000` works there unchanged, and opens the game in the emulator's Chrome. Log in on the emulator as usual.

Leave the command running. Chrome on recent emulator images shows WebGL canvases as black, so the script keeps the game's tabs on Phaser's Canvas renderer for as long as it runs. That makes the emulator good for layout and touch testing, but it is not the WebGL path real phones use.

Options, passed after `--`:
- `--avd <name>`: start a specific virtual device (or set `ANDROID_AVD`)
- `--webgl`: leave WebGL on and exit after setting up the ports
- `--no-open`: do not open Chrome

Requires the Android SDK (`ANDROID_HOME`, or the default Android Studio location).

## Building for Production

Build the application:
```bash
npm run build
```

Start the production server:
```bash
npm start
```

## AI Bot Players

The game supports AI bot opponents that can play alongside human players. Bots follow the same rules as human players and execute their turns automatically on the server.

### Enabling/Disabling Bot AI

Bot turn execution is controlled by the `ENABLE_AI_BOTS` environment variable:

```bash
# Enable bot turns (default)
ENABLE_AI_BOTS=true

# Disable bot turns — bots remain in the game but won't take turns
ENABLE_AI_BOTS=false
```

Add this to your `.env` file. When disabled, bot players still appear in the game but their turns are skipped, which is useful for debugging game state without waiting for bot actions.

### Local Testing with Bots

1. Ensure `ENABLE_AI_BOTS=true` is set in your `.env` file.
2. Start the dev server: `npm run dev`
3. Create a new game in the lobby.
4. Use the "Add Bot" button to add 1–5 bot opponents. Each bot can be configured with a skill level and strategy archetype.
5. Start the game. Bot turns execute automatically after a short delay when it becomes their turn.
6. Toggle the Debug Overlay (backtick `` ` `` key) during gameplay to see real-time game state, socket events, and bot turn activity.

### Troubleshooting

- **Bots aren't taking turns**: Verify `ENABLE_AI_BOTS=true` in `.env` and restart the server.
- **Bot turns seem stuck**: Check the server console for errors. The bot turn system has a built-in guard against double execution — if a turn is already in progress for a game, duplicate triggers are ignored.
- **Debug info**: Use the Debug Overlay (`` ` `` key) to inspect game state, player data, and socket event log during gameplay.

### Environment Configuration

The application supports configuration via environment variables for both development and production deployments.

#### Server-Side Configuration

**CORS Configuration:**
- `CLIENT_URL` - Primary client application URL (used for CORS and Socket.IO)
  - In development: defaults to `http://localhost:3000` if not set
  - In production: **MUST** be set to your actual client URL (e.g., `https://app.example.com`)
  
- `ALLOWED_ORIGINS` - Comma-separated list of allowed CORS origins (optional, overrides CLIENT_URL if set)
  - Example: `ALLOWED_ORIGINS=https://app.example.com,https://www.example.com`
  - Useful when multiple domains need API access
  - **Security:** Never use wildcard (`*`) in production without proper authentication

**Other Server Variables:**
- `PORT` - Server port (default: `3001`)
- `NODE_ENV` - Environment mode (`development`, `production`, or `test`)
- `JWT_SECRET` - Secret key for signing auth tokens (required; the server will not start without it)
- `ENABLE_AI_BOTS` - Enable AI bot turn execution (default: `true`). Set to `false` to disable.

#### Client-Side Configuration (Build-Time)

These variables are injected at build time via webpack:

- `VITE_API_BASE_URL` - Base URL for API requests from the client
  - In development: `http://localhost:3001` (works with webpack proxy)
  - In production: **MUST** be set to your actual API URL (e.g., `https://api.example.com`)
  
- `VITE_SOCKET_URL` - Socket.IO server URL for real-time connections
  - Should match the API server URL in most cases
  - Example: `https://api.example.com`

- `VITE_DEBUG` - Enable debug logging (`true` or `false`, default: `false`)

**Important:** Client-side environment variables must be set **before building** the application. They cannot be changed after the build without rebuilding.

#### Runtime Configuration (Optional)

For deployments that need to change API URLs without rebuilding, you can inject runtime configuration via `window.__APP_CONFIG__`:

```javascript
// In your HTML or deployment script
window.__APP_CONFIG__ = {
  apiBaseUrl: 'https://api.example.com',
  socketUrl: 'https://api.example.com',
  debugEnabled: false
};
```

The application checks for runtime config first, then falls back to build-time variables, then defaults.

#### Production Deployment Examples

**Single Service (Development):**
```env
CLIENT_URL=http://localhost:3000
VITE_API_BASE_URL=http://localhost:3001
VITE_SOCKET_URL=http://localhost:3001
```

**Separate Services (Production):**
```env
# Server .env
CLIENT_URL=https://app.example.com
ALLOWED_ORIGINS=https://app.example.com,https://www.example.com
PORT=3001

# Client build (set before npm run build)
VITE_API_BASE_URL=https://api.example.com
VITE_SOCKET_URL=https://api.example.com
```

**Security Notes:**
- Always set `CLIENT_URL` or `ALLOWED_ORIGINS` explicitly in production
- Never use wildcard origins (`*`) in production
- Use HTTPS in production
- Set a strong, random `JWT_SECRET` in production
- Review CORS settings before deploying to production

For complete environment variable documentation, see `example.env` in the project root.

## Hidden Features & Power User Tips

These features aren't surfaced in the UI but are available via keyboard shortcuts or direct URLs.

### Debug Overlay (`` ` `` backtick key)

Press the **backtick** key (`` ` ``) during gameplay to toggle the Debug Overlay. This shows:
- Real-time game state (current player, turn phase, cash balances)
- Socket event log (all events sent/received)
- Bot turn activity and LLM decision metadata
- Demand card rankings and route evaluation data

Useful for understanding what the AI bots are "thinking" and diagnosing gameplay issues.

### Completed Game Map Viewer (`/map/:gameId`)

After a game ends, you can view a read-only map of the final board state by navigating to:

```
/map/<gameId>
```

This renders the full game board with all player tracks drawn in their respective colors, along with a player legend. Supports pan and zoom. No login required — URLs are shareable.

### Auto-Run Mode (`F9`)

Press **F9** during gameplay to toggle **Auto-Run mode**. When enabled, bot turns execute continuously without the normal pause between turns. A badge appears on screen indicating auto-run is active. Press F9 again to disable.

This is useful for fast-forwarding through bot-only games or testing AI behavior over many turns.

## Project Structure

```
src/
├── client/              # Frontend code
│   ├── components/      # Game components (MapRenderer, TrackDrawingManager, CameraController, DebugOverlay, etc.)
│   ├── config/          # API and UI configuration
│   ├── game/            # Phaser game entry point and React wrapper
│   ├── lobby/           # React lobby UI (auth, game creation, bot config)
│   ├── mapViewer/       # Read-only completed game map viewer
│   ├── scenes/          # Phaser scenes (GameScene, SetupScene, PlayerHandScene, ChatScene)
│   ├── services/        # Client-side services (TrackService, GameStateService, etc.)
│   └── utils/           # Client utilities
├── server/              # Backend code
│   ├── __tests__/       # Server-side tests
│   ├── db/              # Database connection and migrations
│   ├── middleware/       # Express middleware (auth)
│   ├── routes/          # API routes (game, tracks, lobby, auth, etc.)
│   └── services/        # Business logic
│       └── ai/          # AI bot engine
│           ├── AIStrategyEngine.ts    # Top-level bot turn orchestrator
│           ├── BotTurnTrigger.ts      # Detects when it's a bot's turn and kicks off AI
│           ├── ContextBuilder.ts      # Builds LLM prompt context from game state
│           ├── LLMStrategyBrain.ts    # LLM API calls (Claude/Gemini/GPT)
│           ├── ResponseParser.ts      # Parses structured LLM responses
│           ├── TurnComposer.ts        # Composes complete turn actions from LLM decisions
│           ├── PlanExecutor.ts        # Executes composed turn plans against game state
│           ├── GuardrailEnforcer.ts   # Validates and corrects LLM decisions against game rules
│           ├── TurnValidator.ts       # Post-execution turn validation
│           ├── RouteValidator.ts      # Validates delivery routes are feasible
│           ├── TripPlanner.ts         # Plans multi-stop delivery trips
│           ├── BuildAdvisor.ts        # Recommends track building targets
│           ├── ActionResolver.ts      # Resolves high-level actions to concrete moves
│           ├── NetworkBuildAnalyzer.ts # Analyzes track network for build opportunities
│           ├── SolvencyCheck.ts       # Cash sufficiency validation
│           ├── WorldSnapshotService.ts # Captures game state snapshots for context
│           ├── WhisperService.ts      # Post-turn analysis and advice generation
│           ├── providers/             # LLM provider adapters (Anthropic, Google, OpenAI)
│           ├── prompts/               # System prompt templates
│           └── schemas.ts             # Structured output schemas
└── shared/              # Shared code (client + server)
    ├── config/          # Shared configuration (terrain costs, water crossings)
    ├── constants/       # Game rule constants
    ├── services/        # Shared services (trackBuildCost, cityEntryLimits)
    └── types/           # TypeScript types (GameTypes, TrackTypes, etc.)
```

## License

ISC 
