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

  function getColorMeta(colorId, settings, ev) {
    const id = colorId ? String(colorId) : 'default';
    if (id === 'default') {
      const evHex = ev && ev.calendarColorHex;
      const fallbackHex = ev && ev.calendar === 'employer'
        ? (settings && settings.employerCalendarColorHex) || '#3F51B5'
        : (settings && settings.personalCalendarColorHex) || '#039BE5';
      return {
        id: 'default',
        name: (ev && ev.calendarName) ? `${ev.calendarName} (Default)` : 'Calendar Default',
        hex: evHex || fallbackHex
      };
    }
    return GCAL_COLORS.find((c) => c.id === id) || GCAL_COLORS[0];
  }

  function createCleanState(nowDate = new Date()) {
    return {
      schemaVersion: 9,
      ui: {
        tab: 'overview',
        period: 'month',
        calendarFilter: 'all',
        classStatusFilter: 'all',
        classSearch: '',
        paymentFilter: 'all',
        showIgnoredEvents: false,
        lastSyncedAt: null,
        lastYouTubeSyncedAt: null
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
        calendarConfigs: {},
        organizerRates: {},
        personalClassColors: {},
        rateGroups: [],
        studentRates: [],
        ignoredStudents: [],
        youtubeEnabled: false,
        youtubeChannelId: '',
        youtubeChannelTitle: '',
        youtubeUploadsPlaylistId: ''
      },
      events: [],
      youtubeVideos: [],
      changeLog: [],
      createdAt: nowDate.toISOString()
    };
  }

  const LEGACY_EXAMPLE_COLORS = {
    '2': { labels: ['1-on-1 Math'], rate: 180 },
    '7': { labels: ['5-Unit Bagrut', '5-Unit Bagrut Prep'], rate: 220 },
    '3': { labels: ['Small Group', 'Small Group (2-3)'], rate: 260 }
  };

  function isNoiseCalendar(cal) {
    if (!cal) return false;
    const id = String(cal.id || '').toLowerCase();
    const sum = String(cal.summary || '').toLowerCase().trim();
    if (cal.accessRole === 'freeBusyReader') return true;
    if (
      id.includes('#holiday@group.v.calendar.google.com') ||
      id.includes('#contacts@group.v.calendar.google.com') ||
      id.includes('#other@group.v.calendar.google.com') ||
      id.includes('jewish#holiday') ||
      id.includes('holidays@')
    ) return true;
    if (['birthdays', 'holidays in israel', 'jewish holidays', 'hebrew calendar'].includes(sum)) return true;
    return false;
  }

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
      calendarConfigs: (raw.settings && raw.settings.calendarConfigs && typeof raw.settings.calendarConfigs === 'object')
        ? { ...raw.settings.calendarConfigs }
        : {},
      organizerRates: (raw.settings && raw.settings.organizerRates && typeof raw.settings.organizerRates === 'object')
        ? { ...raw.settings.organizerRates }
        : {},
      personalClassColors: cleanedColors,
      rateGroups: Array.isArray(raw.settings?.rateGroups) ? raw.settings.rateGroups : [],
      studentRates: Array.isArray(raw.settings?.studentRates) ? raw.settings.studentRates : [],
      ignoredStudents: Array.isArray(raw.settings?.ignoredStudents)
        ? raw.settings.ignoredStudents.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean)
        : []
    };

    if (rawSchema < 5) {
      if (Number(mergedSettings.employerHourlyRate) === 135) mergedSettings.employerHourlyRate = 0;
      if (Number(mergedSettings.defaultPrivateRate) === 180) mergedSettings.defaultPrivateRate = 0;
    }

    // v6-v8 defaulted secondary calendars (like a synced third-party calendar) to 'ignore'.
    // Auto-enable non-holiday/non-birthday calendars once on upgrade to v9 so their events show up.
    if (rawSchema < 9 && mergedSettings.calendarConfigs) {
      for (const cal of Object.values(mergedSettings.calendarConfigs)) {
        if (cal && cal.mode === 'ignore' && !cal.userSetMode && !isNoiseCalendar(cal)) {
          cal.mode = 'personal';
        }
      }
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
    const youtubeVideos = Array.isArray(raw.youtubeVideos) ? raw.youtubeVideos : [];

    return {
      schemaVersion: 9,
      ui: {
        ...fresh.ui,
        ...(raw.ui || {}),
        tab: ['overview', 'classes', 'payments', 'changes', 'settings'].includes(raw.ui?.tab)
          ? raw.ui.tab
          : 'overview'
      },
      settings: mergedSettings,
      events,
      youtubeVideos,
      changeLog,
      createdAt: raw.createdAt || fresh.createdAt
    };
  }

  function getOrganizerRule(ev, settings) {
    if (!ev || !ev.organizerEmail || ev.organizerSelf) return null;
    const rule = settings?.organizerRates?.[String(ev.organizerEmail).toLowerCase()];
    return rule && rule.enabled ? rule : null;
  }

  function findRateGroup(settings, groupId) {
    if (!groupId || !settings || !Array.isArray(settings.rateGroups)) return null;
    return settings.rateGroups.find((g) => g.id === groupId) || null;
  }

  function upsertRateGroup(settings, { id, name, rate, isEmployer = false }) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    settings.rateGroups = Array.isArray(settings.rateGroups) ? settings.rateGroups : [];
    const numericRate = Math.max(0, Number(rate) || 0);
    const key = clean.toLowerCase();
    const existing = id
      ? settings.rateGroups.find((g) => g.id === id)
      : settings.rateGroups.find((g) => String(g.name || '').trim().toLowerCase() === key);
    if (existing) {
      existing.name = clean;
      existing.rate = numericRate;
      existing.isEmployer = Boolean(isEmployer);
      return existing;
    }
    const created = {
      id: 'rg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
      name: clean,
      rate: numericRate,
      isEmployer: Boolean(isEmployer)
    };
    settings.rateGroups.push(created);
    return created;
  }

  function deleteRateGroup(settings, groupId) {
    if (!settings) return;
    settings.rateGroups = (settings.rateGroups || []).filter((g) => g.id !== groupId);
    settings.studentRates = (settings.studentRates || []).filter((r) => {
      if (r.groupId !== groupId) return true;
      if (r.rate !== null && r.rate !== undefined && r.rate !== '') {
        delete r.groupId;
        return true;
      }
      return false;
    });
  }

  function getEffectiveCalendarRole(ev, settings) {
    if (!ev) return 'personal';
    const studentRule = findStudentRateRule(ev, settings);
    if (studentRule && studentRule.groupId) {
      const grp = findRateGroup(settings, studentRule.groupId);
      if (grp && grp.isEmployer) return 'employer';
    }
    const orgRule = getOrganizerRule(ev, settings);
    if (orgRule && orgRule.asEmployer !== false) return 'employer';
    if (ev.googleCalendarId && settings?.calendarConfigs?.[ev.googleCalendarId]) {
      const m = settings.calendarConfigs[ev.googleCalendarId].mode;
      if (m === 'employer' || m === 'personal') return m;
    }
    return ev.calendar === 'employer' ? 'employer' : 'personal';
  }

  function isTrackedMathClass(ev, settings) {
    if (!ev) return false;
    if (ev.googleCalendarId && settings?.calendarConfigs?.[ev.googleCalendarId]?.mode === 'ignore') {
      return false;
    }
    // Every timed event from any active calendar counts as a class (colors ignored completely),
    // unless the user marked that event/student name as "Not a class".
    return !isStudentIgnored(getStudentKey(ev), settings);
  }

  function getStudentKey(ev) {
    return String((ev && (ev.student || ev.title)) || '').trim().toLowerCase();
  }

  function isStudentIgnored(key, settings) {
    const k = String(key || '').trim().toLowerCase();
    if (!k) return false;
    const list = (settings && settings.ignoredStudents) || [];
    return list.includes(k);
  }

  function setStudentIgnored(settings, studentName, ignored) {
    const k = String(studentName || '').trim().toLowerCase();
    if (!k) return;
    settings.ignoredStudents = Array.isArray(settings.ignoredStudents) ? settings.ignoredStudents : [];
    const idx = settings.ignoredStudents.indexOf(k);
    if (ignored && idx < 0) settings.ignoredStudents.push(k);
    if (!ignored && idx >= 0) settings.ignoredStudents.splice(idx, 1);
  }

  function findStudentRateRule(ev, settings) {
    const rules = (settings && settings.studentRates) || [];
    if (!rules.length) return null;
    const evStudent = String(ev.student || '').trim().toLowerCase();
    const evTitle = String(ev.title || '').trim().toLowerCase();

    // 1. Exact match on student name or full event title (prevents "Dan" matching "Daniel" or "אור" matching "אורי")
    const exact = rules.find((r) => {
      const k = String(r.studentName || '').trim().toLowerCase();
      return k && (k === evStudent || k === evTitle);
    });
    if (exact) return exact;

    // 2. Fallback: title starts with "<studentName>" followed by space or punctuation separator
    const escapedSep = /[\s—\-–|:,()]/;
    return rules.find((r) => {
      const k = String(r.studentName || '').trim().toLowerCase();
      if (!k || !evTitle.startsWith(k)) return false;
      const nextChar = evTitle.charAt(k.length);
      return !nextChar || escapedSep.test(nextChar);
    }) || null;
  }

  function upsertStudentRate(settings, studentName, rate) {
    const clean = String(studentName || '').trim();
    if (!clean) return;
    settings.studentRates = Array.isArray(settings.studentRates) ? settings.studentRates : [];
    const key = clean.toLowerCase();
    const idx = settings.studentRates.findIndex((r) => String(r.studentName || '').trim().toLowerCase() === key);

    if (rate === null || rate === '' || rate === undefined) {
      if (idx >= 0) settings.studentRates.splice(idx, 1);
      return;
    }

    const numericRate = Math.max(0, Number(rate) || 0);
    if (idx >= 0) {
      settings.studentRates[idx].rate = numericRate;
      delete settings.studentRates[idx].groupId;
    } else {
      settings.studentRates.push({
        id: 'sr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        studentName: clean,
        rate: numericRate
      });
    }
  }

  function assignStudentToGroup(settings, studentName, groupId) {
    const clean = String(studentName || '').trim();
    if (!clean) return;
    settings.studentRates = Array.isArray(settings.studentRates) ? settings.studentRates : [];
    const key = clean.toLowerCase();
    const idx = settings.studentRates.findIndex((r) => String(r.studentName || '').trim().toLowerCase() === key);

    if (!groupId) {
      if (idx >= 0) {
        delete settings.studentRates[idx].groupId;
        if (settings.studentRates[idx].rate === null || settings.studentRates[idx].rate === undefined || settings.studentRates[idx].rate === '') {
          settings.studentRates.splice(idx, 1);
        }
      }
      return;
    }

    if (idx >= 0) {
      settings.studentRates[idx].groupId = groupId;
      settings.studentRates[idx].rate = null;
    } else {
      settings.studentRates.push({
        id: 'sr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        studentName: clean,
        groupId,
        rate: null
      });
    }
  }

  function getDetectedStudents(state, nowDate = new Date()) {
    const settings = state.settings || {};
    const nowMs = nowDate.getTime();
    const map = new Map();
    for (const ev of state.events || []) {
      if (ev.googleCalendarId && settings.calendarConfigs?.[ev.googleCalendarId]?.mode === 'ignore') continue;
      const name = String(ev.student || ev.title || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!map.has(key)) {
        const rule = findStudentRateRule(ev, settings);
        const rateInfo = getHourlyRateInfo(ev, settings);
        const validGroup = rule && rule.groupId ? findRateGroup(settings, rule.groupId) : null;
        map.set(key, {
          studentName: name,
          key,
          classCount: 0,
          upcomingCount: 0,
          customRate: (!validGroup && rule && rule.rate !== null && rule.rate !== undefined) ? Number(rule.rate) : null,
          groupId: validGroup ? validGroup.id : null,
          groupName: validGroup ? validGroup.name : '',
          effectiveRate: rateInfo.rate,
          rateSource: rateInfo.source,
          needsRate: Boolean(rateInfo.needsRate),
          calendarNames: [],
          ruleId: rule ? rule.id : null,
          ignored: isStudentIgnored(key, settings),
          lastDate: ''
        });
      }
      const row = map.get(key);
      if (ev.calendarName && !row.calendarNames.includes(ev.calendarName)) {
        row.calendarNames.push(ev.calendarName);
      }
      if (ev.status !== 'canceled') {
        row.classCount++;
        if (getClassPhase(ev, nowMs) === 'scheduled') row.upcomingCount++;
      }
      if (ev.date > row.lastDate) row.lastDate = ev.date;
    }

    // Include any manually configured student rates/assignments even if they have 0 synced classes yet
    for (const r of settings.studentRates || []) {
      const name = String(r.studentName || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!map.has(key)) {
        const validGroup = r.groupId ? findRateGroup(settings, r.groupId) : null;
        const effRate = validGroup ? Number(validGroup.rate) || 0 : (r.rate !== null && r.rate !== undefined ? Number(r.rate) : 0);
        map.set(key, {
          studentName: name,
          key,
          classCount: 0,
          upcomingCount: 0,
          customRate: (!validGroup && r.rate !== null && r.rate !== undefined) ? Number(r.rate) : null,
          groupId: validGroup ? validGroup.id : null,
          groupName: validGroup ? validGroup.name : '',
          effectiveRate: effRate,
          rateSource: validGroup ? validGroup.name : `Student rate (${name})`,
          needsRate: false,
          calendarNames: [],
          ruleId: r.id,
          ignored: isStudentIgnored(key, settings),
          lastDate: ''
        });
      }
    }

    return Array.from(map.values()).sort((a, b) =>
      (a.ignored - b.ignored) ||
      (b.needsRate - a.needsRate) ||
      b.classCount - a.classCount ||
      a.studentName.localeCompare(b.studentName));
  }

  function getStudentsNeedingRate(state) {
    return getDetectedStudents(state).filter((s) => !s.ignored && s.needsRate && s.classCount > 0);
  }

  function getHourlyRateInfo(ev, settings) {
    // 1. Explicit per-student rate OR assigned Rate Group (always wins, even on third-party calendars)
    const studentMatch = findStudentRateRule(ev, settings);
    if (studentMatch) {
      if (studentMatch.groupId) {
        const grp = findRateGroup(settings, studentMatch.groupId);
        if (grp) {
          return {
            rate: Number(grp.rate) || 0,
            source: grp.name,
            groupId: grp.id,
            isGroup: true
          };
        }
      }
      if (studentMatch.rate !== null && studentMatch.rate !== undefined && studentMatch.rate !== '') {
        return {
          rate: Number(studentMatch.rate) || 0,
          source: `Student rate (${studentMatch.studentName})`
        };
      }
    }

    // 2. External invite organizer rule
    const orgRule = getOrganizerRule(ev, settings);
    if (orgRule) {
      return {
        rate: Number(orgRule.rate) || 0,
        source: orgRule.label || `Invited by ${ev.organizerEmail}`
      };
    }

    // 3. Calendar-level fixed rate (e.g., if user sets one rate for their whole third-party calendar)
    const calCfg = ev.googleCalendarId ? settings?.calendarConfigs?.[ev.googleCalendarId] : null;
    if (calCfg && Number(calCfg.hourlyRate) > 0) {
      return {
        rate: Number(calCfg.hourlyRate),
        source: `${calCfg.summary || 'Calendar'} rate`
      };
    }
    const role = getEffectiveCalendarRole(ev, settings);
    if (role === 'employer' && Number(settings.employerHourlyRate) > 0) {
      return {
        rate: Number(settings.employerHourlyRate),
        source: 'Third-party fixed rate'
      };
    }

    // 4. Optional fallback rate
    const def = Number(settings.defaultPrivateRate) || 0;
    return {
      rate: def,
      source: def > 0 ? 'Default rate' : 'No rate set',
      needsRate: def <= 0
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
      .filter((ev) => state.ui.calendarFilter === 'all' || getEffectiveCalendarRole(ev, state.settings) === state.ui.calendarFilter)
      .filter((ev) => isInSelectedPeriod(ev.date, state.ui.period, nowDate))
      .sort((a, b) => (b.date + b.startTime).localeCompare(a.date + a.startTime));
  }

  function filterIgnoredPersonalEvents(state, nowDate = new Date()) {
    return state.events
      .filter((ev) => {
        if (ev.googleCalendarId && state.settings?.calendarConfigs?.[ev.googleCalendarId]?.mode === 'ignore') return false;
        return !isTrackedMathClass(ev, state.settings);
      })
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
      const role = getEffectiveCalendarRole(ev, settings);
      const bucket = byCalendar[role] || byCalendar.personal;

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
   * Supports multi-calendar metadata (calendarId, summary, backgroundColor) and external organizer tracking.
   */
  function reconcileGoogleCalendarSync(state, calendarRole, googleItems, windowStartIso, windowEndIso, nowDate = new Date(), calMeta = null) {
    const seenActiveIds = new Set();
    const explicitCancelledIds = new Set();
    const windowStartMs = new Date(windowStartIso).getTime();
    const windowEndMs = new Date(windowEndIso).getTime();
    const ts = makeTimestamp(nowDate);
    const todayIso = toLocalISO(nowDate);

    const calId = calMeta && calMeta.calendarId ? String(calMeta.calendarId) : '';
    const calSummary = calMeta && calMeta.summary ? String(calMeta.summary) : '';
    const calBgHex = calMeta && calMeta.backgroundColor ? String(calMeta.backgroundColor) : '';

    let addedTracked = 0;
    let ignoredPersonal = 0;
    let movedCount = 0;
    let canceledCount = 0;
    let restoredCount = 0;

    for (const item of googleItems || []) {
      if (!item || !item.id) continue;
      const eventId = calId ? `gcal:${calId}:${item.id}` : `gcal:${calendarRole}:${item.id}`;
      const legacyId = `gcal:${calendarRole}:${item.id}`;

      if (item.status === 'cancelled') {
        explicitCancelledIds.add(eventId);
        explicitCancelledIds.add(legacyId);
        continue;
      }

      if (!item.start?.dateTime || !item.end?.dateTime) continue;

      const startDt = new Date(item.start.dateTime);
      const endDt = new Date(item.end.dateTime);
      if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime())) continue;

      seenActiveIds.add(eventId);
      seenActiveIds.add(legacyId);

      const dateStr = toLocalISO(startDt);
      const startTime = `${String(startDt.getHours()).padStart(2, '0')}:${String(startDt.getMinutes()).padStart(2, '0')}`;
      const durationMin = Math.max(15, Math.round((endDt.getTime() - startDt.getTime()) / 60000));
      const title = String(item.summary || 'Untitled Class').trim();
      const student = extractStudentName(title);
      const colorId = item.colorId ? String(item.colorId) : 'default';
      const organizerEmail = (item.organizer && item.organizer.email) ? String(item.organizer.email).toLowerCase() : '';
      const organizerSelf = Boolean(item.organizer && item.organizer.self);

      const existing = state.events.find((e) => e.id === eventId || (e.id === legacyId && (!e.googleCalendarId || !calId || e.googleCalendarId === calId)));

      if (!existing) {
        const newEv = {
          id: eventId,
          source: 'gcal',
          calendar: calendarRole,
          googleCalendarId: calId,
          calendarName: calSummary,
          calendarColorHex: calBgHex,
          organizerEmail,
          organizerSelf,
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

        existing.id = eventId;
        existing.calendar = calendarRole;
        if (calId) existing.googleCalendarId = calId;
        if (calSummary) existing.calendarName = calSummary;
        if (calBgHex) existing.calendarColorHex = calBgHex;
        existing.organizerEmail = organizerEmail;
        existing.organizerSelf = organizerSelf;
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
              calendar: getEffectiveCalendarRole(existing, state.settings),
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
              calendar: getEffectiveCalendarRole(existing, state.settings),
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

    // Detect deleted/cancelled events within the synced window for this specific calendar
    for (const ev of state.events) {
      if (ev.source !== 'gcal' || ev.status === 'canceled') continue;
      const belongsToThisCal = calId
        ? (ev.googleCalendarId === calId || (!ev.googleCalendarId && ev.calendar === calendarRole))
        : (ev.calendar === calendarRole);
      if (!belongsToThisCal) continue;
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
          calendar: getEffectiveCalendarRole(ev, state.settings),
          summary: `Deleted from ${calSummary || (calendarRole === 'employer' ? 'Third-Party' : 'Personal')} — logged as canceled`,
          deltaILS: -price,
          detail: `Original slot: ${formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin}m)`
        });
        canceledCount++;
      }
    }

    state.ui.lastSyncedAt = nowDate.toISOString();
    if (Array.isArray(state.youtubeVideos) && state.youtubeVideos.length > 0) {
      matchYouTubeVideosToClasses(state);
    }

    return { addedTracked, ignoredPersonal, movedCount, canceledCount, restoredCount };
  }

  function settleGroupPaymentsInState(state, groupKey, method, nowDate = new Date()) {
    const nowMs = nowDate.getTime();
    const todayIso = toLocalISO(nowDate);
    const unpaid = state.events.filter((ev) => {
      if (!isTrackedMathClass(ev, state.settings)) return false;
      if (!isInSelectedPeriod(ev.date, state.ui.period, nowDate)) return false;
      if (getClassPhase(ev, nowMs) !== 'completed' || ev.paymentStatus !== 'unpaid') return false;
      const role = getEffectiveCalendarRole(ev, state.settings);
      if (groupKey === '__employer__') return role === 'employer';
      return role === 'personal' && (ev.student || ev.title) === groupKey;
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


  // ---- YouTube Class Recording Matching ----
  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isValidYMD(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  function formatYMD(y, m, d) {
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function calendarDayDiff(isoA, isoB) {
    const [ay, am, ad] = String(isoA).split('-').map(Number);
    const [by, bm, bd] = String(isoB).split('-').map(Number);
    return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86400000);
  }

  function parseDateFromVideoTitle(title, publishedAtIso) {
    const text = String(title || '');
    if (!text) return null;

    // 1. ISO: YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD
    const isoMatch = text.match(/(?<!\d)(20\d{2})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/);
    if (isoMatch) {
      const y = Number(isoMatch[1]);
      const m = Number(isoMatch[2]);
      const d = Number(isoMatch[3]);
      if (isValidYMD(y, m, d)) return formatYMD(y, m, d);
    }

    // 2. Israeli DMY with year: DD.MM.YYYY / DD/MM/YYYY / DD-MM-YY
    const dmyMatch = text.match(/(?<!\d)(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?!\d)/);
    if (dmyMatch) {
      let d = Number(dmyMatch[1]);
      let m = Number(dmyMatch[2]);
      let y = Number(dmyMatch[3]);
      if (y < 100) y += 2000;
      if (d <= 12 && m > 12) { const tmp = d; d = m; m = tmp; }
      if (isValidYMD(y, m, d)) return formatYMD(y, m, d);
    }

    // 3. Israeli DM without year: DD.MM or DD/MM (e.g. "Roni 27.12" or "רוני 5/1")
    const dmMatch = text.match(/(?<![\d:₪])(\d{1,2})[./](\d{1,2})(?![\d:])/);
    if (dmMatch) {
      let d = Number(dmMatch[1]);
      let m = Number(dmMatch[2]);
      if (d <= 12 && m > 12) { const tmp = d; d = m; m = tmp; }
      const pubDate = publishedAtIso ? new Date(publishedAtIso) : new Date();
      const baseYear = Number.isNaN(pubDate.getTime()) ? new Date().getFullYear() : pubDate.getFullYear();
      const refIso = Number.isNaN(pubDate.getTime()) ? toLocalISO(new Date()) : toLocalISO(pubDate);
      let bestIso = null;
      let bestAbsDiff = Infinity;
      for (const candY of [baseYear - 1, baseYear, baseYear + 1]) {
        if (!isValidYMD(candY, m, d)) continue;
        const candIso = formatYMD(candY, m, d);
        const absDiff = Math.abs(calendarDayDiff(candIso, refIso));
        if (absDiff < bestAbsDiff) {
          bestAbsDiff = absDiff;
          bestIso = candIso;
        }
      }
      if (bestIso) return bestIso;
    }

    return null;
  }

  function containsWholeWordUnicode(haystack, needle) {
    const cleanNeedle = String(needle || '').trim().toLowerCase();
    if (cleanNeedle.length < 2) return false;
    try {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(cleanNeedle)}(?![\\p{L}\\p{N}])`, 'u');
      return re.test(String(haystack || '').toLowerCase());
    } catch {
      return String(haystack || '').toLowerCase().includes(cleanNeedle);
    }
  }

  function scoreVideoMatch(ev, video) {
    if (!ev || !video) return null;
    const student = String(ev.student || extractStudentName(ev.title) || '').trim();
    if (student.length < 2) return null;

    const title = String(video.title || '');
    const fullMatch = containsWholeWordUnicode(title, student);
    const words = student.split(/\s+/).filter(Boolean);
    const firstName = words.length >= 2 && words[0].length >= 2 ? words[0] : '';
    const firstNameMatch = !fullMatch && firstName ? containsWholeWordUnicode(title, firstName) : false;

    if (!fullMatch && !firstNameMatch) return null;

    const titleDate = video.parsedDate || parseDateFromVideoTitle(title, video.publishedAt);
    const uploadDate = video.publishedAt && !Number.isNaN(new Date(video.publishedAt).getTime())
      ? toLocalISO(new Date(video.publishedAt))
      : null;

    if (titleDate) {
      const d = Math.abs(calendarDayDiff(titleDate, ev.date));
      if (d > 1) return null; // Explicit date in title disagrees with class date
      if (fullMatch && d === 0) return { score: 100, matchedBy: 'name+title-date' };
      if (fullMatch && d === 1) return { score: 75, matchedBy: 'name+title-date-near' };
      if (firstNameMatch && d === 0) return { score: 65, matchedBy: 'firstname+title-date' };
      return null;
    }

    if (!uploadDate) return null;
    const diff = calendarDayDiff(uploadDate, ev.date); // positive = uploaded after class
    if (fullMatch && diff === 0) return { score: 85, matchedBy: 'name+upload-date' };
    if (fullMatch && diff >= -1 && diff <= 3) return { score: 65 - Math.abs(diff) * 5, matchedBy: 'name+recent-upload' };
    return null;
  }

  function normalizeYouTubeVideoItem(item) {
    if (!item || typeof item !== 'object') return null;
    const videoId = String(
      item.contentDetails?.videoId ||
      item.snippet?.resourceId?.videoId ||
      item.videoId ||
      ''
    ).trim();
    if (!videoId) return null;
    const title = String(item.snippet?.title || item.title || '').trim();
    if (!title || title === 'Deleted video') return null;
    const publishedAt = String(
      item.contentDetails?.videoPublishedAt ||
      item.snippet?.publishedAt ||
      item.publishedAt ||
      ''
    ).trim();
    const privacyStatus = String(item.status?.privacyStatus || item.privacyStatus || 'unlisted').toLowerCase();
    const thumbnail = String(
      item.snippet?.thumbnails?.medium?.url ||
      item.snippet?.thumbnails?.default?.url ||
      item.thumbnail ||
      ''
    );
    const parsedDate = parseDateFromVideoTitle(title, publishedAt);
    return {
      videoId,
      title,
      publishedAt,
      privacyStatus,
      thumbnail,
      parsedDate,
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
    };
  }

  function matchYouTubeVideosToClasses(state) {
    const videos = Array.isArray(state.youtubeVideos) ? state.youtubeVideos : [];
    const videoMap = new Map(videos.map((v) => [v.videoId, v]));
    const usedVideoIds = new Set();
    const matchedEventIds = new Set();

    // 1. Reset auto-matches and honor explicit manual links/unlinks first
    for (const ev of state.events || []) {
      ev.youtubeVideo = null;
      if (ev.youtubeManualVideoId === '__none__') {
        matchedEventIds.add(ev.id);
      } else if (ev.youtubeManualVideoId && videoMap.has(ev.youtubeManualVideoId)) {
        const v = videoMap.get(ev.youtubeManualVideoId);
        ev.youtubeVideo = {
          videoId: v.videoId,
          title: v.title,
          url: v.url,
          publishedAt: v.publishedAt,
          privacyStatus: v.privacyStatus,
          matchedBy: 'manual'
        };
        usedVideoIds.add(v.videoId);
        matchedEventIds.add(ev.id);
      }
    }

    // 2. Score all eligible (tracked, non-canceled) events against remaining videos
    const candidates = [];
    for (const ev of state.events || []) {
      if (matchedEventIds.has(ev.id)) continue;
      if (ev.status === 'canceled') continue;
      if (!isTrackedMathClass(ev, state.settings)) continue;

      const evStartMs = new Date(`${ev.date}T${ev.startTime || '12:00'}:00`).getTime();
      for (const v of videos) {
        if (usedVideoIds.has(v.videoId)) continue;
        const m = scoreVideoMatch(ev, v);
        if (!m) continue;
        const pubMs = v.publishedAt ? new Date(v.publishedAt).getTime() : evStartMs;
        const timeDist = Number.isNaN(pubMs) ? 0 : Math.abs(pubMs - evStartMs);
        candidates.push({ ev, video: v, score: m.score, matchedBy: m.matchedBy, timeDist });
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.timeDist - b.timeDist);

    // 3. Greedy 1-to-1 assignment
    for (const c of candidates) {
      if (matchedEventIds.has(c.ev.id) || usedVideoIds.has(c.video.videoId)) continue;
      c.ev.youtubeVideo = {
        videoId: c.video.videoId,
        title: c.video.title,
        url: c.video.url,
        publishedAt: c.video.publishedAt,
        privacyStatus: c.video.privacyStatus,
        matchedBy: c.matchedBy
      };
      matchedEventIds.add(c.ev.id);
      usedVideoIds.add(c.video.videoId);
    }

    const matchedCount = (state.events || []).filter((e) => Boolean(e.youtubeVideo)).length;
    const unmatchedVideos = videos.filter((v) => !usedVideoIds.has(v.videoId));
    return { matchedCount, unmatchedVideos };
  }

  function reconcileYouTubeVideos(state, rawItems, nowDate = new Date()) {
    const byId = new Map();
    for (const item of rawItems || []) {
      const norm = normalizeYouTubeVideoItem(item);
      if (norm && !byId.has(norm.videoId)) {
        byId.set(norm.videoId, norm);
      }
    }
    const normalized = Array.from(byId.values()).sort((a, b) =>
      String(b.publishedAt || '').localeCompare(String(a.publishedAt || ''))
    );
    state.youtubeVideos = normalized;
    state.ui.lastYouTubeSyncedAt = nowDate.toISOString();
    const res = matchYouTubeVideosToClasses(state);
    return {
      totalVideos: normalized.length,
      matchedCount: res.matchedCount,
      unmatchedCount: res.unmatchedVideos.length,
      unmatchedVideos: res.unmatchedVideos
    };
  }

  function linkYouTubeVideoToEvent(state, eventId, videoId) {
    const ev = (state.events || []).find((e) => e.id === eventId);
    if (!ev) return null;
    if (videoId === '__none__') {
      ev.youtubeManualVideoId = '__none__';
    } else if (videoId) {
      ev.youtubeManualVideoId = String(videoId);
    } else {
      delete ev.youtubeManualVideoId;
    }
    return matchYouTubeVideosToClasses(state);
  }

  function getCompletedClassesWithoutVideo(classes, state, nowMs = Date.now()) {
    const hasSyncedYT = Boolean(state.ui?.lastYouTubeSyncedAt || (state.youtubeVideos && state.youtubeVideos.length > 0));
    if (!hasSyncedYT) return [];
    return (classes || []).filter((ev) => getClassPhase(ev, nowMs) === 'completed' && !ev.youtubeVideo);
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
    getEffectiveCalendarRole,
    isTrackedMathClass,
    isNoiseCalendar,
    findRateGroup,
    upsertRateGroup,
    deleteRateGroup,
    assignStudentToGroup,
    upsertStudentRate,
    getDetectedStudents,
    getStudentsNeedingRate,
    getStudentKey,
    isStudentIgnored,
    setStudentIgnored,
    extractStudentName,
    getHourlyRateInfo,
    getClassPrice,
    getClassPhase,
    isInSelectedPeriod,
    filterTrackedClasses,
    filterIgnoredPersonalEvents,
    computeMetrics,
    reconcileGoogleCalendarSync,
    settleGroupPaymentsInState,
    parseDateFromVideoTitle,
    scoreVideoMatch,
    reconcileYouTubeVideos,
    matchYouTubeVideosToClasses,
    linkYouTubeVideoToEvent,
    getCompletedClassesWithoutVideo
  };
});
