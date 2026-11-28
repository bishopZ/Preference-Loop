-- Recommendation Engine — destructive half of the people+shows → entities merge
-- Migration: 20261127000000_merge_entities_drop_legacy
--
-- Build Plan Task 13 (Track 2b, Design §7 S2.5). THIS IS THE POINT OF NO RETURN.
-- It runs only after Task 12 (20261121000000_merge_entities_data) copied every
-- people + shows row into entities with UUIDs preserved. In order it:
--   1. copies person_shows → entity_cast (person_id → person_entity_id,
--      show_id → content_entity_id, sort_order as-is; same UUIDs, no rewrite)
--   2. repoints puzzles.source_show_id → source_entity_id: drops the FK to
--      shows, renames the column (values untouched, NOT NULL kept), adds
--      puzzles_source_entity_id_fkey → entities(id) ON DELETE RESTRICT
--      ON UPDATE CASCADE (same actions as the old FK), and attaches the
--      ADR-DSN-01 trigger (function authored in Task 9) so a puzzle can only
--      point at a content entity
--   3. DROP TABLE person_shows, shows, people — with NO CASCADE, so any
--      unknown object still depending on them (a view, another FK) makes the
--      drop fail and the whole migration roll back instead of taking it along.
--
-- Owner-run only: on the re-clone container first, and on live only inside the
-- Task 19 window behind an owner-held backup. Movie Game must ship its Task 17a
-- + 17 branch in the same window (it still queries the dropped tables today).
--
-- One-shot and atomic: everything runs inside ONE DO block, so any guard or
-- post-check failure raises and rolls back every statement here, DDL included.
-- Guards (abort before changing anything):
--   G1  people, shows, person_shows all still exist (else: already applied)
--   G2  entity_cast is empty (re-run / partial-run guard)
--   G3  every people row is reproduced exactly in a person entity — catches
--       DRIFT: a person added or changed after Task 12 ran (e.g. Movie Game
--       ingest or the PSCL loop writing between Task 12 and Task 13)
--   G4  every shows row is reproduced exactly in a content entity (same)
--   G5  PSCL counter totals equal between people and their person entities
--   G6  every person_shows edge maps to a person entity + a content entity
--   G7  every puzzles.source_show_id resolves to a content entity
--   G8  exactly one FK on puzzles references shows (the one we replace)
-- Post-checks (abort + roll back if any fails):
--   P1  count(entity_cast) == count(person_shows)
--   P2  entity_cast reproduces person_shows exactly (both directions, incl.
--       NULL sort_order) — EXCEPT treats NULLs as equal
--   P3  puzzles (id, source_entity_id) == pre-repoint (id, source_show_id)
--   P4  every puzzles.source_entity_id resolves to a content entity
--   P5  people, shows, person_shows no longer exist
--
-- Apply with: npx prisma migrate deploy   (owner-run; clone first, Checkpoint D)

DO $$
DECLARE
  n_ps         bigint;
  n_ec         bigint;
  n_bad        bigint;
  n_fk         int;
  fk_name      text;
  puzzles_pre  text;
  puzzles_post text;
BEGIN
  -- G1
  IF to_regclass('public.people') IS NULL
     OR to_regclass('public.shows') IS NULL
     OR to_regclass('public.person_shows') IS NULL THEN
    RAISE EXCEPTION 'Task 13 G1: people/shows/person_shows missing; destructive merge already applied (or schema not as expected)';
  END IF;

  -- G2
  SELECT count(*) INTO n_bad FROM entity_cast;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 G2: entity_cast already holds % row(s); refusing to merge on top', n_bad;
  END IF;

  -- G3 (drift since Task 12 — same column list as Task 12 P3)
  SELECT count(*) INTO n_bad FROM (
    SELECT id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
           wikipedia_image_url, shown_count, trial_count, positive_count,
           metadata::text, created_at, last_updated
    FROM people
    EXCEPT
    SELECT id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
           wikipedia_image_url, shown_count, trial_count, positive_count,
           metadata::text, created_at, last_updated
    FROM entities WHERE entity_type = 'person'
  ) d;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 G3: % people row(s) missing from or different in entities (written after Task 12?); nothing changed', n_bad;
  END IF;

  -- G4
  SELECT count(*) INTO n_bad FROM (
    SELECT id, canonical, imdb_title_id, kind, created_at FROM shows
    EXCEPT
    SELECT id, name, imdb_title_id, content_kind, created_at
    FROM entities WHERE entity_type = 'content'
  ) d;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 G4: % shows row(s) missing from or different in entities (written after Task 12?); nothing changed', n_bad;
  END IF;

  -- G5
  IF (SELECT ROW(coalesce(sum(shown_count),0), coalesce(sum(trial_count),0), coalesce(sum(positive_count),0)) FROM people)
     IS DISTINCT FROM
     (SELECT ROW(coalesce(sum(shown_count),0), coalesce(sum(trial_count),0), coalesce(sum(positive_count),0))
        FROM entities WHERE entity_type = 'person' AND id IN (SELECT id FROM people)) THEN
    RAISE EXCEPTION 'Task 13 G5: PSCL counter totals differ between people and person entities; nothing changed';
  END IF;

  -- G6
  SELECT count(*) INTO n_bad FROM person_shows ps
  WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = ps.person_id AND e.entity_type = 'person')
     OR NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = ps.show_id   AND e.entity_type = 'content');
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 G6: % person_shows edge(s) do not map to a person + content entity; nothing changed', n_bad;
  END IF;

  -- G7
  SELECT count(*) INTO n_bad FROM puzzles p
  WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = p.source_show_id AND e.entity_type = 'content');
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 G7: % puzzle(s) whose source_show_id is not a content entity; nothing changed', n_bad;
  END IF;

  -- G8
  SELECT count(*), min(conname) INTO n_fk, fk_name FROM pg_constraint
  WHERE contype = 'f' AND conrelid = 'public.puzzles'::regclass AND confrelid = 'public.shows'::regclass;
  IF n_fk <> 1 THEN
    RAISE EXCEPTION 'Task 13 G8: expected exactly 1 FK from puzzles to shows, found %; nothing changed', n_fk;
  END IF;

  SELECT count(*) INTO n_ps FROM person_shows;
  SELECT coalesce(string_agg(id::text || '>' || source_show_id::text, ',' ORDER BY id), '')
    INTO puzzles_pre FROM puzzles;

  -- 1. person_shows → entity_cast
  INSERT INTO entity_cast (person_entity_id, content_entity_id, sort_order)
  SELECT person_id, show_id, sort_order FROM person_shows;

  -- P1
  SELECT count(*) INTO n_ec FROM entity_cast;
  IF n_ec <> n_ps THEN
    RAISE EXCEPTION 'Task 13 P1: % entity_cast rows vs % person_shows', n_ec, n_ps;
  END IF;

  -- P2
  SELECT count(*) INTO n_bad FROM (
    (SELECT person_id, show_id, sort_order FROM person_shows
     EXCEPT SELECT person_entity_id, content_entity_id, sort_order FROM entity_cast)
    UNION ALL
    (SELECT person_entity_id, content_entity_id, sort_order FROM entity_cast
     EXCEPT SELECT person_id, show_id, sort_order FROM person_shows)
  ) d;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 P2: % edge(s) differ between person_shows and entity_cast', n_bad;
  END IF;

  -- 2. repoint puzzles.source_show_id → source_entity_id
  EXECUTE format('ALTER TABLE puzzles DROP CONSTRAINT %I', fk_name);
  ALTER TABLE puzzles RENAME COLUMN source_show_id TO source_entity_id;
  ALTER TABLE puzzles
    ADD CONSTRAINT puzzles_source_entity_id_fkey
    FOREIGN KEY (source_entity_id) REFERENCES entities (id)
    ON DELETE RESTRICT ON UPDATE CASCADE;
  CREATE TRIGGER puzzles_source_entity_is_content
    BEFORE INSERT OR UPDATE OF source_entity_id ON puzzles
    FOR EACH ROW EXECUTE FUNCTION enforce_source_entity_is_content();

  -- P3
  SELECT coalesce(string_agg(id::text || '>' || source_entity_id::text, ',' ORDER BY id), '')
    INTO puzzles_post FROM puzzles;
  IF puzzles_post IS DISTINCT FROM puzzles_pre THEN
    RAISE EXCEPTION 'Task 13 P3: puzzles source ids changed during repoint';
  END IF;

  -- P4
  SELECT count(*) INTO n_bad FROM puzzles p
  WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = p.source_entity_id AND e.entity_type = 'content');
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 13 P4: % puzzle(s) do not resolve to a content entity', n_bad;
  END IF;

  -- 3. drop legacy tables (NO CASCADE on purpose — see header)
  DROP TABLE person_shows;
  DROP TABLE shows;
  DROP TABLE people;

  -- P5
  IF to_regclass('public.people') IS NOT NULL
     OR to_regclass('public.shows') IS NOT NULL
     OR to_regclass('public.person_shows') IS NOT NULL THEN
    RAISE EXCEPTION 'Task 13 P5: a legacy table still exists after DROP';
  END IF;

  RAISE NOTICE 'Task 13: % cast edges → entity_cast; puzzles repointed to entities (content-only trigger attached); people, shows, person_shows dropped; all checks passed', n_ps;
END
$$;
