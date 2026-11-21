-- Recommendation Engine — allow name-only person creates (F-01 / U-01)
-- Migration: 20260623010000_nullable_imdb_slug
--
-- Provenance: converted verbatim from the RE hand-applied file
--   `migrations/002_nullable_imdb_slug.sql`. Legacy pre-PSCL columns
--   imdb_name_id and slug were NOT NULL; admin create treats them as optional,
--   so empty inserts must store NULL rather than 500.
--
-- Ordered after 20260623000000_create_people (mirrors 001 -> 002). Idempotent:
-- DROP NOT NULL is a no-op if the constraint is already absent, so this is
-- safe against the live database and correct on a fresh scratch database.
--
-- Target: the shared Railway Postgres instance
--   (yamanote.proxy.rlwy.net:10701/railway).
--
-- Apply with: npx prisma migrate deploy  (production)
--             npx prisma migrate dev     (development)

ALTER TABLE "people"
  ALTER COLUMN "imdb_name_id" DROP NOT NULL,
  ALTER COLUMN "slug" DROP NOT NULL;
