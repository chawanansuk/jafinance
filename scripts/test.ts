/**
 * End-to-end logic tests over the exact code paths the UI calls
 * (data.materialize -> analytics -> budget -> io). Run: `npm test`.
 * Complements reconcile.ts (which is an independent oracle on the raw data).
 */
import { baseTransactions, materialize, makeId, dropBaseDuplicates } from '@/lib/data';
import {
  toSpendingEvents, grandTotal, aggregateByGroup, aggregateByCategory,
  aggregateByMonth, defaultMonth, projectMonth, topMerchants,
  detectRecurring, detectOutliers, fixedVsVariable, dailySpending, avgMonthlyByCategory, coverageGaps,
} from '@/lib/analytics';
import {
  suggestBudgets, categoryBudgetRows, monthSummary, cumulativeSavings, EMPTY_BUDGET,
} from '@/lib/budget';
import {
  parseImport, toCSV, splitPasted, parseDateLoose, parseAmountLoose, rowsFromMapping, dedupe,
} from '@/lib/io';
import { autoCategorize, refineCategory, repairChannelNoiseCategories } from '@/lib/autocat';
import { normalizeUobMerchant } from '@/lib/pdf/uob';
import { toStatementResult, verifyAiResult, resolveAiModel, AI_MODELS, DEFAULT_AI_MODEL } from '@/lib/ai/statement';
import { parseUobStatement, summarizeBill } from '@/lib/pdf/uob';
import { parseKbankStatement, classifyKbank } from '@/lib/pdf/kbank';
import { detectBank, parseStatement } from '@/lib/pdf/statement';
import { parseReceiptText } from '@/lib/ocr/receipt';
import { adaptiveThreshold } from '@/lib/ocr/extract';
import { categoryGroup } from '@/lib/categories';
import { migrateOverrides, migrateRules } from '@/lib/renames';
import renames from '@/data/renames.json';
import { unknownMerchants, reviewSummary, quickPickCategories, rulesAsText, UNKNOWN_CATEGORY } from '@/lib/review';
import {
  median, merchantStats, frequentMerchants, searchMerchants, findPossibleDuplicate,
  amountSteps, quickDates, toISODate, toHHMM,
} from '@/lib/suggest';
import { ACCOUNTS, accountLabel } from '@/lib/data';
import type { Transaction, BudgetState } from '@/lib/types';

let pass = 0, fail = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean) {
  if (cond) { pass++; } else { fail++; fails.push(name); console.log(`  ✗ ${name}`); }
}
function eq(name: string, a: number, b: number, tol = 0.01) {
  ok(`${name} (got ${a.toFixed(2)}, want ${b.toFixed(2)})`, Math.abs(a - b) <= tol);
}

const base = baseTransactions();
const txns = materialize(base);

console.log('\n── data / materialize ──');
ok('1931 base rows', base.length === 1931);
ok('all ids unique', new Set(base.map((t) => t.id)).size === 1931);
{
  const id = base.find((t) => t.merchant === 'Grab')!.id;
  const m = materialize(base, [], { categoryById: { [id]: 'คาเฟ่/ขนม' }, realIncomeById: {} }, {});
  const row = m.find((t) => t.id === id)!;
  ok('id override changes category', row.category === 'คาเฟ่/ขนม');
  ok('id override re-derives group', row.group === categoryGroup('คาเฟ่/ขนม'));
}
{
  // merchant rule recategorizes ALL rows of that merchant
  const m = materialize(base, [], { categoryById: {}, realIncomeById: {} }, { '7-Eleven': { merchant: '7-Eleven', category: 'คาเฟ่/ขนม' } });
  const sevens = m.filter((t) => t.merchant === '7-Eleven');
  ok('merchant rule hits all rows', sevens.length > 0 && sevens.every((t) => t.category === 'คาเฟ่/ขนม'));
}
{
  // per-id override beats merchant rule
  const id = base.find((t) => t.merchant === '7-Eleven')!.id;
  const m = materialize(base, [], { categoryById: { [id]: 'น้ำมัน/ปั๊ม' }, realIncomeById: {} }, { '7-Eleven': { merchant: '7-Eleven', category: 'คาเฟ่/ขนม' } });
  ok('id override beats merchant rule', m.find((t) => t.id === id)!.category === 'น้ำมัน/ปั๊ม');
}
{
  // transferKind attached from rule
  const m = materialize(base, [], { categoryById: {}, realIncomeById: {} }, { 'ปรารถนา': { merchant: 'ปรารถนา', transferKind: 'moving' } });
  ok('transferKind attached', m.some((t) => t.merchant === 'ปรารถนา' && t.transferKind === 'moving'));
}
{
  // regression: a manually-added essential row must keep its essential group
  // (Quick-add must set group from category; materialize trusts it when the
  // category is unchanged, so a wrong group would silently persist).
  ok('categoryGroup essential mapping', categoryGroup('ร้านสะดวกซื้อ') === 'essential' && categoryGroup('น้ำมัน/ปั๊ม') === 'essential');
  const added = { date: '2026-07-01', time: '', account: 'KBank ออมทรัพย์', direction: 'out' as const,
    amount: 50, category: 'ร้านสะดวกซื้อ', group: categoryGroup('ร้านสะดวกซื้อ'), merchant: '7-Eleven', desc: '', id: 'qa1' };
  const m = materialize(base, [added as any]);
  ok('manual essential row stays essential', m.find((t) => t.id === 'qa1')!.group === 'essential');
}

console.log('\n── analytics ──');
eq('net total (incl transfer)', grandTotal(toSpendingEvents(txns)), 451703.23, 0.5);
{
  // after the Grab-ride rule, cheap Grab rows < ฿120 move essential<-discretionary
  const g = aggregateByGroup(toSpendingEvents(txns));
  eq('essential (+ Grab rides)', g.essential, 136988.67);
  eq('discretionary net (- Grab rides)', g.discretionary, 203778.25);
  eq('transfer (excl card settlement)', g.transfer, 110936.31);
  eq('net unchanged by reclassification', g.essential + g.discretionary + g.transfer, 451703.23, 1);
}
{
  const travel = toSpendingEvents(txns).filter((e) => e.category === 'ที่พัก/ท่องเที่ยว').reduce((s, e) => s + e.signed, 0);
  eq('travel net (refund-routed)', travel, 16009.39, 0.5);
}
{
  const months = aggregateByMonth(txns);
  ok('defaultMonth = 2026-10', defaultMonth(months) === '2026-10');
  ok('Feb flagged incomplete', months.find((m) => m.month === '2026-02')!.incomplete);
  ok('Mar complete (UOB carries the weight)', !months.find((m) => m.month === '2026-03')!.incomplete);
  ok('May complete', !months.find((m) => m.month === '2026-05')!.incomplete);
  ok('June complete (UOB statement added)', !months.find((m) => m.month === '2026-06')!.incomplete);
}
ok('projection Feb unreliable', projectMonth(txns, '2026-02').reliable === false);
ok('projection July reliable (UOB covers 1-20 Jul)', projectMonth(txns, '2026-07').reliable === true);
// Aug flipped to reliable once the 21 Jul-20 Aug card bill landed: before it,
// the month had full KBank but ZERO UOB and spend-weighted coverage refused it.
ok('projection Aug reliable (card bill covers 1-20 Aug)', projectMonth(txns, '2026-08').reliable === true);
// KBank covers all of September and UOB runs to 21 Sep, so the month is reliable
ok('projection Sep reliable (KBank full month + UOB to 21 Sep)', projectMonth(txns, '2026-09').reliable === true);
ok('projection Feb projected=null', projectMonth(txns, '2026-02').projected === null);
ok('projection May reliable', projectMonth(txns, '2026-05').reliable === true);
{
  const top = topMerchants(txns, { limit: 5 });
  ok('top merchant = Grab', top[0].merchant === 'Grab');
  ok('top excludes transfer (no ปรารถนา)', !top.some((m) => m.merchant === 'ปรารถนา'));
}
{
  const tagged = txns.map((t) => (t.merchant === 'ปรารถนา' && t.group === 'transfer' ? { ...t, transferKind: 'moving' as const } : t));
  const before = grandTotal(toSpendingEvents(tagged));
  const after = grandTotal(toSpendingEvents(tagged, { excludeMovingTransfers: true }));
  eq('excludeMoving removes ปรารถนา', before - after, 19263.25, 0.5);
}
{
  const before = grandTotal(toSpendingEvents(txns));
  const after = grandTotal(toSpendingEvents(txns, { excludeOneOff: true }));
  ok('excludeOneOff removes travel+hospital', before - after > 20000);
}
ok('recurring detects AUD/Grab', detectRecurring(txns).some((r) => r.category.includes('AUD') || r.merchant === 'Grab'));
ok('outliers found', detectOutliers(txns).length > 0);
{
  const fv = fixedVsVariable(txns);
  ok('fixedVsVariable positive', fv.fixed > 0 && fv.variable > 0);
}
{
  const ds = dailySpending(txns);
  ok('dailySpending sorted & non-empty', ds.length > 30 && ds[0].date <= ds[ds.length - 1].date);
  const sum = ds.reduce((s, d) => s + d.total, 0);
  eq('dailySpending sums to net total', sum, 451703.23, 1);
  const avg = avgMonthlyByCategory(txns);
  ok('avgMonthlyByCategory has Grab', (avg['Grab/เดลิเวอรี่/แท็กซี่'] ?? 0) > 0);
}

console.log('\n── budget ──');
{
  const sug = suggestBudgets(txns);
  ok('suggestBudgets non-empty', Object.keys(sug).length > 0);
  ok('suggestBudgets rounded to 100', Object.values(sug).every((v) => v % 100 === 0));
}
{
  const state: BudgetState = { byMonth: { '2026-05': { 'อาหาร/ร้านอาหาร': 5000 } }, income: { '2026-05': 50000 }, ceiling: {} };
  const rows = categoryBudgetRows(txns, state, '2026-05');
  const food = rows.find((r) => r.category === 'อาหาร/ร้านอาหาร');
  ok('budget row has actual', !!food && food.actual > 0);
  const sum = monthSummary(txns, state, '2026-05');
  eq('savings = income - actual', sum.savings, 50000 - sum.totalActual, 0.5);
  ok('savingsRate sensible', sum.savingsRate < 1 && sum.savingsRate !== 0);
}
{
  const state: BudgetState = { byMonth: {}, income: { '2026-04': 60000, '2026-05': 50000 }, ceiling: {}, savingsGoal: 30000 };
  const cs = cumulativeSavings(txns, state);
  ok('savings counts only income months', cs.points.length === 2);
  const expected = cs.points.reduce((s, p) => s + p.net, 0);
  eq('totalSaved = sum of nets', cs.totalSaved, expected, 0.5);
  ok('last cumulative = totalSaved', Math.abs(cs.points[cs.points.length - 1].cumulative - cs.totalSaved) < 0.5);
}

console.log('\n── import / export (io) ──');
{
  const jsonText = JSON.stringify(base.map(({ id, ...r }) => r));
  const res = parseImport(jsonText, txns);
  ok('re-import all -> 0 added', res.added.length === 0);
  ok('re-import all -> all duplicates', res.duplicates === 1931);
  ok('overlap warned on re-import', res.overlaps.length > 0);
}
{
  const novel = [{ date: '2026-07-01', time: '', account: 'UOB บัตรเครดิต', direction: 'out', amount: 99, category: 'คาเฟ่/ขนม', group: 'discretionary', merchant: 'NEWCAFE', desc: 'NEW ROW' }];
  const res = parseImport(JSON.stringify(novel), txns);
  ok('novel row imported', res.added.length === 1 && res.duplicates === 0);
}
{
  // two identical NEW rows must BOTH be kept (genuine same-key repeat)
  const r = { date: '2026-07-02', time: '', account: 'UOB บัตรเครดิต', direction: 'out', amount: 50, category: 'อาหาร/ร้านอาหาร', group: 'discretionary', merchant: 'X', desc: 'DUP' };
  const res = parseImport(JSON.stringify([r, r]), txns);
  ok('genuine same-key repeats both kept', res.added.length === 2);
  ok('repeats get distinct ids', new Set(res.added.map((t) => t.id)).size === 2);
}
{
  const csv = toCSV(base.slice(0, 10) as Transaction[]);
  const back = parseImport(csv, []);
  ok('CSV roundtrip parses 10 rows', back.added.length === 10);
}
{
  // regression: PDF importer normalizes merchant differently than the base data
  // (base "Shell" vs PDF "SHELL 1078F CO UDOMPOR") — dedup must still match via
  // the raw desc so re-importing an already-present statement adds nothing.
  const raw = {
    date: '2026-05-18', time: '', account: 'UOB บัตรเครดิต', direction: 'out' as const,
    amount: 1130, category: 'น้ำมัน/ปั๊ม', group: 'essential' as const,
    merchant: 'SHELL 1078F CO UDOMPOR', desc: 'SHELL 1078F CO UDOMPOR BANGKOK',
  };
  const res = dedupe([raw], materialize(base));
  ok('dedup ignores merchant normalization (Shell case)', res.added.length === 0 && res.duplicates === 1);
}
{
  // cleanup: imported rows that restate base transactions are dropped even when
  // merchant AND desc differ, as long as date+account+amount match a base row.
  const bm = base.find((t) => t.account.startsWith('UOB') && t.amount === 652 && t.date === '2026-05-20')!;
  const importedDup = { ...bm, merchant: 'DIFFERENT', desc: 'DIFFERENT TEXT', category: 'ค่าใช้จ่ายอื่น', id: 'dup1' };
  const importedNew = { ...bm, date: '2026-07-09', amount: 99, merchant: 'NEWJUNE', desc: 'NEW', id: 'new1' };
  const kept = dropBaseDuplicates([importedDup as any, importedNew as any], base);
  ok('dropBaseDuplicates removes base-overlap row', !kept.some((t) => t.id === 'dup1'));
  ok('dropBaseDuplicates keeps genuinely new row', kept.some((t) => t.id === 'new1'));
}

console.log('\n── autocat & pasted import ──');
ok('autocat: Grab', autoCategorize('Grab', 'WWW.GRAB.COM') === 'Grab/เดลิเวอรี่/แท็กซี่');
ok('autocat: 7-Eleven', autoCategorize('7-Eleven', 'TMN 7-11') === 'ร้านสะดวกซื้อ');
ok('autocat: Shell -> fuel', autoCategorize('Shell', '') === 'น้ำมัน/ปั๊ม');
ok('autocat: unknown -> fallback', autoCategorize('ZZZ', 'qqq') === 'ค่าใช้จ่ายอื่น');
ok('autocat: rule beats keyword', autoCategorize('Grab', '', { Grab: { merchant: 'Grab', category: 'คาเฟ่/ขนม' } }) === 'คาเฟ่/ขนม');
ok('parseDateLoose ISO', parseDateLoose('2026-06-10') === '2026-06-10');
ok('parseDateLoose DD/MM/YYYY', parseDateLoose('10/06/2026') === '2026-06-10');
ok('parseDateLoose Buddhist year', parseDateLoose('10/06/2569') === '2026-06-10');
ok('parseDateLoose ISO Buddhist year', parseDateLoose('2569-06-10') === '2026-06-10');
ok('parseAmountLoose strips ฿/commas', parseAmountLoose('฿1,234.50').value === 1234.5);
ok('parseAmountLoose detects negative', parseAmountLoose('-120').negative === true);
{
  const grid = splitPasted('2026-06-10, 120, Grab, ค่าเดินทาง\n2026-06-11, 89, 7-Eleven, ของใช้');
  ok('splitPasted rows/cols', grid.length === 2 && grid[0].length === 4);
  const raws = rowsFromMapping(grid, { date: 0, amount: 1, merchant: 2, desc: 3, account: 'KBank ออมทรัพย์', directionMode: 'out' },
    (m, d) => autoCategorize(m, d));
  ok('rowsFromMapping builds 2 rows', raws.length === 2);
  ok('rowsFromMapping auto-categorizes', raws[0].category === 'Grab/เดลิเวอรี่/แท็กซี่');
  const res = dedupe(raws, []);
  ok('dedupe adds new pasted rows', res.added.length === 2);
}
{
  // sign mode: negative -> out, positive -> in
  const grid = splitPasted('2026-06-10\t-50\tA\n2026-06-10\t50\tB');
  const raws = rowsFromMapping(grid, { date: 0, amount: 1, merchant: 2, desc: null, account: 'x', directionMode: 'sign' }, () => 'ค่าใช้จ่ายอื่น');
  ok('sign mode: negative=out', raws[0].direction === 'out');
  ok('sign mode: positive=in', raws[1].direction === 'in');
}

console.log('\n── UOB PDF parser ──');
{
  // synthetic fixture in the real statement's line format (no real data)
  const lines = [
    '24 MAY 2026',
    'CARD NUMBER (S) TOTAL BALANCE MINIMUM PAYMENT',
    '5271 73XX XXXX 4020 1,300.00 200.00',
    'TOTAL 1,300.00 200.00',
    'PREVIOUS BALANCE 1,000.00',
    '15 MAY 15 MAY PAYMENT THANK YOU - UOBT TMRW APP 1,000.00 CR',
    '23 APR 22 APR WWW.GRAB.COM BANGKOK 138.00',
    '24 APR 23 APR TMN 7-11 BANGKOK 62.00',
    '05 MAY 03 MAY SUSHIRO GH BANGKOK 1,200.00',
    '06 MAY 05 MAY SOME REFUND 100.00 CR',
  ];
  const r = parseUobStatement(lines);
  ok('uob: excludes payment, parses 4 txns', r.transactions.length === 4);
  ok('uob: statement date', r.summary.statementDate === '2026-05-24');
  ok('uob: previous/total/min balances', r.summary.previousBalance === 1000 && r.summary.totalBalance === 1300 && r.summary.minPayment === 200);
  ok('uob: payments summed', r.summary.payments === 1000);
  eq('uob: parsedNet (debit-credit)', r.summary.parsedNet, 1300);
  eq('uob: expectedNet', r.summary.expectedNet ?? -1, 1300);
  ok('uob: reconciled', r.summary.reconciled === true);
  ok('uob: account from card no.', r.account === '5271 73XX XXXX 4020');
  const grab = r.transactions.find((t) => t.desc.includes('GRAB'))!;
  ok('uob: Grab normalized + categorized', grab.merchant === 'Grab' && grab.category === 'Grab/เดลิเวอรี่/แท็กซี่');
  ok('uob: 7-11 normalized', r.transactions.find((t) => t.desc.includes('7-11'))!.merchant === '7-Eleven');
  const ref = r.transactions.find((t) => t.direction === 'in')!;
  ok('uob: refund -> refund group/category', ref.group === 'refund' && ref.category === 'คืนเงิน (refund)');
  ok('uob: trans-date used, APR=2026-04', grab.date === '2026-04-22');
}
{
  // year rollback: a DEC transaction on a MAY-2026 statement is 2025
  const r = parseUobStatement(['24 MAY 2026', '10 JAN 28 DEC OLD THING BANGKOK 50.00']);
  ok('uob: year rolls back across Dec', r.transactions[0].date === '2025-12-28');
}
{
  // bill summary groups purchases by category, nets in-bill refunds aside
  const r = parseUobStatement([
    '24 MAY 2026', 'TOTAL 300.00 50.00', 'PREVIOUS BALANCE 0.00',
    '23 APR 22 APR WWW.GRAB.COM BANGKOK 200.00',
    '24 APR 23 APR TMN 7-11 BANGKOK 100.00',
    '25 APR 24 APR REFUND 50.00 CR',
  ]);
  const sm = summarizeBill(r.transactions);
  ok('summarizeBill purchases = 300', sm.purchases === 300);
  ok('summarizeBill refunds = 50', sm.refunds === 50);
  ok('summarizeBill sorted desc + grouped', sm.byCategory[0].total === 200 && sm.byCategory.length === 2);
  ok('summarizeBill date range', sm.dateFrom === '2026-04-22' && sm.dateTo === '2026-04-24');
}

console.log('\n── Grab ride rule (< ฿120 = transport) ──');
ok('grab < 120 -> transport', autoCategorize('Grab', 'WWW.GRAB.COM', {}, 100) === 'เดินทาง/ขนส่ง');
ok('grab >= 120 -> delivery', autoCategorize('Grab', 'WWW.GRAB.COM', {}, 150) === 'Grab/เดลิเวอรี่/แท็กซี่');
ok('grab no amount -> delivery (default)', autoCategorize('Grab', 'WWW.GRAB.COM') === 'Grab/เดลิเวอรี่/แท็กซี่');
ok('refineCategory leaves non-grab alone', refineCategory('7-Eleven', '', 'ร้านสะดวกซื้อ', 50) === 'ร้านสะดวกซื้อ');
ok('explicit Grab rule beats ride heuristic', autoCategorize('Grab', '', { Grab: { merchant: 'Grab', category: 'คาเฟ่/ขนม' } }, 50) === 'คาเฟ่/ขนม');
{
  // existing data: a Grab base row under ฿120 is reclassified to transport
  const m = materialize(base);
  const small = m.find((t) => t.merchant === 'Grab' && t.direction === 'out' && t.amount < 120)!;
  ok('existing Grab < 120 reclassified', small.category === 'เดินทาง/ขนส่ง' && small.group === 'essential');
  const big = m.find((t) => t.merchant === 'Grab' && t.direction === 'out' && t.amount >= 120)!;
  ok('existing Grab >= 120 unchanged', big.category === 'Grab/เดลิเวอรี่/แท็กซี่');
}

console.log('\n── card-bill settlement (no double-count) ──');
ok('autocat: KBank card payment', autoCategorize('', 'ชำระค่าบัตรเครดิต UOB') === 'ชำระบัตรเครดิต');
ok('autocat: UOB Premier -> settlement', autoCategorize('UOB PREMIER', '') === 'ชำระบัตรเครดิต');
ok('settlement is transfer group', categoryGroup('ชำระบัตรเครดิต') === 'transfer');
{
  const settle = { date: '2026-07-05', time: '', account: 'KBank ออมทรัพย์', direction: 'out' as const,
    amount: 40000, category: 'ชำระบัตรเครดิต', group: 'transfer' as const, merchant: 'UOB', desc: 'ชำระบัตร', id: 'settle1' };
  const m = materialize(base, [settle as any]);
  eq('card-bill payment excluded from net (no double count)', grandTotal(toSpendingEvents(m)), 451703.23, 1);
  ok('settlement still appears in txn list', m.some((t) => t.id === 'settle1'));
}

console.log('\n── KBank statement parser ──');
{
  // transcribed from a real K-DEPOSIT statement (12–18 Jun 2026)
  const L = [
    'รอบระหว่างวันที่ 12/06/2026 - 18/06/2026',
    'ยอดยกไป 192.97',
    'รวมถอนเงิน 20 รายการ 2,922.25',
    'รวมฝากเงิน 1 รายการ 3,000.00',
    '12-06-26 ยอดยกมา 115.22',
    '12-06-26 17:36 รับโอนเงิน 3,000.00 3,115.22 Internet/Mobile SCB จาก SCB X5730 นาย ชวมันท์ สุขพรช++',
    '12-06-26 17:37 ชำระเงิน 507.00 2,608.22 MAKE by KBank เพื่อชำระ Ref X3115 อร่อยแซงคิว',
    '13-06-26 15:51 ชำระเงิน 50.00 2,558.22 MAKE by KBank เพื่อชำระ Ref X3473 TrueMoney Shop',
    '13-06-26 18:36 ชำระเงิน 150.00 2,408.22 MAKE by KBank บริษัท อัครอส ร้อย จำกัด',
    '14-06-26 17:19 ชำระเงิน 20.00 2,388.22 MAKE by KBank โลตัส อีเทอรี่',
    '14-06-26 17:42 ชำระเงิน 96.00 2,292.22 MAKE by KBank GOLDEN DONUTS',
    '15-06-26 15:59 ชำระเงิน 65.00 2,227.22 MAKE by KBank ร้านเวเนตี้',
    '15-06-26 16:04 ชำระเงิน 36.00 2,191.22 MAKE by KBank แพนเค้กหน้าออส',
    '16-06-26 06:54 โอนเงิน 50.00 2,141.22 MAKE by KBank โอนไป พร้อมเพย์ X9709 น.ส. สุราดร์ แซ่เด่++',
    '16-06-26 07:39 ชำระเงิน 105.00 2,036.22 MAKE by KBank SCB มณี SHOP',
    '16-06-26 10:03 โอนเงิน 300.00 1,736.22 MAKE by KBank โอนไป X9576 นาง ธัญญาภรณ์ ปราณ++',
    '16-06-26 11:18 ชำระเงิน 45.00 1,691.22 MAKE by KBank ร้านกันต์เอง',
    '16-06-26 11:21 ชำระเงิน 94.00 1,597.22 MAKE by KBank พรมาเรีย เบเกอรี่',
    '16-06-26 15:25 ชำระเงิน 180.00 1,417.22 MAKE by KBank ทุกอย่าง 20 by Apple',
    '16-06-26 18:02 ชำระเงิน 385.00 1,032.22 MAKE by KBank อร่อยแซงคิว',
    '17-06-26 06:14 ชำระเงิน 200.00 832.22 MAKE by KBank บจก. ทรู มันนี่',
    '17-06-26 08:13 โอนเงิน 50.00 782.22 MAKE by KBank โอนไป X2102 น.ส. ณัฐวดี++',
    '18-06-26 11:11 โอนเงิน 60.00 722.22 MAKE by KBank โอนไป X8535 นาย สงวน++',
    '18-06-26 14:50 โอนเงิน 481.25 240.97 MAKE by KBank โอนไป X3473 น.ส. ชลิตตรณ์ ปราณ++',
    '18-06-26 15:56 ชำระเงิน 18.00 222.97 MAKE by KBank บริษัท ซันเวนติ้ง',
    '18-06-26 16:06 โอนเงิน 30.00 192.97 MAKE by KBank โอนไป X1770 นาย ประสิทธิ์ โยตา++',
  ];
  const r = parseKbankStatement(L);
  ok('kbank: parses 21 rows', r.transactions.length === 21);
  ok('kbank: 1 in / 20 out', r.transactions.filter((t) => t.direction === 'in').length === 1 && r.transactions.filter((t) => t.direction === 'out').length === 20);
  eq('kbank: parsedOut = control', r.summary.parsedOut, 2922.25);
  eq('kbank: parsedIn = control', r.summary.parsedIn, 3000);
  ok('kbank: reconciled', r.summary.reconciled === true);
  ok('kbank: first row deposit -> income', r.transactions[0].direction === 'in' && r.transactions[0].category === 'รายรับ (เงินเข้า)');
  ok('kbank: โอนไป -> transfer category', r.transactions.find((t) => t.desc.includes('โอนไป'))!.category === 'โอนเงิน/บุคคล');
  ok('kbank: date 20yy-mm-dd', r.transactions[0].date === '2026-06-12');
  ok('kbank: account KBank', r.transactions[0].account === 'KBank ออมทรัพย์');
  // unified dispatch detects KBank and parses
  ok('detectBank -> KBank', detectBank(L) === 'KBank');
  const u = parseStatement(L);
  ok('parseStatement KBank', u != null && u.bank === 'KBank' && u.transactions.length === 21 && u.reconciled);
}
{
  const L = ['24 MAY 2026', 'UOB PREMIER', 'TOTAL 1,300.00 200.00', 'PREVIOUS BALANCE 1,000.00',
    '15 MAY 15 MAY PAYMENT THANK YOU 1,000.00 CR', '23 APR 22 APR WWW.GRAB.COM BANGKOK 200.00'];
  ok('detectBank -> UOB', detectBank(L) === 'UOB');
  const u = parseStatement(L);
  ok('parseStatement UOB', u != null && u.bank === 'UOB' && u.transactions.length === 1);
  ok('detectBank unknown -> null', detectBank(['random text 123']) === null);
}

console.log('\n── OCR preprocess (adaptive binarization) ──');
{
  // Synthetic 40x10 image: a left->right brightness gradient (50..200, like an
  // unevenly-lit photo) with two ink strokes — one in the dark region (x=5),
  // one in the bright region (x=35), each 45 darker than its local background.
  const w = 40, h = 10;
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const bg = Math.round(50 + (150 * x) / (w - 1));
      gray[y * w + x] = x === 5 || x === 35 ? bg - 45 : bg;
    }
  }
  // A single global threshold cannot separate ink from paper across the gradient:
  // dark-region PAPER (x=4) reads darker than bright-region INK (x=35).
  ok('global threshold (128) would misclassify both ends', gray[4] < 128 && !(gray[35] < 128));

  const bin = adaptiveThreshold(gray, w, h, 4, 20);
  ok('adaptive: ink in dark region -> black', bin[5] === 0);
  ok('adaptive: ink in bright region -> black', bin[35] === 0);
  ok('adaptive: paper stays white (both ends)', bin[4] === 255 && bin[20] === 255 && bin[36] === 255);
  ok('adaptive: output is strictly binary', bin.every((v) => v === 0 || v === 255));
}

console.log('\n── KBank row parser: OCR separator tolerance ──');
{
  // OCR often renders the date/time cell with / and . instead of - and :.
  // The clean PDF-text shape must still parse, and so must the noisy one.
  const r = parseKbankStatement([
    '12/06/26 17.37 ชำระเงิน 507.00 2,608.22 MAKE by KBank เพื่อชำระ Ref X3115 ร้านอร่อย',
  ]);
  ok('kbank: parses / and . separators', r.transactions.length === 1);
  ok('kbank: date normalized', r.transactions[0].date === '2026-06-12');
  ok('kbank: time normalized to HH:MM', r.transactions[0].time === '17:37');
  ok('kbank: amount intact', r.transactions[0].amount === 507);
}

console.log('\n── KBank balance-column self-correction ──');
{
  // row 2's amount is misread by OCR (300.00 -> 30.00), but the running-balance
  // column is intact. Control totals don't match the amount column, so the
  // parser reconstructs amounts from the balance deltas and recovers 300.00.
  const L = [
    'ยอดยกมา 1,000.00',
    'รวมถอนเงิน 2 รายการ 500.00',
    'รวมฝากเงิน 1 รายการ 150.00',
    '01-06-26 09:00 ชำระเงิน 200.00 800.00 MAKE by KBank ร้าน A',
    '02-06-26 09:00 ชำระเงิน 30.00 500.00 MAKE by KBank ร้าน B',
    '03-06-26 09:00 รับโอนเงิน 150.00 650.00 รับโอน X',
  ];
  const r = parseKbankStatement(L);
  ok('balance-fix: reconciles after correction', r.summary.reconciled === true);
  ok('balance-fix: amountSource = balance', r.summary.amountSource === 'balance');
  ok('balance-fix: misread 30 -> 300', r.transactions[1].amount === 300);
  ok('balance-fix: correct rows untouched', r.transactions[0].amount === 200 && r.transactions[2].amount === 150);
  eq('balance-fix: parsedOut = control', r.summary.parsedOut, 500);
  eq('balance-fix: parsedIn = control', r.summary.parsedIn, 150);
}
{
  // when the amount column already reconciles, the balance path is NOT used
  // (amounts pass through untouched).
  const L = [
    'ยอดยกมา 1,000.00',
    'รวมถอนเงิน 1 รายการ 200.00',
    '01-06-26 09:00 ชำระเงิน 200.00 800.00 MAKE by KBank ร้าน A',
  ];
  const r = parseKbankStatement(L);
  ok('clean statement keeps amount column', r.summary.amountSource === 'column' && r.transactions[0].amount === 200);
}

console.log('\n── autocat: new merchant keywords (UOB import) ──');
ok('christian hospital -> health', autoCategorize('BANGKOK CHRISTIAN HOSP', 'BANGKOK CHRISTIAN HOSP BANGKOK') === 'โรงพยาบาล/สุขภาพ');
ok('abbrev HOS. -> health', autoCategorize('BANGKOK CHRISTIAN HOS.', 'BANGKOK CHRISTIAN HOS. BANGKOK') === 'โรงพยาบาล/สุขภาพ');
ok('izakaya -> restaurant', autoCategorize('KENSHIN IZAKAYA', '') === 'อาหาร/ร้านอาหาร');
ok('katsu -> restaurant', autoCategorize('KATSU MIDORI', '') === 'อาหาร/ร้านอาหาร');
ok('black canyon -> cafe', autoCategorize('BLACK CANYON', '') === 'คาเฟ่/ขนม');
ok('car rent -> transport', autoCategorize('PRIME CAR RENT', '') === 'เดินทาง/ขนส่ง');
ok('unknown UOB merchant stays fallback', autoCategorize('HCB00152-IMCN', 'HCB00152-IMCN BANGKOK') === 'ค่าใช้จ่ายอื่น');
ok('iServiceCCP now resolves to health', autoCategorize('TMN ISERVICECCP', 'TMN ISERVICECCP BANGKOK') === 'โรงพยาบาล/สุขภาพ');
ok('BAR BQ (no spaces) -> restaurant', autoCategorize('', 'BAR BQ PLAZA-L.RATCHAP NONTHABURI') === 'อาหาร/ร้านอาหาร');

console.log('\n── autocat: a venue is not a category ──');
{
  // a shop INSIDE a mall/hypermarket must keep its own category — the venue
  // keyword only decides rows nothing more specific claimed
  ok('shabu in Big C -> restaurant', autoCategorize('', 'SHABUSHI BIG C SARABUR SARABURI') === 'อาหาร/ร้านอาหาร');
  ok('curry house in Lotus -> restaurant', autoCategorize('', 'TANA CURRY HOUSE-LOTUS NONTHABURI') === 'อาหาร/ร้านอาหาร');
  ok('KFC in Big C -> restaurant', autoCategorize('', 'KFC BIG C RATCHADA') === 'อาหาร/ร้านอาหาร');
  ok('Starbucks in Lotus -> cafe', autoCategorize('', 'STARBUCKS LOTUS PHRA RAM 4') === 'คาเฟ่/ขนม');
  ok('Watsons in Big C -> health', autoCategorize('', 'WATSONS BIG C LADPRAO') === 'โรงพยาบาล/สุขภาพ');
  // …and the venue itself still resolves to the venue
  ok('plain Lotus -> supermarket', autoCategorize('Lotus', 'TMN LOTUS HYPER BANGKOK') === 'ห้าง/ซูเปอร์มาร์เก็ต');
  ok('plain Tops -> supermarket', autoCategorize('Tops', 'TOPS-LAD YA BANGKOK') === 'ห้าง/ซูเปอร์มาร์เก็ต');
  ok('plain Makro -> supermarket', autoCategorize('Makro', 'MAKRO_SATHORN BANGKOK') === 'ห้าง/ซูเปอร์มาร์เก็ต');
}
{
  // the seed data must not label one store two ways — a split silently drops
  // part of a store's spend out of its own category (and out of its budget)
  const byMerchant = new Map<string, Set<string>>();
  for (const t of base) {
    if (!byMerchant.has(t.merchant)) byMerchant.set(t.merchant, new Set());
    byMerchant.get(t.merchant)!.add(t.category);
  }
  // Grab (ride vs delivery by fare) and Airbnb/Booking (charge vs refund) are
  // deliberate splits; everything else must be single-category.
  const EXPECTED_SPLITS = new Set(['Grab', 'Airbnb', 'Booking.com', 'The Mall', 'ทุกอย่าง 20 by Apple', 'ชันมุน เอนเตอร์ไพรซ์']);
  const split = [...byMerchant.entries()].filter(([m, s]) => s.size > 1 && !EXPECTED_SPLITS.has(m));
  ok(`no unexpected merchant split across categories (${split.map(([m]) => m).join(', ') || 'none'})`, split.length === 0);
}

console.log('\n── autocat: channel noise must not drive category ──');
// A shop with no category signal must fall to the neutral fallback, and one
// with a real signal must get its real category — the channel text "MAKE by
// KBank" must never turn either into a person transfer.
ok('MAKE by KBank not swallowed (no signal → fallback)', autoCategorize('PANYA TRADING', 'MAKE by KBank PANYA TRADING CO.,LTD.', {}, 96) === 'ค่าใช้จ่ายอื่น');
ok('MAKE by KBank not swallowed (shop keeps its own category)', autoCategorize('GOLDEN DONUTS', 'MAKE by KBank GOLDEN DONUTS (THAILAND) CO.,LTD.', {}, 96) === 'คาเฟ่/ขนม');

console.log('\n── UOB merchant names match the stored ones ──');
{
  const cases: [string, string][] = [
    ['DESIGN VILLAGE PHUTTAMONTBANGKOK', 'Design Village'],
    ['SF-DESIGN VILLAGE PHUT BANGKOK', 'SF-DESIGN VILLAGE PHUT'],          // cinema, not the mall
    ['MAGURO-DESIGN VILLAGE BANGKOK', 'MAGURO-DESIGN VILLAGE'],            // restaurant, not the mall
    ['SRIBUSANA LIMITED PART BANGKOK', 'ศรีบุษณา'],
    ['TMN ISERVICECCP BANGKOK', 'iServiceCCP'],
    ["YAYOI(Y217)-I'M CHINAT BANGKOK", 'Yayoi'],
    ['228 SCT-IM PARK SAM YA BANGKOK', 'SCT'],
    ["436 SCT-I'M CHINA TOWN BANGKOK", 'SCT'],
    ['BANGKOK CHRISTIAN HOS. BANGKOK', 'รพ.กรุงเทพคริสเตียน'],
    ['HOME PRODUCT(BANGNA KM BANGKOK', 'HomePro'],
    ['HARBORLAND GROUP-MALL BANGKOK', 'HarborLand'],
    ['AMZ_SD4399 G2 CONNECT BANGKOK', 'Café Amazon'],
    ['BLACK CANYON SAINT LOU BANGKOK', 'Black Canyon'],
    ["KIN DONBURI CAFE-I'M P BANGKOK", 'Kin Donburi'],
    ['HAMASUSHI-CENTRAL PINK BANGKOK', 'Hama Sushi'],
    ['DONKI THANIYA PLAZA BANGKOK', 'Don Don Donki'],
    ['SHELL 0190F CO MONTIEN BANGKOK', 'Shell'],
    ['BSRC-SUPTHANAKAMOL(BOR BANGKOK', 'BSRC (บางจาก)'],
    ['SF-DESIGN VILLAGE PHUT BANGKOK', 'SF-DESIGN VILLAGE PHUT'],
  ];
  for (const [raw, want] of cases) ok(`UOB "${raw}" → ${want}`, normalizeUobMerchant(raw) === want);
}

console.log('\n── autocat: Thai names seen on KBank statements ──');
ok('คอฟฟี่ → café', autoCategorize('เทร็นด้อตโต้ โฮม ออฟ คอฟฟี่', 'เพื่อชำระ Ref X5466 เทร็นด้อตโต้ โฮม ออฟ คอฟฟี่', {}, 85) === 'คาเฟ่/ขนม');
ok('โดนัท → café', autoCategorize('ยู เอฟ โอ โดนัท', 'เพื่อชำระ Ref X2692 ยู เอฟ โอ โดนัท', {}, 130) === 'คาเฟ่/ขนม');
ok('vending machine → café', autoCategorize('ซันเวนดิ้ง', 'เพื่อชำระ Ref X007S บริษัท ซันเวนดิ้ง เทคโนโลยี จำกัด (มหาชน)', {}, 22) === 'คาเฟ่/ขนม');
ok('Boonterm vending ≠ top-up kiosk', autoCategorize('ร้านเวนดิ้งบายบุญเติม', 'เพื่อชำระ Ref X8534 ร้านเวนดิ้งบายบุญเติม', {}, 25) === 'คาเฟ่/ขนม');
ok('สุกี้ (Thai) → restaurant', autoCategorize('สุกี้ตี๋น้อย', 'เพื่อชำระ Ref X2001 สุกี้ตี๋น้อย-แอมพาร์ค จุฬา', {}, 462.56) === 'อาหาร/ร้านอาหาร');
ok('เอ็มอาร์ที → transport', autoCategorize('', 'เพื่อชำระ Ref X8001 เอ็มอาร์ที-วัดมังกร', {}, 32) === 'เดินทาง/ขนส่ง');
ok('laundromat → ค่าซักผ้า', autoCategorize('OTTERI WASH AND DRY', 'เพื่อชำระ Ref X4159 Ksher_OTTERI WASH AND DRY', {}, 70) === 'ค่าซักผ้า');
ok('ซักรีด (Thai) → ค่าซักผ้า', autoCategorize('ร้านซักอบรีด ป้าแดง', '', {}, 60) === 'ค่าซักผ้า');
// the ATM's location is a shop name — the withdrawal must still win
ok('ATM at 7-11 is a withdrawal, not a 7-Eleven purchase', autoCategorize('ถอนเงิน ATM', 'ATM 7-11 สาทร 10 (7227) บางรัก กทม. รหัสอ้างอิง ATMC4529', {}, 400) === 'ถอนเงินสด');
ok('ATM at Lotus is a withdrawal, not groceries', autoCategorize('', 'ATM Lotus พระราม 3 รหัสอ้างอิง ATMB1234', {}, 1000) === 'ถอนเงินสด');
// identities confirmed by the owner (Oct 2026)
ok('Super Turtle (BTS kiosk) → convenience store', autoCategorize('Super Turtle', 'SUPER TURTLE PUBLIC', {}, 35) === 'ร้านสะดวกซื้อ');
ok('AMZ_ card descriptor → Café Amazon', autoCategorize('', 'AMZ_SD4399 G2 CONNECT BANGKOK', {}, 365) === 'คาเฟ่/ขนม');
ok('P.P.Prime Energy → fuel', autoCategorize('', 'เพื่อชำระ Ref X9598 P.P.PRIME ENERGY COMPANY LIMITED', {}, 180) === 'น้ำมัน/ปั๊ม');
ok('Max Card gateway → fuel', autoCategorize('แมกซ์ การ์ด', 'แมกซ์ การ์ด เพย์เมนต์ เกตเวย์', {}, 150) === 'น้ำมัน/ปั๊ม');
ok('Boonterm vending → café, not top-up', autoCategorize('ตู้บุญเติม', 'ร้านเวนดิ้ง นายบุญเติม', {}, 35) === 'คาเฟ่/ขนม');
ok('Lemon Farm → supermarket', autoCategorize('Lemon Farm', 'LEMON FARM PHUTTHAMONT BANGKOK', {}, 864) === 'ห้าง/ซูเปอร์มาร์เก็ต');
ok('HarborLand (kids playground) → การศึกษา/เด็ก', autoCategorize('HarborLand', 'HARBORLAND GROUP-MALL BANGKOK', {}, 170) === 'การศึกษา/เด็ก');
ok('HomePro → ห้าง/ช้อปปิ้ง', autoCategorize('HomePro', 'HOME PRODUCT(BANGNA KM BANGKOK', {}, 475) === 'ห้าง/ช้อปปิ้ง');
ok('The Mall QR → supermarket', autoCategorize('The Mall', 'เพื่อชำระ Ref X5109 THE MALL GROUP CO., LTD.', {}, 109) === 'ห้าง/ซูเปอร์มาร์เก็ต');
ok('CP Axtra → supermarket', autoCategorize('CP Axtra', 'เพื่อชำระ Ref X2361 CP AXTRA PUBLIC COMPANY LIMITED (HEAD', {}, 14) === 'ห้าง/ซูเปอร์มาร์เก็ต');
ok('สินธร ฟู้ด มาร์เก็ต → อาหาร/ร้านค้า', autoCategorize('สินธร ฟู้ด มาร์เก็ต', 'เพื่อชำระ Ref X3920 บริษัท สินธร ฟู้ด มาร์เก็ต จำกัด', {}, 60) === 'อาหาร/ร้านค้า');
ok('ครัว… → restaurant', autoCategorize('ครัวคุณหลวง', 'เพื่อชำระ Ref X4378 ครัวคุณหลวง', {}, 70) === 'อาหาร/ร้านอาหาร');
ok('carpark → transport', autoCategorize('', 'เพื่อชำระ Ref X1247 Ksher_THE OLD SIAM CARPARK', {}, 20) === 'เดินทาง/ขนส่ง');
ok('fruit stall → food', autoCategorize('นิดย่ามะม่วง', 'เพื่อชำระ Ref X2478 นิดย่ามะม่วง', {}, 200) === 'อาหาร/ร้านอาหาร');
ok('เบเกอรี่ (Thai) → café', autoCategorize('พรมารีย์ เบเกอรี่', 'เพื่อชำระ Ref X0123 พรมารีย์ เบเกอรี่', {}, 91) === 'คาเฟ่/ขนม');
ok('rice-dish stall → food', autoCategorize('เจ๊ไฮ้ ข้าวหมูแดงเลิศรส', 'เพื่อชำระ Ref X8133 เจ๊ไฮ้ ข้าวหมูแดงเลิศรส', {}, 105) === 'อาหาร/ร้านอาหาร');
// "ข้าว" alone is deliberately not a keyword: a bag of rice is groceries, not a meal
ok('bare "ข้าว" is not a meal', autoCategorize('ข้าวสารตราฉัตร', '', {}, 250) !== 'อาหาร/ร้านอาหาร');
ok('UDOMPORN OIL → fuel', autoCategorize('UDOMPORN OIL', 'เพื่อชำระ Ref X5969 UDOMPORN OIL LTD., PART.(BRANCH 2)', {}, 180) === 'น้ำมัน/ปั๊ม');
// AIM DHRAM is the restaurant whose QR later reads "คิน" (same Saturday, same 179.76)
ok('AIM DHRAM → restaurant', autoCategorize('', 'เพื่อชำระ Ref X1683 AIM DHRAM CO.,LTD.', {}, 179.76) === 'อาหาร/ร้านอาหาร');
ok('"… Thai cuisine" → restaurant', autoCategorize('', 'เพื่อชำระ Ref X3892 197 Thai cuisine', {}, 280) === 'อาหาร/ร้านอาหาร');
ok('Wongnai Merchant QR → restaurant', autoCategorize('', 'เพื่อชำระ Ref X1180 Wongnai Merchant (QR by ttb)', {}, 258) === 'อาหาร/ร้านอาหาร');
ok('ทรู มันนี่ → wallet', autoCategorize('', 'เพื่อชำระ Ref X9465 บจก. ทรู มันนี่ เพื่อเก็บรักษาเงินรับล่วงหน้าของธุรกิจ E-MON', {}, 200) === 'เติมเงิน/วอลเล็ต');
ok('เซฟดรัก → health', autoCategorize('', 'เพื่อชำระ Ref X1001 เซฟดรัก ดีไซน์วิลเลจ สาขาพุทธม', {}, 313) === 'โรงพยาบาล/สุขภาพ');
ok('เมดแคร์ → health', autoCategorize('', 'เพื่อชำระ Ref X1001 เมดแคร์ ดี-เชน แอมไชน่าทาวน์ ช', {}, 222) === 'โรงพยาบาล/สุขภาพ');
ok('ticket machine → transport', autoCategorize('', 'เพื่อชำระ Ref X6951 QR Payment at Ticket Machine', {}, 17) === 'เดินทาง/ขนส่ง');
ok('drink stall inside a hospital → café', autoCategorize('', 'เพื่อชำระ Ref X0077 โคโค่ออนทรี (รพ.กรุงเทพคริสเตียน)', {}, 40) === 'คาเฟ่/ขนม');
ok('COCONUT 100 Percent → café', autoCategorize('', 'เพื่อชำระ Ref X1414 COCONUT 100 Percent', {}, 78) === 'คาเฟ่/ขนม');
ok('แบล็ค แคนยอน (Thai) → café', autoCategorize('', 'เพื่อชำระ Ref X6001 แบล็ค แคนยอน รพ.เซ็นต์หลุยส์', {}, 145) === 'คาเฟ่/ขนม');
// ครัว (kitchen) is a word start, never the tail of ครอบครัว (family)
ok('ครอบครัว… is not a kitchen', autoCategorize('ครอบครัวผู้บริโภคสร้างสรรค์', 'เพื่อชำระ Ref X1137 ครอบครัวผู้บริโภคสร้างสรรค์', {}, 50) !== 'อาหาร/ร้านอาหาร');
ok('ร้านครัว… still a kitchen', autoCategorize('ร้านครัวเจ', 'เพื่อชำระ Ref X0302 SCB มณี SHOP (ร้านครัวเจ)', {}, 45) === 'อาหาร/ร้านอาหาร');
// a Mangmoom concession card is a transit card: its top-up is the fare
ok('แมงมุม top-up → transport, not wallet', autoCategorize('', 'เพื่อชำระ Ref X2242 เติมเงินเข้าบัตร แมงมุม อีเอ็มวี คอนเซสชั่น การ์ด', {}, 200) === 'เดินทาง/ขนส่ง');
ok('ไทกิ-ยู วอช → ค่าซักผ้า', autoCategorize('', 'เพื่อชำระ Ref X1289 ไทกิ-ยู วอช (ไทยแลนด์)', {}, 50) === 'ค่าซักผ้า');
ok('"Kin Donburi Cafe" is a restaurant, not a café', autoCategorize('Kin Donburi', "KIN DONBURI CAFE-I'M P BANGKOK", {}, 1075.78) === 'อาหาร/ร้านอาหาร');
ok('Ootoya → restaurant', autoCategorize('Ootoya', 'OOTOYA (CENTRAL PINKLA BANGKOK', {}, 1274.37) === 'อาหาร/ร้านอาหาร');
ok('Lim Lao Ngow → restaurant', autoCategorize('Lim Lao Ngow', 'LIM LAONGOW-MBK CENTER BANGKOK', {}, 269) === 'อาหาร/ร้านอาหาร');
ok('Centara → lodging', autoCategorize('Centara', 'CENTARA SONRISA RESIDE CHONBURI', {}, 860) === 'ที่พัก/ท่องเที่ยว');
ok('SCB มณี SHOP not swallowed', autoCategorize('อาหารกล่อง BY วาสนา', 'SCB มณี SHOP อาหารกล่อง BY วาสนา', {}, 105) !== 'โอนเงิน/บุคคล');
// merchant must carry NO keyword of its own, so the only thing that could
// match without stripping is the 'kbank' bank keyword -> โอนเงิน/บุคคล
ok('เพื่อชำระ Ref stripped', autoCategorize('ทียนัซ์ เคลี่', 'MAKE by KBank เพื่อชำระ Ref X3115 ทียนัซ์ เคลี่', {}, 57) === 'ค่าใช้จ่ายอื่น');
ok('อร่อย… -> restaurant even through channel noise', autoCategorize('อร่อยแซงคิว', 'MAKE by KBank เพื่อชำระ Ref X3115 อร่อยแซงคิว', {}, 507) === 'อาหาร/ร้านอาหาร');
ok('real โอนไป still transfer', autoCategorize('สุรางค์', 'โอนไป พร้อมเพย์ X9709 สุรางค์', {}, 50) === 'โอนเงิน/บุคคล');
ok('classifyKbank payment not transfer', classifyKbank('ชำระเงิน', 'MAKE by KBank GOLDEN DONUTS', 96).category !== 'โอนเงิน/บุคคล');
ok('bank keyword still works alone', autoCategorize('', 'โอน KTB ปรารถนา') === 'โอนเงิน/บุคคล');

console.log('\n── Buddhist-era 2-digit years ──');
ok('parseDateLoose 2-digit BE year', parseDateLoose('14/05/68') === '2025-05-14');
ok('parseDateLoose 2-digit CE year', parseDateLoose('10/06/26') === '2026-06-10');
{
  const r = parseKbankStatement(['12-06-68 17:37 ชำระเงิน 507.00 2,608.22 MAKE by KBank ร้านอร่อย']);
  ok('kbank: 2-digit BE row year', r.transactions[0]?.date === '2025-06-12');
  const bad = parseKbankStatement(['99-99-26 25:99 ชำระเงิน 1.00 2.00 ขยะ OCR']);
  ok('kbank: rejects impossible date/time', bad.transactions.length === 0);
}

console.log('\n── comma paste with thousand separators ──');
{
  const g = splitPasted('10/06/2026, 1,234.50, Grab');
  ok('amount cell stays whole', g[0].length === 3 && g[0][1] === '1,234.50');
  ok('small ints still split', splitPasted('a,120,b')[0].length === 3);
  ok('amount parses after split', parseAmountLoose(g[0][1]).value === 1234.5);
}

console.log('\n── quick-add suggestions (lib/suggest) ──');
{
  ok('median odd', median([5, 1, 3]) === 3);
  ok('median even', median([1, 2, 3, 10]) === 2.5);
  ok('median empty', median([]) === 0);
  // median, not mean: one huge outlier must not drag the suggested amount up
  ok('median ignores an outlier', median([60, 65, 70, 9000]) === 67.5);
}
{
  const rows = merchantStats(txns);
  const seven = rows.find((r) => r.merchant === '7-Eleven')!;
  ok('merchantStats finds 7-Eleven', !!seven);
  ok('7-Eleven count matches the data', seven.count === txns.filter((t) => t.merchant === '7-Eleven' && t.direction === 'out').length);
  ok('7-Eleven category is its most-used one', seven.category === 'ร้านสะดวกซื้อ');
  ok('typical amount is a sane round number', seven.typical > 0 && Number.isInteger(seven.typical));
  ok('ranked by count, descending', rows.every((r, i) => i === 0 || rows[i - 1].count >= r.count));
  // income and placeholder-merchant rows must never become a tile
  ok('no income rows leak in', !rows.some((r) => r.category === 'รายรับ (เงินเข้า)'));
  ok('no placeholder merchant', !rows.some((r) => r.merchant === '—'));
}
{
  const tiles = frequentMerchants(txns, 6);
  ok('6 tiles', tiles.length === 6);
  ok('top tile is the most-used merchant', tiles[0].merchant === '7-Eleven');
  ok('tiles are unique', new Set(tiles.map((t) => t.merchant)).size === 6);
  // the daily card fee is frequent (17x) but is a bank charge, never something
  // the user types in — it must not take a tile from a real shop
  ok('no bank auto-charge takes a tile', !tiles.some((t) => t.category === 'ค่าบริการรายวัน (AUD)' || t.category === 'ชำระบัตรเครดิต'));
  ok('type-ahead can still reach the auto-charge', searchMerchants(txns, 'ค่าบริการ', 4).some((h) => h.category === 'ค่าบริการรายวัน (AUD)'));
}
{
  const hits = searchMerchants(txns, 'su', 4);
  ok('search finds Sushiro from a prefix', hits.some((h) => h.merchant === 'Sushiro'));
  ok('prefix matches rank above mid-string ones', hits[0].merchant.toLowerCase().startsWith('su'));
  ok('search carries the category through', hits.find((h) => h.merchant === 'Sushiro')!.category === 'อาหาร/ร้านอาหาร');
  ok('empty query returns nothing', searchMerchants(txns, '   ', 4).length === 0);
  ok('exact full name is not offered back', !searchMerchants(txns, '7-Eleven', 4).some((h) => h.merchant === '7-Eleven'));
  ok('thai substring works', searchMerchants(txns, 'รัตนา', 4).some((h) => h.merchant.includes('รัตนา')));
}
{
  const sample = txns.find((t) => t.direction === 'out' && t.merchant !== '—')!;
  const hit = findPossibleDuplicate(txns, {
    date: sample.date, amount: sample.amount, merchant: sample.merchant, account: sample.account,
  });
  ok('duplicate found for an existing row', hit?.id === sample.id || hit?.amount === sample.amount);
  ok('different account is not a duplicate', findPossibleDuplicate(txns, {
    date: sample.date, amount: sample.amount, merchant: sample.merchant, account: 'เงินสด',
  }) === null);
  ok('different amount is not a duplicate', findPossibleDuplicate(txns, {
    date: sample.date, amount: sample.amount + 1, merchant: sample.merchant, account: sample.account,
  }) === null);
  ok('blank merchant never warns', findPossibleDuplicate(txns, {
    date: sample.date, amount: sample.amount, merchant: '  ', account: sample.account,
  }) === null);
  ok('zero amount never warns', findPossibleDuplicate(txns, {
    date: sample.date, amount: 0, merchant: sample.merchant, account: sample.account,
  }) === null);
}
{
  const steps = amountSteps(txns);
  ok('4 amount steps', steps.length === 4);
  ok('steps ascend', steps.every((s, i) => i === 0 || s > steps[i - 1]));
  ok('steps suit this data (median ~฿69 -> 20/50/100/500)', steps.join() === '20,50,100,500');
  ok('empty data falls back', amountSteps([]).length === 4);
}
{
  const at = new Date(2026, 8, 1, 9, 47); // 1 Sep 2026, 09:47 local
  const q = quickDates(at);
  ok('quickDates today', q[0].date === '2026-09-01');
  ok('quickDates yesterday', q[1].date === '2026-08-31');   // crosses a month edge
  ok('quickDates 2 days back', q[2].date === '2026-08-30');
  ok('toISODate pads', toISODate(new Date(2026, 0, 5)) === '2026-01-05');
  ok('toHHMM pads', toHHMM(new Date(2026, 0, 5, 9, 7)) === '09:07');
}

console.log('\n── cash account ──');
{
  ok('เงินสด is selectable', (ACCOUNTS as readonly string[]).includes('เงินสด'));
  ok('short labels', accountLabel('KBank ออมทรัพย์') === 'KBank' && accountLabel('UOB บัตรเครดิต') === 'UOB' && accountLabel('เงินสด') === 'เงินสด');
  // the whole point: a cash row must not make a covered month look under-covered
  const cash = {
    date: '2026-07-05', time: '12:00', account: 'เงินสด', direction: 'out' as const,
    amount: 250, category: 'อาหาร/ร้านอาหาร', group: 'discretionary' as const,
    merchant: 'ร้านตามสั่ง', desc: '', id: 'cash1',
  };
  const before = aggregateByMonth(txns).find((m) => m.month === '2026-07')!;
  const after = aggregateByMonth(materialize(base, [cash as any])).find((m) => m.month === '2026-07')!;
  ok('cash row does not flip a complete month', before.incomplete === false && after.incomplete === false);
  eq('cash row is counted in the month total', after.total - before.total, 250, 0.01);
  ok('cash account raises no coverage gap', !coverageGaps(materialize(base, [cash as any])).some((g) => g.account === 'เงินสด'));
}

console.log('\n── AI model list ──');
{
  ok('default model is offered in the list', AI_MODELS.some((m) => m.id === DEFAULT_AI_MODEL));
  ok('every model id is a current model', AI_MODELS.every((m) => /^claude-(opus-5|sonnet-5|haiku-4-5)$/.test(m.id)));
  // a browser can still hold a model id from an older release of the app
  ok('stale stored model falls back', resolveAiModel('claude-opus-4-8') === DEFAULT_AI_MODEL);
  ok('unset model falls back', resolveAiModel(undefined) === DEFAULT_AI_MODEL);
  ok('known model is kept', resolveAiModel('claude-haiku-4-5') === 'claude-haiku-4-5');
}

console.log('\n── AI statement shaping (UOB parity with PDF path) ──');
{
  const r = toStatementResult({
    bank: 'UOB', openingBalance: 1000, amountDue: 1300, minPayment: 200,
    period: '24 MAY 2026',
    transactions: [
      { date: '2026-05-15', direction: 'in', amount: 1000, desc: 'PAYMENT THANK YOU - UOBT TMRW APP' },
      { date: '2026-04-22', direction: 'out', amount: 138, desc: 'WWW.GRAB.COM BANGKOK' },
      { date: '2026-05-03', direction: 'out', amount: 1200, desc: 'SUSHIRO GH BANGKOK' },
      { date: '2026-05-05', direction: 'in', amount: 38, desc: 'SOME REFUND' },
    ],
  });
  ok('ai-uob: payment row excluded', r.transactions.length === 3);
  ok('ai-uob: reconciled via expectedNet', r.reconciled === true);
  const ref = r.transactions.find((t) => t.direction === 'in')!;
  ok('ai-uob: credit -> refund group', ref.group === 'refund' && ref.category === 'คืนเงิน (refund)');
  ok('ai-uob: merchant normalized', r.transactions.some((t) => t.merchant === 'Grab'));
}
{
  // KBank: single control total found -> still reconciles but says so
  const r = toStatementResult({
    bank: 'KBank', controlOut: 100, controlIn: null,
    transactions: [{ date: '2026-06-01', time: '09:00', type: 'ชำระเงิน', direction: 'out', amount: 100, desc: 'MAKE by KBank ร้าน A' }],
  });
  ok('ai-kbank: one-sided control noted', r.summaryRows.some((x) => x.value.includes('ฝั่งเดียว')));
}

console.log('\n── AI self-verification (control totals / counts / balance walk) ──');
{
  // clean transcription: everything checks out
  const good = verifyAiResult({
    bank: 'KBank', openingBalance: 1000, closingBalance: 700, controlOut: 500, controlIn: 200,
    controlOutCount: 2, controlInCount: 1,
    transactions: [
      { date: '2026-06-01', direction: 'out', amount: 300, balance: 700 },
      { date: '2026-06-02', direction: 'in', amount: 200, balance: 900 },
      { date: '2026-06-03', direction: 'out', amount: 200, balance: 700 },
    ],
  });
  ok('verify: clean result passes', good.ok);

  // one misread amount (300 -> 30): sum check AND balance walk both fire
  const bad = verifyAiResult({
    bank: 'KBank', openingBalance: 1000, closingBalance: 700, controlOut: 500,
    controlOutCount: 2, controlIn: 200,
    transactions: [
      { date: '2026-06-01', direction: 'out', amount: 30, balance: 700 },
      { date: '2026-06-02', direction: 'in', amount: 200, balance: 900 },
      { date: '2026-06-03', direction: 'out', amount: 200, balance: 700 },
    ],
  });
  ok('verify: sum mismatch caught', bad.issues.some((i) => i.message.includes('ยอดคุม')));
  ok('verify: balance walk pinpoints row 1', bad.issues.some((i) => i.rows?.includes(0)));

  // missing row: count check fires even when no balance column exists
  const miss = verifyAiResult({
    bank: 'KBank', controlOut: 500, controlOutCount: 3,
    transactions: [
      { date: '2026-06-01', direction: 'out', amount: 300 },
      { date: '2026-06-03', direction: 'out', amount: 200 },
    ],
  });
  ok('verify: missing-row count caught', miss.issues.some((i) => i.message.includes('รายการ')));
}

console.log('\n── repair of channel-noise mislabels (localStorage migration) ──');
{
  const rows = [
    { category: 'โอนเงิน/บุคคล', group: 'transfer', merchant: 'GOLDEN DONUTS', desc: 'MAKE by KBank GOLDEN DONUTS', amount: 96 },
    { category: 'โอนเงิน/บุคคล', group: 'transfer', merchant: 'รัตนา', desc: 'MAKE by KBank โอนไป X5803 นาง รัตนา', amount: 290 },
    { category: 'คาเฟ่/ขนม', group: 'discretionary', merchant: 'X', desc: 'MAKE by KBank X', amount: 10 },
  ];
  const { rows: out, changed } = repairChannelNoiseCategories(rows as any);
  // a donut shop mislabeled as a person transfer lands in its real category
  ok('repair: mislabeled shop fixed', out[0].category === 'คาเฟ่/ขนม' && out[0].group === 'discretionary');
  ok('repair: real transfer untouched', out[1].category === 'โอนเงิน/บุคคล');
  ok('repair: non-transfer rows untouched', out[2] === rows[2]);
  ok('repair: reports 1 change', changed === 1);
  ok('repair: idempotent', repairChannelNoiseCategories(out as any).changed === 0);
}

console.log('\n── coverage gaps (missing-statement list) ──');
{
  const gaps = coverageGaps(txns);
  ok('finds the 27-30 Jun KBank hole', gaps.some((g) => g.account.startsWith('KBank') && g.from === '2026-06-27' && g.to === '2026-06-30' && !g.trailing));
  ok('finds the trailing UOB gap since 22 Oct', gaps.some((g) => g.account.startsWith('UOB') && g.from === '2026-10-22' && g.trailing));
  ok('no gap inside a statement window', !gaps.some((g) => g.from >= '2026-07-01' && g.to <= '2026-07-10'));
  ok('sorted newest first', gaps.every((g, i) => i === 0 || gaps[i - 1].from >= g.from));
}

console.log('\n── KBank trust flags (corrections / chain breaks) ──');
{
  // balance-repair case: misread 30 -> real 300; parser reports the fix
  const r = parseKbankStatement([
    'ยอดยกมา 1,000.00',
    'รวมถอนเงิน 2 รายการ 500.00',
    '01-06-26 09:00 ชำระเงิน 200.00 800.00 MAKE by KBank ร้าน A',
    '02-06-26 09:00 ชำระเงิน 30.00 500.00 MAKE by KBank ร้าน B',
  ]);
  ok('correction reported for the repaired row', r.summary.corrections.length === 1 && r.summary.corrections[0].index === 1
    && r.summary.corrections[0].from === 30 && r.summary.corrections[0].to === 300);
  ok('no chain breaks when reconciled', r.summary.chainBreaks.length === 0);
}
{
  // unreconcilable case: row 2's BALANCE is misread (900 instead of 500) so
  // neither the amount column nor the reconstruction matches the control —
  // the parser keeps the column but pinpoints where the chain stops adding up
  const r = parseKbankStatement([
    'ยอดยกมา 1,000.00',
    'รวมถอนเงิน 2 รายการ 600.00',
    '01-06-26 09:00 ชำระเงิน 200.00 800.00 MAKE by KBank ร้าน A',
    '02-06-26 09:00 ชำระเงิน 300.00 900.00 MAKE by KBank ร้าน B',
  ]);
  ok('unreconciled stays column-sourced', r.summary.reconciled === false && r.summary.amountSource === 'column');
  ok('chain break pinpointed at bad row', r.summary.chainBreaks.length === 1 && r.summary.chainBreaks[0] === 1);
}

console.log('\n── receipt OCR parser ──');
{
  const r = parseReceiptText('7-Eleven สาขาสุขุมวิท\nใบเสร็จรับเงิน\nนม 25.00\nขนม 15.00\nรวมทั้งสิ้น 40.00 บาท\n14/05/2026');
  ok('receipt: amount from total line', r.amount === 40);
  ok('receipt: merchant top line', r.merchant.startsWith('7-Eleven'));
  ok('receipt: category from merchant', r.category === 'ร้านสะดวกซื้อ');
  ok('receipt: date parsed', r.date === '2026-05-14');
}
{
  // net keyword beats a larger subtotal
  const r = parseReceiptText('ร้านอาหารอร่อย\nอาหาร 1,200.00\nส่วนลด 200.00\nยอดสุทธิ 1,000.00');
  ok('receipt: net total beats subtotal', r.amount === 1000);
}
{
  // no keyword -> largest 2-decimal; Grab < 120 -> transport via autocat
  const r = parseReceiptText('Grab\nWWW.GRAB.COM\n89.00');
  ok('receipt: fallback to decimal amount', r.amount === 89);
  ok('receipt: Grab ride category', r.category === 'เดินทาง/ขนส่ง');
}
{
  // ignores phone/tax-id long digit runs and years
  const r = parseReceiptText('Shell\nTAX ID 0123456789012\nโทร 021234567\nยอดชำระ 1,130.00\n2026');
  ok('receipt: ignores long digit runs', r.amount === 1130);
  ok('receipt: fuel category', r.category === 'น้ำมัน/ปั๊ม');
}

// ── renames: saved choices follow corrected names ──────────────────────────
{
  const base = baseTransactions();
  const liveIds = new Set(base.map((t) => t.id));
  const liveMerchants = new Set(base.map((t) => t.merchant));
  const ids: Record<string, string> = renames.ids;
  const merchants: Record<string, string> = renames.merchants;
  ok('renames: every id target is a live row', Object.values(ids).every((id) => liveIds.has(id)));
  ok('renames: no live id is renamed away', Object.keys(ids).every((id) => !liveIds.has(id)));
  ok('renames: every merchant target is live', Object.values(merchants).every((m) => liveMerchants.has(m)));
  ok('renames: no live merchant is renamed away', Object.keys(merchants).every((m) => !liveMerchants.has(m)));

  // 2 Dec 2026 deposit, as it was stored before the name was corrected
  const row = base.find((t) => t.date === '2026-12-02' && t.time === '13:11' && t.direction === 'in')!;
  const oldId = makeId({ ...row, merchant: 'รับโอน SCB ชวมันท์ สุรพรรษ', desc: 'รับโอน SCB X5730 นาย ชวมันท์ สุรพรรษ' });
  ok('renames: corrected row has a new id', oldId !== row.id && row.merchant === 'รับโอน SCB ชวนันท์ สุขพรชัย');
  ok('renames: old id leads to the row', ids[oldId] === row.id);

  const moved = migrateOverrides({ categoryById: { [oldId]: 'ธุรกิจ/บริการ', keep: 'x' }, realIncomeById: { [oldId]: true } });
  ok('renames: override moves to the new id', moved.changed && moved.value.categoryById[row.id] === 'ธุรกิจ/บริการ' && !(oldId in moved.value.categoryById));
  ok('renames: unrelated overrides untouched', moved.value.categoryById.keep === 'x');
  ok('renames: real-income flag moves too', moved.value.realIncomeById[row.id] === true && !(oldId in moved.value.realIncomeById));
  const after = materialize(base, [], moved.value, {}).find((t) => t.id === row.id)!;
  ok('renames: moved override is applied', after.category === 'ธุรกิจ/บริการ' && after.isRealIncome === true);

  const again = migrateOverrides(moved.value);
  ok('renames: second pass is a no-op', !again.changed && again.value === moved.value);
  const clash = migrateOverrides({ categoryById: { [oldId]: 'เก่า', [row.id]: 'ใหม่' }, realIncomeById: {} });
  ok('renames: a newer choice on the new id wins', clash.value.categoryById[row.id] === 'ใหม่' && !(oldId in clash.value.categoryById));

  const rules = migrateRules({
    'อลิชา ทรัพย์สด': { merchant: 'อลิชา ทรัพย์สด', category: 'อาหาร/ร้านค้า' },
    'พิพัตร์ เหตุทอง': { merchant: 'พิพัตร์ เหตุทอง', transferKind: 'spending' },
    Grab: { merchant: 'Grab', category: 'เดินทาง/ขนส่ง' },
  });
  ok('renames: rule follows a twice-renamed merchant', rules.changed && rules.value['อลิษา ทรัพย์สถิต']?.category === 'อาหาร/ร้านค้า');
  ok('renames: rule names its new merchant', rules.value['อลิษา ทรัพย์สถิต'].merchant === 'อลิษา ทรัพย์สถิต');
  ok('renames: two old spellings land on one name', rules.value['พิศลย์ เทศทอง']?.transferKind === 'spending');
  ok('renames: old rule keys are gone', !('อลิชา ทรัพย์สด' in rules.value) && !('พิพัตร์ เหตุทอง' in rules.value));
  ok('renames: other rules untouched', rules.value.Grab.category === 'เดินทาง/ขนส่ง');
  ok('renames: rules second pass is a no-op', !migrateRules(rules.value).changed);
  const applied = materialize(base, [], { categoryById: {}, realIncomeById: {} }, rules.value);
  ok('renames: migrated rule recategorizes the rows', applied.filter((t) => t.merchant === 'อลิษา ทรัพย์สถิต').every((t) => t.category === 'อาหาร/ร้านค้า'));
}

// ── review queue: merchants waiting for a category ─────────────────────────
{
  const none = { categoryById: {}, realIncomeById: {} };
  const base = baseTransactions();
  const list = unknownMerchants(base);
  const rawUnknown = base.filter((t) => t.direction === 'out' && t.category === UNKNOWN_CATEGORY);
  ok('review: every unknown outflow row is queued', list.reduce((s, m) => s + m.count, 0) === rawUnknown.length && rawUnknown.length > 0);
  ok('review: totals add up', Math.abs(list.reduce((s, m) => s + m.total, 0) - rawUnknown.reduce((s, t) => s + t.amount, 0)) < 0.005);
  ok('review: one entry per merchant', new Set(list.map((m) => m.merchant)).size === list.length);
  ok('review: biggest spend first', list.every((m, i) => i === 0 || list[i - 1].total >= m.total));
  ok('review: rows newest first', list.every((m) => m.rows.every((r, i) => i === 0 || m.rows[i - 1].date >= r.date)));
  ok('review: last = newest row', list.every((m) => m.last === m.rows[0].date));
  ok('review: no inflow or known rows', list.every((m) => m.rows.every((r) => r.direction === 'out' && r.category === UNKNOWN_CATEGORY)));

  const sum = reviewSummary(base, list);
  ok('review: summary counts', sum.merchants === list.length && sum.rows === rawUnknown.length);
  ok('review: share is a sane fraction', sum.share > 0 && sum.share < 0.2);
  ok('review: empty data → zero share', reviewSummary([], []).share === 0);

  // filing a merchant under a real category empties it from the queue
  const top = list[0];
  const rules = { [top.merchant]: { merchant: top.merchant, category: 'ห้าง/ช้อปปิ้ง' } };
  const after = materialize(base, [], none, rules);
  const next = unknownMerchants(after, rules, none);
  ok('review: a categorized merchant leaves the queue', !next.some((m) => m.merchant === top.merchant) && next.length === list.length - 1);
  ok('review: its rows moved category', after.filter((t) => t.merchant === top.merchant && t.direction === 'out').every((t) => t.category === 'ห้าง/ช้อปปิ้ง'));

  // "leave it as other" is a decision too
  const keep = { [top.merchant]: { merchant: top.merchant, category: UNKNOWN_CATEGORY } };
  const kept = unknownMerchants(materialize(base, [], none, keep), keep, none);
  ok('review: kept-as-other leaves the queue', !kept.some((m) => m.merchant === top.merchant));
  ok('review: kept-as-other keeps its category', materialize(base, [], none, keep).filter((t) => t.merchant === top.merchant).every((t) => t.category === UNKNOWN_CATEGORY));

  // a transfer-kind-only rule is not a category decision
  const kindOnly = { [top.merchant]: { merchant: top.merchant, transferKind: 'spending' as const } };
  ok('review: transfer-kind rule alone stays queued', unknownMerchants(materialize(base, [], none, kindOnly), kindOnly, none).some((m) => m.merchant === top.merchant));

  // a per-row override settles only that row
  const multi = list.find((m) => m.count > 1)!;
  const ov = { categoryById: { [multi.rows[0].id]: UNKNOWN_CATEGORY }, realIncomeById: {} };
  const partial = unknownMerchants(materialize(base, [], ov, {}), {}, ov).find((m) => m.merchant === multi.merchant)!;
  ok('review: row override settles that row only', partial.count === multi.count - 1 && !partial.rows.some((r) => r.id === multi.rows[0].id));

  const picks = quickPickCategories(base);
  ok('review: five quick picks', picks.length === 5 && new Set(picks).size === 5);
  ok('review: quick picks are spending categories', picks.every((c) => ['essential', 'discretionary'].includes(categoryGroup(c))));
  ok('review: restaurants lead the quick picks', picks[0] === 'อาหาร/ร้านอาหาร');
  ok('review: quick picks never offer the unknown bucket', !picks.includes(UNKNOWN_CATEGORY));

  ok('review: rules as text', rulesAsText({
    B: { merchant: 'B', category: 'คาเฟ่/ขนม' },
    A: { merchant: 'A', category: 'ค่าซักผ้า' },
    C: { merchant: 'C', transferKind: 'moving' },
  }) === 'A → ค่าซักผ้า\nB → คาเฟ่/ขนม');
  ok('review: no rules → empty text', rulesAsText({}) === '');
}

console.log(`\n${fail === 0 ? '✓' : '✗'} ${pass} passed, ${fail} failed`);
if (fail) { console.error('FAILED:', fails.join(' | ')); process.exit(1); }
