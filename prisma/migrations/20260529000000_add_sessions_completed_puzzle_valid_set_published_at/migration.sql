-- Movie Game — Phase 2 — P2-S4/S5 schema additions
-- Migration: 20260529000000_add_sessions_completed_puzzle_valid_set_published_at
--
-- Adds:
--   sessions.completed  — used by streak computation (P2-S7)
--   puzzles.valid_set   — valid answer titles array, written by write-puzzle-draft (P2-S3)
--   puzzles.published_at — set when admin publishes a puzzle (P2-S4)
--
-- Apply with:
--   npx prisma migrate deploy  (production)
--   npx prisma migrate dev     (development)

ALTER TABLE "sessions"
  ADD COLUMN "completed" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "puzzles"
  ADD COLUMN IF NOT EXISTS "valid_set"    JSONB,
  ADD COLUMN               "published_at" TIMESTAMPTZ;
