-- Movie Game — relational people/shows catalog + puzzle links
-- Migration: 20260516120000_add_people_shows_relations

-- ─── People & shows ─────────────────────────────────────────────────────────

CREATE TABLE "people" (
    "id"           UUID        NOT NULL DEFAULT gen_random_uuid(),
    "imdb_name_id" TEXT        NOT NULL,
    "slug"         TEXT        NOT NULL,
    "name"         TEXT        NOT NULL,
    "created_at"   TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "people_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "people_imdb_name_id_key" ON "people"("imdb_name_id");

CREATE TABLE "shows" (
    "id"            UUID        NOT NULL DEFAULT gen_random_uuid(),
    "imdb_title_id" TEXT,
    "canonical"     TEXT        NOT NULL,
    "kind"          TEXT        NOT NULL,
    "created_at"    TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "shows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "shows_imdb_title_id_key" ON "shows"("imdb_title_id");
CREATE UNIQUE INDEX "shows_canonical_kind_key" ON "shows"("canonical", "kind");

CREATE TABLE "person_shows" (
    "person_id" UUID NOT NULL,
    "show_id"   UUID NOT NULL,

    CONSTRAINT "person_shows_pkey" PRIMARY KEY ("person_id", "show_id")
);

ALTER TABLE "person_shows"
    ADD CONSTRAINT "person_shows_person_id_fkey"
    FOREIGN KEY ("person_id") REFERENCES "people"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "person_shows"
    ADD CONSTRAINT "person_shows_show_id_fkey"
    FOREIGN KEY ("show_id") REFERENCES "shows"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Puzzle cast + valid answers ────────────────────────────────────────────

CREATE TABLE "puzzle_cast" (
    "puzzle_id"  UUID NOT NULL,
    "person_id"  UUID NOT NULL,
    "sort_order" INTEGER NOT NULL,

    CONSTRAINT "puzzle_cast_pkey" PRIMARY KEY ("puzzle_id", "person_id")
);

ALTER TABLE "puzzle_cast"
    ADD CONSTRAINT "puzzle_cast_puzzle_id_fkey"
    FOREIGN KEY ("puzzle_id") REFERENCES "puzzles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "puzzle_cast"
    ADD CONSTRAINT "puzzle_cast_person_id_fkey"
    FOREIGN KEY ("person_id") REFERENCES "people"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "puzzle_valid_shows" (
    "puzzle_id" UUID NOT NULL,
    "show_id"   UUID NOT NULL,

    CONSTRAINT "puzzle_valid_shows_pkey" PRIMARY KEY ("puzzle_id", "show_id")
);

ALTER TABLE "puzzle_valid_shows"
    ADD CONSTRAINT "puzzle_valid_shows_puzzle_id_fkey"
    FOREIGN KEY ("puzzle_id") REFERENCES "puzzles"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "puzzle_valid_shows"
    ADD CONSTRAINT "puzzle_valid_shows_show_id_fkey"
    FOREIGN KEY ("show_id") REFERENCES "shows"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Alter puzzles (drop JSONB, add source show FK) ─────────────────────────

ALTER TABLE "puzzles" DROP COLUMN IF EXISTS "cast_json";
ALTER TABLE "puzzles" DROP COLUMN IF EXISTS "valid_set";
ALTER TABLE "puzzles" ADD COLUMN "source_show_id" UUID;

ALTER TABLE "puzzles"
    ADD CONSTRAINT "puzzles_source_show_id_fkey"
    FOREIGN KEY ("source_show_id") REFERENCES "shows"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
