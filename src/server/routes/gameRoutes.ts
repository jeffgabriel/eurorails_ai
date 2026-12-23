import express from 'express';
import { GameService } from '../services/gameService';
import { VictoryService, VictoryNotFinalTurnError } from '../services/victoryService';
import { TurnGuardError } from '../services/turnGuard';
import { authenticateToken } from '../middleware/authMiddleware';
import { requireGameMembership } from '../middleware/gameMembership';
import { db } from '../db';
import { emitVictoryTriggered, emitGameOver, emitTieExtended, emitStatePatch } from '../services/socketService';
import { ActiveEffectManager } from '../services/ActiveEffectManager';
import { GameSettingsService, GameSettingsError } from '../services/gameSettingsService';
import { GameStatsService } from '../services/gameStatsService';
import { isUuid } from '../utils/uuid';

const router = express.Router();

// Get game state
router.get('/:gameId', authenticateToken, async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;
        
        if (!userId) {
            return res.status(401).json({ 
                error: 'UNAUTHORIZED',
                details: 'Authentication required to view game state' 
            });
        }

        // A malformed id can never name a game; answer like an unknown one
        // instead of letting the uuid cast fail in the query below.
        if (!isUuid(gameId)) {
            return res.status(404).json({
                error: 'GAME_NOT_FOUND',
                details: 'Game not found'
            });
        }

        // Validate game exists and is available (do not depend on lobby flow for this)
        const gameResult = await db.query(
            'SELECT status FROM games WHERE id = $1',
            [gameId]
        );

        if (gameResult.rows.length === 0) {
            return res.status(404).json({
                error: 'GAME_NOT_FOUND',
                details: 'Game not found'
            });
        }

        // A completed game still loads, read-only, for its players: every
        // gameplay action is refused by the turn guard, which only allows
        // 'active' (or 'initialBuild') games. An abandoned game never loads.
        const gameStatus: string = gameResult.rows[0].status;
        if (gameStatus === 'abandoned') {
            return res.status(410).json({
                error: 'GAME_NOT_AVAILABLE',
                details: `Game is ${gameStatus} and cannot be loaded`
            });
        }

        // Validate membership (and not soft-deleted) before returning any state
        const membershipResult = await db.query(
            'SELECT is_deleted FROM players WHERE game_id = $1 AND user_id = $2 LIMIT 1',
            [gameId, userId]
        );

        if (membershipResult.rows.length === 0) {
            return res.status(403).json({
                error: 'FORBIDDEN',
                details: 'You are not a player in this game'
            });
        }

        if (membershipResult.rows[0].is_deleted === true) {
            return res.status(403).json({
                error: 'FORBIDDEN',
                details: 'You no longer have access to this game'
            });
        }
        
        const gameState = await GameService.getGame(gameId, userId);

        return res.status(200).json(gameState);
    } catch (error: any) {
        console.error('Error in /:gameId route:', error);
        return res.status(500).json({ 
            error: 'Server error',
            details: error.message || 'An unexpected error occurred'
        });
    }
});

// Per-player participation stats (cash, track, deliveries, fees). Players of the game only.
router.get('/:gameId/stats', authenticateToken, requireGameMembership('gameId'), async (req, res) => {
    try {
        const stats = await GameStatsService.getGameStats(req.params.gameId);
        if (!stats) {
            return res.status(404).json({
                error: 'GAME_NOT_FOUND',
                details: 'Game not found'
            });
        }
        return res.status(200).json(stats);
    } catch (error: unknown) {
        console.error('Error in /:gameId/stats route:', error);
        return res.status(500).json({
            error: 'SERVER_ERROR',
            details: 'An unexpected error occurred'
        });
    }
});

// Update camera state (per-player)
router.post('/updateCameraState', authenticateToken, async (req, res) => {
    try {
        const { gameId, playerId, cameraState } = req.body;
        const userId = req.user?.id;
        
        if (!userId) {
            return res.status(401).json({ 
                error: 'UNAUTHORIZED',
                details: 'Authentication required to update camera state' 
            });
        }

        if (!gameId || !playerId || !cameraState) {
            return res.status(400).json({ 
                error: 'Validation error',
                details: 'Game ID, player ID, and camera state are required'
            });
        }

        // Validate that player belongs to authenticated user
        const playerCheck = await db.query(
            'SELECT id, user_id FROM players WHERE id = $1 AND game_id = $2',
            [playerId, gameId]
        );
        
        if (playerCheck.rows.length === 0) {
            return res.status(404).json({
                error: 'Not found',
                details: 'Player not found in game'
            });
        }
        
        const player = playerCheck.rows[0];
        if (player.user_id !== userId) {
            return res.status(403).json({
                error: 'Forbidden',
                details: 'Player does not belong to authenticated user'
            });
        }

        await GameService.updatePlayerCameraState(gameId, playerId, cameraState);
        return res.status(200).json({ message: 'Camera state updated successfully' });
    } catch (error: any) {
        console.error('Error in /updateCameraState route:', error);
        return res.status(500).json({
            error: 'Server error',
            details: error.message || 'An unexpected error occurred'
        });
    }
});

// Delete a player from a game (Settings menu). Creator only.
router.delete('/:gameId/players/:playerId', authenticateToken, async (req, res) => {
    try {
        const { gameId, playerId } = req.params;
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                error: 'UNAUTHORIZED',
                details: 'Authentication required'
            });
        }

        if (!isUuid(gameId) || !isUuid(playerId)) {
            return res.status(404).json({
                error: 'Not found',
                details: 'Player not found in game'
            });
        }

        const result = await GameSettingsService.removePlayer(gameId, userId, playerId);

        // No state patch here: other clients still hold the deleted player in their
        // list, so a shifted index alone would point them at the wrong player.
        // They pick up the new list on their next game load.

        return res.status(200).json({
            message: 'Player deleted successfully',
            currentPlayerIndex: result.currentPlayerIndex
        });
    } catch (error: any) {
        if (error instanceof GameSettingsError) {
            return res.status(error.httpStatus).json(error.toResponseBody());
        }
        console.error('Error in DELETE /:gameId/players/:playerId route:', error);
        return res.status(500).json({
            error: 'Server error',
            details: 'Failed to delete player'
        });
    }
});

// End a game (Settings menu). Creator only.
router.post('/:gameId/end', authenticateToken, async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                error: 'UNAUTHORIZED',
                details: 'Authentication required'
            });
        }

        if (!isUuid(gameId)) {
            return res.status(404).json({
                error: 'Not found',
                details: 'Game not found'
            });
        }

        await GameSettingsService.endGame(gameId, userId);

        return res.status(200).json({ message: 'Game ended successfully' });
    } catch (error: any) {
        if (error instanceof GameSettingsError) {
            return res.status(error.httpStatus).json(error.toResponseBody());
        }
        console.error('Error in POST /:gameId/end route:', error);
        return res.status(500).json({
            error: 'Server error',
            details: 'Failed to end game'
        });
    }
});

// Declare victory - called when a player believes they've met win conditions.
// The server identifies the player from the session and checks eligibility
// against persisted money and track; any `playerId` or `connectedCities` in the
// body is ignored.
router.post('/:gameId/declare-victory', authenticateToken, async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                error: 'UNAUTHORIZED',
                details: 'Authentication required'
            });
        }

        if (!isUuid(gameId)) {
            return res.status(404).json({
                error: 'Not found',
                details: 'Game not found'
            });
        }

        const result = await VictoryService.declareVictoryForUser(gameId, userId);

        if (!result.success) {
            return res.status(400).json({
                error: 'VICTORY_INVALID',
                details: result.error
            });
        }

        // Emit victory triggered event to all players
        if (result.victoryState) {
            emitVictoryTriggered(
                gameId,
                result.victoryState.triggerPlayerIndex,
                result.playerName ?? '',
                result.victoryState.finalTurnPlayerIndex,
                result.victoryState.victoryThreshold
            );
        }

        return res.status(200).json({
            success: true,
            victoryState: result.victoryState
        });
    } catch (error: any) {
        if (error instanceof TurnGuardError) {
            return res.status(error.httpStatus).json(error.toResponseBody());
        }
        console.error('Error in /:gameId/declare-victory route:', error);
        return res.status(500).json({
            error: 'SERVER_ERROR',
            details: 'Failed to declare victory'
        });
    }
});

// Resolve victory - called by the final-turn player's client as their turn ends.
// Only that player may resolve, and only during that turn.
router.post('/:gameId/resolve-victory', authenticateToken, async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                error: 'UNAUTHORIZED',
                details: 'Authentication required'
            });
        }

        if (!isUuid(gameId)) {
            return res.status(404).json({
                error: 'Not found',
                details: 'Game not found'
            });
        }

        const result = await VictoryService.resolveVictoryForUser(gameId, userId);

        if (result.gameOver && result.winnerId && result.winnerName) {
            emitGameOver(gameId, result.winnerId, result.winnerName);
        } else if (result.tieExtended && result.newThreshold) {
            emitTieExtended(gameId, result.newThreshold);
        } else if (result.victoryState) {
            // Return the committed reset even if notifying other clients fails.
            try {
                await emitStatePatch(gameId, { victoryState: result.victoryState });
            } catch (broadcastError) {
                console.warn(`Victory reset broadcast failed for game ${gameId}:`, broadcastError);
            }
        }

        return res.status(200).json(result);
    } catch (error: any) {
        if (error instanceof TurnGuardError) {
            return res.status(error.httpStatus).json(error.toResponseBody());
        }
        if (error instanceof VictoryNotFinalTurnError) {
            return res.status(400).json({
                error: 'NOT_FINAL_TURN',
                details: error.message
            });
        }
        console.error('Error in /:gameId/resolve-victory route:', error);
        return res.status(500).json({
            error: 'SERVER_ERROR',
            details: 'Failed to resolve victory'
        });
    }
});

// Get victory state for a game
router.get('/:gameId/victory-state', authenticateToken, requireGameMembership('gameId'), async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;

        if (!userId) {
            return res.status(401).json({
                error: 'UNAUTHORIZED',
                details: 'Authentication required'
            });
        }

        const victoryState = await VictoryService.getVictoryState(gameId);

        return res.status(200).json({
            victoryState: victoryState || {
                triggered: false,
                triggerPlayerIndex: -1,
                victoryThreshold: 250,
                finalTurnPlayerIndex: -1
            }
        });
    } catch (error: any) {
        console.error('Error in /:gameId/victory-state route:', error);
        return res.status(500).json({
            error: 'SERVER_ERROR',
            details: error.message || 'An unexpected error occurred'
        });
    }
});

// Get map data for completed/abandoned games (no auth required)
router.get('/:gameId/map-data', async (req, res) => {
    try {
        const { gameId } = req.params;

        if (!gameId) {
            return res.status(400).json({
                error: 'VALIDATION_ERROR',
                details: 'Game ID is required'
            });
        }

        const gameResult = await db.query(
            'SELECT status FROM games WHERE id = $1',
            [gameId]
        );

        if (gameResult.rows.length === 0) {
            return res.status(404).json({
                error: 'GAME_NOT_FOUND',
                details: 'Game not found'
            });
        }

        const gameStatus: string = gameResult.rows[0].status;
        if (gameStatus !== 'completed' && gameStatus !== 'abandoned') {
            return res.status(403).json({
                error: 'GAME_NOT_AVAILABLE',
                details: 'Map view is only available for completed games'
            });
        }

        const playersResult = await db.query(
            'SELECT id, name, color FROM players WHERE game_id = $1 AND is_deleted = false',
            [gameId]
        );

        return res.status(200).json({
            players: playersResult.rows,
            status: gameStatus
        });
    } catch (error: any) {
        console.error('Error in /:gameId/map-data route:', error);
        return res.status(500).json({
            error: 'SERVER_ERROR',
            details: 'An unexpected error occurred'
        });
    }
});

// Get active event effects for a game
router.get('/:gameId/active-effects', authenticateToken, async (req, res) => {
    try {
        const { gameId } = req.params;
        const userId = req.user?.id;
        if (!gameId) {
            return res.status(400).json({ error: 'VALIDATION_ERROR', details: 'Game ID is required' });
        }
        if (!userId) {
            return res.status(401).json({ error: 'UNAUTHORIZED', details: 'Authentication required' });
        }

        // Verify the user is a player in this game
        const membership = await db.query(
            'SELECT id FROM players WHERE game_id = $1 AND user_id = $2 AND is_deleted = false LIMIT 1',
            [gameId, userId]
        );
        if (membership.rows.length === 0) {
            return res.status(403).json({ error: 'FORBIDDEN', details: 'Not a player in this game' });
        }

        const manager = new ActiveEffectManager();
        const effects = await manager.getActiveEffects(gameId);

        // Serialize Set fields to arrays for JSON transport
        const serialized = effects.map(e => ({
            ...e,
            affectedZone: Array.from(e.affectedZone),
        }));

        return res.status(200).json({ activeEffects: serialized });
    } catch (error: any) {
        console.error('Error fetching active effects:', error);
        return res.status(500).json({ error: 'SERVER_ERROR', details: 'Failed to fetch active effects' });
    }
});

export default router;
