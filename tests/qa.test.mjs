import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const E = require('../engine.js');

const NOW = new Date('2026-12-26T14:00:00Z');
const WIN_START = '2026-12-01T00:00:00Z';
const WIN_END = '2027-01-31T23:59:59Z';

test('createCleanState starts completely blank with zero mock data, colors, or example rates', () => {
  const s = E.createCleanState(NOW);
  assert.equal(s.events.length, 0);
  assert.equal(s.changeLog.length, 0);
  assert.equal(s.settings.studentRates.length, 0);
  assert.equal(Object.keys(s.settings.personalClassColors).length, 0);
  assert.equal(s.settings.employerHourlyRate, 0);
  assert.equal(s.settings.defaultPrivateRate, 0);
});

test('migrateAndSanitizeState strips legacy sample data and untouched example colors/rates while preserving user customizations', () => {
  const legacyV2 = {
    schemaVersion: 2,
    ui: { tab: 'overview' },
    settings: {
      employerHourlyRate: 135,
      defaultPrivateRate: 180,
      googleClientId: 'my-client-id.apps.googleusercontent.com',
      personalGoogleCalendarId: 'primary',
      personalClassColors: {
        '2': { enabled: true, label: '1-on-1 Math', rate: 180 }, // untouched example -> stripped
        '7': { enabled: true, label: '5-Unit Bagrut Prep', rate: 220 }, // untouched v1 example -> stripped
        '3': { enabled: true, label: 'Small Group (2-3)', rate: 260 }, // untouched v1 example -> stripped
        'default': { enabled: true, label: 'My Real Classes', rate: 190 } // user customized -> preserved!
      },
      studentRates: [{ id: 'sr-custom', studentName: 'Real Student', rate: 210 }]
    },
    events: [],
    changeLog: []
  };

  const clean = E.migrateAndSanitizeState(legacyV2, NOW);
  assert.equal(clean.schemaVersion, 6);
  assert.equal(clean.settings.employerHourlyRate, 0);
  assert.equal(clean.settings.defaultPrivateRate, 0);
  assert.equal(clean.settings.googleClientId, 'my-client-id.apps.googleusercontent.com');
  assert.equal(clean.settings.personalGoogleCalendarId, 'primary');
  assert.deepEqual(Object.keys(clean.settings.personalClassColors), ['default']);
  assert.equal(clean.settings.personalClassColors['default'].rate, 190);
  assert.equal(clean.settings.studentRates.length, 1);
});

test('Google Calendar sync filters personal calendar by colorId and tracks employer calendar at fixed rate', () => {
  const state = E.createCleanState(NOW);
  state.settings.employerHourlyRate = 140;
  state.settings.personalClassColors = {
    '2': { enabled: true, label: 'Private', rate: 180 },
    '7': { enabled: true, label: 'Advanced', rate: 220 }
  };
  state.settings.studentRates.push({ id: 'sr-a', studentName: 'Roni', rate: 200 });

  const personalItems = [
    { id: 'p1', summary: 'Roni — Algebra', colorId: '2', start: { dateTime: '2026-12-22T15:00:00Z' }, end: { dateTime: '2026-12-22T16:30:00Z' } }, // 90m @ ₪200/hr override = ₪300
    { id: 'p2', summary: 'Gal — Bagrut Prep', colorId: '7', start: { dateTime: '2026-12-27T15:00:00Z' }, end: { dateTime: '2026-12-27T16:00:00Z' } }, // 60m @ ₪220/hr = ₪220
    { id: 'p3', summary: 'Dentist', start: { dateTime: '2026-12-27T09:00:00Z' }, end: { dateTime: '2026-12-27T10:00:00Z' } }, // default color -> ignored
    { id: 'p4', summary: 'Gym', colorId: '5', start: { dateTime: '2026-12-27T07:00:00Z' }, end: { dateTime: '2026-12-27T08:00:00Z' } }, // Banana -> ignored
    { id: 'p5', summary: 'Holiday', start: { date: '2026-12-25' }, end: { date: '2026-12-26' } } // all-day -> skipped
  ];

  const r1 = E.reconcileGoogleCalendarSync(state, 'personal', personalItems, WIN_START, WIN_END, NOW);
  assert.equal(r1.addedTracked, 2);
  assert.equal(r1.ignoredPersonal, 2);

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
  assert.equal(metrics.earnedILS, 405);
  assert.equal(metrics.unpaidILS, 405);
  assert.equal(metrics.projectedILS, 220);
  assert.equal(metrics.lostILS, 0);
});

test('Google Calendar sync detects moved/rescheduled class, duration changes, deletions, and restorations while preserving payments', () => {
  const state = E.createCleanState(NOW);
  state.settings.personalClassColors = { '2': { enabled: true, label: 'Private', rate: 180 } };

  E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-28T15:00:00Z' }, end: { dateTime: '2026-12-28T16:00:00Z' } },
    { id: 'm2', summary: 'Eli — Geometry', colorId: '2', start: { dateTime: '2026-12-29T15:00:00Z' }, end: { dateTime: '2026-12-29T16:00:00Z' } }
  ], WIN_START, WIN_END, NOW);

  const m1 = state.events.find((e) => e.id === 'gcal:personal:m1');
  m1.paymentStatus = 'paid';
  m1.paymentMethod = 'Bit';

  const diff2 = E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-30T17:00:00Z' }, end: { dateTime: '2026-12-30T18:30:00Z' } }
  ], WIN_START, WIN_END, NOW);

  assert.equal(diff2.movedCount, 1);
  assert.equal(diff2.canceledCount, 1);
  assert.equal(m1.paymentStatus, 'paid');
  assert.equal(m1.durationMin, 90);

  const m2 = state.events.find((e) => e.id === 'gcal:personal:m2');
  assert.equal(m2.status, 'canceled');
  assert.equal(m2.paymentStatus, 'waived');

  let metrics = E.computeMetrics(E.filterTrackedClasses(state, NOW), state.settings, NOW.getTime());
  assert.equal(metrics.projectedILS, 270);
  assert.equal(metrics.lostILS, 180);

  const diff3 = E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'm1', summary: 'Dana — Calculus', colorId: '2', start: { dateTime: '2026-12-30T17:00:00Z' }, end: { dateTime: '2026-12-30T18:30:00Z' } },
    { id: 'm2', summary: 'Eli — Geometry', colorId: '2', start: { dateTime: '2026-12-29T15:00:00Z' }, end: { dateTime: '2026-12-29T16:00:00Z' } }
  ], WIN_START, WIN_END, NOW);

  assert.equal(diff3.restoredCount, 1);
  assert.equal(m2.status, 'active');
  assert.equal(m2.paymentStatus, 'unpaid');
});

test('settleGroupPaymentsInState respects active period filter and settles only matching unpaid completed classes', () => {
  const state = E.createCleanState(NOW);
  state.ui.period = 'week';
  state.settings.personalClassColors = { '2': { enabled: true, label: 'Math', rate: 180 } };
  state.settings.employerHourlyRate = 135;

  state.events = [
    { id: '1', source: 'local', calendar: 'personal', colorId: '2', student: 'Omer', title: 'Omer', date: '2026-12-22', startTime: '16:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null },
    { id: '2', source: 'local', calendar: 'personal', colorId: '2', student: 'Omer', title: 'Omer', date: '2026-12-10', startTime: '16:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null },
    { id: '3', source: 'local', calendar: 'employer', colorId: '9', student: 'Center Student', title: 'Center Student', date: '2026-12-24', startTime: '14:00', durationMin: 60, status: 'active', movedHistory: [], paymentStatus: 'unpaid', paymentMethod: '', paidAt: null }
  ];

  const res = E.settleGroupPaymentsInState(state, 'Omer', 'Bit', NOW);
  assert.equal(res.count, 1);
  assert.equal(res.totalILS, 180);
  assert.equal(state.events[1].paymentStatus, 'unpaid');

  const empRes = E.settleGroupPaymentsInState(state, '__employer__', 'Employer Payout', NOW);
  assert.equal(empRes.count, 1);
  assert.equal(empRes.totalILS, 135);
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
  assert.equal(E.filterTrackedClasses(state, NOW).length, 0);

  state.settings.personalClassColors['default'] = { enabled: true, label: '', rate: 190 };
  state.settings.personalClassColors['11'] = { enabled: true, label: '', rate: 250 };

  const tracked = E.filterTrackedClasses(state, NOW);
  assert.equal(tracked.length, 2);
  const metrics = E.computeMetrics(tracked, state.settings, NOW.getTime());
  assert.equal(metrics.projectedILS, 440);
});

test('Separates two calendars with two different default colors (blueish personal vs brown third-party) and external organizer invites', () => {
  const state = E.createCleanState(NOW);
  state.settings.calendarConfigs = {
    'cal-blue': { id: 'cal-blue', summary: 'My Calendar', backgroundColor: '#039BE5', primary: true, mode: 'personal', hourlyRate: 0 },
    'cal-brown': { id: 'cal-brown', summary: 'Partner Math Center', backgroundColor: '#795548', primary: false, mode: 'employer', hourlyRate: 145 }
  };
  state.settings.personalClassColors['default'] = { enabled: true, label: 'Private', rate: 200 };
  state.settings.organizerRates['boss@partner.org'] = { enabled: true, label: 'Partner Invite', rate: 145, asEmployer: true };

  // Sync blueish personal calendar: 1 own default-color class + 1 external invite from boss@partner.org
  E.reconcileGoogleCalendarSync(state, 'personal', [
    { id: 'b1', summary: 'Noa — Calculus', organizer: { email: 'kfir141@gmail.com', self: true }, start: { dateTime: '2026-12-28T15:00:00Z' }, end: { dateTime: '2026-12-28T16:00:00Z' } },
    { id: 'b2', summary: 'Invited Class', organizer: { email: 'boss@partner.org', self: false }, start: { dateTime: '2026-12-28T17:00:00Z' }, end: { dateTime: '2026-12-28T18:00:00Z' } }
  ], WIN_START, WIN_END, NOW, { calendarId: 'cal-blue', summary: 'My Calendar', backgroundColor: '#039BE5' });

  // Sync brown third-party calendar: 1 uncolored (default-color) class
  E.reconcileGoogleCalendarSync(state, 'employer', [
    { id: 'br1', summary: 'Center Student', start: { dateTime: '2026-12-29T14:00:00Z' }, end: { dateTime: '2026-12-29T15:00:00Z' } }
  ], WIN_START, WIN_END, NOW, { calendarId: 'cal-brown', summary: 'Partner Math Center', backgroundColor: '#795548' });

  const tracked = E.filterTrackedClasses(state, NOW);
  assert.equal(tracked.length, 3);

  const ownEv = state.events.find((e) => e.id === 'gcal:cal-blue:b1');
  const invEv = state.events.find((e) => e.id === 'gcal:cal-blue:b2');
  const brownEv = state.events.find((e) => e.id === 'gcal:cal-brown:br1');

  assert.equal(E.getColorMeta(ownEv.colorId, state.settings, ownEv).hex, '#039BE5');
  assert.equal(E.getColorMeta(brownEv.colorId, state.settings, brownEv).hex, '#795548');
  assert.equal(E.getEffectiveCalendarRole(ownEv, state.settings), 'personal');
  assert.equal(E.getEffectiveCalendarRole(invEv, state.settings), 'employer');
  assert.equal(E.getEffectiveCalendarRole(brownEv, state.settings), 'employer');

  const metrics = E.computeMetrics(tracked, state.settings, NOW.getTime());
  assert.equal(metrics.byCalendar.personal.projected, 200);
  assert.equal(metrics.byCalendar.employer.projected, 290); // 145 + 145
});

