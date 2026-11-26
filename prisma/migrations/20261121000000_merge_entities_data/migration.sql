-- Recommendation Engine — additive data step of the people+shows → entities merge
-- Migration: 20261121000000_merge_entities_data
--
-- Build Plan Task 12 (Track 2b). ADDITIVE ONLY: copies every `people` row and
-- every `shows` row into `entities`, preserving each UUID verbatim, so every
-- FK that later points at entities(id) (entity_cast, puzzles.source_entity_id)
-- resolves without a rewrite. It does NOT alter, update, or delete any legacy
-- row or table: people, shows, person_shows and puzzles are untouched. The
-- destructive half (person_shows → entity_cast, puzzles repoint, DROP of the
-- legacy tables) is Task 13, a separate, later, owner-run migration.
--
-- Column mapping (Design §3.1 / §7 S2.4, PRD FR-2.2, decision BD-12.1):
--   people → entities  entity_type='person'; id, name, slug, imdb_name_id,
--                      wikipedia_* , shown/trial/positive counters, metadata,
--                      created_at, last_updated copied as-is.
--                      source = 'movie_game' when imdb_name_id IS NOT NULL
--                      (Movie Game ingest is the only writer of IMDb ids),
--                      otherwise 'pscl' (row created by the PSCL signal loop).
--   shows  → entities  entity_type='content'; id, name ← canonical,
--                      imdb_title_id, content_kind ← kind, created_at;
--                      last_updated ← created_at (shows has no such column);
--                      counters 0; source='movie_game'.
--
-- One-shot and atomic: everything runs inside ONE DO block, so any guard or
-- post-check failure raises and rolls back every insert in this migration.
-- Guards (abort before inserting):
--   G1  no UUID appears in both people and shows (would collide on entities.id)
--   G2  no legacy UUID already exists in entities (re-run / partial-run guard)
-- Post-checks (abort + roll back if any fails):
--   P1  person entities whose id is in people == count(people)
--   P2  content entities whose id is in shows == count(shows)
--   P3  every person row matches its entity field-for-field (EXCEPT = empty)
--   P4  every show row matches its entity field-for-field (EXCEPT = empty)
--   P5  counter totals (shown/trial/positive) equal between people and
--       person entities — NFR-2, no PSCL counter lost or changed
--
-- Apply with: npx prisma migrate deploy   (owner-run; clone first, Checkpoint D)

DO $$
DECLARE
  n_people   bigint;
  n_shows    bigint;
  n_person_e bigint;
  n_content_e bigint;
  n_bad      bigint;
BEGIN
  -- G1
  SELECT count(*) INTO n_bad FROM people p JOIN shows s ON s.id = p.id;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 12 G1: % UUID(s) exist in both people and shows; entities.id would collide', n_bad;
  END IF;

  -- G2
  SELECT count(*) INTO n_bad FROM entities e
  WHERE e.id IN (SELECT id FROM people UNION ALL SELECT id FROM shows);
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 12 G2: % legacy UUID(s) already present in entities; data step already (partly) applied', n_bad;
  END IF;

  SELECT count(*) INTO n_people FROM people;
  SELECT count(*) INTO n_shows  FROM shows;

  -- people → entities (person)
  INSERT INTO entities (
    id, entity_type, name, slug, imdb_name_id,
    wikipedia_article_title, wikipedia_page_url, wikipedia_image_url,
    shown_count, trial_count, positive_count, metadata,
    source, created_at, last_updated
  )
  SELECT
    p.id, 'person'::"EntityType", p.name, p.slug, p.imdb_name_id,
    p.wikipedia_article_title, p.wikipedia_page_url, p.wikipedia_image_url,
    p.shown_count, p.trial_count, p.positive_count, p.metadata,
    CASE WHEN p.imdb_name_id IS NOT NULL THEN 'movie_game' ELSE 'pscl' END,
    p.created_at, p.last_updated
  FROM people p;

  -- shows → entities (content)
  INSERT INTO entities (
    id, entity_type, name, imdb_title_id, content_kind,
    source, created_at, last_updated
  )
  SELECT
    s.id, 'content'::"EntityType", s.canonical, s.imdb_title_id, s.kind,
    'movie_game', s.created_at, s.created_at
  FROM shows s;

  -- P1 / P2
  SELECT count(*) INTO n_person_e FROM entities e
  WHERE e.entity_type = 'person' AND e.id IN (SELECT id FROM people);
  SELECT count(*) INTO n_content_e FROM entities e
  WHERE e.entity_type = 'content' AND e.id IN (SELECT id FROM shows);
  IF n_person_e <> n_people THEN
    RAISE EXCEPTION 'Task 12 P1: % person entities vs % people', n_person_e, n_people;
  END IF;
  IF n_content_e <> n_shows THEN
    RAISE EXCEPTION 'Task 12 P2: % content entities vs % shows', n_content_e, n_shows;
  END IF;

  -- P3 (IS DISTINCT FROM–safe via EXCEPT, which treats NULLs as equal)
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
    RAISE EXCEPTION 'Task 12 P3: % people row(s) not reproduced exactly in entities', n_bad;
  END IF;

  -- P4
  SELECT count(*) INTO n_bad FROM (
    SELECT id, canonical, imdb_title_id, kind, created_at FROM shows
    EXCEPT
    SELECT id, name, imdb_title_id, content_kind, created_at
    FROM entities WHERE entity_type = 'content'
  ) d;
  IF n_bad > 0 THEN
    RAISE EXCEPTION 'Task 12 P4: % shows row(s) not reproduced exactly in entities', n_bad;
  END IF;

  -- P5
  IF (SELECT ROW(coalesce(sum(shown_count),0), coalesce(sum(trial_count),0), coalesce(sum(positive_count),0)) FROM people)
     IS DISTINCT FROM
     (SELECT ROW(coalesce(sum(shown_count),0), coalesce(sum(trial_count),0), coalesce(sum(positive_count),0))
        FROM entities WHERE entity_type = 'person' AND id IN (SELECT id FROM people)) THEN
    RAISE EXCEPTION 'Task 12 P5: PSCL counter totals differ between people and person entities';
  END IF;

  RAISE NOTICE 'Task 12: inserted % person + % content entities (UUIDs preserved); all post-checks passed', n_people, n_shows;
END
$$;
