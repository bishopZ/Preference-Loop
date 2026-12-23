/**
 * import-graph.ts — Build Plan Task 14 (Neo4j Knowledge Graph Recovery):
 * the one-shot, re-runnable importer for the recovered Icebreaker graph
 * (Design §4.3, FR-2.4 / FR-2.11, ADR-DSN-03 / ADR-DSN-04).
 *
 * What it writes (one transaction, DRY RUN by default):
 *   1. 1,402 non-idea cards → `entities`
 *        - an unambiguous exact name match onto a live person/content entity
 *          (the Task 10 normalizer, approved at Checkpoint C: 3 person + 12
 *          content) only gets `legacy_cid` set; no other column of a live row
 *          is touched;
 *        - every other card (fuzzy, ambiguous and new all default to insert,
 *          over-split never over-merge) is inserted with
 *          source='icebreaker_2018', its card type, description, and
 *          needs_review / review_reason from the export (FR-2.11).
 *   2. 334 idea cards → `dimensions` (legacy_cid, name, description,
 *      needs_review / review_reason).
 *   3. Owner-reviewed parent map (Task 11, outputs/dimension-parent-map.json)
 *      → `dimensions.parent_id` (333 set, ≤ 350).
 *   4. Tag edges (dimension ↔ non-idea card, either direction) →
 *      `entity_dimensions` with `legacy_rel_type`. 5,817 raw edges collapse to
 *      5,681 distinct (entity, dimension) pairs because the table's key is the
 *      pair (BD-14.1); a pair seen as both CONTAINS and CONNECTS_TO keeps
 *      CONTAINS.
 *
 * What it does NOT write: engagement counters (Task 15, scripts/merge-engagement.ts;
 * P6 accepts counters on rows that carry Task 15's marker, so a re-run after
 * Task 15 still passes), image URLs (Task 16, scripts/merge-images.ts; P6 accepts
 * Wikimedia Commons links for the same reason),
 * `wikipedia_article_title` (never), the 1,991 entity↔entity edges and the 96
 * idea CONNECTS_TO idea edges (non-goals), `magic_dust`, Member nodes.
 *
 * Idempotency (ADR-DSN-03): rows are keyed on `legacy_cid`; inserts are
 * ON CONFLICT DO NOTHING, `parent_id` is only set where NULL, tag rows are
 * keyed on (entity_id, dimension_id). A second run writes nothing. Existing
 * rows are never rewritten, so an owner edit made after the import survives a
 * re-run.
 *
 * Guards (abort before any write, exit 1):
 *   I1–I6  input contract: 1,736 cards (1,402 + 334), card types fit the
 *          EntityType enum, no Member / credential columns (AC-10), 5,817 tag
 *          edges → 5,681 pairs, 350 taxonomy edges, parent map is a 334-node
 *          tree with 333 parents.
 *   D1–D4  database state: every existing legacy_cid belongs to this graph and
 *          to the right table / type; no dimension name collides with a row
 *          outside the import; no live entity is claimed by two cards.
 *   M1     the match classes equal the approved name-match report (person 3
 *          exact / 0 fuzzy / 0 ambiguous, content 12 / 0 / 0). If live rows
 *          changed since 2026-11-21 the run stops and prints the difference.
 *          --allow-match-drift lets it continue (fuzzy / ambiguous still
 *          insert new, never merge).
 * Post-checks (inside the transaction; any failure rolls everything back):
 *   P1–P9  see `postChecks()`.
 *
 * Run (from the RE repo root), against the CLONE first:
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/import-graph.ts            # dry run, rolls back
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/import-graph.ts --apply    # commits
 *
 * Options:
 *   --apply               commit (default: dry run, ROLLBACK)
 *   --outputs <dir>       recovery outputs dir
 *                         (default "<cwd>/../Neo4j Knowledge Graph Recovery/outputs")
 *   --allow-match-drift   continue when guard M1 fails
 *
 * Exit codes: 0 ok · 1 guard or post-check failed (nothing committed) · 2 usage.
 */

import fs from "node:fs";
import path from "node:path";
import pg from "pg";
const { Client } = pg;

// ---------------------------------------------------------------- constants
const SOURCE = "icebreaker_2018";
const ENTITY_TYPES = ["person", "content", "tribe", "place", "institution", "activity", "object"];
const MATCH_TYPES = ["person", "content"]; // the only types with live counterparts
const EXPECT = {
  cards: 1736,
  entityCards: 1402,
  ideaCards: 334,
  tagEdges: 5817,
  tagPairs: 5681,
  taxonomyEdges: 350,
  parentsSet: 333,
};
// Approved name-match report, Checkpoint C (outputs/name-match-report.md, 2026-11-21).
const APPROVED: Record<string, Record<MatchClass, number>> = {
  person: { exact: 3, fuzzy: 0, ambiguous: 0, new: 778 },
  content: { exact: 12, fuzzy: 0, ambiguous: 0, new: 119 },
};
const REL_PRECEDENCE = ["CONTAINS", "CONNECTS_TO"]; // BD-14.1

// --------------------------------------------------------------------- args
const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const ALLOW_DRIFT = argv.includes("--allow-match-drift");
const outIdx = argv.indexOf("--outputs");
const OUTPUTS = outIdx > -1
  ? path.resolve(argv[outIdx + 1] ?? "")
  : path.resolve(process.cwd(), "../Neo4j Knowledge Graph Recovery/outputs");
const known = new Set(["--apply", "--allow-match-drift", "--outputs"]);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--outputs") { i++; continue; }
  if (!known.has(argv[i])) { console.error(`Unknown argument: ${argv[i]}`); process.exit(2); }
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (point it at the CLONE first, not live).");
  process.exit(2);
}

class GuardError extends Error {}
const guard = (cond: boolean, msg: string) => { if (!cond) throw new GuardError(msg); };

// ------------------------------------------------- CSV (same as name-match.ts)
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

// -------------------------- normalizer (identical to name-match.ts, Task 10)
type Norm = { base: string; qualifier: string };
function normalize(raw: string): Norm {
  let s = raw.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  s = s.toLowerCase().replace(/\s+/g, " ").trim();
  let qualifier = "";
  const m = s.match(/^(.*\S)\s*\(([^()]+)\)\s*$/);
  if (m) { s = m[1].trim(); qualifier = m[2].trim(); }
  const stripPunct = (t: string) =>
    t
      .replace(/[^\p{L}\p{N}\s'-]/gu, "")
      .replace(/(^|\s)['-]+|['-]+(\s|$)/g, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
  return { base: stripPunct(s), qualifier: stripPunct(qualifier) };
}
function withinEditDistance1(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    edits++;
    if (edits > 1) return false;
    if (la === lb) { i++; j++; } else if (la > lb) { i++; } else { j++; }
  }
  edits += (la - i) + (lb - j);
  return edits <= 1;
}
type MatchClass = "exact" | "fuzzy" | "ambiguous" | "new";
type LiveRow = { id: string; name: string; base: string; qualifier: string; legacyCid: number | null };
function classify(g: Norm, idx: Map<string, LiveRow[]>): { cls: MatchClass; row: LiveRow | null; cands: LiveRow[] } {
  const exact = idx.get(g.base) ?? [];
  if (exact.length === 1) {
    const r = exact[0];
    if (g.qualifier && r.qualifier && g.qualifier !== r.qualifier) return { cls: "ambiguous", row: null, cands: [r] };
    return { cls: "exact", row: r, cands: [] };
  }
  if (exact.length > 1) {
    if (g.qualifier) {
      const q = exact.filter((r) => r.qualifier === g.qualifier);
      if (q.length === 1) return { cls: "exact", row: q[0], cands: [] };
    }
    return { cls: "ambiguous", row: null, cands: exact };
  }
  const fuzzy: LiveRow[] = [];
  for (const rows of idx.values()) for (const r of rows) {
    if (Math.abs(r.base.length - g.base.length) > 1) continue;
    if (!withinEditDistance1(g.base, r.base)) continue;
    if (g.qualifier && r.qualifier && g.qualifier !== r.qualifier) continue;
    fuzzy.push(r);
  }
  return fuzzy.length ? { cls: "fuzzy", row: null, cands: fuzzy } : { cls: "new", row: null, cands: [] };
}

// ------------------------------------------------------------- input model
type Card = {
  cid: number; type: string; name: string; description: string | null;
  needsReview: boolean; reviewReason: string | null;
};
type Assignment = { cid: number; name: string; parent_id: number | null; owner_renamed_from?: string };

// BD-14.2 (amended 2026-11-30): the 15 blank-name cards get a name guessed from
// what they sit inside and what they contain (the image file is emblematic, not
// the name). Type and needs_review stay as exported; review_reason gains
// "name-guessed". A blank card not listed here imports as "unnamed #<cid>".
const GUESSED_NAMES = new Map<number, string>([
  [179, "Hard Rock"],     // idea, under Rock: AC/DC, Led Zeppelin, ZZ Top (client-confirmed)
  [182, "Heavy Metal"],   // idea, under Rock: Metallica, Slipknot, Motörhead (client-confirmed)
  [205, "US President"],  // idea, under Politician: Washington … Obama, Trump
  [232, "Baseball"],      // idea, under Sports: Yankees, Babe Ruth, World Series
  [820, "Japan"],         // place, Nation in Asia: Tokyo
  [821, "France"],        // place, Nation in Europe / NATO: Paris
  [823, "Australia"],     // place, Nation + Continent: Sydney, Great Barrier Reef
  [825, "Russia"],        // place, Nation in Europe + Asia: Moscow, Stalin
  [826, "Germany"],       // place, Nation in Europe / NATO: Berlin, Angela Merkel
  [888, "Florida"],       // place, State in USA: Miami
  [890, "Georgia"],       // place, State in USA: Atlanta
  [892, "Massachusetts"], // place, State in USA: Boston, Amherst, Wellesley
  [894, "Texas"],         // place, State in USA: Dallas, Houston, Austin, San Antonio
  [900, "Colorado"],      // place, State in USA: Denver
  [1259, "Africa"],       // place, under Continent: Egypt, South Africa, Cape Town
]);
const placeholder = (cid: number) => `unnamed #${cid}`;

function loadInputs() {
  const nodesPath = path.join(OUTPUTS, "nodes.csv");
  const edgesPath = path.join(OUTPUTS, "edges.csv");
  const mapPath = path.join(OUTPUTS, "dimension-parent-map.json");
  for (const p of [nodesPath, edgesPath, mapPath]) guard(fs.existsSync(p), `I0 input missing: ${p}`);

  const nodesText = fs.readFileSync(nodesPath, "utf8");
  const header = nodesText.slice(0, nodesText.indexOf("\n")).toLowerCase();
  guard(!/email|pwd|password/.test(header), "I3 nodes.csv carries a credential column (AC-10)");
  const raw = parseCsv(nodesText);
  guard(raw.length === EXPECT.cards, `I1 expected ${EXPECT.cards} cards, found ${raw.length}`);
  guard(raw.every((r) => r.label === "Card"), "I3 a non-Card node (e.g. Member) is in nodes.csv (AC-10)");

  const assignments: Assignment[] = JSON.parse(fs.readFileSync(mapPath, "utf8")).assignments;
  const assignByCid = new Map(assignments.map((a) => [a.cid, a]));

  const cards = new Map<number, Card>();
  for (const r of raw) {
    const cid = Number(r.cid);
    guard(Number.isInteger(cid) && !cards.has(cid), `I1 bad or duplicate cid "${r.cid}"`);
    const idea = r.type === "idea";
    guard(idea || ENTITY_TYPES.includes(r.type), `I2 card ${cid} has type "${r.type}" outside EntityType`);
    let name = r.name.trim();
    const a = assignByCid.get(cid);
    if (idea && a?.owner_renamed_from && a.name) name = a.name.trim(); // owner rename (Moskow → Moscow, Checkpoint C)
    let reviewReason = r.review_reason.trim() || null;
    if (!name) {
      const guess = GUESSED_NAMES.get(cid);
      name = guess ?? placeholder(cid);
      if (guess) reviewReason = reviewReason ? `${reviewReason};name-guessed` : "name-guessed";
    }
    guard(!GUESSED_NAMES.has(cid) || !r.name.trim(), `I2 card ${cid} has a guessed name but the export names it "${r.name.trim()}"`);
    cards.set(cid, {
      cid, type: r.type, name,
      description: r.description.trim() || null,
      needsReview: r.needs_review === "True",
      reviewReason,
    });
  }
  const ideas = [...cards.values()].filter((c) => c.type === "idea");
  const entityCards = [...cards.values()].filter((c) => c.type !== "idea");
  guard(ideas.length === EXPECT.ideaCards, `I1 expected ${EXPECT.ideaCards} idea cards, found ${ideas.length}`);
  guard(entityCards.length === EXPECT.entityCards, `I1 expected ${EXPECT.entityCards} entity cards, found ${entityCards.length}`);
  const ideaNames = new Set<string>();
  for (const c of ideas) { guard(!ideaNames.has(c.name), `I2 duplicate dimension name "${c.name}"`); ideaNames.add(c.name); }

  // Tag edges → distinct pairs (BD-14.1); taxonomy edges counted for the contract.
  const edges = parseCsv(fs.readFileSync(edgesPath, "utf8"));
  const pairRel = new Map<string, string>();
  let tagEdges = 0, taxonomyEdges = 0;
  for (const e of edges) {
    const sIdea = e.start_type === "idea", eIdea = e.end_type === "idea";
    if (sIdea && eIdea) { if (e.rel_type === "CONTAINS") taxonomyEdges++; continue; }
    if (!sIdea && !eIdea) continue; // entity↔entity: not imported
    tagEdges++;
    guard(REL_PRECEDENCE.includes(e.rel_type), `I4 unknown rel_type "${e.rel_type}"`);
    const dim = Number(sIdea ? e.start_cid : e.end_cid);
    const ent = Number(sIdea ? e.end_cid : e.start_cid);
    guard(cards.get(dim)?.type === "idea" && !!cards.get(ent) && cards.get(ent)?.type !== "idea",
      `I4 edge ${e.start_cid}->${e.end_cid} does not resolve to idea + entity cards`);
    const key = `${ent}:${dim}`;
    const prev = pairRel.get(key);
    if (!prev || REL_PRECEDENCE.indexOf(e.rel_type) < REL_PRECEDENCE.indexOf(prev)) pairRel.set(key, e.rel_type);
  }
  guard(tagEdges === EXPECT.tagEdges, `I4 expected ${EXPECT.tagEdges} tag edges, found ${tagEdges}`);
  guard(pairRel.size === EXPECT.tagPairs, `I4 expected ${EXPECT.tagPairs} distinct tag pairs, found ${pairRel.size}`);
  guard(taxonomyEdges === EXPECT.taxonomyEdges, `I5 expected ${EXPECT.taxonomyEdges} taxonomy edges, found ${taxonomyEdges}`);

  // Parent map: one entry per idea card, parents are idea cards, no cycles.
  guard(assignments.length === EXPECT.ideaCards && ideas.every((c) => assignByCid.has(c.cid)),
    "I6 parent map does not cover exactly the 334 idea cards");
  const parentOf = new Map<number, number>();
  for (const a of assignments) if (a.parent_id !== null) {
    guard(cards.get(a.parent_id)?.type === "idea", `I6 parent ${a.parent_id} of ${a.cid} is not an idea card`);
    parentOf.set(a.cid, a.parent_id);
  }
  guard(parentOf.size === EXPECT.parentsSet, `I6 expected ${EXPECT.parentsSet} parents, found ${parentOf.size}`);
  for (const start of parentOf.keys()) {
    const seen = new Set<number>([start]);
    let cur = parentOf.get(start);
    while (cur !== undefined) { guard(!seen.has(cur), `I6 parent cycle through ${cur}`); seen.add(cur); cur = parentOf.get(cur); }
  }

  const tags = [...pairRel.entries()].map(([k, rel]) => {
    const [ent, dim] = k.split(":").map(Number);
    return { ent, dim, rel };
  });
  return { cards, ideas, entityCards, tags, parentOf, rawTagEdges: tagEdges };
}

// ------------------------------------------------------------------- SQL helpers
type Q = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;
const one = async (q: Q, sql: string, params: unknown[] = []) => Number((await q(sql, params)).rows[0].n);

// Fingerprint of every non-import column of rows that existed before the run.
const LIVE_FP = `
  select count(*)::int as n, md5(coalesce(string_agg(
    concat_ws('|', id, entity_type, name, slug, imdb_name_id, imdb_title_id, wikipedia_article_title,
      wikipedia_page_url, wikipedia_image_url, content_kind, shown_count, trial_count, positive_count,
      description, needs_review, review_reason, source, metadata::text, created_at, last_updated),
    ',' order by id), '')) as h
  from entities where id = any($1::uuid[])`;

async function postChecks(q: Q, ctx: {
  liveIds: string[]; liveFp: { n: number; h: string }; linkedCids: Map<number, string>;
  entityCards: Card[]; ideas: Card[]; tags: { ent: number; dim: number; rel: string }[];
  parentOf: Map<number, number>; parentsDiffer: number; castBefore: number; puzzlesBefore: number; pscl: string;
}) {
  const fails: string[] = [];
  const check = (label: string, cond: boolean, extra = "") => {
    console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${extra ? ` (${extra})` : ""}`);
    if (!cond) fails.push(label);
  };
  const nInserted = ctx.entityCards.length - ctx.linkedCids.size;

  const dims = await one(q, `select count(*)::int n from dimensions where legacy_cid is not null`);
  check(`P1 dimensions with legacy_cid = ${EXPECT.ideaCards}`, dims === EXPECT.ideaCards, `${dims}`);

  const ents = await one(q, `select count(*)::int n from entities where legacy_cid is not null`);
  const icb = await one(q, `select count(*)::int n from entities where source = $1`, [SOURCE]);
  check(`P2 entities with legacy_cid = ${EXPECT.entityCards}; inserted ${SOURCE} rows = ${nInserted}`,
    ents === EXPECT.entityCards && icb === nInserted, `${ents} / ${icb}`);

  const typeMismatch = await one(q, `
    select count(*)::int n from entities e
    join unnest($1::int[], $2::text[]) m(cid, t) on m.cid = e.legacy_cid
    where e.entity_type::text <> m.t`,
  [ctx.entityCards.map((c) => c.cid), ctx.entityCards.map((c) => c.type)]);
  check("P3 every imported/linked entity has its card's type", typeMismatch === 0, `${typeMismatch} mismatched`);

  const tagRows = await one(q, `
    select count(*)::int n from entity_dimensions ed
    join entities e on e.id = ed.entity_id join dimensions d on d.id = ed.dimension_id
    join unnest($1::int[], $2::int[], $3::text[]) m(ecid, dcid, rel)
      on m.ecid = e.legacy_cid and m.dcid = d.legacy_cid and m.rel = ed.legacy_rel_type`,
  [ctx.tags.map((t) => t.ent), ctx.tags.map((t) => t.dim), ctx.tags.map((t) => t.rel)]);
  check(`P4 entity_dimensions holds all ${EXPECT.tagPairs} tag pairs with their legacy_rel_type`, tagRows === EXPECT.tagPairs, `${tagRows}`);

  const pc = [...ctx.parentOf.entries()];
  const parentsOk = await one(q, `
    select count(*)::int n from dimensions d join dimensions p on p.id = d.parent_id
    join unnest($1::int[], $2::int[]) m(cid, pcid) on m.cid = d.legacy_cid and m.pcid = p.legacy_cid`,
  [pc.map((x) => x[0]), pc.map((x) => x[1])]);
  const parentsSet = await one(q, `select count(*)::int n from dimensions where legacy_cid is not null and parent_id is not null`);
  // A parent an owner changed after an earlier import is left alone (counted in parentsDiffer).
  check(`P5 parent_id matches the reviewed map (${EXPECT.parentsSet} set, ≤ 350)`,
    parentsOk + ctx.parentsDiffer === EXPECT.parentsSet && parentsSet === EXPECT.parentsSet,
    `${parentsOk} match / ${ctx.parentsDiffer} owner-changed / ${parentsSet} set`);

  const dirty = await one(q, `
    select count(*)::int n from entities where source = $1 and (
      wikipedia_article_title is not null or wikipedia_page_url is not null
      or wikipedia_image_url not like 'https://upload.wikimedia.org/wikipedia/commons/%'
      or imdb_name_id is not null or imdb_title_id is not null or content_kind is not null
      or trial_count <> 0
      or ((shown_count <> 0 or positive_count <> 0) and not coalesce(metadata ? 'engagement_applied_cids', false)))`, [SOURCE]);
  const dimImg = await one(q, `select count(*)::int n from dimensions where legacy_cid is not null and wikipedia_image_url not like 'https://upload.wikimedia.org/wikipedia/commons/%'`);
  check("P6 importer wrote no counters, images, article titles or IMDb ids (Tasks 15/16 own those; counters set by Task 15 carry its marker, images set by Task 16 are Commons links)", dirty === 0 && dimImg === 0, `${dirty} entities / ${dimImg} dimensions`);

  const after = (await q(LIVE_FP, [ctx.liveIds])).rows[0];
  check("P7 pre-existing entities unchanged apart from legacy_cid", after.n === ctx.liveFp.n && after.h === ctx.liveFp.h,
    `${after.n} rows`);
  const linkedOk = await one(q, `
    select count(*)::int n from entities e join unnest($1::int[], $2::uuid[]) m(cid, id) on m.id = e.id and m.cid = e.legacy_cid`,
  [[...ctx.linkedCids.keys()], [...ctx.linkedCids.values()]]);
  check(`P8 the ${ctx.linkedCids.size} name-matched live entities carry their card's legacy_cid`, linkedOk === ctx.linkedCids.size, `${linkedOk}`);

  const cast = await one(q, `select count(*)::int n from entity_cast`);
  const puzzles = await one(q, `select count(*)::int n from puzzles`);
  const pscl = (await q(`select concat_ws('/', sum(shown_count), sum(trial_count), sum(positive_count)) s from entities where entity_type='person'`)).rows[0].s;
  check("P9 entity_cast, puzzles and PSCL totals unchanged", cast === ctx.castBefore && puzzles === ctx.puzzlesBefore && pscl === ctx.pscl,
    `cast ${cast}, puzzles ${puzzles}, PSCL ${pscl}`);
  return fails;
}

// ----------------------------------------------------------------------- main
async function main() {
  console.log(`import-graph (Task 14) — ${APPLY ? "APPLY" : "DRY RUN (rolls back)"}`);
  console.log(`outputs: ${OUTPUTS}`);
  const input = loadInputs();
  const { cards, ideas, entityCards, tags, parentOf } = input;
  console.log(`inputs OK: ${entityCards.length} entity cards, ${ideas.length} idea cards, ` +
    `${input.rawTagEdges} tag edges → ${tags.length} pairs, ${parentOf.size} parents`);

  const client = new Client({ connectionString: url });
  await client.connect();
  const q: Q = (sql, params) => client.query(sql, params as unknown[]);
  let committed = false;
  try {
    await q("BEGIN");
    await q("SET LOCAL lock_timeout = '10s'");
    // Writers (PSCL voting, Movie Game ingest) wait for the few seconds this takes.
    await q("LOCK TABLE entities, dimensions, entity_dimensions IN SHARE ROW EXCLUSIVE MODE");

    // ---- D1–D3: existing state
    const linkedRows = (await q(`select id, legacy_cid, entity_type::text as t, source from entities where legacy_cid is not null`)).rows;
    const byCid = new Map<number, { id: string; t: string; source: string }>();
    for (const r of linkedRows) {
      const c = cards.get(Number(r.legacy_cid));
      guard(!!c && c.type !== "idea", `D1 entities.legacy_cid ${r.legacy_cid} is not a non-idea card of this graph`);
      guard(c!.type === r.t, `D1 entity ${r.id} (legacy_cid ${r.legacy_cid}) is ${r.t}, card is ${c!.type}`);
      byCid.set(Number(r.legacy_cid), { id: r.id, t: r.t, source: r.source });
    }
    const dimRows = (await q(`select id, legacy_cid, name from dimensions`)).rows;
    const dimByCid = new Map<number, string>();
    const dimNames = new Map<string, number | null>();
    for (const r of dimRows) {
      if (r.legacy_cid !== null) {
        guard(cards.get(Number(r.legacy_cid))?.type === "idea", `D2 dimensions.legacy_cid ${r.legacy_cid} is not an idea card of this graph`);
        dimByCid.set(Number(r.legacy_cid), r.id);
      }
      dimNames.set(r.name, r.legacy_cid === null ? null : Number(r.legacy_cid));
    }
    for (const c of ideas) {
      if (dimByCid.has(c.cid)) continue;
      guard(!dimNames.has(c.name), `D3 dimension name "${c.name}" already used by another row (legacy_cid ${dimNames.get(c.name)})`);
    }

    // ---- name match (Task 10 rules) against pre-existing person/content entities
    const liveRows = (await q(`select id, entity_type::text as t, name, legacy_cid from entities where source <> $1 and entity_type in ('person','content')`, [SOURCE])).rows;
    const idx: Record<string, Map<string, LiveRow[]>> = { person: new Map(), content: new Map() };
    for (const r of liveRows) {
      const n = normalize(r.name);
      const row: LiveRow = { id: r.id, name: r.name, base: n.base, qualifier: n.qualifier, legacyCid: r.legacy_cid === null ? null : Number(r.legacy_cid) };
      const list = idx[r.t].get(n.base) ?? [];
      list.push(row);
      idx[r.t].set(n.base, list);
    }
    const counts: Record<string, Record<MatchClass, number>> = {
      person: { exact: 0, fuzzy: 0, ambiguous: 0, new: 0 }, content: { exact: 0, fuzzy: 0, ambiguous: 0, new: 0 },
    };
    const toLink: { cid: number; id: string; card: string; live: string }[] = [];
    const linkedCids = new Map<number, string>(); // cid → live entity id (already linked or linking now)
    const review: string[] = [];
    const claimedBy = new Map<string, number>();
    for (const c of entityCards) {
      const existing = byCid.get(c.cid);
      if (!MATCH_TYPES.includes(c.type)) continue;
      if (existing) { // already imported on an earlier run: keep its original class
        const cls: MatchClass = existing.source === SOURCE ? "new" : "exact";
        counts[c.type][cls]++;
        if (cls === "exact") { linkedCids.set(c.cid, existing.id); claimedBy.set(existing.id, c.cid); }
        continue;
      }
      const res = classify(normalize(c.name), idx[c.type]);
      counts[c.type][res.cls]++;
      if (res.cls === "exact" && res.row) {
        guard(res.row.legacyCid === null, `D4 live entity ${res.row.id} "${res.row.name}" already linked to cid ${res.row.legacyCid}, card ${c.cid} also matches it`);
        guard(!claimedBy.has(res.row.id), `D4 live entity ${res.row.id} "${res.row.name}" matched by cards ${claimedBy.get(res.row.id)} and ${c.cid}`);
        claimedBy.set(res.row.id, c.cid);
        toLink.push({ cid: c.cid, id: res.row.id, card: c.name, live: res.row.name });
        linkedCids.set(c.cid, res.row.id);
      } else if (res.cls === "fuzzy" || res.cls === "ambiguous") {
        review.push(`${res.cls} ${c.type} cid ${c.cid} "${c.name}" ~ ${res.cands.map((r) => `"${r.name}" ${r.id}`).join("; ")} → insert new`);
      }
    }
    console.log("\nName match (Task 10 rules) vs approved report:");
    let drift = false;
    for (const t of MATCH_TYPES) {
      const got = counts[t], want = APPROVED[t];
      const same = (Object.keys(want) as MatchClass[]).every((k) => got[k] === want[k]);
      if (!same) drift = true;
      console.log(`  ${t}: exact ${got.exact} · fuzzy ${got.fuzzy} · ambiguous ${got.ambiguous} · new ${got.new}` +
        `  (approved ${want.exact}/${want.fuzzy}/${want.ambiguous}/${want.new}) ${same ? "OK" : "DIFFERS"}`);
    }
    for (const line of review) console.log(`  ${line}`);
    if (toLink.length) {
      console.log(`  linking ${toLink.length} exact match(es) by legacy_cid:`);
      for (const l of toLink) console.log(`    cid ${l.cid} "${l.card}" → ${l.id} "${l.live}"`);
    }
    if (drift && !ALLOW_DRIFT) {
      throw new GuardError("M1 match classes differ from the approved name-match report (Checkpoint C). Nothing written. " +
        "Review the lines above; re-run with --allow-match-drift only if the owner accepts them.");
    }

    // ---- fingerprints before writing
    const liveIds = (await q(`select id from entities`)).rows.map((r) => r.id as string);
    const liveFp = (await q(LIVE_FP, [liveIds])).rows[0];
    const castBefore = await one(q, `select count(*)::int n from entity_cast`);
    const puzzlesBefore = await one(q, `select count(*)::int n from puzzles`);
    const pscl = (await q(`select concat_ws('/', sum(shown_count), sum(trial_count), sum(positive_count)) s from entities where entity_type='person'`)).rows[0].s;

    // ---- writes
    let linked = 0;
    for (const l of toLink) {
      linked += (await q(`update entities set legacy_cid = $1 where id = $2 and legacy_cid is null`, [l.cid, l.id])).rowCount ?? 0;
    }
    const ins = entityCards.filter((c) => !byCid.has(c.cid) && !linkedCids.has(c.cid));
    const insE = await q(`
      insert into entities (entity_type, name, description, needs_review, review_reason, source, legacy_cid)
      select t::"EntityType", n, d, nr, rr, $6, cid
      from unnest($1::text[], $2::text[], $3::text[], $4::bool[], $5::text[], $7::int[]) as m(t, n, d, nr, rr, cid)
      on conflict (legacy_cid) do nothing`,
    [ins.map((c) => c.type), ins.map((c) => c.name), ins.map((c) => c.description), ins.map((c) => c.needsReview),
      ins.map((c) => c.reviewReason), SOURCE, ins.map((c) => c.cid)]);
    const newDims = ideas.filter((c) => !dimByCid.has(c.cid));
    const insD = await q(`
      insert into dimensions (legacy_cid, name, description, needs_review, review_reason)
      select * from unnest($1::int[], $2::text[], $3::text[], $4::bool[], $5::text[])
      on conflict (legacy_cid) do nothing`,
    [newDims.map((c) => c.cid), newDims.map((c) => c.name), newDims.map((c) => c.description),
      newDims.map((c) => c.needsReview), newDims.map((c) => c.reviewReason)]);
    const pc = [...parentOf.entries()];
    const par = await q(`
      update dimensions d set parent_id = p.id
      from unnest($1::int[], $2::int[]) as m(cid, pcid) join dimensions p on p.legacy_cid = m.pcid
      where d.legacy_cid = m.cid and d.parent_id is null`, [pc.map((x) => x[0]), pc.map((x) => x[1])]);
    const differs = await one(q, `
      select count(*)::int n from dimensions d join dimensions p on p.id = d.parent_id
      join unnest($1::int[], $2::int[]) as m(cid, pcid) on m.cid = d.legacy_cid
      where p.legacy_cid is distinct from m.pcid`, [pc.map((x) => x[0]), pc.map((x) => x[1])]);
    const insT = await q(`
      insert into entity_dimensions (entity_id, dimension_id, legacy_rel_type)
      select e.id, d.id, m.rel
      from unnest($1::int[], $2::int[], $3::text[]) as m(ecid, dcid, rel)
      join entities e on e.legacy_cid = m.ecid join dimensions d on d.legacy_cid = m.dcid
      on conflict (entity_id, dimension_id) do nothing`,
    [tags.map((t) => t.ent), tags.map((t) => t.dim), tags.map((t) => t.rel)]);

    console.log("\nWrites this run:");
    const line = (label: string, v: number | null) => console.log(`  ${(label + ":").padEnd(40)} ${v ?? 0}`);
    line("live entities linked (legacy_cid set)", linked);
    line(`entities inserted (${SOURCE})`, insE.rowCount);
    line("dimensions inserted", insD.rowCount);
    line("dimensions.parent_id set", par.rowCount);
    line("entity_dimensions inserted", insT.rowCount);
    if (differs) console.log(`  note: ${differs} dimension(s) already have a different parent than the map; left alone`);
    const flagged = await one(q, `select (select count(*) from entities where source=$1 and needs_review) + (select count(*) from dimensions where legacy_cid is not null and needs_review) as n`, [SOURCE]);
    line("rows imported with needs_review=true", flagged);

    console.log("\nPost-checks:");
    const fails = await postChecks(q, { liveIds, liveFp, linkedCids, entityCards, ideas, tags, parentOf, parentsDiffer: differs, castBefore, puzzlesBefore, pscl });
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
