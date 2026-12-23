/**
 * merge-engagement.ts — Build Plan Task 15 (Neo4j Knowledge Graph Recovery):
 * fold the recovered Icebreaker engagement into the PSCL counters
 * (ADR-DSN-02, ADR-DSN-03, FR-2.7, NFR-2, NFR-5, AC-7).
 *
 * Runs AFTER Task 14 (scripts/import-graph.ts) has linked or inserted all
 * 1,402 non-idea cards, so every target row is found by `legacy_cid`.
 *
 * What it writes (one transaction, DRY RUN by default):
 *   For each of the 1,402 entity cards whose `legacy_cid` is not yet in the
 *   row's `metadata.engagement_applied_cids` marker:
 *     positive_count += card.votes      (summed onto the 15 matched live rows,
 *     shown_count    += card.views       seeded onto the 1,387 imported rows,
 *                                         which hold 0 after Task 14)
 *     metadata.engagement_applied_cids  gains the cid (other metadata keys kept)
 *
 * What it does NOT write: `trial_count` (a distinct PSCL concept), `magic_dust`
 * (discarded, stored nowhere), `last_updated` (this is 2018 history, not a new
 * vote), any dimension (dimensions have no counters; the 334 idea cards'
 * votes/views stay in outputs/nodes.csv only, BD-15.2), any other column.
 *
 * Idempotency (ADR-DSN-03): the marker is checked per row and written in the
 * same UPDATE as the counters, so a second run adds nothing and a run that
 * died half-way resumes with only the unmarked rows.
 *
 * Guards (abort before any write, exit 1):
 *   I1–I3  input contract: 1,736 cards (1,402 entity cards), votes / views are
 *          whole numbers ≥ 0, entity-card totals votes 9,773 / views 20,361,
 *          no credential column or Member node (AC-10).
 *   D1     Task 14 is done: exactly the 1,402 entity-card cids are present on
 *          `entities`, each once, and no dimension cid is on an entity.
 *   D2     every target row's `metadata` is NULL or a JSON object, and any
 *          existing marker is an array that holds only that row's own cid.
 * Post-checks (inside the transaction; any failure rolls everything back):
 *   Q1–Q7  see `postChecks()`.
 *
 * Run (from the RE repo root), against the CLONE first:
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/merge-engagement.ts            # dry run, rolls back
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/merge-engagement.ts --apply    # commits
 *
 * Options:
 *   --apply           commit (default: dry run, ROLLBACK)
 *   --outputs <dir>   recovery outputs dir
 *                     (default "<cwd>/../Neo4j Knowledge Graph Recovery/outputs")
 *
 * Exit codes: 0 ok · 1 guard or post-check failed (nothing committed) · 2 usage.
 */

import fs from "node:fs";
import path from "node:path";
import pg from "pg";
const { Client } = pg;

// ---------------------------------------------------------------- constants
const MARKER = "engagement_applied_cids";
const EXPECT = { cards: 1736, entityCards: 1402, votes: 9773, views: 20361 };

// --------------------------------------------------------------------- args
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const outIdx = argv.indexOf("--outputs");
const OUTPUTS = outIdx > -1
  ? path.resolve(argv[outIdx + 1] ?? "")
  : path.resolve(process.cwd(), "../Neo4j Knowledge Graph Recovery/outputs");
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--outputs") { i++; continue; }
  if (argv[i] !== "--apply") { console.error(`Unknown argument: ${argv[i]}`); process.exit(2); }
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (point it at the CLONE first, not live).");
  process.exit(2);
}

class GuardError extends Error {}
const guard = (cond: boolean, msg: string) => { if (!cond) throw new GuardError(msg); };

// ------------------------------------------- CSV (same as import-graph.ts)
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      record.push(field); field = "";
    } else if (ch === "\n") {
      record.push(field); field = "";
      rows.push(record); record = [];
    } else if (ch === "\r") {
      // skip
    } else field += ch;
  }
  if (field.length > 0 || record.length > 0) { record.push(field); rows.push(record); }
  const header = rows.shift() ?? [];
  return rows
    .filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""))
    .map((r) => Object.fromEntries(header.map((h, idx) => [h, r[idx] ?? ""])));
}

// ------------------------------------------------------------- input model
type Card = { cid: number; name: string; votes: number; views: number };

// The export writes counters as "1" or "1.0"; anything else is a contract break.
function whole(raw: string, cid: number, col: string): number {
  const v = raw.trim();
  guard(/^\d+(\.0+)?$/.test(v), `I2 card ${cid} ${col} "${raw}" is not a whole number ≥ 0`);
  return Number(v.replace(/\.0+$/, ""));
}

function loadInputs() {
  const nodesPath = path.join(OUTPUTS, "nodes.csv");
  guard(fs.existsSync(nodesPath), `I0 input missing: ${nodesPath}`);
  const text = fs.readFileSync(nodesPath, "utf8");
  const header = text.slice(0, text.indexOf("\n")).toLowerCase();
  guard(!/email|pwd|password/.test(header), "I3 nodes.csv carries a credential column (AC-10)");
  const raw = parseCsv(text);
  guard(raw.length === EXPECT.cards, `I1 expected ${EXPECT.cards} cards, found ${raw.length}`);
  guard(raw.every((r) => r.label === "Card"), "I3 a non-Card node (e.g. Member) is in nodes.csv (AC-10)");

  const entityCards: Card[] = [];
  const ideaCids = new Set<number>();
  const seen = new Set<number>();
  for (const r of raw) {
    const cid = Number(r.cid);
    guard(Number.isInteger(cid) && !seen.has(cid), `I1 bad or duplicate cid "${r.cid}"`);
    seen.add(cid);
    if (r.type === "idea") { ideaCids.add(cid); continue; }
    entityCards.push({ cid, name: r.name.trim(), votes: whole(r.votes, cid, "votes"), views: whole(r.views, cid, "views") });
  }
  guard(entityCards.length === EXPECT.entityCards, `I1 expected ${EXPECT.entityCards} entity cards, found ${entityCards.length}`);
  const votes = entityCards.reduce((s, c) => s + c.votes, 0);
  const views = entityCards.reduce((s, c) => s + c.views, 0);
  guard(votes === EXPECT.votes && views === EXPECT.views,
    `I2 entity-card totals votes ${votes} / views ${views}, expected ${EXPECT.votes} / ${EXPECT.views}`);
  return { entityCards, ideaCids, votes, views };
}

// ------------------------------------------------------------------- SQL helpers
type Q = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;
const one = async (q: Q, sql: string, params: unknown[] = []) => Number((await q(sql, params)).rows[0].n);

// Fingerprint of every column this script must not change, over ALL entities.
const FROZEN_FP = `
  select count(*)::int as n, md5(coalesce(string_agg(
    concat_ws('|', id, entity_type, name, slug, imdb_name_id, imdb_title_id, wikipedia_article_title,
      wikipedia_page_url, wikipedia_image_url, content_kind, trial_count, legacy_cid, description,
      needs_review, review_reason, source, nullif(metadata - '${MARKER}', '{}'::jsonb)::text, created_at, last_updated),
    ',' order by id), '')) as h
  from entities`;
// Full fingerprint of rows this script must not touch at all.
const OTHER_FP = `
  select count(*)::int as n, md5(coalesce(string_agg(x::text, ',' order by x.id), '')) as h
  from entities x where legacy_cid is null`;

type Before = { id: string; cid: number; shown: number; positive: number; trial: number; marked: boolean; name: string; source: string };

async function postChecks(q: Q, ctx: {
  cards: Map<number, Card>; before: Map<number, Before>; toApply: Set<number>;
  frozen: { n: number; h: string }; other: { n: number; h: string };
}) {
  const fails: string[] = [];
  const check = (label: string, cond: boolean, extra = "") => {
    console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${extra ? ` (${extra})` : ""}`);
    if (!cond) fails.push(label);
  };
  const rows = (await q(`
    select legacy_cid::int as cid, shown_count::int as shown, positive_count::int as positive, trial_count::int as trial,
      metadata->'${MARKER}' as marker
    from entities where legacy_cid is not null`)).rows;
  const after = new Map<number, { shown: number; positive: number; trial: number; marker: unknown }>();
  for (const r of rows) after.set(r.cid, r);

  let wrongCounters = 0, decreased = 0, trialMoved = 0, badMarker = 0;
  for (const [cid, b] of ctx.before) {
    const a = after.get(cid);
    const c = ctx.cards.get(cid)!;
    if (!a) { wrongCounters++; continue; }
    const add = ctx.toApply.has(cid);
    if (a.positive !== b.positive + (add ? c.votes : 0) || a.shown !== b.shown + (add ? c.views : 0)) wrongCounters++;
    if (a.positive < b.positive || a.shown < b.shown) decreased++;
    if (a.trial !== b.trial) trialMoved++;
    const m = a.marker;
    if (!Array.isArray(m) || m.length !== 1 || m[0] !== cid) badMarker++;
  }
  check(`Q1 every card row: positive_count += votes, shown_count += views exactly once`, wrongCounters === 0, `${wrongCounters} wrong`);
  check("Q2 no counter decreased (NFR-2)", decreased === 0, `${decreased}`);
  check("Q3 trial_count unchanged", trialMoved === 0, `${trialMoved} moved`);
  check(`Q4 all ${EXPECT.entityCards} card rows carry ${MARKER} = [own cid]`, badMarker === 0 && after.size === EXPECT.entityCards, `${badMarker} bad / ${after.size} rows`);

  const frozen = (await q(FROZEN_FP)).rows[0];
  check("Q5 no other column changed on any entity (incl. last_updated, other metadata keys)",
    frozen.n === ctx.frozen.n && frozen.h === ctx.frozen.h, `${frozen.n} rows`);
  const other = (await q(OTHER_FP)).rows[0];
  check("Q6 entities without legacy_cid untouched", other.n === ctx.other.n && other.h === ctx.other.h, `${other.n} rows`);

  const dustCols = await one(q, `select count(*)::int n from information_schema.columns where column_name ilike '%magic%dust%'`);
  const dustKeys = await one(q, `select count(*)::int n from entities where metadata::text ilike '%magic%dust%'`);
  check("Q7 magic_dust stored nowhere (no column, no metadata key)", dustCols === 0 && dustKeys === 0, `${dustCols} columns / ${dustKeys} rows`);
  return fails;
}

// ----------------------------------------------------------------------- main
async function main() {
  console.log(`merge-engagement (Task 15) — ${APPLY ? "APPLY" : "DRY RUN (rolls back)"}`);
  console.log(`outputs: ${OUTPUTS}`);
  const input = loadInputs();
  const cards = new Map(input.entityCards.map((c) => [c.cid, c]));
  console.log(`inputs OK: ${input.entityCards.length} entity cards, votes ${input.votes}, views ${input.views} (magic_dust ignored)`);

  const client = new Client({ connectionString: url });
  await client.connect();
  const q: Q = (sql, params) => client.query(sql, params as unknown[]);
  let committed = false;
  try {
    await q("BEGIN");
    await q("SET LOCAL lock_timeout = '10s'");
    // PSCL voting waits the second or two this takes; it can't interleave a +1.
    await q("LOCK TABLE entities IN SHARE ROW EXCLUSIVE MODE");

    // ---- D1: Task 14 is done
    const rows = (await q(`
      select id, legacy_cid::int as cid, name, source, shown_count::int as shown, positive_count::int as positive,
        trial_count::int as trial, jsonb_typeof(metadata) as mtype, metadata->'${MARKER}' as marker
      from entities where legacy_cid is not null`)).rows;
    const before = new Map<number, Before>();
    for (const r of rows) {
      guard(!input.ideaCids.has(r.cid), `D1 entity ${r.id} carries idea card cid ${r.cid}`);
      guard(cards.has(r.cid), `D1 entity ${r.id} carries cid ${r.cid}, which is not a card of this graph`);
      guard(!before.has(r.cid), `D1 cid ${r.cid} is on more than one entity`);
      // ---- D2: metadata shape and marker
      guard(r.mtype === null || r.mtype === "object", `D2 entity ${r.id} (cid ${r.cid}) metadata is a JSON ${r.mtype}, not an object`);
      let marked = false;
      if (r.marker !== null && r.marker !== undefined) {
        guard(Array.isArray(r.marker), `D2 entity ${r.id} (cid ${r.cid}) ${MARKER} is not an array`);
        guard((r.marker as unknown[]).every((x) => x === r.cid), `D2 entity ${r.id} (cid ${r.cid}) ${MARKER} holds another cid: ${JSON.stringify(r.marker)}`);
        marked = (r.marker as unknown[]).length > 0;
      }
      before.set(r.cid, { id: r.id, cid: r.cid, shown: r.shown, positive: r.positive, trial: r.trial, marked, name: r.name, source: r.source });
    }
    const missing = input.entityCards.filter((c) => !before.has(c.cid));
    guard(missing.length === 0, `D1 ${missing.length} card(s) have no entity yet (first: cid ${missing[0]?.cid} "${missing[0]?.name}"). Run Task 14 (import-graph.ts) first.`);

    const frozen = (await q(FROZEN_FP)).rows[0];
    const other = (await q(OTHER_FP)).rows[0];

    // ---- write: one UPDATE, marker checked again in SQL so a row is never added to twice
    const toApply = new Set([...before.values()].filter((b) => !b.marked).map((b) => b.cid));
    const apply = input.entityCards.filter((c) => toApply.has(c.cid));
    const upd = await q(`
      update entities e set
        positive_count = e.positive_count + m.votes,
        shown_count    = e.shown_count + m.views,
        metadata = coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('${MARKER}',
          coalesce(e.metadata->'${MARKER}', '[]'::jsonb) || jsonb_build_array(m.cid))
      from unnest($1::int[], $2::int[], $3::int[]) as m(cid, votes, views)
      where e.legacy_cid = m.cid
        and not coalesce(e.metadata->'${MARKER}', '[]'::jsonb) @> jsonb_build_array(m.cid)`,
    [apply.map((c) => c.cid), apply.map((c) => c.votes), apply.map((c) => c.views)]);

    const sum = (list: Card[], k: "votes" | "views") => list.reduce((s, c) => s + c[k], 0);
    const matched = [...before.values()].filter((b) => b.source !== "icebreaker_2018");
    const appliedMatched = apply.filter((c) => before.get(c.cid)!.source !== "icebreaker_2018");
    const appliedNew = apply.filter((c) => before.get(c.cid)!.source === "icebreaker_2018");
    console.log("\nWrites this run:");
    const line = (label: string, v: number | string | null) => console.log(`  ${(label + ":").padEnd(44)} ${v ?? 0}`);
    line("rows updated", upd.rowCount);
    line("  summed onto matched live rows", appliedMatched.length);
    line("  seeded onto imported icebreaker_2018 rows", appliedNew.length);
    line("rows skipped (marker already set)", before.size - toApply.size);
    line("positive_count added (votes)", sum(apply, "votes"));
    line("shown_count added (views)", sum(apply, "views"));
    if (appliedMatched.length) {
      console.log(`  matched live rows (shown / positive, before → after; trial unchanged):`);
      for (const b of matched.sort((x, y) => x.name.localeCompare(y.name))) {
        const c = cards.get(b.cid)!;
        const add = toApply.has(b.cid);
        console.log(`    cid ${String(b.cid).padEnd(5)} ${b.name.padEnd(32)} ${b.shown} / ${b.positive} → ` +
          `${b.shown + (add ? c.views : 0)} / ${b.positive + (add ? c.votes : 0)}  (trial ${b.trial})`);
      }
    }
    guard((upd.rowCount ?? 0) === toApply.size, `W1 updated ${upd.rowCount} rows, expected ${toApply.size}`);

    console.log("\nPost-checks:");
    const fails = await postChecks(q, { cards, before, toApply, frozen, other });
    const totals = (await q(`select concat_ws('/', sum(shown_count), sum(trial_count), sum(positive_count)) s from entities where entity_type='person'`)).rows[0].s;
    console.log(`  person totals now (shown/trial/positive): ${totals}`);
    if (fails.length) throw new GuardError(`${fails.length} post-check(s) failed: ${fails.join("; ")}`);

    if (APPLY) { await q("COMMIT"); committed = true; console.log("\nCOMMITTED. ALL PASS."); }
    else { await q("ROLLBACK"); console.log("\nDRY RUN — ALL PASS, rolled back. Re-run with --apply to commit."); }
  } catch (err) {
    if (!committed) await q("ROLLBACK").catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\nABORTED, nothing committed: ${msg}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof GuardError ? `ABORTED before connecting: ${err.message}` : err);
  process.exit(1);
});
