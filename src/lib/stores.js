import prisma from './prisma.js';
import { money } from '../utils/pricing.js';
import { customerPoint, pickStore } from './geo.js';

const DEFAULT_STORE_CODE = 'MAIN';
// Order stages in which an in-house order is still being printed (the part managers share out).
export const PRINTING_STAGE = ['PLACED', 'PROCESSING'];

/**
 * The main in-house store. Every order that no franchise covers is fulfilled by it.
 * Returns the active default store, creating it on first use if missing so the
 * app never has "nowhere to route an order".
 */
export async function getDefaultStore() {
  let store = await prisma.store.findFirst({ where: { isActive: true, type: 'INHOUSE' }, orderBy: { createdAt: 'asc' } });
  if (!store) {
    store = await prisma.store.upsert({
      where: { code: DEFAULT_STORE_CODE },
      update: { isActive: true, type: 'INHOUSE' },
      create: { code: DEFAULT_STORE_CODE, name: 'CleverClass Store', isActive: true },
    });
  }
  return store;
}

/** Convenience: the id of the main in-house store. */
export async function getDefaultStoreId() {
  return (await getDefaultStore()).id;
}

/** Chooses the store for a print order from the shipping address (and the customer's GPS if given). */
export async function routeOrder(shipping) {
  const fallback = await getDefaultStore();
  const stores = await prisma.store.findMany({ where: { isActive: true } });
  const point = customerPoint({ pincode: shipping.pincode, lat: shipping.lat, lng: shipping.lng });
  const { store, method, distanceKm } = pickStore(stores, { pincode: shipping.pincode, point }, fallback);
  return {
    store,
    routedBy: method,
    routeDistanceKm: distanceKm,
    shipLat: point ? point.lat : null,
    shipLng: point ? point.lng : null,
    locationSource: point ? point.source : null,
  };
}

/** Splits an order's print money between the admin and the fulfilling store. */
export function financeSplit(store, items, subtotal, discount) {
  const printGross = items.filter((i) => i.kind === 'PRINT').reduce((s, i) => s + Number(i.lineTotal), 0);
  const printShare = Number(subtotal) > 0 ? printGross / Number(subtotal) : 0;
  const printAmount = money(printGross - Number(discount || 0) * printShare);
  if (!store || store.type !== 'FRANCHISE' || printAmount <= 0) {
    return { printAmount, commissionPct: null, platformCut: printAmount, storeEarning: 0 };
  }
  const pct = Number(store.commissionPct || 0);
  const platformCut = money((printAmount * pct) / 100);
  return { printAmount, commissionPct: pct, platformCut, storeEarning: money(printAmount - platformCut) };
}

/** The active ordinary manager of a store with the fewest orders still being printed, or null. */
export async function leastBusyManager(storeId, { excludeId } = {}) {
  const managers = await prisma.user.findMany({
    where: { role: 'MANAGER', storeId, isActive: true, isPrimaryManager: false, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { id: true, createdAt: true },
  });
  if (!managers.length) return null;
  const [load, last] = await Promise.all([
    prisma.order.groupBy({
      by: ['assignedToId'],
      where: { assignedToId: { in: managers.map((m) => m.id) }, status: { in: PRINTING_STAGE } },
      _count: { _all: true },
    }),
    prisma.order.groupBy({
      by: ['assignedToId'],
      where: { assignedToId: { in: managers.map((m) => m.id) } },
      _max: { assignedAt: true },
    }),
  ]);
  const open = new Map(load.map((g) => [g.assignedToId, g._count._all]));
  const recent = new Map(last.map((g) => [g.assignedToId, g._max.assignedAt?.getTime() ?? 0]));
  managers.sort((a, b) => (open.get(a.id) ?? 0) - (open.get(b.id) ?? 0) || (recent.get(a.id) ?? 0) - (recent.get(b.id) ?? 0) || a.createdAt - b.createdAt);
  return managers[0].id;
}

/** Hands an unassigned in-house order to the least busy manager; leaves it in the pool if there is none. */
export async function autoAssign(orderId, { excludeId } = {}) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { store: true } });
  if (!order || !order.store || order.store.type !== 'INHOUSE' || order.assignedToId || !PRINTING_STAGE.includes(order.status)) return null;
  const managerId = await leastBusyManager(order.storeId, { excludeId });
  if (!managerId) return null;
  const { count } = await prisma.order.updateMany({
    where: { id: orderId, assignedToId: null },
    data: { assignedToId: managerId, assignedAt: new Date() },
  });
  return count ? managerId : null;
}

/** Puts a manager's unfinished orders back in the pool and shares them out to the other managers. */
export async function releaseManagerOrders(managerId) {
  const open = await prisma.order.findMany({ where: { assignedToId: managerId, status: { in: PRINTING_STAGE } }, select: { id: true } });
  if (!open.length) return 0;
  await prisma.order.updateMany({ where: { id: { in: open.map((o) => o.id) } }, data: { assignedToId: null, assignedAt: null } });
  for (const o of open) await autoAssign(o.id, { excludeId: managerId });
  return open.length;
}
