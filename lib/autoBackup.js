'use strict';
/**
 * Automatic daily backup by email. The server builds the same backup file the app and website make
 * (so it restores on both), and emails it to the restaurant's backup Gmail address.
 * A free scheduler (e.g. cron-job.org) calls /api/cron/daily-backup once a night.
 */

const APP_ID = 'al-gazi-pos';

/** Date as YYYY-MM-DD in India time, so "today" matches the restaurant's day. */
function indiaDate(d = new Date()) {
  return new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

const fileSafe = (s) => String(s || '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'Restaurant';

/** The backup file: identical in shape to the one made by the app (mobile/src/pos/backup.ts). */
function buildBackup(restaurant, data, now = new Date()) {
  const d = { ...(data || {}) };
  delete d.staff; // staff accounts live on the server, not in backups
  const orders = Array.isArray(d.orders) ? d.orders : [];
  const name = restaurant.name || 'Restaurant';
  const json = JSON.stringify({
    app: APP_ID,
    kind: 'backup',
    version: 1,
    restaurant: name,
    owner: restaurant.id,
    exportedAt: now.toISOString(),
    orderCount: orders.length,
    automatic: true,
    data: d,
  });
  return {
    json,
    filename: `AlGazi-Backup-${fileSafe(name)}-${indiaDate(now)}.json`,
    orderCount: orders.length,
    bytes: Buffer.byteLength(json, 'utf8'),
  };
}

function backupEmail(restaurant, backup, now = new Date()) {
  const name = restaurant.name || 'Restaurant';
  const when = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const sizeMb = (backup.bytes / (1024 * 1024)).toFixed(2);
  return {
    subject: `Al-Gazi POS backup – ${name} – ${indiaDate(now)}`,
    text:
      `Automatic daily backup of ${name}, made on ${when} (${backup.orderCount} orders, ${sizeMb} MB).\n\n` +
      `Attached file: ${backup.filename}\n` +
      `It contains all your data up to now: every order, the menu, stock, expenses and settings.\n\n` +
      `To restore: open this email on the device, download the attachment, then open Backup → Restore ` +
      `on the website, or tap the attachment and open it with Al-Gazi POS on a phone. Always use the newest backup.\n\n` +
      `Keep these emails; do not delete them.`,
  };
}

const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim()) && String(s).length <= 254;

/**
 * A warning for the owner when the nightly backup email is off or failing, so they can fix it themselves
 * (nobody looks after the server). null = nothing to show. The server's own sender not being set up is not
 * something the owner can fix, so it shows nothing.
 */
function backupHealth(r, serverReady, now = new Date()) {
  if (!serverReady || !r) return null;
  if (!r.backupEmail) {
    return { ok: false, message: 'Automatic backup email is off. Open Backup and add a Gmail address so your bills are saved every night.' };
  }
  const last = r.lastAutoBackupAt ? new Date(r.lastAutoBackupAt) : null;
  const fresh = last && Number.isFinite(last.getTime()) && now.getTime() - last.getTime() < 2 * 24 * 60 * 60 * 1000;
  if (fresh || !r.lastAutoBackupError) return { ok: true, message: '' };
  const since = last ? ` since ${last.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })}` : '';
  return { ok: false, message: `The nightly backup email has not been sent${since}. Open Backup, check the Gmail address and tap "Send a backup now".` };
}

module.exports = { APP_ID, indiaDate, buildBackup, backupEmail, isEmail, backupHealth };
