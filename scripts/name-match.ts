/**
 * name-match.ts — Task 10 (Neo4j Knowledge Graph Recovery build plan)
 *
 * Implements the name-match report design in Design §4.2 (FR-2.5/2.6, AC-4 —
 * the hard gate). Compares the recovered Icebreaker graph's `person` / `content`
 * cards against the LIVE `people` / `shows` tables and classifies every graph
 * card as exact / fuzzy / ambiguous / new. Emits `outputs/name-match-report.md`
 * for the owner to review at Checkpoint C (E-05). The importer never merges
 * silently — this script only reports; no row in `people` / `shows` is written,
 * updated, or deleted.
 *
 * Biased to over-split, never over-merge (Design §4.2): only unambiguous exact
 * matches merge; anything with more than one live candidate, or a qualifier
 * mismatch, is listed for owner review rather than guessed at.
 *
 * Normalization pipeline (applied identically to both graph and live names):
 *   1. Unicode NFKD + strip diacritics       (Motörhead -> motorhead)
 *   2. Lowercase; collapse internal whitespace
 *   3. Strip a trailing parenthetical qualifier into a separate field
 *      (Prince (musician) -> base "prince", qualifier "musician")
 *   4. Strip punctuation except intra-word apostrophes and hyphens
 *
 * Match classes (per collision class: 781 graph `person` vs live `people`,
 * 131 graph `content` vs live `shows`):
 *   exact     — normalized base matches exactly one live row, and the
 *               qualifier (if either side has one) does not conflict.
 *               -> merge onto that live row, set legacy_cid (Task 12/14, not here).
 *   fuzzy     — normalized base has no exact live match, but a live base is
 *               within edit-distance <= 1 and qualifiers do not conflict.
 *               -> listed for owner review, default = do NOT merge.
 *   ambiguous — normalized base matches more than one live row and the
 *               qualifier cannot uniquely disambiguate, OR an exact base
 *               match has a genuinely conflicting (non-empty, different)
 *               qualifier on both sides.
 *               -> listed in full, default = insert-new (over-split).
 *   new       — no exact or fuzzy live match.
 *               -> insert as new entity.
 *
 * Read-only against `people` / `shows` (SELECT only). Reads the recovered
 * export from outputs/nodes.csv. Writes outputs/name-match-report.md.
 *
 * Run (from the RE repo root), with DATABASE_URL reachable from wherever you run this:
 *   cd "initiatives/Time2Magic/Recommendation Engine/repo"
 *   node --env-file=.env --experimental-strip-types scripts/name-match.ts
 *   # or, if tsx works in your environment:
 *   npx tsx --env-file=.env scripts/name-match.ts
 *
 * Optional args:
 *   --outputs <dir>   path to the recovery outputs dir
 *                     (default: "<cwd>/../Neo4j Knowledge Graph Recovery/outputs")
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import pg from "pg";
const { Client } = pg;

// ---- CSV parsing (RFC-4180 minimal: quotes + embedded commas/newlines) ----
// (identical to scripts/dimension-tree-check.ts, Task 11 — kept in sync deliberately)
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

// ---- normalization pipeline (Design §4.2, steps 1-4) ----
type Norm = { base: string; qualifier: string };

function normalize(raw: string): Norm {
  // 1. NFKD + strip diacritics
  let s = raw.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  // 2. lowercase + collapse whitespace
  s = s.toLowerCase().replace(/\s+/g, " ").trim();
  // 3. strip a trailing parenthetical qualifier, e.g. "prince (musician)"
  let qualifier = "";
  const m = s.match(/^(.*\S)\s*\(([^()]+)\)\s*$/);
  if (m) {
    s = m[1].trim();
    qualifier = m[2].trim();
  }
  // 4. strip punctuation except intra-word apostrophes and hyphens
  const stripPunct = (t: string) =>
    t
      .replace(/[^\p{L}\p{N}\s'-]/gu, "")
      .replace(/(^|\s)['-]+|['-]+(\s|$)/g, "$1$2") // drop leading/trailing stray ' or -
      .replace(/\s+/g, " ")
      .trim();
  s = stripPunct(s);
  qualifier = stripPunct(qualifier);
  return { base: s, qualifier };
}

// ---- edit distance <= 1 check (bounded, no full DP needed) ----
function withinEditDistance1(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    edits++;
    if (edits > 1) return false;
    if (la === lb) { i++; j++; }            // substitution
    else if (la > lb) { i++; }               // deletion from a
    else { j++; }                            // deletion from b
  }
  edits += (la - i) + (lb - j);
  return edits <= 1;
}

// ---- live-side row shape ----
type LiveRow = { id: string; rawName: string; base: string; qualifier: string };
type MatchClass = "exact" | "fuzzy" | "ambiguous" | "new";
type GraphMatch = {
  cid: number;
  cardName: string;
  qualifier: string;
  matchClass: MatchClass;
  liveId: string | null;
  liveName: string | null;
  candidates: Array<{ id: string; name: string }>; // populated for fuzzy/ambiguous
};

function classify(g: Norm, liveByBase: Map<string, LiveRow[]>): {
  matchClass: MatchClass;
  liveId: string | null;
  liveName: string | null;
  candidates: Array<{ id: string; name: string }>;
} {
  const exactRows = liveByBase.get(g.base) ?? [];

  if (exactRows.length > 0) {
    if (exactRows.length === 1) {
      const row = exactRows[0];
      const conflict = g.qualifier && row.qualifier && g.qualifier !== row.qualifier;
      if (conflict) {
        return { matchClass: "ambiguous", liveId: null, liveName: null, candidates: [{ id: row.id, name: row.rawName }] };
      }
      return { matchClass: "exact", liveId: row.id, liveName: row.rawName, candidates: [] };
    }
    // >1 live row shares this normalized base — try the qualifier as a tie-breaker.
    if (g.qualifier) {
      const byQualifier = exactRows.filter((r) => r.qualifier === g.qualifier);
      if (byQualifier.length === 1) {
        const row = byQualifier[0];
        return { matchClass: "exact", liveId: row.id, liveName: row.rawName, candidates: [] };
      }
    }
    return {
      matchClass: "ambiguous",
      liveId: null,
      liveName: null,
      candidates: exactRows.map((r) => ({ id: r.id, name: r.rawName })),
    };
  }

  // no exact base match: look for a fuzzy (edit-distance <= 1) candidate,
  // bounded to live bases within 1 character of length for tractability.
  const fuzzyCandidates: LiveRow[] = [];
  for (const rows of liveByBase.values()) {
    for (const row of rows) {
      if (Math.abs(row.base.length - g.base.length) > 1) continue;
      if (!withinEditDistance1(g.base, row.base)) continue;
      if (g.qualifier && row.qualifier && g.qualifier !== row.qualifier) continue; // conflicting qualifier disqualifies
      fuzzyCandidates.push(row);
    }
  }
  if (fuzzyCandidates.length === 0) {
    return { matchClass: "new", liveId: null, liveName: null, candidates: [] };
  }
  return {
    matchClass: "fuzzy",
    liveId: null,
    liveName: null,
    candidates: fuzzyCandidates.map((r) => ({ id: r.id, name: r.rawName })),
  };
}

function buildLiveIndex(rows: Array<{ id: string; name: string }>): Map<string, LiveRow[]> {
  const idx = new Map<string, LiveRow[]>();
  for (const r of rows) {
    const n = normalize(r.name);
    const row: LiveRow = { id: r.id, rawName: r.name, base: n.base, qualifier: n.qualifier };
    const list = idx.get(n.base) ?? [];
    list.push(row);
    idx.set(n.base, list);
  }
  return idx;
}

function summarize(matches: GraphMatch[]) {
  const counts = { exact: 0, fuzzy: 0, ambiguous: 0, new: 0 };
  for (const m of matches) counts[m.matchClass]++;
  return counts;
}

function renderCounts(personCounts: ReturnType<typeof summarize>, contentCounts: ReturnType<typeof summarize>) {
  const row = (label: string, p: number, c: number) => `| ${label} | ${p} | ${c} | ${p + c} |`;
  return [
    "| Class | person (of 781) | content (of 131) | total |",
    "|---|---|---|---|",
    row("exact", personCounts.exact, contentCounts.exact),
    row("fuzzy", personCounts.fuzzy, contentCounts.fuzzy),
    row("ambiguous", personCounts.ambiguous, contentCounts.ambiguous),
    row("new", personCounts.new, contentCounts.new),
  ].join("\n");
}

function renderPairList(title: string, matches: GraphMatch[], cls: MatchClass) {
  const rows = matches.filter((m) => m.matchClass === cls);
  if (rows.length === 0) return `**${title}:** none.\n`;
  const lines = [
    `**${title} (${rows.length}):**`,
    "",
    "| graph cid | graph name | qualifier | live candidate(s) |",
    "|---|---|---|---|",
  ];
  for (const m of rows) {
    const cand = m.candidates.length
      ? m.candidates.map((c) => `${c.name} (${c.id})`).join("; ")
      : m.liveName ? `${m.liveName} (${m.liveId})` : "";
    lines.push(`| ${m.cid} | ${m.cardName} | ${m.qualifier || "—"} | ${cand} |`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const argIdx = process.argv.indexOf("--outputs");
  const outputsDir =
    argIdx > -1
      ? resolve(process.argv[argIdx + 1])
      : resolve(process.cwd(), "../Neo4j Knowledge Graph Recovery/outputs");

  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run with --env-file=.env (see header comment) or export it first.");
    process.exit(1);
  }

  const nodes = parseCsv(readFileSync(join(outputsDir, "nodes.csv"), "utf8"));
  const graphPeople = nodes.filter((n) => n.type === "person");
  const graphContent = nodes.filter((n) => n.type === "content");

  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  await client.connect();
  console.log("connected to live DB (read-only queries below)");

  let personCounts: ReturnType<typeof summarize>;
  let contentCounts: ReturnType<typeof summarize>;
  let personMatches: GraphMatch[];
  let contentMatches: GraphMatch[];

  try {
    const livePeopleRes = await client.query<{ id: string; name: string }>("SELECT id, name FROM people");
    const liveShowsRes = await client.query<{ id: string; canonical: string }>("SELECT id, canonical FROM shows");
    console.log(`live people: ${livePeopleRes.rowCount}, live shows: ${liveShowsRes.rowCount}`);

    const livePeopleIdx = buildLiveIndex(livePeopleRes.rows);
    const liveShowsIdx = buildLiveIndex(liveShowsRes.rows.map((r) => ({ id: r.id, name: r.canonical })));

    personMatches = graphPeople.map((n) => {
      const g = normalize(n.name);
      const c = classify(g, livePeopleIdx);
      return { cid: Number(n.cid), cardName: n.name, qualifier: g.qualifier, ...c };
    });
    contentMatches = graphContent.map((n) => {
      const g = normalize(n.name);
      const c = classify(g, liveShowsIdx);
      return { cid: Number(n.cid), cardName: n.name, qualifier: g.qualifier, ...c };
    });

    personCounts = summarize(personMatches);
    contentCounts = summarize(contentMatches);
  } finally {
    await client.end();
  }

  const generatedAt = new Date().toISOString();
  const report = `---
status: In Review
stage: Build
task: "Task 10 — Build the name-match report"
experiment: "E-05 / AC-4 (hard gate)"
generated: ${generatedAt}
generator: "Recommendation Engine/repo/scripts/name-match.ts"
inputs:
  - outputs/nodes.csv
  - live people / shows tables (read-only)
---

# Name-match report (Task 10, E-05 hard gate)

**No live data was written.** This report only classifies; merges happen in Task 12+ after owner review.

## Counts

${renderCounts(personCounts, contentCounts)}

Pass condition (AC-4): counts are known and the ambiguous list is short enough to eyeball.

---

## person (graph \`person\` vs live \`people\`)

${renderPairList("Fuzzy — default: do NOT merge", personMatches, "fuzzy")}
${renderPairList("Ambiguous — default: insert-new (over-split)", personMatches, "ambiguous")}

---

## content (graph \`content\` vs live \`shows\`)

${renderPairList("Fuzzy — default: do NOT merge", contentMatches, "fuzzy")}
${renderPairList("Ambiguous — default: insert-new (over-split)", contentMatches, "ambiguous")}

---

## Verification (E-05 / AC-4)

- Counts above are exhaustive over all ${graphPeople.length} graph \`person\` cards and ${graphContent.length} graph \`content\` cards.
- Every fuzzy and ambiguous pair is listed in full above (no sampling).
- Classifier bias: over-split, never over-merge — only unambiguous exact matches are proposed to merge; everything else defaults to not merging.
- Read-only: only \`SELECT\` statements were run against \`people\` / \`shows\`; no row was inserted, updated, or deleted.

**Next:** Owner reviews the counts and the ambiguous list above (E-05 hard gate). Once reviewed alongside \`outputs/dimension-tree-report.md\` (Task 11, already owner-reviewed), Checkpoint C can close and Task 12 (additive inserts into \`entities\`) may proceed on a clone.
`;

  writeFileSync(join(outputsDir, "name-match-report.md"), report);
  console.log("wrote outputs/name-match-report.md");
  console.log("person:", personCounts);
  console.log("content:", contentCounts);
}

main().catch((e) => {
  console.error("name-match.ts failed:", e);
  process.exit(1);
});
