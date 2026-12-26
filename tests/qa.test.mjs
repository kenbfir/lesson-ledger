import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../engine.js');

const NOW = new Date('2026-12-26T14:00:00Z');
const WIN_START = '2026-12-01T00:00:00Z';
const WIN_END = '2027-01-31T23:59:59Z';

test('createCleanState starts completely empty with zero mock data', () => {
  const s = E.createCleanState(NOW);
  assert.equal(s.events.length, 0);
  assert.equal(s.changeLog.length, 0);
  assert.equal(s.settings.studentRates.length, 0);
  assert.equal(s.settings.employerHourlyRate, 135);
});

test('migrateAndSanitizeState strips legacy v1 sample data while preserving user settings', () => {
  const legacyV1 = {
    ui: { tab: 'overview', isSampleData: true },
    settings: {
      employerHourlyRate: 150,
      googleClientId: 'my-client-id.apps.googleusercontent.com',
      studentRates: [
        { id: 'sr-1', studentName: 'Noa Levi', rate: 200 },
        { id: 'sr-custom', studentName: 'Real Student', rate: 210 }
      ]
    },
    events: [{ id: 'ev-101', title: 'Noa Levi — Calculus' }],
    changeLog: [{ id: 'ch-1', student: 'Shira B.' }]
  };

  const clean = E.migrateAndSanitizeState(legacyV1, NOW);
  assert.equal(clean.events.length, 0);
  assert.equal(clean.changeLog.length, 0);
  assert.equal(clean.settings.employerHourlyRate, 150);
  assert.equal(clean.settings.googleClientId, 'my-client-id.apps.googleusercontent.com');
  assert.equal(clean.settings.studentRates.length, 1);
  assert.equal(clean.settings.studentRates[0].studentName, 'Real Student');
});

test('Google Calendar sync filters personal calendar by colorId and tracks employer calendar at fixed rate', () => {
  const state = E.createCleanState(NOW);
  state.settings.employerHourlyRate = 140;
  state.settings.studentRates.push({ id: 'sr-a', studentName: 'Roni', rate: 200 });

  // Sync Personal Calendar: 2 math classes (Sage='2', Peacock='7'), 1 uncolored personal event, 1 Banana='5' personal event, 1 all-day holiday
  const personalItems = [
    { id: 'p1', summary: 'Roni — Algebra', colorId: '2', start: { dateTime: '2026-12-22T15:00:00Z' }, end: { dateTime: '2026-12-22T16:30:00Z' } }, // 90m @ ₪200/hr override = ₪300
    { id: 'p2', summary: 'Gal — Bagrut Prep', colorId: '7', start: { dateTime: '2026-12-27T15:00:00Z' }, end: { dateTime: '2026-12-27T16:00:00Z' } }, // 60m @ ₪220/hr Peacock = ₪220
    { id: 'p3', summary: 'Dentist', start: { dateTime: '2026-12-27T09:00:00Z' }, end: { dateTime: '2026-12-27T10:00:00Z' } }, // no colorId -> ignored
    { id: 'p4', summary: 'Gym', colorId: '5', start: { dateTime: '2026-12-27T07:00:00Z' }, end: { dateTime: '2026-12-27T08:00:00Z' } }, // Banana -> ignored
    { id: 'p5', summary: 'Hanukkah', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } } // all-day -> skipped
  ];

  const r1 = E.reconcileGoogleCalendarSync(state, 'personal', personalItems, WIN_START, WIN_END, NOW);
  assert.equal(r1.addedTracked, 2);
  assert.equal(r1.ignoredPersonal, 2);
  assert.equal(r1.movedCount, 0);
  assert.equal(r1.canceledCount, 0);

  // Sync Third-Party Employer Calendar: 1 past 45-min class @ ₪140/hr = ₪105
  const employerItems = [
    { id: 'e1', summary: 'Student Center A', start: { dateTime: '2026-12-23T13:00:00Z' }, end: { dateTime: '2026-12-23T13:45:00Z' } }
  ];
  const r2 = E.reconcileGoogleCalendarSync(state, 'employer', employerItems, WIN_START, WIN_END, NOW);
  assert.equal(r2.addedTracked, 1);

  const tracked = E.filterTrackedClasses(state, NOW);
  const ignored = E.filterIgnoredPersonalEvents(state, NOW);
  assert.equal(tracked.length, 3);
  assert.equal(ignored.length, 2);

  const metrics = E.computeMetrics(tracked, state.settings, NOW.getTime());
  assert.equal(metrics.earnedILS, 405); // 300 + 105
  assert.equal(metrics.unpaidILS, 405);
  assert.equal(metrics.projectedILS, 220);
  assert.equal(metrics.lostILS, 0);
});

test('Google Calendar sync detects moved/rescheduled class, duration changes, deletions, and restorations while preserving payments', () => {
  const state = E.createCleanState(NOW);

  // Initial sync: 2 upcoming classes on Personal calendar
  E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-28T15:00:00Z' }, end: { dateTime: '2026-12-28T16:00:00Z' } }, // 60m @ 180 = ₪180
    { id: 'm2', summary: 'Eli — Geometry', colorId: '2', start: { dateTime: '2026-12-29T15:00:00Z' }, end: { dateTime: '2026-12-29T16:00:00Z' } }   // 60m @ 180 = ₪180
  ], WIN_START, WIN_END, NOW);

  // Mark m1 as pre-paid via Bit
  const m1 = state.events.find((e) => e.id === 'gcal:personal:m1');
  m1.paymentStatus = 'paid';
  m1.paymentMethod = 'Bit';

  // Second sync:
  // - m1 moved to Dec 30 and lengthened to 90 min (+₪90)
  // - m2 deleted from Google Calendar (missing from response -> logged as canceled, -₪180 lost)
  const diff2 = E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-30T17:00:00Z' }, end: { dateTime: '2026-12-30T18:30:00Z' } }
  ], WIN_START, WIN_END, NOW);

  assert.equal(diff2.movedCount, 1);
  assert.equal(diff2.canceledCount, 1);
  assert.equal(m1.paymentStatus, 'paid'); // payment preserved across sync!
  assert.equal(m1.paymentMethod, 'Bit');
  assert.equal(m1.durationMin, 90);
  assert.equal(m1.movedHistory.length, 1);

  const m2 = state.events.find((e) => e.id === 'gcal:personal:m2');
  assert.equal(m2.status, 'canceled');
  assert.equal(m2.paymentStatus, 'waived');

  let metrics = E.computeMetrics(E.filterTrackedClasses(state, NOW), state.settings, NOW.getTime());
  assert.equal(metrics.projectedILS, 270); // 90m @ 180/hr
  assert.equal(metrics.lostILS, 180);
  assert.equal(metrics.canceledCount, 1);
  assert.equal(metrics.rescheduledCount, 1);

  // Third sync: m2 reappears -> restored automatically
  const diff3 = E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-30T17:00:00Z' }, end: { dateTime: '2026-12-30T18:30:00Z' } },
    { id: 'm2', summary: 'Eli — Geometry', colorId: '2', start: { dateTime: '2026-12-29T15:00:00Z' }, end: { dateTime: '2026-12-29T16:00:00Z' } }
  ], WIN_START, WIN_END, NOW);

  assert.equal(diff3.restoredCount, 1);
  assert.equal(m2.status, 'active');
  assert.equal(m2.paymentStatus, 'unpaid');

  metrics = E.computeMetrics(E.filterTrackedClasses(state, NOW), state.settings, NOW.getTime());
  assert.equal(metrics.lostILS, 0);
  assert.equal(metrics.projectedILS, 450);
});

test('settleGroupPaymentsInState respects active period filter and settles only matching unpaid completed classes', () => {
  const state = E.createCleanState(NOW);
  state.ui.period = 'week'; // Week of Sun Dec 20 - Sat Dec 26, 2026

  state.events = [
    // Inside This Week (Dec 22) - completed & unpaid
    { id: '1', source: 'local', calendar: 'personal', colorId: '2', student: 'Omer', title: 'Omer', date: '2026-12-22', startTime: '16:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null },
    // Outside This Week (Dec 10) - completed & unpaid (must NOT be settled when period='week'!)
    { id: '2', source: 'local', calendar: 'personal', colorId: '2', student: 'Omer', title: 'Omer', date: '2026-12-10', startTime: '16:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null },
    // Inside This Week (Dec 24) - employer completed & unpaid
    { id: '3', source: 'local', calendar: 'employer', colorId: '9', student: 'Center Student', title: 'Center Student', date: '2026-12-24', startTime: '14:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null }
  ];

  const res = E.settleGroupPaymentsInState(state, 'Omer', 'Bit', NOW);
  assert.equal(res.count, 1);
  assert.equal(res.totalILS, 180);
  assert.equal(state.events[0].paymentStatus, 'paid');
  assert.equal(state.events[0].paymentMethod, 'Bit');
  assert.equal(state.events[1].paymentStatus, 'unpaid'); // untouched outside period
  assert.equal(state.events[2].paymentStatus, 'unpaid'); // untouched employer class

  const empRes = E.settleGroupPaymentsInState(state, '__employer__', 'Employer Payout', NOW);
  assert.equal(empRes.count, 1);
  assert.equal(empRes.totalILS, 135);
  assert.equal(state.events[2].paymentStatus, 'paid');
});

test('GCAL_COLORS includes Calendar Default plus all 11 official Google Calendar event colors and supports toggling Calendar Default', () => {
  const ids = E.GCAL_COLORS.map((c) => c.id);
  assert.equal(ids.length, 12);
  assert.ok(ids.includes('default'));
  for (let i = 1; i <= 11; i++) {
    assert.ok(ids.includes(String(i)), `Missing Google Calendar colorId ${i}`);
  }

  const state = E.createCleanState(NOW);
  E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'def1', summary: 'Math — Noa', start: { dateTime: '2026-12-27T15:00:00Z' }, end: { dateTime: '2026-12-27T16:00:00Z' } },
    { id: 'tom1', summary: 'Math — Group', colorId: '11', start: { dateTime: '2026-12-28T15:00:00Z' }, end: { dateTime: '2026-12-28T16:00:00Z' } }
  ], WIN_START, WIN_END, NOW);

  const defEv = state.events.find((e) => e.id === 'gcal:personal:def1');
  assert.equal(defEv.colorId, 'default');
  // By default 'default' and '11' (Tomato) are unchecked (ignored)
  assert.equal(E.filterTrackedClasses(state, NOW).length, 0);

  // Enable Calendar Default (₪190/hr) and Tomato (₪250/hr) -> both immediately become tracked without re-syncing!
  state.settings.personalClassColors['default'] = { enabled: true, label: 'Default Color Class', rate: 190 };
  state.settings.personalClassColors['11'] = { enabled: true, label: 'Tomato Class', rate: 250 };

  const tracked = E.filterTrackedClasses(state, NOW);
  assert.equal(tracked.length, 2);
  const metrics = E.computeMetrics(tracked, state.settings, NOW.getTime());
  assert.equal(metrics.projectedILS, 440);
});

