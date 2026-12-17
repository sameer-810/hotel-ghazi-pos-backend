const B = require('../lib/autoBackup');

describe('auto backup', () => {
  test('india date rolls over at midnight IST, not UTC', () => {
    expect(B.indiaDate(new Date('2026-12-16T18:29:00Z'))).toBe('2026-12-16');
    expect(B.indiaDate(new Date('2026-12-16T18:31:00Z'))).toBe('2026-12-17');
  });

  test('backup file matches the app format and leaves out staff', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const b = B.buildBackup({ id: 'r1', name: 'Al Gazi & Sons' }, { orders: [{ id: 1 }, { id: 2 }], menu: [], staff: [{ id: 's' }] }, now);
    const parsed = JSON.parse(b.json);
    expect(parsed).toMatchObject({ app: 'al-gazi-pos', kind: 'backup', version: 1, owner: 'r1', orderCount: 2 });
    expect(parsed.data.staff).toBeUndefined();
    expect(Array.isArray(parsed.data.orders)).toBe(true);
    expect(b.filename).toBe('AlGazi-Backup-Al-Gazi-Sons-2026-12-16.json');
    expect(b.bytes).toBeGreaterThan(0);
  });

  test('backup works when the data has no orders yet', () => {
    const b = B.buildBackup({ id: 'r1', name: 'X' }, null);
    expect(JSON.parse(b.json).data).toEqual({});
    expect(b.orderCount).toBe(0);
  });

  test('email subject and body', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const b = B.buildBackup({ id: 'r1', name: 'Shop' }, { orders: [] }, now);
    const m = B.backupEmail({ name: 'Shop' }, b, now);
    expect(m.subject).toBe('Al-Gazi POS backup – Shop – 2026-12-16');
    expect(m.text).toContain(b.filename);
  });

  test('isEmail', () => {
    expect(B.isEmail('name@gmail.com')).toBe(true);
    expect(B.isEmail('bad')).toBe(false);
    expect(B.isEmail('')).toBe(false);
  });
});

describe('backupHealth', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  test('nothing when the server sender is not set up', () => {
    expect(B.backupHealth({}, false, now)).toBeNull();
  });
  test('asks for an email when none is set', () => {
    expect(B.backupHealth({}, true, now).ok).toBe(false);
  });
  test('ok when sent recently, warning when failing for 2+ days', () => {
    expect(B.backupHealth({ backupEmail: 'a@b.co', lastAutoBackupAt: new Date('2026-12-16T20:00:00Z'), lastAutoBackupError: 'x' }, true, now).ok).toBe(true);
    const h = B.backupHealth({ backupEmail: 'a@b.co', lastAutoBackupAt: new Date('2026-12-10T20:00:00Z'), lastAutoBackupError: 'auth failed' }, true, now);
    expect(h.ok).toBe(false);
    expect(h.message).toMatch(/not been sent since/);
  });
});
