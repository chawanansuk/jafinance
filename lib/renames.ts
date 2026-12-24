import renames from '@/data/renames.json';
import type { RulesState, UserOverrides } from './types';

/**
 * Carries the user's saved choices across corrections to the seed data.
 *
 * A row's id hashes its merchant and desc, and merchant rules are keyed by the
 * merchant's name. So when a misread name in data/transactions.json is fixed,
 * the category a user had set on that row — or the rule they had set on that
 * merchant — is left pointing at a key nothing uses any more. data/renames.json
 * (written by scripts/renames.ts) records every such old → new key, and these
 * two functions move the saved entries over.
 *
 * Both are idempotent and return the same object when there is nothing to
 * move, so they are safe to run on every change. Where the user has already
 * set something under the new key, that newer choice wins and the stale entry
 * is dropped.
 */
const IDS: Record<string, string> = renames.ids;
const MERCHANTS: Record<string, string> = renames.merchants;

function rekey<T>(src: Record<string, T>, map: Record<string, string>): Record<string, T> | null {
  let out: Record<string, T> | null = null;
  for (const key of Object.keys(src)) {
    const to = map[key];
    if (to === undefined) continue;
    out ??= { ...src };
    if (!(to in out)) out[to] = src[key];
    delete out[key];
  }
  return out;
}

export function migrateOverrides(
  o: UserOverrides,
  ids: Record<string, string> = IDS,
): { value: UserOverrides; changed: boolean } {
  const categoryById = rekey(o.categoryById ?? {}, ids);
  const realIncomeById = rekey(o.realIncomeById ?? {}, ids);
  if (!categoryById && !realIncomeById) return { value: o, changed: false };
  return {
    value: {
      ...o,
      categoryById: categoryById ?? o.categoryById,
      realIncomeById: realIncomeById ?? o.realIncomeById,
    },
    changed: true,
  };
}

export function migrateRules(
  r: RulesState,
  merchants: Record<string, string> = MERCHANTS,
): { value: RulesState; changed: boolean } {
  const moved = rekey(r, merchants);
  if (!moved) return { value: r, changed: false };
  // a rule also names its merchant inside itself — keep the two in step
  for (const key of Object.keys(moved)) {
    if (moved[key].merchant !== key) moved[key] = { ...moved[key], merchant: key };
  }
  return { value: moved, changed: true };
}
