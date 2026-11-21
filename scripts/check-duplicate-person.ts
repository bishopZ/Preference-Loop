/**
 * check-duplicate-person.ts — read-only pre-merge check (Task 10 follow-up,
 * Checkpoint C owner-confirmed duplicate: "Scarlett Johansson" cid 1009)
 *
 * The name-match report (outputs/name-match-report.md) flagged one ambiguous
 * pair: the recovered graph card "Scarlett Johansson" matches TWO existing
 * live `people` rows with the identical name. That means the live `people`
 * table already has a duplicate that predates this recovery project — this
 * script does NOT touch the graph/merge pipeline at all, it just inspects
 * the two live rows so a real merge can be planned safely.
 *
 * It answers the three questions a safe merge needs before anyone writes
 * anything:
 *   1. Do the two rows actually look like duplicates (same wikipedia/imdb
 *      identity, or at least nothing that contradicts it)?
 *   2. What `person_shows` rows does each one have — and do any of those
 *      shows overlap? (An overlap means a naive "move everything to the
 *      survivor" merge would violate the person_shows composite primary key
 *      pk(person_id, show_id) and needs an explicit decision instead of
 *      silently failing or silently dropping a row.)
 *   3. What do the engagement counters (shown_count / trial_count /
 *      positive_count — the "PSCL counters") look like on each row, so a
 *      merge script can sum them correctly instead of picking one and
 *      discarding the other's history.
 *
 * STRICTLY READ-ONLY. Only `SELECT` statements are run. Nothing is inserted,
 * updated, or deleted. This script does not decide or perform the merge —
 * it produces the facts a merge script (and the owner) needs first.
 *
 * Run (from the RE repo root), with DATABASE_URL reachable from wherever you run this:
 *   cd "initiatives/Time2Magic/Recommendation Engine/repo"
 *   node --env-file=.env --experimental-strip-types scripts/check-duplicate-person.ts
 *
 * Optional args (default to the Scarlett Johansson pair from the name-match report):
 *   --a <uuid>   first person id  (default: bdf45678-21e4-4c80-a2dd-7ab4de5c0d44)
 *   --b <uuid>   second person id (default: 2e3134a8-4cf2-45b7-89cc-093d0c2f7b17)
 */

import pg from "pg";
const { Client } = pg;

const DEFAULT_A = "bdf45678-21e4-4c80-a2dd-7ab4de5c0d44";
const DEFAULT_B = "2e3134a8-4cf2-45b7-89cc-093d0c2f7b17";

function argOrDefault(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : fallback;
}

type PersonRow = {
  id: string;
  name: string;
  slug: string | null;
  imdb_name_id: string | null;
  wikipedia_article_title: string | null;
  wikipedia_page_url: string | null;
  shown_count: number;
  trial_count: number;
  positive_count: number;
  created_at: Date;
  last_updated: Date;
  metadata: unknown;
};

type PersonShowRow = {
  show_id: string;
  sort_order: number | null;
  canonical: string;
  kind: string;
};

async function main() {
  const a = argOrDefault("--a", DEFAULT_A);
  const b = argOrDefault("--b", DEFAULT_B);

  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run with --env-file=.env (see header comment) or export it first.");
    process.exit(1);
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  await client.connect();
  console.log("connected to live DB (read-only queries below)\n");

  try {
    const peopleRes = await client.query<PersonRow>(
      `SELECT id, name, slug, imdb_name_id, wikipedia_article_title, wikipedia_page_url,
              shown_count, trial_count, positive_count, created_at, last_updated, metadata
       FROM people WHERE id = ANY($1::uuid[])`,
      [[a, b]],
    );

    if (peopleRes.rowCount !== 2) {
      console.error(
        `Expected exactly 2 rows for ids [${a}, ${b}], got ${peopleRes.rowCount}. ` +
          `Stopping — double-check the ids against outputs/name-match-report.md before re-running.`,
      );
      process.exit(1);
    }

    const rowA = peopleRes.rows.find((r) => r.id === a)!;
    const rowB = peopleRes.rows.find((r) => r.id === b)!;

    const showsRes = await client.query<PersonShowRow & { person_id: string }>(
      `SELECT ps.person_id, ps.show_id, ps.sort_order, s.canonical, s.kind
       FROM person_shows ps JOIN shows s ON s.id = ps.show_id
       WHERE ps.person_id = ANY($1::uuid[])
       ORDER BY ps.person_id, ps.sort_order NULLS LAST`,
      [[a, b]],
    );

    const showsA = showsRes.rows.filter((r) => r.person_id === a);
    const showsB = showsRes.rows.filter((r) => r.person_id === b);
    const showIdsA = new Set(showsA.map((r) => r.show_id));
    const showIdsB = new Set(showsB.map((r) => r.show_id));
    const overlap = showsA.filter((r) => showIdsB.has(r.show_id));
    const onlyA = showsA.filter((r) => !showIdsB.has(r.show_id));
    const onlyB = showsB.filter((r) => !showIdsA.has(r.show_id));

    // ---- print a plain report to stdout; this script writes nothing to disk or DB ----
    const printRow = (label: string, r: PersonRow, showCount: number) => {
      console.log(`${label}  id=${r.id}`);
      console.log(`  name: ${r.name}`);
      console.log(`  slug: ${r.slug ?? "—"}   imdb_name_id: ${r.imdb_name_id ?? "—"}`);
      console.log(`  wikipedia: ${r.wikipedia_article_title ?? "—"}  ${r.wikipedia_page_url ?? ""}`);
      console.log(`  counters: shown_count=${r.shown_count}  trial_count=${r.trial_count}  positive_count=${r.positive_count}`);
      console.log(`  created_at: ${r.created_at.toISOString()}   last_updated: ${r.last_updated.toISOString()}`);
      console.log(`  metadata: ${r.metadata ? JSON.stringify(r.metadata) : "—"}`);
      console.log(`  person_shows rows: ${showCount}`);
      console.log("");
    };

    console.log("=== check-duplicate-person: Scarlett Johansson pair (read-only) ===\n");
    printRow("Row A", rowA, showsA.length);
    printRow("Row B", rowB, showsB.length);

    const identityFlagged =
      (rowA.imdb_name_id && rowB.imdb_name_id && rowA.imdb_name_id !== rowB.imdb_name_id) ||
      (rowA.wikipedia_article_title &&
        rowB.wikipedia_article_title &&
        rowA.wikipedia_article_title !== rowB.wikipedia_article_title);
    console.log(
      identityFlagged
        ? "IDENTITY CHECK: imdb_name_id or wikipedia_article_title DISAGREE between the two rows — stop and look closer before assuming these are the same person.\n"
        : "IDENTITY CHECK: no imdb_name_id / wikipedia_article_title conflict found (either they agree, or one/both are unset). Consistent with — but not proof of — being the same person.\n",
    );

    console.log(`person_shows overlap (same show under both rows): ${overlap.length}`);
    for (const r of overlap) console.log(`  - ${r.canonical} (${r.kind})  show_id=${r.show_id}`);
    if (overlap.length > 0) {
      console.log(
        "  NOTE: person_shows has a composite primary key (person_id, show_id). A merge cannot just re-point every",
      );
      console.log(
        "  row from the loser to the survivor if the survivor already has a row for the same show_id — that insert",
      );
      console.log("  would violate the primary key. Overlapping rows need an explicit decision (keep the survivor's");
      console.log("  row, e.g. compare sort_order) rather than being merged mechanically.\n");
    } else {
      console.log("  No overlap — every person_shows row can be safely re-pointed to the survivor with no PK conflict.\n");
    }

    console.log(`shows only under Row A (${onlyA.length}):`);
    for (const r of onlyA) console.log(`  - ${r.canonical} (${r.kind})`);
    console.log(`\nshows only under Row B (${onlyB.length}):`);
    for (const r of onlyB) console.log(`  - ${r.canonical} (${r.kind})`);

    const totalA = rowA.shown_count + rowA.trial_count + rowA.positive_count;
    const totalB = rowB.shown_count + rowB.trial_count + rowB.positive_count;
    const suggestedSurvivor = showsA.length + totalA >= showsB.length + totalB ? "A" : "B";
    console.log(
      `\nSUGGESTION (not a decision): Row ${suggestedSurvivor} has more combined activity ` +
        `(person_shows + counters) and would be the lower-churn choice to keep as the surviving id, ` +
        `with the other's person_shows rows and summed counters merged onto it. This is a suggestion for ` +
        `the owner to confirm, not something this script acts on.`,
    );
    console.log("\nNo writes were made. Nothing was inserted, updated, or deleted.");
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error("check-duplicate-person.ts failed:", e);
  process.exit(1);
});
