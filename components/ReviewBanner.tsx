'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { ChevronRight, CircleHelp } from 'lucide-react';
import { useData } from './DataProvider';
import { formatTHB } from '@/lib/format';
import { unknownMerchants } from '@/lib/review';

/**
 * Entry point to the review queue. Renders nothing once the queue is empty,
 * so a finished job leaves no nag behind.
 */
export function ReviewBanner() {
  const { txns, rules, overrides, hydrated } = useData();
  const { merchants, total } = useMemo(() => {
    const list = unknownMerchants(txns, rules, overrides);
    return { merchants: list.length, total: list.reduce((s, m) => s + m.total, 0) };
  }, [txns, rules, overrides]);

  if (!hydrated || merchants === 0) return null;
  return (
    <Link href="/review" className="card card-hover flex items-center gap-3 px-5 py-4">
      <span className="grid place-items-center h-9 w-9 rounded-lg bg-warning/12 text-warning shrink-0">
        <CircleHelp size={18} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-medium">รายการรอระบุ</span>
        <span className="block text-caption text-ink-soft tnum">
          {merchants} ร้าน รวม {formatTHB(total)} ยังไม่รู้ว่าเป็นค่าอะไร
        </span>
      </span>
      <span className="inline-flex items-center gap-0.5 text-label font-medium text-brand shrink-0">
        ระบุหมวด <ChevronRight size={15} aria-hidden />
      </span>
    </Link>
  );
}
