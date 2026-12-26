(function () {
  'use strict';

  // Google Calendar's official 11 event colors
  const GCAL_COLORS = [
    { id: '2',  name: 'Sage',      hex: '#33B679' },
    { id: '7',  name: 'Peacock',   hex: '#039BE5' },
    { id: '3',  name: 'Grape',     hex: '#8E24AA' },
    { id: '9',  name: 'Blueberry', hex: '#3F51B5' },
    { id: '4',  name: 'Flamingo',  hex: '#E67C73' },
    { id: '6',  name: 'Tangerine', hex: '#F4511E' },
    { id: '5',  name: 'Banana',    hex: '#F6BF26' },
    { id: '10', name: 'Basil',     hex: '#0B8043' },
    { id: '1',  name: 'Lavender',  hex: '#7986CB' },
    { id: '11', name: 'Tomato',    hex: '#D50000' },
    { id: '8',  name: 'Graphite',  hex: '#616161' }
  ];

  const PAYMENT_METHODS = ['Bit', 'PayBox', 'Bank Transfer', 'Cash', 'Employer Payout'];
  const STORAGE_KEY = 'lesson_ledger_pwa_v1';
  const THEME_KEY = 'lesson_ledger_theme';
  const GCAL_SCOPES = [
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.events.readonly'
  ];

  // ---- In-Memory Google Calendar OAuth Token (never saved to localStorage) ----
  let gsiTokenClient = null;
  let gsiClientIdBound = '';
  let cachedAccessToken = null;
  let tokenExpiryTime = null;
  let inFlightTokenPromise = null;
  let pendingResolve = null;
  let pendingReject = null;
  let gcalErrorMessage = '';
  let availableGoogleCalendars = [];

  function hasValidAccessToken() {
    return Boolean(cachedAccessToken && tokenExpiryTime && Date.now() < tokenExpiryTime);
  }

  function clearAccessToken() {
    cachedAccessToken = null;
    tokenExpiryTime = null;
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    inFlightTokenPromise = null;
    if (rej) rej(new Error('Google Calendar session cleared.'));
  }

  function initGsiClient(clientId) {
    if (!clientId || typeof window === 'undefined' || !window.google?.accounts?.oauth2) return false;
    if (gsiTokenClient && gsiClientIdBound === clientId) return true;
    gsiTokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: GCAL_SCOPES.join(' '),
      callback: (res) => {
        const [resolve, reject] = [pendingResolve, pendingReject];
        pendingResolve = null;
        pendingReject = null;
        if (res.error) return reject?.(new Error(res.error_description || res.error));
        if (!res.access_token) return reject?.(new Error('No access token returned by Google.'));
        cachedAccessToken = res.access_token;
        tokenExpiryTime = Date.now() + ((res.expires_in || 3599) - 300) * 1000;
        resolve?.(res.access_token);
      },
      error_callback: (err) => {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject?.(new Error(err.message || err.type || 'Google sign-in popup was closed or blocked.'));
      }
    });
    gsiClientIdBound = clientId;
    return true;
  }

  async function requestGoogleToken(interactive = true) {
    if (hasValidAccessToken()) return cachedAccessToken;
    if (!interactive) throw new Error('Not authenticated');
    const clientId = (state.settings.googleClientId || '').trim();
    if (!clientId) throw new Error('Enter your Google OAuth Client ID in Calendars & Rates first.');
    if (!initGsiClient(clientId)) throw new Error('Google Identity Services script is still loading. Try again in a moment.');
    if (inFlightTokenPromise) return inFlightTokenPromise;

    inFlightTokenPromise = new Promise((resolve, reject) => {
      const tid = window.setTimeout(() => {
        if (!pendingReject) return;
        pendingResolve = null;
        pendingReject = null;
        inFlightTokenPromise = null;
        reject(new Error('Google authorization timed out.'));
      }, 60000);
      pendingResolve = (t) => { window.clearTimeout(tid); inFlightTokenPromise = null; resolve(t); };
      pendingReject = (e) => { window.clearTimeout(tid); inFlightTokenPromise = null; reject(e); };
      try {
        gsiTokenClient.requestAccessToken({});
      } catch (err) {
        window.clearTimeout(tid);
        pendingResolve = null;
        pendingReject = null;
        inFlightTokenPromise = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return inFlightTokenPromise;
  }

  async function fetchGoogleApi(url, interactive = true) {
    const token = await requestGoogleToken(interactive);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      clearAccessToken();
      throw new Error('401 Unauthorized: Google Calendar session expired. Please reconnect.');
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Google Calendar API error (${res.status}): ${text || res.statusText}`);
    }
    return res.json();
  }

  async function connectGoogleCalendars() {
    gcalErrorMessage = '';
    try {
      const data = await fetchGoogleApi('https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader', true);
      availableGoogleCalendars = (data.items || []).map((c) => ({
        id: c.id,
        summary: c.summary || c.id,
        primary: Boolean(c.primary),
        backgroundColor: c.backgroundColor || '#3F51B5'
      }));
      if (!state.settings.personalGoogleCalendarId) {
        const primary = availableGoogleCalendars.find((c) => c.primary) || availableGoogleCalendars[0];
        if (primary) state.settings.personalGoogleCalendarId = primary.id;
      }
      if (!state.settings.employerGoogleCalendarId) {
        const secondary = availableGoogleCalendars.find((c) => !c.primary);
        if (secondary) state.settings.employerGoogleCalendarId = secondary.id;
      }
      saveState();
      render();
      showToast('Google Calendar connected', `Found ${availableGoogleCalendars.length} calendars. Tap Sync to pull classes.`, 'success');
    } catch (err) {
      gcalErrorMessage = err.message || String(err);
      render();
      showToast('Google Calendar connection failed', gcalErrorMessage, 'error');
    }
  }

  async function syncFromLiveGoogleCalendars() {
    gcalErrorMessage = '';
    const personalId = state.settings.personalGoogleCalendarId;
    const employerId = state.settings.employerGoogleCalendarId;
    if (!personalId && !employerId) {
      showToast('Select your calendars first', 'Choose your Personal and Third-Party calendars under Calendars & Rates.', 'warning');
      return;
    }

    const now = new Date();
    const timeMin = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString();
    const timeMax = new Date(now.getFullYear(), now.getMonth() + 2, 0, 23, 59, 59).toISOString();

    const targets = [];
    if (personalId) targets.push({ role: 'personal', calId: personalId });
    if (employerId && employerId !== personalId) targets.push({ role: 'employer', calId: employerId });

    try {
      let addedCount = 0;
      let movedCount = 0;
      let canceledCount = 0;

      // Drop demo sample events on first live Google sync
      if (state.ui.isSampleData) {
        state.events = [];
        state.changeLog = [];
        state.ui.isSampleData = false;
      }

      for (const target of targets) {
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(target.calId)}/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`;
        const data = await fetchGoogleApi(url, true);
        const liveItems = (data.items || []).filter((item) => item.start && item.start.dateTime && item.end && item.end.dateTime && item.status !== 'cancelled');
        const seenIds = new Set();

        for (const item of liveItems) {
          const eventId = `gcal:${target.role}:${item.id}`;
          seenIds.add(eventId);
          const startDt = new Date(item.start.dateTime);
          const endDt = new Date(item.end.dateTime);
          const dateStr = toLocalISO(startDt);
          const startTime = `${String(startDt.getHours()).padStart(2, '0')}:${String(startDt.getMinutes()).padStart(2, '0')}`;
          const durationMin = Math.max(15, Math.round((endDt.getTime() - startDt.getTime()) / 60000));
          const title = (item.summary || 'Untitled Class').trim();
          const student = title.split(/\s[—\-–|]\s/)[0].trim() || title;
          const colorId = target.role === 'employer' ? (item.colorId || state.settings.employerColorId) : (item.colorId || '8');

          const existing = state.events.find((e) => e.id === eventId);
          if (!existing) {
            const newEv = {
              id: eventId,
              source: 'gcal',
              calendar: target.role,
              colorId,
              student,
              title,
              date: dateStr,
              startTime,
              durationMin,
              status: 'active',
              movedHistory: [],
              cancelReason: null,
              excludeFromLost: false,
              paymentStatus: 'unpaid',
              paymentMethod: '',
              paidAt: null,
              paymentNote: ''
            };
            state.events.push(newEv);
            if (isTrackedMathClass(newEv)) addedCount++;
          } else {
            // Detect reschedule / duration edit / restore
            const wasCanceled = existing.status === 'canceled';
            const timeChanged = existing.date !== dateStr || existing.startTime !== startTime || existing.durationMin !== durationMin;
            existing.title = title;
            existing.student = student;
            existing.colorId = colorId;
            if (wasCanceled) {
              existing.status = 'active';
              existing.cancelReason = null;
              if (existing.paymentStatus === 'waived') existing.paymentStatus = 'unpaid';
            }
            if (timeChanged && isTrackedMathClass(existing)) {
              const oldDate = existing.date;
              const oldTime = existing.startTime;
              const oldPrice = getClassPrice(existing);
              existing.date = dateStr;
              existing.startTime = startTime;
              existing.durationMin = durationMin;
              existing.movedHistory = existing.movedHistory || [];
              existing.movedHistory.push({ fromDate: oldDate, fromTime: oldTime, toDate: dateStr, toTime: startTime, detectedAt: addDaysISO(0) });
              const diff = getClassPrice(existing) - oldPrice;
              pushChangeLog({
                type: 'rescheduled',
                eventId: existing.id,
                student: existing.student,
                calendar: existing.calendar,
                summary: diff === 0 ? 'Moved in Google Calendar (₪0 lost)' : `Moved & duration updated (${diff > 0 ? '+' : '−'}${formatILS(Math.abs(diff))})`,
                deltaILS: diff,
                detail: `${formatShortDate(oldDate)} ${oldTime} → ${formatShortDate(dateStr)} ${startTime}`
              });
              movedCount++;
            } else {
              existing.date = dateStr;
              existing.startTime = startTime;
              existing.durationMin = durationMin;
            }
          }
        }

        // Snapshot diff: any previously synced active event within [timeMin, timeMax] that vanished was deleted/canceled!
        for (const ev of state.events) {
          if (ev.source !== 'gcal' || ev.calendar !== target.role || ev.status === 'canceled') continue;
          const evMs = new Date(`${ev.date}T${ev.startTime}:00`).getTime();
          if (evMs >= new Date(timeMin).getTime() && evMs <= new Date(timeMax).getTime() && !seenIds.has(ev.id)) {
            if (isTrackedMathClass(ev)) {
              const price = getClassPrice(ev);
              ev.status = 'canceled';
              ev.cancelReason = 'Deleted from Google Calendar';
              ev.excludeFromLost = false;
              if (ev.paymentStatus === 'unpaid') ev.paymentStatus = 'waived';
              pushChangeLog({
                type: 'canceled',
                eventId: ev.id,
                student: ev.student,
                calendar: ev.calendar,
                summary: 'Deleted from Google Calendar — logged as canceled',
                deltaILS: -price,
                detail: `Original slot: ${formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin} min)`
              });
              canceledCount++;
            }
          }
        }
      }

      state.ui.lastSyncedAt = new Date().toISOString();
      saveState();
      render();
      showToast(
        'Live Google Calendar synced',
        `${addedCount} new · ${movedCount} moved · ${canceledCount} canceled`,
        'success'
      );
    } catch (err) {
      gcalErrorMessage = err.message || String(err);
      render();
      showToast('Calendar sync failed', gcalErrorMessage, 'error');
    }
  }

  // ---- Date & Formatting Helpers ----
  function getTodayAnchor() {
    const now = new Date();
    now.setSeconds(0, 0);
    return now;
  }

  function toLocalISO(dt) {
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }

  function addDaysISO(offsetDays) {
    const d = getTodayAnchor();
    d.setDate(d.getDate() + offsetDays);
    return toLocalISO(d);
  }

  function formatILS(amount) {
    const rounded = Math.round(amount * 100) / 100;
    const formatted = Number.isInteger(rounded)
      ? rounded.toLocaleString('en-US')
      : rounded.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return `₪${formatted}`;
  }

  function formatHours(mins) {
    const h = mins / 60;
    return Number.isInteger(h) ? `${h}h` : `${h.toFixed(1)}h`;
  }

  function formatShortDate(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function addMinutesToTime(timeStr, mins) {
    const [hh, mm] = timeStr.split(':').map(Number);
    const total = hh * 60 + mm + mins;
    const nh = Math.floor((total % 1440) / 60);
    const nm = total % 60;
    return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`;
  }

  function getColorMeta(colorId) {
    return GCAL_COLORS.find((c) => c.id === colorId) || GCAL_COLORS[0];
  }

  function isPastClass(ev) {
    const [y, m, d] = ev.date.split('-').map(Number);
    const [hh, mm] = ev.startTime.split(':').map(Number);
    const end = new Date(y, m - 1, d, hh, mm + ev.durationMin);
    return end.getTime() <= Date.now();
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ---- Default / Empty State ----
  function createEmptyState() {
    return {
      ui: {
        tab: 'overview',
        period: 'month',
        calendarFilter: 'all',
        classStatusFilter: 'all',
        classSearch: '',
        paymentFilter: 'all',
        showIgnoredEvents: false,
        isSampleData: false,
        lastSyncedAt: new Date().toISOString()
      },
      settings: {
        personalCalendarName: 'My Calendar (Private)',
        employerCalendarName: 'Third-Party Calendar',
        employerColorId: '9',
        employerHourlyRate: 135,
        defaultPrivateRate: 180,
        googleClientId: '',
        personalGoogleCalendarId: '',
        employerGoogleCalendarId: '',
        personalClassColors: {
          '2': { enabled: true, label: '1-on-1 Math', rate: 180 },
          '7': { enabled: true, label: '5-Unit Bagrut Prep', rate: 220 },
          '3': { enabled: true, label: 'Small Group (2-3)', rate: 260 }
        },
        studentRates: []
      },
      events: [],
      changeLog: []
    };
  }

  function createDefaultState() {
    const base = createEmptyState();
    base.ui.isSampleData = true;
    base.settings.employerCalendarName = 'Math Center (Third-Party)';
    base.settings.studentRates = [
      { id: 'sr-1', studentName: 'Noa Levi', rate: 200, note: '12th grade 5-unit' },
      { id: 'sr-2', studentName: 'Maya & Ori (Group)', rate: 280, note: '2 students together' },
      { id: 'sr-3', studentName: 'Yael Mizrahi', rate: 170, note: 'Sibling discount' }
    ];
    base.events = [
      { id: 'ev-101', source: 'local', calendar: 'personal', colorId: '7', student: 'Noa Levi', title: 'Noa Levi — Calculus & Integrals', date: addDaysISO(-9), startTime: '16:00', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'paid', paymentMethod: 'Bit', paidAt: addDaysISO(-8), paymentNote: '' },
      { id: 'ev-102', source: 'local', calendar: 'personal', colorId: '2', student: 'Daniel Cohen', title: 'Daniel Cohen — Algebra II', date: addDaysISO(-7), startTime: '17:30', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'paid', paymentMethod: 'PayBox', paidAt: addDaysISO(-7), paymentNote: '' },
      { id: 'ev-103', source: 'local', calendar: 'personal', colorId: '3', student: 'Maya & Ori (Group)', title: 'Maya & Ori — Geometry Prep', date: addDaysISO(-5), startTime: '15:00', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: 'Will pay end of week' },
      { id: 'ev-104', source: 'local', calendar: 'personal', colorId: '7', student: 'Tom Shapira', title: 'Tom Shapira — Trigonometry', date: addDaysISO(-3), startTime: '18:00', durationMin: 60, status: 'active', movedHistory: [{ fromDate: addDaysISO(-4), fromTime: '16:00', toDate: addDaysISO(-3), toTime: '18:00', detectedAt: addDaysISO(-4) }], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-105', source: 'local', calendar: 'personal', colorId: '2', student: 'Yael Mizrahi', title: 'Yael Mizrahi — Linear Functions', date: addDaysISO(-2), startTime: '16:30', durationMin: 45, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'paid', paymentMethod: 'Cash', paidAt: addDaysISO(-2), paymentNote: '' },
      { id: 'ev-106', source: 'local', calendar: 'personal', colorId: '7', student: 'Noa Levi', title: 'Noa Levi — Mock Exam Review', date: addDaysISO(-1), startTime: '17:00', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-201', source: 'local', calendar: 'employer', colorId: '9', student: 'Amit K.', title: 'Amit K. — 9th Grade Math', date: addDaysISO(-8), startTime: '14:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'paid', paymentMethod: 'Employer Payout', paidAt: addDaysISO(-4), paymentNote: 'Bi-weekly transfer' },
      { id: 'ev-202', source: 'local', calendar: 'employer', colorId: '9', student: 'Shira B.', title: 'Shira B. — 4-Unit Functions', date: addDaysISO(-6), startTime: '15:15', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'paid', paymentMethod: 'Employer Payout', paidAt: addDaysISO(-4), paymentNote: 'Bi-weekly transfer' },
      { id: 'ev-203', source: 'local', calendar: 'employer', colorId: '9', student: 'Omer D.', title: 'Omer D. — Probability', date: addDaysISO(-2), startTime: '14:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: 'Monthly payout' },
      { id: 'ev-204', source: 'local', calendar: 'employer', colorId: '9', student: 'Lior R.', title: 'Lior R. — Analytic Geometry', date: addDaysISO(-1), startTime: '15:15', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: 'Monthly payout' },
      { id: 'ev-301', source: 'local', calendar: 'personal', colorId: '2', student: 'Daniel Cohen', title: 'Daniel Cohen — Algebra Practice', date: addDaysISO(-4), startTime: '19:00', durationMin: 60, status: 'canceled', movedHistory: [], cancelReason: 'Student canceled (sick)', excludeFromLost: false, paymentStatus: 'waived', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-302', source: 'local', calendar: 'employer', colorId: '9', student: 'Shira B.', title: 'Shira B. — Extra Test Prep', date: addDaysISO(-1), startTime: '13:00', durationMin: 60, status: 'canceled', movedHistory: [], cancelReason: 'Student canceled < 24h', excludeFromLost: false, paymentStatus: 'waived', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-401', source: 'local', calendar: 'personal', colorId: '2', student: 'Daniel Cohen', title: 'Daniel Cohen — Quadratics', date: addDaysISO(1), startTime: '17:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-402', source: 'local', calendar: 'employer', colorId: '9', student: 'Amit K.', title: 'Amit K. — Equations', date: addDaysISO(1), startTime: '14:30', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-403', source: 'local', calendar: 'personal', colorId: '7', student: 'Noa Levi', title: 'Noa Levi — Vectors', date: addDaysISO(2), startTime: '16:00', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-404', source: 'local', calendar: 'personal', colorId: '3', student: 'Maya & Ori (Group)', title: 'Maya & Ori — Triangles & Proofs', date: addDaysISO(3), startTime: '15:30', durationMin: 90, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-405', source: 'local', calendar: 'employer', colorId: '9', student: 'Omer D.', title: 'Omer D. — Statistics', date: addDaysISO(4), startTime: '14:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-406', source: 'local', calendar: 'personal', colorId: '2', student: 'Yael Mizrahi', title: 'Yael Mizrahi — Quiz Prep', date: addDaysISO(5), startTime: '17:30', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-901', source: 'local', calendar: 'personal', colorId: '8', student: '', title: 'Dentist Appointment', date: addDaysISO(1), startTime: '10:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-902', source: 'local', calendar: 'personal', colorId: '5', student: '', title: 'Gym & Running', date: addDaysISO(2), startTime: '08:00', durationMin: 60, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' },
      { id: 'ev-903', source: 'local', calendar: 'personal', colorId: '6', student: '', title: 'Family Dinner', date: addDaysISO(3), startTime: '20:00', durationMin: 120, status: 'active', movedHistory: [], cancelReason: null, excludeFromLost: false, paymentStatus: 'unpaid', paymentMethod: '', paidAt: null, paymentNote: '' }
    ];
    base.changeLog = [
      { id: 'ch-1', type: 'canceled', eventId: 'ev-302', student: 'Shira B.', calendar: 'employer', timestamp: `${addDaysISO(-1)} 10:15`, summary: 'Removed from Math Center calendar — logged as canceled', deltaILS: -135, detail: `Original slot: ${formatShortDate(addDaysISO(-1))} at 13:00 (60 min)` },
      { id: 'ch-2', type: 'rescheduled', eventId: 'ev-104', student: 'Tom Shapira', calendar: 'personal', timestamp: `${addDaysISO(-4)} 11:40`, summary: 'Moved class to a new day & time (₪0 income lost)', deltaILS: 0, detail: `${formatShortDate(addDaysISO(-4))} 16:00 → ${formatShortDate(addDaysISO(-3))} 18:00` },
      { id: 'ch-3', type: 'canceled', eventId: 'ev-301', student: 'Daniel Cohen', calendar: 'personal', timestamp: `${addDaysISO(-4)} 09:05`, summary: 'Deleted from My Calendar — logged as canceled', deltaILS: -180, detail: `Original slot: ${formatShortDate(addDaysISO(-4))} at 19:00 (60 min)` }
    ];
    return base;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return createDefaultState();
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.events) || !parsed.settings) return createDefaultState();
      return parsed;
    } catch {
      return createDefaultState();
    }
  }

  let state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota errors
    }
  }

  // ---- Pricing & Classification Engine ----
  function isTrackedMathClass(ev) {
    if (ev.calendar === 'employer') return true;
    const cfg = state.settings.personalClassColors[ev.colorId];
    return Boolean(cfg && cfg.enabled);
  }

  function getHourlyRateInfo(ev) {
    if (ev.calendar === 'employer') {
      return { rate: Number(state.settings.employerHourlyRate) || 0, source: 'Employer fixed rate' };
    }
    const nameLower = (ev.student || ev.title || '').toLowerCase();
    const studentMatch = (state.settings.studentRates || []).find(
      (r) => r.studentName.trim() && nameLower.includes(r.studentName.trim().toLowerCase())
    );
    if (studentMatch) {
      return { rate: Number(studentMatch.rate) || 0, source: `Student rate (${studentMatch.studentName})` };
    }
    const colorCfg = state.settings.personalClassColors[ev.colorId];
    if (colorCfg && colorCfg.rate) {
      return { rate: Number(colorCfg.rate) || 0, source: colorCfg.label || getColorMeta(ev.colorId).name };
    }
    return { rate: Number(state.settings.defaultPrivateRate) || 0, source: 'Default private rate' };
  }

  function getClassPrice(ev) {
    const { rate } = getHourlyRateInfo(ev);
    return Math.round(((ev.durationMin / 60) * rate) * 100) / 100;
  }

  function getClassPhase(ev) {
    if (ev.status === 'canceled') return 'canceled';
    return isPastClass(ev) ? 'completed' : 'scheduled';
  }

  function isInSelectedPeriod(dateStr) {
    const p = state.ui.period;
    if (p === 'all') return true;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const now = getTodayAnchor();
    if (p === 'week') {
      const startOfWeek = new Date(now);
      startOfWeek.setDate(now.getDate() - now.getDay());
      startOfWeek.setHours(0, 0, 0, 0);
      const endOfWeek = new Date(startOfWeek);
      endOfWeek.setDate(startOfWeek.getDate() + 6);
      endOfWeek.setHours(23, 59, 59, 999);
      return dt >= startOfWeek && dt <= endOfWeek;
    }
    if (p === 'month') {
      return dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth();
    }
    return true;
  }

  function getFilteredTrackedClasses() {
    return state.events
      .filter((ev) => isTrackedMathClass(ev))
      .filter((ev) => state.ui.calendarFilter === 'all' || ev.calendar === state.ui.calendarFilter)
      .filter((ev) => isInSelectedPeriod(ev.date))
      .sort((a, b) => (b.date + b.startTime).localeCompare(a.date + a.startTime));
  }

  function getIgnoredPersonalEvents() {
    return state.events
      .filter((ev) => ev.calendar === 'personal' && !isTrackedMathClass(ev))
      .filter((ev) => isInSelectedPeriod(ev.date))
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  }

  function computeMetrics(classes) {
    let earnedILS = 0, earnedCount = 0, earnedMin = 0;
    let paidILS = 0, paidCount = 0;
    let unpaidILS = 0, unpaidCount = 0;
    let projectedILS = 0, projectedCount = 0, projectedMin = 0;
    let lostILS = 0, canceledCount = 0, excludedCanceledCount = 0;
    let rescheduledCount = 0;

    const byCalendar = {
      personal: { earned: 0, paid: 0, unpaid: 0, projected: 0, lost: 0, completedCount: 0, scheduledCount: 0, canceledCount: 0 },
      employer: { earned: 0, paid: 0, unpaid: 0, projected: 0, lost: 0, completedCount: 0, scheduledCount: 0, canceledCount: 0 }
    };

    for (const ev of classes) {
      const price = getClassPrice(ev);
      const phase = getClassPhase(ev);
      const bucket = byCalendar[ev.calendar];

      if (ev.movedHistory && ev.movedHistory.length > 0 && phase !== 'canceled') rescheduledCount++;

      if (phase === 'canceled') {
        if (ev.excludeFromLost) {
          excludedCanceledCount++;
        } else {
          canceledCount++;
          lostILS += price;
          bucket.lost += price;
          bucket.canceledCount++;
        }
      } else if (phase === 'completed') {
        earnedILS += price;
        earnedCount++;
        earnedMin += ev.durationMin;
        bucket.earned += price;
        bucket.completedCount++;
        if (ev.paymentStatus === 'paid') {
          paidILS += price;
          paidCount++;
          bucket.paid += price;
        } else if (ev.paymentStatus === 'unpaid') {
          unpaidILS += price;
          unpaidCount++;
          bucket.unpaid += price;
        }
      } else {
        projectedILS += price;
        projectedCount++;
        projectedMin += ev.durationMin;
        bucket.projected += price;
        bucket.scheduledCount++;
        if (ev.paymentStatus === 'paid') {
          paidILS += price;
          paidCount++;
          bucket.paid += price;
        }
      }
    }

    const totalAttempted = earnedCount + projectedCount + canceledCount;
    const cancelRate = totalAttempted > 0 ? Math.round((canceledCount / totalAttempted) * 100) : 0;
    const collectionRate = earnedILS > 0 ? Math.round((Math.min(paidILS, earnedILS) / earnedILS) * 100) : 100;

    return {
      earnedILS, earnedCount, earnedMin,
      paidILS, paidCount,
      unpaidILS, unpaidCount,
      projectedILS, projectedCount, projectedMin,
      lostILS, canceledCount, excludedCanceledCount,
      rescheduledCount, cancelRate, collectionRate,
      totalForecastILS: earnedILS + projectedILS,
      byCalendar
    };
  }

  // ---- Toast ----
  function showToast(title, subtitle, tone = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    const toneColor = tone === 'error' ? 'var(--error)' : tone === 'success' ? 'var(--success)' : tone === 'warning' ? 'var(--warning)' : 'var(--primary)';
    el.className = 'toast';
    el.style.borderLeft = `3.5px solid ${toneColor}`;
    el.innerHTML = `
      <div class="toast-title">${escapeHtml(title)}</div>
      ${subtitle ? `<div class="toast-sub">${escapeHtml(subtitle)}</div>` : ''}
    `;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 200ms ease';
      setTimeout(() => el.remove(), 220);
    }, 3500);
  }

  // ---- Mutations ----
  function pushChangeLog(entry) {
    const now = new Date();
    const ts = `${addDaysISO(0)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    state.changeLog.unshift({
      id: 'ch-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      timestamp: ts,
      ...entry
    });
    state.ui.lastSyncedAt = now.toISOString();
  }

  function cancelEvent(eventId, reason = 'Deleted from calendar') {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status === 'canceled') return;
    const price = getClassPrice(ev);
    ev.status = 'canceled';
    ev.cancelReason = reason;
    ev.excludeFromLost = false;
    if (ev.paymentStatus === 'unpaid') ev.paymentStatus = 'waived';
    pushChangeLog({
      type: 'canceled',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: `Deleted from ${ev.calendar === 'employer' ? 'Third-Party' : 'Personal'} calendar — logged as canceled`,
      deltaILS: -price,
      detail: `${formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin} min) · ${reason}`
    });
    saveState();
    render();
    showToast(`Canceled: ${ev.student || ev.title}`, `Lost income updated by −${formatILS(price)}`, 'error');
  }

  function restoreEvent(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status !== 'canceled') return;
    const price = getClassPrice(ev);
    ev.status = 'active';
    ev.cancelReason = null;
    ev.excludeFromLost = false;
    if (ev.paymentStatus === 'waived') ev.paymentStatus = 'unpaid';
    pushChangeLog({
      type: 'restored',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: 'Restored canceled class back to schedule',
      deltaILS: price,
      detail: `${formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin} min)`
    });
    saveState();
    render();
    showToast(`Restored: ${ev.student || ev.title}`, `+${formatILS(price)} returned to schedule`, 'success');
  }

  function toggleExcludeFromLost(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status !== 'canceled') return;
    ev.excludeFromLost = !ev.excludeFromLost;
    saveState();
    render();
    showToast(
      ev.excludeFromLost ? 'Marked as accidental deletion' : 'Counted as lost again',
      ev.excludeFromLost ? 'Excluded from lost income stats' : 'Included in lost income stats',
      'info'
    );
  }

  function moveEvent(eventId, newDate, newStartTime, newDurationMin) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const oldPrice = getClassPrice(ev);
    const oldDate = ev.date;
    const oldTime = ev.startTime;
    const oldDur = ev.durationMin;

    ev.date = newDate;
    ev.startTime = newStartTime;
    ev.durationMin = Number(newDurationMin);
    if (ev.status === 'canceled') {
      ev.status = 'active';
      ev.cancelReason = null;
      if (ev.paymentStatus === 'waived') ev.paymentStatus = 'unpaid';
    }
    ev.movedHistory = ev.movedHistory || [];
    ev.movedHistory.push({ fromDate: oldDate, fromTime: oldTime, toDate: newDate, toTime: newStartTime, detectedAt: addDaysISO(0) });

    const diff = getClassPrice(ev) - oldPrice;
    const durNote = oldDur !== ev.durationMin ? ` · ${oldDur}m → ${ev.durationMin}m` : '';
    pushChangeLog({
      type: 'rescheduled',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: diff === 0 ? 'Rescheduled (₪0 income lost)' : `Rescheduled & duration changed (${diff > 0 ? '+' : '−'}${formatILS(Math.abs(diff))})`,
      deltaILS: diff,
      detail: `${formatShortDate(oldDate)} ${oldTime} → ${formatShortDate(newDate)} ${newStartTime}${durNote}`
    });
    saveState();
    render();
    showToast(`Moved: ${ev.student || ev.title}`, `${formatShortDate(oldDate)} ${oldTime} → ${formatShortDate(newDate)} ${newStartTime}`, 'info');
  }

  function setPaymentStatus(eventId, status, method = '', note = '') {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    ev.paymentStatus = status;
    if (status === 'paid') {
      ev.paymentMethod = method || (ev.calendar === 'employer' ? 'Employer Payout' : 'Bit');
      ev.paidAt = addDaysISO(0);
    } else {
      ev.paymentMethod = '';
      ev.paidAt = null;
    }
    if (note !== undefined && note !== null) ev.paymentNote = note;
    saveState();
    render();
    showToast(
      status === 'paid' ? `Marked Paid (${formatILS(getClassPrice(ev))})` : `Marked ${status}`,
      `${ev.student || ev.title}${ev.paymentMethod ? ' · ' + ev.paymentMethod : ''}`,
      status === 'paid' ? 'success' : 'warning'
    );
  }

  function settleGroupPayments(groupKey, method) {
    const unpaid = state.events.filter((ev) => {
      if (!isTrackedMathClass(ev)) return false;
      if (!isInSelectedPeriod(ev.date)) return false;
      if (getClassPhase(ev) !== 'completed' || ev.paymentStatus !== 'unpaid') return false;
      if (groupKey === '__employer__') return ev.calendar === 'employer';
      return ev.calendar === 'personal' && (ev.student || ev.title) === groupKey;
    });
    if (!unpaid.length) return;
    let total = 0;
    const today = addDaysISO(0);
    for (const ev of unpaid) {
      ev.paymentStatus = 'paid';
      ev.paymentMethod = method;
      ev.paidAt = today;
      total += getClassPrice(ev);
    }
    saveState();
    render();
    showToast(
      `Settled ${unpaid.length} ${unpaid.length === 1 ? 'class' : 'classes'} (${formatILS(total)})`,
      `${groupKey === '__employer__' ? state.settings.employerCalendarName : groupKey} · ${method}`,
      'success'
    );
  }

  // ---- Modals ----
  const modalRoot = document.getElementById('modal-root');

  function closeModal() {
    modalRoot.classList.add('hidden');
    modalRoot.innerHTML = '';
  }

  function openModal(title, bodyHtml, onMount) {
    modalRoot.innerHTML = `
      <div class="modal-panel">
        <div class="modal-head">
          <h2 id="modal-title">${escapeHtml(title)}</h2>
          <button type="button" data-close-modal class="btn btn-ghost btn-icon" aria-label="Close">✕</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    `;
    modalRoot.classList.remove('hidden');
    modalRoot.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModal));
    if (onMount) onMount(modalRoot);
  }

  modalRoot.addEventListener('click', (e) => { if (e.target === modalRoot) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modalRoot.classList.contains('hidden')) closeModal(); });

  function openIosInstallModal() {
    openModal('Install LessonLedger on iPhone', `
      <div class="form-stack">
        <p style="margin:0; font-size:13px; color:var(--ink-muted);">Install this app onto your iPhone Home Screen in 3 quick taps (Safari):</p>
        <div class="subtle-box" style="font-size:13px; line-height:1.6;">
          1. Tap the <strong>Share</strong> icon <span aria-hidden="true">(□↑)</span> at the bottom of Safari.<br/>
          2. Scroll down and tap <strong>Add to Home Screen</strong>.<br/>
          3. Tap <strong>Add</strong> in the top-right corner.
        </div>
        <p style="margin:0; font-size:12px; color:var(--ink-muted);">Once added, LessonLedger opens full-screen from your Home Screen and works even offline.</p>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-primary btn-sm">Got it</button>
        </div>
      </div>
    `);
  }

  function openMoveModal(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const rateInfo = getHourlyRateInfo(ev);
    openModal('Move / Reschedule Class', `
      <form id="move-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">Currently ${formatShortDate(ev.date)} at ${ev.startTime} (${ev.durationMin} min · ${formatILS(getClassPrice(ev))})</div>
        </div>
        <div class="form-grid-2">
          <label class="field">
            <span class="field-label">New Date</span>
            <input name="date" type="date" value="${ev.date}" required class="input" />
          </label>
          <label class="field">
            <span class="field-label">New Time</span>
            <input name="startTime" type="time" value="${ev.startTime}" required class="input" />
          </label>
        </div>
        <label class="field">
          <span class="field-label">Duration (${formatILS(rateInfo.rate)}/hr)</span>
          <select name="durationMin" class="select">
            ${[30, 45, 60, 75, 90, 120].map((m) => `<option value="${m}" ${m === ev.durationMin ? 'selected' : ''}>${m} minutes (${formatILS((m / 60) * rateInfo.rate)})</option>`).join('')}
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Save Move</button>
        </div>
      </form>
    `, (root) => {
      root.querySelector('#move-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        moveEvent(eventId, fd.get('date'), fd.get('startTime'), Number(fd.get('durationMin')));
        closeModal();
      });
    });
  }

  function openCancelModal(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const price = getClassPrice(ev);
    openModal('Delete / Cancel Class', `
      <form id="cancel-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${formatShortDate(ev.date)} at ${ev.startTime} (${ev.durationMin} min) · <strong style="color:var(--error);">−${formatILS(price)} lost</strong></div>
        </div>
        <label class="field">
          <span class="field-label">Cancellation Reason</span>
          <select name="reason" class="select">
            <option value="Deleted from calendar">Deleted from calendar</option>
            <option value="Student canceled">Student canceled</option>
            <option value="Student canceled < 24h">Student canceled &lt; 24h</option>
            <option value="Tutor canceled">Tutor canceled</option>
            <option value="Holiday / Schedule conflict">Holiday / Schedule conflict</option>
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Keep Class</button>
          <button type="submit" class="btn btn-danger btn-sm">Confirm Delete</button>
        </div>
      </form>
    `, (root) => {
      root.querySelector('#cancel-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        cancelEvent(eventId, fd.get('reason'));
        closeModal();
      });
    });
  }

  function openPaymentModal(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const price = getClassPrice(ev);
    const defaultMethod = ev.paymentMethod || (ev.calendar === 'employer' ? 'Employer Payout' : 'Bit');
    openModal('Update Payment Status', `
      <form id="pay-form" class="form-stack">
        <div class="subtle-box" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <div>
            <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
            <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${formatShortDate(ev.date)} · ${ev.durationMin} min</div>
          </div>
          <div style="font-size:17px; font-weight:700;" class="tabular-nums">${formatILS(price)}</div>
        </div>
        <label class="field">
          <span class="field-label">Status</span>
          <select name="status" id="pay-status-select" class="select">
            <option value="paid" ${ev.paymentStatus === 'paid' ? 'selected' : ''}>Paid</option>
            <option value="unpaid" ${ev.paymentStatus === 'unpaid' ? 'selected' : ''}>Unpaid (Owed)</option>
            <option value="waived" ${ev.paymentStatus === 'waived' ? 'selected' : ''}>Waived / Free</option>
          </select>
        </label>
        <label id="pay-method-wrap" class="field">
          <span class="field-label">Payment Method</span>
          <select name="method" class="select">
            ${PAYMENT_METHODS.map((m) => `<option value="${m}" ${m === defaultMethod ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <label class="field">
          <span class="field-label">Note (optional)</span>
          <input name="note" type="text" value="${escapeHtml(ev.paymentNote || '')}" placeholder="e.g., Paid with last week's lesson" class="input" />
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Save Payment</button>
        </div>
      </form>
    `, (root) => {
      const sel = root.querySelector('#pay-status-select');
      const wrap = root.querySelector('#pay-method-wrap');
      const syncVis = () => { wrap.style.display = sel.value === 'paid' ? 'flex' : 'none'; };
      sel.addEventListener('change', syncVis);
      syncVis();
      root.querySelector('#pay-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        setPaymentStatus(eventId, fd.get('status'), fd.get('method'), fd.get('note'));
        closeModal();
      });
    });
  }

  function openSettleGroupModal(groupKey, count, totalILS) {
    const isEmployer = groupKey === '__employer__';
    const label = isEmployer ? state.settings.employerCalendarName : groupKey;
    const defaultMethod = isEmployer ? 'Employer Payout' : 'Bit';
    openModal('Mark All Unpaid as Paid', `
      <form id="settle-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(label)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${count} unpaid ${count === 1 ? 'class' : 'classes'} totaling <strong style="color:var(--ink);" class="tabular-nums">${formatILS(totalILS)}</strong></div>
        </div>
        <label class="field">
          <span class="field-label">Payment Method</span>
          <select name="method" class="select">
            ${PAYMENT_METHODS.map((m) => `<option value="${m}" ${m === defaultMethod ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Mark ${formatILS(totalILS)} Paid</button>
        </div>
      </form>
    `, (root) => {
      root.querySelector('#settle-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        settleGroupPayments(groupKey, fd.get('method'));
        closeModal();
      });
    });
  }

  function openAddEventModal() {
    openModal('Add Class / Event', `
      <form id="add-event-form" class="form-stack">
        <label class="field">
          <span class="field-label">Calendar</span>
          <select name="calendar" id="add-cal-select" class="select">
            <option value="personal">${escapeHtml(state.settings.personalCalendarName)}</option>
            <option value="employer">${escapeHtml(state.settings.employerCalendarName)} (${formatILS(state.settings.employerHourlyRate)}/hr)</option>
          </select>
        </label>
        <div class="form-grid-2">
          <label class="field">
            <span class="field-label">Student / Event Name</span>
            <input name="student" type="text" required placeholder="e.g., Noa Levi" class="input" />
          </label>
          <label class="field">
            <span class="field-label">Topic (optional)</span>
            <input name="topic" type="text" placeholder="e.g., Calculus" class="input" />
          </label>
        </div>
        <div class="form-grid-3">
          <label class="field">
            <span class="field-label">Date</span>
            <input name="date" type="date" value="${addDaysISO(0)}" required class="input" />
          </label>
          <label class="field">
            <span class="field-label">Start</span>
            <input name="startTime" type="time" value="16:00" required class="input" />
          </label>
          <label class="field">
            <span class="field-label">Duration</span>
            <select name="durationMin" class="select">
              <option value="45">45 min</option>
              <option value="60" selected>60 min</option>
              <option value="75">75 min</option>
              <option value="90">90 min</option>
              <option value="120">120 min</option>
            </select>
          </label>
        </div>
        <label id="add-color-wrap" class="field">
          <span class="field-label">Google Calendar Event Color</span>
          <select name="colorId" class="select">
            ${GCAL_COLORS.map((c) => {
              const cfg = state.settings.personalClassColors[c.id];
              const tag = cfg && cfg.enabled ? `Tracked: ${cfg.label} (${formatILS(cfg.rate)}/hr)` : 'Personal (ignored)';
              return `<option value="${c.id}" ${c.id === '2' ? 'selected' : ''}>${c.name} — ${tag}</option>`;
            }).join('')}
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Add &amp; Sync</button>
        </div>
      </form>
    `, (root) => {
      const calSel = root.querySelector('#add-cal-select');
      const colorWrap = root.querySelector('#add-color-wrap');
      const syncVis = () => { colorWrap.style.display = calSel.value === 'personal' ? 'flex' : 'none'; };
      calSel.addEventListener('change', syncVis);
      syncVis();

      root.querySelector('#add-event-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const cal = fd.get('calendar');
        const student = String(fd.get('student') || '').trim();
        const topic = String(fd.get('topic') || '').trim();
        const colorId = cal === 'employer' ? state.settings.employerColorId : fd.get('colorId');
        const newEv = {
          id: 'ev-' + Date.now(),
          source: 'local',
          calendar: cal,
          colorId,
          student,
          title: topic ? `${student} — ${topic}` : student,
          date: fd.get('date'),
          startTime: fd.get('startTime'),
          durationMin: Number(fd.get('durationMin')),
          status: 'active',
          movedHistory: [],
          cancelReason: null,
          excludeFromLost: false,
          paymentStatus: 'unpaid',
          paymentMethod: '',
          paidAt: null,
          paymentNote: ''
        };
        state.events.push(newEv);
        if (isTrackedMathClass(newEv)) {
          const price = getClassPrice(newEv);
          pushChangeLog({
            type: 'added',
            eventId: newEv.id,
            student: newEv.student,
            calendar: newEv.calendar,
            summary: `Added to ${cal === 'employer' ? 'Third-Party' : 'Personal'} calendar`,
            deltaILS: price,
            detail: `${formatShortDate(newEv.date)} ${newEv.startTime} (${newEv.durationMin} min · ${formatILS(price)})`
          });
          showToast(`Added: ${newEv.student}`, `${formatShortDate(newEv.date)} · ${formatILS(price)}`, 'success');
        } else {
          showToast(`Ignored personal event: ${newEv.title}`, `Color "${getColorMeta(colorId).name}" is not tracked as a class`, 'info');
        }
        saveState();
        render();
        closeModal();
      });
    });
  }

  // ---- Export & Backup ----
  function exportCSV() {
    const classes = getFilteredTrackedClasses();
    const headers = ['Date', 'Start', 'End', 'Duration (min)', 'Calendar', 'Color', 'Student', 'Title', 'Hourly Rate (ILS)', 'Amount (ILS)', 'Status', 'Payment Status', 'Payment Method', 'Paid Date', 'Cancel Reason'];
    const rows = classes.map((ev) => {
      const { rate } = getHourlyRateInfo(ev);
      const price = getClassPrice(ev);
      return [
        ev.date, ev.startTime, addMinutesToTime(ev.startTime, ev.durationMin), ev.durationMin,
        ev.calendar === 'employer' ? state.settings.employerCalendarName : state.settings.personalCalendarName,
        getColorMeta(ev.colorId).name, ev.student, ev.title, rate,
        ev.status === 'canceled' && ev.excludeFromLost ? 0 : price,
        getClassPhase(ev), ev.paymentStatus, ev.paymentMethod || '', ev.paidAt || '', ev.cancelReason || ''
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
    });
    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    downloadFile(csv, `lessonledger-${state.ui.period}-${addDaysISO(0)}.csv`, 'text/csv;charset=utf-8;');
    showToast('Exported CSV', `${classes.length} classes included`, 'success');
  }

  function exportBackupJSON() {
    downloadFile(JSON.stringify(state, null, 2), `lessonledger-backup-${addDaysISO(0)}.json`, 'application/json');
    showToast('Backup saved', 'Downloaded JSON backup file', 'success');
  }

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---- Render Views ----
  function getEnabledPersonalColorNames() {
    const list = Object.entries(state.settings.personalClassColors)
      .filter(([, v]) => v.enabled)
      .map(([id]) => getColorMeta(id).name);
    return list.length ? list.join(', ') : 'None selected';
  }

  function renderCalendarBarRow(name, subtitle, b, maxTotal) {
    const wPaid = (b.paid / maxTotal) * 100;
    const wUnpaid = (b.unpaid / maxTotal) * 100;
    const wProj = (b.projected / maxTotal) * 100;
    const wLost = (b.lost / maxTotal) * 100;
    const activeTotal = b.earned + b.projected;
    return `
      <div style="display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; justify-content:space-between; align-items:baseline; gap:8px; flex-wrap:wrap; font-size:12px;">
          <div>
            <strong>${escapeHtml(name)}</strong>
            <span style="color:var(--ink-muted); margin-left:6px;">${escapeHtml(subtitle)}</span>
          </div>
          <div class="tabular-nums" style="font-weight:700;">
            ${formatILS(activeTotal)}
            ${b.lost > 0 ? `<span style="color:var(--error); font-weight:500; margin-left:4px;">(−${formatILS(b.lost)})</span>` : ''}
          </div>
        </div>
        <div class="stacked-bar">
          ${wPaid > 0 ? `<div style="width:${wPaid}%; background:var(--success);" title="Paid ${formatILS(b.paid)}"></div>` : ''}
          ${wUnpaid > 0 ? `<div style="width:${wUnpaid}%; background:var(--warning);" title="Unpaid ${formatILS(b.unpaid)}"></div>` : ''}
          ${wProj > 0 ? `<div style="width:${wProj}%; background:var(--primary);" title="Projected ${formatILS(b.projected)}"></div>` : ''}
          ${wLost > 0 ? `<div style="width:${wLost}%; background:var(--error); opacity:0.75;" title="Lost ${formatILS(b.lost)}"></div>` : ''}
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:4px 14px; font-size:12px; color:var(--ink-muted);" class="tabular-nums">
          <span>${b.completedCount} done (${formatILS(b.earned)})</span>
          <span>${b.scheduledCount} upcoming (${formatILS(b.projected)})</span>
          <span>${b.canceledCount} canceled</span>
        </div>
      </div>
    `;
  }

  function renderOverview(classes, metrics) {
    const maxCalTotal = Math.max(
      metrics.byCalendar.personal.earned + metrics.byCalendar.personal.projected + metrics.byCalendar.personal.lost,
      metrics.byCalendar.employer.earned + metrics.byCalendar.employer.projected + metrics.byCalendar.employer.lost,
      1
    );
    const upcoming = classes
      .filter((ev) => getClassPhase(ev) === 'scheduled')
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime))
      .slice(0, 5);
    const recentChanges = state.changeLog.slice(0, 4);

    return `
      ${state.ui.isSampleData ? `
        <div class="subtle-box" style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; font-size:12px;">
          <span>Viewing <strong>sample tutoring schedule</strong> so you can test moving, deleting, and payments.</span>
          <div style="display:flex; gap:8px;">
            <button type="button" data-action="start-fresh" class="btn btn-secondary btn-sm">Start Fresh (Empty)</button>
            <button type="button" data-jump-tab="settings" class="btn btn-primary btn-sm">Connect Google Calendar</button>
          </div>
        </div>
      ` : ''}

      <section class="kpi-grid" aria-label="Income overview">
        <div class="kpi-card">
          <div class="kpi-label"><span>Earned</span></div>
          <div class="kpi-value tabular-nums">${formatILS(metrics.earnedILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.earnedCount} classes · ${formatHours(metrics.earnedMin)}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>Collected (Paid)</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--success);">${formatILS(metrics.paidILS)}</div>
          <div class="progress-track"><div class="progress-fill" style="width:${metrics.collectionRate}%; background:var(--success);"></div></div>
          <div class="kpi-foot tabular-nums">${metrics.collectionRate}% collected</div>
        </div>

        <button type="button" data-jump-tab="payments" class="kpi-card clickable">
          <div class="kpi-label"><span>Unpaid (Owed)</span><span style="color:var(--link);">View →</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--warning);">${formatILS(metrics.unpaidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.unpaidCount} unpaid ${metrics.unpaidCount === 1 ? 'class' : 'classes'}</div>
        </button>

        <div class="kpi-card">
          <div class="kpi-label"><span>Projected</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--primary);">${formatILS(metrics.projectedILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.projectedCount} upcoming · ${formatHours(metrics.projectedMin)}</div>
        </div>

        <button type="button" data-jump-tab="changes" class="kpi-card clickable span-2-mobile">
          <div class="kpi-label"><span>Lost (Canceled)</span><span style="color:var(--link);">Stats →</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--error);">−${formatILS(metrics.lostILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.canceledCount} lost (${metrics.cancelRate}%) · ${metrics.rescheduledCount} moved</div>
        </button>
      </section>

      <section class="two-col">
        <div class="card card-pad col-7" style="display:flex; flex-direction:column; gap:16px;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap;">
            <div>
              <h2 class="card-title">Income by Calendar</h2>
              <p class="card-sub">Total forecast: <strong style="color:var(--ink);" class="tabular-nums">${formatILS(metrics.totalForecastILS)}</strong></p>
            </div>
            <div class="legend">
              <span class="legend-item"><span class="legend-swatch" style="background:var(--success);"></span>Paid</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--warning);"></span>Unpaid</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--primary);"></span>Projected</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--error);"></span>Lost</span>
            </div>
          </div>

          ${state.ui.calendarFilter !== 'employer' ? renderCalendarBarRow(state.settings.personalCalendarName, 'Private color / student rates', metrics.byCalendar.personal, maxCalTotal) : ''}
          ${state.ui.calendarFilter !== 'personal' ? renderCalendarBarRow(state.settings.employerCalendarName, `Fixed ${formatILS(state.settings.employerHourlyRate)}/hr`, metrics.byCalendar.employer, maxCalTotal) : ''}

          <div style="padding-top:10px; border-top:1px solid var(--border); display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; font-size:12px; color:var(--ink-muted);">
            <span>Personal class colors: <strong style="color:var(--ink);">${escapeHtml(getEnabledPersonalColorNames())}</strong></span>
            <button type="button" data-jump-tab="settings" class="link-btn">Edit colors &amp; rates</button>
          </div>
        </div>

        <div class="card card-pad col-5" style="display:flex; flex-direction:column; justify-content:space-between; gap:12px;">
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
              <h2 class="card-title">Recent Calendar Changes</h2>
              <button type="button" data-jump-tab="changes" class="link-btn">View all</button>
            </div>
            ${recentChanges.length === 0
              ? `<p style="font-size:12px; color:var(--ink-muted); padding:18px 0; text-align:center; margin:0;">No changes yet. Move or delete a class to see live diff tracking.</p>`
              : `<div style="display:flex; flex-direction:column; gap:8px;">
                  ${recentChanges.map((ch) => {
                    const cls = ch.type === 'canceled' ? 'badge-error' : ch.type === 'rescheduled' ? 'badge-info' : 'badge-success';
                    const lbl = ch.type === 'canceled' ? 'Canceled' : ch.type === 'rescheduled' ? 'Moved' : ch.type === 'restored' ? 'Restored' : 'Added';
                    return `
                      <div class="subtle-box" style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; font-size:12px;">
                        <div class="min-w-0">
                          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                            <span class="badge ${cls}">${lbl}</span>
                            <strong class="truncate">${escapeHtml(ch.student)}</strong>
                          </div>
                          <div style="color:var(--ink-muted); margin-top:4px;">${escapeHtml(ch.detail)}</div>
                        </div>
                        <span class="tabular-nums" style="font-weight:700; flex-shrink:0; color:${ch.deltaILS < 0 ? 'var(--error)' : ch.deltaILS > 0 ? 'var(--success)' : 'var(--ink-muted)'};">
                          ${ch.deltaILS < 0 ? '−' + formatILS(Math.abs(ch.deltaILS)) : ch.deltaILS > 0 ? '+' + formatILS(ch.deltaILS) : '₪0'}
                        </span>
                      </div>
                    `;
                  }).join('')}
                </div>`
            }
          </div>
        </div>
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Upcoming Classes</h2>
            <p class="card-sub">Move or delete any class to update income &amp; lost stats immediately</p>
          </div>
          <button type="button" data-jump-tab="classes" class="link-btn">All classes →</button>
        </div>
        ${upcoming.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:12px; color:var(--ink-muted);">No upcoming classes in this period. Tap <strong>Add Class</strong> to schedule one.</div>`
          : `<div class="list-divide">${upcoming.map((ev) => {
              const color = getColorMeta(ev.colorId);
              const price = getClassPrice(ev);
              const rateInfo = getHourlyRateInfo(ev);
              const moved = ev.movedHistory && ev.movedHistory.length > 0;
              return `
                <div class="row-item">
                  <div class="row-left">
                    <span class="color-dot" style="background:${color.hex};" title="${color.name}"></span>
                    <div class="min-w-0">
                      <div class="row-title-line">
                        <span class="row-title">${escapeHtml(ev.title)}</span>
                        <span class="badge ${ev.calendar === 'employer' ? 'badge-info' : 'badge-muted'}">${ev.calendar === 'employer' ? 'Third-Party' : 'Personal'}</span>
                        ${moved ? `<span class="badge badge-info">Moved</span>` : ''}
                      </div>
                      <div class="row-meta tabular-nums">
                        <span>${formatShortDate(ev.date)} · ${ev.startTime}–${addMinutesToTime(ev.startTime, ev.durationMin)} (${ev.durationMin}m · ${formatILS(rateInfo.rate)}/hr)</span>
                      </div>
                    </div>
                  </div>
                  <div class="row-right">
                    <span class="price-tag tabular-nums">${formatILS(price)}</span>
                    <div class="row-actions">
                      <button type="button" data-action="move" data-id="${ev.id}" class="btn btn-ghost btn-sm">Move</button>
                      <button type="button" data-action="cancel" data-id="${ev.id}" class="btn btn-danger-ghost btn-sm">Delete</button>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}</div>`
        }
      </section>
    `;
  }

  function renderClassesTab(classes) {
    const q = (state.ui.classSearch || '').trim().toLowerCase();
    const stFilter = state.ui.classStatusFilter || 'all';
    const filtered = classes.filter((ev) => {
      const phase = getClassPhase(ev);
      if (stFilter !== 'all') {
        if (stFilter === 'moved') {
          if (!ev.movedHistory || ev.movedHistory.length === 0) return false;
        } else if (phase !== stFilter) return false;
      }
      if (q) {
        const hay = `${ev.student} ${ev.title} ${ev.cancelReason || ''} ${ev.paymentMethod || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const ignored = getIgnoredPersonalEvents();

    return `
      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div style="display:flex; flex-wrap:wrap; gap:6px;">
            ${[['all', 'All'], ['scheduled', 'Upcoming'], ['completed', 'Done'], ['moved', 'Moved'], ['canceled', 'Canceled']].map(([val, lbl]) => `
              <button type="button" data-class-status="${val}" class="btn btn-sm ${stFilter === val ? 'btn-primary' : 'btn-ghost'}">${lbl}</button>
            `).join('')}
          </div>
          <input id="class-search-input" type="search" value="${escapeHtml(state.ui.classSearch)}" placeholder="Search student or topic..." class="input" style="max-width:240px;" />
        </div>

        ${filtered.length === 0
          ? `<div style="padding:28px; text-align:center; font-size:12px; color:var(--ink-muted);">No classes match this filter.</div>`
          : `<div class="list-divide">${filtered.map((ev) => {
              const phase = getClassPhase(ev);
              const color = getColorMeta(ev.colorId);
              const price = getClassPrice(ev);
              const rateInfo = getHourlyRateInfo(ev);
              const moved = ev.movedHistory && ev.movedHistory.length > 0;
              const lastMove = moved ? ev.movedHistory[ev.movedHistory.length - 1] : null;

              const statusBadge = phase === 'canceled'
                ? `<span class="badge ${ev.excludeFromLost ? 'badge-muted' : 'badge-error'}">${ev.excludeFromLost ? 'Dismissed' : 'Canceled'}</span>`
                : phase === 'completed'
                  ? `<span class="badge badge-success">Done</span>`
                  : `<span class="badge badge-info">Upcoming</span>`;

              const payBadge = phase === 'canceled'
                ? `<span class="badge badge-muted">N/A</span>`
                : ev.paymentStatus === 'paid'
                  ? `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-success">✓ Paid${ev.paymentMethod ? ' · ' + escapeHtml(ev.paymentMethod) : ''}</button>`
                  : ev.paymentStatus === 'waived'
                    ? `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-muted">Waived</button>`
                    : `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-warning">Unpaid · Tap to Pay</button>`;

              return `
                <div class="row-item">
                  <div class="row-left">
                    <span class="color-dot" style="background:${color.hex};" title="${color.name}"></span>
                    <div class="min-w-0">
                      <div class="row-title-line">
                        <span class="row-title ${phase === 'canceled' ? 'canceled' : ''}">${escapeHtml(ev.title)}</span>
                        ${statusBadge}
                        <span class="badge badge-muted">${ev.calendar === 'employer' ? 'Third-Party' : 'Personal'}</span>
                      </div>
                      <div class="row-meta tabular-nums">
                        <span>${formatShortDate(ev.date)} · ${ev.startTime}–${addMinutesToTime(ev.startTime, ev.durationMin)} (${ev.durationMin}m)</span>
                        <span>${formatILS(rateInfo.rate)}/hr (${escapeHtml(rateInfo.source)})</span>
                      </div>
                      ${lastMove ? `<div style="font-size:12px; color:var(--info); margin-top:4px;">Moved: ${formatShortDate(lastMove.fromDate)} ${lastMove.fromTime} → ${formatShortDate(lastMove.toDate)} ${lastMove.toTime}</div>` : ''}
                      ${phase === 'canceled' && ev.cancelReason ? `<div style="font-size:12px; color:var(--error); margin-top:4px;">${escapeHtml(ev.cancelReason)}</div>` : ''}
                    </div>
                  </div>
                  <div class="row-right">
                    <span class="price-tag tabular-nums" style="color:${phase === 'canceled' && !ev.excludeFromLost ? 'var(--error)' : 'var(--ink)'};">
                      ${phase === 'canceled' ? (ev.excludeFromLost ? '₪0' : '−' + formatILS(price)) : formatILS(price)}
                    </span>
                    <div class="row-actions">
                      ${payBadge}
                      ${phase === 'canceled'
                        ? `<button type="button" data-action="exclude" data-id="${ev.id}" class="btn btn-ghost btn-sm">${ev.excludeFromLost ? 'Count Lost' : 'Dismiss'}</button>
                           <button type="button" data-action="restore" data-id="${ev.id}" class="btn btn-secondary btn-sm">Restore</button>`
                        : `<button type="button" data-action="move" data-id="${ev.id}" class="btn btn-ghost btn-sm">Move</button>
                           <button type="button" data-action="cancel" data-id="${ev.id}" class="btn btn-danger-ghost btn-sm">Delete</button>`
                      }
                    </div>
                  </div>
                </div>
              `;
            }).join('')}</div>`
        }
      </section>

      <section class="card" style="overflow:hidden;">
        <button type="button" id="toggle-ignored-btn" style="width:100%; background:none; border:none; color:inherit; font:inherit; padding:13px 16px; display:flex; justify-content:space-between; align-items:center; gap:8px; cursor:pointer; text-align:left;">
          <div style="font-size:12px;">
            <strong>Ignored Personal Events (${ignored.length})</strong>
            <span style="color:var(--ink-muted); margin-left:6px;">Non-class colors filtered out automatically</span>
          </div>
          <span style="font-size:12px; color:var(--ink-muted); flex-shrink:0;">${state.ui.showIgnoredEvents ? 'Hide ▲' : 'Show ▼'}</span>
        </button>
        ${state.ui.showIgnoredEvents ? `
          <div class="list-divide" style="border-top:1px solid var(--border);">
            ${ignored.length === 0
              ? `<div style="padding:14px 16px; font-size:12px; color:var(--ink-muted);">No ignored personal events in this period.</div>`
              : ignored.map((ev) => {
                  const c = getColorMeta(ev.colorId);
                  return `
                    <div style="padding:10px 16px; display:flex; justify-content:space-between; align-items:center; gap:10px; font-size:12px; color:var(--ink-muted);">
                      <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                        <span class="color-dot" style="background:${c.hex}; margin-top:0;"></span>
                        <span class="truncate">${escapeHtml(ev.title)}</span>
                        <span class="badge badge-muted">${c.name}</span>
                      </div>
                      <span class="tabular-nums" style="flex-shrink:0;">${formatShortDate(ev.date)} ${ev.startTime}</span>
                    </div>
                  `;
                }).join('')
            }
          </div>
        ` : ''}
      </section>
    `;
  }

  function renderPaymentsTab(classes, metrics) {
    const completed = classes.filter((ev) => getClassPhase(ev) === 'completed');
    const unpaidMap = new Map();
    for (const ev of completed) {
      if (ev.paymentStatus !== 'unpaid') continue;
      const key = ev.calendar === 'employer' ? '__employer__' : (ev.student || ev.title);
      const label = ev.calendar === 'employer' ? state.settings.employerCalendarName : key;
      if (!unpaidMap.has(key)) {
        unpaidMap.set(key, { key, label, isEmployer: ev.calendar === 'employer', classes: [], totalILS: 0 });
      }
      const g = unpaidMap.get(key);
      g.classes.push(ev);
      g.totalILS += getClassPrice(ev);
    }
    const unpaidGroups = Array.from(unpaidMap.values()).sort((a, b) => b.totalILS - a.totalILS);
    const pFilter = state.ui.paymentFilter || 'all';
    const ledger = completed.filter((ev) => pFilter === 'all' || ev.paymentStatus === pFilter);

    return `
      <section class="three-col">
        <div class="kpi-card">
          <div class="kpi-label"><span>Collected (Paid)</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--success);">${formatILS(metrics.paidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.paidCount} paid ${metrics.paidCount === 1 ? 'class' : 'classes'}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Outstanding (Owed)</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--warning);">${formatILS(metrics.unpaidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.unpaidCount} unpaid across ${unpaidGroups.length} ${unpaidGroups.length === 1 ? 'account' : 'accounts'}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Collection Rate</span></div>
          <div class="kpi-value tabular-nums">${metrics.collectionRate}%</div>
          <div class="progress-track"><div class="progress-fill" style="width:${metrics.collectionRate}%; background:var(--success);"></div></div>
        </div>
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Unpaid Balances</h2>
            <p class="card-sub">Settle all unpaid classes for a student or third-party employer in one tap</p>
          </div>
        </div>
        ${unpaidGroups.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:13px; color:var(--success); font-weight:500;">All completed classes in this period are paid!</div>`
          : `<div class="list-divide">${unpaidGroups.map((g) => `
              <div class="row-item">
                <div class="min-w-0">
                  <div class="row-title-line">
                    <span class="row-title">${escapeHtml(g.label)}</span>
                    <span class="badge ${g.isEmployer ? 'badge-info' : 'badge-muted'}">${g.isEmployer ? 'Third-Party Payout' : 'Private Student'}</span>
                  </div>
                  <div class="row-meta tabular-nums">
                    ${g.classes.map((c) => `${formatShortDate(c.date)} (${c.durationMin}m · ${formatILS(getClassPrice(c))})`).join(' · ')}
                  </div>
                </div>
                <div class="row-right">
                  <span style="font-size:16px; font-weight:700; color:var(--warning);" class="tabular-nums">${formatILS(g.totalILS)}</span>
                  <button type="button" data-action="settle-group" data-group="${escapeHtml(g.key)}" data-count="${g.classes.length}" data-total="${g.totalILS}" class="btn btn-primary btn-sm">Mark All Paid</button>
                </div>
              </div>
            `).join('')}</div>`
        }
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <h2 class="card-title">Payment Ledger</h2>
          <div class="segmented">
            ${[['all', 'All'], ['unpaid', 'Unpaid'], ['paid', 'Paid']].map(([val, lbl]) => `
              <button type="button" data-pay-filter="${val}" class="seg-btn ${pFilter === val ? 'active' : ''}">${lbl}</button>
            `).join('')}
          </div>
        </div>
        ${ledger.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:12px; color:var(--ink-muted);">No completed classes match this filter.</div>`
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Student</th>
                    <th>Calendar</th>
                    <th class="text-right">Amount</th>
                    <th>Status</th>
                    <th class="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${ledger.map((ev) => `
                    <tr>
                      <td class="tabular-nums" style="white-space:nowrap;">${formatShortDate(ev.date)}<div style="color:var(--ink-muted);">${ev.startTime} (${ev.durationMin}m)</div></td>
                      <td><strong>${escapeHtml(ev.student || ev.title)}</strong>${ev.paymentNote ? `<div style="color:var(--ink-muted);">${escapeHtml(ev.paymentNote)}</div>` : ''}</td>
                      <td><span class="badge badge-muted">${ev.calendar === 'employer' ? 'Third-Party' : 'Personal'}</span></td>
                      <td class="text-right tabular-nums" style="font-weight:700; white-space:nowrap;">${formatILS(getClassPrice(ev))}</td>
                      <td style="white-space:nowrap;">
                        ${ev.paymentStatus === 'paid'
                          ? `<span class="badge badge-success">Paid · ${escapeHtml(ev.paymentMethod || 'Done')}</span>`
                          : ev.paymentStatus === 'waived'
                            ? `<span class="badge badge-muted">Waived</span>`
                            : `<span class="badge badge-warning">Unpaid</span>`
                        }
                      </td>
                      <td class="text-right" style="white-space:nowrap;">
                        <button type="button" data-action="pay" data-id="${ev.id}" class="btn btn-sm ${ev.paymentStatus === 'unpaid' ? 'btn-primary' : 'btn-ghost'}">
                          ${ev.paymentStatus === 'unpaid' ? 'Mark Paid' : 'Edit'}
                        </button>
                      </td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>`
        }
      </section>
    `;
  }

  function renderChangesTab(classes, metrics) {
    const stats = new Map();
    for (const ev of classes) {
      const name = ev.student || ev.title;
      if (!stats.has(name)) stats.set(name, { name, calendar: ev.calendar, total: 0, canceled: 0, moved: 0, lostILS: 0 });
      const s = stats.get(name);
      if (ev.status === 'canceled') {
        if (!ev.excludeFromLost) { s.total++; s.canceled++; s.lostILS += getClassPrice(ev); }
      } else {
        s.total++;
        if (ev.movedHistory && ev.movedHistory.length > 0) s.moved++;
      }
    }
    const rows = Array.from(stats.values()).filter((s) => s.canceled > 0 || s.moved > 0).sort((a, b) => b.lostILS - a.lostILS || b.canceled - a.canceled);

    return `
      <section class="three-col">
        <div class="kpi-card">
          <div class="kpi-label"><span>Total Lost Income</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--error);">−${formatILS(metrics.lostILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.canceledCount} canceled${metrics.excludedCanceledCount ? ` (${metrics.excludedCanceledCount} dismissed)` : ''}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Cancellation Rate</span></div>
          <div class="kpi-value tabular-nums">${metrics.cancelRate}%</div>
          <div class="kpi-foot">Of scheduled classes</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Rescheduled (Saved)</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--primary);">${metrics.rescheduledCount}</div>
          <div class="kpi-foot">Moved without losing income</div>
        </div>
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Cancellations &amp; Moves by Student</h2>
            <p class="card-sub">See which students cancel or reschedule most often</p>
          </div>
        </div>
        ${rows.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:12px; color:var(--ink-muted);">No cancellations or reschedules in this period.</div>`
          : `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Student</th>
                    <th>Calendar</th>
                    <th class="text-right">Canceled</th>
                    <th class="text-right">Moved</th>
                    <th class="text-right">Lost Income</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.map((s) => `
                    <tr>
                      <td><strong>${escapeHtml(s.name)}</strong></td>
                      <td><span class="badge badge-muted">${s.calendar === 'employer' ? 'Third-Party' : 'Personal'}</span></td>
                      <td class="text-right tabular-nums">${s.canceled} / ${s.total}</td>
                      <td class="text-right tabular-nums">${s.moved}</td>
                      <td class="text-right tabular-nums" style="font-weight:700; color:${s.lostILS > 0 ? 'var(--error)' : 'var(--ink-muted)'};">${s.lostILS > 0 ? '−' + formatILS(s.lostILS) : '₪0'}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>`
        }
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Change History Log</h2>
            <p class="card-sub">Every detected deletion, reschedule, and new class</p>
          </div>
        </div>
        ${state.changeLog.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:12px; color:var(--ink-muted);">No changes logged yet.</div>`
          : `<div class="list-divide">${state.changeLog.map((ch) => {
              const cls = ch.type === 'canceled' ? 'badge-error' : ch.type === 'rescheduled' ? 'badge-info' : 'badge-success';
              const lbl = ch.type === 'canceled' ? 'Canceled' : ch.type === 'rescheduled' ? 'Moved' : ch.type === 'restored' ? 'Restored' : 'Added';
              const linked = state.events.find((e) => e.id === ch.eventId);
              return `
                <div class="row-item">
                  <div class="min-w-0">
                    <div class="row-title-line">
                      <span class="badge ${cls}">${lbl}</span>
                      <strong>${escapeHtml(ch.student)}</strong>
                      <span style="font-size:12px; color:var(--ink-muted);" class="tabular-nums">${escapeHtml(ch.timestamp)}</span>
                    </div>
                    <div class="row-meta">${escapeHtml(ch.summary)} · ${escapeHtml(ch.detail)}</div>
                  </div>
                  <div class="row-right">
                    <span class="price-tag tabular-nums" style="color:${ch.deltaILS < 0 ? 'var(--error)' : ch.deltaILS > 0 ? 'var(--success)' : 'var(--ink-muted)'};">
                      ${ch.deltaILS < 0 ? '−' + formatILS(Math.abs(ch.deltaILS)) : ch.deltaILS > 0 ? '+' + formatILS(ch.deltaILS) : '₪0'}
                    </span>
                    ${linked && linked.status === 'canceled' ? `<button type="button" data-action="restore" data-id="${linked.id}" class="btn btn-secondary btn-sm">Restore</button>` : ''}
                  </div>
                </div>
              `;
            }).join('')}</div>`
        }
      </section>
    `;
  }

  function renderSettingsTab() {
    const s = state.settings;
    const connected = hasValidAccessToken();
    const origin = window.location.origin;

    return `
      <!-- Live Google Calendar Sync Setup -->
      <section class="card card-pad" style="display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap;">
          <div>
            <h2 class="card-title">Live Google Calendar Connection (Optional)</h2>
            <p class="card-sub">Connect your real Google Calendar read-only using your own free OAuth Web Client ID. Tokens stay in memory only.</p>
          </div>
          <span class="badge ${connected ? 'badge-success' : 'badge-muted'}">${connected ? 'Connected' : 'Not Connected'}</span>
        </div>

        ${gcalErrorMessage ? `<div class="alert-banner" role="alert">${escapeHtml(gcalErrorMessage)}</div>` : ''}

        <div class="form-grid-2">
          <label class="field">
            <span class="field-label">Google OAuth Web Client ID</span>
            <input id="set-gcal-client-id" type="text" value="${escapeHtml(s.googleClientId || '')}" placeholder="1234567890-abc.apps.googleusercontent.com" class="input" />
          </label>
          <div class="field">
            <span class="field-label">Authorized JavaScript Origin (paste into Google Cloud OAuth)</span>
            <div style="display:flex; gap:6px;">
              <input type="text" readonly value="${escapeHtml(origin)}" class="input" style="font-family:monospace; font-size:12px;" />
              <button type="button" id="btn-copy-origin" class="btn btn-secondary btn-sm">Copy</button>
            </div>
          </div>
        </div>

        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:10px;">
          <button type="button" id="btn-connect-gcal" class="gsi-material-button">
            <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
              <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
              <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
              <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
              <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
            </svg>
            <span>${connected ? 'Refresh Calendar List' : 'Connect Google Calendar'}</span>
          </button>
          ${connected ? `<button type="button" id="btn-live-sync" class="btn btn-primary btn-sm">Sync Live Events Now</button>` : ''}
          ${connected ? `<button type="button" id="btn-disconnect-gcal" class="btn btn-ghost btn-sm">Disconnect</button>` : ''}
        </div>

        ${availableGoogleCalendars.length > 0 ? `
          <div class="form-grid-2" style="padding-top:6px; border-top:1px solid var(--border);">
            <label class="field">
              <span class="field-label">Your Personal Calendar (filtered by class colors)</span>
              <select id="set-gcal-personal" class="select">
                <option value="">— None —</option>
                ${availableGoogleCalendars.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === s.personalGoogleCalendarId ? 'selected' : ''}>${escapeHtml(c.summary)}${c.primary ? ' (Primary)' : ''}</option>`).join('')}
              </select>
            </label>
            <label class="field">
              <span class="field-label">Third-Party / Employer Calendar (fixed rate)</span>
              <select id="set-gcal-employer" class="select">
                <option value="">— None —</option>
                ${availableGoogleCalendars.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === s.employerGoogleCalendarId ? 'selected' : ''}>${escapeHtml(c.summary)}</option>`).join('')}
              </select>
            </label>
          </div>
        ` : ''}
      </section>

      <div class="two-col">
        <!-- Personal Calendar Color Rules -->
        <section class="card card-pad col-6" style="display:flex; flex-direction:column; gap:12px;">
          <div>
            <h2 class="card-title">1. Personal Calendar — Class Colors &amp; Rates</h2>
            <p class="card-sub">Only checked colors are tracked as math classes. Unchecked colors stay ignored as personal events.</p>
          </div>
          <div style="display:flex; flex-direction:column; gap:8px;">
            ${GCAL_COLORS.slice(0, 8).map((c) => {
              const cfg = s.personalClassColors[c.id] || { enabled: false, label: `${c.name} Math`, rate: s.defaultPrivateRate };
              return `
                <div class="subtle-box" style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; font-size:12px;">
                  <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer; min-width:120px;">
                    <input type="checkbox" data-color-toggle="${c.id}" ${cfg.enabled ? 'checked' : ''} style="width:16px; height:16px; accent-color:var(--primary);" />
                    <span class="color-dot" style="background:${c.hex}; margin-top:0;"></span>
                    <strong>${c.name}</strong>
                  </label>
                  ${cfg.enabled ? `
                    <div style="display:flex; align-items:center; gap:6px; flex:1; justify-content:flex-end; min-width:190px;">
                      <input type="text" data-color-label="${c.id}" value="${escapeHtml(cfg.label)}" class="input" style="max-width:130px; min-height:32px; padding:4px 8px; font-size:12px;" aria-label="${c.name} label" />
                      <span style="color:var(--ink-muted);">₪</span>
                      <input type="number" min="0" step="5" data-color-rate="${c.id}" value="${cfg.rate}" class="input tabular-nums" style="width:74px; min-height:32px; padding:4px 8px; font-size:12px;" aria-label="${c.name} hourly rate" />
                      <span style="color:var(--ink-muted);">/hr</span>
                    </div>
                  ` : `<span style="color:var(--ink-muted);">Ignored (personal)</span>`}
                </div>
              `;
            }).join('')}
          </div>
        </section>

        <!-- Third-Party + Per-Student + Data Management -->
        <div class="col-6" style="display:flex; flex-direction:column; gap:14px;">
          <section class="card card-pad form-stack">
            <div>
              <h2 class="card-title">2. Third-Party / Employer Calendar</h2>
              <p class="card-sub">Fixed hourly rate applied automatically to all classes on the employer calendar.</p>
            </div>
            <div class="form-grid-2">
              <label class="field">
                <span class="field-label">Calendar Label</span>
                <input id="set-emp-name" type="text" value="${escapeHtml(s.employerCalendarName)}" class="input" />
              </label>
              <label class="field">
                <span class="field-label">Fixed Hourly Rate (₪/hr)</span>
                <input id="set-emp-rate" type="number" min="0" step="5" value="${s.employerHourlyRate}" class="input tabular-nums" />
              </label>
            </div>
            <label class="field">
              <span class="field-label">Employer Event Color</span>
              <select id="set-emp-color" class="select">
                ${GCAL_COLORS.map((c) => `<option value="${c.id}" ${c.id === s.employerColorId ? 'selected' : ''}>${c.name}</option>`).join('')}
              </select>
            </label>
          </section>

          <section class="card card-pad form-stack">
            <div>
              <h2 class="card-title">3. Student-Specific Rates (Private)</h2>
              <p class="card-sub">Overrides the color rate whenever the student's name matches the class title.</p>
            </div>
            <div style="display:flex; flex-direction:column; gap:6px;">
              ${(s.studentRates || []).length === 0
                ? `<div style="font-size:12px; color:var(--ink-muted);">No student overrides yet — color rates apply to all students.</div>`
                : s.studentRates.map((r) => `
                  <div class="subtle-box" style="display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:12px;">
                    <div class="min-w-0">
                      <strong class="truncate" style="display:block;">${escapeHtml(r.studentName)}</strong>
                      ${r.note ? `<span style="color:var(--ink-muted);">${escapeHtml(r.note)}</span>` : ''}
                    </div>
                    <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                      <strong class="tabular-nums">${formatILS(r.rate)}/hr</strong>
                      <button type="button" data-remove-student-rate="${r.id}" class="btn btn-danger-ghost btn-sm">Remove</button>
                    </div>
                  </div>
                `).join('')
              }
            </div>
            <form id="add-student-rate-form" class="form-grid-3">
              <input name="studentName" type="text" required placeholder="Student name" class="input" />
              <input name="rate" type="number" min="0" step="5" required placeholder="₪/hr" class="input tabular-nums" />
              <button type="submit" class="btn btn-primary btn-sm">Add Rate</button>
            </form>
          </section>

          <section class="card card-pad form-stack">
            <div>
              <h2 class="card-title">4. Data &amp; Phone Backup</h2>
              <p class="card-sub">All data stays saved on this device. Export a JSON backup anytime or switch between sample and fresh data.</p>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:8px;">
              <button type="button" id="btn-backup-json" class="btn btn-secondary btn-sm">Download Backup (JSON)</button>
              <label class="btn btn-ghost btn-sm" style="cursor:pointer;">
                Restore Backup
                <input id="input-restore-json" type="file" accept="application/json" class="hidden" />
              </label>
              <button type="button" data-action="start-fresh" class="btn btn-ghost btn-sm">Start Fresh (Empty)</button>
              <button type="button" id="btn-load-sample" class="btn btn-ghost btn-sm">Load Sample Data</button>
            </div>
          </section>
        </div>
      </div>
    `;
  }

  // ---- Master Render & Bindings ----
  function render() {
    const classes = getFilteredTrackedClasses();
    const metrics = computeMetrics(classes);

    document.getElementById('tab-count-classes').textContent = `(${classes.length})`;
    document.getElementById('tab-count-changes').textContent = `(${state.changeLog.length})`;

    const unpaidBadge = document.getElementById('tab-badge-unpaid');
    const mobileDot = document.getElementById('mobile-dot-unpaid');
    if (metrics.unpaidCount > 0) {
      unpaidBadge.textContent = formatILS(metrics.unpaidILS);
      unpaidBadge.classList.remove('hidden');
      mobileDot.classList.remove('hidden');
    } else {
      unpaidBadge.classList.add('hidden');
      mobileDot.classList.add('hidden');
    }

    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.ui.tab));
    document.querySelectorAll('[data-period]').forEach((b) => b.classList.toggle('active', b.dataset.period === state.ui.period));
    document.querySelectorAll('[data-calfilter]').forEach((b) => b.classList.toggle('active', b.dataset.calfilter === state.ui.calendarFilter));

    const main = document.getElementById('main-content');
    if (state.ui.tab === 'overview') main.innerHTML = renderOverview(classes, metrics);
    else if (state.ui.tab === 'classes') main.innerHTML = renderClassesTab(classes);
    else if (state.ui.tab === 'payments') main.innerHTML = renderPaymentsTab(classes, metrics);
    else if (state.ui.tab === 'changes') main.innerHTML = renderChangesTab(classes, metrics);
    else if (state.ui.tab === 'settings') main.innerHTML = renderSettingsTab();

    bindDynamicHandlers();
  }

  function bindDynamicHandlers() {
    const main = document.getElementById('main-content');

    main.querySelectorAll('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => { state.ui.tab = btn.dataset.jumpTab; saveState(); render(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    });

    main.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.action;
        const id = btn.dataset.id;
        if (a === 'move') openMoveModal(id);
        else if (a === 'cancel') openCancelModal(id);
        else if (a === 'restore') restoreEvent(id);
        else if (a === 'exclude') toggleExcludeFromLost(id);
        else if (a === 'pay') openPaymentModal(id);
        else if (a === 'settle-group') openSettleGroupModal(btn.dataset.group, Number(btn.dataset.count), Number(btn.dataset.total));
        else if (a === 'start-fresh') {
          const prevSettings = state.settings;
          state = createEmptyState();
          state.settings = prevSettings;
          saveState();
          render();
          showToast('Started fresh', 'Sample classes cleared — your rates & settings were kept', 'info');
        }
      });
    });

    main.querySelectorAll('[data-class-status]').forEach((btn) => {
      btn.addEventListener('click', () => { state.ui.classStatusFilter = btn.dataset.classStatus; saveState(); render(); });
    });

    const searchInput = main.querySelector('#class-search-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.ui.classSearch = e.target.value;
        saveState();
        const pos = e.target.selectionStart;
        render();
        const next = document.getElementById('class-search-input');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }

    const ignoredBtn = main.querySelector('#toggle-ignored-btn');
    if (ignoredBtn) {
      ignoredBtn.addEventListener('click', () => { state.ui.showIgnoredEvents = !state.ui.showIgnoredEvents; saveState(); render(); });
    }

    main.querySelectorAll('[data-pay-filter]').forEach((btn) => {
      btn.addEventListener('click', () => { state.ui.paymentFilter = btn.dataset.payFilter; saveState(); render(); });
    });

    // Settings bindings
    const gcalClientInput = main.querySelector('#set-gcal-client-id');
    if (gcalClientInput) {
      gcalClientInput.addEventListener('change', () => {
        state.settings.googleClientId = gcalClientInput.value.trim();
        gsiTokenClient = null;
        saveState();
        showToast('Saved Client ID', 'Tap Connect Google Calendar to authorize', 'info');
      });
    }
    const copyOriginBtn = main.querySelector('#btn-copy-origin');
    if (copyOriginBtn) {
      copyOriginBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(window.location.origin);
        showToast('Copied origin', window.location.origin, 'success');
      });
    }
    const connectBtn = main.querySelector('#btn-connect-gcal');
    if (connectBtn) connectBtn.addEventListener('click', connectGoogleCalendars);
    const liveSyncBtn = main.querySelector('#btn-live-sync');
    if (liveSyncBtn) liveSyncBtn.addEventListener('click', syncFromLiveGoogleCalendars);
    const disconnectBtn = main.querySelector('#btn-disconnect-gcal');
    if (disconnectBtn) {
      disconnectBtn.addEventListener('click', () => {
        clearAccessToken();
        availableGoogleCalendars = [];
        render();
        showToast('Disconnected Google Calendar', 'In-memory session token cleared', 'info');
      });
    }
    const selPersonal = main.querySelector('#set-gcal-personal');
    if (selPersonal) selPersonal.addEventListener('change', () => { state.settings.personalGoogleCalendarId = selPersonal.value; saveState(); });
    const selEmployer = main.querySelector('#set-gcal-employer');
    if (selEmployer) selEmployer.addEventListener('change', () => { state.settings.employerGoogleCalendarId = selEmployer.value; saveState(); });

    main.querySelectorAll('[data-color-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const cid = cb.dataset.colorToggle;
        const ex = state.settings.personalClassColors[cid] || { enabled: false, label: `${getColorMeta(cid).name} Math`, rate: state.settings.defaultPrivateRate };
        ex.enabled = cb.checked;
        state.settings.personalClassColors[cid] = ex;
        saveState();
        render();
      });
    });
    main.querySelectorAll('[data-color-label]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const cid = inp.dataset.colorLabel;
        if (state.settings.personalClassColors[cid]) { state.settings.personalClassColors[cid].label = inp.value.trim() || getColorMeta(cid).name; saveState(); render(); }
      });
    });
    main.querySelectorAll('[data-color-rate]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const cid = inp.dataset.colorRate;
        if (state.settings.personalClassColors[cid]) {
          state.settings.personalClassColors[cid].rate = Math.max(0, Number(inp.value) || 0);
          saveState();
          render();
          showToast('Rate updated', 'Matching classes recalculated', 'success');
        }
      });
    });

    const empName = main.querySelector('#set-emp-name');
    if (empName) empName.addEventListener('change', () => { state.settings.employerCalendarName = empName.value.trim() || 'Third-Party Calendar'; saveState(); render(); });
    const empRate = main.querySelector('#set-emp-rate');
    if (empRate) empRate.addEventListener('change', () => { state.settings.employerHourlyRate = Math.max(0, Number(empRate.value) || 0); saveState(); render(); showToast('Employer rate updated', `${formatILS(state.settings.employerHourlyRate)}/hr`, 'success'); });
    const empColor = main.querySelector('#set-emp-color');
    if (empColor) {
      empColor.addEventListener('change', () => {
        state.settings.employerColorId = empColor.value;
        state.events.forEach((ev) => { if (ev.calendar === 'employer') ev.colorId = empColor.value; });
        saveState();
        render();
      });
    }

    main.querySelectorAll('[data-remove-student-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.settings.studentRates = state.settings.studentRates.filter((r) => r.id !== btn.dataset.removeStudentRate);
        saveState();
        render();
      });
    });

    const addRateForm = main.querySelector('#add-student-rate-form');
    if (addRateForm) {
      addRateForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const studentName = String(fd.get('studentName') || '').trim();
        const rate = Math.max(0, Number(fd.get('rate')) || 0);
        if (!studentName) return;
        state.settings.studentRates.push({ id: 'sr-' + Date.now(), studentName, rate, note: '' });
        saveState();
        render();
        showToast(`Added student rate: ${studentName}`, `${formatILS(rate)}/hr`, 'success');
      });
    }

    const backupBtn = main.querySelector('#btn-backup-json');
    if (backupBtn) backupBtn.addEventListener('click', exportBackupJSON);
    const restoreInput = main.querySelector('#input-restore-json');
    if (restoreInput) {
      restoreInput.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const parsed = JSON.parse(String(reader.result));
            if (!parsed || !Array.isArray(parsed.events) || !parsed.settings) throw new Error('Invalid backup file.');
            state = parsed;
            saveState();
            render();
            showToast('Backup restored', `Loaded ${state.events.length} events`, 'success');
          } catch (err) {
            showToast('Restore failed', err.message, 'error');
          }
        };
        reader.readAsText(file);
      });
    }
    const sampleBtn = main.querySelector('#btn-load-sample');
    if (sampleBtn) {
      sampleBtn.addEventListener('click', () => {
        state = createDefaultState();
        saveState();
        render();
        showToast('Sample schedule loaded', 'Ready to test', 'info');
      });
    }
  }

  // ---- Header & Theme Controls ----
  function applySavedTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  }

  document.getElementById('btn-theme-toggle').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const next = current ? (current === 'dark' ? 'light' : 'dark') : (prefersDark ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
  });

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.tab = btn.dataset.tab;
      saveState();
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('[data-period]').forEach((btn) => {
    btn.addEventListener('click', () => { state.ui.period = btn.dataset.period; saveState(); render(); });
  });

  document.querySelectorAll('[data-calfilter]').forEach((btn) => {
    btn.addEventListener('click', () => { state.ui.calendarFilter = btn.dataset.calfilter; saveState(); render(); });
  });

  document.getElementById('btn-add-event').addEventListener('click', openAddEventModal);
  document.getElementById('btn-export-csv').addEventListener('click', exportCSV);

  document.getElementById('btn-sync-now').addEventListener('click', async () => {
    const icon = document.getElementById('sync-icon');
    icon.style.transition = 'transform 500ms ease';
    icon.style.transform = 'rotate(360deg)';
    setTimeout(() => { icon.style.transition = 'none'; icon.style.transform = 'rotate(0deg)'; }, 520);

    if (hasValidAccessToken() && (state.settings.personalGoogleCalendarId || state.settings.employerGoogleCalendarId)) {
      await syncFromLiveGoogleCalendars();
      return;
    }

    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    document.getElementById('sync-status-text').textContent = `Synced ${hh}:${mm} · 2 calendars`;
    state.ui.lastSyncedAt = now.toISOString();
    saveState();
    showToast('Snapshots up to date', 'Connect Google Calendar under Rates for live sync', 'success');
  });

  // ---- PWA Install Prompt & Service Worker ----
  let deferredInstallPrompt = null;
  const installBanner = document.getElementById('install-banner');
  const installBtn = document.getElementById('btn-install-app');
  const installSub = document.getElementById('install-banner-sub');
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (!isStandalone && !sessionStorage.getItem('ll_install_dismissed')) {
      installBanner.classList.remove('hidden');
    }
  });

  if (isIOS && !isStandalone && !sessionStorage.getItem('ll_install_dismissed')) {
    installSub.textContent = 'Tap Share → Add to Home Screen for full-screen access.';
    installBtn.textContent = 'How to Install';
    installBanner.classList.remove('hidden');
  }

  installBtn.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice.outcome === 'accepted') installBanner.classList.add('hidden');
    } else {
      openIosInstallModal();
    }
  });

  document.getElementById('btn-dismiss-install').addEventListener('click', () => {
    installBanner.classList.add('hidden');
    sessionStorage.setItem('ll_install_dismissed', '1');
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  applySavedTheme();
  render();
})();
