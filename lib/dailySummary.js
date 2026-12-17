'use strict';
/**
 * Day totals, so old orders do not have to stay in the database.
 *
 * The database keeps full orders for the last KEEP_DAYS days (and every unpaid or still-open order, however old).
 * Each night, after the backup email with the full data has been sent, older finished orders are folded into one
 * small total per day (state.dailySummaries["YYYY-MM-DD"]) and removed. state.archivedBefore is the first day that
 * still has full orders. The same rules are copied in frontend/pos-data.js and mobile/src/pos/daySummary.ts.
 */

const KEEP_DAYS = 30;
const TOP_ITEMS = 15;

/** YYYY-MM-DD in India time. */
function indiaDay(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/** The day `n` days before `day` (both YYYY-MM-DD). */
function dayMinus(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

const orderDay = (o) => indiaDay(o && (o.createdAt || o.time));

function typeKey(o) {
  const t = String((o && o.type) || '').toLowerCase();
  if (t.includes('dine')) return 'dinein';
  if (t.includes('deliv')) return 'delivery';
  return 'takeaway';
}
const isCancelled = (o) => o.posStatus === 'cancelled' || o.status === 'Cancelled';
const isPaid = (o) => Boolean(o.paid || o.payment === 'Paid');
function isActive(o) {
  if (isCancelled(o)) return false;
  if (o.posStatus === 'closed') return false;
  if (o.posStatus === 'active') return true;
  return !(o.payment === 'Paid' || ['Served', 'Delivered', 'Completed'].includes(o.status));
}

/**
 * True for an order that may leave the database: from before `before`, finished, and nothing left to collect.
 * Unpaid (Not paid) and open orders always stay.
 */
function isArchivable(o, before) {
  if (!o || !before) return false;
  const day = orderDay(o);
  if (!day || day >= before) return false;
  if (o.payLater || o.unpaidClosed) return false;
  if (isCancelled(o)) return true;
  return !isActive(o) && isPaid(o);
}

const blank = () => ({ orders: 0, amount: 0 });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** One day's totals from that day's orders. */
function summarize(day, orders) {
  const s = {
    date: day,
    dinein: blank(),
    takeaway: blank(),
    delivery: blank(),
    total: blank(),
    paid: blank(),
    notPaid: blank(),
    cancelled: blank(),
    payments: {},
    items: {},
  };
  const items = {};
  for (const o of orders) {
    const amount = Number(o.total || 0) || 0;
    if (isCancelled(o)) {
      s.cancelled.orders++;
      s.cancelled.amount += amount;
      continue;
    }
    const k = typeKey(o);
    s[k].orders++;
    s[k].amount += amount;
    s.total.orders++;
    s.total.amount += amount;
    if (isPaid(o)) {
      s.paid.orders++;
      s.paid.amount += amount;
      const method = String(o.paymentMethod || 'Cash');
      s.payments[method] = (s.payments[method] || 0) + (Number(o.amountPaid ?? amount) || 0);
    } else {
      s.notPaid.orders++;
      s.notPaid.amount += amount;
    }
    for (const l of Array.isArray(o.items) ? o.items : []) {
      const name = String((l && l.name) || 'Item').slice(0, 60);
      items[name] = (items[name] || 0) + (Number(l.quantity ?? l.qty ?? 1) || 0);
    }
  }
  for (const k of ['dinein', 'takeaway', 'delivery', 'total', 'paid', 'notPaid', 'cancelled']) s[k].amount = round2(s[k].amount);
  for (const m of Object.keys(s.payments)) s.payments[m] = round2(s.payments[m]);
  s.items = Object.fromEntries(Object.entries(items).sort((a, b) => b[1] - a[1]).slice(0, TOP_ITEMS));
  return s;
}

/**
 * The nightly archive step. Days from the current archivedBefore up to (not including) the new cut-off day are
 * summed up from ALL their orders, then the archivable orders of those days are removed.
 * Days already archived earlier are not recounted (their orders are gone). Returns null when nothing changes.
 */
function archive(data, today, keepDays = KEEP_DAYS) {
  const orders = Array.isArray(data && data.orders) ? data.orders : [];
  const newBefore = dayMinus(today, keepDays);
  const oldBefore = (data && data.archivedBefore) || '';
  if (oldBefore && oldBefore >= newBefore) return null;
  const byDay = new Map();
  for (const o of orders) {
    const day = orderDay(o);
    if (!day || day >= newBefore || (oldBefore && day < oldBefore)) continue;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(o);
  }
  const summaries = { ...((data && data.dailySummaries) || {}) };
  for (const [day, list] of byDay) summaries[day] = summarize(day, list);
  const kept = orders.filter((o) => !isArchivable(o, newBefore));
  return {
    orders: kept,
    dailySummaries: summaries,
    archivedBefore: newBefore,
    removed: orders.length - kept.length,
    days: byDay.size,
  };
}

/**
 * Saving from a device: day totals are made by the server. A device may only add days the server does not have
 * (restoring a backup into an empty account); it can never change or drop a stored day.
 */
function mergeSummaries(serverSide, incoming) {
  const a = serverSide && typeof serverSide === 'object' ? serverSide : {};
  const b = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
  const out = { ...a };
  for (const [day, s] of Object.entries(b)) {
    if (!out[day] && /^\d{4}-\d{2}-\d{2}$/.test(day) && s && typeof s === 'object') out[day] = s;
  }
  return out;
}

/**
 * Size control, so a restaurant never reaches the save limit and nobody has to look after it.
 * One restaurant's data is one MongoDB record; the server refuses saves over SIZE_LIMIT.
 *  - nightly, after the backup email: keep 30 days, fewer (15, 7, 3, 1) only if the data is over 60% of the limit
 *  - emergency (backup email not working): only when over 85%, shrink to under 70%
 * Day totals, not-paid and open orders are always kept.
 */
const SIZE_LIMIT = 5500000;
const LADDER = [30, 15, 7, 3, 1];
const sizeOf = (data) => JSON.stringify(data || {}).length;

function shrink(data, today, targetBytes, startKeep = KEEP_DAYS) {
  let cur = data;
  let removed = 0;
  let days = 0;
  let keepDays = null;
  for (const keep of LADDER.filter((k) => k <= startKeep)) {
    if (keepDays !== null && sizeOf(cur) <= targetBytes) break;
    const out = archive(cur, today, keep);
    if (out) {
      cur = { ...cur, orders: out.orders, dailySummaries: out.dailySummaries, archivedBefore: out.archivedBefore };
      removed += out.removed;
      days += out.days;
    }
    keepDays = keep;
  }
  return removed || days ? { data: cur, removed, days, keepDays } : null;
}

/** Nightly step after a successful backup email. */
const nightly = (data, today) => shrink(data, today, SIZE_LIMIT * 0.6);

/** Without a backup email: nothing is removed unless the data is close to the limit. */
const emergency = (data, today) => (sizeOf(data) > SIZE_LIMIT * 0.85 ? shrink(data, today, SIZE_LIMIT * 0.7) : null);

const laterDay = (a, b) => {
  const x = /^\d{4}-\d{2}-\d{2}$/.test(String(a || '')) ? String(a) : '';
  const y = /^\d{4}-\d{2}-\d{2}$/.test(String(b || '')) ? String(b) : '';
  return x > y ? x : y;
};

module.exports = { SIZE_LIMIT, sizeOf, shrink, nightly, emergency, KEEP_DAYS, indiaDay, dayMinus, orderDay, typeKey, isArchivable, summarize, archive, mergeSummaries, laterDay };
