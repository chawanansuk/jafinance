'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronLeft, ChevronUp, Copy, Check, Undo2 } from 'lucide-react';
import { useData } from '@/components/DataProvider';
import { SectionTitle, CategoryChip, Money, Skeleton, Notice, ProgressBar } from '@/components/ui';
import { CATEGORIES, categoryMeta } from '@/lib/categories';
import { formatDate, formatDateTime, formatPct, formatTHB } from '@/lib/format';
import { accountLabel } from '@/lib/data';
import {
  unknownMerchants, reviewSummary, quickPickCategories, rulesAsText, UNKNOWN_CATEGORY,
  type UnknownMerchant,
} from '@/lib/review';

/** A merchant settled during this visit — kept so it can be undone. */
interface Settled {
  merchant: string;
  category: string;
  total: number;
  count: number;
  /** the rule's category before, to put back on undo */
  prev?: string;
}

const OTHER_CATEGORIES = CATEGORIES.map((c) => c.name).filter((c) => c !== UNKNOWN_CATEGORY);

/** One-tap category button, tinted with the category's own colour. */
function PickButton({ category, onPick }: { category: string; onPick: () => void }) {
  const meta = categoryMeta(category);
  const Icon = meta.icon;
  return (
    <button
      type="button"
      onClick={onPick}
      className="inline-flex items-center gap-1.5 min-h-9 rounded-full pl-2.5 pr-3 py-2 text-caption font-medium text-ink transition-colors hover:brightness-95 active:scale-[0.98]"
      style={{ background: `color-mix(in srgb, ${meta.color} 14%, transparent)` }}
    >
      <Icon size={14} style={{ color: meta.color }} aria-hidden />
      {category}
    </button>
  );
}

/**
 * Every other category, behind a native <select> laid over a pill — the OS
 * picker on a phone, full keyboard support, no menu to build. text-body-lg on
 * the invisible select stops iOS zooming the page on focus.
 */
function MorePicker({ merchant, exclude, onPick }: { merchant: string; exclude: string[]; onPick: (c: string) => void }) {
  return (
    <span className="relative inline-flex items-center gap-1 min-h-9 rounded-full bg-surface-2 pl-3 pr-2.5 py-2 text-caption font-medium text-ink">
      หมวดอื่น
      <ChevronDown size={12} className="text-ink-soft" aria-hidden />
      <select
        value=""
        onChange={(e) => { if (e.target.value) onPick(e.target.value); }}
        aria-label={`เลือกหมวดอื่นให้ ${merchant}`}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer text-body-lg"
      >
        <option value="" disabled>เลือกหมวด…</option>
        {OTHER_CATEGORIES.filter((c) => !exclude.includes(c)).map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
    </span>
  );
}

function MerchantRow({ m, picks, open, onToggle, onPick }: {
  m: UnknownMerchant; picks: string[]; open: boolean; onToggle: () => void; onPick: (category: string) => void;
}) {
  const name = m.merchant || '—';
  // the statement line often says more than the tidied merchant name does
  const hint = m.rows[0].desc && m.rows[0].desc !== m.merchant ? m.rows[0].desc : '';
  return (
    <li className="py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-medium break-words">{name}</div>
          <div className="text-caption text-ink-soft tnum">
            {m.count} ครั้ง · ล่าสุด {formatDate(m.last, true)} · {m.accounts.map(accountLabel).join(', ')}
          </div>
          {hint && <div className="text-caption text-ink-soft truncate">{hint}</div>}
        </div>
        <Money value={m.total} className="font-semibold shrink-0" />
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {picks.map((c) => <PickButton key={c} category={c} onPick={() => onPick(c)} />)}
        <MorePicker merchant={name} exclude={picks} onPick={onPick} />
        <button
          type="button"
          onClick={() => onPick(UNKNOWN_CATEGORY)}
          className="inline-flex items-center min-h-9 rounded-full px-3 py-2 text-caption font-medium text-ink-soft hover:text-ink hover:bg-surface-2 transition-colors"
        >
          ไม่ต้องจัดหมวด
        </button>
      </div>

      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="mt-1 -ml-1 inline-flex items-center gap-1 min-h-9 rounded-sm px-1 text-caption font-medium text-brand hover:underline"
      >
        {open ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
        {open ? 'ซ่อนรายการ' : `ดู ${m.count} รายการ`}
      </button>
      {open && (
        <ul className="mt-1 rounded-lg bg-surface-2 divide-y divide-line/60">
          {m.rows.map((r) => (
            <li key={r.id} className="px-3 py-2 flex items-baseline justify-between gap-3 text-caption">
              <span className="min-w-0">
                <span className="tnum text-ink-soft">{formatDateTime(r.date, r.time)}</span>
                <span className="block truncate">{r.desc || r.merchant}</span>
              </span>
              <Money value={r.amount} className="shrink-0" />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default function ReviewPage() {
  const { txns, rules, setRule, overrides, hydrated } = useData();
  const [settled, setSettled] = useState<Settled[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');
  // the row vanishes the moment it is filed, so say where it went and offer
  // the way back right there — the full list of this visit's answers sits
  // below the queue, a long scroll away
  const [toast, setToast] = useState<Settled | null>(null);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(id);
  }, [toast]);

  const list = useMemo(() => unknownMerchants(txns, rules, overrides), [txns, rules, overrides]);
  const summary = useMemo(() => reviewSummary(txns, list), [txns, list]);
  const picks = useMemo(() => quickPickCategories(txns), [txns]);
  const rulesText = useMemo(() => rulesAsText(rules), [rules]);
  const ruleCount = rulesText ? rulesText.split('\n').length : 0;

  const settledTotal = settled.reduce((s, d) => s + d.total, 0);

  const pick = (m: UnknownMerchant, category: string) => {
    const prev = rules[m.merchant]?.category;
    const entry: Settled = { merchant: m.merchant, category, total: m.total, count: m.count, prev };
    setRule(m.merchant, { category });
    setSettled((p) => [entry, ...p.filter((d) => d.merchant !== m.merchant)]);
    setToast(entry);
    setOpen(null);
  };

  const undo = (d: Settled) => {
    setRule(d.merchant, { category: d.prev });
    setSettled((p) => p.filter((x) => x.merchant !== d.merchant));
    setToast(null);
  };

  const copyRules = async () => {
    try {
      await navigator.clipboard.writeText(rulesText);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
  };

  if (!hydrated) return <div className="space-y-3">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-20" />)}</div>;

  return (
    <div className="space-y-5">
      <div>
        <Link href="/manage" className="-ml-1 inline-flex items-center gap-1 rounded-sm px-1 py-1.5 text-label font-medium text-ink-soft hover:text-ink">
          <ChevronLeft size={15} aria-hidden /> จัดการ
        </Link>
        <h1 className="page-title">รายการรอระบุ</h1>
      </div>

      <div className="card card-pad">
        {list.length === 0 ? (
          <Notice tone="success">จัดหมวดครบทุกร้านแล้ว ไม่มีรายการค้าง</Notice>
        ) : (
          <>
            <div className="flex items-end justify-between gap-3">
              <div>
                <div className="text-label text-ink-soft">ยังไม่รู้ว่าเป็นค่าอะไร</div>
                <div className="text-h1 font-bold tnum">{formatTHB(summary.total)}</div>
              </div>
              <div className="text-right text-caption text-ink-soft tnum">
                <div>{summary.merchants} ร้าน · {summary.rows} รายการ</div>
                <div>{formatPct(summary.share, 1)} ของรายจ่ายทั้งหมด</div>
              </div>
            </div>
            {settled.length > 0 && (
              <div className="mt-4">
                <ProgressBar value={settledTotal} max={settledTotal + summary.total} />
                <p className="mt-1.5 text-caption text-ink-soft tnum">
                  รอบนี้ระบุแล้ว {settled.length} ร้าน · {formatTHB(settledTotal)}
                </p>
              </div>
            )}
            <p className="mt-4 text-body-sm text-ink-soft">
              เลือกหมวดครั้งเดียว ใช้กับทุกรายการของร้านนั้น รวมถึงรายการที่นำเข้าในอนาคต
              ร้านที่ยอดมากสุดอยู่บนสุด
            </p>
          </>
        )}
      </div>

      {list.length > 0 && (
        <div className="card card-pad">
          <SectionTitle>ร้านที่รอระบุ</SectionTitle>
          <ul className="divide-y divide-line/60 -my-1">
            {list.map((m) => (
              <MerchantRow
                key={m.merchant}
                m={m}
                picks={picks}
                open={open === m.merchant}
                onToggle={() => setOpen(open === m.merchant ? null : m.merchant)}
                onPick={(c) => pick(m, c)}
              />
            ))}
          </ul>
        </div>
      )}

      {settled.length > 0 && (
        <div className="card card-pad">
          <SectionTitle>ระบุแล้วรอบนี้</SectionTitle>
          <ul className="divide-y divide-line/60">
            {settled.map((d) => (
              <li key={d.merchant} className="py-3 flex items-center gap-3 text-body">
                <div className="min-w-0 flex-1">
                  <div className="font-medium break-words">{d.merchant || '—'}</div>
                  <div className="mt-1 text-caption"><CategoryChip name={d.category} size={12} /></div>
                  <div className="mt-0.5 text-caption text-ink-soft tnum">{d.count} ครั้ง · {formatTHB(d.total)}</div>
                </div>
                <button type="button" onClick={() => undo(d)} className="btn-ghost btn-sm shrink-0" aria-label={`เลิกทำ ${d.merchant}`}>
                  <Undo2 size={14} aria-hidden /> เลิกทำ
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {ruleCount > 0 && (
        <div className="card card-pad">
          <SectionTitle>คัดลอกคำตอบ</SectionTitle>
          <p className="text-body-sm text-ink-soft mb-3">
            หมวดที่เลือกเก็บอยู่ในเครื่องนี้ ถ้าอยากให้บันทึกลงข้อมูลหลักถาวร คัดลอกแล้วส่งในแชทได้เลย
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={copyRules} className="btn-ghost btn-sm">
              {copied === 'ok' ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
              คัดลอกกฎทั้งหมด ({ruleCount})
            </button>
            <span role="status" className="text-caption text-ink-soft">
              {copied === 'ok' && 'คัดลอกแล้ว'}
              {copied === 'fail' && 'คัดลอกไม่สำเร็จ เบราว์เซอร์ไม่อนุญาต'}
            </span>
          </div>
        </div>
      )}

      {/* sits above the mobile tab bar and clear of the add button beside it */}
      <div role="status" aria-live="polite"
        className="fixed z-40 left-4 right-24 bottom-[5.5rem] sm:bottom-6 lg:left-1/2 lg:right-auto lg:-translate-x-1/2 lg:w-[26rem] pointer-events-none">
        {toast && (
          <div className="pointer-events-auto flex items-center gap-3 rounded-xl bg-ink text-surface pl-4 pr-2 py-2 shadow-lg">
            <span className="min-w-0 flex-1 text-caption">
              <span className="block truncate font-medium">{toast.merchant || '—'}</span>
              <span className="block truncate opacity-80">
                {toast.category === UNKNOWN_CATEGORY ? 'คงไว้ใน ค่าใช้จ่ายอื่น' : `ย้ายไป ${toast.category}`}
              </span>
            </span>
            <button type="button" onClick={() => undo(toast)}
              className="inline-flex items-center gap-1.5 min-h-9 rounded-full px-3 text-caption font-semibold shrink-0 hover:bg-surface/15">
              <Undo2 size={14} aria-hidden /> เลิกทำ
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
