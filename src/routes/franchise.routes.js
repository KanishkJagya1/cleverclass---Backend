import { Router } from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { asyncHandler, ApiError } from '../middleware/error.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validate } from '../utils/validate.js';
import { serializeOrderForFranchise } from '../utils/serializers.js';
import { changeOrderStatus } from '../lib/orderStatus.js';
import { parsePagination, paginate, containsInsensitive } from '../utils/pagination.js';
import { financeRows, storeTotals, byMonth, dayRange } from '../lib/finance.js';
import { money } from '../utils/pricing.js';

const router = Router();
router.use(requireAuth, requireRole('FRANCHISE'));

const PAYMENT = ['PAID', 'BYPASSED', 'REFUNDED'];
const ACTIVE = ['PLACED', 'PROCESSING', 'PRINTED', 'SHIPPED'];
const VIEWABLE = [...ACTIVE, 'DELIVERED', 'CANCELLED'];
// The fulfilment steps in order; a partner can only move an order forward.
const STEPS = ['PLACED', 'PROCESSING', 'PRINTED', 'SHIPPED', 'DELIVERED'];

// Limits a query to the partner's own store.
function storeScope(req) {
  return { storeId: req.user.storeId || '__no_store_assigned__' };
}

// Loads one of the partner's orders, or 404.
async function loadOrder(req, id) {
  const order = await prisma.order.findFirst({
    where: { id, paymentStatus: { in: PAYMENT }, status: { in: VIEWABLE }, ...storeScope(req) },
    include: { items: true },
  });
  if (!order) throw new ApiError(404, 'Order not found');
  return order;
}

// GET /api/franchise/store -> the partner's store profile and commission
router.get(
  '/store',
  asyncHandler(async (req, res) => {
    const store = await prisma.store.findUnique({ where: { id: req.user.storeId || '' } });
    if (!store) throw new ApiError(404, 'No store is linked to this account. Contact the admin.');
    res.json({
      data: {
        id: store.id,
        name: store.name,
        code: store.code,
        addressLine: store.addressLine,
        pincode: store.pincode,
        city: store.city,
        state: store.state,
        phone: store.phone,
        serviceRadiusKm: store.serviceRadiusKm,
        servicePincodes: store.servicePincodes,
        commissionPct: Number(store.commissionPct),
        isActive: store.isActive,
      },
    });
  })
);

// GET /api/franchise/orders?status=&q=&from=&to=&page=&pageSize=
router.get(
  '/orders',
  asyncHandler(async (req, res) => {
    const { status, q, from, to } = req.query;
    const { page, pageSize, skip, take } = parsePagination(req.query, { defaultPageSize: 12 });
    const where = {
      status: status && VIEWABLE.includes(status) ? status : { in: ACTIVE },
      paymentStatus: { in: PAYMENT },
      ...storeScope(req),
    };
    const range = dayRange(from, to);
    if (range) where.createdAt = range;
    if (q && q.trim()) {
      const term = q.trim();
      where.OR = [{ orderNumber: containsInsensitive(term) }, { items: { some: { title: containsInsensitive(term) } } }, { shipName: containsInsensitive(term) }];
    }
    const [orders, total] = await Promise.all([
      prisma.order.findMany({ where, orderBy: { createdAt: 'asc' }, skip, take, include: { items: true } }),
      prisma.order.count({ where }),
    ]);
    res.json(paginate(orders.map(serializeOrderForFranchise), total, page, pageSize));
  })
);

// GET /api/franchise/stats -> order counts per status
router.get(
  '/stats',
  asyncHandler(async (req, res) => {
    const groups = await prisma.order.groupBy({
      by: ['status'],
      where: { paymentStatus: { in: PAYMENT }, status: { in: VIEWABLE }, ...storeScope(req) },
      _count: { _all: true },
    });
    const counts = Object.fromEntries(VIEWABLE.map((s) => [s, 0]));
    groups.forEach((g) => (counts[g.status] = g._count._all));
    res.json({ counts });
  })
);

// GET /api/franchise/orders/:id
router.get(
  '/orders/:id',
  asyncHandler(async (req, res) => {
    res.json({ data: serializeOrderForFranchise(await loadOrder(req, req.params.id)) });
  })
);

// PATCH /api/franchise/orders/:id/status -> move an order to a later fulfilment step
router.patch(
  '/orders/:id/status',
  validate(z.object({ status: z.enum(['PROCESSING', 'PRINTED', 'SHIPPED', 'DELIVERED']) })),
  asyncHandler(async (req, res) => {
    const order = await loadOrder(req, req.params.id);
    if (order.status === 'CANCELLED') throw new ApiError(409, 'This order was cancelled.');
    if (STEPS.indexOf(req.body.status) <= STEPS.indexOf(order.status)) {
      throw new ApiError(409, `This order is already ${order.status.toLowerCase()}.`);
    }
    const updated = await changeOrderStatus({ order, status: req.body.status, include: { items: true } });
    res.json({ data: serializeOrderForFranchise(updated) });
  })
);

// GET /api/franchise/finance?from=&to= -> earnings summary and month-by-month breakdown
router.get(
  '/finance',
  asyncHandler(async (req, res) => {
    const store = await prisma.store.findUnique({ where: { id: req.user.storeId || '' } });
    if (!store) throw new ApiError(404, 'No store is linked to this account.');
    const range = dayRange(req.query.from, req.query.to);
    const rows = await financeRows({ ...storeScope(req), ...(range ? { createdAt: range } : {}) });
    const totals = storeTotals(rows);
    res.json({
      commissionPct: Number(store.commissionPct),
      totals: { ...totals, averageOrder: totals.orders ? money(totals.gross / totals.orders) : 0 },
      months: byMonth(rows),
    });
  })
);

// GET /api/franchise/finance/orders?from=&to=&page=&pageSize= -> per-order earnings ledger
router.get(
  '/finance/orders',
  asyncHandler(async (req, res) => {
    const { page, pageSize, skip, take } = parsePagination(req.query, { defaultPageSize: 10 });
    const range = dayRange(req.query.from, req.query.to);
    const where = { paymentStatus: { in: PAYMENT }, ...storeScope(req), ...(range ? { createdAt: range } : {}) };
    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        select: { id: true, orderNumber: true, status: true, paymentStatus: true, createdAt: true, printAmount: true, commissionPct: true, platformCut: true, storeEarning: true },
      }),
      prisma.order.count({ where }),
    ]);
    const data = orders.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      createdAt: o.createdAt,
      counted: o.status !== 'CANCELLED' && o.paymentStatus !== 'REFUNDED',
      printAmount: Number(o.printAmount),
      commissionPct: o.commissionPct == null ? null : Number(o.commissionPct),
      platformCut: Number(o.platformCut),
      storeEarning: Number(o.storeEarning),
    }));
    res.json(paginate(data, total, page, pageSize));
  })
);

export default router;
