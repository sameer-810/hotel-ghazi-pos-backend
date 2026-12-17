const S = require('../lib/subscription');

const now = new Date('2026-12-16T10:00:00Z');

describe('subscriptionOf', () => {
  test('restaurants without a plan are on the full plan and never locked', () => {
    expect(S.subscriptionOf({}, now)).toEqual({ plan: 'full', trialEndsAt: null, endsAt: null, locked: false, daysLeft: null, message: '' });
    expect(S.subscriptionOf({ plan: 'full' }, now).locked).toBe(false);
  });

  test('an active trial shows the days left', () => {
    const r = { plan: 'trial', trialEndsAt: new Date(now.getTime() + 3.5 * S.DAY) };
    expect(S.subscriptionOf(r, now)).toMatchObject({ plan: 'trial', locked: false, daysLeft: 4 });
  });

  test('a trial past its end date is locked', () => {
    const r = { plan: 'trial', trialEndsAt: new Date(now.getTime() - 1000) };
    expect(S.subscriptionOf(r, now)).toMatchObject({ locked: true, daysLeft: 0 });
  });

  test('a trial with no or a broken end date is locked', () => {
    expect(S.subscriptionOf({ plan: 'trial' }, now).locked).toBe(true);
    expect(S.subscriptionOf({ plan: 'trial', trialEndsAt: 'nonsense' }, now).locked).toBe(true);
  });
});

describe('days', () => {
  test('new restaurants default to a 4-day trial; 0 means full plan', () => {
    expect(S.trialDaysForNew(undefined)).toBe(4);
    expect(S.trialDaysForNew('')).toBe(4);
    expect(S.trialDaysForNew(0)).toBe(0);
    expect(S.trialDaysForNew('7')).toBe(7);
    expect(S.trialDaysForNew(-1)).toBeNull();
    expect(S.trialDaysForNew(2.5)).toBeNull();
  });

  test('paid subscription locks at its end date with a renew message', () => {
    const p = S.paidFields(30, now);
    expect(p.plan).toBe('paid');
    expect(S.subscriptionOf(p, now)).toMatchObject({ plan: 'paid', locked: false, daysLeft: 30 });
    const ended = S.subscriptionOf(p, new Date(now.getTime() + 31 * S.DAY));
    expect(ended.locked).toBe(true);
    expect(ended.message).toMatch(/subscription has ended/);
  });

  test('blocked locks at once; unknown plans count as lifetime', () => {
    expect(S.subscriptionOf({ plan: 'blocked' }, now)).toMatchObject({ locked: true, message: expect.stringMatching(/paused/) });
    expect(S.subscriptionOf({ plan: 'weird' }, now).locked).toBe(false);
    expect(S.extendFrom({ plan: 'blocked', trialEndsAt: new Date(now.getTime() + 9 * S.DAY) }, now)).toBe(now);
  });

  test('trialFields sets the end date', () => {
    expect(S.trialFields(4, now)).toEqual({ plan: 'trial', trialEndsAt: new Date(now.getTime() + 4 * S.DAY) });
  });

  test('extensions add to the later of now and the current end', () => {
    const future = new Date(now.getTime() + 2 * S.DAY);
    expect(S.extendFrom({ trialEndsAt: future }, now)).toEqual(future);
    expect(S.extendFrom({ trialEndsAt: new Date(now.getTime() - S.DAY) }, now)).toEqual(now);
    expect(S.extendFrom({}, now)).toEqual(now);
  });
});

describe('activation codes', () => {
  test('codes look like XXXXX-XXXXX without confusing characters', () => {
    for (let i = 0; i < 50; i++) expect(S.newActivationCode()).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  });

  test('a code matches its hash regardless of case, spaces and dashes', () => {
    const code = S.newActivationCode();
    const hash = S.hashCode(code);
    expect(S.codeMatches(code, hash)).toBe(true);
    expect(S.codeMatches(code.toLowerCase().replace('-', ' '), hash)).toBe(true);
    expect(S.codeMatches(S.newActivationCode(), hash)).toBe(false);
    expect(S.codeMatches('', hash)).toBe(false);
    expect(S.codeMatches(code, '')).toBe(false);
  });
});
