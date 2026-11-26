/**
 * check-entities-merge.ts — read-only reconciliation for Build Plan Task 12
 * (people + shows → entities additive inserts, migration
 * 20261121000000_merge_entities_data).
 *
 * Run it against the CLONE after `prisma migrate deploy`. It only SELECTs;
 * it never writes. Exit 0 = every check passed, exit 1 = at least one failed.
 *
 * Checks (Task 12 acceptance criteria + NFR-2):
 *   1. count(person entities with a people id) == count(people)
 *   2. count(content entities with a shows id) == count(shows)
 *   3. no people / shows UUID is missing from entities
 *   4. every people row reproduced field-for-field (incl. PSCL counters)
 *   5. every shows row reproduced (name ← canonical, content_kind ← kind)
 *   6. source is movie_game | pscl for persons, movie_game for content
 *   7. PSCL counter totals unchanged
 *   8. spot-check: 5 random people + 5 random shows printed side by side
 *
 * Run (from the RE repo root):
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/check-entities-merge.ts
 */

import pg from "pg";
const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (point it at the CLONE, not live).");
  process.exit(2);
}

const client = new Client({ connectionString: url });
let failures = 0;
function check(label: string, pass: boolean, detail = ""): void {
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${label}${detail ? " — " + detail : ""}`);
  if (!pass) failures++;
}
async function one<T = Record<string, unknown>>(sql: string): Promise<T> {
  const r = await client.query(sql);
  return r.rows[0] as T;
}

async function main(): Promise<void> {
  await client.connect();
  await client.query("BEGIN READ ONLY");

  const counts = await one<{ people: number; shows: number; pe: number; ce: number; total: number }>(`
    SELECT (SELECT count(*)::int FROM people) AS people,
           (SELECT count(*)::int FROM shows)  AS shows,
           (SELECT count(*)::int FROM entities WHERE entity_type='person'  AND id IN (SELECT id FROM people)) AS pe,
           (SELECT count(*)::int FROM entities WHERE entity_type='content' AND id IN (SELECT id FROM shows))  AS ce,
           (SELECT count(*)::int FROM entities) AS total`);
  console.log(`people ${counts.people} · shows ${counts.shows} · entities ${counts.total}\n`);

  check("1. person entities == people", counts.pe === counts.people, `${counts.pe} / ${counts.people}`);
  check("2. content entities == shows", counts.ce === counts.shows, `${counts.ce} / ${counts.shows}`);

  const missing = await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM (SELECT id FROM people UNION ALL SELECT id FROM shows) l
    WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = l.id)`);
  check("3. no legacy UUID missing from entities", missing.n === 0, `${missing.n} missing`);

  const pDiff = await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM (
      SELECT id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
             wikipedia_image_url, shown_count, trial_count, positive_count, metadata::text,
             created_at, last_updated FROM people
      EXCEPT
      SELECT id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
             wikipedia_image_url, shown_count, trial_count, positive_count, metadata::text,
             created_at, last_updated FROM entities WHERE entity_type='person') d`);
  check("4. people rows reproduced field-for-field", pDiff.n === 0, `${pDiff.n} differ`);

  const sDiff = await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM (
      SELECT id, canonical, imdb_title_id, kind, created_at FROM shows
      EXCEPT
      SELECT id, name, imdb_title_id, content_kind, created_at FROM entities WHERE entity_type='content') d`);
  check("5. shows rows reproduced (canonical→name, kind→content_kind)", sDiff.n === 0, `${sDiff.n} differ`);

  const src = await one<{ bad: number; mg: number; pscl: number }>(`
    SELECT count(*) FILTER (WHERE (e.entity_type='person'  AND e.source <> CASE WHEN e.imdb_name_id IS NOT NULL THEN 'movie_game' ELSE 'pscl' END)
                              OR (e.entity_type='content' AND e.source <> 'movie_game'))::int AS bad,
           count(*) FILTER (WHERE e.entity_type='person' AND e.source='movie_game')::int AS mg,
           count(*) FILTER (WHERE e.entity_type='person' AND e.source='pscl')::int AS pscl
    FROM entities e WHERE e.id IN (SELECT id FROM people UNION ALL SELECT id FROM shows)`);
  check("6. source set per BD-12.1", src.bad === 0, `persons: ${src.mg} movie_game / ${src.pscl} pscl; ${src.bad} wrong`);

  const ctr = await one<{ same: boolean; p: string; e: string }>(`
    WITH a AS (SELECT coalesce(sum(shown_count),0) s, coalesce(sum(trial_count),0) t, coalesce(sum(positive_count),0) p FROM people),
         b AS (SELECT coalesce(sum(shown_count),0) s, coalesce(sum(trial_count),0) t, coalesce(sum(positive_count),0) p
               FROM entities WHERE entity_type='person' AND id IN (SELECT id FROM people))
    SELECT (a.s=b.s AND a.t=b.t AND a.p=b.p) AS same, concat(a.s,'/',a.t,'/',a.p) AS p, concat(b.s,'/',b.t,'/',b.p) AS e FROM a, b`);
  check("7. PSCL counter totals unchanged (shown/trial/positive)", ctr.same, `people ${ctr.p} · entities ${ctr.e}`);

  console.log("\n8. Spot-check (random sample):");
  const sp = await client.query(`
    (SELECT 'person' AS t, p.id, p.name AS legacy_name, e.name AS entity_name, e.source, e.shown_count, e.positive_count
       FROM people p LEFT JOIN entities e ON e.id=p.id ORDER BY random() LIMIT 5)
    UNION ALL
    (SELECT 'content', s.id, s.canonical, e.name, e.source, e.shown_count, e.positive_count
       FROM shows s LEFT JOIN entities e ON e.id=s.id ORDER BY random() LIMIT 5)`);
  console.table(sp.rows);

  await client.query("ROLLBACK");
  console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURE(S)"}`);
}

main()
  .catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); failures++; })
  .finally(async () => { await client.end().catch(() => undefined); process.exit(failures === 0 ? 0 : 1); });
