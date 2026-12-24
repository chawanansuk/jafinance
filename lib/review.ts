import { categoryGroup } from './categories';
import { SETTLEMENT_CATEGORIES } from './analytics';
import type { RulesState, Transaction, UserOverrides } from './types';

/**
 * The "รายการรอระบุ" queue: merchants nobody has put a category on yet.
 *
 * A statement only says who was paid, not what for, so anything the keyword
 * table doesn't recognise lands in ค่าใช้จ่ายอื่น. That bucket is counted as
 * neither essential nor discretionary, which quietly bends every split in the
 * app. This turns it into a short list the owner can clear a merchant at a
 * time. Pure and UI-free so `npm test` covers it.
 */
export const UNKNOWN_CATEGORY = 'ค่าใช้จ่ายอื่น';

export interface UnknownMerchant {
  merchant: string;
  total: number;
  count: number;
  /** most recent payment (ISO date) */
  last: string;
  accounts: string[];
  /** the payments themselves, newest first */
  rows: Transaction[];
}

const NO_OVERRIDES: UserOverrides = { categoryById: {}, realIncomeById: {} };

/**
 * Merchants still waiting for a category, biggest spend first.
 *
 * A row counts only while nobody has decided about it: once the merchant has a
 * rule with a category, or the row carries its own override, it is settled —
 * even when the decision was "leave it in ค่าใช้จ่ายอื่น". Without that, a
 * merchant that genuinely belongs there could never leave the queue.
 */
export function unknownMerchants(
  txns: Transaction[],
  rules: RulesState = {},
  overrides: UserOverrides = NO_OVERRIDES,
): UnknownMerchant[] {
  const by = new Map<string, UnknownMerchant>();
  for (const t of txns) {
    if (t.direction !== 'out' || t.category !== UNKNOWN_CATEGORY) continue;
    if (rules[t.merchant]?.category) continue;
    if (overrides.categoryById[t.id]) continue;
    let e = by.get(t.merchant);
    if (!e) { e = { merchant: t.merchant, total: 0, count: 0, last: '', accounts: [], rows: [] }; by.set(t.merchant, e); }
    e.total += t.amount;
    e.count += 1;
    if (t.date > e.last) e.last = t.date;
    if (!e.accounts.includes(t.account)) e.accounts.push(t.account);
    e.rows.push(t);
  }
  const list = [...by.values()];
  for (const e of list) {
    e.rows.sort((a, b) => (a.date === b.date ? b.time.localeCompare(a.time) : b.date.localeCompare(a.date)));
  }
  return list.sort((a, b) => b.total - a.total || b.count - a.count || a.merchant.localeCompare(b.merchant));
}

export interface ReviewSummary {
  merchants: number;
  rows: number;
  total: number;
  /** share of all spending (card settlements excluded), 0–1 */
  share: number;
}

export function reviewSummary(txns: Transaction[], list: UnknownMerchant[]): ReviewSummary {
  let spend = 0;
  for (const t of txns) {
    if (t.direction === 'out' && !SETTLEMENT_CATEGORIES.has(t.category)) spend += t.amount;
  }
  const total = list.reduce((s, m) => s + m.total, 0);
  return {
    merchants: list.length,
    rows: list.reduce((s, m) => s + m.count, 0),
    total,
    share: spend > 0 ? total / spend : 0,
  };
}

/**
 * The categories worth a one-tap button, ranked by how many different
 * merchants this person has filed under each. Counting merchants rather than
 * payments is the point: ร้านสะดวกซื้อ and Grab have the most payments but
 * come from a handful of names the keyword table already knows, so a merchant
 * it does NOT know is far likelier to be one more restaurant or café.
 * Transfers, cash and card payments are left out; they stay reachable from
 * the full picker.
 */
export function quickPickCategories(txns: Transaction[], n = 5): string[] {
  const merchants = new Map<string, Set<string>>();
  for (const t of txns) {
    if (t.direction !== 'out') continue;
    const g = categoryGroup(t.category);
    if (g !== 'essential' && g !== 'discretionary') continue;
    (merchants.get(t.category) ?? merchants.set(t.category, new Set()).get(t.category)!).add(t.merchant);
  }
  return [...merchants.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([c]) => c);
}

/** The merchant rules as plain "ร้าน → หมวด" lines, for pasting elsewhere. */
export function rulesAsText(rules: RulesState): string {
  return Object.values(rules)
    .filter((r) => r.category)
    .sort((a, b) => a.merchant.localeCompare(b.merchant))
    .map((r) => `${r.merchant} → ${r.category}`)
    .join('\n');
}
