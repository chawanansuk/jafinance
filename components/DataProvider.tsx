'use client';

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { materialize, baseTransactions, allMonths, dropBaseDuplicates } from '@/lib/data';
import { aggregateByMonth, defaultMonth } from '@/lib/analytics';
import { repairChannelNoiseCategories } from '@/lib/autocat';
import { migrateOverrides, migrateRules } from '@/lib/renames';
import { useLocalStorage, KEYS } from '@/lib/storage';
import { EMPTY_BUDGET } from '@/lib/budget';
import type { Transaction, UserOverrides, BudgetState, RulesState, MerchantRule, Settings, Statement } from '@/lib/types';

interface DataCtx {
  /** all transactions after overrides + imports applied */
  txns: Transaction[];
  months: string[];
  /** sensible default month (latest substantial month) */
  defaultMonth: string;
  hydrated: boolean;

  overrides: UserOverrides;
  setOverrides: (u: UserOverrides | ((p: UserOverrides) => UserOverrides)) => void;
  setCategory: (id: string, category: string) => void;
  bulkSetCategory: (descSubstring: string, category: string) => number;
  toggleRealIncome: (id: string) => void;

  imported: Transaction[];
  setImported: (t: Transaction[] | ((p: Transaction[]) => Transaction[])) => void;
  /** drop imported rows that duplicate the base data; returns count removed */
  dedupeImported: () => number;

  budget: BudgetState;
  setBudget: (b: BudgetState | ((p: BudgetState) => BudgetState)) => void;

  rules: RulesState;
  setRule: (merchant: string, rule: Partial<MerchantRule> | null) => void;
  setRulesAll: (r: RulesState) => void;

  settings: Settings;
  setSettings: (s: Settings | ((p: Settings) => Settings)) => void;

  statements: Statement[];
  addStatement: (s: Statement) => void;
  removeStatement: (id: string) => void;

  /** wipe all user-configured state back to defaults */
  resetAll: () => void;
}

const Ctx = createContext<DataCtx | null>(null);

const EMPTY_OVERRIDES: UserOverrides = { categoryById: {}, realIncomeById: {} };
const DEFAULT_SETTINGS: Settings = { excludeMovingTransfers: false, excludeOneOff: false };

export function DataProvider({ children }: { children: ReactNode }) {
  const [overrides, setOverrides, h1] = useLocalStorage<UserOverrides>(KEYS.overrides, EMPTY_OVERRIDES);
  const [imported, setImported, h2] = useLocalStorage<Transaction[]>(KEYS.imported, []);
  const [budget, setBudget, h3] = useLocalStorage<BudgetState>(KEYS.budget, EMPTY_BUDGET);
  const [rules, setRules, h4] = useLocalStorage<RulesState>(KEYS.rules, {});
  const [settings, setSettings, h5] = useLocalStorage<Settings>(KEYS.settings, DEFAULT_SETTINGS);
  const [statements, setStatements, h6] = useLocalStorage<Statement[]>(KEYS.statements, []);

  const base = useMemo(() => baseTransactions(), []);

  const hydrated = h1 && h2 && h3 && h4 && h5 && h6;

  // One-time repair (idempotent): rows imported while the channel-noise bug
  // was live are stored with category โอนเงิน/บุคคล; re-derive them once the
  // store has hydrated. No-op when nothing needs fixing.
  useEffect(() => {
    if (!hydrated) return;
    const { rows, changed } = repairChannelNoiseCategories(imported);
    if (changed > 0) setImported(rows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  // Follow renames in the seed data (idempotent): a corrected merchant name
  // changes the row's id and the key its rule is stored under, so move what
  // the user saved to the new keys. Watches the stores themselves, not just
  // hydration, so a restored backup from before a rename is carried over too.
  useEffect(() => {
    if (!hydrated) return;
    const o = migrateOverrides(overrides);
    if (o.changed) setOverrides(o.value);
    const r = migrateRules(rules);
    if (r.changed) setRules(r.value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, overrides, rules]);

  const txns = useMemo(
    () => materialize(base, imported, overrides, rules),
    [base, overrides, imported, rules],
  );
  const months = useMemo(() => allMonths(txns), [txns]);
  const monthAggs = useMemo(() => aggregateByMonth(txns), [txns]);
  const dMonth = useMemo(() => defaultMonth(monthAggs), [monthAggs]);

  const setCategory = (id: string, category: string) =>
    setOverrides((p) => ({ ...p, categoryById: { ...p.categoryById, [id]: category } }));

  const toggleRealIncome = (id: string) =>
    setOverrides((p) => ({
      ...p,
      realIncomeById: { ...p.realIncomeById, [id]: !p.realIncomeById[id] },
    }));

  const bulkSetCategory = (descSubstring: string, category: string): number => {
    const q = descSubstring.trim().toLowerCase();
    if (!q) return 0;
    const matches = txns.filter(
      (t) => t.desc.toLowerCase().includes(q) || t.merchant.toLowerCase().includes(q),
    );
    if (matches.length === 0) return 0;
    setOverrides((p) => {
      const next = { ...p.categoryById };
      for (const t of matches) next[t.id] = category;
      return { ...p, categoryById: next };
    });
    return matches.length;
  };

  const setRule = (merchant: string, rule: Partial<MerchantRule> | null) =>
    setRules((p) => {
      const next = { ...p };
      if (rule === null) { delete next[merchant]; return next; }
      const merged = { ...next[merchant], merchant, ...rule } as MerchantRule;
      // drop empty rules entirely
      if (!merged.category && (!merged.transferKind || merged.transferKind === 'unknown')) {
        delete next[merchant];
        return next;
      }
      next[merchant] = merged;
      return next;
    });

  const value: DataCtx = {
    txns,
    months,
    defaultMonth: dMonth,
    hydrated,
    overrides,
    setOverrides,
    setCategory,
    bulkSetCategory,
    toggleRealIncome,
    imported,
    setImported,
    dedupeImported: () => {
      // compute synchronously from current state — reading a variable assigned
      // inside the setState updater returns 0 before React runs the updater.
      const kept = dropBaseDuplicates(imported, base);
      const removed = imported.length - kept.length;
      if (removed > 0) setImported(kept);
      return removed;
    },
    budget,
    setBudget,
    rules,
    setRule,
    setRulesAll: (r: RulesState) => setRules(r),
    settings,
    setSettings,
    statements,
    addStatement: (st: Statement) => setStatements((p) => [st, ...p.filter((x) => x.id !== st.id)]),
    removeStatement: (id: string) => setStatements((p) => p.filter((x) => x.id !== id)),
    resetAll: () => {
      setOverrides(EMPTY_OVERRIDES);
      setBudget(EMPTY_BUDGET);
      setRules({});
      setSettings(DEFAULT_SETTINGS);
      setImported([]);
      setStatements([]);
      // the Claude API key/model live in their own hook inside PdfImport —
      // wipe them here too so "reset all" doesn't leave a secret behind.
      try {
        window.localStorage.removeItem(KEYS.aiKey);
        window.localStorage.removeItem(KEYS.aiModel);
      } catch {
        /* private mode */
      }
    },
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useData(): DataCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useData must be used within DataProvider');
  return c;
}
