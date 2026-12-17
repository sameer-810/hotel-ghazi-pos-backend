const { applyOwnerSave, mergeList, newStaffOrders, parseImageDataUrl, moveEmbeddedImages } = require('../lib/stateSync');

const order = (no, extra = {}) => ({ id: `#${no}`, no, status: 'Received', items: [], ...extra });
const ids = (list) => list.map((o) => o.id).sort();

describe('applyOwnerSave', () => {
  const base = { menu: [{ id: 'M1', name: 'Rice' }], inventory: [], orders: [order(1, { uid: 'a' })], nextOrderNo: 2 };

  test('a client that saw the latest data is saved exactly as sent (deletes included)', () => {
    const { next, merged } = applyOwnerSave(base, 7, { _rev: 7, menu: [], inventory: [], orders: [], nextOrderNo: 2 });
    expect(merged).toBe(false);
    expect(next.orders).toEqual([]);
    expect(next.menu).toEqual([]);
    expect(next._rev).toBeUndefined();
  });

  test('a stale client never wipes orders another device added', () => {
    const server = { ...base, orders: [order(1, { uid: 'a' }), order(2, { uid: 'b' })] };
    const { next, merged } = applyOwnerSave(server, 8, { _rev: 7, menu: base.menu, inventory: [], orders: [order(1, { uid: 'a', status: 'Ready', _mt: 50 })] });
    expect(merged).toBe(true);
    expect(ids(next.orders)).toEqual(['#1', '#2']);
    expect(next.orders.find((o) => o.id === '#1').status).toBe('Ready');
  });

  test('the newer change to the same order wins', () => {
    const server = { ...base, orders: [order(1, { uid: 'a', status: 'Served', _mt: 200 })] };
    const { next } = applyOwnerSave(server, 8, { _rev: 7, menu: [], inventory: [], orders: [order(1, { uid: 'a', status: 'Received', _mt: 100 })] });
    expect(next.orders[0].status).toBe('Served');
  });

  test('items the client deleted stay deleted after a merge', () => {
    const server = { ...base, menu: [{ id: 'M1' }, { id: 'M2' }], orders: [order(1, { uid: 'a' })] };
    const { next } = applyOwnerSave(server, 8, { _rev: 7, menu: [{ id: 'M2' }], inventory: [], orders: [], _sync: { deleted: { menu: ['M1'], orders: ['#1'] } } });
    expect(ids(next.menu)).toEqual(['M2']);
    expect(next.orders).toEqual([]);
  });

  test('two devices creating the same order number keep both orders', () => {
    const server = { ...base, orders: [order(5, { uid: 'web' })], nextOrderNo: 6 };
    const { next } = applyOwnerSave(server, 3, { _rev: 2, menu: [], inventory: [], orders: [order(5, { uid: 'phone', total: 99 })], nextOrderNo: 6 });
    expect(ids(next.orders)).toEqual(['#5', '#6']);
    const moved = next.orders.find((o) => o.uid === 'phone');
    expect(moved).toMatchObject({ id: '#6', no: 6, renumberedFrom: '#5', total: 99 });
    expect(next.nextOrderNo).toBe(7);
  });

  test('a renumbered order is updated, not duplicated, on the next save', () => {
    const server = { ...base, orders: [order(5, { uid: 'web' }), order(6, { uid: 'phone', renumberedFrom: '#5', _mt: 1 })] };
    const { next } = applyOwnerSave(server, 4, { _rev: 3, menu: [], inventory: [], orders: [order(5, { uid: 'phone', status: 'Ready', _mt: 2 })] });
    expect(next.orders).toHaveLength(2);
    expect(next.orders.find((o) => o.uid === 'phone')).toMatchObject({ id: '#6', no: 6, status: 'Ready' });
  });

  test('first sync of an offline phone adds its orders but keeps the server menu', () => {
    const server = { ...base, menu: [{ id: 'M1', name: 'Rice (new price)' }] };
    const { next } = applyOwnerSave(server, 9, {
      menu: [{ id: 'M1', name: 'Rice (old)' }], inventory: [], orders: [order(1, { uid: 'a' }), order(2, { uid: 'p' })], _sync: { migrate: true },
    });
    expect(next.menu[0].name).toBe('Rice (new price)');
    expect(ids(next.orders)).toEqual(['#1', '#2']);
  });

  test('an older client without _rev keeps its data but cannot drop other orders', () => {
    const server = { ...base, orders: [order(1), order(2)] };
    const { next } = applyOwnerSave(server, 4, { menu: [{ id: 'M9' }], inventory: [], orders: [order(1, { status: 'Ready' })] });
    expect(ids(next.menu)).toEqual(['M9']);
    expect(ids(next.orders)).toEqual(['#1', '#2']);
  });

  test('kitchen progress is not moved backwards', () => {
    const server = { ...base, orders: [order(1, { status: 'Ready', kitchenUpdatedAt: 'x' })] };
    const { next } = applyOwnerSave(server, 1, { _rev: 1, menu: [], inventory: [], orders: [order(1, { status: 'Received' })] });
    expect(next.orders[0].status).toBe('Ready');
  });
});

describe('mergeList', () => {
  test('ignores malformed items', () => {
    expect(mergeList([{ id: 1 }, null, { x: 1 }], [{ id: 2 }, 'bad'])).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

describe('newStaffOrders', () => {
  test('adds new orders, renumbers clashes and skips ones already saved', () => {
    const saved = [order(1, { uid: 'a' }), order(2, { uid: 'b' }), order(3, { uid: 'c', renumberedFrom: '#2' })];
    const added = newStaffOrders(saved, [order(2, { uid: 'z' }), order(2, { uid: 'c' }), order(4, { uid: 'd' }), order(1, { uid: 'a' })]);
    expect(added.map((o) => [o.id, o.uid])).toEqual([['#4', 'd'], ['#5', 'z']]);
    expect(added.find((o) => o.uid === 'z')).toMatchObject({ renumberedFrom: '#2', no: 5 });
    expect(added.some((o) => o.uid === 'c')).toBe(false);
    expect(new Set(added.map((o) => o.id)).size).toBe(added.length);
  });
});

describe('images', () => {
  const png = 'data:image/png;base64,' + Buffer.from('fake-png').toString('base64');

  test('parses supported data URLs and rejects others', () => {
    expect(parseImageDataUrl(png)).toMatchObject({ mime: 'image/png' });
    expect(parseImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(parseImageDataUrl('https://x/y.png')).toBeNull();
  });

  test('moves embedded menu photos to links', async () => {
    const state = { menu: [{ id: 'M1', image: png, variantImages: { veg: png, egg: 'https://x/e.png' } }, { id: 'M2', image: '' }] };
    const moved = await moveEmbeddedImages(state, async () => 'https://img/1');
    expect(moved).toBe(2);
    expect(state.menu[0]).toMatchObject({ image: 'https://img/1', variantImages: { veg: 'https://img/1', egg: 'https://x/e.png' } });
  });

  test('uploads each distinct photo once', async () => {
    let calls = 0;
    const state = { menu: [{ id: 'M1', image: png, variantImages: { veg: png } }, { id: 'M2', image: png }] };
    await moveEmbeddedImages(state, async () => { calls++; return 'https://img/1'; });
    expect(calls).toBe(1);
  });

  test('a failed upload keeps the original photo instead of blanking it', async () => {
    const other = 'data:image/png;base64,' + Buffer.from('other').toString('base64');
    const state = { menu: [{ id: 'M1', image: png }, { id: 'M2', image: other }, { id: 'M3', image: png, variantImages: { veg: other } }] };
    const moved = await moveEmbeddedImages(state, async (src) => {
      if (src === other) throw new Error('cloudinary down');
      return 'https://img/ok';
    });
    expect(moved).toBe(2);
    expect(state.menu[0].image).toBe('https://img/ok');
    expect(state.menu[1].image).toBe(other);
    expect(state.menu[2]).toMatchObject({ image: 'https://img/ok', variantImages: { veg: other } });
  });
});
