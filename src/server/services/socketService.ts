// services/socketService.ts
import { Server as SocketIOServer, Socket } from 'socket.io';
import type { Server as HTTPServer } from 'http';
import type { FullGameState, GameState } from '../../shared/types/GameTypes';
import type { ActiveEffect, EventCard, PerPlayerEffect } from '../../shared/types/EventCard';
import { AuthService } from './authService';
import { db } from '../db';
import { GameService } from './gameService';
import { ChatService } from './chatService';
import { rateLimitService } from './rateLimitService';
import { gameChatLimitService } from './gameChatLimitService';
import { moderationService } from './moderationService';
import { onTurnChange as triggerBotTurn, onHumanReconnect } from './ai/BotTurnTrigger';
import { WhisperService } from './ai/WhisperService';
import type { WhisperSubmitPayload } from '../../shared/types/WhisperTypes';
import { ActiveEffectManager } from './ActiveEffectManager';
import { PlayerService } from './playerService';
import { TurnGuardError } from './turnGuard';
import { isUuid } from '../utils/uuid';
import { isOriginAllowed } from '../utils/corsOrigins';

const activeEffectManagerInstance = new ActiveEffectManager();

let io: SocketIOServer | null = null;
let presenceSweepInterval: NodeJS.Timeout | null = null;

const PRESENCE_HEARTBEAT_MS = 60_000;
const PRESENCE_STALE_INTERVAL = '5 minutes';
const AUTO_RUN_DELAY_MS = 2000;

// ====== AUTO-RUN STATE ======
// In-memory map: gameId → set of playerIds with auto-run enabled
const autoRunPlayers: Map<string, Set<string>> = new Map();

export function isAutoRunEnabled(gameId: string, playerId: string): boolean {
  return autoRunPlayers.get(gameId)?.has(playerId) ?? false;
}

export function toggleAutoRun(gameId: string, playerId: string): boolean {
  let players = autoRunPlayers.get(gameId);
  if (!players) {
    players = new Set();
    autoRunPlayers.set(gameId, players);
  }
  if (players.has(playerId)) {
    players.delete(playerId);
    if (players.size === 0) autoRunPlayers.delete(gameId);
    return false;
  } else {
    players.add(playerId);
    return true;
  }
}

export function clearAutoRun(gameId: string): void {
  autoRunPlayers.delete(gameId);
}

/**
 * Create deterministic DM room ID (both users join same room)
 * Sort user IDs alphabetically for consistency
 */
function createDMRoomId(userId1: string, userId2: string, gameId: string): string {
  const sorted = [userId1, userId2].sort();
  return `game:${gameId}:dm:${sorted[0]}:${sorted[1]}`;
}

/**
 * Gate for joining a game or lobby room. Emits `error` and returns null unless
 * the socket is authenticated and its user is a non-deleted player in the game.
 * Returns the verified userId on success.
 */
async function verifyMembership(
  socket: Socket,
  gameId: string,
  userId: string | null,
): Promise<string | null> {
  if (!userId) {
    socket.emit('error', { code: 'UNAUTHORIZED', message: 'Authentication required to join game' });
    return null;
  }
  try {
    if (!isUuid(gameId) || !(await PlayerService.isUserPlayerInGame(gameId, userId))) {
      socket.emit('error', { code: 'FORBIDDEN', message: 'You are not a player in this game' });
      return null;
    }
  } catch (err) {
    console.error(`[socketService] Membership check failed for game ${gameId}:`, err);
    socket.emit('error', { code: 'FORBIDDEN', message: 'You are not a player in this game' });
    return null;
  }
  return userId;
}

async function nextServerSeq(gameId: string): Promise<number> {
  const result = await db.query(
    `UPDATE games
     SET server_seq = server_seq + 1
     WHERE id = $1
     RETURNING server_seq`,
    [gameId]
  );

  if (result.rows.length === 0) {
    throw new Error('GAME_NOT_FOUND');
  }

  const raw = result.rows[0]?.server_seq;
  const serverSeq = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(serverSeq)) {
    throw new Error('INVALID_SERVER_SEQ');
  }
  return serverSeq;
}

async function getCurrentServerSeq(gameId: string): Promise<number> {
  const result = await db.query(
    `SELECT server_seq
     FROM games
     WHERE id = $1`,
    [gameId]
  );
  if (result.rows.length === 0) {
    throw new Error('GAME_NOT_FOUND');
  }
  const raw = result.rows[0]?.server_seq;
  const serverSeq = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(serverSeq)) {
    throw new Error('INVALID_SERVER_SEQ');
  }
  return serverSeq;
}

/**
 * Initialize Socket.IO server
 */
export function initializeSocketIO(server: HTTPServer): SocketIOServer {
  if (io) {
    return io;
  }

  io = new SocketIOServer(server, {
    cors: {
      origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
      methods: ['GET', 'POST'],
      credentials: true,
    },
    // CORS headers don't apply to the websocket upgrade, so check Origin
    // explicitly; this hook runs for both polling requests and upgrades.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      console.warn(`Socket.IO blocked origin: ${origin}`);
      return callback('Origin not allowed', false);
    },
    transports: ['websocket'],
  });

  // Socket auth: attach userId from JWT (best-effort)
  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth as any)?.token
        || (typeof socket.handshake.headers.authorization === 'string'
          ? socket.handshake.headers.authorization.split(' ')[1]
          : undefined);

      if (!token) {
        // Allow connection but without presence tracking
        (socket.data as any).userId = null;
        return next();
      }

      const payload = AuthService.verifyToken(token);
      if (!payload) {
        return next(new Error('UNAUTHORIZED'));
      }

      (socket.data as any).userId = payload.userId;
      (socket.data as any).joinedGameIds = new Set<string>();
      return next();
    } catch (err) {
      return next(err as Error);
    }
  });

  // Global sweep: mark stale players offline after 5 minutes without heartbeat
  if (!presenceSweepInterval) {
    presenceSweepInterval = setInterval(async () => {
      try {
        await db.query(
          `UPDATE players
           SET is_online = false
           WHERE is_online = true
             AND last_seen_at < NOW() - $1::interval`,
          [PRESENCE_STALE_INTERVAL]
        );
      } catch (err) {
        console.error('Presence sweep failed:', err);
      }
    }, PRESENCE_HEARTBEAT_MS);
    // Allow Node process (and Jest) to exit naturally
    presenceSweepInterval.unref?.();
  }

  // Handle socket connections
  io.on('connection', (socket: Socket) => {
    const userId: string | null = (socket.data as any).userId ?? null;
    const joinedGameIds: Set<string> = (socket.data as any).joinedGameIds ?? new Set<string>();

    // Heartbeat while connected: update last_seen_at for joined games
    const heartbeatInterval = setInterval(async () => {
      if (!userId || joinedGameIds.size === 0) return;
      const gameIds = Array.from(joinedGameIds);
      try {
        await db.query(
          `UPDATE players
           SET is_online = true,
               last_seen_at = NOW()
           WHERE user_id = $1
             AND game_id = ANY($2::uuid[])`,
          [userId, gameIds]
        );
      } catch (err) {
        // Do not crash the process on heartbeat failures
        console.error('Presence heartbeat update failed:', err);
      }
    }, PRESENCE_HEARTBEAT_MS);
    // Allow Node process (and Jest) to exit naturally
    heartbeatInterval.unref?.();

    // Handle disconnection
    socket.on('disconnect', () => {
      clearInterval(heartbeatInterval);

      // Clean up auto-run state for this user across all joined games
      if (userId) {
        for (const gameId of joinedGameIds) {
          // Look up playerId and remove from auto-run
          db.query(
            'SELECT id FROM players WHERE game_id = $1 AND user_id = $2',
            [gameId, userId],
          )
            .then(result => {
              const playerId = result.rows[0]?.id;
              if (playerId) {
                const players = autoRunPlayers.get(gameId);
                if (players) {
                  players.delete(playerId);
                  if (players.size === 0) autoRunPlayers.delete(gameId);
                }
              }
            })
            .catch(err => {
              console.error('[socketService] Auto-run cleanup on disconnect failed:', err);
            });
        }
      }
    });

    // Handle join lobby event
    socket.on('join-lobby', async (data: { gameId: string }) => {
      if (!data || !data.gameId || typeof data.gameId !== 'string' || data.gameId.trim() === '') {
        console.warn(`Invalid gameId from client ${socket.id} for join-lobby`);
        return;
      }
      const { gameId } = data;
      // lobby-updated carries every player's userId, so only members may listen.
      const memberId = await verifyMembership(socket, gameId, userId);
      if (!memberId) {
        return;
      }
      socket.join(`lobby-${gameId}`);
      joinedGameIds.add(gameId);
      db.query(
        `UPDATE players
         SET is_online = true,
             last_seen_at = NOW()
         WHERE game_id = $1 AND user_id = $2`,
        [gameId, memberId]
      ).catch((err) => console.error('Failed to set presence on join-lobby:', err));
      // Note: We don't emit lobby-updated here because the LobbyService
      // handles emitting proper events with player data when players actually join/leave
    });

    // Handle leave lobby event
    socket.on('leave-lobby', (data: { gameId: string }) => {
      if (!data || !data.gameId || typeof data.gameId !== 'string' || data.gameId.trim() === '') {
        console.warn(`Invalid gameId from client ${socket.id} for leave-lobby`);
        return;
      }
      const { gameId } = data;
      socket.leave(`lobby-${gameId}`);
      // Do not mark offline here; rely on heartbeat + 5-minute staleness sweep
      joinedGameIds.delete(gameId);
      // Note: We don't emit lobby-updated here because the LobbyService
      // handles emitting proper events with player data when players actually join/leave
    });

    // Handle other existing game events (preserve existing functionality)
    socket.on('join', (data: { gameId: string }) => {
      if (!data || !data.gameId || typeof data.gameId !== 'string' || data.gameId.trim() === '') {
        console.warn(`Invalid gameId from client ${socket.id} for join`);
        return;
      }
      const gameId = data.gameId;

      (async () => {
        // Membership is checked BEFORE joining the room: the room receives every
        // state:patch / turn:change / track:updated broadcast for the game.
        const memberId = await verifyMembership(socket, gameId, userId);
        if (!memberId) {
          return;
        }

        // Join before snapshotting state so no broadcast falls between the
        // snapshot's serverSeq and room membership.
        socket.join(gameId);
        socket.join(userInGameRoom(gameId, memberId));
        joinedGameIds.add(gameId);
        db.query(
          `UPDATE players
           SET is_online = true,
               last_seen_at = NOW()
           WHERE game_id = $1 AND user_id = $2`,
          [gameId, memberId]
        ).catch((err) => console.error('Failed to set presence on join:', err));

        // Dequeue any pending bot turns now that a human has joined the game room
        onHumanReconnect(gameId).catch((err) => {
          console.error(`[socketService] onHumanReconnect error for game ${gameId}:`, err);
        });

        try {
          const gameState = await GameService.getGame(gameId, memberId);
          if (!gameState) {
            socket.emit('error', { code: 'GAME_NOT_FOUND', message: 'Game not found' });
            return;
          }

          const serverSeq = await getCurrentServerSeq(gameId);

          // Fetch active event card effects for reconnection state restoration (SP-4 / AC18).
          // If this fails, still emit state:init without activeEffects so the client can proceed.
          let activeEffects: ActiveEffect[] = [];
          try {
            activeEffects = await activeEffectManagerInstance.getActiveEffects(gameId);
          } catch (effectErr) {
            console.error(`[socketService] Failed to fetch activeEffects for state:init gameId=${gameId}:`, effectErr);
          }

          // Serialize Set fields to arrays for JSON-safe socket transport.
          const serializableEffects = activeEffects.map(e => ({
            ...e,
            affectedZone: Array.from(e.affectedZone),
          }));

          socket.emit('state:init', { gameState, serverSeq, activeEffects: serializableEffects });
        } catch (err) {
          console.error('Failed to emit state:init on join:', err);
          socket.emit('error', { code: 'STATE_INIT_FAILED', message: 'Failed to initialize game state' });
        }
      })();
    });

    // ====== CHAT EVENTS ======

    /**
     * Join game chat rooms
     */
    socket.on('join-game-chat', async (data: { gameId: string; userId: string }) => {
      if (!data || !data.gameId || !data.userId) {
        console.warn(`Invalid join-game-chat data from client ${socket.id}`);
        return;
      }

      const { gameId, userId: requestUserId } = data;

      // Verify user is authenticated and matches request
      if (!userId || userId !== requestUserId) {
        socket.emit('chat-error', {
          error: 'UNAUTHORIZED',
          message: 'Authentication required',
        });
        return;
      }

      try {
        // SECURITY: Verify user is a member of the game before joining chat
        const validation = await ChatService.validateChatPermissions(
          userId,
          'game',
          gameId,
          gameId
        );

        if (!validation.valid) {
          socket.emit('chat-error', {
            error: validation.error || 'UNAUTHORIZED',
            message: validation.details || 'You must be in the game to access chat',
          });
          return;
        }

        // Join game chat room
        socket.join(`game:${gameId}:chat`);
        
        // Get all players in game to set up DM rooms
        const players = await ChatService.getGamePlayers(gameId);
        
        // Join DM room with each other player
        for (const player of players) {
          if (player.userId !== userId) {
            const dmRoom = createDMRoomId(userId, player.userId, gameId);
            socket.join(dmRoom);
          }
        }

        socket.emit('chat-joined', { gameId });
      } catch (error) {
        console.error('[Chat] Error joining game chat:', error);
        socket.emit('chat-error', {
          error: 'JOIN_FAILED',
          message: 'Failed to join chat',
        });
      }
    });

    /**
     * Send chat message
     */
    socket.on('send-chat-message', async (data: {
      tempId: string;
      gameId: string;
      recipientType: 'game' | 'player';
      recipientId: string;
      messageText: string;
    }) => {
      if (!data || !data.gameId || !data.recipientType || !data.messageText) {
        console.warn(`Invalid send-chat-message data from client ${socket.id}`);
        return;
      }

      const { tempId, gameId, recipientType, recipientId, messageText } = data;

      // Verify user is authenticated
      if (!userId) {
        socket.emit('message-error', {
          tempId,
          error: 'not_verified',
          message: 'Authentication required',
        });
        return;
      }

      try {
        // Validate message length (500 Unicode characters)
        if (messageText.length > 500) {
          socket.emit('message-error', {
            tempId,
            error: 'message_too_long',
            message: 'Message cannot exceed 500 characters',
          });
          return;
        }

        // Trim message
        const trimmedMessage = messageText.trim();
        if (trimmedMessage.length === 0) {
          socket.emit('message-error', {
            tempId,
            error: 'empty_message',
            message: 'Message cannot be empty',
          });
          return;
        }

        // 1. Validate chat permissions
        const validation = await ChatService.validateChatPermissions(
          userId,
          recipientType,
          recipientId,
          gameId
        );

        if (!validation.valid) {
          socket.emit('message-error', {
            tempId,
            error: validation.error,
            message: validation.details || 'Permission denied',
          });
          return;
        }

        // 2. Check rate limit
        const rateCheck = await rateLimitService.checkUserLimit(userId, gameId);
        if (!rateCheck.allowed) {
          socket.emit('message-error', {
            tempId,
            error: 'rate_limited',
            message: `You are sending messages too quickly. Please wait ${rateCheck.retryAfter} seconds.`,
            retryAfter: rateCheck.retryAfter,
          });
          return;
        }

        // 3. Check game limit
        const gameLimitOk = await gameChatLimitService.checkGameLimit(gameId);
        if (!gameLimitOk) {
          socket.emit('message-error', {
            tempId,
            error: 'game_limit_reached',
            message: 'This game has reached its message limit (1000). Chat is now disabled.',
          });
          return;
        }

        // 4. Run content moderation
        if (moderationService.isReady()) {
          const moderationResult = await moderationService.checkMessage(trimmedMessage);

          if (!moderationResult.isAppropriate) {
            console.log(`[Chat] Message rejected by moderation for user ${userId}`);
            socket.emit('message-error', {
              tempId,
              error: 'inappropriate_content',
              message: 'Your message was flagged by our content moderation system. Please revise and try again.',
            });
            return;
          }
        } else {
          console.log('[Chat] Moderation service not ready, skipping moderation check');
        }

        // 5. Store message
        const messageId = await ChatService.storeMessage({
          gameId,
          senderUserId: userId,
          recipientType,
          recipientId,
          messageText: trimmedMessage,
        });

        // 6. Update rate limit and game count
        await rateLimitService.recordMessage(userId, gameId);
        await gameChatLimitService.incrementGameCount(gameId);

        // 7. Get sender username
        const senderUsername = await ChatService.getSenderUsername(userId);

        // 8. Emit confirmation to sender
        socket.emit('message-sent', {
          tempId,
          messageId,
          timestamp: new Date().toISOString(),
        });

        // 9. Broadcast to recipients (include gameId for client routing)
        const messageData = {
          gameId,
          id: messageId,
          senderUserId: userId,
          senderUsername: senderUsername || 'Unknown',
          recipientType,
          recipientId,
          messageText: trimmedMessage,
          createdAt: new Date().toISOString(),
        };

        if (recipientType === 'game') {
          // Emit to sender (so they get their message and can replace optimistic)
          socket.emit('new-chat-message', messageData);
          // Broadcast to other players in game
          socket.to(`game:${gameId}:chat`).emit('new-chat-message', messageData);
        } else {
          // Emit to sender for DM
          socket.emit('new-chat-message', messageData);
          // Send to recipient's DM room
          const dmRoom = createDMRoomId(userId, recipientId, gameId);
          socket.to(dmRoom).emit('new-chat-message', messageData);
        }

      } catch (error) {
        console.error('[Chat] Error sending message:', error);
        socket.emit('message-error', {
          tempId,
          error: 'send_failed',
          message: 'Failed to send message. Please try again.',
        });
      }
    });

    /**
     * Submit whisper advice about a bot's turn
     */
    socket.on('whisper:submit', async (data: WhisperSubmitPayload) => {
      if (!data || !data.gameId || !data.botPlayerId || !data.advice) {
        socket.emit('whisper:error', {
          code: 'VALIDATION_ERROR',
          message: 'Missing required fields: gameId, botPlayerId, advice',
        });
        return;
      }

      if (!userId) {
        socket.emit('whisper:error', {
          code: 'NOT_AUTHENTICATED',
          message: 'Authentication required',
        });
        return;
      }

      const { gameId, botPlayerId, advice } = data;

      try {
        // Validate advice is non-empty
        const trimmedAdvice = advice.trim();
        if (trimmedAdvice.length === 0) {
          socket.emit('whisper:error', {
            code: 'VALIDATION_ERROR',
            message: 'Advice cannot be empty',
          });
          return;
        }

        // Verify human is in the game
        const humanInGame = await db.query(
          'SELECT id FROM players WHERE game_id = $1 AND user_id = $2 AND is_deleted = false',
          [gameId, userId],
        );
        if (humanInGame.rows.length === 0) {
          socket.emit('whisper:error', {
            code: 'NOT_IN_GAME',
            message: 'You are not in this game',
          });
          return;
        }

        // Verify target is a bot player in the same game
        const botPlayer = await db.query(
          'SELECT id FROM players WHERE game_id = $1 AND id = $2 AND is_bot = true AND is_deleted = false',
          [gameId, botPlayerId],
        );
        if (botPlayer.rows.length === 0) {
          socket.emit('whisper:error', {
            code: 'INVALID_BOT',
            message: 'Target player is not a bot in this game',
          });
          return;
        }

        // Record the whisper
        const record = await WhisperService.recordWhisper(
          { ...data, advice: trimmedAdvice },
          userId,
        );

        socket.emit('whisper:recorded', {
          whisperId: record.id,
          turnNumber: record.turnNumber,
          timestamp: record.createdAt,
        });
      } catch (error) {
        console.error('[Whisper] Error recording whisper:', error);
        socket.emit('whisper:error', {
          code: 'PERSISTENCE_ERROR',
          message: 'Failed to record whisper. Please try again.',
        });
      }
    });

    // ====== AUTO-RUN EVENTS ======

    socket.on('autorun:toggle', async (data: { gameId: string }) => {
      if (!data || !data.gameId || typeof data.gameId !== 'string' || data.gameId.trim() === '') {
        console.warn(`Invalid gameId from client ${socket.id} for autorun:toggle`);
        return;
      }
      if (!userId) {
        socket.emit('error', { code: 'UNAUTHORIZED', message: 'Authentication required' });
        return;
      }

      const { gameId } = data;
      try {
        const playerResult = await db.query(
          'SELECT id FROM players WHERE game_id = $1 AND user_id = $2 AND is_deleted = false',
          [gameId, userId],
        );
        if (playerResult.rows.length === 0) {
          socket.emit('error', { code: 'NOT_IN_GAME', message: 'You are not a player in this game' });
          return;
        }
        const playerId: string = playerResult.rows[0].id;
        const enabled = toggleAutoRun(gameId, playerId);
        socket.emit('autorun:status', { enabled });
      } catch (err) {
        console.error('[socketService] autorun:toggle error:', err);
        socket.emit('error', { code: 'AUTORUN_ERROR', message: 'Failed to toggle auto-run' });
      }
    });
  });

  return io;
}

/**
 * Get the Socket.IO server instance
 */
export function getSocketIO(): SocketIOServer | null {
  return io;
}

/**
 * Emit event to all clients in a lobby room
 */
export function emitToLobby(gameId: string, event: string, data: unknown): void {
  if (!io) {
    // In tests we often exercise services without initializing Socket.IO.
    // Avoid spamming console during Jest runs; this is still a useful warning at runtime.
    if (process.env.NODE_ENV !== 'test') {
      console.warn('Socket.IO not initialized, cannot emit to lobby');
    }
    return;
  }
  io.to(`lobby-${gameId}`).emit(event, data);
}

/**
 * Emit lobby updated event with player list
 */
export async function emitLobbyUpdated(
  gameId: string,
  action: 'player-joined' | 'player-left',
  players: any[]
): Promise<void> {
  emitToLobby(gameId, 'lobby-updated', {
    gameId,
    players,
    action,
    timestamp: Date.now(),
  });
}

/**
 * Emit turn change event to all clients in a game room
 */
export function emitTurnChange(gameId: string, currentPlayerIndex: number, currentPlayerId?: string): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit turn change');
    return;
  }
  io.to(gameId).emit('turn:change', {
    currentPlayerIndex,
    currentPlayerId,
    gameId,
    timestamp: Date.now(),
  });

  // Trigger bot turn detection (fire-and-forget)
  if (currentPlayerId) {
    triggerBotTurn(gameId, currentPlayerIndex, currentPlayerId).catch(err => {
      console.error(`[socketService] BotTurnTrigger error for game ${gameId}:`, err);
    });

    // Auto-run: if the current player is a non-bot human with auto-run, advance after delay
    if (isAutoRunEnabled(gameId, currentPlayerId)) {
      const scheduledPlayerId = currentPlayerId;
      db.query('SELECT is_bot FROM players WHERE id = $1', [scheduledPlayerId])
        .then(result => {
          if (!result.rows[0]?.is_bot && isAutoRunEnabled(gameId, scheduledPlayerId)) {
            setTimeout(async () => {
              try {
                if (!isAutoRunEnabled(gameId, scheduledPlayerId)) return;
                // Ends the turn exactly as the player would (#336): settles build
                // cost, counts the turn, advances. The turn guard inside re-checks,
                // under row locks, that it is still this player's turn — the turn
                // may have moved on (manual end-turn, another auto-run timer, bot
                // pipeline in progress), and advancing off a bot mid-pipeline
                // surfaces as "Not your turn" errors.
                await PlayerService.endTurnForPlayer(gameId, scheduledPlayerId);
              } catch (err) {
                // The turn already moved on or the game ended: nothing to do.
                if (err instanceof TurnGuardError) return;
                console.error(`[socketService] Auto-run advance error for game ${gameId}:`, err);
              }
            }, AUTO_RUN_DELAY_MS);
          }
        })
        .catch(err => {
          console.error(`[socketService] Auto-run is_bot check error for game ${gameId}:`, err);
        });
    }
  }
}

/**
 * Emit event to all clients in a game room
 * @param gameId - The game ID
 * @param event - The event name
 * @param data - The data to emit
 */
export function emitToGame(gameId: string, event: string, data: unknown): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit to game');
    return;
  }
  io.to(gameId).emit(event, data);
}

/** Room holding every device one user has the game open on. */
function userInGameRoom(gameId: string, userId: string): string {
  return `game:${gameId}:user:${userId}`;
}

/** Emit an event to one user's own devices in a game, and to nobody else. */
export function emitToUserInGame(gameId: string, userId: string, event: string, data: unknown): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit to user in game');
    return;
  }
  io.to(userInGameRoom(gameId, userId)).emit(event, data);
}

/**
 * Emit a state patch to all clients in a game room
 * Uses standardized format: { patch: Partial<FullGameState>, serverSeq: number }
 * @param gameId - The game ID
 * @param patch - The state patch (only changed data, not full state)
 */
export async function emitStatePatch(gameId: string, patch: Partial<FullGameState>): Promise<void> {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit state patch');
    return;
  }
  const serverSeq = await nextServerSeq(gameId);
  io.to(gameId).emit('state:patch', {
    patch,
    serverSeq,
  });
}

/**
 * Emit victory triggered event to all clients in a game
 */
export function emitVictoryTriggered(
  gameId: string,
  triggerPlayerIndex: number,
  triggerPlayerName: string,
  finalTurnPlayerIndex: number,
  victoryThreshold: number
): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit victory triggered');
    return;
  }
  io.to(gameId).emit('victory:triggered', {
    gameId,
    triggerPlayerIndex,
    triggerPlayerName,
    finalTurnPlayerIndex,
    victoryThreshold,
    timestamp: Date.now(),
  });
}

/**
 * Emit game over event to all clients in a game
 */
export function emitGameOver(
  gameId: string,
  winnerId: string,
  winnerName: string
): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit game over');
    return;
  }
  io.to(gameId).emit('game:over', {
    gameId,
    winnerId,
    winnerName,
    timestamp: Date.now(),
  });
  // Clean up auto-run state for completed game
  clearAutoRun(gameId);
}

/**
 * Emit tie extended event when victory threshold increases to 300M
 */
export function emitTieExtended(
  gameId: string,
  newThreshold: number
): void {
  if (!io) {
    console.warn('Socket.IO not initialized, cannot emit tie extended');
    return;
  }
  io.to(gameId).emit('victory:tie-extended', {
    gameId,
    newThreshold,
    timestamp: Date.now(),
  });
}

// ─── Event Card Broadcasting ──────────────────────────────────────────────────

/** Payload for event:card-drawn — broadcast to all players when an event card is drawn */
export interface EventCardDrawnPayload {
  gameId: string;
  card: EventCard;
  drawingPlayerId: string;
  drawingPlayerName: string;
  affectedZone: string[];
  affectedPlayerIds: string[];
  affectedPlayerNames: string[];
  effectSummary: string;
  duration: 'immediate' | 'persistent';
  timestamp: string;
}

/** Payload for event:effect-applied — broadcast after effect is persisted */
export interface EventEffectAppliedPayload {
  gameId: string;
  cardId: number;
  effects: PerPlayerEffect[];
  timestamp: string;
}

/** Payload for event:effect-expired — broadcast when effect expires at turn end */
export interface EventEffectExpiredPayload {
  gameId: string;
  cardId: number;
  timestamp: string;
}

/**
 * Broadcast to all players in game room when an event card is drawn.
 * Emits after the DB transaction commits (effect is persisted).
 * Socket failures are non-fatal: logged but do not propagate.
 */
export function emitEventCardDrawn(gameId: string, payload: EventCardDrawnPayload): void {
  try {
    emitToGame(gameId, 'event:card-drawn', payload);
  } catch (err) {
    console.error(`[socketService] Failed to emit event:card-drawn for game ${gameId}:`, err);
  }
}

/**
 * Broadcast to all players in game room after an effect is persisted.
 * Emits after the DB transaction commits.
 * Socket failures are non-fatal: logged but do not propagate.
 */
export function emitEventEffectApplied(gameId: string, payload: EventEffectAppliedPayload): void {
  try {
    emitToGame(gameId, 'event:effect-applied', payload);
  } catch (err) {
    console.error(`[socketService] Failed to emit event:effect-applied for game ${gameId}:`, err);
  }
}

/**
 * Broadcast to all players in game room when an effect expires at turn end.
 * Socket failures are non-fatal: logged but do not propagate.
 */
export function emitEventEffectExpired(gameId: string, payload: EventEffectExpiredPayload): void {
  try {
    emitToGame(gameId, 'event:effect-expired', payload);
  } catch (err) {
    console.error(`[socketService] Failed to emit event:effect-expired for game ${gameId}:`, err);
  }
}

/**
 * Send current active effects to a single reconnecting socket.
 * Used in the state:init handler to restore effect state for reconnecting clients.
 * Socket failures are non-fatal: logged but do not propagate.
 */
export function emitActiveEffects(socket: Socket, gameId: string, activeEffects: ActiveEffect[]): void {
  try {
    const serializableEffects = activeEffects.map(e => ({
      ...e,
      affectedZone: Array.from(e.affectedZone),
    }));
    socket.emit('event:active-effects', {
      gameId,
      activeEffects: serializableEffects,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`[socketService] Failed to emit event:active-effects for game ${gameId}:`, err);
  }
}

