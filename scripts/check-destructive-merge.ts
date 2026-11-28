/**
 * check-destructive-merge.ts — read-only reconciliation for Build Plan Task 13
 * (person_shows → entity_cast, puzzles repoint, DROP people/shows/person_shows;
 * migration 20261127000000_merge_entities_drop_legacy).
 *
 * The migration deletes the tables it would be checked against, so this runs
 * twice against the CLONE. It only SELECTs (inside BEGIN READ ONLY); it never
 * writes to the database.
 *
 *   --pre   BEFORE `prisma migrate deploy`: fingerprints person_shows, puzzle
 *           source ids and PSCL totals, and writes them to SNAPSHOT
 *           (default /tmp/task13-pre.json).
 *   --post  AFTER deploy: compares the merged shape against that snapshot.
 *
 * Post checks (Task 13 acceptance criteria + ADR-DSN-01 + NFR-2):
 *   1. people, shows, person_shows no longer exist
 *   2. count(entity_cast) == pre count(person_shows)
 *   3. entity_cast edges == pre person_shows edges (UUIDs + sort_order)
 *   4. every entity_cast edge is person entity → content entity
 *   5. puzzles.source_show_id is gone; every puzzle kept its source id
 *   6. every puzzles.source_entity_id resolves to a content entity
 *   7. FK puzzles_source_entity_id_fkey → entities (RESTRICT / CASCADE)
 *   8. trigger puzzles_source_entity_is_content attached and enabled
 *   9. PSCL counter totals on person entities == pre totals on people
 *
 * Run (from the RE repo root):
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/check-destructive-merge.ts --pre
 *   DATABASE_URL=<clone-url> npx prisma migrate deploy
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/check-destructive-merge.ts --post
 */

import fs from "node:fs";
import pg from "pg";
const { Client } = pg;

const url = process.env.DATABASE_URL;
const mode = process.argv[2];
const snapshot = process.env.SNAPSHOT ?? "/tmp/task13-pre.json";
if (!url) {
  console.error("DATABASE_URL is not set (point it at the CLONE, not live).");
  process.exit(2);
}
if (mode !== "--pre" && mode !== "--post") {
  console.error("Usage: check-destructive-merge.ts --pre | --post");
  process.exit(2);
}

interface Snapshot {
  takenAt: string;
  castCount: number;
  castHash: string;
  puzzlesHash: string;
  pscl: string;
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
const edgeHash = (t: string, a: string, b: string): string => `
  SELECT count(*)::int AS n,
         md5(coalesce(string_agg(${a}::text || '>' || ${b}::text || ':' || coalesce(sort_order::text, '-'), ','
             ORDER BY ${a}, ${b}), '')) AS h
  FROM ${t}`;
const psclTotals = (where: string): string => `
  SELECT concat(coalesce(sum(shown_count),0), '/', coalesce(sum(trial_count),0), '/', coalesce(sum(positive_count),0)) AS t
  FROM ${where}`;

async function pre(): Promise<void> {
  const cast = await one<{ n: number; h: string }>(edgeHash("person_shows", "person_id", "show_id"));
  const pz = await one<{ h: string; n: number }>(`
    SELECT count(*)::int AS n, md5(coalesce(string_agg(id::text || '>' || source_show_id::text, ',' ORDER BY id), '')) AS h FROM puzzles`);
  const pscl = await one<{ t: string }>(psclTotals("people"));
  const snap: Snapshot = { takenAt: new Date().toISOString(), castCount: cast.n, castHash: cast.h, puzzlesHash: pz.h, pscl: pscl.t };
  fs.writeFileSync(snapshot, JSON.stringify(snap, null, 2));
  console.log(`person_shows ${cast.n} · puzzles ${pz.n} · PSCL totals ${pscl.t}`);
  console.log(`Snapshot written to ${snapshot}. Now run migrate deploy, then --post.`);
}

async function post(): Promise<void> {
  if (!fs.existsSync(snapshot)) {
    console.error(`No snapshot at ${snapshot}. Run --pre before migrate deploy.`);
    failures++;
    return;
  }
  const snap = JSON.parse(fs.readFileSync(snapshot, "utf8")) as Snapshot;
  console.log(`Comparing against snapshot taken ${snap.takenAt}\n`);

  const legacy = await one<{ left: string | null }>(`
    SELECT string_agg(t, ', ') AS left FROM unnest(ARRAY['people','shows','person_shows']) t
    WHERE to_regclass('public.' || t) IS NOT NULL`);
  check("1. people, shows, person_shows dropped", legacy.left === null, legacy.left ? `still present: ${legacy.left}` : "");

  const cast = await one<{ n: number; h: string }>(edgeHash("entity_cast", "person_entity_id", "content_entity_id"));
  check("2. entity_cast count == person_shows count", cast.n === snap.castCount, `${cast.n} / ${snap.castCount}`);
  check("3. entity_cast edges identical to person_shows (UUIDs + sort_order)", cast.h === snap.castHash);

  const wrongSide = await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM entity_cast c
    LEFT JOIN entities p ON p.id = c.person_entity_id
    LEFT JOIN entities s ON s.id = c.content_entity_id
    WHERE p.entity_type IS DISTINCT FROM 'person' OR s.entity_type IS DISTINCT FROM 'content'`);
  check("4. every cast edge is person → content", wrongSide.n === 0, `${wrongSide.n} wrong`);

  const cols = await one<{ old: number; neu: number }>(`
    SELECT count(*) FILTER (WHERE column_name = 'source_show_id')::int AS old,
           count(*) FILTER (WHERE column_name = 'source_entity_id' AND is_nullable = 'NO')::int AS neu
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'puzzles'`);
  let pzHash = "";
  if (cols.neu === 1) {
    pzHash = (await one<{ h: string }>(`
      SELECT md5(coalesce(string_agg(id::text || '>' || source_entity_id::text, ',' ORDER BY id), '')) AS h FROM puzzles`)).h;
  }
  check("5. puzzles repointed, every source id kept", cols.old === 0 && cols.neu === 1 && pzHash === snap.puzzlesHash,
    `source_show_id cols ${cols.old}, source_entity_id NOT NULL cols ${cols.neu}`);

  const badPz = cols.neu === 1 ? (await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM puzzles p LEFT JOIN entities e ON e.id = p.source_entity_id
    WHERE e.entity_type IS DISTINCT FROM 'content'`)).n : -1;
  check("6. every puzzle resolves to a content entity", badPz === 0, `${badPz} bad`);

  const fk = await one<{ t: string | null; d: string | null; u: string | null }>(`
    SELECT max(confrelid::regclass::text) AS t, max(confdeltype::text) AS d, max(confupdtype::text) AS u
    FROM pg_constraint WHERE conname = 'puzzles_source_entity_id_fkey'`);
  check("7. FK puzzles_source_entity_id_fkey → entities (RESTRICT / CASCADE)", fk.t === "entities" && fk.d === "r" && fk.u === "c",
    `${fk.t ?? "missing"} ${fk.d ?? ""}/${fk.u ?? ""}`);

  const trg = await one<{ n: number }>(`
    SELECT count(*)::int AS n FROM pg_trigger
    WHERE tgname = 'puzzles_source_entity_is_content' AND tgrelid = 'public.puzzles'::regclass AND tgenabled = 'O'`);
  check("8. ADR-DSN-01 trigger attached and enabled", trg.n === 1);

  const pscl = await one<{ t: string }>(psclTotals("entities WHERE entity_type = 'person'"));
  check("9. PSCL counter totals unchanged", pscl.t === snap.pscl, `entities ${pscl.t} · pre people ${snap.pscl}`);
}

async function main(): Promise<void> {
  await client.connect();
  await client.query("BEGIN READ ONLY");
  if (mode === "--pre") await pre(); else await post();
  await client.query("ROLLBACK");
  if (mode === "--post") console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURE(S)"}`);
}

main()
  .catch((e: unknown) => { console.error(e instanceof Error ? e.message : e); failures++; })
  .finally(async () => { await client.end().catch(() => undefined); process.exit(failures === 0 ? 0 : 1); });
