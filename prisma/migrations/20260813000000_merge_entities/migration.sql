-- Recommendation Engine — additive half of the people+shows → entities merge
-- Migration: 20260813000000_merge_entities
--
-- Build Plan Task 9 (Track 2a). ADDITIVE ONLY: this migration creates new
-- objects (one enum, four tables, one partial-unique index, one guard
-- function). It does NOT ALTER, DROP, or otherwise touch any existing table
-- (people, shows, person_shows, puzzles, users, entitlements, sessions remain
-- byte-identical after this runs). The destructive half — additive inserts,
-- puzzles.source_show_id → source_entity_id repoint, and DROP of the legacy
-- tables — is deferred to Build Plan Tasks 12–13.
--
-- Design provenance: 04_design.md §3.1 (target Prisma schema).
-- ADRs executed here: ADR-DSN-01 (content-only source_entity_id guard —
--   function authored now, ATTACHED to puzzles in Task 13 once the column
--   exists; verified alongside Task 13).
--
-- UUID type note (build decision BD-9.1, see 05_build/decisions.md): entities.id
-- and dimensions.id are `uuid` (not text) so the preserved people.id / shows.id
-- values and every downstream FK (entity_cast, entity_dimensions,
-- puzzles.source_entity_id) stay type-compatible with the live @db.Uuid columns.
--
-- Apply with: npx prisma migrate deploy  (production)
--             npx prisma migrate dev     (development)

-- ---------------------------------------------------------------------------
-- Polymorphic entity type. Order of values is stable; adding values later is
-- an append-only ALTER TYPE ... ADD VALUE (never a reorder).
-- ---------------------------------------------------------------------------
CREATE TYPE "EntityType" AS ENUM (
  'person',
  'content',
  'tribe',
  'place',
  'institution',
  'activity',
  'object'
);

-- ---------------------------------------------------------------------------
-- entities — the merged people + shows table (UUIDs preserved on data merge).
-- ---------------------------------------------------------------------------
CREATE TABLE "entities" (
  "id"                      UUID         NOT NULL DEFAULT gen_random_uuid(),
  "entity_type"             "EntityType" NOT NULL,
  "name"                    TEXT         NOT NULL,
  "slug"                    TEXT,
  "imdb_name_id"            TEXT,
  "imdb_title_id"           TEXT,
  "wikipedia_article_title" TEXT,
  "wikipedia_page_url"      TEXT,
  "wikipedia_image_url"     TEXT,
  "content_kind"            TEXT,
  "shown_count"             INTEGER      NOT NULL DEFAULT 0,
  "trial_count"             INTEGER      NOT NULL DEFAULT 0,
  "positive_count"          INTEGER      NOT NULL DEFAULT 0,
  "legacy_cid"              INTEGER,
  "description"             TEXT,
  "needs_review"            BOOLEAN      NOT NULL DEFAULT false,
  "review_reason"           TEXT,
  "source"                  TEXT         NOT NULL,
  "metadata"                JSONB,
  "created_at"              TIMESTAMPTZ  NOT NULL DEFAULT now(),
  "last_updated"            TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT "entities_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "entities_imdb_name_id_key"  ON "entities" ("imdb_name_id");
CREATE UNIQUE INDEX "entities_imdb_title_id_key" ON "entities" ("imdb_title_id");
CREATE UNIQUE INDEX "entities_legacy_cid_key"    ON "entities" ("legacy_cid");

-- Partial unique index: uniqueness enforced only on non-null article titles,
-- mirroring the accepted people_wikipedia_title_idx pattern (migration
-- 20260623000000_create_people). Prisma cannot express a partial index, so it
-- is created here and intentionally not represented in schema.prisma.
CREATE UNIQUE INDEX "entities_wikipedia_title_idx"
  ON "entities" ("wikipedia_article_title")
  WHERE "wikipedia_article_title" IS NOT NULL;

-- ---------------------------------------------------------------------------
-- dimensions — recovered Icebreaker taxonomy, single parent_id tree (ADR-DSN-04).
-- ---------------------------------------------------------------------------
CREATE TABLE "dimensions" (
  "id"                  UUID    NOT NULL DEFAULT gen_random_uuid(),
  "legacy_cid"          INTEGER,
  "name"                TEXT    NOT NULL,
  "description"         TEXT,
  "wikipedia_image_url" TEXT,
  "parent_id"           UUID,
  "needs_review"        BOOLEAN NOT NULL DEFAULT false,
  "review_reason"       TEXT,
  CONSTRAINT "dimensions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "dimensions_legacy_cid_key" ON "dimensions" ("legacy_cid");
CREATE UNIQUE INDEX "dimensions_name_key"       ON "dimensions" ("name");
CREATE INDEX        "dimensions_parent_id_idx"  ON "dimensions" ("parent_id");

ALTER TABLE "dimensions"
  ADD CONSTRAINT "dimensions_parent_id_fkey"
  FOREIGN KEY ("parent_id") REFERENCES "dimensions" ("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- entity_dimensions — entity ↔ dimension tags (preserves legacy_rel_type).
-- ---------------------------------------------------------------------------
CREATE TABLE "entity_dimensions" (
  "entity_id"       UUID NOT NULL,
  "dimension_id"    UUID NOT NULL,
  "legacy_rel_type" TEXT NOT NULL,
  CONSTRAINT "entity_dimensions_pkey" PRIMARY KEY ("entity_id", "dimension_id")
);

ALTER TABLE "entity_dimensions"
  ADD CONSTRAINT "entity_dimensions_entity_id_fkey"
  FOREIGN KEY ("entity_id") REFERENCES "entities" ("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "entity_dimensions"
  ADD CONSTRAINT "entity_dimensions_dimension_id_fkey"
  FOREIGN KEY ("dimension_id") REFERENCES "dimensions" ("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- entity_cast — migrated from person_shows (person entity ↔ content entity).
-- ---------------------------------------------------------------------------
CREATE TABLE "entity_cast" (
  "person_entity_id"  UUID NOT NULL,
  "content_entity_id" UUID NOT NULL,
  "sort_order"        INTEGER,
  CONSTRAINT "entity_cast_pkey" PRIMARY KEY ("person_entity_id", "content_entity_id")
);

CREATE INDEX "entity_cast_content_entity_id_sort_order_idx"
  ON "entity_cast" ("content_entity_id", "sort_order");

ALTER TABLE "entity_cast"
  ADD CONSTRAINT "entity_cast_person_entity_id_fkey"
  FOREIGN KEY ("person_entity_id") REFERENCES "entities" ("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "entity_cast"
  ADD CONSTRAINT "entity_cast_content_entity_id_fkey"
  FOREIGN KEY ("content_entity_id") REFERENCES "entities" ("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- ADR-DSN-01 — content-only source_entity_id guard.
--
-- Authored here (additive: CREATE FUNCTION touches no table). The BEFORE
-- INSERT/UPDATE trigger that uses it is ATTACHED to puzzles in Task 13, after
-- puzzles.source_show_id is repointed to source_entity_id. The function reads
-- NEW.source_entity_id, so it resolves against any table that carries that
-- column. Rejects a NULL-less id that is missing or whose entity_type is not
-- 'content'. Fallback per ADR-DSN-01: application-level validation if the
-- trigger complicates `migrate`.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION "enforce_source_entity_is_content"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  et "EntityType";
BEGIN
  IF NEW."source_entity_id" IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT "entity_type" INTO et
  FROM "entities"
  WHERE "id" = NEW."source_entity_id";

  IF et IS NULL THEN
    RAISE EXCEPTION
      'source_entity_id % does not reference an existing entity', NEW."source_entity_id"
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF et <> 'content' THEN
    RAISE EXCEPTION
      'source_entity_id % must reference a content entity (got entity_type=%)',
      NEW."source_entity_id", et
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
