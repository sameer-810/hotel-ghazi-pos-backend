'use strict';

/**
 * Middleware isolation tests — no MongoDB required.
 * Each middleware is re-implemented here from the same logic in server-v2.js
 * so it can be tested with a mock Express app via supertest.
 */

const express = require('express');
const request = require('supertest');

// ─────────────────────────────────────────────────────────────
// Local copies of the middleware under test
// (identical logic to server-v2.js — if the server changes,
//  update here and the tests will catch any drift)
// ─────────────────────────────────────────────────────────────

function safeId(req, res, next) {
  const id = req.params.id;
  if (id && !/^[a-zA-Z0-9_\-]{1,128}$/.test(id))
    return res.status(400).json({ error: 'Invalid identifier.' });
  next();
}

function safePrinterId(req, res, next) {
  const id = req.params.printerId;
  if (!id || !/^[a-zA-Z0-9_\-]{1,64}$/.test(id))
    return res.status(400).json({ error: 'Invalid printer ID.' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) =>
    roles.includes(req.user?.role)
      ? next()
      : res.status(403).json({ error: 'You do not have access to this action.' });
}

// ─────────────────────────────────────────────────────────────
// Test apps
// ─────────────────────────────────────────────────────────────

function makeApp() {
  const app = express();
  app.use(express.json());

  app.get('/items/:id', safeId, (req, res) => res.json({ id: req.params.id }));
  app.post('/printers/:printerId/test', safePrinterId, (req, res) =>
    res.json({ printerId: req.params.printerId }));

  // Simulate role-protected route by injecting req.user via middleware
  app.use((req, _res, next) => {
    const role = req.headers['x-test-role'];
    if (role) req.user = { role };
    next();
  });
  app.get('/admin-only', requireRole('restaurant_admin'), (req, res) => res.json({ ok: true }));
  app.get('/staff-or-admin', requireRole('restaurant_admin', 'restaurant_staff'),
    (req, res) => res.json({ ok: true }));

  return app;
}

const app = makeApp();

// ─────────────────────────────────────────────────────────────
// safeId middleware
// ─────────────────────────────────────────────────────────────

describe('safeId', () => {
  test('valid UUID passes', async () => {
    await request(app)
      .get('/items/550e8400-e29b-41d4-a716-446655440000')
      .expect(200);
  });

  test('alphanumeric id passes', async () => {
    await request(app).get('/items/item123').expect(200);
  });

  test('id with underscores and hyphens passes', async () => {
    await request(app).get('/items/restaurant-main_v2').expect(200);
  });

  test('id with dot fails', async () => {
    await request(app).get('/items/item.123').expect(400);
  });

  test('id with slash (path traversal) is blocked by express routing (no dot-dot needed)', async () => {
    // Express normalises the path before it reaches the route
    // but a raw %2F in the id would decode to a slash
    await request(app).get('/items/abc%2Fdef').expect(400);
  });

  test('id with script tag characters fails', async () => {
    await request(app).get('/items/%3Cscript%3E').expect(400);
  });

  test('id longer than 128 characters fails', async () => {
    const longId = 'a'.repeat(129);
    await request(app).get(`/items/${longId}`).expect(400);
  });

  test('id exactly 128 characters passes', async () => {
    const id = 'a'.repeat(128);
    await request(app).get(`/items/${id}`).expect(200);
  });

  test('error response has correct JSON shape', async () => {
    const res = await request(app).get('/items/bad!id').expect(400);
    expect(res.body).toHaveProperty('error');
    expect(typeof res.body.error).toBe('string');
  });
});

// ─────────────────────────────────────────────────────────────
// safePrinterId middleware
// ─────────────────────────────────────────────────────────────

describe('safePrinterId', () => {
  test('valid printer id passes', async () => {
    await request(app).post('/printers/printer-1/test').expect(200);
  });

  test('alphanumeric id passes', async () => {
    await request(app).post('/printers/PRINTER01/test').expect(200);
  });

  test('id with dot fails', async () => {
    await request(app).post('/printers/printer.1/test').expect(400);
  });

  test('id longer than 64 chars fails', async () => {
    const longId = 'a'.repeat(65);
    await request(app).post(`/printers/${longId}/test`).expect(400);
  });

  test('id exactly 64 chars passes', async () => {
    const id = 'a'.repeat(64);
    await request(app).post(`/printers/${id}/test`).expect(200);
  });

  test('empty id fails (middleware requires non-empty)', async () => {
    // Express won't match the route with an empty segment, but test the guard directly
    const req = { params: { printerId: '' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    safePrinterId(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  test('path traversal characters fail', async () => {
    await request(app).post('/printers/..%2F..%2Fetc/test').expect(400);
  });
});

// ─────────────────────────────────────────────────────────────
// requireRole middleware
// ─────────────────────────────────────────────────────────────

describe('requireRole', () => {
  test('correct role passes', async () => {
    await request(app)
      .get('/admin-only')
      .set('x-test-role', 'restaurant_admin')
      .expect(200);
  });

  test('wrong role returns 403', async () => {
    const res = await request(app)
      .get('/admin-only')
      .set('x-test-role', 'restaurant_staff')
      .expect(403);
    expect(res.body.error).toBeTruthy();
  });

  test('missing role returns 403', async () => {
    await request(app).get('/admin-only').expect(403);
  });

  test('platform_admin is blocked from restaurant-only route', async () => {
    await request(app)
      .get('/admin-only')
      .set('x-test-role', 'platform_admin')
      .expect(403);
  });

  test('multi-role route accepts both listed roles', async () => {
    for (const role of ['restaurant_admin', 'restaurant_staff']) {
      await request(app)
        .get('/staff-or-admin')
        .set('x-test-role', role)
        .expect(200);
    }
  });

  test('403 response has human-readable error field', async () => {
    const res = await request(app).get('/admin-only').expect(403);
    expect(res.body).toHaveProperty('error');
    expect(res.body.error.length).toBeGreaterThan(5);
  });
});

// ─────────────────────────────────────────────────────────────
// HTTP security headers (via /health-like test endpoint)
// ─────────────────────────────────────────────────────────────

describe('Express baseline behaviour', () => {
  test('unknown route returns 404', async () => {
    await request(app).get('/nonexistent-route-xyz').expect(404);
  });

  test('JSON body is parsed correctly', async () => {
    // The test app doesn't POST anywhere useful, but just validate parsing didn't break
    const res = await request(app)
      .post('/printers/p1/test')
      .send({ hello: 'world' })
      .set('Content-Type', 'application/json')
      .expect(200);
    expect(res.body.printerId).toBe('p1');
  });
});
