/**
 * dimension-tree-check.ts — Task 11 (Neo4j Knowledge Graph Recovery build plan)
 *
 * Verifies experiment E-06 / AC-5 (ADR-DSN-04): resolve the recovered Icebreaker
 * `idea`-card taxonomy into a single `parent_id` tree.
 *
 * It reads the recovered graph export (nodes.csv + edges.csv), isolates the
 * `idea CONTAINS idea` taxonomy edges, and:
 *   1. classifies the edge set as TREE / DAG / CYCLIC,
 *   2. detects directed cycles (would block a plain parent_id tree),
 *   3. assigns a single `parent_id` to every `idea` dimension where it is
 *      unambiguous, and
 *   4. emits a short owner exception list for every dimension that has more than
 *      one candidate parent (multi-parent), with a proposed default (the
 *      shallowest candidate parent) that the owner confirms or overrides.
 *
 * Read-only. Writes two artifacts next to the recovered export:
 *   - dimension-parent-map.json  (machine-readable parent_id assignment for the importer, Task 14)
 *   - prints a summary to stdout (mirrored into dimension-tree-report.md by hand)
 *
 * Run (from the RE repo root):
 *   cd "initiatives/Time2Magic/Recommendation Engine/repo"
 *   npx tsx scripts/dimension-tree-check.ts
 *   # or, if esbuild is unavailable in the sandbox:
 *   node --experimental-strip-types scripts/dimension-tree-check.ts
 *
 * Optional args:
 *   --outputs <dir>   path to the recovery outputs dir
 *                     (default: "<cwd>/../Neo4j Knowledge Graph Recovery/outputs")
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";

// ---- CSV parsing (RFC-4180 minimal: quotes + embedded commas/newlines) ----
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

// ---- locate outputs dir ----
const argIdx = process.argv.indexOf("--outputs");
const outputsDir =
  argIdx > -1
    ? resolve(process.argv[argIdx + 1])
    : resolve(process.cwd(), "../Neo4j Knowledge Graph Recovery/outputs");

const nodes = parseCsv(readFileSync(join(outputsDir, "nodes.csv"), "utf8"));
const edges = parseCsv(readFileSync(join(outputsDir, "edges.csv"), "utf8"));

const name = new Map<string, string>();
const type = new Map<string, string>();
for (const n of nodes) {
  name.set(n.cid, n.name);
  type.set(n.cid, n.type);
}
const ideaCids = new Set([...type.entries()].filter(([, t]) => t === "idea").map(([c]) => c));

// ---- isolate idea CONTAINS idea taxonomy edges (dedup) ----
const contains = new Set<string>(); // "parent|child"
for (const e of edges) {
  if (e.start_type === "idea" && e.end_type === "idea" && e.rel_type === "CONTAINS") {
    contains.add(`${e.start_cid}|${e.end_cid}`);
  }
}

const parents = new Map<string, Set<string>>();
const children = new Map<string, Set<string>>();
const taxNodes = new Set<string>();
let selfLoops = 0;
for (const key of contains) {
  const [p, c] = key.split("|");
  taxNodes.add(p);
  taxNodes.add(c);
  if (p === c) { selfLoops++; continue; }
  (parents.get(c) ?? parents.set(c, new Set()).get(c)!).add(p);
  (children.get(p) ?? children.set(p, new Set()).get(p)!).add(c);
}
const parentsOf = (c: string) => parents.get(c) ?? new Set<string>();
const childrenOf = (p: string) => children.get(p) ?? new Set<string>();

// ---- cycle detection (DFS three-colour on parent->child graph) ----
const WHITE = 0, GRAY = 1, BLACK = 2;
const colour = new Map<string, number>();
const backEdges: Array<[string, string]> = [];
function dfs(u: string) {
  colour.set(u, GRAY);
  for (const v of childrenOf(u)) {
    const cv = colour.get(v) ?? WHITE;
    if (cv === GRAY) backEdges.push([u, v]);
    else if (cv === WHITE) dfs(v);
  }
  colour.set(u, BLACK);
}
for (const n of taxNodes) if ((colour.get(n) ?? WHITE) === WHITE) dfs(n);

// ---- roots + BFS depth ----
const roots = [...taxNodes].filter((n) => parentsOf(n).size === 0);
const depth = new Map<string, number>();
const queue: string[] = [];
for (const r of roots) { depth.set(r, 0); queue.push(r); }
while (queue.length) {
  const u = queue.shift()!;
  for (const v of childrenOf(u)) {
    if (!depth.has(v)) { depth.set(v, depth.get(u)! + 1); queue.push(v); }
  }
}
const unreached = [...taxNodes].filter((n) => !depth.has(n));

// ---- classify ----
const multiParent = [...taxNodes].filter((n) => parentsOf(n).size > 1);
const hasCycle = backEdges.length > 0;
const classification = hasCycle
  ? "CYCLIC"
  : multiParent.length > 0
    ? "DAG"
    : "TREE";

// ---- parent_id assignment (multi-parent default = shallowest candidate) ----
type Assignment = {
  cid: number; name: string;
  parent_id: number | null; parent_name: string | null;
  candidate_parent_cids: number[]; multi_parent: boolean; depth: number | null;
};
function pickDefault(candidates: string[]): string {
  return [...candidates].sort((a, b) => {
    const da = depth.get(a) ?? 999, db = depth.get(b) ?? 999;
    if (da !== db) return da - db;
    return (name.get(a) ?? "").toLowerCase().localeCompare((name.get(b) ?? "").toLowerCase());
  })[0];
}
const assignments: Assignment[] = [];
for (const c of [...ideaCids].sort((a, b) => Number(a) - Number(b))) {
  const ps = [...parentsOf(c)].sort();
  let parent: string | null = null;
  if (ps.length === 1) parent = ps[0];
  else if (ps.length > 1) parent = pickDefault(ps); // proposed default, owner confirms
  assignments.push({
    cid: Number(c), name: name.get(c) ?? "",
    parent_id: parent ? Number(parent) : null,
    parent_name: parent ? name.get(parent) ?? null : null,
    candidate_parent_cids: ps.map(Number),
    multi_parent: ps.length > 1,
    depth: depth.get(c) ?? null,
  });
}

const singleParent = [...taxNodes].filter((n) => parentsOf(n).size === 1).length;
const standalone = [...ideaCids].filter((c) => !taxNodes.has(c)); // idea nodes with no taxonomy edge

const summary = {
  generated: "Task 11 dimension-tree-check",
  classification,
  root_cids: roots.map(Number),
  root_names: roots.map((r) => name.get(r) ?? ""),
  counts: {
    idea_nodes: ideaCids.size,
    contains_idea_idea_edges: contains.size,
    self_loops: selfLoops,
    taxonomy_nodes: taxNodes.size,
    single_parent: singleParent,
    multi_parent: multiParent.length,
    roots: roots.length,
    standalone_idea_nodes: standalone.length,
    cycles_back_edges: backEdges.length,
    unreachable_from_root: unreached.length,
    max_depth: Math.max(0, ...[...depth.values()]),
  },
};

// ---- exception list (multi-parent) ----
const exceptions = multiParent
  .map((c) => ({
    cid: Number(c),
    name: name.get(c) ?? "",
    candidates: [...parentsOf(c)].sort().map((p) => ({ cid: Number(p), name: name.get(p) ?? "", depth: depth.get(p) ?? null })),
    proposed_default: name.get(pickDefault([...parentsOf(c)])) ?? "",
  }))
  .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

writeFileSync(
  join(outputsDir, "dimension-parent-map.json"),
  JSON.stringify({ ...summary, exceptions, assignments }, null, 2),
);

// ---- print ----
console.log("=== dimension-tree-check (Task 11 / E-06) ===");
console.log("classification:", classification);
console.log("root(s):", roots.map((r) => `${name.get(r)} (cid ${r})`).join(", "));
console.log(JSON.stringify(summary.counts, null, 2));
console.log(`\nmulti-parent exceptions (${exceptions.length}):`);
for (const ex of exceptions) {
  console.log(`  ${ex.name} (cid ${ex.cid}) <- ${ex.candidates.map((c) => c.name).join(" | ")}  [default: ${ex.proposed_default}]`);
}
console.log(`\nstandalone idea nodes not in taxonomy (${standalone.length}):`,
  standalone.map((c) => `${name.get(c)} (cid ${c})`).join(", "));
console.log("\nwrote dimension-parent-map.json");
