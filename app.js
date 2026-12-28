(function () {
  'use strict';

  const E = window.LessonLedgerEngine;
  if (!E) {
    console.error('LessonLedgerEngine failed to load.');
    return;
  }

  const STORAGE_KEY = 'lesson_ledger_pwa_v1';
  const THEME_KEY = 'lesson_ledger_theme';
  const GCAL_SCOPES = [
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.events.readonly'
  ];
  const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
  const YOUTUBE_API_ENABLE_URL = 'https://console.cloud.google.com/apis/library/youtube.googleapis.com?utm_source=antigravity';

  // ---- In-Memory Google OAuth Token (never persisted to localStorage) ----
  let gsiTokenClient = null;
  let gsiClientIdBound = '';
  let gsiScopesBound = '';
  let cachedAccessToken = null;
  let grantedScopes = '';
  let tokenExpiryTime = null;
  let inFlightTokenPromise = null;
  let pendingResolve = null;
  let pendingReject = null;
  let gcalErrorMessage = '';
  let youtubeErrorMessage = '';
  let availableGoogleCalendars = [];

  function hasValidAccessToken() {
    return Boolean(cachedAccessToken && tokenExpiryTime && Date.now() < tokenExpiryTime);
  }

  function hasYouTubeScope() {
    return hasValidAccessToken() && grantedScopes.includes('youtube');
  }

  function clearAccessToken() {
    cachedAccessToken = null;
    grantedScopes = '';
    tokenExpiryTime = null;
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    inFlightTokenPromise = null;
    if (rej) rej(new Error('Google session cleared.'));
  }

  function initGsiClient(clientId, includeYouTube = false) {
    if (!clientId || typeof window === 'undefined' || !window.google?.accounts?.oauth2) return false;
    const desiredScopes = (includeYouTube ? [...GCAL_SCOPES, YOUTUBE_SCOPE] : GCAL_SCOPES).join(' ');
    if (gsiTokenClient && gsiClientIdBound === clientId && gsiScopesBound === desiredScopes) return true;
    gsiTokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: desiredScopes,
      include_granted_scopes: true,
      callback: (res) => {
        const [resolve, reject] = [pendingResolve, pendingReject];
        pendingResolve = null;
        pendingReject = null;
        if (res.error) return reject?.(new Error(res.error_description || res.error));
        if (!res.access_token) return reject?.(new Error('No access token returned by Google.'));
        cachedAccessToken = res.access_token;
        grantedScopes = String(res.scope || desiredScopes);
        tokenExpiryTime = Date.now() + ((res.expires_in || 3599) - 300) * 1000;
        resolve?.(res.access_token);
      },
      error_callback: (err) => {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject?.(new Error(err.message || err.type || 'Google authorization popup was closed or blocked.'));
      }
    });
    gsiClientIdBound = clientId;
    gsiScopesBound = desiredScopes;
    return true;
  }

  async function requestGoogleToken(interactive = true, opts = {}) {
    const requireYouTube = Boolean(opts.requireYouTube);
    const forceConsent = Boolean(opts.forceConsent);
    if (!forceConsent && hasValidAccessToken() && (!requireYouTube || hasYouTubeScope())) {
      return cachedAccessToken;
    }
    if (!interactive) throw new Error('Not authenticated');
    const clientId = (state.settings.googleClientId || '').trim();
    if (!clientId) throw new Error('Paste your Google OAuth Client ID in Settings first.');
    const includeYouTube = requireYouTube || Boolean(state.settings.youtubeEnabled);
    if (!initGsiClient(clientId, includeYouTube)) throw new Error('Google sign-in script is still loading. Please try again.');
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
        const promptOpts = opts.prompt ? { prompt: opts.prompt } : (forceConsent ? { prompt: 'consent' } : {});
        gsiTokenClient.requestAccessToken(promptOpts);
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

  async function fetchGoogleApi(url, interactive = true, opts = {}) {
    const token = await requestGoogleToken(interactive, opts);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) {
      clearAccessToken();
      throw new Error('401 Unauthorized: Google session expired. Please reconnect.');
    }
    if (!res.ok) {
      const text = await res.text();
      const apiLabel = opts.requireYouTube ? 'YouTube API' : 'Google Calendar API';
      throw new Error(`${apiLabel} error (${res.status}): ${text || res.statusText}`);
    }
    return res.json();
  }

  async function syncYouTubeVideos(interactive = true, forceConsent = false, promptOverride = '') {
    youtubeErrorMessage = '';
    try {
      const chData = await fetchGoogleApi(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet,contentDetails&mine=true',
        interactive,
        { requireYouTube: true, forceConsent, prompt: promptOverride }
      );
      const channel = (chData.items || [])[0];
      if (!channel) {
        throw new Error('No YouTube channel found on this Google account. If your uploads are on a Brand Account or another account, tap Switch Account / Channel.');
      }
      const uploadsId = channel.contentDetails?.relatedPlaylists?.uploads || '';
      if (!uploadsId) {
        throw new Error('Could not find the uploads playlist for this YouTube channel.');
      }

      state.settings.youtubeEnabled = true;
      state.settings.youtubeChannelId = channel.id;
      state.settings.youtubeChannelTitle = channel.snippet?.title || 'My YouTube Channel';
      state.settings.youtubeUploadsPlaylistId = uploadsId;

      const cutoffMs = Date.now() - 75 * 86400000; // cover past + current + next month window
      const allItems = [];
      let pageToken = '';
      for (let page = 0; page < 4; page++) {
        const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails,status&playlistId=${encodeURIComponent(uploadsId)}&maxResults=50${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
        const pData = await fetchGoogleApi(url, interactive, { requireYouTube: true });
        const items = pData.items || [];
        allItems.push(...items);
        if (!pData.nextPageToken || items.length === 0) break;
        const lastItem = items[items.length - 1];
        const lastPub = lastItem.contentDetails?.videoPublishedAt || lastItem.snippet?.publishedAt;
        if (lastPub && new Date(lastPub).getTime() < cutoffMs) break;
        pageToken = pData.nextPageToken;
      }

      const res = E.reconcileYouTubeVideos(state, allItems, new Date());
      saveState();
      render();
      return {
        channelTitle: state.settings.youtubeChannelTitle,
        ...res
      };
    } catch (err) {
      const msg = err.message || String(err);
      if (msg.includes('accessNotConfigured') || msg.includes('SERVICE_DISABLED') || msg.includes('has not been used in project') || (msg.includes('403') && msg.toLowerCase().includes('youtube'))) {
        youtubeErrorMessage = 'YouTube Data API v3 is not enabled yet in your Google Cloud project. Tap "Enable YouTube API" below, enable it, then tap Connect YouTube again.';
      } else {
        youtubeErrorMessage = msg;
      }
      render();
      throw new Error(youtubeErrorMessage);
    }
  }

  async function refreshGoogleCalendarList(interactive = true) {
    const data = await fetchGoogleApi('https://www.googleapis.com/calendar/v3/users/me/calendarList', interactive);
    availableGoogleCalendars = (data.items || []).map((c) => ({
      id: c.id,
      summary: c.summaryOverride || c.summary || c.id,
      primary: Boolean(c.primary),
      accessRole: c.accessRole || 'reader',
      selected: c.selected !== false,
      backgroundColor: c.backgroundColor || '#039BE5'
    }));

    state.settings.calendarConfigs = state.settings.calendarConfigs || {};
    for (const cal of availableGoogleCalendars) {
      const existing = state.settings.calendarConfigs[cal.id];
      const noise = E.isNoiseCalendar(cal);
      if (!existing) {
        let initialMode = 'personal'; // auto-track all real calendars (blue + brown) by event/student name!
        if (noise || cal.selected === false) {
          initialMode = 'ignore';
        } else if (cal.id === state.settings.employerGoogleCalendarId) {
          initialMode = 'employer';
        }
        state.settings.calendarConfigs[cal.id] = {
          id: cal.id,
          summary: cal.summary,
          backgroundColor: cal.backgroundColor,
          primary: cal.primary,
          accessRole: cal.accessRole,
          mode: initialMode,
          userSetMode: false,
          hourlyRate: initialMode === 'employer' ? (Number(state.settings.employerHourlyRate) || 0) : 0
        };
      } else {
        existing.summary = cal.summary;
        existing.backgroundColor = cal.backgroundColor;
        existing.primary = cal.primary;
        existing.accessRole = cal.accessRole;
        if (cal.accessRole === 'freeBusyReader' && !existing.userSetMode) {
          existing.mode = 'ignore';
        }
      }
    }

    const personalCfg = Object.values(state.settings.calendarConfigs).find((c) => c.mode === 'personal');
    if (personalCfg) {
      state.settings.personalGoogleCalendarId = personalCfg.id;
      state.settings.personalCalendarName = personalCfg.summary;
      state.settings.personalCalendarColorHex = personalCfg.backgroundColor;
    }
    return availableGoogleCalendars;
  }

  async function connectGoogleCalendars() {
    gcalErrorMessage = '';
    try {
      const cals = await refreshGoogleCalendarList(true);
      saveState();
      render();
      // Immediately sync all enabled calendars so every class (including synced third-party calendars) appears in 1 tap!
      await syncFromLiveGoogleCalendars(true);
    } catch (err) {
      gcalErrorMessage = err.message || String(err);
      render();
      showToast('Connection failed', gcalErrorMessage, 'error');
    }
  }

  async function syncFromLiveGoogleCalendars(skipListRefresh = false) {
    gcalErrorMessage = '';
    try {
      // Always discover any newly synced/shared calendars if calendarList wasn't loaded this session yet
      if (!skipListRefresh && availableGoogleCalendars.length === 0) {
        await refreshGoogleCalendarList(true);
      }

      const configs = Object.values(state.settings.calendarConfigs || {}).filter(
        (c) => c && c.mode && c.mode !== 'ignore' && c.accessRole !== 'freeBusyReader'
      );

      const targets = configs.length > 0
        ? configs.map((c) => ({ role: c.mode === 'employer' ? 'employer' : 'personal', calId: c.id, summary: c.summary, backgroundColor: c.backgroundColor }))
        : [
            ...(state.settings.personalGoogleCalendarId ? [{ role: 'personal', calId: state.settings.personalGoogleCalendarId, summary: state.settings.personalCalendarName, backgroundColor: state.settings.personalCalendarColorHex }] : []),
            ...(state.settings.employerGoogleCalendarId && state.settings.employerGoogleCalendarId !== state.settings.personalGoogleCalendarId ? [{ role: 'employer', calId: state.settings.employerGoogleCalendarId, summary: state.settings.employerCalendarName, backgroundColor: state.settings.employerCalendarColorHex }] : [])
          ];

      if (targets.length === 0) {
        showToast('Select at least one calendar', 'Enable your calendars under Settings → Google Calendar Sync.', 'warning');
        state.ui.tab = 'settings';
        render();
        return;
      }

      const now = new Date();
      const timeMin = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString();
      const timeMax = new Date(now.getFullYear(), now.getMonth() + 2, 0, 23, 59, 59).toISOString();

      const totals = { addedTracked: 0, ignoredPersonal: 0, movedCount: 0, canceledCount: 0, restoredCount: 0 };
      const failedCals = [];

      for (const target of targets) {
        try {
          const allItems = [];
          let pageToken = '';
          for (let page = 0; page < 3; page++) {
            const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(target.calId)}/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
            const data = await fetchGoogleApi(url, true);
            allItems.push(...(data.items || []));
            if (!data.nextPageToken) break;
            pageToken = data.nextPageToken;
          }
          const diff = E.reconcileGoogleCalendarSync(state, target.role, allItems, timeMin, timeMax, now, {
            calendarId: target.calId,
            summary: target.summary,
            backgroundColor: target.backgroundColor
          });
          totals.addedTracked += diff.addedTracked;
          totals.ignoredPersonal += diff.ignoredPersonal;
          totals.movedCount += diff.movedCount;
          totals.canceledCount += diff.canceledCount;
          totals.restoredCount += diff.restoredCount;
        } catch (calErr) {
          failedCals.push(target.summary || target.calId);
        }
      }

      let ytSummary = '';
      if (state.settings.youtubeEnabled) {
        try {
          const yt = await syncYouTubeVideos(true, false);
          ytSummary = ` · ${yt.matchedCount} videos linked`;
        } catch (ytErr) {
          ytSummary = ' · YouTube sync needs attention (see Settings)';
        }
      }

      saveState();
      render();
      const syncedCount = targets.length - failedCals.length;
      if (failedCals.length > 0) {
        gcalErrorMessage = `Could not read events from: ${failedCals.join(', ')}. Make sure you have "See all event details" access.`;
        render();
      }
      showToast(
        `Synced ${syncedCount} ${syncedCount === 1 ? 'calendar' : 'calendars'}${state.settings.youtubeEnabled && !ytSummary.includes('attention') ? ' + YouTube' : ''}`,
        `${totals.addedTracked} new · ${totals.movedCount} moved · ${totals.canceledCount} canceled${ytSummary}`,
        failedCals.length > 0 ? 'warning' : 'success'
      );
    } catch (err) {
      gcalErrorMessage = err.message || String(err);
      render();
      showToast('Calendar sync failed', gcalErrorMessage, 'error');
    }
  }

  // ---- Persistent State (Zero Mock Data) ----
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return E.createCleanState();
      const migrated = E.migrateAndSanitizeState(JSON.parse(raw));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      return migrated;
    } catch {
      return E.createCleanState();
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

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function todayISO() {
    return E.toLocalISO(new Date());
  }

  // ---- Toast ----
  function showToast(title, subtitle, tone = 'info') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    const color = tone === 'error' ? 'var(--error)' : tone === 'success' ? 'var(--success)' : tone === 'warning' ? 'var(--warning)' : 'var(--primary)';
    el.className = 'toast';
    el.style.borderLeft = `3.5px solid ${color}`;
    el.innerHTML = `
      <div class="toast-title">${escapeHtml(title)}</div>
      ${subtitle ? `<div class="toast-sub">${escapeHtml(subtitle)}</div>` : ''}
    `;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 180ms ease';
      setTimeout(() => el.remove(), 200);
    }, 3400);
  }

  // ---- Mutations ----
  function pushChangeLog(entry) {
    const now = new Date();
    const ts = `${E.toLocalISO(now)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    state.changeLog.unshift({
      id: 'ch-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      timestamp: ts,
      ...entry
    });
  }

  function cancelEvent(eventId, reason = 'Deleted from calendar') {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status === 'canceled') return;
    const price = E.getClassPrice(ev, state.settings);
    ev.status = 'canceled';
    ev.cancelReason = reason;
    ev.excludeFromLost = false;
    if (ev.paymentStatus === 'unpaid') ev.paymentStatus = 'waived';
    if (state.youtubeVideos?.length) E.matchYouTubeVideosToClasses(state);
    pushChangeLog({
      type: 'canceled',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: `Canceled (${ev.calendar === 'employer' ? 'Third-Party' : 'Personal'})`,
      deltaILS: -price,
      detail: `${E.formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin}m) · ${reason}`
    });
    saveState();
    render();
    showToast(`Canceled: ${ev.student || ev.title}`, `Lost income: −${E.formatILS(price)}`, 'error');
  }

  function restoreEvent(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status !== 'canceled') return;
    const price = E.getClassPrice(ev, state.settings);
    ev.status = 'active';
    ev.cancelReason = null;
    ev.excludeFromLost = false;
    if (ev.paymentStatus === 'waived') ev.paymentStatus = 'unpaid';
    if (state.youtubeVideos?.length) E.matchYouTubeVideosToClasses(state);
    pushChangeLog({
      type: 'restored',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: 'Restored canceled class',
      deltaILS: price,
      detail: `${E.formatShortDate(ev.date)} ${ev.startTime} (${ev.durationMin}m)`
    });
    saveState();
    render();
    showToast(`Restored: ${ev.student || ev.title}`, `+${E.formatILS(price)}`, 'success');
  }

  function toggleExcludeFromLost(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev || ev.status !== 'canceled') return;
    ev.excludeFromLost = !ev.excludeFromLost;
    saveState();
    render();
    showToast(
      ev.excludeFromLost ? 'Dismissed mistake' : 'Counted as lost',
      ev.excludeFromLost ? 'Excluded from lost income stats' : 'Included in lost income stats',
      'info'
    );
  }

  function moveEvent(eventId, newDate, newStartTime, newDurationMin) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const oldPrice = E.getClassPrice(ev, state.settings);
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
    ev.movedHistory.push({ fromDate: oldDate, fromTime: oldTime, toDate: newDate, toTime: newStartTime, detectedAt: todayISO() });
    if (state.youtubeVideos?.length) E.matchYouTubeVideosToClasses(state);

    const diff = E.getClassPrice(ev, state.settings) - oldPrice;
    const durNote = oldDur !== ev.durationMin ? ` · ${oldDur}m → ${ev.durationMin}m` : '';
    pushChangeLog({
      type: 'rescheduled',
      eventId: ev.id,
      student: ev.student || ev.title,
      calendar: ev.calendar,
      summary: diff === 0 ? 'Rescheduled (₪0 lost)' : `Rescheduled (${diff > 0 ? '+' : '−'}${E.formatILS(Math.abs(diff))})`,
      deltaILS: diff,
      detail: `${E.formatShortDate(oldDate)} ${oldTime} → ${E.formatShortDate(newDate)} ${newStartTime}${durNote}`
    });
    saveState();
    render();
    showToast(`Moved: ${ev.student || ev.title}`, `${E.formatShortDate(oldDate)} ${oldTime} → ${E.formatShortDate(newDate)} ${newStartTime}`, 'info');
  }

  function setPaymentStatus(eventId, status, method = '', note = '') {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    ev.paymentStatus = status;
    if (status === 'paid') {
      ev.paymentMethod = method || (ev.calendar === 'employer' ? 'Employer Payout' : 'Bit');
      ev.paidAt = todayISO();
    } else {
      ev.paymentMethod = '';
      ev.paidAt = null;
    }
    if (note !== undefined && note !== null) ev.paymentNote = note;
    saveState();
    render();
    showToast(
      status === 'paid' ? `Marked Paid (${E.formatILS(E.getClassPrice(ev, state.settings))})` : `Marked ${status}`,
      `${ev.student || ev.title}${ev.paymentMethod ? ' · ' + ev.paymentMethod : ''}`,
      status === 'paid' ? 'success' : 'warning'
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

  function openMoveModal(eventId) {
    const ev = state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const rateInfo = E.getHourlyRateInfo(ev, state.settings);
    openModal('Move / Reschedule Class', `
      <form id="move-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">Currently ${E.formatShortDate(ev.date)} at ${ev.startTime} (${ev.durationMin}m · ${E.formatILS(E.getClassPrice(ev, state.settings))})</div>
        </div>
        <label class="field">
          <span class="field-label">New Date</span>
          <input name="date" type="date" value="${ev.date}" required class="input" />
        </label>
        <div class="form-grid-time">
          <label class="field">
            <span class="field-label">Start Time</span>
            <input name="startTime" type="time" value="${ev.startTime}" required class="input" />
          </label>
          <label class="field">
            <span class="field-label">Duration</span>
            <select name="durationMin" class="select">
              ${[30, 45, 60, 75, 90, 120].map((m) => `<option value="${m}" ${m === ev.durationMin ? 'selected' : ''}>${m}m (${E.formatILS((m / 60) * rateInfo.rate)})</option>`).join('')}
            </select>
          </label>
        </div>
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
    const price = E.getClassPrice(ev, state.settings);
    openModal('Cancel / Delete Class', `
      <form id="cancel-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${E.formatShortDate(ev.date)} at ${ev.startTime} (${ev.durationMin}m) · <strong style="color:var(--error);">−${E.formatILS(price)}</strong></div>
        </div>
        <label class="field">
          <span class="field-label">Reason</span>
          <select name="reason" class="select">
            <option value="Student canceled">Student canceled</option>
            <option value="Student canceled < 24h">Student canceled &lt; 24h</option>
            <option value="Tutor canceled">Tutor canceled</option>
            <option value="Deleted from calendar">Deleted from calendar</option>
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Keep</button>
          <button type="submit" class="btn btn-danger btn-sm">Confirm Cancel</button>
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
    const price = E.getClassPrice(ev, state.settings);
    const defaultMethod = ev.paymentMethod || (ev.calendar === 'employer' ? 'Employer Payout' : 'Bit');
    openModal('Payment Status', `
      <form id="pay-form" class="form-stack">
        <div class="subtle-box" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <div>
            <div style="font-weight:600;">${escapeHtml(ev.student || ev.title)}</div>
            <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${E.formatShortDate(ev.date)} · ${ev.durationMin}m</div>
          </div>
          <div style="font-size:17px; font-weight:700;" class="tabular-nums">${E.formatILS(price)}</div>
        </div>
        <label class="field">
          <span class="field-label">Status</span>
          <select name="status" id="pay-status-select" class="select">
            <option value="paid" ${ev.paymentStatus === 'paid' ? 'selected' : ''}>Paid</option>
            <option value="unpaid" ${ev.paymentStatus === 'unpaid' ? 'selected' : ''}>Unpaid (Owed)</option>
            <option value="waived" ${ev.paymentStatus === 'waived' ? 'selected' : ''}>Waived</option>
          </select>
        </label>
        <label id="pay-method-wrap" class="field">
          <span class="field-label">Method</span>
          <select name="method" class="select">
            ${E.PAYMENT_METHODS.map((m) => `<option value="${m}" ${m === defaultMethod ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <label class="field">
          <span class="field-label">Note (optional)</span>
          <input name="note" type="text" value="${escapeHtml(ev.paymentNote || '')}" placeholder="Optional payment note" class="input" />
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Save</button>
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
    openModal('Mark All Paid', `
      <form id="settle-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(label)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${count} unpaid ${count === 1 ? 'class' : 'classes'} · <strong style="color:var(--ink);" class="tabular-nums">${E.formatILS(totalILS)}</strong></div>
        </div>
        <label class="field">
          <span class="field-label">Payment Method</span>
          <select name="method" class="select">
            ${E.PAYMENT_METHODS.map((m) => `<option value="${m}" ${m === defaultMethod ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Mark ${E.formatILS(totalILS)} Paid</button>
        </div>
      </form>
    `, (root) => {
      root.querySelector('#settle-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const res = E.settleGroupPaymentsInState(state, groupKey, fd.get('method'));
        saveState();
        render();
        showToast(`Settled ${res.count} ${res.count === 1 ? 'class' : 'classes'}`, `${label} · ${E.formatILS(res.totalILS)}`, 'success');
        closeModal();
      });
    });
  }

  function openAddEventModal() {
    openModal('Add Class', `
      <form id="add-event-form" class="form-stack">
        <label class="field">
          <span class="field-label">Calendar</span>
          <select name="calendar" id="add-cal-select" class="select">
            <option value="personal">${escapeHtml(state.settings.personalCalendarName)} (Private)</option>
            <option value="employer">${escapeHtml(state.settings.employerCalendarName)} (${E.formatILS(state.settings.employerHourlyRate)}/hr)</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">Student Name</span>
          <input name="student" type="text" required placeholder="Enter student name" class="input" />
        </label>
        <label class="field">
          <span class="field-label">Topic (optional)</span>
          <input name="topic" type="text" placeholder="e.g., Calculus, Algebra" class="input" />
        </label>
        <label class="field">
          <span class="field-label">Date</span>
          <input name="date" type="date" value="${todayISO()}" required class="input" />
        </label>
        <div class="form-grid-time">
          <label class="field">
            <span class="field-label">Start Time</span>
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
        <div class="modal-foot">
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Add Class</button>
        </div>
      </form>
    `, (root) => {
      root.querySelector('#add-event-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const cal = fd.get('calendar');
        const student = String(fd.get('student') || '').trim();
        const topic = String(fd.get('topic') || '').trim();
        const colorId = cal === 'employer' ? state.settings.employerColorId : 'default';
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
        if (state.youtubeVideos?.length) E.matchYouTubeVideosToClasses(state);
        if (E.isTrackedMathClass(newEv, state.settings)) {
          const price = E.getClassPrice(newEv, state.settings);
          pushChangeLog({
            type: 'added',
            eventId: newEv.id,
            student: newEv.student,
            calendar: newEv.calendar,
            summary: `Added (${cal === 'employer' ? 'Third-Party' : 'Personal'})`,
            deltaILS: price,
            detail: `${E.formatShortDate(newEv.date)} ${newEv.startTime} (${newEv.durationMin}m · ${E.formatILS(price)})`
          });
          showToast(`Added: ${newEv.student}`, `${E.formatShortDate(newEv.date)} · ${E.formatILS(price)}`, 'success');
        } else {
          showToast(`Added to "Not a class" list`, `${newEv.student} is marked as not a class in Settings → Students & Rates`, 'info');
        }
        saveState();
        render();
        closeModal();
      });
    });
  }

  // ---- Export & Backup ----
  function exportCSV() {
    const classes = E.filterTrackedClasses(state);
    const headers = ['Date', 'Start', 'End', 'Duration (min)', 'Calendar', 'Google Calendar', 'Student', 'Title', 'Hourly Rate (ILS)', 'Amount (ILS)', 'Status', 'Payment Status', 'Payment Method', 'Paid Date', 'Cancel Reason', 'YouTube Video'];
    const rows = classes.map((ev) => {
      const { rate } = E.getHourlyRateInfo(ev, state.settings);
      const price = E.getClassPrice(ev, state.settings);
      return [
        ev.date, ev.startTime, E.addMinutesToTime(ev.startTime, ev.durationMin), ev.durationMin,
        ev.calendar === 'employer' ? state.settings.employerCalendarName : state.settings.personalCalendarName,
        ev.calendarName || '', ev.student, ev.title, rate,
        ev.status === 'canceled' && ev.excludeFromLost ? 0 : price,
        E.getClassPhase(ev), ev.paymentStatus, ev.paymentMethod || '', ev.paidAt || '', ev.cancelReason || '', (ev.youtubeVideo && ev.youtubeVideo.url) || ''
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
    });
    downloadFile('\uFEFF' + [headers.join(','), ...rows].join('\n'), `lessonledger-${state.ui.period}-${todayISO()}.csv`, 'text/csv;charset=utf-8;');
    showToast('Exported CSV', `${classes.length} classes exported`, 'success');
  }

  function exportBackupJSON() {
    downloadFile(JSON.stringify(state, null, 2), `lessonledger-backup-${todayISO()}.json`, 'application/json');
    showToast('Backup downloaded', 'Saved JSON backup file', 'success');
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

  // ---- Views ----
  function renderCalendarBarRow(name, subtitle, b, maxTotal) {
    const wPaid = (b.paid / maxTotal) * 100;
    const wUnpaid = (b.unpaid / maxTotal) * 100;
    const wProj = (b.projected / maxTotal) * 100;
    const wLost = (b.lost / maxTotal) * 100;
    return `
      <div style="display:flex; flex-direction:column; gap:6px;">
        <div style="display:flex; justify-content:space-between; align-items:baseline; gap:8px; flex-wrap:wrap; font-size:12px;">
          <div>
            <strong>${escapeHtml(name)}</strong>
            <span style="color:var(--ink-muted); margin-left:6px;">${escapeHtml(subtitle)}</span>
          </div>
          <div class="tabular-nums" style="font-weight:700;">
            ${E.formatILS(b.earned + b.projected)}
            ${b.lost > 0 ? `<span style="color:var(--error); font-weight:500; margin-left:4px;">(−${E.formatILS(b.lost)})</span>` : ''}
          </div>
        </div>
        <div class="stacked-bar">
          ${wPaid > 0 ? `<div style="width:${wPaid}%; background:var(--success);"></div>` : ''}
          ${wUnpaid > 0 ? `<div style="width:${wUnpaid}%; background:var(--warning);"></div>` : ''}
          ${wProj > 0 ? `<div style="width:${wProj}%; background:var(--primary);"></div>` : ''}
          ${wLost > 0 ? `<div style="width:${wLost}%; background:var(--error); opacity:0.75;"></div>` : ''}
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:3px 12px; font-size:12px; color:var(--ink-muted);" class="tabular-nums">
          <span>${b.completedCount} done (${E.formatILS(b.earned)})</span>
          <span>${b.scheduledCount} upcoming (${E.formatILS(b.projected)})</span>
          <span>${b.canceledCount} canceled</span>
        </div>
      </div>
    `;
  }

  function renderOverview(classes, metrics) {
    const hasAnyClasses = state.events.some((ev) => E.isTrackedMathClass(ev, state.settings));

    if (!hasAnyClasses) {
      return `
        <section class="kpi-grid" aria-label="Income summary">
          <div class="kpi-card">
            <div class="kpi-label">Earned</div>
            <div class="kpi-value tabular-nums">₪0</div>
            <div class="kpi-foot">0 classes</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Unpaid</div>
            <div class="kpi-value tabular-nums">₪0</div>
            <div class="kpi-foot">0 owed</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Upcoming</div>
            <div class="kpi-value tabular-nums">₪0</div>
            <div class="kpi-foot">0 scheduled</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Lost</div>
            <div class="kpi-value tabular-nums">₪0</div>
            <div class="kpi-foot">0 canceled</div>
          </div>
        </section>

        <section class="card">
          <div class="empty-state">
            <div class="empty-icon" aria-hidden="true">₪</div>
            <h2 class="empty-title">Your schedule is clean and ready</h2>
            <p class="empty-text">Connect your Google Calendar (Personal + Third-Party) to automatically track classes, moves, cancellations, and payments—or add a class manually.</p>
            <div class="empty-actions">
              <button type="button" data-jump-tab="settings" class="btn btn-primary btn-full">Connect Google Calendar</button>
              <button type="button" data-action="open-add" class="btn btn-secondary btn-full">Add Class Manually</button>
            </div>
          </div>
        </section>
      `;
    }

    const maxCalTotal = Math.max(
      metrics.byCalendar.personal.earned + metrics.byCalendar.personal.projected + metrics.byCalendar.personal.lost,
      metrics.byCalendar.employer.earned + metrics.byCalendar.employer.projected + metrics.byCalendar.employer.lost,
      1
    );
    const upcoming = classes
      .filter((ev) => E.getClassPhase(ev) === 'scheduled')
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime))
      .slice(0, 5);
    const recentChanges = state.changeLog.slice(0, 4);

    return `
      ${renderNeedsRateBanner()}
      ${renderMissingVideoBanner(classes)}
      <section class="kpi-grid" aria-label="Income overview">
        <div class="kpi-card">
          <div class="kpi-label"><span>Earned</span></div>
          <div class="kpi-value tabular-nums">${E.formatILS(metrics.earnedILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.earnedCount} done · ${E.formatHours(metrics.earnedMin)}</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label"><span>Paid</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--success);">${E.formatILS(metrics.paidILS)}</div>
          <div class="progress-track"><div class="progress-fill" style="width:${metrics.collectionRate}%; background:var(--success);"></div></div>
          <div class="kpi-foot tabular-nums">${metrics.collectionRate}% collected</div>
        </div>

        <button type="button" data-jump-tab="payments" class="kpi-card clickable">
          <div class="kpi-label"><span>Unpaid</span><span style="color:var(--link);">→</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--warning);">${E.formatILS(metrics.unpaidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.unpaidCount} owed</div>
        </button>

        <div class="kpi-card">
          <div class="kpi-label"><span>Upcoming</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--primary);">${E.formatILS(metrics.projectedILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.projectedCount} left · ${E.formatHours(metrics.projectedMin)}</div>
        </div>

        <button type="button" data-jump-tab="changes" class="kpi-card clickable span-2-mobile">
          <div class="kpi-label"><span>Lost (Canceled)</span><span style="color:var(--link);">Stats →</span></div>
          <div class="kpi-value tabular-nums" style="color:var(--error);">−${E.formatILS(metrics.lostILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.canceledCount} lost (${metrics.cancelRate}%) · ${metrics.rescheduledCount} moved</div>
        </button>
      </section>

      <section class="two-col">
        <div class="card card-pad col-7" style="display:flex; flex-direction:column; gap:14px;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
            <div>
              <h2 class="card-title">By Calendar</h2>
              <p class="card-sub">Forecast: <strong style="color:var(--ink);" class="tabular-nums">${E.formatILS(metrics.totalForecastILS)}</strong></p>
            </div>
            <div class="legend">
              <span class="legend-item"><span class="legend-swatch" style="background:var(--success);"></span>Paid</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--warning);"></span>Unpaid</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--primary);"></span>Upcoming</span>
              <span class="legend-item"><span class="legend-swatch" style="background:var(--error);"></span>Lost</span>
            </div>
          </div>

          ${state.ui.calendarFilter !== 'employer' ? renderCalendarBarRow(state.settings.personalCalendarName, 'Private rates', metrics.byCalendar.personal, maxCalTotal) : ''}
          ${state.ui.calendarFilter !== 'personal' ? renderCalendarBarRow(state.settings.employerCalendarName, `${E.formatILS(state.settings.employerHourlyRate)}/hr fixed`, metrics.byCalendar.employer, maxCalTotal) : ''}
        </div>

        <div class="card card-pad col-5" style="display:flex; flex-direction:column; gap:10px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <h2 class="card-title">Recent Changes</h2>
            <button type="button" data-jump-tab="changes" class="link-btn">View all</button>
          </div>
          ${recentChanges.length === 0
            ? `<p style="font-size:12px; color:var(--ink-muted); margin:12px 0; text-align:center;">No calendar changes logged yet.</p>`
            : `<div style="display:flex; flex-direction:column; gap:8px;">
                ${recentChanges.map((ch) => {
                  const cls = ch.type === 'canceled' ? 'badge-error' : ch.type === 'rescheduled' ? 'badge-info' : 'badge-success';
                  const lbl = ch.type === 'canceled' ? 'Canceled' : ch.type === 'rescheduled' ? 'Moved' : ch.type === 'restored' ? 'Restored' : 'Added';
                  return `
                    <div class="subtle-box" style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; font-size:12px;">
                      <div class="min-w-0">
                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                          <span class="badge ${cls}">${lbl}</span>
                          <strong class="truncate">${escapeHtml(ch.student)}</strong>
                        </div>
                        <div style="color:var(--ink-muted); margin-top:4px;">${escapeHtml(ch.detail)}</div>
                      </div>
                      <span class="tabular-nums" style="font-weight:700; flex-shrink:0; color:${ch.deltaILS < 0 ? 'var(--error)' : ch.deltaILS > 0 ? 'var(--success)' : 'var(--ink-muted)'};">
                        ${ch.deltaILS < 0 ? '−' + E.formatILS(Math.abs(ch.deltaILS)) : ch.deltaILS > 0 ? '+' + E.formatILS(ch.deltaILS) : '₪0'}
                      </span>
                    </div>
                  `;
                }).join('')}
              </div>`
          }
        </div>
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <h2 class="card-title">Upcoming Classes</h2>
          <button type="button" data-jump-tab="classes" class="link-btn">All classes →</button>
        </div>
        ${upcoming.length === 0
          ? `<div style="padding:20px; text-align:center; font-size:12px; color:var(--ink-muted);">No upcoming classes in this period.</div>`
          : `<div class="list-divide">${upcoming.map((ev) => renderClassCard(ev, true)).join('')}</div>`
        }
      </section>
    `;
  }

  function renderNeedsRateBanner() {
    const missing = E.getStudentsNeedingRate(state);
    if (!missing.length) return '';
    const names = missing.slice(0, 4).map((m) => escapeHtml(m.studentName)).join(', ') + (missing.length > 4 ? ` +${missing.length - 4} more` : '');
    return `
      <section class="card card-pad" style="border-color:var(--warning); display:flex; flex-direction:column; gap:8px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <strong style="font-size:14px;">${missing.length} ${missing.length === 1 ? 'student needs' : 'students need'} a rate</strong>
          <button type="button" data-jump-tab="settings" class="btn btn-primary btn-sm">Set rates</button>
        </div>
        <div style="font-size:12px; color:var(--ink-muted);">${names} — their classes count as ₪0 until you set a ₪/hr. Not a class? Mark it in Settings → Students &amp; Rates.</div>
      </section>
    `;
  }

  function openStudentRateModal(ev) {
    const name = String(ev.student || ev.title || '').trim();
    const key = name.toLowerCase();
    const current = (state.settings.studentRates || []).find((r) => String(r.studentName || '').trim().toLowerCase() === key);
    const groups = state.settings.rateGroups || [];
    const currentGroupId = (current && current.groupId && E.findRateGroup(state.settings, current.groupId)) ? current.groupId : '';
    const count = state.events.filter((e) => E.getStudentKey(e) === key).length;
    openModal(`Rate for ${name}`, `
      <form id="student-rate-form" class="form-stack">
        <p style="font-size:13px; color:var(--ink-muted); margin:0;">Applies to all ${count} ${count === 1 ? 'class' : 'classes'} named "${escapeHtml(name)}" — past, upcoming and canceled.</p>
        ${groups.length > 0 ? `
          <label class="field">
            <span class="field-label">Rate Group</span>
            <select name="groupId" id="modal-rate-group" class="select">
              <option value="" ${!currentGroupId ? 'selected' : ''}>Custom hourly rate</option>
              ${groups.map((g) => `<option value="${escapeHtml(g.id)}" ${currentGroupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)} (${E.formatILS(g.rate)}/hr)</option>`).join('')}
            </select>
          </label>
        ` : ''}
        <label class="field" id="modal-custom-rate-wrap">
          <span class="field-label">Hourly rate (₪/hr)</span>
          <input name="rate" type="number" min="0" step="5" inputmode="decimal" class="input" value="${!currentGroupId && current && current.rate !== null && current.rate !== undefined ? Number(current.rate) : ''}" placeholder="e.g., 180" ${currentGroupId ? '' : 'required'} />
        </label>
        <div class="modal-foot">
          <button type="button" data-not-class class="btn btn-danger-ghost btn-sm">Not a class</button>
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
          <button type="submit" class="btn btn-primary btn-sm">Save</button>
        </div>
      </form>
    `, (root) => {
      const grpSel = root.querySelector('#modal-rate-group');
      const rateWrap = root.querySelector('#modal-custom-rate-wrap');
      const inp = root.querySelector('input[name="rate"]');
      const syncVis = () => {
        const usingGroup = Boolean(grpSel && grpSel.value);
        rateWrap.style.display = usingGroup ? 'none' : 'flex';
        inp.required = !usingGroup;
      };
      if (grpSel) grpSel.addEventListener('change', syncVis);
      syncVis();
      if (!currentGroupId) setTimeout(() => inp.focus(), 50);

      root.querySelector('#student-rate-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const gid = grpSel ? grpSel.value : '';
        if (gid) {
          const grp = E.findRateGroup(state.settings, gid);
          E.assignStudentToGroup(state.settings, name, gid);
          saveState();
          render();
          closeModal();
          showToast(`${name} → ${grp ? grp.name : 'Group'}`, `${grp ? E.formatILS(grp.rate) + '/hr · ' : ''}Applied to ${count} ${count === 1 ? 'class' : 'classes'}`, 'success');
        } else {
          E.upsertStudentRate(state.settings, name, inp.value);
          saveState();
          render();
          closeModal();
          showToast(`${name}: ${E.formatILS(Number(inp.value) || 0)}/hr`, `Applied to ${count} ${count === 1 ? 'class' : 'classes'}`, 'success');
        }
      });
      root.querySelector('[data-not-class]').addEventListener('click', () => {
        E.setStudentIgnored(state.settings, name, true);
        saveState();
        render();
        closeModal();
        showToast(`"${name}" hidden`, 'Marked as not a class. Undo in Settings → Students & Rates', 'info');
      });
    });
  }

  function renderMissingVideoBanner(classes) {
    const missing = E.getCompletedClassesWithoutVideo(classes, state);
    if (!missing.length) return '';
    const sample = missing.slice(0, 3).map((ev) => `${escapeHtml(ev.student || ev.title)} (${E.formatShortDate(ev.date)})`).join(', ')
      + (missing.length > 3 ? ` +${missing.length - 3} more` : '');
    return `
      <section class="card card-pad" style="border-color:var(--yt-border); display:flex; flex-direction:column; gap:8px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <strong style="font-size:14px;">${missing.length} past ${missing.length === 1 ? 'class has' : 'classes have'} no YouTube video</strong>
          <button type="button" data-action="review-no-video" class="btn btn-secondary btn-sm">Review</button>
        </div>
        <div style="font-size:12px; color:var(--ink-muted);">${sample} — check if they happened, link a video, or cancel.</div>
      </section>
    `;
  }

  function openVideoLinkModal(ev) {
    const videos = state.youtubeVideos || [];
    const current = ev.youtubeVideo;
    const usedByOthers = new Set(
      state.events
        .filter((e) => e.id !== ev.id && e.youtubeVideo)
        .map((e) => e.youtubeVideo.videoId)
    );
    const sortedVideos = [...videos].sort((a, b) => {
      const aUsed = usedByOthers.has(a.videoId) ? 1 : 0;
      const bUsed = usedByOthers.has(b.videoId) ? 1 : 0;
      if (aUsed !== bUsed) return aUsed - bUsed;
      return String(b.publishedAt || '').localeCompare(String(a.publishedAt || ''));
    });

    openModal('YouTube Class Video', `
      <form id="video-link-form" class="form-stack">
        <div class="subtle-box">
          <div style="font-weight:600;">${escapeHtml(ev.title)}</div>
          <div style="font-size:12px; color:var(--ink-muted); margin-top:2px;">${E.formatShortDate(ev.date)} · ${ev.startTime} (${ev.durationMin}m)</div>
        </div>
        ${current ? `
          <div class="subtle-box" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <div class="min-w-0">
              <div style="font-size:11px; color:var(--ink-muted);">Linked video${current.matchedBy === 'manual' ? ' (manual)' : ''}</div>
              <div style="font-weight:600; font-size:13px;" class="truncate">${escapeHtml(current.title)}</div>
            </div>
            <a href="${escapeHtml(current.url)}" target="_blank" rel="noopener noreferrer" class="badge badge-yt" style="flex-shrink:0;">▶ Watch</a>
          </div>
        ` : `
          <p style="font-size:12px; color:var(--ink-muted); margin:0;">No YouTube video matched this class automatically. Pick a video below to link it, or cancel the class if it didn't happen.</p>
        `}
        ${sortedVideos.length > 0 ? `
          <label class="field">
            <span class="field-label">Select a video from your channel</span>
            <select name="videoId" class="select">
              <option value="__none__" ${!current ? 'selected' : ''}>— No video linked —</option>
              ${sortedVideos.map((v) => {
                const dateTag = v.parsedDate ? E.formatShortDate(v.parsedDate) : (v.publishedAt ? E.formatShortDate(v.publishedAt.slice(0, 10)) : '');
                const usedTag = usedByOthers.has(v.videoId) ? ' [linked elsewhere]' : '';
                return `<option value="${escapeHtml(v.videoId)}" ${current && current.videoId === v.videoId ? 'selected' : ''}>${escapeHtml(v.title)}${dateTag ? ' (' + dateTag + ')' : ''}${usedTag}</option>`;
              }).join('')}
            </select>
          </label>
        ` : `
          <p style="font-size:12px; color:var(--ink-muted); margin:0;">No YouTube videos synced yet. Connect YouTube in Settings first.</p>
        `}
        <div class="modal-foot">
          ${ev.status !== 'canceled' ? `<button type="button" data-modal-cancel-class class="btn btn-danger-ghost btn-sm">Didn't Happen (Cancel)</button>` : ''}
          <button type="button" data-close-modal class="btn btn-ghost btn-sm">Close</button>
          ${sortedVideos.length > 0 ? `<button type="submit" class="btn btn-primary btn-sm">Save</button>` : ''}
        </div>
      </form>
    `, (root) => {
      const form = root.querySelector('#video-link-form');
      if (form) {
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const sel = root.querySelector('select[name="videoId"]');
          if (!sel) return closeModal();
          const val = sel.value;
          E.linkYouTubeVideoToEvent(state, ev.id, val);
          saveState();
          render();
          closeModal();
          showToast(val === '__none__' ? 'Video unlinked' : 'YouTube video linked', ev.student || ev.title, 'success');
        });
      }
      const cancelBtn = root.querySelector('[data-modal-cancel-class]');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => {
          closeModal();
          openCancelModal(ev.id);
        });
      }
    });
  }

  function renderClassCard(ev, compact = false) {
    const phase = E.getClassPhase(ev);
    const price = E.getClassPrice(ev, state.settings);
    const rateInfo = E.getHourlyRateInfo(ev, state.settings);
    const effectiveRole = E.getEffectiveCalendarRole(ev, state.settings);
    const calLabel = ev.calendarName || (effectiveRole === 'employer' ? 'Third-Party' : 'Personal');
    const moved = ev.movedHistory && ev.movedHistory.length > 0;
    const lastMove = moved ? ev.movedHistory[ev.movedHistory.length - 1] : null;

    const statusBadge = phase === 'canceled'
      ? `<span class="badge ${ev.excludeFromLost ? 'badge-muted' : 'badge-error'}">${ev.excludeFromLost ? 'Dismissed' : 'Canceled'}</span>`
      : phase === 'completed'
        ? `<span class="badge badge-success">Done</span>`
        : `<span class="badge badge-info">Upcoming</span>`;

    const payBadge = phase === 'canceled'
      ? ''
      : ev.paymentStatus === 'paid'
        ? `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-success">✓ Paid${ev.paymentMethod ? ' · ' + escapeHtml(ev.paymentMethod) : ''}</button>`
        : ev.paymentStatus === 'waived'
          ? `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-muted">Waived</button>`
          : `<button type="button" data-action="pay" data-id="${ev.id}" class="badge badge-btn badge-warning">Unpaid · Pay</button>`;

    return `
      <div class="class-card">
        <div class="class-card-top">
          <div class="class-card-left">
            <div class="min-w-0">
              <div class="row-title ${phase === 'canceled' ? 'canceled' : ''}">${escapeHtml(ev.title)}</div>
              <div class="row-meta tabular-nums">
                <span>${E.formatShortDate(ev.date)} · ${ev.startTime}–${E.addMinutesToTime(ev.startTime, ev.durationMin)} (${ev.durationMin}m)</span>
              </div>
              <div class="row-badges">
                ${statusBadge}
                <span class="badge ${effectiveRole === 'employer' ? 'badge-info' : 'badge-muted'}">${escapeHtml(calLabel)}</span>
                ${moved ? `<span class="badge badge-info">Moved</span>` : ''}
                <button type="button" data-action="edit-student-rate" data-id="${ev.id}" class="badge badge-btn ${rateInfo.needsRate ? 'badge-warning' : (rateInfo.isGroup ? 'badge-info' : 'badge-muted')}" title="Edit rate or group for all of ${escapeHtml(ev.student || ev.title)}'s classes">${rateInfo.needsRate ? 'Set rate' : (rateInfo.isGroup ? escapeHtml(rateInfo.source) + ' · ' : '') + E.formatILS(rateInfo.rate) + '/hr'} ✎</button>
                ${ev.youtubeVideo
                  ? `<a href="${escapeHtml(ev.youtubeVideo.url)}" target="_blank" rel="noopener noreferrer" class="badge badge-yt" title="${escapeHtml(ev.youtubeVideo.title)}">▶ Video</a>${!compact ? `<button type="button" data-action="video-link" data-id="${ev.id}" class="badge badge-btn badge-muted" title="Change or unlink video" aria-label="Change linked video">⇄</button>` : ''}`
                  : (phase === 'completed' && (state.ui.lastYouTubeSyncedAt || (state.youtubeVideos && state.youtubeVideos.length > 0))
                    ? `<button type="button" data-action="video-link" data-id="${ev.id}" class="badge badge-btn badge-warning" title="No YouTube video matched — tap to link or cancel">No video ?</button>`
                    : '')}
              </div>
              ${lastMove ? `<div style="font-size:12px; color:var(--info); margin-top:4px;">${E.formatShortDate(lastMove.fromDate)} ${lastMove.fromTime} → ${E.formatShortDate(lastMove.toDate)} ${lastMove.toTime}</div>` : ''}
              ${phase === 'canceled' && ev.cancelReason ? `<div style="font-size:12px; color:var(--error); margin-top:4px;">${escapeHtml(ev.cancelReason)}</div>` : ''}
            </div>
          </div>
          <div class="price-tag tabular-nums" style="color:${phase === 'canceled' && !ev.excludeFromLost ? 'var(--error)' : 'var(--ink)'};">
            ${phase === 'canceled' ? (ev.excludeFromLost ? '₪0' : '−' + E.formatILS(price)) : E.formatILS(price)}
          </div>
        </div>

        <div class="class-card-actions">
          <div class="action-group">${compact ? '' : payBadge}</div>
          <div class="action-group">
            ${phase === 'canceled'
              ? `<button type="button" data-action="exclude" data-id="${ev.id}" class="btn btn-ghost btn-xs">${ev.excludeFromLost ? 'Count Lost' : 'Dismiss'}</button>
                 <button type="button" data-action="restore" data-id="${ev.id}" class="btn btn-secondary btn-xs">Restore</button>`
              : `<button type="button" data-action="move" data-id="${ev.id}" class="btn btn-ghost btn-xs">Move</button>
                 <button type="button" data-action="cancel" data-id="${ev.id}" class="btn btn-danger-ghost btn-xs">Cancel</button>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderClassesTab(classes) {
    const q = (state.ui.classSearch || '').trim().toLowerCase();
    const stFilter = state.ui.classStatusFilter || 'all';
    const filtered = classes.filter((ev) => {
      const phase = E.getClassPhase(ev);
      if (stFilter !== 'all') {
        if (stFilter === 'moved') {
          if (!ev.movedHistory || ev.movedHistory.length === 0) return false;
        } else if (stFilter === 'no-video') {
          if (phase !== 'completed' || ev.youtubeVideo) return false;
        } else if (phase !== stFilter) return false;
      }
      if (q) {
        const hay = `${ev.student} ${ev.title} ${ev.cancelReason || ''} ${ev.paymentMethod || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const ignored = E.filterIgnoredPersonalEvents(state);

    return `
      ${renderNeedsRateBanner()}
      <section class="card" style="overflow:hidden;">
        <div class="card-pad" style="border-bottom:1px solid var(--border); display:flex; flex-direction:column; gap:10px;">
          <input id="class-search-input" type="search" value="${escapeHtml(state.ui.classSearch)}" placeholder="Search student or topic..." class="input" />
          <div class="chip-strip">
            ${(() => {
              const ytActive = Boolean(state.ui.lastYouTubeSyncedAt || (state.youtubeVideos && state.youtubeVideos.length > 0));
              const noVidCount = ytActive ? E.getCompletedClassesWithoutVideo(classes, state).length : 0;
              const chips = [['all', 'All'], ['scheduled', 'Upcoming'], ['completed', 'Done']];
              if (ytActive) chips.push(['no-video', noVidCount > 0 ? `No video (${noVidCount})` : 'No video']);
              chips.push(['moved', 'Moved'], ['canceled', 'Canceled']);
              return chips.map(([val, lbl]) => `
                <button type="button" data-class-status="${val}" class="chip-btn ${stFilter === val ? 'active' : ''}">${lbl}</button>
              `).join('');
            })()}
          </div>
        </div>

        ${filtered.length === 0
          ? `<div class="empty-state">
               <p class="empty-text">No classes found for this filter. Sync your Google Calendar or tap <strong>+ Add</strong> above.</p>
             </div>`
          : `<div class="list-divide">${filtered.map((ev) => renderClassCard(ev, false)).join('')}</div>`
        }
      </section>

      ${ignored.length > 0 ? `
        <section class="card" style="overflow:hidden;">
          <button type="button" id="toggle-ignored-btn" style="width:100%; background:none; border:none; color:inherit; font:inherit; padding:13px 15px; display:flex; justify-content:space-between; align-items:center; gap:8px; cursor:pointer; text-align:left;">
            <span style="font-size:12px;"><strong>Not a class (${ignored.length})</strong></span>
            <span style="font-size:12px; color:var(--ink-muted);">${state.ui.showIgnoredEvents ? 'Hide ▲' : 'Show ▼'}</span>
          </button>
          ${state.ui.showIgnoredEvents ? `
            <div class="list-divide" style="border-top:1px solid var(--border);">
              ${ignored.map((ev) => `
                  <div style="padding:10px 15px; display:flex; justify-content:space-between; align-items:center; gap:10px; font-size:12px; color:var(--ink-muted);">
                    <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                      <span class="truncate">${escapeHtml(ev.title)}</span>
                    </div>
                    <span style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                      <span class="tabular-nums">${E.formatShortDate(ev.date)}</span>
                      <button type="button" data-action="track-student" data-id="${ev.id}" class="btn btn-ghost btn-xs">Track</button>
                    </span>
                  </div>
              `).join('')}
            </div>
          ` : ''}
        </section>
      ` : ''}
    `;
  }

  function renderPaymentsTab(classes, metrics) {
    const completed = classes.filter((ev) => E.getClassPhase(ev) === 'completed');
    const unpaidMap = new Map();
    for (const ev of completed) {
      if (ev.paymentStatus !== 'unpaid') continue;
      const isEmp = E.getEffectiveCalendarRole(ev, state.settings) === 'employer';
      const key = isEmp ? '__employer__' : (ev.student || ev.title);
      const label = isEmp ? state.settings.employerCalendarName : key;
      if (!unpaidMap.has(key)) {
        unpaidMap.set(key, { key, label, isEmployer: isEmp, classes: [], totalILS: 0 });
      }
      const g = unpaidMap.get(key);
      g.classes.push(ev);
      g.totalILS += E.getClassPrice(ev, state.settings);
    }
    const unpaidGroups = Array.from(unpaidMap.values()).sort((a, b) => b.totalILS - a.totalILS);
    const pFilter = state.ui.paymentFilter || 'all';
    const ledger = completed.filter((ev) => pFilter === 'all' || ev.paymentStatus === pFilter);

    return `
      <section class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Collected (Paid)</div>
          <div class="kpi-value tabular-nums" style="color:var(--success);">${E.formatILS(metrics.paidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.paidCount} paid</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Unpaid (Owed)</div>
          <div class="kpi-value tabular-nums" style="color:var(--warning);">${E.formatILS(metrics.unpaidILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.unpaidCount} ${metrics.unpaidCount === 1 ? 'class' : 'classes'} owed</div>
        </div>
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Unpaid Balances</h2>
            <p class="card-sub">Settle all unpaid classes per student or employer</p>
          </div>
          ${classes.length > 0 ? `<button type="button" id="btn-export-csv-inline" class="btn btn-ghost btn-xs">Export CSV</button>` : ''}
        </div>
        ${unpaidGroups.length === 0
          ? `<div style="padding:22px; text-align:center; font-size:13px; color:var(--ink-muted);">${completed.length === 0 ? 'Completed classes will appear here for payment tracking.' : 'All completed classes in this period are paid!'}</div>`
          : `<div class="list-divide">${unpaidGroups.map((g) => `
              <div class="class-card">
                <div class="class-card-top">
                  <div class="min-w-0">
                    <div class="row-title">${escapeHtml(g.label)}</div>
                    <div class="row-meta tabular-nums">${g.classes.length} unpaid · ${g.classes.map((c) => E.formatShortDate(c.date)).join(', ')}</div>
                  </div>
                  <div class="price-tag tabular-nums" style="color:var(--warning);">${E.formatILS(g.totalILS)}</div>
                </div>
                <div class="class-card-actions">
                  <span class="badge ${g.isEmployer ? 'badge-info' : 'badge-muted'}">${g.isEmployer ? 'Third-Party' : 'Private'}</span>
                  <button type="button" data-action="settle-group" data-group="${escapeHtml(g.key)}" data-count="${g.classes.length}" data-total="${g.totalILS}" class="btn btn-primary btn-xs">Mark All Paid</button>
                </div>
              </div>
            `).join('')}</div>`
        }
      </section>

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <h2 class="card-title">Completed Classes</h2>
          <div class="segmented">
            ${[['all', 'All'], ['unpaid', 'Unpaid'], ['paid', 'Paid']].map(([val, lbl]) => `
              <button type="button" data-pay-filter="${val}" class="seg-btn ${pFilter === val ? 'active' : ''}">${lbl}</button>
            `).join('')}
          </div>
        </div>
        ${ledger.length === 0
          ? `<div style="padding:22px; text-align:center; font-size:12px; color:var(--ink-muted);">No completed classes in this view.</div>`
          : `<div class="list-divide">${ledger.map((ev) => `
              <div class="class-card">
                <div class="class-card-top">
                  <div class="min-w-0">
                    <div class="row-title">${escapeHtml(ev.student || ev.title)}</div>
                    <div class="row-meta tabular-nums">${E.formatShortDate(ev.date)} · ${ev.startTime} (${ev.durationMin}m)</div>
                    ${ev.paymentNote ? `<div style="font-size:12px; color:var(--ink-muted); margin-top:3px;">${escapeHtml(ev.paymentNote)}</div>` : ''}
                  </div>
                  <div class="price-tag tabular-nums">${E.formatILS(E.getClassPrice(ev, state.settings))}</div>
                </div>
                <div class="class-card-actions">
                  ${ev.paymentStatus === 'paid'
                    ? `<span class="badge badge-success">Paid · ${escapeHtml(ev.paymentMethod || 'Recorded')}</span>`
                    : ev.paymentStatus === 'waived'
                      ? `<span class="badge badge-muted">Waived</span>`
                      : `<span class="badge badge-warning">Unpaid</span>`
                  }
                  <button type="button" data-action="pay" data-id="${ev.id}" class="btn btn-xs ${ev.paymentStatus === 'unpaid' ? 'btn-primary' : 'btn-ghost'}">
                    ${ev.paymentStatus === 'unpaid' ? 'Mark Paid' : 'Edit'}
                  </button>
                </div>
              </div>
            `).join('')}</div>`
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
        if (!ev.excludeFromLost) { s.total++; s.canceled++; s.lostILS += E.getClassPrice(ev, state.settings); }
      } else {
        s.total++;
        if (ev.movedHistory && ev.movedHistory.length > 0) s.moved++;
      }
    }
    const rows = Array.from(stats.values()).filter((s) => s.canceled > 0 || s.moved > 0).sort((a, b) => b.lostILS - a.lostILS || b.canceled - a.canceled);

    return `
      <section class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Lost Income</div>
          <div class="kpi-value tabular-nums" style="color:var(--error);">−${E.formatILS(metrics.lostILS)}</div>
          <div class="kpi-foot tabular-nums">${metrics.canceledCount} canceled (${metrics.cancelRate}%)</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Rescheduled</div>
          <div class="kpi-value tabular-nums" style="color:var(--primary);">${metrics.rescheduledCount}</div>
          <div class="kpi-foot">Saved by moving</div>
        </div>
      </section>

      ${rows.length > 0 ? `
        <section class="card" style="overflow:hidden;">
          <div class="card-header">
            <h2 class="card-title">By Student</h2>
          </div>
          <div class="list-divide">
            ${rows.map((s) => `
              <div class="class-card">
                <div class="class-card-top">
                  <div class="min-w-0">
                    <div class="row-title">${escapeHtml(s.name)}</div>
                    <div class="row-meta tabular-nums">${s.canceled} canceled / ${s.total} total · ${s.moved} moved</div>
                  </div>
                  <div class="price-tag tabular-nums" style="color:${s.lostILS > 0 ? 'var(--error)' : 'var(--ink-muted)'};">${s.lostILS > 0 ? '−' + E.formatILS(s.lostILS) : '₪0'}</div>
                </div>
              </div>
            `).join('')}
          </div>
        </section>
      ` : ''}

      <section class="card" style="overflow:hidden;">
        <div class="card-header">
          <h2 class="card-title">Change History</h2>
        </div>
        ${state.changeLog.length === 0
          ? `<div style="padding:24px; text-align:center; font-size:12px; color:var(--ink-muted);">When a class is moved or deleted from your calendar, it will appear here automatically.</div>`
          : `<div class="list-divide">${state.changeLog.map((ch) => {
              const cls = ch.type === 'canceled' ? 'badge-error' : ch.type === 'rescheduled' ? 'badge-info' : 'badge-success';
              const lbl = ch.type === 'canceled' ? 'Canceled' : ch.type === 'rescheduled' ? 'Moved' : ch.type === 'restored' ? 'Restored' : 'Added';
              const linked = state.events.find((e) => e.id === ch.eventId);
              return `
                <div class="class-card">
                  <div class="class-card-top">
                    <div class="min-w-0">
                      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        <span class="badge ${cls}">${lbl}</span>
                        <strong class="truncate">${escapeHtml(ch.student)}</strong>
                      </div>
                      <div class="row-meta">${escapeHtml(ch.summary)} · ${escapeHtml(ch.detail)}</div>
                      <div style="font-size:11px; color:var(--ink-muted); margin-top:3px;" class="tabular-nums">${escapeHtml(ch.timestamp)}</div>
                    </div>
                    <div class="price-tag tabular-nums" style="color:${ch.deltaILS < 0 ? 'var(--error)' : ch.deltaILS > 0 ? 'var(--success)' : 'var(--ink-muted)'};">
                      ${ch.deltaILS < 0 ? '−' + E.formatILS(Math.abs(ch.deltaILS)) : ch.deltaILS > 0 ? '+' + E.formatILS(ch.deltaILS) : '₪0'}
                    </div>
                  </div>
                  ${ch.type === 'canceled' && linked && linked.status === 'canceled' ? `
                    <div class="class-card-actions">
                      <span></span>
                      <button type="button" data-action="restore" data-id="${linked.id}" class="btn btn-secondary btn-xs">Restore Class</button>
                    </div>
                  ` : ''}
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
      <!-- Live Google Calendar Connection -->
      <section class="card card-pad form-stack">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <h2 class="card-title">Google Calendar Sync</h2>
            <p class="card-sub">Read-only access to your two calendars. Tokens stay in memory only.</p>
          </div>
          <span class="badge ${connected ? 'badge-success' : 'badge-muted'}">${connected ? 'Connected' : 'Not Connected'}</span>
        </div>

        ${gcalErrorMessage ? `<div class="alert-banner" role="alert">${escapeHtml(gcalErrorMessage)}</div>` : ''}

        <div class="form-grid-2">
          <label class="field">
            <span class="field-label">Google OAuth Web Client ID</span>
            <input id="set-gcal-client-id" type="text" value="${escapeHtml(s.googleClientId || '')}" placeholder="123456-abc.apps.googleusercontent.com" class="input" />
          </label>
          <div class="field">
            <span class="field-label">Authorized Origin (for Google Cloud OAuth)</span>
            <div style="display:flex; gap:6px;">
              <input type="text" readonly value="${escapeHtml(origin)}" class="input" style="font-family:monospace; font-size:12px;" />
              <button type="button" id="btn-copy-origin" class="btn btn-secondary btn-sm">Copy</button>
            </div>
          </div>
        </div>

        <div style="display:flex; flex-wrap:wrap; gap:8px;">
          <button type="button" id="btn-connect-gcal" class="gsi-material-button">
            <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
              <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
              <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
              <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
              <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
            </svg>
            <span>${connected ? 'Refresh Calendars' : 'Connect Google Calendar'}</span>
          </button>
          ${connected ? `<button type="button" id="btn-live-sync" class="btn btn-primary btn-sm">Sync Now</button>` : ''}
          ${connected ? `<button type="button" id="btn-disconnect-gcal" class="btn btn-ghost btn-sm">Disconnect</button>` : ''}
        </div>

        ${(() => {
          const calList = Object.values(s.calendarConfigs || {});
          if (calList.length === 0) return '';
          return `
            <div style="padding-top:10px; border-top:1px solid var(--border); display:flex; flex-direction:column; gap:8px;">
              <div style="font-size:12px; color:var(--ink-muted);">
                <strong style="color:var(--ink);">Your Google Calendars</strong> — all your calendars (including synced third-party calendars) are tracked automatically by event name. You can also set a single fixed rate for a whole calendar or ignore holidays:
              </div>
              ${calList.map((cal) => {
                const evCount = state.events.filter((e) => e.googleCalendarId === cal.id).length;
                const isFreeBusy = cal.accessRole === 'freeBusyReader';
                return `
                  <div class="color-rule-card">
                    <div class="color-rule-head">
                      <div class="min-w-0">
                        <div style="font-weight:600; font-size:13px;" class="truncate">${escapeHtml(cal.summary)}${cal.primary ? ' (Primary)' : ''}</div>
                        <div style="font-size:11px; color:var(--ink-muted);" class="tabular-nums">
                          ${isFreeBusy ? 'Shared as Free/Busy only — ask owner for "See all event details"' : (evCount > 0 ? `${evCount} synced ${evCount === 1 ? 'event' : 'events'}` : 'Ready to sync')}
                        </div>
                      </div>
                      <span class="badge ${isFreeBusy ? 'badge-warning' : (cal.mode === 'employer' ? 'badge-info' : cal.mode === 'personal' ? 'badge-success' : 'badge-muted')}">
                        ${isFreeBusy ? 'Free/Busy' : (cal.mode === 'employer' ? 'Fixed Rate' : cal.mode === 'personal' ? 'Tracking' : 'Ignored')}
                      </span>
                    </div>
                    ${!isFreeBusy ? `
                      <div class="color-rule-inputs" style="${cal.mode === 'employer' ? '' : 'grid-template-columns:1fr;'}">
                        <select data-cal-mode="${escapeHtml(cal.id)}" class="select" style="min-height:36px; font-size:13px;" aria-label="Mode for ${escapeHtml(cal.summary)}">
                          <option value="personal" ${cal.mode === 'personal' ? 'selected' : ''}>Track by student / rate group</option>
                          <option value="employer" ${cal.mode === 'employer' ? 'selected' : ''}>Fixed rate for whole calendar</option>
                          <option value="ignore" ${cal.mode === 'ignore' ? 'selected' : ''}>Ignore this calendar</option>
                        </select>
                        ${cal.mode === 'employer' ? `
                          <div class="rate-input-wrap">
                            <span class="rate-unit">₪</span>
                            <input type="number" min="0" step="5" data-cal-rate="${escapeHtml(cal.id)}" value="${cal.hourlyRate || ''}" placeholder="0" class="tabular-nums" aria-label="Hourly rate for ${escapeHtml(cal.summary)}" />
                            <span class="rate-unit">/h</span>
                          </div>
                        ` : ''}
                      </div>
                    ` : ''}
                  </div>
                `;
              }).join('')}            </div>
          `;
        })()}

        ${(() => {
          const orgMap = new Map();
          for (const ev of state.events) {
            if (!ev.organizerEmail || ev.organizerSelf) continue;
            const email = ev.organizerEmail.toLowerCase();
            if (!orgMap.has(email)) orgMap.set(email, { email, count: 0, samples: [] });
            const o = orgMap.get(email);
            o.count++;
            if (o.samples.length < 2 && ev.title && !o.samples.includes(ev.title)) o.samples.push(ev.title);
          }
          const orgs = Array.from(orgMap.values()).sort((a, b) => b.count - a.count);
          if (orgs.length === 0) return '';
          return `
            <div style="padding-top:10px; border-top:1px solid var(--border); display:flex; flex-direction:column; gap:8px;">
              <div style="font-size:12px; color:var(--ink-muted);">
                <strong style="color:var(--ink);">External Invites Detected</strong> — if third-party classes are invited into your main calendar, check the sender below to assign their fixed rate:
              </div>
              ${orgs.map((o) => {
                const rule = (s.organizerRates && s.organizerRates[o.email]) || { enabled: false, label: '', rate: 0, asEmployer: true };
                return `
                  <div class="color-rule-card">
                    <div class="color-rule-head">
                      <label class="color-rule-toggle" style="min-width:0;">
                        <input type="checkbox" data-org-toggle="${escapeHtml(o.email)}" ${rule.enabled ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--primary); flex-shrink:0;" />
                        <span class="truncate" style="font-size:12px;">${escapeHtml(o.email)}</span>
                        <span class="badge badge-info tabular-nums">${o.count}</span>
                      </label>
                      <span class="badge ${rule.enabled ? 'badge-success' : 'badge-muted'}">${rule.enabled ? 'Third-Party' : 'Default'}</span>
                    </div>
                    ${o.samples.length ? `<div style="font-size:12px; color:var(--ink-muted);" class="truncate">Found: ${escapeHtml(o.samples.map((t) => `"${t}"`).join(', '))}</div>` : ''}
                    ${rule.enabled ? `
                      <div class="color-rule-inputs">
                        <input type="text" data-org-label="${escapeHtml(o.email)}" value="${escapeHtml(rule.label || '')}" placeholder="Label (e.g., Employer)" class="input" style="min-height:36px; font-size:13px;" />
                        <div class="rate-input-wrap">
                          <span class="rate-unit">₪</span>
                          <input type="number" min="0" step="5" data-org-rate="${escapeHtml(o.email)}" value="${rule.rate || ''}" placeholder="0" class="tabular-nums" />
                          <span class="rate-unit">/h</span>
                        </div>
                      </div>
                    ` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          `;
        })()}
      </section>

      <!-- YouTube Class Recordings -->
      <section class="card card-pad form-stack" id="youtube-sync-card">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <h2 class="card-title">YouTube Class Recordings</h2>
            <p class="card-sub">Reads your channel's uploads (including <strong>Unlisted</strong>), matches them by student name + date (e.g. "Roni 27.12"), and adds a <strong>▶ Video</strong> link to each class card.</p>
          </div>
          <span class="badge ${s.youtubeEnabled && (state.youtubeVideos?.length || hasYouTubeScope()) ? 'badge-success' : 'badge-muted'}">
            ${s.youtubeChannelTitle ? escapeHtml(s.youtubeChannelTitle) : (s.youtubeEnabled ? 'Enabled' : 'Not Connected')}
          </span>
        </div>

        ${youtubeErrorMessage ? `
          <div class="alert-banner" role="alert" style="display:flex; flex-direction:column; gap:8px;">
            <div>${escapeHtml(youtubeErrorMessage)}</div>
            <div><a href="${YOUTUBE_API_ENABLE_URL}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary btn-xs" style="text-decoration:none;">Enable YouTube Data API v3 ↗</a></div>
          </div>
        ` : ''}

        <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
          <button type="button" id="btn-sync-youtube" class="btn btn-primary btn-sm">
            ${s.youtubeEnabled ? 'Sync YouTube Now' : 'Connect YouTube Channel'}
          </button>
          ${s.youtubeEnabled ? `<button type="button" id="btn-switch-youtube" class="btn btn-secondary btn-sm">Switch Channel</button>` : ''}
          ${s.youtubeEnabled ? `<button type="button" id="btn-disconnect-youtube" class="btn btn-ghost btn-sm">Disconnect</button>` : ''}
        </div>

        ${(() => {
          const vids = state.youtubeVideos || [];
          const matchedIds = new Set(state.events.filter((e) => e.youtubeVideo).map((e) => e.youtubeVideo.videoId));
          const unmatched = vids.filter((v) => !matchedIds.has(v.videoId));
          const syncedAt = state.ui.lastYouTubeSyncedAt ? new Date(state.ui.lastYouTubeSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          if (vids.length === 0 && !state.ui.lastYouTubeSyncedAt) {
            return `
              <div style="font-size:12px; color:var(--ink-muted);">
                One-time Google Cloud step: enable <strong>YouTube Data API v3</strong> in the same project as your OAuth Client ID.
                <a href="${YOUTUBE_API_ENABLE_URL}" target="_blank" rel="noopener noreferrer" style="color:var(--link); font-weight:600;">Open API Library ↗</a>
              </div>
            `;
          }
          return `
            <div class="subtle-box tabular-nums" style="display:flex; flex-wrap:wrap; gap:6px 14px; font-size:12px;">
              <span><strong>${vids.length}</strong> ${vids.length === 1 ? 'video' : 'videos'} synced</span>
              <span style="color:var(--success);"><strong>${matchedIds.size}</strong> linked to classes</span>
              <span style="color:var(--ink-muted);"><strong>${unmatched.length}</strong> unmatched</span>
              ${syncedAt ? `<span style="color:var(--ink-muted);">Updated ${syncedAt}</span>` : ''}
            </div>
            ${unmatched.length > 0 ? `
              <details style="font-size:12px;">
                <summary style="cursor:pointer; color:var(--ink-muted); padding:4px 0;">Unmatched uploads (${unmatched.length})</summary>
                <div style="display:flex; flex-direction:column; gap:6px; margin-top:8px;">
                  ${unmatched.slice(0, 20).map((v) => `
                    <div class="subtle-box" style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                      <div class="min-w-0">
                        <div style="font-weight:600;" class="truncate">${escapeHtml(v.title)}</div>
                        <div style="font-size:11px; color:var(--ink-muted);" class="tabular-nums">
                          ${v.parsedDate ? `Date: ${E.formatShortDate(v.parsedDate)}` : (v.publishedAt ? `Uploaded ${E.formatShortDate(v.publishedAt.slice(0, 10))}` : '')}
                          · ${escapeHtml(v.privacyStatus || 'unlisted')}
                        </div>
                      </div>
                      <a href="${escapeHtml(v.url)}" target="_blank" rel="noopener noreferrer" class="badge badge-yt" style="flex-shrink:0;">▶ Watch</a>
                    </div>
                  `).join('')}
                </div>
              </details>
            ` : ''}
          `;
        })()}
      </section>

      <!-- Rate Groups + Students & Event Rates (colors ignored completely) -->
      <section class="card card-pad form-stack" id="students-rates-card">
        <div>
          <h2 class="card-title">Rate Groups &amp; Students</h2>
          <p class="card-sub">Colors are ignored completely. Every event across your active calendars is grouped by name. Assign each student to a <strong>Rate Group</strong> (e.g. "Third-Party" or "5-Unit") or type an individual ₪/hr. Mark non-class events as <strong>Not a class</strong>.</p>
        </div>

        <!-- Rate Groups Subsection -->
        <div style="display:flex; flex-direction:column; gap:8px; padding-bottom:12px; border-bottom:1px solid var(--border);">
          <div style="font-size:12px; font-weight:700; color:var(--ink);">Rate Groups</div>
          ${(s.rateGroups || []).length > 0 ? `
            <div style="display:flex; flex-direction:column; gap:6px;">
              ${(s.rateGroups || []).map((g) => {
                const members = (s.studentRates || []).filter((r) => r.groupId === g.id).length;
                return `
                  <div class="color-rule-card">
                    <div class="color-rule-head">
                      <div class="min-w-0">
                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                          <strong style="font-size:13px;" class="truncate">${escapeHtml(g.name)}</strong>
                          ${g.isEmployer ? `<span class="badge badge-info">Third-Party</span>` : ''}
                        </div>
                        <div style="font-size:11px; color:var(--ink-muted);" class="tabular-nums">${members} ${members === 1 ? 'student' : 'students'}</div>
                      </div>
                      <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                        <div class="rate-input-wrap" style="width:112px;">
                          <span class="rate-unit">₪</span>
                          <input type="number" min="0" step="5" inputmode="decimal" data-group-rate="${escapeHtml(g.id)}" value="${g.rate || ''}" placeholder="0" class="tabular-nums" aria-label="Hourly rate for group ${escapeHtml(g.name)}" />
                          <span class="rate-unit">/h</span>
                        </div>
                        <button type="button" data-delete-group="${escapeHtml(g.id)}" class="btn btn-ghost btn-xs" title="Delete group" aria-label="Delete group ${escapeHtml(g.name)}">✕</button>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : `<div style="font-size:12px; color:var(--ink-muted);">Create a group (e.g. "Third-Party" at ₪140/hr) to price multiple students together.</div>`}
          <form id="add-rate-group-form" style="display:flex; flex-direction:column; gap:8px;">
            <div class="form-grid-3">
              <input name="groupName" type="text" required placeholder="Group name (e.g. Third-Party)" class="input" />
              <input name="groupRate" type="number" min="0" step="5" required placeholder="₪/hr" class="input tabular-nums" />
              <button type="submit" class="btn btn-secondary btn-sm">Add Group</button>
            </div>
            <label style="display:flex; align-items:center; gap:8px; font-size:12px; color:var(--ink-muted); cursor:pointer;">
              <input type="checkbox" name="isEmployer" style="width:16px; height:16px; accent-color:var(--primary);" />
              <span>Count this group as Third-Party / Employer payout</span>
            </label>
          </form>
        </div>

        <!-- Students / Events List -->
        <div style="font-size:12px; font-weight:700; color:var(--ink);">Students &amp; Events</div>
        ${(() => {
          const students = E.getDetectedStudents(state);
          const active = students.filter((st) => !st.ignored);
          const hidden = students.filter((st) => st.ignored);
          const groups = s.rateGroups || [];
          if (students.length === 0) {
            return `<div class="subtle-box" style="font-size:12px; color:var(--ink-muted);">No events synced yet. Connect Google Calendar and tap Sync — every student/event across all your calendars will appear here.</div>`;
          }
          const row = (st) => {
            const calSub = st.calendarNames && st.calendarNames.length ? ` · ${escapeHtml(st.calendarNames.join(', '))}` : '';
            const inheritedHint = !st.groupId && st.customRate === null && !st.needsRate && st.effectiveRate > 0 ? ` · ${E.formatILS(st.effectiveRate)}/hr (${escapeHtml(st.rateSource)})` : '';
            return `
            <div class="color-rule-card" ${!st.ignored && st.needsRate && st.classCount > 0 ? 'style="border-color:var(--warning);"' : ''}>
              <div class="color-rule-head">
                <div class="min-w-0">
                  <div style="font-weight:600; font-size:14px;" class="truncate">${escapeHtml(st.studentName)}</div>
                  <div style="font-size:11px; color:var(--ink-muted);" class="tabular-nums">${st.classCount} ${st.classCount === 1 ? 'class' : 'classes'}${st.upcomingCount ? ` · ${st.upcomingCount} upcoming` : ''}${calSub}${inheritedHint}</div>
                </div>
                ${st.ignored
                  ? `<button type="button" data-student-ignore="${escapeHtml(st.studentName)}" data-ignore-value="0" class="btn btn-secondary btn-xs">Track</button>`
                  : `<div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                      ${!st.groupId ? `
                        <div class="rate-input-wrap" style="width:112px;">
                          <span class="rate-unit">₪</span>
                          <input type="number" min="0" step="5" inputmode="decimal" data-student-rate="${escapeHtml(st.studentName)}" value="${st.customRate !== null ? st.customRate : ''}" placeholder="${st.effectiveRate > 0 ? st.effectiveRate : 'rate'}" class="tabular-nums" aria-label="Hourly rate for ${escapeHtml(st.studentName)}" />
                          <span class="rate-unit">/h</span>
                        </div>
                      ` : `<span class="badge badge-info tabular-nums">${E.formatILS(st.effectiveRate)}/hr</span>`}
                      <button type="button" data-student-ignore="${escapeHtml(st.studentName)}" data-ignore-value="1" class="btn btn-ghost btn-xs" title="Not a class" aria-label="Mark ${escapeHtml(st.studentName)} as not a class">✕</button>
                    </div>`}
              </div>
              ${!st.ignored && groups.length > 0 ? `
                <div style="margin-top:6px;">
                  <select data-student-group="${escapeHtml(st.studentName)}" class="select" style="min-height:34px; font-size:12px;" aria-label="Rate group for ${escapeHtml(st.studentName)}">
                    <option value="" ${!st.groupId ? 'selected' : ''}>Custom rate (per student)</option>
                    ${groups.map((g) => `<option value="${escapeHtml(g.id)}" ${st.groupId === g.id ? 'selected' : ''}>Group: ${escapeHtml(g.name)} (${E.formatILS(g.rate)}/hr)</option>`).join('')}
                  </select>
                </div>
              ` : ''}
            </div>`;
          };
          return `
            <div style="display:flex; flex-direction:column; gap:8px;">${active.map(row).join('')}</div>
            ${hidden.length ? `
              <details style="font-size:12px;">
                <summary style="cursor:pointer; color:var(--ink-muted); padding:6px 0;">Not a class (${hidden.length})</summary>
                <div style="display:flex; flex-direction:column; gap:8px; margin-top:8px;">${hidden.map(row).join('')}</div>
              </details>` : ''}
          `;
        })()}
        <form id="add-student-rate-form" class="form-grid-3">
          <input name="studentName" type="text" required placeholder="Add student manually" class="input" />
          <input name="rate" type="number" min="0" step="5" required placeholder="₪/hr" class="input tabular-nums" />
          <button type="submit" class="btn btn-primary btn-sm">Save</button>
        </form>
        <label class="field">
          <span class="field-label">Fallback rate for students without a rate (optional, ₪/hr)</span>
          <input id="set-default-rate" type="number" min="0" step="5" value="${s.defaultPrivateRate || ''}" placeholder="Leave empty to require a rate per student" class="input tabular-nums" />
        </label>
      </section>

      <div class="two-col">
        <div class="col-12" style="display:flex; flex-direction:column; gap:14px;">
          <section class="card card-pad form-stack">
            <div>
              <h2 class="card-title">Third-Party / Employer Rate</h2>
              <p class="card-sub">Fixed hourly rate for calendars set to "Third-Party / Fixed Rate" (unless that calendar has its own rate above).</p>
            </div>
            <div class="form-grid-2">
              <label class="field">
                <span class="field-label">Calendar Name</span>
                <input id="set-emp-name" type="text" value="${escapeHtml(s.employerCalendarName)}" class="input" />
              </label>
              <label class="field">
                <span class="field-label">Hourly Rate (₪/hr)</span>
                <input id="set-emp-rate" type="number" min="0" step="5" value="${s.employerHourlyRate || ''}" placeholder="Enter ₪/hr" class="input tabular-nums" />
              </label>
            </div>
          </section>

          <section class="card card-pad form-stack">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <div>
                <h2 class="card-title">Data &amp; Backup</h2>
                <p class="card-sub">Export reports or back up your device data.</p>
              </div>
              <span class="badge badge-muted tabular-nums">v9</span>
            </div>
            <div style="display:flex; flex-wrap:wrap; gap:8px;">
              <button type="button" id="btn-export-csv-settings" class="btn btn-secondary btn-sm">Export CSV</button>
              <button type="button" id="btn-backup-json" class="btn btn-secondary btn-sm">Backup JSON</button>
              <label class="btn btn-ghost btn-sm" style="cursor:pointer;">
                Restore JSON
                <input id="input-restore-json" type="file" accept="application/json" class="hidden" />
              </label>
              <button type="button" id="btn-clear-all" class="btn btn-danger-ghost btn-sm">Clear All Data</button>
            </div>
          </section>
        </div>
      </div>
    `;
  }

  // ---- Render & Bind ----
  function render() {
    const classes = E.filterTrackedClasses(state);
    const metrics = E.computeMetrics(classes, state.settings);

    // Hide filter bar on Settings tab for a cleaner mobile layout
    document.getElementById('filter-bar').classList.toggle('hidden', state.ui.tab === 'settings');

    document.getElementById('tab-count-classes').textContent = classes.length ? `(${classes.length})` : '';
    document.getElementById('tab-count-changes').textContent = state.changeLog.length ? `(${state.changeLog.length})` : '';

    const unpaidBadge = document.getElementById('tab-badge-unpaid');
    const mobileDot = document.getElementById('mobile-dot-unpaid');
    if (metrics.unpaidCount > 0) {
      unpaidBadge.textContent = E.formatILS(metrics.unpaidILS);
      unpaidBadge.classList.remove('hidden');
      mobileDot.classList.remove('hidden');
    } else {
      unpaidBadge.classList.add('hidden');
      mobileDot.classList.add('hidden');
    }

    document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.ui.tab));
    document.querySelectorAll('[data-period]').forEach((b) => b.classList.toggle('active', b.dataset.period === state.ui.period));
    document.querySelectorAll('[data-calfilter]').forEach((b) => b.classList.toggle('active', b.dataset.calfilter === state.ui.calendarFilter));

    const mPeriod = document.getElementById('mobile-period-select');
    const mCal = document.getElementById('mobile-cal-select');
    if (mPeriod) mPeriod.value = state.ui.period;
    if (mCal) mCal.value = state.ui.calendarFilter;

    const statusEl = document.getElementById('sync-status-text');
    if (statusEl) {
      if (state.ui.lastSyncedAt) {
        const dt = new Date(state.ui.lastSyncedAt);
        statusEl.textContent = `Synced ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
      } else {
        statusEl.textContent = hasValidAccessToken() ? 'Google Calendar ready' : 'Local mode';
      }
    }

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
      btn.addEventListener('click', () => {
        state.ui.tab = btn.dataset.jumpTab;
        saveState();
        render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    main.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.action;
        const id = btn.dataset.id;
        if (a === 'open-add') openAddEventModal();
        else if (a === 'move') openMoveModal(id);
        else if (a === 'cancel') openCancelModal(id);
        else if (a === 'restore') restoreEvent(id);
        else if (a === 'exclude') toggleExcludeFromLost(id);
        else if (a === 'pay') openPaymentModal(id);
        else if (a === 'edit-student-rate') {
          const ev = state.events.find((e) => e.id === id);
          if (ev) openStudentRateModal(ev);
        } else if (a === 'track-student') {
          const ev = state.events.find((e) => e.id === id);
          if (ev) {
            E.setStudentIgnored(state.settings, ev.student || ev.title, false);
            saveState();
            render();
            showToast(`Tracking "${ev.student || ev.title}"`, 'Set their rate in Settings → Students & Rates', 'success');
          }
        }
        else if (a === 'video-link') {
          const ev = state.events.find((e) => e.id === id);
          if (ev) openVideoLinkModal(ev);
        } else if (a === 'review-no-video') {
          state.ui.tab = 'classes';
          state.ui.classStatusFilter = 'no-video';
          saveState();
          render();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        else if (a === 'settle-group') openSettleGroupModal(btn.dataset.group, Number(btn.dataset.count), Number(btn.dataset.total));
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

    const csvInline = main.querySelector('#btn-export-csv-inline');
    if (csvInline) csvInline.addEventListener('click', exportCSV);
    const csvSettings = main.querySelector('#btn-export-csv-settings');
    if (csvSettings) csvSettings.addEventListener('click', exportCSV);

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
    if (liveSyncBtn) liveSyncBtn.addEventListener('click', () => syncFromLiveGoogleCalendars(false));
    const disconnectBtn = main.querySelector('#btn-disconnect-gcal');
    if (disconnectBtn) {
      disconnectBtn.addEventListener('click', () => {
        clearAccessToken();
        availableGoogleCalendars = [];
        render();
        showToast('Disconnected', 'Google Calendar session cleared', 'info');
      });
    }

    const ytSyncBtn = main.querySelector('#btn-sync-youtube');
    if (ytSyncBtn) {
      ytSyncBtn.addEventListener('click', async () => {
        try {
          const res = await syncYouTubeVideos(true, !hasYouTubeScope());
          showToast(`YouTube synced (${res.channelTitle})`, `${res.totalVideos} videos · ${res.matchedCount} linked to classes`, 'success');
        } catch (err) {
          showToast('YouTube sync failed', err.message || String(err), 'error');
        }
      });
    }
    const ytSwitchBtn = main.querySelector('#btn-switch-youtube');
    if (ytSwitchBtn) {
      ytSwitchBtn.addEventListener('click', async () => {
        clearAccessToken();
        try {
          const res = await syncYouTubeVideos(true, true, 'select_account consent');
          showToast(`Connected ${res.channelTitle}`, `${res.totalVideos} videos · ${res.matchedCount} linked`, 'success');
        } catch (err) {
          showToast('YouTube switch failed', err.message || String(err), 'error');
        }
      });
    }
    const ytDisconnectBtn = main.querySelector('#btn-disconnect-youtube');
    if (ytDisconnectBtn) {
      ytDisconnectBtn.addEventListener('click', () => {
        state.settings.youtubeEnabled = false;
        state.settings.youtubeChannelId = '';
        state.settings.youtubeChannelTitle = '';
        state.settings.youtubeUploadsPlaylistId = '';
        state.youtubeVideos = [];
        state.ui.lastYouTubeSyncedAt = null;
        for (const ev of state.events) {
          ev.youtubeVideo = null;
          delete ev.youtubeManualVideoId;
        }
        youtubeErrorMessage = '';
        saveState();
        render();
        showToast('YouTube disconnected', 'Cleared synced video links', 'info');
      });
    }
    main.querySelectorAll('[data-cal-mode]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const cid = sel.dataset.calMode;
        const cfg = state.settings.calendarConfigs && state.settings.calendarConfigs[cid];
        if (!cfg) return;
        cfg.mode = sel.value;
        cfg.userSetMode = true;
        if (cfg.mode === 'personal') {
          state.settings.personalGoogleCalendarId = cfg.id;
          state.settings.personalCalendarName = cfg.summary;
          state.settings.personalCalendarColorHex = cfg.backgroundColor || state.settings.personalCalendarColorHex;
        }
        saveState();
        render();
        showToast(`${cfg.summary}`, `Set to ${cfg.mode === 'employer' ? 'Fixed Rate' : cfg.mode === 'personal' ? 'Personal (by student)' : 'Ignored'} — tap Sync Now`, 'info');
      });
    });
    main.querySelectorAll('[data-cal-rate]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const cid = inp.dataset.calRate;
        const cfg = state.settings.calendarConfigs && state.settings.calendarConfigs[cid];
        if (!cfg) return;
        cfg.hourlyRate = Math.max(0, Number(inp.value) || 0);
        saveState();
        render();
        showToast(`${cfg.summary} rate updated`, `${E.formatILS(cfg.hourlyRate)}/hr`, 'success');
      });
    });

    main.querySelectorAll('[data-org-toggle]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const email = cb.dataset.orgToggle;
        state.settings.organizerRates = state.settings.organizerRates || {};
        const ex = state.settings.organizerRates[email] || { enabled: false, label: '', rate: 0, asEmployer: true };
        ex.enabled = cb.checked;
        state.settings.organizerRates[email] = ex;
        saveState();
        render();
      });
    });
    main.querySelectorAll('[data-org-label]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const email = inp.dataset.orgLabel;
        if (state.settings.organizerRates && state.settings.organizerRates[email]) {
          state.settings.organizerRates[email].label = inp.value.trim();
          saveState();
          render();
        }
      });
    });
    main.querySelectorAll('[data-org-rate]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const email = inp.dataset.orgRate;
        if (state.settings.organizerRates && state.settings.organizerRates[email]) {
          state.settings.organizerRates[email].rate = Math.max(0, Number(inp.value) || 0);
          saveState();
          render();
          showToast('Organizer rate updated', `${E.formatILS(state.settings.organizerRates[email].rate)}/hr`, 'success');
        }
      });
    });

    const addGroupForm = main.querySelector('#add-rate-group-form');
    if (addGroupForm) {
      addGroupForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = String(fd.get('groupName') || '').trim();
        const rate = Math.max(0, Number(fd.get('groupRate')) || 0);
        const isEmployer = fd.get('isEmployer') === 'on';
        if (!name) return;
        E.upsertRateGroup(state.settings, { name, rate, isEmployer });
        saveState();
        render();
        showToast(`Group added: ${name}`, `${E.formatILS(rate)}/hr — assign students below`, 'success');
      });
    }
    main.querySelectorAll('[data-group-rate]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const gid = inp.dataset.groupRate;
        const grp = E.findRateGroup(state.settings, gid);
        if (!grp) return;
        grp.rate = Math.max(0, Number(inp.value) || 0);
        saveState();
        render();
        showToast(`${grp.name}: ${E.formatILS(grp.rate)}/hr`, 'Updated all students in this group', 'success');
      });
    });
    main.querySelectorAll('[data-delete-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gid = btn.dataset.deleteGroup;
        const grp = E.findRateGroup(state.settings, gid);
        E.deleteRateGroup(state.settings, gid);
        saveState();
        render();
        showToast(`Deleted group${grp ? ': ' + grp.name : ''}`, 'Assigned students returned to custom rate', 'info');
      });
    });
    main.querySelectorAll('[data-student-group]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const name = sel.dataset.studentGroup;
        const gid = sel.value;
        E.assignStudentToGroup(state.settings, name, gid || null);
        saveState();
        render();
        if (gid) {
          const grp = E.findRateGroup(state.settings, gid);
          showToast(`${name} → ${grp ? grp.name : 'Group'}`, grp ? `${E.formatILS(grp.rate)}/hr` : '', 'success');
        } else {
          showToast(`${name}: custom rate`, 'Enter a custom ₪/hr next to the student', 'info');
        }
      });
    });

    main.querySelectorAll('[data-student-rate]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const name = inp.dataset.studentRate;
        const raw = inp.value.trim();
        E.upsertStudentRate(state.settings, name, raw === '' ? null : raw);
        const key = name.trim().toLowerCase();
        const n = state.events.filter((e) => E.getStudentKey(e) === key).length;
        saveState();
        render();
        showToast(raw === '' ? `${name}: rate cleared` : `${name}: ${E.formatILS(Number(raw) || 0)}/hr`, `Applied to ${n} ${n === 1 ? 'class' : 'classes'}`, 'success');
      });
    });
    main.querySelectorAll('[data-student-ignore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.studentIgnore;
        const ignore = btn.dataset.ignoreValue === '1';
        E.setStudentIgnored(state.settings, name, ignore);
        saveState();
        render();
        showToast(ignore ? `"${name}" marked as not a class` : `Tracking "${name}"`, ignore ? 'Hidden from income. Undo under "Not a class".' : 'Counted as classes again', 'info');
      });
    });
    const defRate = main.querySelector('#set-default-rate');
    if (defRate) defRate.addEventListener('change', () => { state.settings.defaultPrivateRate = Math.max(0, Number(defRate.value) || 0); saveState(); render(); });

    const empName = main.querySelector('#set-emp-name');
    if (empName) empName.addEventListener('change', () => { state.settings.employerCalendarName = empName.value.trim() || 'Third-Party Calendar'; saveState(); render(); });
    const empRate = main.querySelector('#set-emp-rate');
    if (empRate) empRate.addEventListener('change', () => { state.settings.employerHourlyRate = Math.max(0, Number(empRate.value) || 0); saveState(); render(); showToast('Third-party rate updated', `${E.formatILS(state.settings.employerHourlyRate)}/hr`, 'success'); });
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
        E.upsertStudentRate(state.settings, studentName, rate);
        saveState();
        render();
        showToast(`Added rate: ${studentName}`, `${E.formatILS(rate)}/hr`, 'success');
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
            state = E.migrateAndSanitizeState(parsed);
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
    const clearBtn = main.querySelector('#btn-clear-all');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        openModal('Clear All Classes & History?', `
          <div class="form-stack">
            <p style="margin:0; font-size:13px; color:var(--ink-muted);">This clears all tracked classes and change history on this device. Your rates and Google Calendar settings will be kept.</p>
            <div class="modal-foot">
              <button type="button" data-close-modal class="btn btn-ghost btn-sm">Cancel</button>
              <button type="button" id="confirm-clear-all" class="btn btn-danger btn-sm">Clear Data</button>
            </div>
          </div>
        `, (root) => {
          root.querySelector('#confirm-clear-all').addEventListener('click', () => {
            const keptSettings = state.settings;
            state = E.createCleanState();
            state.settings = keptSettings;
            saveState();
            closeModal();
            render();
            showToast('Data cleared', 'Your rates and calendar settings were kept', 'info');
          });
        });
      });
    }
  }

  // ---- Header, Filters & Theme ----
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

  document.getElementById('mobile-period-select').addEventListener('change', (e) => {
    state.ui.period = e.target.value;
    saveState();
    render();
  });
  document.getElementById('mobile-cal-select').addEventListener('change', (e) => {
    state.ui.calendarFilter = e.target.value;
    saveState();
    render();
  });

  document.getElementById('btn-add-event').addEventListener('click', openAddEventModal);

  document.getElementById('btn-sync-now').addEventListener('click', async () => {
    const icon = document.getElementById('sync-icon');
    icon.style.transition = 'transform 500ms ease';
    icon.style.transform = 'rotate(360deg)';
    setTimeout(() => { icon.style.transition = 'none'; icon.style.transform = 'rotate(0deg)'; }, 520);

    if (hasValidAccessToken()) {
      await syncFromLiveGoogleCalendars();
      return;
    }
    if ((state.settings.googleClientId || '').trim()) {
      await connectGoogleCalendars();
      return;
    }
    state.ui.tab = 'settings';
    saveState();
    render();
    showToast('Connect Google Calendar', 'Paste your OAuth Client ID in Settings to enable live sync', 'info');
  });

  if ('serviceWorker' in navigator) {
    let reloadingForSw = false;
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloadingForSw) {
        reloadingForSw = true;
        window.location.reload();
      }
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js?v=9').then((reg) => {
        reg.update().catch(() => {});
      }).catch(() => {});
    });
  }

  applySavedTheme();
  render();
})();
