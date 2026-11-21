/**
 * merge-duplicate-person.ts — merge one duplicate live `people` row into another
 * (Task 10 follow-up, Checkpoint C — "Scarlett Johansson" duplicate pair)
 *
 * Input facts come from check-duplicate-person.ts (owner-run 2026-11-21):
 *   Row A bdf45678-…  imdb nm0424060, slug sjohansso, 69 person_shows, counters 0/0/0
 *   Row B 2e3134a8-…  wikipedia Scarlett_Johansson, 0 person_shows, counters 9/4/2
 *   No person_shows overlap; no identity conflict.
 *
 * What it does (survivor = --keep, loser = --drop), in ONE transaction:
 *   1. Locks both rows (SELECT … FOR UPDATE) and re-checks the guards below.
 *   2. Re-points the loser's person_shows to the survivor. If a show is under
 *      both, the survivor's row is kept (sort_order filled from the loser only
 *      if the survivor's is NULL) and the loser's duplicate row is deleted.
 *   3. Deletes the loser row (it now has no person_shows).
 *   4. Updates the survivor: counters SUMMED (shown/trial/positive — never
 *      pick-one), NULL identity/wiki columns filled from the loser (never
 *      overwrites a non-NULL value), created_at = earliest of the two,
 *      last_updated = now(), and metadata.merged_person_ids += loser id.
 *   5. Post-checks inside the transaction; any mismatch → ROLLBACK, exit 1.
 *
 * Guards (abort before writing anything):
 *   - both ids exist and are different; names match after normalization
 *   - imdb_name_id / wikipedia_article_title do not conflict
 *   - the only foreign key referencing people(id) is person_shows.person_id
 *     (read from pg_constraint at run time, so a new FK added since this
 *     script was written stops it instead of being silently orphaned/cascaded)
 *
 * DRY RUN BY DEFAULT: does everything, prints before/after, then ROLLBACK.
 * Nothing is committed unless --apply is passed. With --apply, a JSON backup
 * of both rows and their person_shows is written after the guards pass and
 * before the first write (rows are locked, so the backup is exact).
 *
 * Run (from the RE repo root):
 *   node --env-file=.env --experimental-strip-types scripts/merge-duplicate-person.ts           # dry run
 *   node --env-file=.env --experimental-strip-types scripts/merge-duplicate-person.ts --apply   # commit
 *
 * Optional: --keep <uuid> --drop <uuid> --backup-dir <path>
 */

import pg from "pg";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { Client } = pg;

const DEFAULT_KEEP = "bdf45678-21e4-4c80-a2dd-7ab4de5c0d44"; // Row A
const DEFAULT_DROP = "2e3134a8-4cf2-45b7-89cc-093d0c2f7b17"; // Row B
const DEFAULT_BACKUP_DIR = "../Neo4j Knowledge Graph Recovery/05_build/backups";

function arg(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const APPLY = process.argv.includes("--apply");

type Person = {
  id: string;
  name: string;
  slug: string | null;
  imdb_name_id: string | null;
  wikipedia_article_title: string | null;
  wikipedia_page_url: string | null;
  wikipedia_image_url: string | null;
  shown_count: number;
  trial_count: number;
  positive_count: number;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  last_updated: Date;
};

const PERSON_COLS = `id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
  wikipedia_image_url, shown_count, trial_count, positive_count, metadata, created_at, last_updated`;

const norm = (s: string) =>
  s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

class Abort extends Error {}

async function main() {
  const keep = arg("--keep", DEFAULT_KEEP);
  const drop = arg("--drop", DEFAULT_DROP);
  const backupDir = arg("--backup-dir", DEFAULT_BACKUP_DIR);

  if (keep === drop) throw new Abort("--keep and --drop are the same id.");
  if (!process.env.DATABASE_URL) throw new Abort("DATABASE_URL is not set (run with --env-file=.env).");

  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  await client.connect();
  console.log(`connected. mode: ${APPLY ? "APPLY (will COMMIT)" : "DRY RUN (will ROLLBACK)"}\n`);

  try {
    // ---- FK guard: nothing but person_shows may reference people(id) ----
    const fks = await client.query<{ tbl: string; con: string }>(
      `SELECT conrelid::regclass::text AS tbl, conname AS con
         FROM pg_constraint
        WHERE contype = 'f' AND confrelid = 'people'::regclass`,
    );
    const otherFks = fks.rows.filter((r) => r.tbl !== "person_shows");
    if (otherFks.length) {
      throw new Abort(
        `Unexpected foreign key(s) reference people(id): ${otherFks.map((r) => `${r.tbl}.${r.con}`).join(", ")}. ` +
          `This script only re-points person_shows; extend it before merging.`,
      );
    }

    await client.query("BEGIN");

    const locked = await client.query<Person>(
      `SELECT ${PERSON_COLS} FROM people WHERE id = ANY($1::uuid[]) FOR UPDATE`,
      [[keep, drop]],
    );
    if (locked.rowCount !== 2) throw new Abort(`Expected 2 people rows, found ${locked.rowCount}. Already merged?`);
    const K = locked.rows.find((r) => r.id === keep)!;
    const D = locked.rows.find((r) => r.id === drop)!;

    if (norm(K.name) !== norm(D.name)) throw new Abort(`Names differ: "${K.name}" vs "${D.name}".`);
    if (K.imdb_name_id && D.imdb_name_id && K.imdb_name_id !== D.imdb_name_id)
      throw new Abort(`imdb_name_id conflict: ${K.imdb_name_id} vs ${D.imdb_name_id}.`);
    if (K.wikipedia_article_title && D.wikipedia_article_title && K.wikipedia_article_title !== D.wikipedia_article_title)
      throw new Abort(`wikipedia_article_title conflict: ${K.wikipedia_article_title} vs ${D.wikipedia_article_title}.`);

    // ---- backup (apply mode only): after guards pass, from the locked rows, before any write ----
    if (APPLY) {
      const people = await client.query(`SELECT * FROM people WHERE id = ANY($1::uuid[])`, [[keep, drop]]);
      const ps = await client.query(`SELECT * FROM person_shows WHERE person_id = ANY($1::uuid[])`, [[keep, drop]]);
      mkdirSync(backupDir, { recursive: true });
      const file = join(backupDir, `merge-duplicate-person-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      writeFileSync(file, JSON.stringify({ keep, drop, takenAt: new Date().toISOString(), people: people.rows, person_shows: ps.rows }, null, 2));
      console.log(`backup written: ${file}\n`);
    }

    const countPs = async (id: string) =>
      Number((await client.query(`SELECT count(*)::int AS n FROM person_shows WHERE person_id = $1`, [id])).rows[0].n);
    const totalPsBefore = Number((await client.query(`SELECT count(*)::int AS n FROM person_shows`)).rows[0].n);
    const kPsBefore = await countPs(keep);
    const dPsBefore = await countPs(drop);

    // ---- step 2: person_shows ----
    const overlapFill = await client.query(
      `UPDATE person_shows k SET sort_order = d.sort_order
         FROM person_shows d
        WHERE k.person_id = $1 AND d.person_id = $2 AND k.show_id = d.show_id
          AND k.sort_order IS NULL AND d.sort_order IS NOT NULL`,
      [keep, drop],
    );
    const overlapDel = await client.query(
      `DELETE FROM person_shows d
        WHERE d.person_id = $2
          AND EXISTS (SELECT 1 FROM person_shows k WHERE k.person_id = $1 AND k.show_id = d.show_id)`,
      [keep, drop],
    );
    const moved = await client.query(`UPDATE person_shows SET person_id = $1 WHERE person_id = $2`, [keep, drop]);

    // ---- step 3: delete loser (frees any unique values before we copy them) ----
    if ((await countPs(drop)) !== 0) throw new Abort("Loser still has person_shows after re-point; refusing to delete.");
    await client.query(`DELETE FROM people WHERE id = $1`, [drop]);

    // ---- step 4: update survivor ----
    const meta = { ...(K.metadata ?? {}) } as Record<string, unknown>;
    const prior = Array.isArray(meta.merged_person_ids) ? (meta.merged_person_ids as string[]) : [];
    meta.merged_person_ids = [...new Set([...prior, drop])];

    await client.query(
      `UPDATE people SET
         shown_count    = shown_count    + $2,
         trial_count    = trial_count    + $3,
         positive_count = positive_count + $4,
         slug                    = COALESCE(slug, $5),
         imdb_name_id            = COALESCE(imdb_name_id, $6),
         wikipedia_article_title = COALESCE(wikipedia_article_title, $7),
         wikipedia_page_url      = COALESCE(wikipedia_page_url, $8),
         wikipedia_image_url     = COALESCE(wikipedia_image_url, $9),
         created_at   = LEAST(created_at, $10),
         last_updated = now(),
         metadata     = $11::jsonb
       WHERE id = $1`,
      [keep, D.shown_count, D.trial_count, D.positive_count, D.slug, D.imdb_name_id,
       D.wikipedia_article_title, D.wikipedia_page_url, D.wikipedia_image_url, D.created_at, JSON.stringify(meta)],
    );

    // ---- step 5: post-checks ----
    const after = (await client.query<Person>(`SELECT ${PERSON_COLS} FROM people WHERE id = $1`, [keep])).rows[0];
    const dropGone = (await client.query(`SELECT 1 FROM people WHERE id = $1`, [drop])).rowCount === 0;
    const kPsAfter = await countPs(keep);
    const totalPsAfter = Number((await client.query(`SELECT count(*)::int AS n FROM person_shows`)).rows[0].n);

    const checks: [string, boolean][] = [
      ["loser row deleted", dropGone],
      ["shown_count summed", after.shown_count === K.shown_count + D.shown_count],
      ["trial_count summed", after.trial_count === K.trial_count + D.trial_count],
      ["positive_count summed", after.positive_count === K.positive_count + D.positive_count],
      ["survivor person_shows = keep + drop − overlap", kPsAfter === kPsBefore + dPsBefore - (overlapDel.rowCount ?? 0)],
      ["total person_shows changed only by overlap deletes", totalPsAfter === totalPsBefore - (overlapDel.rowCount ?? 0)],
      ["no non-NULL survivor field overwritten",
        (K.imdb_name_id === null || after.imdb_name_id === K.imdb_name_id) &&
        (K.slug === null || after.slug === K.slug) &&
        (K.wikipedia_article_title === null || after.wikipedia_article_title === K.wikipedia_article_title)],
    ];

    const show = (label: string, p: Person) =>
      console.log(
        `${label} ${p.id}\n  slug=${p.slug ?? "—"} imdb=${p.imdb_name_id ?? "—"} wiki=${p.wikipedia_article_title ?? "—"}\n` +
          `  counters shown/trial/positive = ${p.shown_count}/${p.trial_count}/${p.positive_count}\n` +
          `  metadata=${p.metadata ? JSON.stringify(p.metadata) : "—"}`,
      );
    console.log("=== BEFORE ===");
    show("keep", K); console.log(`  person_shows: ${kPsBefore}`);
    show("drop", D); console.log(`  person_shows: ${dPsBefore}\n`);
    console.log(`person_shows: ${moved.rowCount} re-pointed, ${overlapDel.rowCount} overlap rows deleted, ${overlapFill.rowCount} sort_order filled\n`);
    console.log("=== AFTER (inside transaction) ===");
    show("keep", after); console.log(`  person_shows: ${kPsAfter}\n`);
    console.log("=== POST-CHECKS ===");
    for (const [name, ok] of checks) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);

    if (checks.some(([, ok]) => !ok)) {
      await client.query("ROLLBACK");
      throw new Abort("Post-check failed — rolled back. Nothing was changed.");
    }

    if (APPLY) {
      await client.query("COMMIT");
      console.log("\nCOMMITTED. Merge applied to the database.");
    } else {
      await client.query("ROLLBACK");
      console.log("\nDRY RUN — rolled back. Nothing was changed. Re-run with --apply to commit.");
    }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Abort ? `ABORTED: ${e.message}` : e);
  process.exit(1);
});
