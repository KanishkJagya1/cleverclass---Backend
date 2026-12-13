import prisma from './prisma.js';
import { money } from '../utils/pricing.js';

// Orders whose money counts: paid (or bypassed) and not cancelled.
export const COUNTED = { paymentStatus: { in: ['PAID', 'BYPASSED'] }, status: { not: 'CANCELLED' } };
const IN_PROGRESS = ['PLACED', 'PROCESSING', 'PRINTED', 'SHIPPED'];

/** A created-date filter from yyyy-mm-dd bounds (inclusive), or undefined. */
export function dayRange(from, to) {
  const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const r = {};
  if (isDay(from)) r.gte = new Date(from + 'T00:00:00');
  if (isDay(to)) {
    const t = new Date(to + 'T00:00:00');
    t.setDate(t.getDate() + 1);
    r.lt = t;
  }
  return r.gte || r.lt ? r : undefined;
}

/** Loads the money fields of every counted order matching a filter. */
export async function financeRows(where = {}) {
  const rows = await prisma.order.findMany({
    where: { ...COUNTED, ...where },
    select: {
      id: true,
      total: true,
      printAmount: true,
      platformCut: true,
      storeEarning: true,
      status: true,
      createdAt: true,
      storeId: true,
      store: { select: { id: true, name: true, code: true, type: true, city: true, commissionPct: true, isActive: true } },
    },
  });
  return rows.map((r) => ({
    ...r,
    total: Number(r.total),
    printAmount: Number(r.printAmount),
    platformCut: Number(r.platformCut),
    storeEarning: Number(r.storeEarning),
  }));
}

// Adds up a list of numbers to 2 decimals.
const sum = (rows, f) => money(rows.reduce((s, r) => s + f(r), 0));

/** Totals for a franchise store: gross print revenue, the admin's cut and the store's earning. */
export function storeTotals(rows) {
  const printRows = rows;
  const open = printRows.filter((r) => IN_PROGRESS.includes(r.status));
  return {
    orders: printRows.length,
    gross: sum(printRows, (r) => r.printAmount),
    commission: sum(printRows, (r) => r.platformCut),
    earning: sum(printRows, (r) => r.storeEarning),
    inProgressOrders: open.length,
    inProgressEarning: sum(open, (r) => r.storeEarning),
    deliveredEarning: sum(printRows.filter((r) => r.status === 'DELIVERED'), (r) => r.storeEarning),
  };
}

/** Platform-wide totals: what customers paid and where each rupee goes. */
export function platformTotals(rows) {
  const inhouse = rows.filter((r) => r.store?.type === 'INHOUSE');
  const franchise = rows.filter((r) => r.store?.type === 'FRANCHISE');
  const collected = sum(rows, (r) => r.total);
  const owedToFranchises = sum(franchise, (r) => r.storeEarning);
  return {
    orders: rows.length,
    collected,
    digitalRevenue: sum(rows, (r) => r.total - r.printAmount),
    inhousePrintRevenue: sum(inhouse, (r) => r.printAmount),
    franchiseGross: sum(franchise, (r) => r.printAmount),
    franchiseCommission: sum(franchise, (r) => r.platformCut),
    owedToFranchises,
    platformIncome: money(collected - owedToFranchises),
  };
}

/** One row per store that fulfilled orders, with its print revenue split. */
export function byStore(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!r.store) continue;
    if (!groups.has(r.store.id)) groups.set(r.store.id, { store: r.store, rows: [] });
    groups.get(r.store.id).rows.push(r);
  }
  return [...groups.values()]
    .map(({ store, rows: rs }) => ({
      storeId: store.id,
      name: store.name,
      code: store.code,
      type: store.type,
      city: store.city,
      commissionPct: Number(store.commissionPct || 0),
      ...storeTotals(rs),
    }))
    .sort((a, b) => b.gross - a.gross);
}

/** Month-by-month totals (yyyy-mm), oldest first. */
export function byMonth(rows) {
  const groups = new Map();
  for (const r of rows) {
    const d = new Date(r.createdAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, rs]) => ({
      month,
      orders: rs.length,
      collected: sum(rs, (r) => r.total),
      printGross: sum(rs, (r) => r.printAmount),
      commission: sum(rs.filter((r) => r.store?.type === 'FRANCHISE'), (r) => r.platformCut),
      storeEarning: sum(rs, (r) => r.storeEarning),
    }));
}
