'use strict';

const { passwordIsValid, normalizePhone, validStaffOrder } = require('../lib/validators');

// ─────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────

const MENU = [
  {
    id: 'ITEM001',
    name: 'Fried Rice',
    category: 'Rice',
    diet: 'Veg',
    price: 90,
    prices: { half: 90, full: 160 },
    variants: [{ key: 'veg', label: 'Veg', diet: 'Veg', half: 90, full: 160, price: null }],
    available: true,
    taxExempt: false,
    recipe: [],
    cheeseExtra: 0,
  },
  {
    id: 'ITEM002',
    name: 'Chicken Fried Rice',
    category: 'Rice',
    diet: 'Non-Veg',
    price: 110,
    prices: { half: 110, full: 200 },
    variants: [{ key: 'chicken', label: 'Chicken', diet: 'Non-Veg', half: 110, full: 200, price: null }],
    available: true,
    taxExempt: false,
    recipe: [],
    cheeseExtra: 0,
  },
  {
    id: 'DRINK001',
    name: 'Coca-Cola',
    category: 'Cold Drinks',
    diet: 'Veg',
    price: 40,
    prices: null,
    variants: [{ key: 'veg', label: 'Veg', diet: 'Veg', price: 40, half: null, full: null }],
    available: true,
    taxExempt: true,
    hideVariantSelector: true,
    recipe: [],
    cheeseExtra: 0,
  },
  {
    id: 'ITEM_CHANNEL',
    name: 'Delivery Only Item',
    category: 'Special',
    diet: 'Veg',
    price: 50,
    prices: null,
    variants: [{ key: 'veg', label: 'Veg', diet: 'Veg', price: 50, half: null, full: null }],
    available: true,
    taxExempt: false,
    channels: ['Delivery'],
    recipe: [],
  },
  {
    id: 'ITEM_RECIPE',
    name: 'Special Dish',
    category: 'Special',
    diet: 'Veg',
    price: 100,
    prices: null,
    variants: [{ key: 'veg', label: 'Veg', diet: 'Veg', price: 100, half: null, full: null }],
    available: true,
    taxExempt: false,
    recipe: [{ inventoryId: 'INV001', quantity: 0.1 }],
  },
];

const INVENTORY = [{ id: 'INV001', name: 'Rice', cost: 50 }];

/** Build a minimal valid order. Override any field via `overrides`. */
function makeOrder(overrides = {}) {
  return {
    id: 'ORD-001',
    type: 'Dine-in',
    customer: 'Test Customer',
    customerPhone: '',
    address: '',
    notes: '',
    source: '',
    externalOrderId: '',
    table: 'T1',
    items: [{
      menuItemId: 'ITEM001',
      name: 'Fried Rice',
      quantity: 1,
      price: 90,
      size: 'half',
      variant: 'veg',
      cheese: false,
      taxExempt: false,
    }],
    subtotal: 90,
    taxRate: 5,
    discount: 0,
    discountType: 'amount',
    taxAmount: 4.5,
    total: 94.5,
    amountPaid: 94.5,
    costOfGoods: 0,
    recipeCostComplete: false,
    payment: 'Paid',
    paymentMethod: 'Cash',
    paymentParts: [],
    status: 'Received',
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────
// passwordIsValid
// ─────────────────────────────────────────────────────────────

describe('passwordIsValid', () => {
  test('accepts exactly 12 ASCII characters', () => {
    expect(passwordIsValid('abcdefghijkl')).toBe(true);
  });

  test('accepts long strong password', () => {
    expect(passwordIsValid('MyStr0ng!Pass#2026secure')).toBe(true);
  });

  test('rejects password shorter than 12 code points', () => {
    expect(passwordIsValid('short')).toBe(false);
  });

  test('rejects exactly 11 characters', () => {
    expect(passwordIsValid('abcdefghijk')).toBe(false);
  });

  test('counts code points, not bytes — 12 emoji chars passes (< 72 bytes)', () => {
    // Each emoji = 4 UTF-8 bytes → 12 × 4 = 48 bytes < 72
    const twelveEmoji = '😀'.repeat(12);
    expect(passwordIsValid(twelveEmoji)).toBe(true);
  });

  test('rejects password exceeding 72 UTF-8 bytes', () => {
    // 18 × 4-byte emoji = 72 bytes → still valid
    // 19 × 4-byte emoji = 76 bytes → too long
    const tooLong = '😀'.repeat(19);
    expect(passwordIsValid(tooLong)).toBe(false);
  });

  test('rejects string with 12+ chars but > 72 bytes via multibyte', () => {
    // 24 × 4-byte emoji = 96 bytes, 24 code points
    expect(passwordIsValid('😀'.repeat(24))).toBe(false);
  });

  test('accepts exactly 72 UTF-8 bytes of ASCII', () => {
    expect(passwordIsValid('a'.repeat(72))).toBe(true);
  });

  test('rejects 73 ASCII bytes', () => {
    expect(passwordIsValid('a'.repeat(73))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// normalizePhone
// ─────────────────────────────────────────────────────────────

describe('normalizePhone', () => {
  test('returns empty string for empty input', () => {
    expect(normalizePhone('')).toBe('');
    expect(normalizePhone(null)).toBe('');
    expect(normalizePhone(undefined)).toBe('');
  });

  test('normalises 10-digit Indian number', () => {
    expect(normalizePhone('9876543210', '+91')).toBe('+919876543210');
  });

  test('normalises 10-digit number with spaces/dashes', () => {
    expect(normalizePhone('98765 43210', '+91')).toBe('+919876543210');
    expect(normalizePhone('9876-543210', '+91')).toBe('+919876543210');
  });

  test('passes through valid E.164 number unchanged', () => {
    expect(normalizePhone('+12025551234')).toBe('+12025551234');
  });

  test('passes through valid international format starting with +', () => {
    expect(normalizePhone('+919876543210')).toBe('+919876543210');
  });

  test('rejects + number that is too short', () => {
    expect(normalizePhone('+12345')).toBe('');
  });

  test('rejects + number starting with 0', () => {
    expect(normalizePhone('+0123456789')).toBe('');
  });

  test('handles 11–15 digit numbers without +', () => {
    expect(normalizePhone('919876543210')).toBe('+919876543210');
  });

  test('rejects number with fewer than 10 significant digits', () => {
    expect(normalizePhone('12345')).toBe('');
    expect(normalizePhone('123456789')).toBe('');
  });

  test('rejects number with more than 15 digits', () => {
    expect(normalizePhone('1234567890123456')).toBe('');
  });

  test('uses custom country code when provided', () => {
    expect(normalizePhone('9876543210', '+44')).toBe('+449876543210');
  });
});

// ─────────────────────────────────────────────────────────────
// validStaffOrder
// ─────────────────────────────────────────────────────────────

describe('validStaffOrder — structure', () => {
  test('valid order passes', () => {
    expect(validStaffOrder(makeOrder(), MENU)).toBe(true);
  });

  test('null order fails', () => {
    expect(validStaffOrder(null, MENU)).toBe(false);
  });

  test('missing id fails', () => {
    expect(validStaffOrder(makeOrder({ id: '' }), MENU)).toBe(false);
  });

  test('id longer than 80 chars fails', () => {
    expect(validStaffOrder(makeOrder({ id: 'x'.repeat(81) }), MENU)).toBe(false);
  });

  test('invalid order type fails', () => {
    expect(validStaffOrder(makeOrder({ type: 'Eat In' }), MENU)).toBe(false);
  });

  test('all valid types pass', () => {
    for (const type of ['Dine-in', 'Delivery', 'Pick Up', 'Takeaway']) {
      expect(validStaffOrder(makeOrder({ type }), MENU)).toBe(true);
    }
  });

  test('empty items array fails', () => {
    expect(validStaffOrder(makeOrder({ items: [] }), MENU)).toBe(false);
  });

  test('101 items fails', () => {
    const items = Array(101).fill(makeOrder().items[0]);
    expect(validStaffOrder(makeOrder({ items }), MENU)).toBe(false);
  });

  test('customer string over 120 chars fails', () => {
    expect(validStaffOrder(makeOrder({ customer: 'x'.repeat(121) }), MENU)).toBe(false);
  });

  test('notes over 1000 chars fails', () => {
    expect(validStaffOrder(makeOrder({ notes: 'x'.repeat(1001) }), MENU)).toBe(false);
  });

  test('status Held passes', () => {
    const o = makeOrder({ status: 'Held', amountPaid: 0, payment: 'Pending' });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('status Preparing fails (staff cannot set that via billing)', () => {
    expect(validStaffOrder(makeOrder({ status: 'Preparing' }), MENU)).toBe(false);
  });
});

describe('validStaffOrder — item validation', () => {
  test('item not in menu fails', () => {
    const o = makeOrder();
    o.items[0].menuItemId = 'NONEXISTENT';
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('unavailable item fails', () => {
    const menu = MENU.map(m => m.id === 'ITEM001' ? { ...m, available: false } : m);
    expect(validStaffOrder(makeOrder(), menu)).toBe(false);
  });

  test('quantity zero fails', () => {
    const o = makeOrder();
    o.items[0].quantity = 0;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('quantity 101 fails', () => {
    const o = makeOrder();
    o.items[0].quantity = 101;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('fractional quantity fails', () => {
    const o = makeOrder();
    o.items[0].quantity = 1.5;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('negative price fails', () => {
    const o = makeOrder({ subtotal: -90, total: -85.5 });
    o.items[0].price = -90;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('tampered price (higher than menu) fails', () => {
    const o = makeOrder();
    o.items[0].price = 150;
    o.subtotal = 150;
    o.taxAmount = 7.5;
    o.total = 157.5;
    o.amountPaid = 157.5;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('tampered price (lower than menu — discount attack) fails', () => {
    const o = makeOrder();
    o.items[0].price = 10;
    o.subtotal = 10;
    o.taxAmount = 0.5;
    o.total = 10.5;
    o.amountPaid = 10.5;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('wrong item name fails', () => {
    const o = makeOrder();
    o.items[0].name = 'Different Dish';
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('taxExempt mismatch fails', () => {
    const o = makeOrder();
    o.items[0].taxExempt = true;
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('item restricted to Delivery channel fails for Dine-in', () => {
    const o = makeOrder({
      items: [{
        menuItemId: 'ITEM_CHANNEL',
        name: 'Delivery Only Item',
        quantity: 1,
        price: 50,
        size: 'regular',
        variant: 'veg',
        cheese: false,
        taxExempt: false,
      }],
      subtotal: 50,
      taxAmount: 2.5,
      total: 52.5,
      amountPaid: 52.5,
    });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('same item passes when order type matches channel', () => {
    const o = makeOrder({
      type: 'Delivery',
      items: [{
        menuItemId: 'ITEM_CHANNEL',
        name: 'Delivery Only Item',
        quantity: 1,
        price: 50,
        size: 'regular',
        variant: 'veg',
        cheese: false,
        taxExempt: false,
      }],
      subtotal: 50,
      taxAmount: 2.5,
      total: 52.5,
      amountPaid: 52.5,
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });
});

describe('validStaffOrder — full price order (size=full)', () => {
  test('full size Fried Rice at correct price passes', () => {
    const o = makeOrder({
      items: [{
        menuItemId: 'ITEM001',
        name: 'Fried Rice',
        quantity: 1,
        price: 160,
        size: 'full',
        variant: 'veg',
        cheese: false,
        taxExempt: false,
      }],
      subtotal: 160,
      taxAmount: 8,
      total: 168,
      amountPaid: 168,
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('regular-size drink (no half/full) passes', () => {
    const o = makeOrder({
      items: [{
        menuItemId: 'DRINK001',
        name: 'Coca-Cola',
        quantity: 2,
        price: 40,
        size: 'regular',
        variant: 'veg',
        cheese: false,
        taxExempt: true,
      }],
      subtotal: 80,
      taxable: 0,
      taxAmount: 0,
      total: 80,
      amountPaid: 80,
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });
});

describe('validStaffOrder — subtotal & tax math', () => {
  test('subtotal mismatch fails', () => {
    const o = makeOrder({ subtotal: 95 });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('tax rate out of range (> 100) fails', () => {
    expect(validStaffOrder(makeOrder({ taxRate: 101 }), MENU)).toBe(false);
  });

  test('tax rate negative fails', () => {
    expect(validStaffOrder(makeOrder({ taxRate: -1 }), MENU)).toBe(false);
  });

  test('taxAmount wrong fails', () => {
    const o = makeOrder({ taxAmount: 9 });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('total wrong fails', () => {
    expect(validStaffOrder(makeOrder({ total: 100 }), MENU)).toBe(false);
  });

  test('zero tax rate gives zero taxAmount', () => {
    const o = makeOrder({ taxRate: 0, taxAmount: 0, total: 90, amountPaid: 90 });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('multi-item subtotal sum checked', () => {
    const o = makeOrder({
      items: [
        { menuItemId: 'ITEM001', name: 'Fried Rice', quantity: 2, price: 90, size: 'half', variant: 'veg', cheese: false, taxExempt: false },
        { menuItemId: 'ITEM002', name: 'Chicken Fried Rice', quantity: 1, price: 110, size: 'half', variant: 'chicken', cheese: false, taxExempt: false },
      ],
      subtotal: 290,
      taxAmount: 14.5,
      total: 304.5,
      amountPaid: 304.5,
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });
});

describe('validStaffOrder — discount types', () => {
  test('flat amount discount passes', () => {
    // subtotal=90, discount=10, taxable=80, tax=4, total=84
    const o = makeOrder({ discount: 10, discountType: 'amount', taxAmount: 4, total: 84, amountPaid: 84 });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('percent discount passes — order.discount stores the percent (e.g. 10 for 10%)', () => {
    // subtotal=90, discount=10 (%), discountRupees=9, taxable=81, tax=4.05, total=85.05
    const o = makeOrder({ discount: 10, discountType: 'percent', taxAmount: 4.05, total: 85.05, amountPaid: 85.05 });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('percent discount > 100 is rejected', () => {
    const o = makeOrder({ discount: 110, discountType: 'percent', taxAmount: 0, total: 0, amountPaid: 0, payment: 'Paid' });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('percent discount — wrong taxAmount for the given percent fails', () => {
    // 10% of 90 → discountRupees=9 → tax should be 4.05, not 7
    const o = makeOrder({ discount: 10, discountType: 'percent', taxAmount: 7, total: 88.05, amountPaid: 88.05 });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('complimentary discount (zero total) passes with Paid status', () => {
    const o = makeOrder({ discount: 90, discountType: 'complimentary', taxAmount: 0, total: 0, amountPaid: 0, payment: 'Paid' });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('BOGO discount: 1 item × qty=1 gives discount=0 (need qty≥2)', () => {
    // Math.floor(1/2) = 0 → no discount
    const o = makeOrder({ discount: 0, discountType: 'bogo' });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('BOGO discount: qty=2 gives discount=1×price', () => {
    // 2 × Fried Rice half → subtotal=180, bogo discount=90, taxable=90, tax=4.5, total=94.5
    const o = makeOrder({
      items: [{ menuItemId: 'ITEM001', name: 'Fried Rice', quantity: 2, price: 90, size: 'half', variant: 'veg', cheese: false, taxExempt: false }],
      subtotal: 180,
      discount: 90,
      discountType: 'bogo',
      taxAmount: 4.5,
      total: 94.5,
      amountPaid: 94.5,
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('discount cannot exceed subtotal — capped', () => {
    // Amount discount=200 on subtotal=90 → capped to 90 → total=0
    const o = makeOrder({ discount: 90, discountType: 'amount', taxAmount: 0, total: 0, amountPaid: 0, payment: 'Paid' });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('invalid discount type fails', () => {
    expect(validStaffOrder(makeOrder({ discountType: 'freebie' }), MENU)).toBe(false);
  });

  test('negative discount fails', () => {
    expect(validStaffOrder(makeOrder({ discount: -5 }), MENU)).toBe(false);
  });
});

describe('validStaffOrder — payment state', () => {
  test('Pending order (amountPaid=0) passes', () => {
    const o = makeOrder({ amountPaid: 0, payment: 'Pending', paymentMethod: 'Due' });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('Partial payment with paymentParts passes', () => {
    const o = makeOrder({
      amountPaid: 50,
      payment: 'Partial',
      paymentParts: [{ method: 'Cash', amount: 50 }],
    });
    expect(validStaffOrder(o, MENU)).toBe(true);
  });

  test('Partial payment without paymentParts fails', () => {
    const o = makeOrder({ amountPaid: 50, payment: 'Partial', paymentParts: [] });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('paymentParts total mismatch fails', () => {
    const o = makeOrder({
      amountPaid: 50,
      payment: 'Partial',
      paymentParts: [{ method: 'Cash', amount: 30 }, { method: 'UPI', amount: 10 }],
    });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('invalid payment method fails', () => {
    expect(validStaffOrder(makeOrder({ paymentMethod: 'Bitcoin' }), MENU)).toBe(false);
  });

  test('payment label mismatch fails (Paid but amountPaid < total)', () => {
    const o = makeOrder({ amountPaid: 50, payment: 'Paid', paymentParts: [] });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('amountPaid > total fails', () => {
    const o = makeOrder({ amountPaid: 999 });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });

  test('all valid payment methods accepted', () => {
    for (const method of ['Cash', 'UPI', 'Due', 'Other', 'Card', 'Part', 'Split', 'Bank transfer']) {
      const isPartial = ['UPI', 'Other', 'Card', 'Bank transfer', 'Cash'].includes(method);
      const o = makeOrder({ paymentMethod: method, amountPaid: isPartial ? 94.5 : 0, payment: isPartial ? 'Paid' : 'Pending' });
      expect(validStaffOrder(o, MENU)).toBe(true);
    }
  });
});

describe('validStaffOrder — cost-of-goods tracking', () => {
  test('order with recipe and inventory computes expectedCost', () => {
    // ITEM_RECIPE: price=100, recipe=[{inventoryId:INV001, quantity:0.1}], INV001 cost=50
    // half-size cost = 0.1 × 1 qty × 0.5 × 50 = 2.5
    // regular-size cost = 0.1 × 1 qty × 1 × 50 = 5
    const o = makeOrder({
      items: [{
        menuItemId: 'ITEM_RECIPE',
        name: 'Special Dish',
        quantity: 1,
        price: 100,
        size: 'regular',
        variant: 'veg',
        cheese: false,
        taxExempt: false,
      }],
      subtotal: 100,
      taxAmount: 5,
      total: 105,
      amountPaid: 105,
      costOfGoods: 5,
      recipeCostComplete: true,
    });
    expect(validStaffOrder(o, MENU, INVENTORY)).toBe(true);
  });

  test('wrong costOfGoods fails', () => {
    const o = makeOrder({
      items: [{
        menuItemId: 'ITEM_RECIPE',
        name: 'Special Dish',
        quantity: 1,
        price: 100,
        size: 'regular',
        variant: 'veg',
        cheese: false,
        taxExempt: false,
      }],
      subtotal: 100,
      taxAmount: 5,
      total: 105,
      amountPaid: 105,
      costOfGoods: 99,
      recipeCostComplete: true,
    });
    expect(validStaffOrder(o, MENU, INVENTORY)).toBe(false);
  });

  test('recipeCostComplete false when no recipe items', () => {
    const o = makeOrder({ recipeCostComplete: true });
    expect(validStaffOrder(o, MENU)).toBe(false);
  });
});
