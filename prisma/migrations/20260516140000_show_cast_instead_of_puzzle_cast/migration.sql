-- Cast belongs to the show, not the puzzle (puzzle → source show → cast).

CREATE TABLE "show_cast" (
    "show_id"     UUID    NOT NULL,
    "person_id"   UUID    NOT NULL,
    "sort_order"  INTEGER NOT NULL,

    CONSTRAINT "show_cast_pkey" PRIMARY KEY ("show_id", "person_id")
);

ALTER TABLE "show_cast"
    ADD CONSTRAINT "show_cast_show_id_fkey"
    FOREIGN KEY ("show_id") REFERENCES "shows"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "show_cast"
    ADD CONSTRAINT "show_cast_person_id_fkey"
    FOREIGN KEY ("person_id") REFERENCES "people"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "show_cast" ("show_id", "person_id", "sort_order")
SELECT DISTINCT ON (p."source_show_id", pc."person_id")
    p."source_show_id",
    pc."person_id",
    pc."sort_order"
FROM "puzzle_cast" AS pc
INNER JOIN "puzzles" AS p ON p."id" = pc."puzzle_id"
WHERE p."source_show_id" IS NOT NULL
ORDER BY p."source_show_id", pc."person_id", pc."sort_order";

DROP TABLE "puzzle_cast";
