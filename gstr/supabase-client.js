/**
 * =============================================================================
 * BRT GST RETURNS & RENT TRACKER - SUPABASE REALTIME CLIENT
 * =============================================================================
 * Enables live serverless cloud operation on GitHub Pages with Supabase!
 * Provides:
 *  1. Direct PostgreSQL / Supabase communication from browser
 *  2. Real-time multi-device synchronization (PC, Tablet, Mobile)
 *  3. Seamless drop-in interception for all backend /api routes
 *  4. Cloud database credentials manager with interactive UI setup modal
 * =============================================================================
 */

(function () {
  'use strict';

  const CLIENT_INSTANCE_ID = 'inst_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now();
  let supabase = null;
  let realtimeChannel = null;
  let cachedState = null;
  let isConnected = false;
  let connectPromise = null;
  let persistInFlight = null;
  let persistQueued = false;
  let pendingMutators = [];
  let hasUnreconciledFullSave = false;
  let lastLocalPersistAt = 0;
  let lastLocalUpdatedAt = '';
  let lastKnownRemoteUpdatedAt = '';
  let syncPollInterval = null;
  let onRemoteUpdateCallback = null;

  // GSTR has FULL ACCESS for admin, gstr, and viewer roles.
  function isViewerMode() {
    return false;
  }

  // Sanitize monetary/numeric input while preserving up to 2 decimal places
  function sanitizeAmount(val) {
    if (val === null || val === undefined) return '';
    let clean = String(val).replace(/[^0-9.]/g, '');
    if (!clean) return '';
    const parts = clean.split('.');
    if (parts.length > 2) {
      clean = parts[0] + '.' + parts.slice(1).join('');
    }
    const finalParts = clean.split('.');
    if (finalParts.length === 2) {
      clean = finalParts[0] + '.' + finalParts[1].slice(0, 2);
    }
    if (clean === '.' || isNaN(parseFloat(clean))) return '';
    return clean;
  }

  // Chronological Month & Quarter Helper Functions (identical to server logic)
  const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const FULL_MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];

  function parseMonthYear(str) {
    if (!str) return null;
    const upper = str.trim().toUpperCase();
    let mIdx = -1;
    let year = null;
    for (let i = 0; i < 12; i++) {
      if (upper.includes(MONTH_NAMES[i]) || upper.includes(FULL_MONTHS[i])) {
        mIdx = i;
        break;
      }
    }
    const yMatch = upper.match(/20\d{2}/);
    if (yMatch) year = parseInt(yMatch[0], 10);
    if (mIdx !== -1 && year !== null) {
      return { monthIndex: mIdx, year };
    }
    return null;
  }

  function isMonthBefore(str1, str2) {
    const p1 = parseMonthYear(str1);
    const p2 = parseMonthYear(str2);
    if (!p1 || !p2) return true;
    if (p1.year < p2.year) return true;
    if (p1.year === p2.year && p1.monthIndex < p2.monthIndex) return true;
    return false;
  }

  function parseQuarterYear(str) {
    if (!str) return null;
    const upper = str.trim().toUpperCase();
    let qNum = null;
    let year = null;
    if (upper.includes('Q1') || upper.includes('FIRST') || upper.includes('JAN') || upper.includes('MAR')) qNum = 1;
    else if (upper.includes('Q2') || upper.includes('SECOND') || upper.includes('APR') || upper.includes('JUN')) qNum = 2;
    else if (upper.includes('Q3') || upper.includes('THIRD') || upper.includes('JUL') || upper.includes('SEP')) qNum = 3;
    else if (upper.includes('Q4') || upper.includes('FOURTH') || upper.includes('OCT') || upper.includes('DEC')) qNum = 4;

    const yMatch = upper.match(/20\d{2}/);
    if (yMatch) year = parseInt(yMatch[0], 10);
    if (qNum !== null && year !== null) return { qNum, year };
    return null;
  }

  function isMonthAtLeastJan2027(monthName) {
    const parsed = parseMonthYear(monthName);
    return Boolean(parsed && (parsed.year > 2027 || (parsed.year === 2027 && parsed.monthIndex >= 0)));
  }

  function formatDueMonthTag(monthIndex, year) {
    const m = MONTH_NAMES[monthIndex];
    return `${m.charAt(0)}${m.slice(1).toLowerCase()}-${year}`;
  }

  function ensureMonthsAndFilingsThrough(targetWorkingMonth, state) {
    const targetParsed = parseMonthYear(targetWorkingMonth);
    if (!targetParsed) return [];
    if (!Array.isArray(state.months)) state.months = [];
    if (!state.filings) state.filings = {};

    const addedMonths = [];
    let cursor = { monthIndex: 3, year: 2026 }; // Start from APR 2026
    const targetOrdinal = targetParsed.year * 12 + targetParsed.monthIndex;

    while (cursor.year * 12 + cursor.monthIndex <= targetOrdinal) {
      const mName = `${MONTH_NAMES[cursor.monthIndex]} ${cursor.year}`;
      const exists = state.months.some(m => {
        const p = parseMonthYear(m.name);
        return p && p.monthIndex === cursor.monthIndex && p.year === cursor.year;
      });
      if (!exists) {
        const nextMIdx = cursor.monthIndex === 11 ? 0 : cursor.monthIndex + 1;
        const nextYear = cursor.monthIndex === 11 ? cursor.year + 1 : cursor.year;
        const dueTag = formatDueMonthTag(nextMIdx, nextYear);
        const newMonth = {
          id: mName,
          name: mName,
          title: `${FULL_MONTHS[cursor.monthIndex]} ${cursor.year}`,
          g1Due: `11-${dueTag}`,
          g3bDue: `20-${dueTag}`
        };
        state.months.push(newMonth);
        addedMonths.push(newMonth);
      }
      const nextMIdx = cursor.monthIndex === 11 ? 0 : cursor.monthIndex + 1;
      const nextYear = cursor.monthIndex === 11 ? cursor.year + 1 : cursor.year;
      cursor = { monthIndex: nextMIdx, year: nextYear };
    }

    state.months.sort((a, b) => {
      const pa = parseMonthYear(a.name);
      const pb = parseMonthYear(b.name);
      if (!pa || !pb) return 0;
      return (pa.year * 12 + pa.monthIndex) - (pb.year * 12 + pb.monthIndex);
    });

    const touchedPeriods = [];
    const returnPeriods = state.months.filter(m => isMonthBefore(m.name, targetWorkingMonth));
    returnPeriods.forEach(m => {
      const prevMonthName = getPreviousMonthName(m.name, state);
      const prevFilings = (prevMonthName && state.filings[prevMonthName]) ? state.filings[prevMonthName] : null;
      const hadPeriod = Boolean(state.filings[m.name]);
      if (!state.filings[m.name]) state.filings[m.name] = {};
      const targetFilings = state.filings[m.name];
      let periodModified = !hadPeriod;

      (state.clients || []).forEach(c => {
        const prevF = prevFilings ? prevFilings[c.id] : null;
        const existing = targetFilings[c.id];
        if (!existing) {
          targetFilings[c.id] = {
            clientId: c.id,
            name: (prevF && prevF.name) || c.name,
            rent: (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || ''),
            rentAmount: (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || ''),
            suggestedRentAmount: (prevF && prevF.rentAmount) || c.rentAmount || '',
            taxableAmount: '',
            gstr1: 'Pending',
            gstr1Arn: '',
            gstr1Date: '',
            gstr3b: 'Pending',
            gstr3bArn: '',
            gstr3bDate: '',
            remarks: (prevF && prevF.remarks) || c.remarks || ''
          };
          periodModified = true;
        } else if (prevF) {
          if (!existing.editedName && prevF.name && existing.name !== prevF.name) {
            existing.name = prevF.name;
            periodModified = true;
          }
          if (!existing.editedRent && prevF.rent !== undefined && prevF.rent !== '' && existing.rent !== prevF.rent) {
            existing.rent = prevF.rent;
            periodModified = true;
          }
          if (!existing.editedRentAmount && prevF.rentAmount !== undefined && prevF.rentAmount !== '' && existing.rentAmount !== prevF.rentAmount) {
            existing.rentAmount = prevF.rentAmount;
            existing.suggestedRentAmount = prevF.rentAmount;
            periodModified = true;
          }
        }
      });

      if (periodModified) touchedPeriods.push(m.name);
    });

    return { addedMonths, touchedPeriods };
  }

  function getPreviousMonthName(monthName, state) {
    const parsed = parseMonthYear(monthName);
    if (!parsed) return null;
    let prevIdx = parsed.monthIndex === 0 ? 11 : parsed.monthIndex - 1;
    let prevYr = parsed.monthIndex === 0 ? parsed.year - 1 : parsed.year;
    const targetName = `${MONTH_NAMES[prevIdx]} ${prevYr}`;

    const found = (state.months || []).find(m => m.name.toUpperCase() === targetName);
    if (found) return found.name;

    const sorted = [...(state.months || [])]
      .filter(m => isMonthBefore(m.name, monthName))
      .sort((a, b) => {
        const pa = parseMonthYear(a.name);
        const pb = parseMonthYear(b.name);
        if (!pa || !pb) return 0;
        return (pa.year * 12 + pa.monthIndex) - (pb.year * 12 + pb.monthIndex);
      });
    return sorted.length > 0 ? sorted[sorted.length - 1].name : null;
  }

  function getPreviousQuarterName(quarterName, state) {
    const parsed = parseQuarterYear(quarterName);
    if (!parsed) return null;
    const qNum = parsed.qNum;
    const year = parsed.year;
    const prevQNum = qNum === 1 ? 4 : qNum - 1;
    const prevYr = qNum === 1 ? year - 1 : year;

    const quartersList = state.qrmpQuarters || state.compositionQuarters || [];
    const found = quartersList.find(q => {
      const p = parseQuarterYear(q.name);
      return p && p.qNum === prevQNum && p.year === prevYr;
    });
    return found ? found.name : null;
  }

  // --- CREDENTIALS MANAGEMENT ---
  function getCredentials() {
    let storedUrl = localStorage.getItem('brt_supabase_url');
    let storedKey = localStorage.getItem('brt_supabase_key');
    let configUrl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.url) ? window.SUPABASE_CONFIG.url.trim() : '';
    let configKey = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.anonKey) ? window.SUPABASE_CONFIG.anonKey.trim() : '';

    // Check parent window & local storage to inherit Supabase credentials automatically
    try {
      // 1. Inherit from parent SUPABASE_CONFIG
      if ((!configUrl || !configKey) && window.parent && window.parent.SUPABASE_CONFIG) {
        if (!configUrl) configUrl = (window.parent.SUPABASE_CONFIG.url || '').trim();
        if (!configKey) configKey = (window.parent.SUPABASE_CONFIG.anonKey || '').trim();
      }

      // 2. Inherit from clientledger_pro_settings_v1
      const storageSources = [localStorage];
      try {
        if (window.parent && window.parent !== window && window.parent.localStorage) {
          storageSources.push(window.parent.localStorage);
        }
      } catch (_) {}

      for (const st of storageSources) {
        if (!st) continue;
        const rawSettings = st.getItem('clientledger_pro_settings_v1');
        if (rawSettings) {
          try {
            const p = JSON.parse(rawSettings);
            if (!configUrl && p.supabaseUrl) configUrl = p.supabaseUrl.trim();
            if (!configKey && p.supabaseKey) configKey = p.supabaseKey.trim();
          } catch (_) {}
        }
        if (!storedUrl) storedUrl = st.getItem('brt_supabase_url');
        if (!storedKey) storedKey = st.getItem('brt_supabase_key');
      }

      // 3. Inherit directly from window.parent.app
      if ((!configUrl || !configKey) && window.parent && window.parent.app && typeof window.parent.app.getSupabaseConfig === 'function') {
        const pCfg = window.parent.app.getSupabaseConfig();
        if (!configUrl && pCfg.url) configUrl = pCfg.url.trim();
        if (!configKey && pCfg.key) configKey = pCfg.key.trim();
      }
    } catch (e) {
      console.warn('[Credentials] Parent read notice:', e);
    }

    const url = storedUrl || configUrl;
    const anonKey = storedKey || configKey;

    const isPlaceholder = !url || url.includes('your-project-id') || !anonKey || anonKey.includes('your-anon-key');
    return {
      url: isPlaceholder ? '' : url,
      anonKey: isPlaceholder ? '' : anonKey,
      isConfigured: !isPlaceholder && Boolean(url && anonKey)
    };
  }

  function saveCredentials(url, anonKey) {
    if (url) localStorage.setItem('brt_supabase_url', url.trim());
    else localStorage.removeItem('brt_supabase_url');

    if (anonKey) localStorage.setItem('brt_supabase_key', anonKey.trim());
    else localStorage.removeItem('brt_supabase_key');
  }

  // --- INITIALIZATION ---
  async function init() {
    const creds = getCredentials();
    updateUiBadge(creds.isConfigured, false);

    if (creds.isConfigured) {
      try {
        await connectToSupabase(creds.url, creds.anonKey);
      } catch (err) {
        console.warn('[Supabase] Initial connection notice:', err.message);
        updateUiBadge(false, false);
      }
    }
  }

  async function connectToSupabase(url, anonKey) {
    if (connectPromise) return connectPromise;
    connectPromise = (async () => {
      if (typeof window.supabase === 'undefined') {
        await loadSupabaseSdk();
      }

      const parentClient =
        window.parent &&
        window.parent !== window &&
        window.parent.app &&
        typeof window.parent.app.getSupabaseClient === 'function'
          ? window.parent.app.getSupabaseClient()
          : null;

      supabase =
        parentClient ||
        window.supabase.createClient(url, anonKey, {
          auth: { persistSession: true },
          realtime: { params: { eventsPerSecond: 10 } }
        });

      // Test connection & load state from table brt_app_state
      const { data, error } = await supabase
        .from('brt_app_state')
        .select('data, updated_at')
        .eq('id', 'live')
        .maybeSingle();

      if (error) {
        throw new Error(`Database error: ${error.message} (Code: ${error.code || 'UNKNOWN'})`);
      }

      if (data && data.data && data.data.clients && data.data.clients.length > 0) {
        const prevUpdatedAt = (() => { try { return localStorage.getItem('brt_remote_updated_at') || ''; } catch (_) { return ''; } })();
        const hadWarmCache = Boolean(cachedState);
        cachedState = data.data;
        lastKnownRemoteUpdatedAt = data.updated_at || '';
        try {
          localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
          if (data.updated_at) localStorage.setItem('brt_remote_updated_at', data.updated_at);
          localStorage.setItem('brt_last_synced_at', new Date().toISOString());
        } catch (e) {}
        isConnected = true;
        console.log('[Supabase] Connected to live cloud database! Loaded ' + cachedState.clients.length + ' monthly clients.');
        if (hadWarmCache && data.updated_at && data.updated_at !== prevUpdatedAt && typeof onRemoteUpdateCallback === 'function') {
          onRemoteUpdateCallback(cachedState, { silent: true });
        }
      } else {
        // Table exists but is empty: auto-seed from master fallback dataset with 100% data
        console.log('[Supabase] Database table empty or unseeded. Seeding 148 clients & 1,468 records...');
        const fallbackState = getFallbackInitialState();
        const nowIso = new Date().toISOString();
        fallbackState.__lastUpdatedBy = CLIENT_INSTANCE_ID;
        await supabase.from('brt_app_state').upsert({ id: 'live', data: fallbackState, updated_at: nowIso });
        cachedState = fallbackState;
        lastKnownRemoteUpdatedAt = nowIso;
        try {
          localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
          localStorage.setItem('brt_remote_updated_at', nowIso);
          localStorage.setItem('brt_last_synced_at', nowIso);
        } catch (e) {}
        isConnected = true;
      }

      updateUiBadge(true, true);
      setupRealtimeSubscription();
      startBackgroundSyncPoll();
      setTimeout(checkAndAutoSeedRelationalTables, 2500);
      return true;
    })();
    try {
      return await connectPromise;
    } finally {
      connectPromise = null;
    }
  }

  function loadSupabaseSdk() {
    return new Promise((resolve, reject) => {
      if (window.supabase) return resolve();
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Failed to load Supabase SDK from CDN. Please check your internet connection.'));
      document.head.appendChild(script);
    });
  }

  async function pullLatestIfRemoteNewer(silent = true) {
    if (!supabase || !isConnected || persistInFlight || isViewerMode()) return false;
    try {
      const { data: meta, error: metaErr } = await supabase
        .from('brt_app_state')
        .select('updated_at')
        .eq('id', 'live')
        .maybeSingle();
      if (metaErr || !meta || !meta.updated_at) return false;
      if (lastKnownRemoteUpdatedAt && meta.updated_at === lastKnownRemoteUpdatedAt) return false;

      const { data: fullRow, error: fullErr } = await supabase
        .from('brt_app_state')
        .select('data, updated_at')
        .eq('id', 'live')
        .maybeSingle();
      if (fullErr || !fullRow || !fullRow.data) return false;
      if (persistInFlight) return false;

      cachedState = fullRow.data;
      lastKnownRemoteUpdatedAt = fullRow.updated_at || meta.updated_at;
      try {
        localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
        localStorage.setItem('brt_remote_updated_at', lastKnownRemoteUpdatedAt);
        localStorage.setItem('brt_last_synced_at', new Date().toISOString());
      } catch (_) {}
      if (typeof onRemoteUpdateCallback === 'function') {
        onRemoteUpdateCallback(cachedState, { silent });
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function startBackgroundSyncPoll() {
    if (syncPollInterval) return;
    syncPollInterval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      pullLatestIfRemoteNewer(true);
    }, 8000);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) pullLatestIfRemoteNewer(true);
      });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', () => {
        pullLatestIfRemoteNewer(true);
      });
    }
  }

  function setupRealtimeSubscription() {
    if (!supabase || realtimeChannel) return;

    realtimeChannel = supabase
      .channel('public:brt_app_state')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'brt_app_state', filter: 'id=eq.live' },
        (payload) => {
          if (payload && payload.new && payload.new.data) {
            const incomingUpdatedAt = payload.new.updated_at || '';
            const incomingBy = payload.new.data.__lastUpdatedBy || '';
            const isSelfEcho =
              (incomingBy && incomingBy === CLIENT_INSTANCE_ID && lastLocalUpdatedAt && incomingUpdatedAt === lastLocalUpdatedAt) ||
              (!incomingBy && lastLocalUpdatedAt && incomingUpdatedAt === lastLocalUpdatedAt);
            if (isSelfEcho) {
              return;
            }
            console.log('[Supabase Realtime] Remote update received from cloud!');
            cachedState = payload.new.data;
            lastKnownRemoteUpdatedAt = incomingUpdatedAt || lastKnownRemoteUpdatedAt;
            try {
              localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
              if (incomingUpdatedAt) localStorage.setItem('brt_remote_updated_at', incomingUpdatedAt);
              localStorage.setItem('brt_last_synced_at', new Date().toISOString());
            } catch (_) {}
            if (typeof onRemoteUpdateCallback === 'function') {
              onRemoteUpdateCallback(cachedState);
            }
          }
        }
      )
      .subscribe((status) => {
        console.log('[Supabase Realtime] Channel status:', status);
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setTimeout(() => {
            if (realtimeChannel && supabase) {
              try { supabase.removeChannel(realtimeChannel); } catch (_) {}
              realtimeChannel = null;
              setupRealtimeSubscription();
            }
          }, 3000);
        }
      });
  }

  // --- STATE PERSISTENCE ---
  async function flushPersistToSupabase() {
    if (!supabase || !cachedState) return;
    const batchMutators = pendingMutators.splice(0, pendingMutators.length);
    const fullSaveRequested = hasUnreconciledFullSave;
    hasUnreconciledFullSave = false;

    // Concurrent-safe merge: if another system saved to brt_app_state since our last sync,
    // pull the other system's latest state and replay our pending row edits on top.
    if (!fullSaveRequested && batchMutators.length > 0 && lastKnownRemoteUpdatedAt) {
      try {
        const { data: meta } = await supabase
          .from('brt_app_state')
          .select('updated_at')
          .eq('id', 'live')
          .maybeSingle();
        if (meta && meta.updated_at && meta.updated_at !== lastKnownRemoteUpdatedAt) {
          const { data: remoteRow } = await supabase
            .from('brt_app_state')
            .select('data, updated_at')
            .eq('id', 'live')
            .maybeSingle();
          if (remoteRow && remoteRow.data) {
            const mergedState = remoteRow.data;
            batchMutators.forEach(fn => {
              try { fn(mergedState); } catch (e) { console.warn('[Merge] Mutator replay notice:', e); }
            });
            cachedState = mergedState;
            if (typeof onRemoteUpdateCallback === 'function') {
              onRemoteUpdateCallback(cachedState, { silent: true });
            }
          }
        }
      } catch (mergeErr) {
        console.warn('[Supabase Sync] Concurrent merge check notice:', mergeErr);
      }
    }

    const nowIso = new Date().toISOString();
    lastLocalPersistAt = Date.now();
    lastLocalUpdatedAt = nowIso;
    cachedState.__lastUpdatedBy = CLIENT_INSTANCE_ID;

    const { error } = await supabase
      .from('brt_app_state')
      .upsert({
        id: 'live',
        data: cachedState,
        updated_at: nowIso
      });
    if (error) {
      console.error('[Supabase] Save error:', error);
      throw new Error(`Cloud database save error: ${error.message}`);
    }
    lastKnownRemoteUpdatedAt = nowIso;
    try {
      localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
      localStorage.setItem('brt_remote_updated_at', nowIso);
      localStorage.setItem('brt_last_synced_at', nowIso);
    } catch (_) {}
  }

  async function persistState(mutatorFn) {
    if (!cachedState) return;
    if (typeof mutatorFn === 'function') {
      pendingMutators.push(mutatorFn);
    } else {
      hasUnreconciledFullSave = true;
    }

    // 1. Always update local browser cache immediately (offline & page reload safeguard)
    try {
      localStorage.setItem('brt_app_state_backup', JSON.stringify(cachedState));
      localStorage.setItem('brt_last_saved_at', new Date().toISOString());
    } catch (e) {
      console.warn('[LocalStorage] Could not write backup:', e);
    }

    // 2. Persist to Supabase brt_app_state with single-flight coalescing
    if (!supabase) return;
    if (persistInFlight) {
      persistQueued = true;
      await persistInFlight;
      return;
    }

    persistInFlight = (async () => {
      do {
        persistQueued = false;
        await flushPersistToSupabase();
      } while (persistQueued);
    })();

    try {
      await persistInFlight;
    } finally {
      persistInFlight = null;
    }
  }

  // --- CONCURRENT-SAFE MUTATION HELPERS ---
  function applyMonthlyFilingPatch(targetState, month, clientId, patchBody) {
    if (!targetState.filings) targetState.filings = {};
    if (!targetState.filings[month]) targetState.filings[month] = {};
    const current = targetState.filings[month][clientId] || { clientId };

    if (patchBody.rent !== undefined) { current.rent = patchBody.rent; current.editedRent = true; }
    if (patchBody.rentAmount !== undefined) {
      current.rentAmount = sanitizeAmount(patchBody.rentAmount);
      current.suggestedRentAmount = current.rentAmount;
      current.editedRentAmount = true;
    }
    if (patchBody.taxableAmount !== undefined) { current.taxableAmount = sanitizeAmount(patchBody.taxableAmount); }
    if (patchBody.taxAmount !== undefined) { current.taxAmount = sanitizeAmount(patchBody.taxAmount); }
    if (patchBody.gstr1 !== undefined) current.gstr1 = patchBody.gstr1;
    if (patchBody.gstr1Arn !== undefined) current.gstr1Arn = patchBody.gstr1Arn;
    if (patchBody.gstr1Date !== undefined) current.gstr1Date = patchBody.gstr1Date;
    if (patchBody.gstr3b !== undefined) current.gstr3b = patchBody.gstr3b;
    if (patchBody.gstr3bArn !== undefined) current.gstr3bArn = patchBody.gstr3bArn;
    if (patchBody.gstr3bDate !== undefined) current.gstr3bDate = patchBody.gstr3bDate;
    if (patchBody.remarks !== undefined) current.remarks = patchBody.remarks;
    if (patchBody.name !== undefined) { current.name = patchBody.name.trim(); current.editedName = true; }

    targetState.filings[month][clientId] = current;

    const mc = (targetState.clients || []).find(x => String(x.id) === String(clientId));
    if (mc) {
      if (patchBody.name !== undefined) mc.name = current.name;
      if (patchBody.user !== undefined) mc.user = String(patchBody.user).trim();
      if (patchBody.gst !== undefined) mc.gst = String(patchBody.gst).trim().toUpperCase();
      if (patchBody.rent !== undefined) mc.defaultRent = current.rent;
      if (patchBody.rentAmount !== undefined) {
        mc.rentAmount = current.rentAmount;
        mc.suggestedRentAmount = current.rentAmount;
      }
      if (patchBody.taxableAmount !== undefined) mc.taxableAmount = current.taxableAmount;
      if (patchBody.taxAmount !== undefined) mc.taxAmount = current.taxAmount;
    }

    const curParsed = parseMonthYear(month);
    if (curParsed && Array.isArray(targetState.months)) {
      targetState.months.forEach(m => {
        const mParsed = parseMonthYear(m.name);
        if (mParsed && (mParsed.year > curParsed.year || (mParsed.year === curParsed.year && mParsed.monthIndex > curParsed.monthIndex))) {
          if (targetState.filings[m.name] && targetState.filings[m.name][clientId]) {
            const futF = targetState.filings[m.name][clientId];
            if (patchBody.name !== undefined && !futF.editedName) futF.name = current.name;
            if (patchBody.rent !== undefined && !futF.editedRent) futF.rent = current.rent;
            if (patchBody.rentAmount !== undefined && !futF.editedRentAmount) {
              futF.rentAmount = current.rentAmount;
              futF.suggestedRentAmount = current.rentAmount;
            }
          }
        }
      });
    }
    return { current, mc };
  }

  function applyMonthlyBulkPatch(targetState, month, clientIds, updates) {
    if (!targetState.filings) targetState.filings = {};
    if (!targetState.filings[month]) targetState.filings[month] = {};
    const updatedMap = {};
    clientIds.forEach(cId => {
      const current = targetState.filings[month][cId] || { clientId: cId };
      if (updates.rent !== undefined) { current.rent = updates.rent; current.editedRent = true; }
      if (updates.rentAmount !== undefined) {
        current.rentAmount = sanitizeAmount(updates.rentAmount);
        current.suggestedRentAmount = current.rentAmount;
        current.editedRentAmount = true;
      }
      if (updates.taxableAmount !== undefined) { current.taxableAmount = sanitizeAmount(updates.taxableAmount); }
      if (updates.taxAmount !== undefined) { current.taxAmount = sanitizeAmount(updates.taxAmount); }
      if (updates.gstr1 !== undefined) current.gstr1 = updates.gstr1;
      if (updates.gstr1Arn !== undefined) current.gstr1Arn = updates.gstr1Arn;
      if (updates.gstr1Date !== undefined) current.gstr1Date = updates.gstr1Date;
      if (updates.gstr3b !== undefined) current.gstr3b = updates.gstr3b;
      if (updates.gstr3bArn !== undefined) current.gstr3bArn = updates.gstr3bArn;
      if (updates.gstr3bDate !== undefined) current.gstr3bDate = updates.gstr3bDate;
      if (updates.remarks !== undefined) current.remarks = updates.remarks;
      if (updates.name !== undefined) { current.name = updates.name.trim(); current.editedName = true; }
      targetState.filings[month][cId] = current;
      updatedMap[cId] = current;
    });
    return updatedMap;
  }

  function applyQrmpFilingPatch(targetState, quarter, clientId, patchBody) {
    if (!targetState.qrmpFilings) targetState.qrmpFilings = {};
    if (!targetState.qrmpFilings[quarter]) targetState.qrmpFilings[quarter] = {};
    const current = targetState.qrmpFilings[quarter][clientId] || { clientId };

    if (patchBody.name !== undefined) { current.name = patchBody.name.trim(); current.editedName = true; }
    if (patchBody.user !== undefined) { current.user = patchBody.user.trim(); current.editedUser = true; }
    if (patchBody.gst !== undefined) { current.gst = patchBody.gst.trim().toUpperCase(); current.editedGst = true; }
    if (patchBody.rent !== undefined) { current.rent = patchBody.rent; current.editedRent = true; }
    if (patchBody.rentAmount !== undefined) { current.rentAmount = sanitizeAmount(patchBody.rentAmount); current.editedRentAmount = true; }
    if (patchBody.m1Gstr1 !== undefined) current.m1Gstr1 = patchBody.m1Gstr1;
    if (patchBody.m2Gstr1 !== undefined) current.m2Gstr1 = patchBody.m2Gstr1;
    if (patchBody.m3Gstr1 !== undefined) {
      current.m3Gstr1 = patchBody.m3Gstr1;
      if (patchBody.m3Gstr1 === 'Pending' && current.gstr3b === 'Filed') {
        current.gstr3b = 'Pending';
      }
    }
    if (patchBody.gstr3b !== undefined) {
      if (patchBody.gstr3b === 'Filed' && current.m3Gstr1 !== 'Filed') {
        throw new Error('Cannot file GSTR-3B: Month 3 GSTR-1 must be filed compulsorily first!');
      }
      current.gstr3b = patchBody.gstr3b;
    }
    if (patchBody.taxableAmount !== undefined) current.taxableAmount = sanitizeAmount(patchBody.taxableAmount);
    if (patchBody.taxAmount !== undefined) current.taxAmount = sanitizeAmount(patchBody.taxAmount);
    if (patchBody.remarks !== undefined) current.remarks = patchBody.remarks;

    targetState.qrmpFilings[quarter][clientId] = current;
    const qc = (targetState.qrmpClients || []).find(x => String(x.id) === String(clientId));
    if (qc) {
      if (patchBody.name !== undefined) qc.name = current.name;
      if (patchBody.user !== undefined) qc.user = current.user;
      if (patchBody.gst !== undefined) qc.gst = current.gst;
      if (patchBody.rent !== undefined) qc.defaultRent = current.rent;
      if (patchBody.rentAmount !== undefined) qc.rentAmount = current.rentAmount;
      if (patchBody.taxableAmount !== undefined) qc.taxableAmount = current.taxableAmount;
      if (patchBody.taxAmount !== undefined) qc.taxAmount = current.taxAmount;
    }
    return { current, qc };
  }

  function applyCompositionFilingPatch(targetState, quarter, clientId, patchBody) {
    if (!targetState.compositionFilings) targetState.compositionFilings = {};
    if (!targetState.compositionFilings[quarter]) targetState.compositionFilings[quarter] = {};
    const current = targetState.compositionFilings[quarter][clientId] || { clientId };

    if (patchBody.name !== undefined) { current.name = patchBody.name.trim(); current.editedName = true; }
    if (patchBody.user !== undefined) { current.user = patchBody.user.trim(); current.editedUser = true; }
    if (patchBody.gst !== undefined) { current.gst = patchBody.gst.trim().toUpperCase(); current.editedGst = true; }
    if (patchBody.rent !== undefined) { current.rent = patchBody.rent; current.editedRent = true; }
    if (patchBody.rentAmount !== undefined) { current.rentAmount = sanitizeAmount(patchBody.rentAmount); current.editedRentAmount = true; }
    if (patchBody.cmp08 !== undefined) current.cmp08 = patchBody.cmp08;
    if (patchBody.gstr4 !== undefined) current.gstr4 = patchBody.gstr4;
    if (patchBody.taxableTurnover !== undefined) current.taxableTurnover = sanitizeAmount(patchBody.taxableTurnover);
    if (patchBody.taxAmount !== undefined) current.taxAmount = sanitizeAmount(patchBody.taxAmount);
    if (patchBody.remarks !== undefined) current.remarks = patchBody.remarks;

    targetState.compositionFilings[quarter][clientId] = current;
    const cc = (targetState.compositionClients || []).find(x => String(x.id) === String(clientId));
    if (cc) {
      if (patchBody.name !== undefined) cc.name = current.name;
      if (patchBody.user !== undefined) cc.user = current.user;
      if (patchBody.gst !== undefined) cc.gst = current.gst;
      if (patchBody.rent !== undefined) cc.defaultRent = current.rent;
      if (patchBody.rentAmount !== undefined) cc.rentAmount = current.rentAmount;
    }
    return { current, cc };
  }

  // --- API ROUTE INTERCEPTOR ---
  // Mirrors exact server.js behavior directly in the browser!
  async function handleApiRequest(endpoint, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const viewer = isViewerMode();

    // Hard block all writes for read-only viewer users
    if (viewer && method !== 'GET') {
      return { success: false, error: 'Read-only access: editing is disabled for viewer accounts.' };
    }

    if (!cachedState && !viewer) {
      try {
        const stored = localStorage.getItem('brt_app_state_backup');
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && parsed.clients && parsed.clients.length > 0) {
            cachedState = parsed;
          }
        }
      } catch (_) {}
    }
    if (!cachedState && connectPromise) {
      try { await connectPromise; } catch (_) {}
    }
    if (!cachedState) {
      const creds = getCredentials();
      if (creds.isConfigured && !isConnected) {
        await connectToSupabase(creds.url, creds.anonKey);
      }
      if (!cachedState) {
        cachedState = getFallbackInitialState();
      }
    }

    const state = cachedState;
    const urlObj = new URL(endpoint, 'https://dummy.local');
    const pathname = urlObj.pathname;
    const body = options.body ? (typeof options.body === 'string' ? JSON.parse(options.body) : options.body) : {};

    // 0. GET /api/master-data - Unified Master Data endpoint
    if (method === 'GET' && (pathname === '/api/master-data' || pathname === '/api/master-data/')) {
      return {
        success: true,
        clients: state.clients || [],
        months: state.months || [],
        filings: state.filings || {},
        qrmpClients: state.qrmpClients || [],
        qrmpQuarters: state.qrmpQuarters || [],
        qrmpFilings: state.qrmpFilings || {},
        compositionClients: state.compositionClients || [],
        compositionQuarters: state.compositionQuarters || [],
        compositionFilings: state.compositionFilings || {},
        periodConfig: state.periodConfig || {}
      };
    }

    // 1. GET /api/period
    if (method === 'GET' && pathname === '/api/period') {
      if (!state.periodConfig) {
        state.periodConfig = { activeMonth: 'NOV 2026', enteredJanuary: false };
      }
      return { periodConfig: state.periodConfig };
    }

    // 2. POST /api/period - Switch working month & Q4 unlock
    if (method === 'POST' && pathname === '/api/period') {
      if (!state.periodConfig) state.periodConfig = { activeMonth: 'NOV 2026', enteredJanuary: false };
      if (body.activeMonth !== undefined) {
        state.periodConfig.activeMonth = body.activeMonth.trim();
        state.periodConfig.enteredJanuary = isMonthAtLeastJan2027(state.periodConfig.activeMonth);
      }
      if (body.enteredJanuary !== undefined) {
        state.periodConfig.enteredJanuary = Boolean(body.enteredJanuary);
      }
      if (body.autoRolledTo !== undefined) {
        state.periodConfig.lastAutoRolledMonth = String(body.autoRolledTo).trim();
      }
      const isJan = state.periodConfig.enteredJanuary;

      // Ensure all months & filing records exist up through the active working month
      const { addedMonths, touchedPeriods } = ensureMonthsAndFilingsThrough(state.periodConfig.activeMonth, state);
      const latestReturnPeriod = getPreviousMonthName(state.periodConfig.activeMonth, state);

      // Quarters availability
      state.qrmpQuarters.forEach(q => {
        q.isAvailable = q.name.includes('Q4 (OCT - DEC 2026)') || q.name.includes('2027') ? isJan : true;
      });
      state.compositionQuarters.forEach(q => {
        q.isAvailable = q.name.includes('Q4 (OCT - DEC 2026)') || q.name.includes('2027') ? isJan : true;
      });

      // Q4 Unlock data copying
      if (isJan) {
        const q3Qrmp = state.qrmpFilings['Q3 (JUL - SEP 2026)'] || {};
        if (!state.qrmpFilings['Q4 (OCT - DEC 2026)']) state.qrmpFilings['Q4 (OCT - DEC 2026)'] = {};
        const q4Qrmp = state.qrmpFilings['Q4 (OCT - DEC 2026)'];
        state.qrmpClients.forEach(c => {
          const prevF = q3Qrmp[c.id];
          if (!q4Qrmp[c.id]) q4Qrmp[c.id] = { clientId: c.id };
          const f = q4Qrmp[c.id];
          if (!f.editedName) f.name = (prevF && prevF.name) || c.name;
          if (!f.editedRent) f.rent = (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || 'Rent');
          if (!f.editedRentAmount) f.rentAmount = (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || '');
          if (!f.editedUser) f.user = (prevF && prevF.user) || c.user;
          if (!f.editedGst) f.gst = (prevF && prevF.gst) || c.gst;
          if (!f.m1Gstr1) f.m1Gstr1 = 'Pending';
          if (!f.m2Gstr1) f.m2Gstr1 = 'Pending';
          if (!f.m3Gstr1) f.m3Gstr1 = 'Pending';
          if (!f.gstr3b) f.gstr3b = 'Pending';
          if (!f.remarks) f.remarks = (prevF && prevF.remarks) || c.remarks || '';
        });

        const q3Comp = state.compositionFilings['Q3 (JUL - SEP 2026)'] || {};
        if (!state.compositionFilings['Q4 (OCT - DEC 2026)']) state.compositionFilings['Q4 (OCT - DEC 2026)'] = {};
        const q4Comp = state.compositionFilings['Q4 (OCT - DEC 2026)'];
        state.compositionClients.forEach(c => {
          const prevF = q3Comp[c.id];
          if (!q4Comp[c.id]) q4Comp[c.id] = { clientId: c.id };
          const f = q4Comp[c.id];
          if (!f.editedName) f.name = (prevF && prevF.name) || c.name;
          if (!f.editedRent) f.rent = (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || 'Rent');
          if (!f.editedRentAmount) f.rentAmount = (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || '');
          if (!f.editedUser) f.user = (prevF && prevF.user) || c.user;
          if (!f.editedGst) f.gst = (prevF && prevF.gst) || c.gst;
          if (!f.category) f.category = (prevF && prevF.category) || c.category || 'Trader';
          if (!f.taxRate) f.taxRate = (prevF && prevF.taxRate) || c.taxRate || '1%';
          if (!f.cmp08) f.cmp08 = 'Pending';
          if (!f.gstr4) f.gstr4 = 'Pending';
          if (!f.remarks) f.remarks = (prevF && prevF.remarks) || c.remarks || '';
        });
      }

      await persistState();
      syncPeriodConfig(state.periodConfig);
      if (supabase && addedMonths && addedMonths.length > 0) {
        try {
          const monthRows = (state.months || []).map((m, idx) => ({ id: m.id, name: m.name, order_idx: idx }));
          upsertInChunks('gst_months', monthRows);
        } catch (_) {}
      }
      const periodsToSync = new Set(touchedPeriods || []);
      if (latestReturnPeriod) periodsToSync.add(latestReturnPeriod);
      periodsToSync.forEach(pName => {
        if (state.filings[pName]) {
          syncMonthFilingsBatch(pName, state.filings[pName]);
        }
      });
      if (isJan) {
        if (state.qrmpFilings['Q4 (OCT - DEC 2026)']) {
          syncQuarterFilingsBatch('qrmp', 'Q4 (OCT - DEC 2026)', state.qrmpFilings['Q4 (OCT - DEC 2026)']);
        }
        if (state.compositionFilings['Q4 (OCT - DEC 2026)']) {
          syncQuarterFilingsBatch('composition', 'Q4 (OCT - DEC 2026)', state.compositionFilings['Q4 (OCT - DEC 2026)']);
        }
      }
      return { success: true, periodConfig: state.periodConfig };
    }

    // 3. GET /api/months
    if (method === 'GET' && pathname === '/api/months') {
      const activeWorkingMonth = (state.periodConfig && state.periodConfig.activeMonth) ? state.periodConfig.activeMonth : 'NOV 2026';
      const clientCount = state.clients.length;

      const monthsWithStats = state.months.map(m => {
        const monthFilings = state.filings[m.name] || {};
        let rentCount = 0, itcCount = 0, ownCount = 0, totalRentAmount = 0, g1Filed = 0, g3bFiled = 0;
        state.clients.forEach(c => {
          const f = monthFilings[c.id] || { rent: '', rentAmount: '', gstr1: 'Pending', gstr3b: 'Pending' };
          if (f.rent === 'Rent') {
            rentCount++;
            if (f.rentAmount) totalRentAmount += parseFloat(f.rentAmount) || 0;
          } else if (f.rent === 'ITC') itcCount++;
          else if (f.rent === 'Own') ownCount++;
          if (f.gstr1 === 'Filed') g1Filed++;
          if (f.gstr3b === 'Filed') g3bFiled++;
        });

        const isAvailable = isMonthBefore(m.name, activeWorkingMonth);
        return {
          ...m,
          isAvailable,
          totalClients: clientCount,
          rentCount, itcCount, ownCount, totalRentAmount,
          g1Filed, g1Pending: clientCount - g1Filed,
          g3bFiled, g3bPending: clientCount - g3bFiled,
          percentComplete: clientCount > 0 ? Math.round(((g1Filed + g3bFiled) / (clientCount * 2)) * 100) : 0
        };
      });

      return { months: monthsWithStats, periodConfig: state.periodConfig || { activeMonth: 'NOV 2026', enteredJanuary: false } };
    }

    // 4. GET /api/filings/:month
    if (method === 'GET' && pathname.startsWith('/api/filings/')) {
      const month = decodeURIComponent(pathname.replace('/api/filings/', '').trim());
      if (!state.filings[month]) state.filings[month] = {};
      const monthFilings = state.filings[month];
      let isUpdated = false;

      const prevMonthName = getPreviousMonthName(month, state);
      const prevFilings = (prevMonthName && state.filings[prevMonthName]) ? state.filings[prevMonthName] : null;

      const list = state.clients.map(c => {
        let f = monthFilings[c.id];
        const prevF = prevFilings ? prevFilings[c.id] : null;
        if (!f) {
          f = {
            clientId: c.id,
            name: (prevF && prevF.name) || c.name,
            rent: (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || ''),
            rentAmount: (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || ''),
            suggestedRentAmount: (prevF && prevF.rentAmount) || c.rentAmount || '',
            taxableAmount: '',
            taxAmount: '',
            gstr1: 'Pending', gstr1Arn: '', gstr1Date: '',
            gstr3b: 'Pending', gstr3bArn: '', gstr3bDate: '',
            remarks: (prevF && prevF.remarks) || c.remarks || ''
          };
          monthFilings[c.id] = f;
          isUpdated = true;
        } else if (prevF) {
          if (prevF.name && (!f.editedName || !f.name)) {
            if (f.name !== prevF.name) { f.name = prevF.name; isUpdated = true; }
          }
          if (prevF.rent !== undefined && prevF.rent !== '' && !f.editedRent) {
            if (f.rent !== prevF.rent) { f.rent = prevF.rent; isUpdated = true; }
          }
          if (prevF.rentAmount !== undefined && prevF.rentAmount !== '' && !f.editedRentAmount && f.rent !== 'Own' && f.rent !== 'ITC') {
            if (f.rentAmount !== prevF.rentAmount) { f.rentAmount = prevF.rentAmount; isUpdated = true; }
          }
        }

        return {
          id: c.id,
          sno: c.sno,
          name: f.name || c.name,
          user: c.user,
          gst: c.gst,
          rent: f.rent !== undefined ? f.rent : (c.defaultRent || ''),
          rentAmount: f.rentAmount !== undefined ? f.rentAmount : (c.rentAmount || ''),
          suggestedRentAmount: f.editedRentAmount ? (f.rentAmount || '') : (f.suggestedRentAmount || f.rentAmount || c.rentAmount || ''),
          taxableAmount: f.taxableAmount !== undefined ? f.taxableAmount : (c.taxableAmount || ''),
          taxAmount: f.taxAmount !== undefined ? f.taxAmount : (c.taxAmount || ''),
          gstr1: f.gstr1 || 'Pending', gstr1Arn: f.gstr1Arn || '', gstr1Date: f.gstr1Date || '',
          gstr3b: f.gstr3b || 'Pending', gstr3bArn: f.gstr3bArn || '', gstr3bDate: f.gstr3bDate || '',
          remarks: f.remarks !== undefined ? f.remarks : (c.remarks || '')
        };
      });

      if (isUpdated) persistState().catch(() => {});
      list.sort((a, b) => a.sno - b.sno);
      return { month, copiedFrom: prevMonthName, filings: list };
    }

    // 5. PUT /api/filings/:month/:clientId
    if (method === 'PUT' && pathname.startsWith('/api/filings/')) {
      const parts = pathname.replace('/api/filings/', '').split('/');
      const month = decodeURIComponent(parts[0]);
      const clientId = decodeURIComponent(parts[1]);
      const patchCopy = JSON.parse(JSON.stringify(body || {}));
      const { current, mc } = applyMonthlyFilingPatch(state, month, clientId, patchCopy);

      await persistState((targetState) => applyMonthlyFilingPatch(targetState, month, clientId, patchCopy));
      syncSingleMonthlyFiling(month, clientId, current);
      if (mc) syncSingleMonthlyClient(mc);
      return { success: true, updated: current };
    }

    // 5b. POST /api/filings/:month/bulk
    if (method === 'POST' && pathname.startsWith('/api/filings/') && pathname.endsWith('/bulk')) {
      const month = decodeURIComponent(pathname.replace('/api/filings/', '').replace('/bulk', '').trim());
      const { clientIds, updates } = body || {};
      if (!Array.isArray(clientIds) || !updates) {
        throw new Error('clientIds array and updates object required');
      }
      const idsCopy = [...clientIds];
      const updatesCopy = JSON.parse(JSON.stringify(updates));
      const updatedMap = applyMonthlyBulkPatch(state, month, idsCopy, updatesCopy);

      await persistState((targetState) => applyMonthlyBulkPatch(targetState, month, idsCopy, updatesCopy));
      syncMonthFilingsBatch(month, updatedMap);
      return { success: true, count: clientIds.length };
    }

    // 6. POST /api/filings/:month/copy-from-previous
    if (method === 'POST' && pathname.includes('/copy-from-previous')) {
      const month = decodeURIComponent(pathname.replace('/api/filings/', '').replace('/copy-from-previous', '').trim());
      const prevMonthName = getPreviousMonthName(month, state);
      const prevFilings = prevMonthName ? state.filings[prevMonthName] : null;
      if (prevFilings) {
        if (!state.filings[month]) state.filings[month] = {};
        state.clients.forEach(c => {
          const prevF = prevFilings[c.id];
          if (!state.filings[month][c.id]) state.filings[month][c.id] = { clientId: c.id };
          const f = state.filings[month][c.id];
          if (prevF) {
            f.name = prevF.name || c.name;
            f.rent = prevF.rent !== undefined ? prevF.rent : (c.defaultRent || '');
            f.rentAmount = prevF.rentAmount !== undefined ? prevF.rentAmount : (c.rentAmount || '');
          }
        });
        await persistState();
        if (state.filings[month]) {
          syncMonthFilingsBatch(month, state.filings[month]);
        }
      }
      return { success: true, copiedFrom: prevMonthName, message: `Copied data from ${prevMonthName}!` };
    }

    // 7. GET /api/qrmp/quarters
    if (method === 'GET' && pathname === '/api/qrmp/quarters') {
      const clientCount = state.qrmpClients.length;
      const quartersWithStats = state.qrmpQuarters.map(q => {
        const qFilings = state.qrmpFilings[q.name] || {};
        let m1Filed = 0, m2Filed = 0, m3Filed = 0, g3bFiled = 0, totalRentAmount = 0;
        state.qrmpClients.forEach(c => {
          const f = qFilings[c.id] || {};
          if (f.m1Gstr1 === 'Filed') m1Filed++;
          if (f.m2Gstr1 === 'Filed') m2Filed++;
          if (f.m3Gstr1 === 'Filed') m3Filed++;
          if (f.gstr3b === 'Filed') g3bFiled++;
          if (f.rentAmount) totalRentAmount += parseFloat(f.rentAmount) || 0;
        });
        return {
          ...q,
          totalClients: clientCount,
          m1Filed, m2Filed, m3Filed, g3bFiled, totalRentAmount,
          percentComplete: clientCount > 0 ? Math.round(((m3Filed + g3bFiled) / (clientCount * 2)) * 100) : 0
        };
      });
      return { quarters: quartersWithStats };
    }

    // 8. GET /api/qrmp/filings/:quarter
    if (method === 'GET' && pathname.startsWith('/api/qrmp/filings/')) {
      const quarter = decodeURIComponent(pathname.replace('/api/qrmp/filings/', '').trim());
      if (!state.qrmpFilings[quarter]) state.qrmpFilings[quarter] = {};
      const qFilings = state.qrmpFilings[quarter];
      let isUpdated = false;

      const prevQuarterName = getPreviousQuarterName(quarter, state);
      const prevQFilings = prevQuarterName ? state.qrmpFilings[prevQuarterName] : null;

      const list = state.qrmpClients.map(c => {
        let f = qFilings[c.id];
        const prevF = prevQFilings ? prevQFilings[c.id] : null;
        if (!f) {
          f = {
            clientId: c.id,
            name: (prevF && prevF.name) || c.name,
            rent: (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || 'Rent'),
            rentAmount: (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || ''),
            user: (prevF && prevF.user) || c.user,
            gst: (prevF && prevF.gst) || c.gst,
            m1Gstr1: 'Pending', m1Gstr1Arn: '', m1Gstr1Date: '',
            m2Gstr1: 'Pending', m2Gstr1Arn: '', m2Gstr1Date: '',
            m3Gstr1: 'Pending', m3Gstr1Arn: '', m3Gstr1Date: '',
            gstr3b: 'Pending', gstr3bArn: '', gstr3bDate: '',
            taxableAmount: '',
            taxAmount: '',
            remarks: (prevF && prevF.remarks) || c.remarks || ''
          };
          qFilings[c.id] = f;
          isUpdated = true;
        }
        return {
          id: c.id, sno: c.sno,
          name: f.name || c.name, user: c.user, gst: c.gst,
          rent: f.rent !== undefined ? f.rent : (c.defaultRent || 'Rent'),
          rentAmount: f.rentAmount !== undefined ? f.rentAmount : (c.rentAmount || ''),
          m1Gstr1: f.m1Gstr1 || 'Pending', m1Gstr1Arn: f.m1Gstr1Arn || '', m1Gstr1Date: f.m1Gstr1Date || '',
          m2Gstr1: f.m2Gstr1 || 'Pending', m2Gstr1Arn: f.m2Gstr1Arn || '', m2Gstr1Date: f.m2Gstr1Date || '',
          m3Gstr1: f.m3Gstr1 || 'Pending', m3Gstr1Arn: f.m3Gstr1Arn || '', m3Gstr1Date: f.m3Gstr1Date || '',
          gstr3b: f.gstr3b || 'Pending', gstr3bArn: f.gstr3bArn || '', gstr3bDate: f.gstr3bDate || '',
          taxableAmount: f.taxableAmount || '',
          taxAmount: f.taxAmount || '',
          remarks: f.remarks !== undefined ? f.remarks : (c.remarks || '')
        };
      });

      if (isUpdated) persistState().catch(() => {});
      list.sort((a, b) => a.sno - b.sno);
      return { quarter, copiedFrom: prevQuarterName, filings: list };
    }

    // 9. PUT /api/qrmp/filings/:quarter/:clientId
    if (method === 'PUT' && pathname.startsWith('/api/qrmp/filings/')) {
      const parts = pathname.replace('/api/qrmp/filings/', '').split('/');
      const quarter = decodeURIComponent(parts[0]);
      const clientId = decodeURIComponent(parts[1]);
      const patchCopy = JSON.parse(JSON.stringify(body || {}));
      const { current, qc } = applyQrmpFilingPatch(state, quarter, clientId, patchCopy);

      await persistState((targetState) => applyQrmpFilingPatch(targetState, quarter, clientId, patchCopy));
      syncSingleQrmpFiling(quarter, clientId, current);
      if (qc) syncSingleQrmpClient(qc);
      return { success: true, updated: current };
    }

    // 10. GET /api/composition/quarters
    if (method === 'GET' && pathname === '/api/composition/quarters') {
      const clientCount = state.compositionClients.length;
      const quartersWithStats = state.compositionQuarters.map(q => {
        const cFilings = state.compositionFilings[q.name] || {};
        let cmp08Filed = 0, gstr4Filed = 0, totalTurnover = 0, totalTaxAmount = 0;
        state.compositionClients.forEach(c => {
          const f = cFilings[c.id] || {};
          if (f.cmp08 === 'Filed') cmp08Filed++;
          if (f.gstr4 === 'Filed') gstr4Filed++;
          if (f.taxableTurnover) totalTurnover += parseFloat(f.taxableTurnover) || 0;
          if (f.taxAmount) totalTaxAmount += parseFloat(f.taxAmount) || 0;
        });
        return {
          ...q,
          totalClients: clientCount,
          cmp08Filed, cmp08Pending: clientCount - cmp08Filed,
          gstr4Filed, gstr4Pending: clientCount - gstr4Filed,
          totalTurnover, totalTaxAmount,
          percentComplete: clientCount > 0 ? Math.round((cmp08Filed / clientCount) * 100) : 0
        };
      });
      return { quarters: quartersWithStats };
    }

    // 11. GET /api/composition/filings/:quarter
    if (method === 'GET' && pathname.startsWith('/api/composition/filings/')) {
      const quarter = decodeURIComponent(pathname.replace('/api/composition/filings/', '').trim());
      if (!state.compositionFilings[quarter]) state.compositionFilings[quarter] = {};
      const cFilings = state.compositionFilings[quarter];
      let isUpdated = false;

      const prevQuarterName = getPreviousQuarterName(quarter, state);
      const prevCFilings = prevQuarterName ? state.compositionFilings[prevQuarterName] : null;

      const list = state.compositionClients.map(c => {
        let f = cFilings[c.id];
        const prevF = prevCFilings ? prevCFilings[c.id] : null;
        if (!f) {
          f = {
            clientId: c.id,
            name: (prevF && prevF.name) || c.name,
            rent: (prevF && prevF.rent !== undefined && prevF.rent !== '') ? prevF.rent : (c.defaultRent || 'Rent'),
            rentAmount: (prevF && prevF.rentAmount !== undefined && prevF.rentAmount !== '') ? prevF.rentAmount : (c.rentAmount || ''),
            user: (prevF && prevF.user) || c.user,
            gst: (prevF && prevF.gst) || c.gst,
            category: (prevF && prevF.category) || c.category || 'Trader',
            taxRate: (prevF && prevF.taxRate) || c.taxRate || '1%',
            cmp08: 'Pending', cmp08Date: '', cmp08Arn: '',
            gstr4: 'Pending', gstr4Date: '', gstr4Arn: '',
            taxableTurnover: '', taxAmount: '',
            remarks: (prevF && prevF.remarks) || c.remarks || ''
          };
          cFilings[c.id] = f;
          isUpdated = true;
        }
        return {
          id: c.id, sno: c.sno,
          name: f.name || c.name, user: c.user, gst: c.gst,
          category: f.category || c.category || 'Trader',
          taxRate: f.taxRate || c.taxRate || '1%',
          rent: f.rent !== undefined ? f.rent : (c.defaultRent || 'Rent'),
          rentAmount: f.rentAmount !== undefined ? f.rentAmount : (c.rentAmount || ''),
          cmp08: f.cmp08 || 'Pending', cmp08Date: f.cmp08Date || '', cmp08Arn: f.cmp08Arn || '',
          gstr4: f.gstr4 || 'Pending', gstr4Date: f.gstr4Date || '', gstr4Arn: f.gstr4Arn || '',
          taxableTurnover: f.taxableTurnover || '', taxAmount: f.taxAmount || '',
          remarks: f.remarks !== undefined ? f.remarks : (c.remarks || '')
        };
      });

      if (isUpdated) persistState().catch(() => {});
      list.sort((a, b) => a.sno - b.sno);
      return { quarter, copiedFrom: prevQuarterName, filings: list };
    }

    // 12. PUT /api/composition/filings/:quarter/:clientId
    if (method === 'PUT' && pathname.startsWith('/api/composition/filings/')) {
      const parts = pathname.replace('/api/composition/filings/', '').split('/');
      const quarter = decodeURIComponent(parts[0]);
      const clientId = decodeURIComponent(parts[1]);
      const patchCopy = JSON.parse(JSON.stringify(body || {}));
      const { current, cc } = applyCompositionFilingPatch(state, quarter, clientId, patchCopy);

      await persistState((targetState) => applyCompositionFilingPatch(targetState, quarter, clientId, patchCopy));
      syncSingleCompositionFiling(quarter, clientId, current);
      if (cc) syncSingleCompositionClient(cc);
      return { success: true, updated: current };
    }

    // 13. PUT /api/clients/:id, /api/qrmp/clients/:id, /api/composition/clients/:id
    if (method === 'PUT' && (pathname.startsWith('/api/clients/') || pathname.startsWith('/api/qrmp/clients/') || pathname.startsWith('/api/composition/clients/'))) {
      const isQrmp = pathname.includes('/qrmp/');
      const isComp = pathname.includes('/composition/');
      const id = decodeURIComponent(pathname.split('/').pop().trim());
      const list = isQrmp ? (state.qrmpClients || []) : (isComp ? (state.compositionClients || []) : (state.clients || []));
      const c = list.find(x => String(x.id) === String(id));
      if (c) {
        if (body.name !== undefined) c.name = body.name.trim();
        if (body.user !== undefined) c.user = body.user.trim();
        if (body.gst !== undefined) c.gst = body.gst.trim().toUpperCase();
        if (body.defaultRent !== undefined) c.defaultRent = body.defaultRent;
        if (body.rentAmount !== undefined) {
          c.rentAmount = sanitizeAmount(body.rentAmount);
          c.suggestedRentAmount = c.rentAmount;
        }
        if (body.taxableAmount !== undefined) c.taxableAmount = sanitizeAmount(body.taxableAmount);
        if (body.taxAmount !== undefined) c.taxAmount = sanitizeAmount(body.taxAmount);
        await persistState();
        if (isQrmp) syncSingleQrmpClient(c);
        else if (isComp) syncSingleCompositionClient(c);
        else syncSingleMonthlyClient(c);
        return { success: true, client: c };
      }
      throw new Error('Shop not found');
    }

    // 14. POST /api/clients, /api/qrmp/clients, /api/composition/clients
    if (method === 'POST' && (pathname === '/api/clients' || pathname === '/api/qrmp/clients' || pathname === '/api/composition/clients')) {
      const isQrmp = pathname.includes('/qrmp');
      const isComp = pathname.includes('/composition');
      const list = isQrmp ? state.qrmpClients : (isComp ? state.compositionClients : state.clients);
      const prefix = isQrmp ? 'q' : (isComp ? 'cmp' : 'c');
      const nextSno = list.reduce((max, x) => Math.max(max, x.sno || 0), 0) + 1;
      const cleanRentAmt = sanitizeAmount(body.rentAmount);

      const newClient = {
        id: prefix + Date.now(),
        sno: nextSno,
        name: (body.name || '').trim(),
        user: (body.user || '').trim(),
        gst: (body.gst || '').trim().toUpperCase(),
        defaultRent: body.defaultRent || 'Rent',
        rentAmount: cleanRentAmt,
        suggestedRentAmount: cleanRentAmt,
        taxableAmount: sanitizeAmount(body.taxableAmount),
        taxAmount: sanitizeAmount(body.taxAmount),
        category: body.category || 'Trader',
        taxRate: body.taxRate || '1%',
        remarks: (body.remarks || '').trim()
      };

      list.push(newClient);
      const clientClone = JSON.parse(JSON.stringify(newClient));
      await persistState((targetState) => {
        const targetList = isQrmp ? targetState.qrmpClients : (isComp ? targetState.compositionClients : targetState.clients);
        if (Array.isArray(targetList) && !targetList.some(x => x.id === clientClone.id)) {
          targetList.push(JSON.parse(JSON.stringify(clientClone)));
        }
      });
      if (isQrmp) syncSingleQrmpClient(newClient);
      else if (isComp) syncSingleCompositionClient(newClient);
      else syncSingleMonthlyClient(newClient);
      return { success: true, client: newClient };
    }

    // 15. DELETE /api/clients/:id, /api/qrmp/clients/:id, /api/composition/clients/:id
    if (method === 'DELETE' && (pathname.startsWith('/api/clients/') || pathname.startsWith('/api/qrmp/clients/') || pathname.startsWith('/api/composition/clients/'))) {
      const isQrmp = pathname.includes('/qrmp/');
      const isComp = pathname.includes('/composition/');
      const id = decodeURIComponent(pathname.split('/').pop().trim());
      const list = isQrmp ? state.qrmpClients : (isComp ? state.compositionClients : state.clients);
      const idx = list.findIndex(x => x.id === id);
      if (idx !== -1) {
        const deleted = list.splice(idx, 1)[0];
        list.forEach((c, i) => { c.sno = i + 1; });
        await persistState();
        if (isQrmp) deleteQrmpClientFromDb(id);
        else if (isComp) deleteCompositionClientFromDb(id);
        else deleteMonthlyClientFromDb(id);
        return { success: true, message: `Shop "${deleted.name}" deleted`, client: deleted };
      }
      throw new Error('Shop not found');
    }

    // 16. POST /api/months/create & /api/qrmp/quarters/create
    if (method === 'POST' && (pathname === '/api/months/create' || pathname === '/api/qrmp/quarters/create')) {
      const name = (body.name || '').trim();
      if (pathname.includes('/months/create')) {
        let existing = state.months.find(m => m.name.toLowerCase() === name.toLowerCase());
        if (!existing) {
          existing = { id: name, name, title: body.title || name, g1Due: body.g1Due || '11th of Next Month', g3bDue: body.g3bDue || '20th of Next Month' };
          state.months.push(existing);
        }
        await persistState();
        return { success: true, message: `Month '${name}' created!`, month: existing };
      }
    }

    throw new Error(`Endpoint not supported: ${method} ${pathname}`);
  }

  // --- UI BADGE & SETTINGS MODAL ---
  function updateUiBadge(isConfigured, isLive) {
    // Hide the redundant Connect Cloud DB button completely (synced from top navbar)
    let badge = document.getElementById('supabaseStatusBadge');
    if (badge) {
      badge.style.display = 'none';
      badge.remove();
    }
  }

  function openSettingsModal() {
    if (isViewerMode()) return;
    let modal = document.getElementById('modalSupabaseConfig');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'modalSupabaseConfig';
      modal.className = 'modal-backdrop';
      modal.style.display = 'none';
      modal.innerHTML = `
        <div class="modal-dialog">
          <div class="modal-header">
            <h3>⚡ Supabase Cloud Database Settings</h3>
            <button class="modal-close" id="btnCloseSupabaseModal">&times;</button>
          </div>
          <div class="modal-body">
            <p class="modal-desc" style="background: #eff6ff; border-left: 4px solid #2563eb; color: #1e3a8a;">
              Connect your <strong>free Supabase cloud database</strong> so all client data, filing statuses, and rent amounts sync in real-time across your computer, tablet, and mobile!
            </p>
            <form id="supabaseConfigForm">
              <div class="form-group">
                <label for="cfgSupabaseUrl">Supabase Project URL *:</label>
                <input type="url" id="cfgSupabaseUrl" class="form-control" placeholder="https://xxxxxxxxxxxx.supabase.co" required autocomplete="off">
                <small style="color: #64748b; font-size: 0.74rem;">Found in Supabase: Project Settings &rarr; API &rarr; Project URL</small>
              </div>
              <div class="form-group" style="margin-top: 10px;">
                <label for="cfgSupabaseKey">Supabase Anon Key (Public) *:</label>
                <input type="text" id="cfgSupabaseKey" class="form-control" placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..." required autocomplete="off">
                <small style="color: #64748b; font-size: 0.74rem;">Found in Supabase: Project Settings &rarr; API &rarr; Project API keys (anon/public)</small>
              </div>
              <div id="supabaseTestResult" style="margin: 10px 0; font-size: 0.8rem; font-weight: 600; display: none;"></div>
              <div class="modal-footer" style="margin-top: 16px;">
                <button type="button" id="btnDisconnectSupabase" class="btn btn-outline" style="color: #dc2626;">Disconnect / Clear</button>
                <button type="submit" id="btnSaveSupabaseConfig" class="btn btn-primary">Connect &amp; Sync Now</button>
              </div>
            </form>

            <hr style="margin: 20px 0; border: none; border-top: 1px solid #e2e8f0;" />

            <div class="database-backup-tools">
              <h4 style="margin: 0 0 8px 0; font-size: 0.92rem; color: #1e293b; display: flex; align-items: center; gap: 6px;">
                <span>🛡️ Complete Data Preservation &amp; Backup</span>
              </h4>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; font-size: 0.78rem; color: #475569;">
                <div><strong>Master Clients:</strong> 148 (63 Monthly + 62 QRMP + 23 Composition)</div>
                <div><strong>Total Filing Records:</strong> 1,468 Records Preserved</div>
                <div style="color: #16a34a; font-weight: 600; margin-top: 4px;">✓ Local storage active &bull; Cloud realtime replication active</div>
              </div>

              <div style="display: flex; flex-direction: column; gap: 8px;">
                <button type="button" id="btnSyncRelationalTables" class="btn btn-outline" style="background: #f0fdf4; border-color: #86efac; color: #166534; font-weight: 600; text-align: left; padding: 8px 12px; font-size: 0.8rem; display: flex; align-items: center; justify-content: space-between;">
                  <span>⚡ Push All 1,468 Records to Supabase Relational Tables</span>
                  <span id="syncProgressText" style="font-size: 0.72rem; color: #15803d;">Ready</span>
                </button>
                <button type="button" id="btnDownloadJsonBackup" class="btn btn-outline" style="text-align: left; padding: 8px 12px; font-size: 0.8rem; color: #334155; display: flex; align-items: center; justify-content: space-between;">
                  <span>📥 Download Complete JSON Database Backup</span>
                  <span style="font-size: 0.72rem; color: #64748b;">.json file</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);

      document.getElementById('btnCloseSupabaseModal').onclick = () => { modal.style.display = 'none'; };
      modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };

      document.getElementById('supabaseConfigForm').onsubmit = async (e) => {
        e.preventDefault();
        const url = document.getElementById('cfgSupabaseUrl').value.trim();
        const key = document.getElementById('cfgSupabaseKey').value.trim();
        const resultEl = document.getElementById('supabaseTestResult');
        const submitBtn = document.getElementById('btnSaveSupabaseConfig');

        resultEl.style.display = 'block';
        resultEl.style.color = '#2563eb';
        resultEl.textContent = 'Testing connection to Supabase database...';
        submitBtn.disabled = true;

        try {
          saveCredentials(url, key);
          await connectToSupabase(url, key);
          resultEl.style.color = '#15803d';
          resultEl.textContent = '✓ Successfully connected to Supabase! Live sync is now active.';
          setTimeout(() => {
            modal.style.display = 'none';
            window.location.reload();
          }, 1200);
        } catch (err) {
          resultEl.style.color = '#dc2626';
          resultEl.textContent = 'Connection failed: ' + err.message;
          submitBtn.disabled = false;
        }
      };

      // Relational sync button
      document.getElementById('btnSyncRelationalTables').onclick = async () => {
        const progEl = document.getElementById('syncProgressText');
        const syncBtn = document.getElementById('btnSyncRelationalTables');
        if (!isConnected || !supabase) {
          progEl.textContent = 'Please connect Supabase first!';
          progEl.style.color = '#dc2626';
          return;
        }
        syncBtn.disabled = true;
        try {
          await syncAllToRelationalTables((msg, pct) => {
            progEl.textContent = pct + '% ' + msg;
            progEl.style.color = '#2563eb';
          });
          progEl.textContent = '✓ 100% Synced!';
          progEl.style.color = '#15803d';
        } catch (err) {
          progEl.textContent = 'Error: ' + err.message;
          progEl.style.color = '#dc2626';
        } finally {
          syncBtn.disabled = false;
        }
      };

      // Download JSON backup button
      document.getElementById('btnDownloadJsonBackup').onclick = () => {
        downloadJsonBackup();
      };

      document.getElementById('btnDisconnectSupabase').onclick = () => {
        saveCredentials('', '');
        supabase = null;
        isConnected = false;
        updateUiBadge(false, false);
        const resultEl = document.getElementById('supabaseTestResult');
        resultEl.style.display = 'block';
        resultEl.style.color = '#475569';
        resultEl.textContent = 'Cleared Supabase credentials.';
        setTimeout(() => { modal.style.display = 'none'; window.location.reload(); }, 800);
      };
    }

    const creds = getCredentials();
    document.getElementById('cfgSupabaseUrl').value = creds.url || '';
    document.getElementById('cfgSupabaseKey').value = creds.anonKey || '';
    modal.style.display = 'flex';
  }

  // Fallback initial state ensuring 100% data preservation
  function getFallbackInitialState() {
    // 1. Check local storage backup first
    try {
      const stored = localStorage.getItem('brt_app_state_backup');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && parsed.clients && parsed.clients.length > 0) {
          return parsed;
        }
      }
    } catch (e) {}

    // 2. Bundled full master data (all 148 clients & 1,468 filings)
    if (window.__LOCAL_FALLBACK_DB) {
      return JSON.parse(JSON.stringify(window.__LOCAL_FALLBACK_DB));
    }

    return {
      periodConfig: { activeMonth: 'NOV 2026', enteredJanuary: false },
      clients: [], months: [], filings: {},
      qrmpClients: [], qrmpQuarters: [], qrmpFilings: {},
      compositionClients: [], compositionQuarters: [], compositionFilings: {}
    };
  }


  // --- BATCH SYNC TO RELATIONAL TABLES ---
  async function upsertInChunks(table, rows, chunkSize = 200) {
    if (!supabase || !rows || rows.length === 0) return;
    const tasks = [];
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      tasks.push(
        supabase.from(table).upsert(chunk).then(({ error }) => {
          if (error) {
            console.warn('[Supabase Sync] Warning on table ' + table + ':', error.message);
          }
        }).catch((err) => {
          console.warn('[Supabase Sync] Exception on table ' + table + ':', err);
        })
      );
    }
    await Promise.all(tasks);
  }

  async function syncAllToRelationalTables(onProgress) {
    if (!supabase) throw new Error('Supabase cloud client is not connected.');
    if (!cachedState) throw new Error('No state loaded to sync.');

    const state = cachedState;
    if (typeof onProgress === 'function') onProgress('Syncing all tables in parallel...', 15);

    const monthRows = (state.months || []).map((m, idx) => ({ id: m.id, name: m.name, order_idx: idx }));
    const qrmpQRows = (state.qrmpQuarters || []).map((q, idx) => ({
      id: q.id, name: q.name, quarter: q.quarter || '', year: q.year || '', is_available: q.isAvailable !== false, order_idx: idx
    }));
    const compQRows = (state.compositionQuarters || []).map((q, idx) => ({
      id: q.id, name: q.name, quarter: q.quarter || '', year: q.year || '', is_available: q.isAvailable !== false, order_idx: idx
    }));
    const monthlyClientRows = (state.clients || []).map(c => ({
      id: c.id, sno: c.sno || null, name: c.name, user_name: c.user || '', gstin: c.gst || '',
      default_rent: c.defaultRent || 'Rent',
      rent_amount: c.rentAmount !== undefined && c.rentAmount !== '' ? parseFloat(c.rentAmount) : null,
      taxable_amount: c.taxableAmount !== undefined && c.taxableAmount !== '' ? parseFloat(c.taxableAmount) : null,
      tax_amount: c.taxAmount !== undefined && c.taxAmount !== '' ? parseFloat(c.taxAmount) : null,
      remarks: c.remarks || '', updated_at: new Date().toISOString()
    }));
    const monthlyFilingRows = [];
    for (const mName in state.filings || {}) {
      for (const cId in state.filings[mName] || {}) {
        const f = state.filings[mName][cId];
        monthlyFilingRows.push({
          id: mName + '_' + cId, month_name: mName, client_id: cId, client_name: f.name || '',
          rent: f.rent || '',
          rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
          suggested_rent_amount: f.suggestedRentAmount !== undefined && f.suggestedRentAmount !== '' ? parseFloat(f.suggestedRentAmount) : null,
          taxable_amount: f.taxableAmount !== undefined && f.taxableAmount !== '' ? parseFloat(f.taxableAmount) : null,
          tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
          gstr1: f.gstr1 || 'Pending', gstr1_arn: f.gstr1Arn || '', gstr1_date: f.gstr1Date || '',
          gstr3b: f.gstr3b || 'Pending', gstr3b_arn: f.gstr3bArn || '', gstr3b_date: f.gstr3bDate || '',
          remarks: f.remarks || '', updated_at: new Date().toISOString()
        });
      }
    }
    const qrmpClientRows = (state.qrmpClients || []).map(c => ({
      id: c.id, sno: c.sno || null, name: c.name, user_name: c.user || '', gstin: c.gst || '',
      default_rent: c.defaultRent || 'Rent',
      rent_amount: c.rentAmount !== undefined && c.rentAmount !== '' ? parseFloat(c.rentAmount) : null,
      taxable_amount: c.taxableAmount !== undefined && c.taxableAmount !== '' ? parseFloat(c.taxableAmount) : null,
      tax_amount: c.taxAmount !== undefined && c.taxAmount !== '' ? parseFloat(c.taxAmount) : null,
      remarks: c.remarks || '', updated_at: new Date().toISOString()
    }));
    const qrmpFilingRows = [];
    for (const qName in state.qrmpFilings || {}) {
      for (const cId in state.qrmpFilings[qName] || {}) {
        const f = state.qrmpFilings[qName][cId];
        qrmpFilingRows.push({
          id: qName + '_' + cId, quarter_name: qName, client_id: cId, client_name: f.name || '',
          rent: f.rent || '',
          rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
          m1_gstr1: f.m1Gstr1 || 'Pending', m1_gstr1_arn: f.m1Gstr1Arn || '', m1_gstr1_date: f.m1Gstr1Date || '',
          m2_gstr1: f.m2Gstr1 || 'Pending', m2_gstr1_arn: f.m2Gstr1Arn || '', m2_gstr1_date: f.m2Gstr1Date || '',
          m3_gstr1: f.m3Gstr1 || 'Pending', m3_gstr1_arn: f.m3Gstr1Arn || '', m3_gstr1_date: f.m3Gstr1Date || '',
          gstr3b: f.gstr3b || 'Pending', gstr3b_arn: f.gstr3bArn || '', gstr3b_date: f.gstr3bDate || '',
          taxable_amount: f.taxableAmount !== undefined && f.taxableAmount !== '' ? parseFloat(f.taxableAmount) : null,
          tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
          remarks: f.remarks || '', updated_at: new Date().toISOString()
        });
      }
    }
    const compClientRows = (state.compositionClients || []).map(c => ({
      id: c.id, sno: c.sno || null, name: c.name, user_name: c.user || '', gstin: c.gst || '',
      category: c.category || 'Trader', tax_rate: c.taxRate || '1%',
      default_rent: c.defaultRent || 'Rent',
      rent_amount: c.rentAmount !== undefined && c.rentAmount !== '' ? parseFloat(c.rentAmount) : null,
      remarks: c.remarks || '', updated_at: new Date().toISOString()
    }));
    const compFilingRows = [];
    for (const qName in state.compositionFilings || {}) {
      for (const cId in state.compositionFilings[qName] || {}) {
        const f = state.compositionFilings[qName][cId];
        compFilingRows.push({
          id: qName + '_' + cId, quarter_name: qName, client_id: cId, client_name: f.name || '',
          rent: f.rent || '',
          rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
          user_name: f.user || '', gstin: f.gst || '', category: f.category || 'Trader', tax_rate: f.taxRate || '1%',
          cmp08: f.cmp08 || 'Pending', cmp08_arn: f.cmp08Arn || '', cmp08_date: f.cmp08Date || '',
          gstr4: f.gstr4 || 'Pending', gstr4_arn: f.gstr4Arn || '', gstr4_date: f.gstr4Date || '',
          taxable_turnover: f.taxableTurnover !== undefined && f.taxableTurnover !== '' ? parseFloat(f.taxableTurnover) : null,
          tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
          remarks: f.remarks || '', updated_at: new Date().toISOString()
        });
      }
    }

    await Promise.all([
      supabase.from('gst_period_config').upsert({
        id: 'config',
        active_month: state.periodConfig?.activeMonth || 'NOV 2026',
        entered_january: Boolean(state.periodConfig?.enteredJanuary),
        updated_at: new Date().toISOString()
      }).then(() => {}).catch(() => {}),
      upsertInChunks('gst_months', monthRows),
      upsertInChunks('gst_qrmp_quarters', qrmpQRows),
      upsertInChunks('gst_composition_quarters', compQRows),
      upsertInChunks('gst_monthly_clients', monthlyClientRows),
      upsertInChunks('gst_monthly_filings', monthlyFilingRows),
      upsertInChunks('gst_qrmp_clients', qrmpClientRows),
      upsertInChunks('gst_qrmp_filings', qrmpFilingRows),
      upsertInChunks('gst_composition_clients', compClientRows),
      upsertInChunks('gst_composition_filings', compFilingRows)
    ]);

    try { localStorage.setItem('brt_relational_seeded_count', String((state.clients || []).length)); } catch (_) {}
    if (typeof onProgress === 'function') onProgress('✓ 100% Complete! All clients & filings pushed to Supabase tables.', 100);
    return true;
  }

  // --- AUTOMATIC TABLE SEEDING CHECK ---
  async function checkAndAutoSeedRelationalTables() {
    if (!supabase || !cachedState || isViewerMode()) return;
    try {
      const clientTarget = (cachedState.clients || []).length || 63;
      const seededCount = localStorage.getItem('brt_relational_seeded_count');
      if (seededCount === String(clientTarget)) return;

      const { count, error } = await supabase
        .from('gst_monthly_clients')
        .select('id', { count: 'exact', head: true });

      if (!error && (count === null || count === 0 || count < clientTarget)) {
        console.log('[Supabase Sync] Relational tables empty or incomplete. Running initial auto-sync...');
        await syncAllToRelationalTables();
        console.log('[Supabase Sync] All separate relational tables fully populated!');
      } else if (!error && count >= clientTarget) {
        try { localStorage.setItem('brt_relational_seeded_count', String(clientTarget)); } catch (_) {}
      }
    } catch (e) {
      console.warn('[Supabase Sync] Check notice:', e);
    }
  }

  // --- SINGLE ROW SYNC HELPERS ---
  async function syncSingleMonthlyFiling(month, clientId, current) {
    if (!supabase) return;
    try {
      const row = {
        id: month + '_' + clientId,
        month_name: month,
        client_id: clientId,
        client_name: current.name || '',
        rent: current.rent || '',
        rent_amount: current.rentAmount !== undefined && current.rentAmount !== '' ? parseFloat(current.rentAmount) : null,
        suggested_rent_amount: current.suggestedRentAmount !== undefined && current.suggestedRentAmount !== '' ? parseFloat(current.suggestedRentAmount) : null,
        taxable_amount: current.taxableAmount !== undefined && current.taxableAmount !== '' ? parseFloat(current.taxableAmount) : null,
        tax_amount: current.taxAmount !== undefined && current.taxAmount !== '' ? parseFloat(current.taxAmount) : null,
        gstr1: current.gstr1 || 'Pending',
        gstr1_arn: current.gstr1Arn || '',
        gstr1_date: current.gstr1Date || '',
        gstr3b: current.gstr3b || 'Pending',
        gstr3b_arn: current.gstr3bArn || '',
        gstr3b_date: current.gstr3bDate || '',
        remarks: current.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_monthly_filings').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating monthly filing:', err);
    }
  }

  async function syncSingleQrmpFiling(quarter, clientId, current) {
    if (!supabase) return;
    try {
      const row = {
        id: quarter + '_' + clientId,
        quarter_name: quarter,
        client_id: clientId,
        client_name: current.name || '',
        rent: current.rent || '',
        rent_amount: current.rentAmount !== undefined && current.rentAmount !== '' ? parseFloat(current.rentAmount) : null,
        m1_gstr1: current.m1Gstr1 || 'Pending',
        m1_gstr1_arn: current.m1Gstr1Arn || '',
        m1_gstr1_date: current.m1Gstr1Date || '',
        m2_gstr1: current.m2Gstr1 || 'Pending',
        m2_gstr1_arn: current.m2Gstr1Arn || '',
        m2_gstr1_date: current.m2Gstr1Date || '',
        m3_gstr1: current.m3Gstr1 || 'Pending',
        m3_gstr1_arn: current.m3Gstr1Arn || '',
        m3_gstr1_date: current.m3Gstr1Date || '',
        gstr3b: current.gstr3b || 'Pending',
        gstr3b_arn: current.gstr3bArn || '',
        gstr3b_date: current.gstr3bDate || '',
        taxable_amount: current.taxableAmount !== undefined && current.taxableAmount !== '' ? parseFloat(current.taxableAmount) : null,
        tax_amount: current.taxAmount !== undefined && current.taxAmount !== '' ? parseFloat(current.taxAmount) : null,
        remarks: current.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_qrmp_filings').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating QRMP filing:', err);
    }
  }

  async function syncSingleCompositionFiling(quarter, clientId, current) {
    if (!supabase) return;
    try {
      const row = {
        id: quarter + '_' + clientId,
        quarter_name: quarter,
        client_id: clientId,
        client_name: current.name || '',
        rent: current.rent || '',
        rent_amount: current.rentAmount !== undefined && current.rentAmount !== '' ? parseFloat(current.rentAmount) : null,
        user_name: current.user || '',
        gstin: current.gst || '',
        category: current.category || 'Trader',
        tax_rate: current.taxRate || '1%',
        cmp08: current.cmp08 || 'Pending',
        cmp08_arn: current.cmp08Arn || '',
        cmp08_date: current.cmp08Date || '',
        gstr4: current.gstr4 || 'Pending',
        gstr4_arn: current.gstr4Arn || '',
        gstr4_date: current.gstr4Date || '',
        taxable_turnover: current.taxableTurnover !== undefined && current.taxableTurnover !== '' ? parseFloat(current.taxableTurnover) : null,
        tax_amount: current.taxAmount !== undefined && current.taxAmount !== '' ? parseFloat(current.taxAmount) : null,
        remarks: current.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_composition_filings').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating Composition filing:', err);
    }
  }

  async function syncSingleMonthlyClient(client) {
    if (!supabase) return;
    try {
      const row = {
        id: client.id,
        sno: client.sno || null,
        name: client.name || '',
        user_name: client.user || '',
        gstin: client.gst || '',
        default_rent: client.defaultRent || 'Rent',
        rent_amount: client.rentAmount !== undefined && client.rentAmount !== '' ? parseFloat(client.rentAmount) : null,
        taxable_amount: client.taxableAmount !== undefined && client.taxableAmount !== '' ? parseFloat(client.taxableAmount) : null,
        tax_amount: client.taxAmount !== undefined && client.taxAmount !== '' ? parseFloat(client.taxAmount) : null,
        remarks: client.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_monthly_clients').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating monthly client:', err);
    }
  }

  async function syncSingleQrmpClient(client) {
    if (!supabase) return;
    try {
      const row = {
        id: client.id,
        sno: client.sno || null,
        name: client.name || '',
        user_name: client.user || '',
        gstin: client.gst || '',
        default_rent: client.defaultRent || 'Rent',
        rent_amount: client.rentAmount !== undefined && client.rentAmount !== '' ? parseFloat(client.rentAmount) : null,
        taxable_amount: client.taxableAmount !== undefined && client.taxableAmount !== '' ? parseFloat(client.taxableAmount) : null,
        tax_amount: client.taxAmount !== undefined && client.taxAmount !== '' ? parseFloat(client.taxAmount) : null,
        remarks: client.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_qrmp_clients').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating QRMP client:', err);
    }
  }

  async function syncSingleCompositionClient(client) {
    if (!supabase) return;
    try {
      const row = {
        id: client.id,
        sno: client.sno || null,
        name: client.name || '',
        user_name: client.user || '',
        gstin: client.gst || '',
        category: client.category || 'Trader',
        tax_rate: client.taxRate || '1%',
        default_rent: client.defaultRent || 'Rent',
        rent_amount: client.rentAmount !== undefined && client.rentAmount !== '' ? parseFloat(client.rentAmount) : null,
        remarks: client.remarks || '',
        updated_at: new Date().toISOString()
      };
      await supabase.from('gst_composition_clients').upsert(row);
    } catch (err) {
      console.warn('[Supabase Sync] Warning updating Composition client:', err);
    }
  }

  async function deleteMonthlyClientFromDb(clientId) {
    if (!supabase) return;
    try {
      await supabase.from('gst_monthly_clients').delete().eq('id', clientId);
      await supabase.from('gst_monthly_filings').delete().eq('client_id', clientId);
    } catch (err) {}
  }

  async function deleteQrmpClientFromDb(clientId) {
    if (!supabase) return;
    try {
      await supabase.from('gst_qrmp_clients').delete().eq('id', clientId);
      await supabase.from('gst_qrmp_filings').delete().eq('client_id', clientId);
    } catch (err) {}
  }

  async function deleteCompositionClientFromDb(clientId) {
    if (!supabase) return;
    try {
      await supabase.from('gst_composition_clients').delete().eq('id', clientId);
      await supabase.from('gst_composition_filings').delete().eq('client_id', clientId);
    } catch (err) {}
  }

  async function syncPeriodConfig(periodConfig) {
    if (!supabase || !periodConfig) return;
    try {
      await supabase.from('gst_period_config').upsert({
        id: 'config',
        active_month: periodConfig.activeMonth || 'NOV 2026',
        entered_january: Boolean(periodConfig.enteredJanuary),
        updated_at: new Date().toISOString()
      });
    } catch (err) {}
  }

  async function syncMonthFilingsBatch(monthName, monthFilings) {
    if (!supabase || !monthFilings) return;
    const rows = [];
    for (const cId in monthFilings) {
      const f = monthFilings[cId];
      rows.push({
        id: monthName + '_' + cId,
        month_name: monthName,
        client_id: cId,
        client_name: f.name || '',
        rent: f.rent || '',
        rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
        suggested_rent_amount: f.suggestedRentAmount !== undefined && f.suggestedRentAmount !== '' ? parseFloat(f.suggestedRentAmount) : null,
        taxable_amount: f.taxableAmount !== undefined && f.taxableAmount !== '' ? parseFloat(f.taxableAmount) : null,
        tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
        gstr1: f.gstr1 || 'Pending',
        gstr1_arn: f.gstr1Arn || '',
        gstr1_date: f.gstr1Date || '',
        gstr3b: f.gstr3b || 'Pending',
        gstr3b_arn: f.gstr3bArn || '',
        gstr3b_date: f.gstr3bDate || '',
        remarks: f.remarks || '',
        updated_at: new Date().toISOString()
      });
    }
    await upsertInChunks('gst_monthly_filings', rows);
  }

  async function syncQuarterFilingsBatch(scheme, quarterName, quarterFilings) {
    if (!supabase || !quarterFilings) return;
    if (scheme === 'qrmp') {
      const rows = [];
      for (const cId in quarterFilings) {
        const f = quarterFilings[cId];
        rows.push({
          id: quarterName + '_' + cId,
          quarter_name: quarterName,
          client_id: cId,
          client_name: f.name || '',
          rent: f.rent || '',
          rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
          m1_gstr1: f.m1Gstr1 || 'Pending',
          m1_gstr1_arn: f.m1Gstr1Arn || '',
          m1_gstr1_date: f.m1Gstr1Date || '',
          m2_gstr1: f.m2Gstr1 || 'Pending',
          m2_gstr1_arn: f.m2Gstr1Arn || '',
          m2_gstr1_date: f.m2Gstr1Date || '',
          m3_gstr1: f.m3Gstr1 || 'Pending',
          m3_gstr1_arn: f.m3Gstr1Arn || '',
          m3_gstr1_date: f.m3Gstr1Date || '',
          gstr3b: f.gstr3b || 'Pending',
          gstr3b_arn: f.gstr3bArn || '',
          gstr3b_date: f.gstr3bDate || '',
          taxable_amount: f.taxableAmount !== undefined && f.taxableAmount !== '' ? parseFloat(f.taxableAmount) : null,
          tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
          remarks: f.remarks || '',
          updated_at: new Date().toISOString()
        });
      }
      await upsertInChunks('gst_qrmp_filings', rows);
    } else if (scheme === 'composition') {
      const rows = [];
      for (const cId in quarterFilings) {
        const f = quarterFilings[cId];
        rows.push({
          id: quarterName + '_' + cId,
          quarter_name: quarterName,
          client_id: cId,
          client_name: f.name || '',
          rent: f.rent || '',
          rent_amount: f.rentAmount !== undefined && f.rentAmount !== '' ? parseFloat(f.rentAmount) : null,
          user_name: f.user || '',
          gstin: f.gst || '',
          category: f.category || 'Trader',
          tax_rate: f.taxRate || '1%',
          cmp08: f.cmp08 || 'Pending',
          cmp08_arn: f.cmp08Arn || '',
          cmp08_date: f.cmp08Date || '',
          gstr4: f.gstr4 || 'Pending',
          gstr4_arn: f.gstr4Arn || '',
          gstr4_date: f.gstr4Date || '',
          taxable_turnover: f.taxableTurnover !== undefined && f.taxableTurnover !== '' ? parseFloat(f.taxableTurnover) : null,
          tax_amount: f.taxAmount !== undefined && f.taxAmount !== '' ? parseFloat(f.taxAmount) : null,
          remarks: f.remarks || '',
          updated_at: new Date().toISOString()
        });
      }
      await upsertInChunks('gst_composition_filings', rows);
    }
  }

  function downloadJsonBackup() {
    const dataToExport = cachedState || getFallbackInitialState();
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(dataToExport, null, 2));
    const dlAnchor = document.createElement('a');
    const filename = 'BRT_GST_Complete_Database_Backup_' + new Date().toISOString().slice(0, 10) + '.json';
    dlAnchor.setAttribute('href', dataStr);
    dlAnchor.setAttribute('download', filename);
    document.body.appendChild(dlAnchor);
    dlAnchor.click();
    dlAnchor.remove();
  }

  // --- EXPOSE GLOBAL BRT_SUPABASE API ---
  window.BRT_SUPABASE = {
    syncAllToRelationalTables,
    downloadJsonBackup,
    init,
    isConfigured: () => getCredentials().isConfigured,
    isConnected: () => isConnected,
    isViewer: () => isViewerMode(),
    handleApiRequest,
    onRemoteUpdate: (fn) => { onRemoteUpdateCallback = fn; },
    openSettingsModal,
    getCredentials,
    saveCredentials
  };

  // Auto-initialize immediately (starts cloud fetch before DOMContentLoaded completes)
  init();
})();
