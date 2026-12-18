-- Migration: Remember which demands a player has checked on their cards
-- Version: 42
-- Description: The checks are a player's own planning notes. Storing them with the
--              player lets them follow the player between devices. Maps a demand card
--              id to the index (0-2) of the checked demand on it, e.g. {"17": 2}.

ALTER TABLE players ADD COLUMN IF NOT EXISTS demand_marks JSONB NOT NULL DEFAULT '{}'::jsonb;

-- DOWN
-- ALTER TABLE players DROP COLUMN IF EXISTS demand_marks;
