/**
 * merge-images.ts — Build Plan Task 16 (Neo4j Knowledge Graph Recovery):
 * copy the recovered Wikimedia Commons image links into empty
 * `wikipedia_image_url` cells (FR-2.8, FR-2.9, AC-9, BD-16.1).
 *
 * Runs AFTER Task 14 (scripts/import-graph.ts); rows are found by `legacy_cid`.
 *
 * What it writes (one transaction, DRY RUN by default):
 *   161 entities and 43 dimensions: `wikipedia_image_url`, only where NULL.
 *   The export holds 165 + 43 Commons links. On 2026-12-23 the Commons API
 *   showed 8 of those files renamed (written with their current URL) and 4
 *   deleted (skipped, cell stays NULL). See RENAMED / DELETED below.
 *
 * What it does NOT write: any cell that already holds an image,
 * `wikipedia_article_title`, `last_updated`, any other column, and the 1,528
 * local-path / placeholder image values (dead 2018 asset host).
 *
 * Idempotency: only NULL cells are written, so a second run writes nothing.
 *
 * Guards (abort before any write, exit 1):
 *   I1–I3  input contract: 1,736 cards, 165 + 43 Commons links, no credential
 *          column or Member node (AC-10), and every RENAMED / DELETED entry
 *          still matches the link in nodes.csv.
 *   D1     Task 14 is done: every card with a Commons link has its row.
 * Post-checks (inside the transaction; any failure rolls everything back):
 *   R1–R5  see main().
 *
 * Run (from the RE repo root), against the CLONE first:
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/merge-images.ts            # dry run, rolls back
 *   DATABASE_URL=<clone-url> node --experimental-strip-types scripts/merge-images.ts --apply    # commits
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
const COMMONS = "https://upload.wikimedia.org/wikipedia/commons/";
const EXPECT = { cards: 1736, entityLinks: 165, dimensionLinks: 43 };

// BD-16.1: renamed on Commons since 2018. cid → [path in nodes.csv, current path].
const RENAMED: Record<number, [string, string]> = {
  30: ["5/57/Mystic_Marriage.jpg", "e/e4/Risen_Christ_appears_to_his_Mother_by_Daniele_Monteleone.jpg"],
  122: ["d/d9/Court_of_Chancery_edited.jpg", "9/94/Microcosm_of_London_Plate_022_-_Court_of_Chancery%2C_Lincoln%27s_Inn_Hall_edited.jpg"],
  207: ["4/45/Emmeline_Pankhurst_adresses_crowd.jpg", "4/4d/Emmeline_Pankhurst_addresses_crowd.jpg"],
  507: ["0/00/611px-Kim_Novak.jpeg", "e/e0/Kim_Novak%2C_1962.jpg"],
  942: ["3/3f/Immanuel_Kant_3.jpg", "e/e4/Immanuel_Kant_%281724-1804%29_engraving.jpg"],
  1412: ["1/1e/Apple_II.jpg", "b/b1/Apple_II_Plus%2C_Museum_of_the_Moving_Image.jpg"],
  1696: ["8/81/170526-N-EO381-052.jpg", "3/34/170526-N-EO381-052_Miley_Cyrus_on_Today_show.jpg"],
  1724: ["7/74/Psych%C3%A9.jpg", "3/34/Antonio_Canova_-_Psych%C3%A9_ranim%C3%A9e_par_le_baiser_de_l%27Amour%2C_Marbre%2C_1793.jpg"],
};
// BD-16.1: deleted from Commons since 2018. cid → path in nodes.csv.
const DELETED: Record<number, string> = {
  564: "a/a0/Ali_MalcolmX_1964.jpg",
  1485: "7/7e/Dr_Who_%28316350537%29.jpg",
  1692: "0/0a/12thDalai_Lama.jpg",
  1712: "2/27/JanetJacksonStateOfTheWorldTour1_%28cropped%29.jpg",
};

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
type Table = "entities" | "dimensions";
const TABLES: Table[] = ["entities", "dimensions"];
type Link = { cid: number; name: string; table: Table; url: string | null }; // url null = deleted, skip

function loadInputs(): Link[] {
  const nodesPath = path.join(OUTPUTS, "nodes.csv");
  guard(fs.existsSync(nodesPath), `I0 input missing: ${nodesPath}`);
  const text = fs.readFileSync(nodesPath, "utf8");
  guard(!/email|pwd|password/.test(text.slice(0, text.indexOf("\n")).toLowerCase()), "I3 nodes.csv carries a credential column (AC-10)");
  const raw = parseCsv(text);
  guard(raw.length === EXPECT.cards, `I1 expected ${EXPECT.cards} cards, found ${raw.length}`);
  guard(raw.every((r) => r.label === "Card"), "I3 a non-Card node (e.g. Member) is in nodes.csv (AC-10)");

  const links: Link[] = [];
  const seen = new Set<number>();
  for (const r of raw) {
    const image = r.image.trim();
    if (!image.startsWith(COMMONS)) {
      guard(!/^https?:/i.test(image), `I1 card ${r.cid} has a web image that is not a Commons link: ${image}`);
      continue;
    }
    const cid = Number(r.cid);
    guard(Number.isInteger(cid) && !seen.has(cid), `I1 bad or duplicate cid "${r.cid}"`);
    seen.add(cid);
    let target: string | null = image;
    if (RENAMED[cid]) {
      guard(image === COMMONS + RENAMED[cid][0], `I2 card ${cid} is listed as renamed, but nodes.csv holds a different link`);
      target = COMMONS + RENAMED[cid][1];
    } else if (DELETED[cid]) {
      guard(image === COMMONS + DELETED[cid], `I2 card ${cid} is listed as deleted, but nodes.csv holds a different link`);
      target = null;
    }
    links.push({ cid, name: r.name.trim(), table: r.type === "idea" ? "dimensions" : "entities", url: target });
  }
  for (const cid of [...Object.keys(RENAMED), ...Object.keys(DELETED)])
    guard(seen.has(Number(cid)), `I2 card ${cid} is in the renamed / deleted list but has no Commons link in nodes.csv`);
  const e = links.filter((l) => l.table === "entities").length;
  const d = links.length - e;
  guard(e === EXPECT.entityLinks && d === EXPECT.dimensionLinks,
    `I1 Commons links ${e} entities / ${d} dimensions, expected ${EXPECT.entityLinks} / ${EXPECT.dimensionLinks}`);
  return links;
}

// ----------------------------------------------------------------------- main
type Row = { id: string; cid: number | null; image: string | null };

async function main() {
  console.log(`merge-images (Task 16) — ${APPLY ? "APPLY" : "DRY RUN (rolls back)"}`);
  console.log(`outputs: ${OUTPUTS}`);
  const links = loadInputs();
  const skipped = links.filter((l) => l.url === null);
  console.log(`inputs OK: ${links.length} Commons links (${EXPECT.entityLinks} entities, ${EXPECT.dimensionLinks} dimensions); ` +
    `${Object.keys(RENAMED).length} renamed, ${skipped.length} deleted and skipped`);

  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql: string, params?: unknown[]) => client.query(sql, params);
  const images = async (t: Table) => (await q(`select id, legacy_cid::int as cid, wikipedia_image_url as image from ${t}`)).rows as Row[];
  // Every column except the image, over every row.
  const frozen = async (t: Table) => (await q(`
    select count(*)::int as n, md5(coalesce(string_agg((to_jsonb(x) - 'wikipedia_image_url')::text, ',' order by x.id), '')) as h from ${t} x`)).rows[0] as { n: number; h: string };

  let committed = false;
  try {
    await q("BEGIN");
    await q("SET LOCAL lock_timeout = '10s'");
    await q("LOCK TABLE entities, dimensions IN SHARE ROW EXCLUSIVE MODE");

    const before = { entities: await images("entities"), dimensions: await images("dimensions") };
    const frozenBefore = { entities: await frozen("entities"), dimensions: await frozen("dimensions") };
    const byCid = { entities: new Map<number, Row>(), dimensions: new Map<number, Row>() };
    for (const t of TABLES) for (const r of before[t]) if (r.cid !== null) byCid[t].set(r.cid, r);

    // ---- D1: Task 14 is done
    const missing = links.filter((l) => !byCid[l.table].has(l.cid));
    guard(missing.length === 0, `D1 ${missing.length} card(s) have no row yet (first: cid ${missing[0]?.cid} "${missing[0]?.name}"). Run Task 14 (import-graph.ts) first.`);

    // ---- write: NULL cells only, checked again in SQL
    const wanted = { entities: new Map<string, string>(), dimensions: new Map<string, string>() };
    const kept: string[] = [];
    let already = 0;
    console.log("\nWrites this run:");
    for (const t of TABLES) {
      for (const l of links) {
        if (l.table !== t || l.url === null) continue;
        const row = byCid[t].get(l.cid)!;
        if (row.image === null) wanted[t].set(row.id, l.url);
        else if (row.image === l.url) already++;
        else kept.push(`    cid ${l.cid} ${l.name}: ${row.image}`);
      }
      const upd = await q(`
        update ${t} x set wikipedia_image_url = m.url
        from unnest($1::uuid[], $2::text[]) as m(id, url)
        where x.id = m.id and x.wikipedia_image_url is null`, [[...wanted[t].keys()], [...wanted[t].values()]]);
      console.log(`  ${`${t} images written:`.padEnd(40)} ${upd.rowCount ?? 0}`);
    }
    console.log(`  ${"already set by an earlier run:".padEnd(40)} ${already}`);
    console.log(`  ${"skipped, deleted from Commons:".padEnd(40)} ${skipped.length} (${skipped.map((l) => l.name).join(", ")})`);
    console.log(`  ${"kept, row already had another image:".padEnd(40)} ${kept.length}`);
    for (const k of kept) console.log(k);

    // ---- post-checks
    console.log("\nPost-checks:");
    const fails: string[] = [];
    const check = (label: string, cond: boolean, extra: string) => {
      console.log(`  [${cond ? "PASS" : "FAIL"}] ${label} (${extra})`);
      if (!cond) fails.push(label);
    };
    let wrong = 0, overwritten = 0, stray = 0;
    const gained = { entities: 0, dimensions: 0 };
    const same = { entities: false, dimensions: false };
    for (const t of TABLES) {
      const after = new Map((await images(t)).map((r) => [r.id, r.image]));
      for (const b of before[t]) {
        const now = after.get(b.id) ?? null;
        const want = wanted[t].get(b.id);
        if (want !== undefined) { if (now === want) gained[t]++; else wrong++; }
        else if (b.image !== null) { if (now !== b.image) overwritten++; }
        else if (now !== null) stray++;
      }
      const f = await frozen(t);
      same[t] = f.n === frozenBefore[t].n && f.h === frozenBefore[t].h;
    }
    check("R1 every planned empty cell now holds its card's link", wrong === 0, `${gained.entities} entities / ${gained.dimensions} dimensions gained`);
    check("R2 no existing image changed", overwritten === 0, `${overwritten} changed`);
    check("R3 no other cell gained an image (incl. the deleted files)", stray === 0, `${stray} stray`);
    check("R4 no other column changed on any entity (incl. wikipedia_article_title, counters, last_updated)", same.entities, `${before.entities.length} rows`);
    check("R5 no other column changed on any dimension", same.dimensions, `${before.dimensions.length} rows`);
    if (fails.length) throw new GuardError(`${fails.length} post-check(s) failed: ${fails.join("; ")}`);

    if (APPLY) { await q("COMMIT"); committed = true; console.log("\nCOMMITTED. ALL PASS."); }
    else { await q("ROLLBACK"); console.log("\nDRY RUN — ALL PASS, rolled back. Re-run with --apply to commit."); }
  } catch (err) {
    if (!committed) await q("ROLLBACK").catch(() => undefined);
    console.error(`\nABORTED, nothing committed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof GuardError ? `ABORTED before connecting: ${err.message}` : err);
  process.exit(1);
});
