// Fills the money split on orders placed before franchise finances existed. Safe to run more than once.
import prisma from '../src/lib/prisma.js';
import { financeSplit } from '../src/lib/stores.js';

const orders = await prisma.order.findMany({
  where: { printAmount: 0, platformCut: 0, items: { some: { kind: 'PRINT' } } },
  include: { items: true, store: true },
});
let updated = 0;
for (const o of orders) {
  const split = financeSplit(o.store, o.items, o.subtotal, o.discount);
  if (split.printAmount <= 0) continue;
  await prisma.order.update({ where: { id: o.id }, data: split });
  updated++;
}
console.log(`Checked ${orders.length} orders, filled the split on ${updated}.`);
await prisma.$disconnect();
