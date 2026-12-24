/**
 * Records row-id and merchant renames between versions of data/transactions.json.
 *
 *   tsx scripts/renames.ts <older.json> <newer.json> [<newer-still.json> …]
 *
 * A row's id hashes its merchant and desc, and merchant rules are keyed by
 * merchant name, so correcting a misread name in the seed data orphans whatever
 * the user had set on that row or merchant in their browser. This writes the
 * old → new mapping to data/renames.json, which lib/renames.ts replays over
 * localStorage. Run it after any edit that changes an existing row's merchant
 * or desc:
 *
 *   git show HEAD:data/transactions.json > /tmp/before.json
 *   tsx scripts/renames.ts /tmp/before.json data/transactions.json
 */
import fs from 'fs';
import path from 'path';
import { makeId } from '../lib/data';
import type { RawTransaction } from '../lib/types';

type Row = RawTransaction & { id: string };
const OUT = path.join(__dirname, '..', 'data', 'renames.json');

/** Same ids baseTransactions() hands out, including the _n repeat suffix. */
function withIds(rows: RawTransaction[]): Row[] {
  const seen = new Map<string, number>();
  return rows.map((t) => {
    let id = makeId(t);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) id = `${id}_${n}`;
    return { ...t, id };
  });
}

/** The fields a rename never touches: enough to find the same row again. */
const hard = (t: RawTransaction) => `${t.date}|${t.time}|${t.account}|${t.direction}|${t.amount}`;

function group(rows: Row[]): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows) (m.get(hard(r)) ?? m.set(hard(r), []).get(hard(r))!).push(r);
  return m;
}

function diff(before: Row[], after: Row[]) {
  const ids: Record<string, string> = {};
  const merchantTo = new Map<string, Set<string>>();
  const b = group(before), a = group(after);
  for (const [k, olds] of b) {
    const news = a.get(k);
    if (!news || news.length !== olds.length) continue; // added, removed or re-keyed: not a rename
    const keep = new Set(news.map((r) => r.id));
    const left = olds.filter((r) => !keep.has(r.id));
    const gone = new Set(olds.map((r) => r.id));
    const right = news.filter((r) => !gone.has(r.id));
    left.forEach((o, i) => {
      const n = right[i];
      ids[o.id] = n.id;
      if (o.merchant !== n.merchant) (merchantTo.get(o.merchant) ?? merchantTo.set(o.merchant, new Set()).get(o.merchant)!).add(n.merchant);
    });
  }
  // A merchant counts as renamed only when the old name is gone entirely and
  // every row that carried it now carries one same new name. A name that was
  // split across several merchants is a re-classification, not a rename.
  const still = new Set(after.map((r) => r.merchant));
  const merchants: Record<string, string> = {};
  for (const [o, to] of merchantTo) if (!still.has(o) && to.size === 1) merchants[o] = [...to][0];
  return { ids, merchants };
}

/** Add `next` to `acc`, re-pointing anything that already led to a renamed key. */
function merge(acc: Record<string, string>, next: Record<string, string>) {
  for (const k of Object.keys(acc)) if (next[acc[k]]) acc[k] = next[acc[k]];
  for (const [k, v] of Object.entries(next)) acc[k] = v;
  for (const k of Object.keys(acc)) if (acc[k] === k) delete acc[k];
}

const files = process.argv.slice(2);
if (files.length < 2) { console.error('usage: tsx scripts/renames.ts <older.json> <newer.json> …'); process.exit(1); }
const out = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { ids: {}, merchants: {} };
const versions = files.map((f) => withIds(JSON.parse(fs.readFileSync(f, 'utf8'))));
let nIds = 0, nMerchants = 0;
for (let i = 1; i < versions.length; i++) {
  const d = diff(versions[i - 1], versions[i]);
  nIds += Object.keys(d.ids).length; nMerchants += Object.keys(d.merchants).length;
  merge(out.ids, d.ids); merge(out.merchants, d.merchants);
}
const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)));
fs.writeFileSync(OUT, JSON.stringify({ ids: sorted(out.ids), merchants: sorted(out.merchants) }, null, 1) + '\n');
console.log(`renames: +${nIds} ids, +${nMerchants} merchants → ${Object.keys(out.ids).length} ids, ${Object.keys(out.merchants).length} merchants in data/renames.json`);
