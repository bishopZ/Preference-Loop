-- One edge table: person ↔ show. Billing order lives on the same row when known.

ALTER TABLE "person_shows" ADD COLUMN "sort_order" INTEGER;

UPDATE "person_shows" AS ps
SET "sort_order" = sc."sort_order"
FROM "show_cast" AS sc
WHERE ps."person_id" = sc."person_id"
  AND ps."show_id" = sc."show_id";

INSERT INTO "person_shows" ("person_id", "show_id", "sort_order")
SELECT sc."person_id", sc."show_id", sc."sort_order"
FROM "show_cast" AS sc
WHERE NOT EXISTS (
    SELECT 1
    FROM "person_shows" AS ps
    WHERE ps."person_id" = sc."person_id"
      AND ps."show_id" = sc."show_id"
);

DROP TABLE "show_cast";

CREATE INDEX "person_shows_show_id_sort_order_idx"
    ON "person_shows" ("show_id", "sort_order");
