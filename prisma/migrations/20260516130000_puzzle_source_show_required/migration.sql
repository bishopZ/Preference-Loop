-- Require every puzzle to reference its source title (movie/show) by FK.
-- Backfill from an existing show row when title + kind match; ingest must re-run if no match.

UPDATE "puzzles" AS p
SET "source_show_id" = s."id"
FROM "shows" AS s
WHERE p."source_show_id" IS NULL
  AND s."canonical" = p."title"
  AND s."kind" = 'movie';

ALTER TABLE "puzzles" ALTER COLUMN "source_show_id" SET NOT NULL;

ALTER TABLE "puzzles" DROP CONSTRAINT IF EXISTS "puzzles_source_show_id_fkey";

ALTER TABLE "puzzles"
    ADD CONSTRAINT "puzzles_source_show_id_fkey"
    FOREIGN KEY ("source_show_id") REFERENCES "shows"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
