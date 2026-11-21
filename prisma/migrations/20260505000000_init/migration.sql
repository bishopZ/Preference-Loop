-- Movie Game — Phase 2 initial schema
-- Migration: 20260505000000_init
-- Generated from prisma/schema.prisma (P2-S1)
--
-- Apply with: npx prisma migrate deploy  (production)
--             npx prisma migrate dev     (development)

-- ─── Core puzzle record ───────────────────────────────────────────────────────

CREATE TABLE "puzzles" (
    "id"          UUID         NOT NULL DEFAULT gen_random_uuid(),
    "date"        DATE         NOT NULL,
    "title"       TEXT         NOT NULL,
    "youtube_id"  TEXT         NOT NULL,
    "status"      TEXT         NOT NULL,  -- draft | scheduled | live | archived
    "cast_json"   JSONB,
    "valid_set"   JSONB,
    "calibration" JSONB,
    "created_at"  TIMESTAMPTZ  NOT NULL DEFAULT now(),

    CONSTRAINT "puzzles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "puzzles_date_key" ON "puzzles"("date");

-- ─── User (email-only) ────────────────────────────────────────────────────────

CREATE TABLE "users" (
    "id"         UUID        NOT NULL DEFAULT gen_random_uuid(),
    "email"      TEXT        NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- ─── Purchase entitlements ────────────────────────────────────────────────────

CREATE TABLE "entitlements" (
    "id"                UUID        NOT NULL DEFAULT gen_random_uuid(),
    "user_id"           UUID        NOT NULL,
    "sku"               TEXT        NOT NULL,  -- one_day_pass | monthly_unlimited | lifetime_archive
    "stripe_session_id" TEXT,
    "valid_from"        TIMESTAMPTZ,
    "valid_until"       TIMESTAMPTZ,           -- NULL = lifetime
    "created_at"        TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "entitlements_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "entitlements"
    ADD CONSTRAINT "entitlements_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Session-level play state ─────────────────────────────────────────────────

CREATE TABLE "sessions" (
    "id"          UUID        NOT NULL DEFAULT gen_random_uuid(),
    "puzzle_id"   UUID        NOT NULL,
    "user_id"     UUID,                        -- NULL = anonymous free round
    "answers"     JSONB       NOT NULL DEFAULT '[]',
    "score"       INTEGER     NOT NULL DEFAULT 0,
    "rounds_used" INTEGER     NOT NULL DEFAULT 0,
    "created_at"  TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "sessions"
    ADD CONSTRAINT "sessions_puzzle_id_fkey"
    FOREIGN KEY ("puzzle_id") REFERENCES "puzzles"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "sessions"
    ADD CONSTRAINT "sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
