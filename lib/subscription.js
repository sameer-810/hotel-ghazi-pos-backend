'use strict';
/**
 * Trial and subscription rules for restaurant accounts.
 *
 * plan:
 *   'trial'   free trial, ends at trialEndsAt
 *   'paid'    paid subscription for a number of days, ends at trialEndsAt (field name kept for old records)
 *   'full'    lifetime, never ends. Restaurants created before trials existed have no plan and count as 'full',
 *             so existing customers are never locked by this change.
 *   'blocked' locked by the platform admin straight away
 * The app and website lock when the end date passes (or when blocked). Only the platform admin can unlock: by
 * giving days or lifetime directly, or with a one-time activation code the owner types on the lock screen.
 */
const crypto = require('crypto');

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_TRIAL_DAYS = 4;
const MAX_DAYS = 3650;
// No 0/O or 1/I/L, so a code read out over the phone is not mistyped.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const PLANS = ['trial', 'paid', 'full', 'blocked'];

const MESSAGES = {
  trial: 'Your free trial has ended. Contact us to buy a subscription and continue using the app.',
  paid: 'Your subscription has ended. Contact us to renew it and continue using the app.',
  blocked: 'This account has been paused. Contact us to continue using the app.',
};

function subscriptionOf(r, now = new Date()) {
  const plan = r && PLANS.includes(r.plan) ? r.plan : 'full';
  if (plan === 'full') return { plan, trialEndsAt: null, endsAt: null, locked: false, daysLeft: null, message: '' };
  if (plan === 'blocked') return { plan, trialEndsAt: null, endsAt: null, locked: true, daysLeft: 0, message: MESSAGES.blocked };
  const end = r.trialEndsAt ? new Date(r.trialEndsAt) : null;
  const ok = end && Number.isFinite(end.getTime());
  const ms = ok ? end.getTime() - now.getTime() : -1;
  return {
    plan,
    trialEndsAt: ok ? end.toISOString() : null,
    endsAt: ok ? end.toISOString() : null,
    locked: ms <= 0,
    daysLeft: ms <= 0 ? 0 : Math.ceil(ms / DAY),
    message: ms <= 0 ? MESSAGES[plan] : '',
  };
}

/** Whole days, 1..MAX_DAYS; anything else is null. */
function validDays(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : null;
}

/** Trial days for a new restaurant: 0 means start on the full plan. */
function trialDaysForNew(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_TRIAL_DAYS;
  const n = Number(v);
  if (n === 0) return 0;
  return validDays(n);
}

/** Fields to $set when a trial of `days` starts (or is extended) from `from`. */
function trialFields(days, from = new Date()) {
  return { plan: 'trial', trialEndsAt: new Date(from.getTime() + days * DAY) };
}

/** Fields to $set for a paid subscription of `days` from `from`. */
function paidFields(days, from = new Date()) {
  return { plan: 'paid', trialEndsAt: new Date(from.getTime() + days * DAY) };
}

/** Days are added to whichever is later: now, or the current end date (not for a blocked account). */
function extendFrom(r, now = new Date()) {
  if (!r || r.plan === 'blocked') return now;
  const end = r.trialEndsAt ? new Date(r.trialEndsAt) : null;
  return end && end.getTime() > now.getTime() ? end : now;
}

function newActivationCode() {
  const bytes = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** Codes are compared case-insensitively and without spaces or dashes. */
function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashCode(code) {
  return crypto.createHash('sha256').update('al-gazi-activation:' + normalizeCode(code)).digest('hex');
}

function codeMatches(code, hash) {
  if (!hash || typeof hash !== 'string' || normalizeCode(code).length !== 10) return false;
  const a = Buffer.from(hashCode(code), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const LOCK_MESSAGE = MESSAGES.trial;

module.exports = {
  DAY,
  DEFAULT_TRIAL_DAYS,
  LOCK_MESSAGE,
  subscriptionOf,
  validDays,
  trialDaysForNew,
  trialFields,
  paidFields,
  extendFrom,
  newActivationCode,
  normalizeCode,
  hashCode,
  codeMatches,
};
