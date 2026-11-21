-- Recommendation Engine — PSCL schema addition (adopted into Prisma history)
-- Migration: 20260623000000_create_people
--
-- Provenance: converted verbatim from the RE hand-applied file
--   `migrations/001_create_people.sql`, so the Prisma history describes the
--   same live shape that was applied out-of-band against the shared Railway
--   Postgres instance (yamanote.proxy.rlwy.net:10701/railway).
--
-- Idempotent by design: every statement uses ADD COLUMN IF NOT EXISTS /
-- CREATE UNIQUE INDEX IF NOT EXISTS / a guarded UPDATE, so it is a no-op
-- against the live database and correct on a fresh scratch database.
--
-- Apply with: npx prisma migrate deploy  (production)
--             npx prisma migrate dev     (development)

-- Wikipedia identity and enrichment (nullable until populated by signal upsert)
ALTER TABLE "people"
  ADD COLUMN IF NOT EXISTS "wikipedia_article_title" TEXT,
  ADD COLUMN IF NOT EXISTS "wikipedia_page_url" TEXT,
  ADD COLUMN IF NOT EXISTS "wikipedia_image_url" TEXT;

-- Anonymized preference aggregates
ALTER TABLE "people"
  ADD COLUMN IF NOT EXISTS "shown_count" INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "trial_count" INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "positive_count" INT NOT NULL DEFAULT 0;

-- Extension hook and write-path timestamp (distinct from created_at)
ALTER TABLE "people"
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

ALTER TABLE "people"
  ADD COLUMN IF NOT EXISTS "last_updated" TIMESTAMPTZ;

UPDATE "people"
SET "last_updated" = "created_at"
WHERE "last_updated" IS NULL;

ALTER TABLE "people"
  ALTER COLUMN "last_updated" SET DEFAULT now(),
  ALTER COLUMN "last_updated" SET NOT NULL;

-- Partial unique index: enforce uniqueness only on non-null titles.
-- Allows multiple rows with NULL wikipedia_article_title (if title is unknown).
CREATE UNIQUE INDEX IF NOT EXISTS "people_wikipedia_title_idx"
  ON "people" ("wikipedia_article_title")
  WHERE "wikipedia_article_title" IS NOT NULL;
