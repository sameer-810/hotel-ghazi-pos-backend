const S = require('../lib/dailySummary');

// 10:00 India time on the given day
const at = (day) => new Date(day + 'T04:30:00Z').toISOString();
const order = (id, day, extra = {}) => ({ id: '#' + id, type: 'Takeaway', createdAt: at(day), total: 100, posStatus: 'closed', paid: true, payment: 'Paid', paymentMethod: 'Cash', amountPaid: 100, items: [{ name: 'Fried Rice', quantity: 2 }], ...extra });

describe('days', () => {
  test('india day and day arithmetic', () => {
    expect(S.indiaDay('2026-12-16T18:29:00Z')).toBe('2026-12-16');
    expect(S.indiaDay('2026-12-16T18:31:00Z')).toBe('2026-12-17');
    expect(S.dayMinus('2026-03-01', 1)).toBe('2026-02-28');
    expect(S.dayMinus('2026-12-16', 30)).toBe('2026-11-16');
  });
});

describe('isArchivable', () => {
  const before = '2026-11-16';
  test('old paid closed and old cancelled orders can go', () => {
    expect(S.isArchivable(order(1, '2026-11-01'), before)).toBe(true);
    expect(S.isArchivable(order(2, '2026-11-01', { paid: false, payment: 'Pending', posStatus: 'cancelled' }), before)).toBe(true);
  });
  test('recent, unpaid, open and pay-later orders stay', () => {
    expect(S.isArchivable(order(1, '2026-11-16'), before)).toBe(false);
    expect(S.isArchivable(order(2, '2026-11-01', { paid: false, payment: 'Pending', unpaidClosed: true }), before)).toBe(false);
    expect(S.isArchivable(order(3, '2026-11-01', { paid: false, payment: 'Pending' }), before)).toBe(false);
    expect(S.isArchivable(order(4, '2026-11-01', { posStatus: 'active' }), before)).toBe(false);
    expect(S.isArchivable(order(5, '2026-11-01', { payLater: true }), before)).toBe(false);
    expect(S.isArchivable(order(6, '2026-11-01'), '')).toBe(false);
  });
  test('admin orders without posStatus: paid and served can go, still cooking stays', () => {
    expect(S.isArchivable(order(1, '2026-11-01', { posStatus: undefined, status: 'Served' }), before)).toBe(true);
    expect(S.isArchivable(order(2, '2026-11-01', { posStatus: undefined, payment: 'Pending', paid: false, status: 'Preparing' }), before)).toBe(false);
  });
});

describe('summarize', () => {
  test('totals per order type, paid / not paid / cancelled, payments and items', () => {
    const s = S.summarize('2026-11-01', [
      order(1, '2026-11-01', { type: 'Dine-in', total: 250, amountPaid: 250, paymentMethod: 'UPI' }),
      order(2, '2026-11-01', { type: 'Takeaway', total: 100 }),
      order(3, '2026-11-01', { type: 'Delivery', total: 300, paid: false, payment: 'Pending', unpaidClosed: true }),
      order(4, '2026-11-01', { total: 999, posStatus: 'cancelled', status: 'Cancelled' }),
    ]);
    expect(s.dinein).toEqual({ orders: 1, amount: 250 });
    expect(s.takeaway).toEqual({ orders: 1, amount: 100 });
    expect(s.delivery).toEqual({ orders: 1, amount: 300 });
    expect(s.total).toEqual({ orders: 3, amount: 650 });
    expect(s.paid).toEqual({ orders: 2, amount: 350 });
    expect(s.notPaid).toEqual({ orders: 1, amount: 300 });
    expect(s.cancelled).toEqual({ orders: 1, amount: 999 });
    expect(s.payments).toEqual({ UPI: 250, Cash: 100 });
    expect(s.items['Fried Rice']).toBe(6);
  });
});

describe('archive', () => {
  const today = '2026-12-16'; // keep from 2026-11-16
  const data = {
    orders: [
      order(1, '2026-11-01'),
      order(2, '2026-11-01', { type: 'Dine-in', paid: false, payment: 'Pending', unpaidClosed: true, total: 40 }),
      order(3, '2026-11-10', { type: 'Delivery', total: 70, amountPaid: 70 }),
      order(4, '2026-12-15'),
    ],
  };
  test('sums old days, removes finished old orders, keeps unpaid and recent ones', () => {
    const r = S.archive(data, today);
    expect(r.archivedBefore).toBe('2026-11-16');
    expect(r.orders.map((o) => o.id)).toEqual(['#2', '#4']);
    expect(r.removed).toBe(2);
    expect(r.dailySummaries['2026-11-01'].total).toEqual({ orders: 2, amount: 140 });
    expect(r.dailySummaries['2026-11-01'].notPaid).toEqual({ orders: 1, amount: 40 });
    expect(r.dailySummaries['2026-11-10'].delivery).toEqual({ orders: 1, amount: 70 });
    expect(r.dailySummaries['2026-12-15']).toBeUndefined();
  });
  test('a second run the same day changes nothing', () => {
    const r = S.archive(data, today);
    expect(S.archive({ ...data, ...r }, today)).toBeNull();
  });
  test('days archived before are not recounted from the orders left', () => {
    const first = S.archive(data, today);
    const later = S.archive({ orders: first.orders, dailySummaries: first.dailySummaries, archivedBefore: first.archivedBefore }, '2026-12-20');
    expect(later.dailySummaries['2026-11-01'].total).toEqual({ orders: 2, amount: 140 }); // still includes the removed order
    expect(later.archivedBefore).toBe('2026-11-20');
  });
});

describe('merging device saves', () => {
  test('a device cannot change or drop stored days, only add missing ones', () => {
    const server = { '2026-11-01': { total: { orders: 2 } } };
    const out = S.mergeSummaries(server, { '2026-11-01': { total: { orders: 99 } }, '2026-10-01': { total: { orders: 5 } }, bad: {} });
    expect(out['2026-11-01'].total.orders).toBe(2);
    expect(out['2026-10-01'].total.orders).toBe(5);
    expect(out.bad).toBeUndefined();
    expect(S.mergeSummaries(server, undefined)).toEqual(server);
  });
  test('laterDay', () => {
    expect(S.laterDay('2026-11-16', '2026-11-20')).toBe('2026-11-20');
    expect(S.laterDay('2026-11-16', 'junk')).toBe('2026-11-16');
    expect(S.laterDay(undefined, undefined)).toBe('');
  });

  describe('size control', () => {
    const today = '2026-12-17';
    const day = (n) => S.dayMinus(today, n) + 'T06:00:00.000Z';
    const order = (id, n, extra = {}) => ({ id, type: 'Takeaway', total: 100, payment: 'Paid', status: 'Completed', createdAt: day(n), note: 'x'.repeat(800), ...extra });
    const many = () => {
      const orders = [];
      for (let n = 0; n < 60; n++) for (let i = 0; i < 40; i++) orders.push(order(`O${n}-${i}`, n));
      orders.push(order('UNPAID', 50, { payment: 'Pending', payLater: true }));
      return { orders };
    };

    test('nightly keeps 30 days when the data is small', () => {
      const r = S.nightly({ orders: [order('A', 40), order('B', 2)] }, today);
      expect(r.keepDays).toBe(30);
      expect(r.data.orders.map((o) => o.id)).toEqual(['B']);
    });

    test('nightly keeps fewer days when the data is large, never drops unpaid', () => {
      const data = many();
      const r = S.shrink(data, today, 1000000);
      expect(r.keepDays).toBeLessThan(30);
      expect(S.sizeOf(r.data)).toBeLessThanOrEqual(1000000);
      expect(r.data.orders.some((o) => o.id === 'UNPAID')).toBe(true);
      // every removed day still has its total
      const total = Object.values(r.data.dailySummaries).reduce((n, s) => n + s.total.orders, 0);
      expect(total + r.data.orders.filter((o) => S.orderDay(o) >= r.data.archivedBefore).length).toBe(data.orders.length);
    });

    test('emergency does nothing below 85% of the limit', () => {
      expect(S.emergency({ orders: [order('A', 40)] }, today)).toBeNull();
    });
  });
});
