'use strict';

/**
 * Multi-device sync for the restaurant state document.
 *
 * Every saved state has a revision number (`rev`). Clients read it as `_rev` with GET /api/state and send it
 * back with PUT /api/state:
 *  - `_rev` equal to the stored revision: the client saw the latest data, so its copy is saved as it is.
 *  - otherwise another device saved in between: the two copies are merged item by item, so nothing that the
 *    other device added is lost. For an item changed on both sides the newer change wins (`_mt`, the time the
 *    client last changed it). Items a client removed are listed in `_sync.deleted` so a merge cannot bring
 *    them back.
 *  - Two devices can create an order with the same number while offline. Orders carry a random `uid`, so the
 *    clash is detected and the later order gets the next free number.
 *  - `_sync.migrate` (first sync of a phone that kept its data offline): the server copy wins for items that
 *    exist on both sides; items only the phone has are added.
 *  - Clients that send no `_rev` (older app/website versions) keep the old "last save wins" behaviour, except
 *    that orders from other devices are never dropped.
 */

const KITCHEN_RANK = { Held: -1, Received: 0, Preparing: 1, Ready: 2, Served: 3, Delivered: 3, Cancelled: 4 };

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const isIdArray = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => isObj(x) && x.id != null);
const orderNo = (o) => {
  const n = Number(o?.no);
  if (Number.isFinite(n) && n > 0) return n;
  const m = String(o?.id || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
};

/** Merge two lists of `{ id }` objects. Returns a new array (server order first, then new items). */
function mergeList(oldArr, incArr, { deleted = [], isOrders = false, migrate = false } = {}) {
  const gone = new Set((deleted || []).map(String));
  const out = new Map();
  for (const o of Array.isArray(oldArr) ? oldArr : []) {
    if (!isObj(o) || o.id == null || gone.has(String(o.id))) continue;
    out.set(String(o.id), o);
  }
  // an order is identified by its uid even after the server gave it a new number
  const byUid = new Map();
  if (isOrders) for (const [k, o] of out) if (o.uid) byUid.set(o.uid, k);

  const clashes = [];
  for (const inc of Array.isArray(incArr) ? incArr : []) {
    if (!isObj(inc) || inc.id == null) continue;
    let key = String(inc.id);
    if (isOrders && inc.uid && byUid.has(inc.uid)) key = byUid.get(inc.uid);
    if (gone.has(key)) continue;
    const ex = out.get(key);
    if (!ex) {
      out.set(key, inc);
      if (isOrders && inc.uid) byUid.set(inc.uid, key);
      continue;
    }
    if (isOrders && inc.uid && ex.uid && inc.uid !== ex.uid) {
      clashes.push(inc); // a different order that happens to have the same number
      continue;
    }
    if (migrate) continue; // first sync of an offline phone: the server copy wins
    const ti = Number(inc._mt) || 0;
    const te = Number(ex._mt) || 0;
    if (ti >= te) out.set(key, key === String(inc.id) ? inc : { ...inc, id: ex.id, no: ex.no });
  }

  if (clashes.length) {
    let max = 0;
    for (const o of out.values()) max = Math.max(max, orderNo(o));
    for (const inc of clashes) {
      max += 1;
      const moved = { ...inc, id: `#${max}`, no: max, renumberedFrom: inc.id };
      out.set(moved.id, moved);
    }
  }
  return [...out.values()];
}

/** Keep kitchen progress made by the kitchen display when a client sends an older status. */
function keepKitchenProgress(oldOrders, orders) {
  const saved = new Map((oldOrders || []).map((o) => [o.id, o]));
  return (orders || []).map((order) => {
    const s = saved.get(order.id);
    return s?.kitchenUpdatedAt && KITCHEN_RANK[order.status] < KITCHEN_RANK[s.status]
      ? { ...order, status: s.status, kitchenUpdatedAt: s.kitchenUpdatedAt }
      : order;
  });
}

function nextOrderNoFor(state, ...hints) {
  let max = 0;
  for (const o of state.orders || []) max = Math.max(max, orderNo(o));
  return Math.max(max + 1, ...hints.map((h) => Number(h) || 0));
}

/**
 * Owner (restaurant_admin) save.
 * @returns {{ next: object, merged: boolean }} merged = the client's copy was combined with newer server data,
 *          so the client should take `next` as its new copy.
 */
function applyOwnerSave(old, oldRev, incoming) {
  const { _rev, _sync, ...d } = incoming || {};
  const sync = isObj(_sync) ? _sync : {};
  const base = old || {};
  const fresh = _rev !== undefined && _rev !== null && Number(_rev) === Number(oldRev || 0);

  let next;
  let merged = false;
  if (fresh) {
    next = { ...base, ...d };
  } else if (_rev === undefined && !sync.migrate) {
    // older app/website version: its copy wins, but orders other devices created are kept
    next = { ...base, ...d, orders: mergeList(base.orders, d.orders, { isOrders: true }) };
    merged = true;
  } else {
    next = { ...base, ...d };
    const deleted = isObj(sync.deleted) ? sync.deleted : {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(d)])) {
      if (!isIdArray(base[key]) && !isIdArray(d[key])) continue;
      next[key] = mergeList(base[key], d[key], {
        deleted: Array.isArray(deleted[key]) ? deleted[key] : [],
        isOrders: key === 'orders',
        migrate: !!sync.migrate,
      });
    }
    merged = true;
  }
  next.orders = keepKitchenProgress(base.orders, next.orders);
  next.nextOrderNo = nextOrderNoFor(next, base.nextOrderNo, d.nextOrderNo);
  return { next, merged };
}

/**
 * Orders a staff member's device created that the server does not have yet. Clashing order numbers are
 * renumbered; orders already saved under another number (same uid) are not added twice.
 */
function newStaffOrders(oldOrders, incomingOrders) {
  const byId = new Map((oldOrders || []).map((o) => [String(o.id), o]));
  const uids = new Set((oldOrders || []).map((o) => o.uid).filter(Boolean));
  const added = [];
  const clashes = [];
  for (const x of incomingOrders || []) {
    if (!isObj(x)) continue;
    if (x.uid && uids.has(x.uid)) continue;
    const ex = byId.get(String(x.id));
    if (!ex) added.push(x);
    else if (x.uid && ex.uid && x.uid !== ex.uid) clashes.push(x);
  }
  // clashing orders get numbers after everything already saved or being added now
  let max = 0;
  for (const o of [...(oldOrders || []), ...added]) max = Math.max(max, orderNo(o));
  for (const x of clashes) {
    max += 1;
    added.push({ ...x, id: `#${max}`, no: max, renumberedFrom: x.id });
  }
  return added;
}

// ---------------- images ----------------

const DATA_URL = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

function parseImageDataUrl(s) {
  const m = DATA_URL.exec(String(s || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
  return { mime: m[1] === 'image/jpg' ? 'image/jpeg' : m[1], buf };
}

/**
 * Replaces photos embedded in the menu (data: URLs) with links from `store(dataUrl) → url`.
 * A photo whose upload fails or returns no link is left as it was (never blanked).
 * Each distinct photo is stored once. Returns the number of photos moved. Mutates `state`.
 */
async function moveEmbeddedImages(state, store) {
  let moved = 0;
  const done = new Map();
  const swap = async (src) => {
    if (!done.has(src)) {
      let url = '';
      try {
        url = (await store(src)) || '';
      } catch (_) {
        url = '';
      }
      done.set(src, url);
    }
    return done.get(src);
  };
  for (const item of Array.isArray(state?.menu) ? state.menu : []) {
    if (!isObj(item)) continue;
    if (typeof item.image === 'string' && item.image.startsWith('data:')) {
      const url = await swap(item.image);
      if (url) {
        item.image = url;
        moved++;
      }
    }
    if (isObj(item.variantImages)) {
      for (const k of Object.keys(item.variantImages)) {
        const v = item.variantImages[k];
        if (typeof v === 'string' && v.startsWith('data:')) {
          const url = await swap(v);
          if (url) {
            item.variantImages[k] = url;
            moved++;
          }
        }
      }
    }
  }
  return moved;
}

module.exports = {
  applyOwnerSave,
  mergeList,
  newStaffOrders,
  keepKitchenProgress,
  nextOrderNoFor,
  parseImageDataUrl,
  moveEmbeddedImages,
  MAX_IMAGE_BYTES,
};
