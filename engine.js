(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LessonLedgerEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Calendar Default ('default') + Official Google Calendar 11 event colors (IDs 1-11)
  const GCAL_COLORS = [
    { id: 'default', name: 'Calendar Default', hex: '#039BE5' },
    { id: '11', name: 'Tomato',    hex: '#D50000' },
    { id: '4',  name: 'Flamingo',  hex: '#E67C73' },
    { id: '6',  name: 'Tangerine', hex: '#F4511E' },
    { id: '5',  name: 'Banana',    hex: '#F6BF26' },
    { id: '2',  name: 'Sage',      hex: '#33B679' },
    { id: '10', name: 'Basil',     hex: '#0B8043' },
    { id: '7',  name: 'Peacock',   hex: '#039BE5' },
    { id: '9',  name: 'Blueberry', hex: '#3F51B5' },
    { id: '1',  name: 'Lavender',  hex: '#7986CB' },
    { id: '3',  name: 'Grape',     hex: '#8E24AA' },
    { id: '8',  name: 'Graphite',  hex: '#616161' }
  ];

  const PAYMENT_METHODS = ['Bit', 'PayBox', 'Bank Transfer', 'Cash', 'Employer Payout'];

  function toLocalISO(dt) {
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  }

  function formatILS(amount) {
    const rounded = Math.round((Number(amount) || 0) * 100) / 100;
    const formatted = Number.isInteger(rounded)
      ? rounded.toLocaleString('en-US')
      : rounded.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return `₪${formatted}`;
  }

  function formatHours(mins) {
    const h = (Number(mins) || 0) / 60;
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

  function getColorMeta(colorId, settings) {
    const id = colorId ? String(colorId) : 'default';
    if (id === 'default') {
      return {
        id: 'default',
        name: 'Calendar Default',
        hex: (settings && settings.personalCalendarColorHex) || '#039BE5'
      };
    }
    return GCAL_COLORS.find((c) => c.id === id) || GCAL_COLORS[0];
  }

  function createCleanState(nowDate = new Date()) {
    return {
      schemaVersion: 5,
      ui: {
        tab: 'overview',
        period: 'month',
        calendarFilter: 'all',
        classStatusFilter: 'all',
        classSearch: '',
        paymentFilter: 'all',
        showIgnoredEvents: false,
        lastSyncedAt: null
      },
      settings: {
        personalCalendarName: 'My Calendar',
        personalCalendarColorHex: '#039BE5',
        employerCalendarName: 'Third-Party Calendar',
        employerCalendarColorHex: '#3F51B5',
        employerColorId: '9',
        employerHourlyRate: 0,
        defaultPrivateRate: 0,
        googleClientId: '',
        personalGoogleCalendarId: '',
        employerGoogleCalendarId: '',
        personalClassColors: {},
        studentRates: []
      },
      events: [],
      changeLog: [],
      createdAt: nowDate.toISOString()
    };
  }

  const LEGACY_EXAMPLE_COLORS = {
    '2': { labels: ['1-on-1 Math'], rate: 180 },
    '7': { labels: ['5-Unit Bagrut', '5-Unit Bagrut Prep'], rate: 220 },
    '3': { labels: ['Small Group', 'Small Group (2-3)'], rate: 260 }
  };

  // Migrates any older state and strips untouched legacy mock/example data while keeping user customizations
  function migrateAndSanitizeState(raw, nowDate = new Date()) {
    const fresh = createCleanState(nowDate);
    if (!raw || typeof raw !== 'object') return fresh;

    const rawSchema = Number(raw.schemaVersion) || 1;
    const rawColors = (raw.settings && raw.settings.personalClassColors) || {};
    const cleanedColors = {};
    for (const [cid, cfg] of Object.entries(rawColors)) {
      if (!cfg) continue;
      const legacy = LEGACY_EXAMPLE_COLORS[cid];
      const isUntouchedExample = rawSchema < 5 && legacy && legacy.labels.includes(cfg.label) && Number(cfg.rate) === legacy.rate;
      if (isUntouchedExample) continue;
      cleanedColors[cid] = cfg;
    }

    const mergedSettings = {
      ...fresh.settings,
      ...(raw.settings || {}),
      personalClassColors: cleanedColors,
      studentRates: Array.isArray(raw.settings?.studentRates) ? raw.settings.studentRates : []
    };

    if (rawSchema < 5) {
      if (Number(mergedSettings.employerHourlyRate) === 135) mergedSettings.employerHourlyRate = 0;
      if (Number(mergedSettings.defaultPrivateRate) === 180) mergedSettings.defaultPrivateRate = 0;
    }

    // If the user previously had sample demo data from v1, wipe mock events/logs/mock student rates
    if (raw.ui && raw.ui.isSampleData === true) {
      mergedSettings.studentRates = mergedSettings.studentRates.filter(
        (r) => !['sr-1', 'sr-2', 'sr-3'].includes(r.id)
      );
      return {
        ...fresh,
        settings: mergedSettings
      };
    }

    const events = Array.isArray(raw.events) ? raw.events : [];
    const changeLog = Array.isArray(raw.changeLog) ? raw.changeLog : [];

    return {
      schemaVersion: 5,
      ui: {
        ...fresh.ui,
        ...(raw.ui || {}),
        tab: ['overview', 'classes', 'payments', 'changes', 'settings'].includes(raw.ui?.tab)
          ? raw.ui.tab
          : 'overview'
      },
      settings: mergedSettings,
      events,
      changeLog,
      createdAt: raw.createdAt || fresh.createdAt
    };
  }

  function isTrackedMathClass(ev, settings) {
    if (!ev) return false;
    if (ev.calendar === 'employer') return true;
    const cfg = settings?.personalClassColors?.[String(ev.colorId)];
    return Boolean(cfg && cfg.enabled);
  }

  function getHourlyRateInfo(ev, settings) {
    if (ev.calendar === 'employer') {
      return {
        rate: Number(settings.employerHourlyRate) || 0,
        source: 'Third-party fixed rate'
      };
    }
    const hay = `${ev.student || ''} ${ev.title || ''}`.toLowerCase();
    const studentMatch = (settings.studentRates || []).find(
      (r) => r.studentName && r.studentName.trim() && hay.includes(r.studentName.trim().toLowerCase())
    );
    if (studentMatch) {
      return {
        rate: Number(studentMatch.rate) || 0,
        source: `Student rate (${studentMatch.studentName})`
      };
    }
    const colorCfg = settings.personalClassColors?.[String(ev.colorId)];
    if (colorCfg && colorCfg.rate !== undefined && colorCfg.rate !== null) {
      return {
        rate: Number(colorCfg.rate) || 0,
        source: colorCfg.label || getColorMeta(ev.colorId).name
      };
    }
    return {
      rate: Number(settings.defaultPrivateRate) || 0,
      source: 'Default private rate'
    };
  }

  function getClassPrice(ev, settings) {
    const { rate } = getHourlyRateInfo(ev, settings);
    const mins = Number(ev.durationMin) || 0;
    return Math.round(((mins / 60) * rate) * 100) / 100;
  }

  function getClassPhase(ev, nowMs = Date.now()) {
    if (ev.status === 'canceled') return 'canceled';
    const [y, m, d] = ev.date.split('-').map(Number);
    const [hh, mm] = ev.startTime.split(':').map(Number);
    const end = new Date(y, m - 1, d, hh, mm + (Number(ev.durationMin) || 0));
    return end.getTime() <= nowMs ? 'completed' : 'scheduled';
  }

  function isInSelectedPeriod(dateStr, period, nowDate = new Date()) {
    if (period === 'all') return true;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const anchor = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    if (period === 'week') {
      const startOfWeek = new Date(anchor);
      startOfWeek.setDate(anchor.getDate() - anchor.getDay()); // Sunday start (Israel)
      startOfWeek.setHours(0, 0, 0, 0);
      const endOfWeek = new Date(startOfWeek);
      endOfWeek.setDate(startOfWeek.getDate() + 6);
      endOfWeek.setHours(23, 59, 59, 999);
      return dt >= startOfWeek && dt <= endOfWeek;
    }
    if (period === 'month') {
      return dt.getFullYear() === anchor.getFullYear() && dt.getMonth() === anchor.getMonth();
    }
    return true;
  }

  function filterTrackedClasses(state, nowDate = new Date()) {
    return state.events
      .filter((ev) => isTrackedMathClass(ev, state.settings))
      .filter((ev) => state.ui.calendarFilter === 'all' || ev.calendar === state.ui.calendarFilter)
      .filter((ev) => isInSelectedPeriod(ev.date, state.ui.period, nowDate))
      .sort((a, b) => (b.date + b.startTime).localeCompare(a.date + a.startTime));
  }

  function filterIgnoredPersonalEvents(state, nowDate = new Date()) {
    return state.events
      .filter((ev) => ev.calendar === 'personal' && !isTrackedMathClass(ev, state.settings))
      .filter((ev) => isInSelectedPeriod(ev.date, state.ui.period, nowDate))
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  }

  function computeMetrics(classes, settings, nowMs = Date.now()) {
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
      const price = getClassPrice(ev, settings);
      const phase = getClassPhase(ev, nowMs);
      const bucket = byCalendar[ev.calendar] || byCalendar.personal;

      if (ev.movedHistory && ev.movedHistory.length > 0 && phase !== 'canceled') {
        rescheduledCount++;
      }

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
    const collectionRate = earnedILS > 0 ? Math.round((Math.min(paidILS, earnedILS) / earnedILS) * 100) : 0;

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

  function makeTimestamp(nowDate = new Date()) {
    return `${toLocalISO(nowDate)} ${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
  }

  function extractStudentName(title) {
    const clean = String(title || 'Untitled Class').trim();
    const first = clean.split(/\s[—\-–|:]\s/)[0].trim();
    return first || clean;
  }

  /**
   * Reconciles a live Google Calendar events.list response against the local snapshot.
   * Detects:
   *  - Newly added events (preserving non-class personal events as ignored)
   *  - Moved/rescheduled events (same Google Calendar event ID, changed date/time/duration)
   *  - Deleted/canceled events (either status === 'cancelled' or vanished from the active window)
   *  - Restored events (previously canceled event reappearing as active)
   * Preserves paymentStatus, paymentMethod, paidAt, paymentNote across syncs.
   */
  function reconcileGoogleCalendarSync(state, calendarRole, googleItems, windowStartIso, windowEndIso, nowDate = new Date()) {
    const seenActiveIds = new Set();
    const explicitCancelledIds = new Set();
    const windowStartMs = new Date(windowStartIso).getTime();
    const windowEndMs = new Date(windowEndIso).getTime();
    const ts = makeTimestamp(nowDate);
    const todayIso = toLocalISO(nowDate);

    let addedTracked = 0;
    let ignoredPersonal = 0;
    let movedCount = 0;
    let canceledCount = 0;
    let restoredCount = 0;

    for (const item of googleItems || []) {
      if (!item || !item.id) continue;
      const eventId = `gcal:${calendarRole}:${item.id}`;

      if (item.status === 'cancelled') {
        explicitCancelledIds.add(eventId);
        continue;
      }

      // Skip all-day events (no dateTime)
      if (!item.start?.dateTime || !item.end?.dateTime) continue;

      const startDt = new Date(item.start.dateTime);
      const endDt = new Date(item.end.dateTime);
      if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime())) continue;

      seenActiveIds.add(eventId);

      const dateStr = toLocalISO(startDt);
      const startTime = `${String(startDt.getHours()).padStart(2, '0')}:${String(startDt.getMinutes()).padStart(2, '0')}`;
      const durationMin = Math.max(15, Math.round((endDt.getTime() - startDt.getTime()) / 60000));
      const title = String(item.summary || 'Untitled Class').trim();
      const student = extractStudentName(title);
      // Personal events with no individual colorId use the calendar's 'default' color (can be toggled on/off in Settings)
      const colorId = calendarRole === 'employer'
        ? String(item.colorId || state.settings.employerColorId)
        : String(item.colorId || 'default');

      const existing = state.events.find((e) => e.id === eventId);

      if (!existing) {
        const newEv = {
          id: eventId,
          source: 'gcal',
          calendar: calendarRole,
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
        if (isTrackedMathClass(newEv, state.settings)) {
          addedTracked++;
        } else {
          ignoredPersonal++;
        }
      } else {
        const wasCanceled = existing.status === 'canceled';
        const oldDate = existing.date;
        const oldTime = existing.startTime;
        const oldDur = existing.durationMin;
        const oldPrice = getClassPrice(existing, state.settings);

        existing.title = title;
        existing.student = student;
        existing.colorId = colorId;
        existing.date = dateStr;
        existing.startTime = startTime;
        existing.durationMin = durationMin;

        const trackedNow = isTrackedMathClass(existing, state.settings);

        if (wasCanceled) {
          existing.status = 'active';
          existing.cancelReason = null;
          existing.excludeFromLost = false;
          if (existing.paymentStatus === 'waived') existing.paymentStatus = 'unpaid';
          if (trackedNow) {
            const restoredPrice = getClassPrice(existing, state.settings);
            state.changeLog.unshift({
              id: `ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              timestamp: ts,
              type: 'restored',
              eventId: existing.id,
              student: existing.student,
              calendar: existing.calendar,
              summary: 'Reappeared in Google Calendar — restored to schedule',
              deltaILS: restoredPrice,
              detail: `${formatShortDate(dateStr)} ${startTime} (${durationMin}m)`
            });
            restoredCount++;
          }
        } else if (oldDate !== dateStr || oldTime !== startTime || oldDur !== durationMin) {
          existing.movedHistory = existing.movedHistory || [];
          existing.movedHistory.push({
            fromDate: oldDate,
            fromTime: oldTime,
            toDate: dateStr,
            toTime: startTime,
            detectedAt: todayIso
          });
          if (trackedNow) {
            const newPrice = getClassPrice(existing, state.settings);
            const diff = newPrice - oldPrice;
            const durNote = oldDur !== durationMin ? ` · ${oldDur}m → ${durationMin}m` : '';
            state.changeLog.unshift({
              id: `ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              timestamp: ts,
              type: 'rescheduled',
              eventId: existing.id,
              student: existing.student,
              calendar: existing.calendar,
              summary: diff === 0
                ? 'Moved in Google Calendar (₪0 lost)'
                : `Moved & duration changed (${diff > 0 ? '+' : '−'}${formatILS(Math.abs(diff))})`,
              deltaILS: diff,
              detail: `${formatShortDate(oldDate)} ${oldTime} → ${formatShortDate(dateStr)} ${startTime}${durNote}`
            });
            movedCount++;
          }
        }
      }
    }

    // Detect deleted/cancelled events within the synced window
    for (const ev of state.events) {
      if (ev.source !== 'gcal' || ev.calendar !== calendarRole || ev.status === 'canceled') continue;
      if (seenActiveIds.has(ev.id)) continue;

      const evDateTimeMs = new Date(`${ev.date}T${ev.startTime}:00`).getTime();
      const inWindow = evDateTimeMs >= windowStartMs && evDateTimeMs <= windowEndMs;
      const explicitlyCancelled = explicitCancelledIds.has(ev.id);

      if (!inWindow && !explicitlyCancelled) continue;

      if (isTrackedMathClass(ev, state.settings)) {
        const price = getClassPrice(ev, state.settings);
        ev.status = 'canceled';
        ev.cancelReason = 'Deleted from Google Calendar';
        ev.excludeFromLost = false;
        if (ev.paymentStatus === 'unpaid') ev.paymentStatus = 'waived';
        state.changeLog.unshift({
          id: `ch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: ts,
          type: 'canceled',
          eventId: ev.id,
          student: ev.student || ev.title,
          calendar: ev.calendar,
          summary: `Deleted from ${calendarRole === 'employer' ? 'Third-Party' : 'Personal'} calendar — logged as canceled`,
          deltaILS: -price,
          detail: `Original slot: ${formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin}m)`
        });
        canceledCount++;
      }
    }

    state.ui.lastSyncedAt = nowDate.toISOString();

    return { addedTracked, ignoredPersonal, movedCount, canceledCount, restoredCount };
  }

  function settleGroupPaymentsInState(state, groupKey, method, nowDate = new Date()) {
    const nowMs = nowDate.getTime();
    const todayIso = toLocalISO(nowDate);
    const unpaid = state.events.filter((ev) => {
      if (!isTrackedMathClass(ev, state.settings)) return false;
      if (!isInSelectedPeriod(ev.date, state.ui.period, nowDate)) return false;
      if (getClassPhase(ev, nowMs) !== 'completed' || ev.paymentStatus !== 'unpaid') return false;
      if (groupKey === '__employer__') return ev.calendar === 'employer';
      return ev.calendar === 'personal' && (ev.student || ev.title) === groupKey;
    });

    let totalILS = 0;
    for (const ev of unpaid) {
      ev.paymentStatus = 'paid';
      ev.paymentMethod = method;
      ev.paidAt = todayIso;
      totalILS += getClassPrice(ev, state.settings);
    }

    return { count: unpaid.length, totalILS };
  }

  return {
    GCAL_COLORS,
    PAYMENT_METHODS,
    toLocalISO,
    formatILS,
    formatHours,
    formatShortDate,
    addMinutesToTime,
    getColorMeta,
    createCleanState,
    migrateAndSanitizeState,
    isTrackedMathClass,
    getHourlyRateInfo,
    getClassPrice,
    getClassPhase,
    isInSelectedPeriod,
    filterTrackedClasses,
    filterIgnoredPersonalEvents,
    computeMetrics,
    reconcileGoogleCalendarSync,
    settleGroupPaymentsInState
  };
});
