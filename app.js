/* ============================================================
   كشافة أم النور - تطبيق الموبايل (PWA)
   - بدون Streamlit نهائياً، وبدون أي مفاتيح سرية داخل التطبيق
   - يدعم العمل السحابي عبر Google Apps Script أو وضع التجربة المحلي
   - يعمل أوفلاين مع طابور مزامنة تلقائي
   - قراءة وتوليد QR محلياً 100% بدون اعتماد على CDN
   ============================================================ */

(() => {
  'use strict';

  const DEFAULT_SPREADSHEET_URL =
    'https://docs.google.com/spreadsheets/d/1B4Ho5U0x0TDf36bu7KqxXnMZCnvAiVxzfLthX_ga94c/edit';
  const CAIRO_TZ = 'Africa/Cairo';
  const FIRST_MEMBER_CODE = 21820261;

  const STORAGE = {
    API_URL: 'scout_api_url_v2',
    TOKEN: 'scout_auth_token_v2',
    USER: 'scout_auth_user_v2',
    CACHE: 'scout_cloud_cache_v2',
    DEMO_DB: 'scout_demo_db_v2',
    QUEUE: 'scout_offline_queue_v2',
  };

  const TEAM_KEYS = {
    'الفريق الأول': 'team_1',
    'الفريق الثاني': 'team_2',
  };

  const ALL_PERM_LABELS = [
    'تسجيل الحضور',
    'التقييمات',
    'لوحة الصدارة',
    'الأعضاء',
    'الشيت السحابي',
  ];

  /* ---------------- Runtime State ---------------- */
  const state = {
    apiUrl: localStorage.getItem(STORAGE.API_URL) || '',
    token: localStorage.getItem(STORAGE.TOKEN) || '',
    user: safeJsonParse(localStorage.getItem(STORAGE.USER), null),
    spreadsheetUrl: DEFAULT_SPREADSHEET_URL,

    members: [],
    attendance: [],
    scores: [],
    sessions: {},
    drafts: { team_1: {}, team_2: {} },
    users: [],
    queue: safeJsonParse(localStorage.getItem(STORAGE.QUEUE), []),

    activeTab: 'attendance',
    attTeam: 'الفريق الأول',
    lbFilter: 'الفريق الأول',
    lbSearch: '',
    dirTeamFilter: 'الكل',
    dirSearch: '',

    online: navigator.onLine,
    syncing: false,
    timerInterval: null,
    scannerStream: null,
    scannerRaf: null,
    scannerMode: 'attendance', // 'attendance' | 'evaluation'
    scannerLastCode: '',
    scannerLastTime: 0,
    activeQrMember: null,
    deferredInstallPrompt: null,
    confirmCallback: null,
  };

  const isCloudMode = () => Boolean(state.apiUrl && state.apiUrl.trim());

  /* ---------------- Utility Helpers ---------------- */
  function $(id) {
    return document.getElementById(id);
  }

  function safeJsonParse(raw, fallback) {
    try {
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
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

  function extractDigitsOrRaw(text) {
    const raw = String(text || '').trim();
    const digits = raw.replace(/\D/g, '');
    return digits || raw;
  }

  function getCairoParts(date = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: CAIRO_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const map = {};
    fmt.formatToParts(date).forEach((p) => {
      map[p.type] = p.value;
    });
    if (map.hour === '24') map.hour = '00';
    return map;
  }

  function cairoDateStr(date = new Date()) {
    const p = getCairoParts(date);
    return `${p.year}-${p.month}-${p.day}`;
  }

  function cairoTimeStr(date = new Date()) {
    const p = getCairoParts(date);
    return `${p.hour}:${p.minute}:${p.second}`;
  }

  function cairoDateTimeStr(date = new Date()) {
    const p = getCairoParts(date);
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  function calcAttendanceScore(startTsMs, nowMs = Date.now()) {
    const elapsedMin = Math.max(0, Math.floor((nowMs - Number(startTsMs)) / 60000));
    return Math.max(0, Math.round((10 - Math.floor(elapsedMin / 5)) * 10) / 10);
  }

  function formatElapsed(startTsMs) {
    const sec = Math.max(0, Math.floor((Date.now() - Number(startTsMs)) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function suggestDept(gender, stage) {
    if (gender === 'ذكر') {
      if (stage.includes('إعدادي')) return 'كشاف';
      if (stage.includes('ثانوي')) return 'متقدم';
      return 'جوال';
    }
    if (stage.includes('إعدادي') || stage.includes('ثانوي')) return 'مرشدات';
    return 'جوالات';
  }

  function parsePermissions(role, rawList) {
    if (role === 'آدمن') {
      return {
        attendance: true,
        evaluations: true,
        leaderboard: true,
        directory: true,
        sheet: true,
        accounts: true,
      };
    }
    const text = Array.isArray(rawList) ? rawList.join(',') : String(rawList || '');
    return {
      attendance: text.includes('تسجيل الحضور'),
      evaluations: text.includes('التقييمات'),
      leaderboard: text.includes('لوحة الصدارة'),
      directory:
        text.includes('الأعضاء') ||
        text.includes('الاعضاء') ||
        text.includes('دليل الكشافة'),
      sheet: text.includes('الشيت السحابي'),
      accounts: false,
    };
  }

  function permsToLabels(perms) {
    const out = [];
    if (perms.attendance) out.push('تسجيل الحضور');
    if (perms.evaluations) out.push('التقييمات');
    if (perms.leaderboard) out.push('لوحة الصدارة');
    if (perms.directory) out.push('الأعضاء');
    if (perms.sheet) out.push('الشيت السحابي');
    return out;
  }

  function findMemberByCode(code) {
    const clean = String(code || '').trim();
    if (!clean) return null;
    return state.members.find((m) => String(m.code).trim() === clean) || null;
  }

  function toast(message, type = 'info') {
    const box = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  function playBeep(ok = true) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = ok ? 880 : 300;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => {
        osc.stop();
        ctx.close();
      }, ok ? 110 : 200);
    } catch {}
    if (navigator.vibrate) {
      navigator.vibrate(ok ? 60 : [60, 40, 60]);
    }
  }

  function openModal(id) {
    const el = $(id);
    if (el) el.hidden = false;
  }

  function closeModal(id) {
    const el = $(id);
    if (el) el.hidden = true;
    if (id === 'modal-scanner') stopScanner();
  }

  function askConfirm(title, message, okLabel, onConfirm) {
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('btn-confirm-ok').textContent = okLabel || 'تأكيد';
    state.confirmCallback = onConfirm;
    openModal('modal-confirm');
  }

  async function hashDemoPassword(pwd) {
    const text = `scout_demo_salt:${pwd}`;
    if (window.crypto && window.crypto.subtle) {
      const data = new TextEncoder().encode(text);
      const buf = await window.crypto.subtle.digest('SHA-256', data);
      return (
        'sha256$' +
        Array.from(new Uint8Array(buf))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
      );
    }
    // Minimal fallback when SubtleCrypto is unavailable on insecure http origin
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fnv$' + (h >>> 0).toString(16);
  }

  /* ---------------- Demo Database (Local Mode) ---------------- */
  function createDefaultDemoDb() {
    const today = cairoDateStr();
    const demoPassSync = 'demo_1234'; // Upgraded to hash on first login
    return {
      users: [
        {
          username: 'admin',
          pass: demoPassSync,
          role: 'آدمن',
          perms: ALL_PERM_LABELS.slice(),
        },
        {
          username: 'captain',
          pass: demoPassSync,
          role: 'كابتن',
          perms: ['تسجيل الحضور', 'التقييمات', 'لوحة الصدارة', 'الأعضاء'],
        },
      ],
      members: [
        {
          code: '21820261',
          name: 'كيرلس أشرف ميلاد كامل',
          team: 'الفريق الأول',
          phone: '01223456781',
          gender: 'ذكر',
          birthDate: '2011-04-12',
          stage: 'تانية إعدادي',
          dept: 'كشاف',
          joinDate: '2025-10-01',
        },
        {
          code: '21820262',
          name: 'مينا جورج سمير حنا',
          team: 'الفريق الأول',
          phone: '01223456782',
          gender: 'ذكر',
          birthDate: '2010-08-22',
          stage: 'تالتة إعدادي',
          dept: 'كشاف',
          joinDate: '2025-10-01',
        },
        {
          code: '21820263',
          name: 'بيشوي عماد فوزي نصيف',
          team: 'الفريق الأول',
          phone: '01223456783',
          gender: 'ذكر',
          birthDate: '2009-02-15',
          stage: 'أولى ثانوي',
          dept: 'متقدم',
          joinDate: '2025-10-05',
        },
        {
          code: '21820264',
          name: 'مارينا عادل توفيق جرجس',
          team: 'الفريق الثاني',
          phone: '01098765431',
          gender: 'أنثى',
          birthDate: '2011-07-09',
          stage: 'تانية إعدادي',
          dept: 'مرشدات',
          joinDate: '2025-10-05',
        },
        {
          code: '21820265',
          name: 'فيرينا هاني صبحي رزق',
          team: 'الفريق الثاني',
          phone: '01098765432',
          gender: 'أنثى',
          birthDate: '2008-11-30',
          stage: 'تالتة ثانوي',
          dept: 'مرشدات',
          joinDate: '2025-10-08',
        },
        {
          code: '21820266',
          name: 'يوسف ماجد رفعت بولس',
          team: 'الفريق الثاني',
          phone: '01122334455',
          gender: 'ذكر',
          birthDate: '2007-05-19',
          stage: 'جامعة',
          dept: 'جوال',
          joinDate: '2025-10-12',
        },
      ],
      attendance: [
        { date: today, code: '21820261', name: 'كيرلس أشرف ميلاد كامل', team: 'الفريق الأول', status: 'حاضر', time: '17:02:10', score: 10 },
        { date: today, code: '21820262', name: 'مينا جورج سمير حنا', team: 'الفريق الأول', status: 'حاضر', time: '17:08:45', score: 9 },
        { date: today, code: '21820263', name: 'بيشوي عماد فوزي نصيف', team: 'الفريق الأول', status: 'حاضر', time: '17:14:20', score: 8 },
        { date: today, code: '21820264', name: 'مارينا عادل توفيق جرجس', team: 'الفريق الثاني', status: 'حاضر', time: '17:01:05', score: 10 },
        { date: today, code: '21820265', name: 'فيرينا هاني صبحي رزق', team: 'الفريق الثاني', status: 'حاضر', time: '17:06:12', score: 9 },
        { date: today, code: '21820266', name: 'يوسف ماجد رفعت بولس', team: 'الفريق الثاني', status: 'غائب', time: 'تلقائي', score: 0 },
      ],
      scores: [
        { date: today, code: '21820261', name: 'كيرلس أشرف ميلاد كامل', team: 'الفريق الأول', type: 'الزي الكشفي', score: 10, notes: 'زي كامل ومنظم' },
        { date: today, code: '21820262', name: 'مينا جورج سمير حنا', team: 'الفريق الأول', type: 'الأنشطة والمهارات', score: 9.5, notes: 'عقد كشفية ممتازة' },
        { date: today, code: '21820264', name: 'مارينا عادل توفيق جرجس', team: 'الفريق الثاني', type: 'الخدمة', score: 10, notes: 'تنظيم القاعة' },
        { date: today, code: '21820265', name: 'فيرينا هاني صبحي رزق', team: 'الفريق الثاني', type: 'السلوك والانضباط', score: 9, notes: 'التزام ممتاز' },
      ],
      sessions: {},
      drafts: { team_1: {}, team_2: {} },
    };
  }

  function loadDemoDb() {
    let db = safeJsonParse(localStorage.getItem(STORAGE.DEMO_DB), null);
    if (!db || !Array.isArray(db.members)) {
      db = createDefaultDemoDb();
      localStorage.setItem(STORAGE.DEMO_DB, JSON.stringify(db));
    }
    return db;
  }

  function saveDemoDb(db) {
    localStorage.setItem(STORAGE.DEMO_DB, JSON.stringify(db));
  }

  /* ---------------- Cloud API Layer ---------------- */
  async function apiCall(action, payload = {}, customUrl = null) {
    const url = (customUrl || state.apiUrl || '').trim();
    if (!url) {
      throw new Error('لم يتم ضبط رابط الخادم.');
    }
    const body = JSON.stringify(
      Object.assign({ action, token: state.token }, payload)
    );
    // text/plain avoids CORS preflight OPTIONS requests rejected by Google Apps Script
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body,
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(`فشل الاتصال بالخادم (${res.status})`);
    }
    const json = await res.json();
    if (!json || typeof json !== 'object') {
      throw new Error('رد غير صالح من الخادم.');
    }
    return json;
  }

  function saveCloudCache() {
    localStorage.setItem(
      STORAGE.CACHE,
      JSON.stringify({
        members: state.members,
        attendance: state.attendance,
        scores: state.scores,
        sessions: state.sessions,
        drafts: state.drafts,
        users: state.users,
        spreadsheetUrl: state.spreadsheetUrl,
        savedAt: Date.now(),
      })
    );
  }

  function loadCloudCache() {
    const c = safeJsonParse(localStorage.getItem(STORAGE.CACHE), null);
    if (!c) return;
    state.members = c.members || [];
    state.attendance = c.attendance || [];
    state.scores = c.scores || [];
    state.sessions = c.sessions || {};
    state.drafts = c.drafts || { team_1: {}, team_2: {} };
    state.users = c.users || [];
    if (c.spreadsheetUrl) state.spreadsheetUrl = c.spreadsheetUrl;
  }

  function saveQueue() {
    localStorage.setItem(STORAGE.QUEUE, JSON.stringify(state.queue));
    updateConnectionUI();
  }

  function enqueueOffline(action, payload, label) {
    state.queue.push({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      action,
      payload,
      label,
      createdAt: Date.now(),
    });
    saveQueue();
    toast(`تم الحفظ محلياً وسيتم الرفع عند عودة الإنترنت (${label})`, 'warn');
  }

  async function flushOfflineQueue() {
    if (!isCloudMode() || !state.online || !state.queue.length || state.syncing) return;
    state.syncing = true;
    try {
      const res = await apiCall('syncBatch', { items: state.queue });
      if (res.ok && Array.isArray(res.results)) {
        const succeeded = new Set(res.results.filter((r) => r.ok).map((r) => r.id));
        state.queue = state.queue.filter((item) => !succeeded.has(item.id));
        saveQueue();
        if (succeeded.size > 0) {
          toast(`تمت مزامنة ${succeeded.size} عملية معلقة مع الشيت!`, 'success');
          await refreshAll(true);
        }
      }
    } catch {
      // Keep queue for next retry
    } finally {
      state.syncing = false;
    }
  }

  /* ---------------- Data Bootstrap / Refresh ---------------- */
  function hydrateFromDemo() {
    const db = loadDemoDb();
    state.members = db.members;
    state.attendance = db.attendance;
    state.scores = db.scores;
    state.sessions = db.sessions || {};
    state.drafts = db.drafts || { team_1: {}, team_2: {} };
    state.users = db.users.map((u) => {
      const perms = parsePermissions(u.role, u.perms);
      return {
        username: u.username,
        role: u.role,
        permissions: perms,
        permsLabel: permsToLabels(perms).join('، '),
        isHashed: String(u.pass || '').startsWith('sha256$') || String(u.pass || '').startsWith('fnv$'),
      };
    });
    state.spreadsheetUrl = DEFAULT_SPREADSHEET_URL;
  }

  async function refreshAll(silent = false) {
    const btn = $('btn-refresh-all');
    if (btn) btn.classList.add('spinning');
    try {
      if (!isCloudMode()) {
        hydrateFromDemo();
        renderAll();
        if (!silent) toast('تم تحديث البيانات المحلية', 'success');
        return;
      }

      if (!state.online) {
        loadCloudCache();
        renderAll();
        if (!silent) toast('أنت غير متصل — تم عرض آخر نسخة محفوظة', 'warn');
        return;
      }

      const res = await apiCall('bootstrap');
      if (!res.ok) {
        if (String(res.error || '').includes('جلسة الدخول')) {
          forceLogout(res.error);
          return;
        }
        throw new Error(res.error || 'تعذر تحميل البيانات.');
      }

      state.user = res.user;
      localStorage.setItem(STORAGE.USER, JSON.stringify(res.user));
      state.members = res.members || [];
      state.attendance = res.attendance || [];
      state.scores = res.scores || [];
      state.sessions = res.sessions || {};
      state.drafts = res.drafts || { team_1: {}, team_2: {} };
      state.users = res.users || [];
      if (res.spreadsheetUrl) state.spreadsheetUrl = res.spreadsheetUrl;
      saveCloudCache();
      renderAll();
      if (!silent) toast('تمت المزامنة مع Google Sheets بنجاح', 'success');
    } catch (err) {
      loadCloudCache();
      renderAll();
      if (!silent) toast(err.message || 'تعذر التحديث', 'error');
    } finally {
      if (btn) btn.classList.remove('spinning');
    }
  }

  /* ---------------- Auth Flows ---------------- */
  function updateModeBanners() {
    const banner = $('mode-indicator-login');
    const txt = $('mode-banner-text');
    const demoBox = $('demo-credentials-box');
    const badge = $('settings-mode-badge');

    if (isCloudMode()) {
      banner.className = 'mode-banner mode-cloud';
      txt.textContent = 'متصل سحابياً بـ Google Sheets';
      $('btn-open-settings-login').textContent = 'تغيير';
      demoBox.hidden = true;
      badge.textContent = 'سحابي';
    } else {
      banner.className = 'mode-banner mode-demo';
      txt.textContent = 'وضع التجربة المحلي — بيانات تجريبية آمنة';
      $('btn-open-settings-login').textContent = 'ربط الشيت';
      demoBox.hidden = false;
      badge.textContent = 'تجريبي';
    }
  }

  function updateConnectionUI() {
    const dot = $('conn-dot');
    const label = $('conn-label');
    const strip = $('status-strip');
    const stripText = $('status-strip-text');
    const stripBtn = $('status-strip-action');
    const qBtn = $('btn-sync-queue');
    const qCount = $('queue-count');

    if (state.queue.length > 0 && isCloudMode()) {
      qBtn.hidden = false;
      qCount.textContent = String(state.queue.length);
    } else {
      qBtn.hidden = true;
    }

    if (!state.online) {
      dot.className = 'conn-dot offline';
      label.textContent = 'غير متصل (أوفلاين)';
      strip.hidden = false;
      stripText.textContent = state.queue.length
        ? `لا يوجد إنترنت — لديك ${state.queue.length} عملية محفوظة للمزامنة`
        : 'لا يوجد إنترنت — التطبيق يعمل على النسخة المحفوظة';
      stripBtn.textContent = 'إعادة المحاولة';
      stripBtn.onclick = () => {
        if (navigator.onLine) {
          flushOfflineQueue();
          refreshAll();
        } else {
          toast('تأكد من اتصال الإنترنت', 'warn');
        }
      };
    } else if (!isCloudMode()) {
      dot.className = 'conn-dot demo';
      label.textContent = 'وضع التجربة المحلي';
      strip.hidden = false;
      stripText.textContent = 'البيانات تجريبية على هذا الجهاز فقط';
      stripBtn.textContent = 'ربط الشيت';
      stripBtn.onclick = () => openSettingsModal();
    } else {
      dot.className = 'conn-dot';
      label.textContent = 'متصل بالسحابة';
      strip.hidden = true;
    }
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const username = $('login-username').value.trim();
    const password = $('login-password').value;
    const errBox = $('login-error');
    const btn = $('btn-login-submit');
    errBox.hidden = true;

    if (!username || !password) {
      errBox.textContent = 'يرجى كتابة اسم المستخدم وكلمة السر.';
      errBox.hidden = false;
      return;
    }

    btn.disabled = true;
    btn.textContent = 'جاري الدخول...';
    try {
      if (!isCloudMode()) {
        const db = loadDemoDb();
        const found = db.users.find((u) => u.username === username);
        if (!found) throw new Error('اسم المستخدم أو كلمة السر غير صحيحة.');

        const hashed = await hashDemoPassword(password);
        const valid =
          found.pass === hashed ||
          (found.pass === 'demo_1234' && password === '1234');
        if (!valid) throw new Error('اسم المستخدم أو كلمة السر غير صحيحة.');

        // Upgrade legacy demo seed password to hash
        if (found.pass === 'demo_1234') {
          found.pass = hashed;
          saveDemoDb(db);
        }

        const perms = parsePermissions(found.role, found.perms);
        state.token = 'demo_session';
        state.user = { username: found.username, role: found.role, permissions: perms };
        localStorage.setItem(STORAGE.TOKEN, state.token);
        localStorage.setItem(STORAGE.USER, JSON.stringify(state.user));
        enterApp();
        return;
      }

      const res = await apiCall('login', { username, password });
      if (!res.ok) {
        throw new Error(res.error || 'فشل تسجيل الدخول.');
      }
      state.token = res.token;
      state.user = res.user;
      localStorage.setItem(STORAGE.TOKEN, state.token);
      localStorage.setItem(STORAGE.USER, JSON.stringify(state.user));
      enterApp();
    } catch (err) {
      errBox.textContent = err.message || 'حدث خطأ أثناء تسجيل الدخول.';
      errBox.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'تسجيل الدخول';
    }
  }

  function forceLogout(msg) {
    stopTimer();
    stopScanner();
    state.token = '';
    state.user = null;
    localStorage.removeItem(STORAGE.TOKEN);
    localStorage.removeItem(STORAGE.USER);
    $('view-main').hidden = true;
    $('view-login').hidden = false;
    $('login-password').value = '';
    updateModeBanners();
    if (msg) toast(msg, 'warn');
  }

  async function logoutUser() {
    if (isCloudMode() && state.online && state.token) {
      try {
        await apiCall('logout');
      } catch {}
    }
    forceLogout();
  }

  function enterApp() {
    $('view-login').hidden = true;
    $('view-main').hidden = false;
    applyPermissionsToNav();
    updateConnectionUI();
    updateModeBanners();
    loadCloudCache();
    renderAll();
    startTimer();
    refreshAll(true);
    if (isCloudMode() && state.online && state.queue.length > 0) {
      flushOfflineQueue();
    }
  }

  function applyPermissionsToNav() {
    const p = (state.user && state.user.permissions) || {};
    const tabAllowed = {
      attendance: Boolean(p.attendance),
      evaluations: Boolean(p.evaluations),
      leaderboard: Boolean(p.leaderboard),
      directory: Boolean(p.directory),
      more: true,
    };

    Object.keys(tabAllowed).forEach((t) => {
      const btn = $(`nav-${t}`);
      if (btn) btn.hidden = !tabAllowed[t];
    });

    $('card-cloud-sheet').hidden = !p.sheet;
    $('card-accounts').hidden = !p.accounts;

    if (!tabAllowed[state.activeTab]) {
      const first = ['attendance', 'evaluations', 'leaderboard', 'directory', 'more'].find(
        (t) => tabAllowed[t]
      );
      state.activeTab = first || 'more';
    }
    switchTab(state.activeTab);
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab-panel').forEach((el) => {
      el.hidden = el.id !== `tab-${tab}`;
    });
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  /* ---------------- Rendering ---------------- */
  function renderAll() {
    renderProfileInfo();
    renderAttendance();
    renderEvaluations();
    renderLeaderboard();
    renderDirectory();
    renderMore();
  }

  function renderProfileInfo() {
    if (!state.user) return;
    $('profile-name').textContent = state.user.username;
    $('profile-role').textContent = `الصلاحية: ${state.user.role}`;
    $('profile-avatar').textContent = (state.user.username || 'م').slice(0, 1).toUpperCase();
  }

  /* -------- Tab 1: Attendance -------- */
  function renderAttendance() {
    const liveBanner = $('live-sessions-banner');
    const activeKeys = Object.keys(state.sessions || {});
    if (activeKeys.length === 0) {
      liveBanner.innerHTML = '';
    } else {
      liveBanner.innerHTML = activeKeys
        .map((k) => {
          const s = state.sessions[k];
          const count = Object.keys((state.drafts && state.drafts[k]) || {}).length;
          return `
            <div class="live-chip">
              <div class="live-chip-main">
                <span class="live-pulse"></span>
                <span>جلسة نشطة: ${escapeHtml(s.team)}</span>
              </div>
              <span>${escapeHtml(s.user)} • ${count} حاضر</span>
            </div>
          `;
        })
        .join('');
    }

    document.querySelectorAll('[data-att-team]').forEach((b) => {
      b.classList.toggle('active', b.dataset.attTeam === state.attTeam);
    });

    const teamKey = TEAM_KEYS[state.attTeam];
    const activeSession = state.sessions[teamKey];
    const card = $('session-control-card');
    const scanArea = $('session-scan-area');

    if (!activeSession) {
      scanArea.hidden = true;
      const teamMembersCount = state.members.filter((m) => m.team === state.attTeam).length;
      card.innerHTML = `
        <div class="session-card-head">
          <div>
            <div class="session-state-title">لا توجد جلسة مفتوحة لـ ${escapeHtml(state.attTeam)}</div>
            <div class="session-state-meta">عدد أعضاء الفريق المسجلين: ${teamMembersCount} عضو</div>
          </div>
          <span class="tag">مغلقة</span>
        </div>
        <button type="button" class="btn btn-primary btn-block btn-lg" id="btn-start-session">
          بدء الاجتماع / الجلسة الآن
        </button>
      `;
      $('btn-start-session').onclick = startSession;
      return;
    }

    scanArea.hidden = false;
    const scoreNow = calcAttendanceScore(activeSession.startTs);
    const elapsed = formatElapsed(activeSession.startTs);
    const draftObj = (state.drafts && state.drafts[teamKey]) || {};
    const draftItems = Object.values(draftObj).sort((a, b) =>
      String(b.time || '').localeCompare(String(a.time || ''))
    );

    card.innerHTML = `
      <div class="session-card-head">
        <div>
          <div class="session-state-title">${escapeHtml(state.attTeam)} — جلسة مفتوحة</div>
          <div class="session-state-meta">القائد: ${escapeHtml(activeSession.user)} • بدأت: ${escapeHtml(activeSession.startTime)}</div>
        </div>
        <span class="tag" style="background:#E9F3EE;color:#1F6E4A;border-color:rgba(31,110,74,0.22)">نشطة</span>
      </div>
      <div class="session-metrics">
        <div class="metric-box">
          <div class="metric-value" id="live-elapsed">${elapsed}</div>
          <div class="metric-label">زمن الاجتماع</div>
        </div>
        <div class="metric-box">
          <div class="metric-value gold" id="live-score">${scoreNow} / 10</div>
          <div class="metric-label">درجة الحضور الآن</div>
        </div>
      </div>
      <button type="button" class="btn btn-danger btn-block" id="btn-close-session">
        إغلاق الجلسة وترحيل الحضور والغياب
      </button>
    `;
    $('btn-close-session').onclick = promptCloseSession;

    $('draft-count-badge').textContent = String(draftItems.length);
    const teamTotal = state.members.filter((m) => m.team === state.attTeam).length;
    $('draft-team-hint').textContent = `أصل الفريق: ${teamTotal}`;

    const listEl = $('draft-scans-list');
    if (draftItems.length === 0) {
      listEl.innerHTML =
        '<div class="empty-state">لم يتم تسجيل أي كشاف بعد. اضغط "مسح كارت بالكاميرا" أو أدخل الكود يدوياً.</div>';
    } else {
      listEl.innerHTML = draftItems
        .map((item) => {
          const isVisitor = item.origTeam && item.origTeam !== state.attTeam;
          return `
            <div class="item-row">
              <div class="item-main">
                <div class="item-title">${escapeHtml(item.name)}</div>
                <div class="item-sub">
                  <span dir="ltr">#${escapeHtml(item.code)}</span>
                  <span>• ${escapeHtml(item.time)}</span>
                  ${isVisitor ? `<span class="tag visitor">زائر (${escapeHtml(item.origTeam)})</span>` : ''}
                </div>
              </div>
              <div class="item-right">
                <span class="score-badge gold">${escapeHtml(item.score)}</span>
                <button type="button" class="remove-btn" data-remove-scan="${escapeHtml(item.code)}" title="حذف من المسودة">✕</button>
              </div>
            </div>
          `;
        })
        .join('');
      listEl.querySelectorAll('[data-remove-scan]').forEach((btn) => {
        btn.onclick = () => removeDraftScan(btn.dataset.removeScan);
      });
    }

    updateInlinePreview($('manual-att-code').value, 'manual-att-preview');
  }

  function startTimer() {
    stopTimer();
    state.timerInterval = setInterval(() => {
      const teamKey = TEAM_KEYS[state.attTeam];
      const s = state.sessions[teamKey];
      if (!s) return;
      const elTime = $('live-elapsed');
      const elScore = $('live-score');
      if (elTime) elTime.textContent = formatElapsed(s.startTs);
      if (elScore) elScore.textContent = `${calcAttendanceScore(s.startTs)} / 10`;
    }, 1000);
  }

  function stopTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  async function startSession() {
    const team = state.attTeam;
    const teamKey = TEAM_KEYS[team];
    const nowTs = Date.now();
    const startTime = cairoDateTimeStr(new Date(nowTs));

    if (!isCloudMode()) {
      const db = loadDemoDb();
      if (db.sessions[teamKey]) {
        toast('توجد جلسة مفتوحة بالفعل لهذا الفريق', 'error');
        return;
      }
      db.sessions[teamKey] = {
        teamKey,
        team,
        user: state.user.username,
        startTime,
        startTs: nowTs,
      };
      if (!db.drafts[teamKey]) db.drafts[teamKey] = {};
      saveDemoDb(db);
      hydrateFromDemo();
      renderAttendance();
      toast(`تم بدء جلسة ${team} بنجاح!`, 'success');
      return;
    }

    const btn = $('btn-start-session');
    if (btn) btn.disabled = true;
    try {
      const res = await apiCall('startSession', { team, startTs: nowTs });
      if (!res.ok) throw new Error(res.error);
      state.sessions[teamKey] = res.session;
      if (!state.drafts[teamKey]) state.drafts[teamKey] = {};
      saveCloudCache();
      renderAttendance();
      toast(`تم بدء جلسة ${team} ومزامنتها!`, 'success');
    } catch (err) {
      toast(err.message || 'فشل بدء الجلسة', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function recordAttendanceScan(rawCode, fromScanner = false) {
    const code = extractDigitsOrRaw(rawCode);
    const team = state.attTeam;
    const teamKey = TEAM_KEYS[team];
    const active = state.sessions[teamKey];
    if (!active) {
      const msg = 'لا توجد جلسة نشطة لهذا الفريق.';
      if (fromScanner) showScannerFeedback(msg, 'err');
      else toast(msg, 'error');
      return;
    }

    const member = findMemberByCode(code);
    if (!member) {
      playBeep(false);
      const msg = `الكود (${code}) غير مسجل ضمن الأعضاء!`;
      if (fromScanner) showScannerFeedback(msg, 'err');
      else toast(msg, 'error');
      return;
    }

    const draftObj = (state.drafts && state.drafts[teamKey]) || {};
    if (draftObj[code]) {
      playBeep(false);
      const msg = `${member.name} مسجل بالفعل في هذه الجلسة`;
      if (fromScanner) showScannerFeedback(msg, 'warn');
      else toast(msg, 'warn');
      return;
    }

    const timestamp = Date.now();
    const timeStr = cairoTimeStr(new Date(timestamp));
    const score = calcAttendanceScore(active.startTs, timestamp);
    const scanItem = {
      code: member.code,
      name: member.name,
      origTeam: member.team,
      time: timeStr,
      score,
      user: state.user.username,
    };

    if (!isCloudMode()) {
      const db = loadDemoDb();
      if (!db.drafts[teamKey]) db.drafts[teamKey] = {};
      db.drafts[teamKey][member.code] = scanItem;
      saveDemoDb(db);
      hydrateFromDemo();
      renderAttendance();
      playBeep(true);
      const visNote = member.team !== team ? ` (زائر من ${member.team})` : '';
      const okMsg = `تم تسجيل: ${member.name}${visNote} • ${score}/10`;
      if (fromScanner) showScannerFeedback(okMsg, 'ok');
      else toast(okMsg, 'success');
      return;
    }

    // Optimistic local update for fast field scanning
    if (!state.drafts[teamKey]) state.drafts[teamKey] = {};
    state.drafts[teamKey][member.code] = scanItem;
    saveCloudCache();
    renderAttendance();
    playBeep(true);
    const okMsg = `تم تسجيل: ${member.name} • ${score}/10`;
    if (fromScanner) showScannerFeedback(okMsg, 'ok');
    else toast(okMsg, 'success');

    if (!state.online) {
      enqueueOffline('addDraftScan', { team, code: member.code, timeStr, score, timestamp }, `حضور ${member.name}`);
      return;
    }

    try {
      const res = await apiCall('addDraftScan', { team, code: member.code, timeStr, score, timestamp });
      if (!res.ok) {
        delete state.drafts[teamKey][member.code];
        saveCloudCache();
        renderAttendance();
        toast(res.error || 'تعذر حفظ الحضور بالسحابة', 'error');
      }
    } catch {
      enqueueOffline('addDraftScan', { team, code: member.code, timeStr, score, timestamp }, `حضور ${member.name}`);
    }
  }

  async function removeDraftScan(code) {
    const team = state.attTeam;
    const teamKey = TEAM_KEYS[team];
    askConfirm('حذف من الحضور', `هل تريد إزالة الكود (${code}) من المسودة الحالية؟`, 'حذف', async () => {
      if (!isCloudMode()) {
        const db = loadDemoDb();
        if (db.drafts[teamKey]) delete db.drafts[teamKey][code];
        saveDemoDb(db);
        hydrateFromDemo();
        renderAttendance();
        toast('تم الحذف من المسودة', 'info');
        return;
      }
      try {
        const res = await apiCall('removeDraftScan', { team, code });
        if (!res.ok) throw new Error(res.error);
        if (state.drafts[teamKey]) delete state.drafts[teamKey][code];
        saveCloudCache();
        renderAttendance();
        toast('تم الحذف من المسودة', 'info');
      } catch (err) {
        toast(err.message || 'فشل الحذف', 'error');
      }
    });
  }

  function promptCloseSession() {
    const team = state.attTeam;
    const teamKey = TEAM_KEYS[team];
    const draftObj = (state.drafts && state.drafts[teamKey]) || {};
    const scannedCodes = new Set(Object.keys(draftObj));
    const presentCount = scannedCodes.size;
    const absentCount = state.members.filter(
      (m) => m.team === team && !scannedCodes.has(String(m.code).trim())
    ).length;

    askConfirm(
      `إغلاق جلسة ${team}`,
      `سيتم ترحيل ${presentCount} حاضر وتسجيل ${absentCount} غائب من (${team}) فقط ثم إغلاق الجلسة. هل أنت متأكد؟`,
      'إغلاق وترحيل',
      closeSessionNow
    );
  }

  async function closeSessionNow() {
    const team = state.attTeam;
    const teamKey = TEAM_KEYS[team];
    const today = cairoDateStr();

    if (!isCloudMode()) {
      const db = loadDemoDb();
      const draftObj = (db.drafts && db.drafts[teamKey]) || {};
      const scannedSet = new Set();

      Object.values(draftObj).forEach((d) => {
        scannedSet.add(String(d.code).trim());
        db.attendance.push({
          date: today,
          code: d.code,
          name: d.name,
          team: d.origTeam || team,
          status: 'حاضر',
          time: d.time,
          score: Number(d.score) || 0,
        });
      });

      db.members
        .filter((m) => m.team === team && !scannedSet.has(String(m.code).trim()))
        .forEach((m) => {
          db.attendance.push({
            date: today,
            code: m.code,
            name: m.name,
            team,
            status: 'غائب',
            time: 'تلقائي',
            score: 0,
          });
        });

      delete db.sessions[teamKey];
      db.drafts[teamKey] = {};
      saveDemoDb(db);
      hydrateFromDemo();
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      toast(`تم ترحيل سجلات الحضور والغياب لـ ${team} بنجاح!`, 'success');
      return;
    }

    if (!state.online) {
      toast('يجب توفر إنترنت لإغلاق الجلسة وترحيل البيانات للسحابة بأمان.', 'error');
      return;
    }

    try {
      const res = await apiCall('closeSession', { team });
      if (!res.ok) throw new Error(res.error);
      if (Array.isArray(res.addedRecords)) {
        state.attendance = state.attendance.concat(res.addedRecords);
      }
      delete state.sessions[teamKey];
      state.drafts[teamKey] = {};
      saveCloudCache();
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      toast(
        `تم ترحيل ${res.presentCount} حاضر و ${res.absentCount} غائب لـ ${team}!`,
        'success'
      );
    } catch (err) {
      toast(err.message || 'فشل إغلاق الجلسة', 'error');
    }
  }

  /* -------- Tab 2: Evaluations -------- */
  function updateInlinePreview(codeVal, previewId, autoSelectTeamId = null) {
    const el = $(previewId);
    const code = extractDigitsOrRaw(codeVal);
    if (!code) {
      el.hidden = true;
      return;
    }
    const m = findMemberByCode(code);
    el.hidden = false;
    if (m) {
      el.className = 'member-inline-preview';
      el.innerHTML = `<strong>${escapeHtml(m.name)}</strong><span>${escapeHtml(m.team)} • ${escapeHtml(m.dept)}</span>`;
      if (autoSelectTeamId && $(autoSelectTeamId)) {
        $(autoSelectTeamId).value = m.team;
      }
    } else {
      el.className = 'member-inline-preview not-found';
      el.innerHTML = `<span>الكود (${escapeHtml(code)}) غير مسجل</span>`;
    }
  }

  function renderEvaluations() {
    const listEl = $('recent-evals-list');
    const recent = state.scores.slice(-15).reverse();
    if (recent.length === 0) {
      listEl.innerHTML = '<div class="empty-state">لا توجد تقييمات مسجلة حتى الآن.</div>';
      return;
    }
    listEl.innerHTML = recent
      .map(
        (s) => `
          <div class="item-row">
            <div class="item-main">
              <div class="item-title">${escapeHtml(s.name)}</div>
              <div class="item-sub">
                <span>${escapeHtml(s.type)}</span>
                <span>• ${escapeHtml(s.date)}</span>
                ${s.notes ? `<span>• ${escapeHtml(s.notes)}</span>` : ''}
              </div>
            </div>
            <div class="item-right">
              <span class="score-badge green">${escapeHtml(s.score)}</span>
            </div>
          </div>
        `
      )
      .join('');
  }

  async function handleEvalSubmit(e) {
    e.preventDefault();
    const code = extractDigitsOrRaw($('eval-code').value);
    const member = findMemberByCode(code);
    if (!member) {
      toast('الكود المدخل غير موجود في الأعضاء!', 'error');
      return;
    }
    const team = $('eval-team').value;
    const type = $('eval-type').value;
    const score = parseFloat($('eval-score').value);
    const notes = $('eval-notes').value.trim();
    if (isNaN(score) || score < 0 || score > 10) {
      toast('الدرجة يجب أن تكون بين 0 و 10', 'error');
      return;
    }

    const date = cairoDateStr();
    const evalItem = { date, code: member.code, name: member.name, team, type, score, notes };
    const btn = $('btn-eval-submit');
    btn.disabled = true;

    try {
      if (!isCloudMode()) {
        const db = loadDemoDb();
        db.scores.push(evalItem);
        saveDemoDb(db);
        hydrateFromDemo();
      } else if (!state.online) {
        state.scores.push(evalItem);
        saveCloudCache();
        enqueueOffline('addEvaluation', evalItem, `تقييم ${member.name}`);
      } else {
        const res = await apiCall('addEvaluation', evalItem);
        if (!res.ok) throw new Error(res.error);
        state.scores.push(res.evaluation || evalItem);
        saveCloudCache();
      }

      $('eval-code').value = '';
      $('eval-notes').value = '';
      $('eval-score').value = '10';
      $('eval-score-range').value = '10';
      $('eval-score-display').textContent = '10';
      $('eval-member-preview').hidden = true;
      renderAll();
      toast(`تم تسجيل تقييم (${type}) للكشاف ${member.name}!`, 'success');
    } catch (err) {
      toast(err.message || 'فشل حفظ التقييم', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  /* -------- Tab 3: Leaderboard -------- */
  function computeLeaderboard() {
    const attMap = {};
    state.attendance.forEach((a) => {
      const c = String(a.code || '').trim();
      attMap[c] = (attMap[c] || 0) + (parseFloat(a.score) || 0);
    });
    const scMap = {};
    state.scores.forEach((s) => {
      const c = String(s.code || '').trim();
      scMap[c] = (scMap[c] || 0) + (parseFloat(s.score) || 0);
    });

    return state.members
      .map((m) => {
        const c = String(m.code).trim();
        const attPts = Math.round((attMap[c] || 0) * 100) / 100;
        const evalPts = Math.round((scMap[c] || 0) * 100) / 100;
        return {
          code: c,
          name: m.name,
          team: m.team,
          dept: m.dept,
          attPts,
          evalPts,
          total: Math.round((attPts + evalPts) * 100) / 100,
        };
      })
      .sort((a, b) => b.total - a.total);
  }

  function renderLeaderboard() {
    document.querySelectorAll('[data-lb-filter]').forEach((b) => {
      b.classList.toggle('active', b.dataset.lbFilter === state.lbFilter);
    });

    const allRanked = computeLeaderboard();
    let filtered =
      state.lbFilter === 'الكل'
        ? allRanked
        : allRanked.filter((x) => x.team === state.lbFilter);

    const q = state.lbSearch.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (x) =>
          x.name.toLowerCase().includes(q) ||
          x.code.toLowerCase().includes(q)
      );
    }

    // Podium for top 3 when not searching
    const podiumEl = $('lb-podium');
    if (!q && filtered.length >= 1) {
      const order = [filtered[1], filtered[0], filtered[2]]; // 2nd, 1st, 3rd visual
      const ranks = [2, 1, 3];
      podiumEl.hidden = false;
      podiumEl.innerHTML = order
        .map((item, idx) => {
          if (!item) return '<div></div>';
          const r = ranks[idx];
          return `
            <div class="podium-card rank-${r}">
              <div class="podium-medal">${r}</div>
              <div class="podium-name">${escapeHtml(item.name)}</div>
              <div class="podium-pts">${item.total}</div>
            </div>
          `;
        })
        .join('');
    } else {
      podiumEl.hidden = true;
      podiumEl.innerHTML = '';
    }

    const listEl = $('lb-list');
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-state">لا توجد نتائج مطابقة.</div>';
      return;
    }

    listEl.innerHTML = filtered
      .map((item, idx) => {
        const rank = idx + 1;
        return `
          <div class="item-row">
            <span class="rank-num">${rank}</span>
            <div class="item-main">
              <div class="item-title">${escapeHtml(item.name)}</div>
              <div class="item-sub">
                <span>حضور: ${item.attPts}</span>
                <span>• تقييم: ${item.evalPts}</span>
                ${state.lbFilter === 'الكل' ? `<span class="tag ${item.team === 'الفريق الأول' ? 'team1' : 'team2'}">${escapeHtml(item.team)}</span>` : ''}
              </div>
            </div>
            <div class="item-right">
              <span class="score-badge ${rank <= 3 ? 'gold' : ''}">${item.total}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function syncLeaderboardToSheet() {
    if (!isCloudMode()) {
      toast('في وضع التجربة المحلي — اربط Google Sheets للرفع السحابي.', 'info');
      return;
    }
    if (!state.online) {
      toast('يجب توفر إنترنت لرفع ترتيب الأعضاء للشيت.', 'error');
      return;
    }
    const btn = $('btn-sync-leaderboard');
    btn.disabled = true;
    try {
      const res = await apiCall('syncLeaderboard');
      if (!res.ok) throw new Error(res.error);
      toast(`تم تحديث ورقة 'ترتيب الأعضاء' (${res.count} عضو) مع عمود الترتيب!`, 'success');
    } catch (err) {
      toast(err.message || 'فشل رفع الترتيب', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  /* -------- Tab 4: Members Directory -------- */
  function renderDirectory() {
    $('directory-count-sub').textContent = `إجمالي ${state.members.length} عضو`;

    document.querySelectorAll('[data-dir-team]').forEach((b) => {
      b.classList.toggle('active', b.dataset.dirTeam === state.dirTeamFilter);
    });

    let list = state.members.slice();
    if (state.dirTeamFilter !== 'الكل') {
      list = list.filter((m) => m.team === state.dirTeamFilter);
    }
    const q = state.dirSearch.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (m) =>
          String(m.name).toLowerCase().includes(q) ||
          String(m.code).toLowerCase().includes(q) ||
          String(m.phone || '').includes(q)
      );
    }

    const listEl = $('members-list');
    if (list.length === 0) {
      listEl.innerHTML = '<div class="empty-state">لا يوجد أعضاء مطابقون للبحث.</div>';
      return;
    }

    listEl.innerHTML = list
      .map(
        (m) => `
          <div class="item-row clickable" data-open-qr="${escapeHtml(m.code)}">
            <div class="item-main">
              <div class="item-title">${escapeHtml(m.name)}</div>
              <div class="item-sub">
                <span dir="ltr">#${escapeHtml(m.code)}</span>
                <span class="tag ${m.team === 'الفريق الأول' ? 'team1' : 'team2'}">${escapeHtml(m.team)}</span>
                <span>${escapeHtml(m.dept)}</span>
              </div>
            </div>
            <div class="item-right">
              <button type="button" class="icon-soft-btn" title="عرض الكارت والـ QR" aria-label="عرض QR">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM18 18h3v3h-3zM18 14h3M14 21h3"/></svg>
              </button>
            </div>
          </div>
        `
      )
      .join('');

    listEl.querySelectorAll('[data-open-qr]').forEach((row) => {
      row.onclick = () => openMemberQrCard(row.dataset.openQr);
    });
  }

  function openAddMemberModal() {
    $('member-modal-title').textContent = 'إضافة كشاف جديد';
    $('member-edit-code').value = '';
    $('m-name').value = '';
    $('m-team').value = 'الفريق الأول';
    $('m-gender').value = 'ذكر';
    $('m-phone').value = '';
    $('m-birth').value = '2010-01-01';
    $('m-stage').value = 'أولى إعدادي';
    $('m-dept').value = 'كشاف';
    openModal('modal-member');
  }

  function openEditMemberModal(member) {
    closeModal('modal-qr-card');
    $('member-modal-title').textContent = 'تعديل بيانات الكشاف';
    $('member-edit-code').value = member.code;
    $('m-name').value = member.name;
    $('m-team').value = member.team;
    $('m-gender').value = member.gender || 'ذكر';
    $('m-phone').value = member.phone || '';
    $('m-birth').value = member.birthDate || '2010-01-01';
    $('m-stage').value = member.stage || 'أولى إعدادي';
    $('m-dept').value = member.dept || 'كشاف';
    openModal('modal-member');
  }

  async function handleMemberSubmit(e) {
    e.preventDefault();
    const editCode = $('member-edit-code').value.trim();
    const payload = {
      code: editCode,
      name: $('m-name').value.replace(/\s+/g, ' ').trim(),
      team: $('m-team').value,
      gender: $('m-gender').value,
      phone: $('m-phone').value.trim(),
      birthDate: $('m-birth').value,
      stage: $('m-stage').value,
      dept: $('m-dept').value,
    };

    if (!payload.name) {
      toast('يرجى إدخال اسم الكشاف', 'error');
      return;
    }

    const submit = async (forceDuplicate = false) => {
      const btn = $('btn-member-submit');
      btn.disabled = true;
      try {
        if (!isCloudMode()) {
          const db = loadDemoDb();
          if (editCode) {
            const idx = db.members.findIndex((m) => String(m.code) === editCode);
            if (idx !== -1) {
              db.members[idx] = Object.assign({}, db.members[idx], payload);
            }
            toast('تم تحديث بيانات الكشاف!', 'success');
          } else {
            if (!forceDuplicate) {
              const dup = db.members.find((m) => m.name === payload.name);
              if (dup) {
                btn.disabled = false;
                askConfirm(
                  'اسم مكرر',
                  `يوجد كشاف بنفس الاسم بالفعل (كود: ${dup.code}). هل تريد إضافته على أي حال؟`,
                  'إضافة',
                  () => submit(true)
                );
                return;
              }
            }
            const maxCode = db.members.reduce((max, m) => {
              const n = parseInt(String(m.code).replace(/\D/g, ''), 10);
              return !isNaN(n) && n > max ? n : max;
            }, FIRST_MEMBER_CODE - 1);
            const newMember = Object.assign({}, payload, {
              code: String(maxCode + 1),
              joinDate: cairoDateStr(),
            });
            db.members.push(newMember);
            toast(`تمت إضافة ${newMember.name} بكود ${newMember.code}!`, 'success');
          }
          saveDemoDb(db);
          hydrateFromDemo();
          closeModal('modal-member');
          renderAll();
          return;
        }

        if (editCode) {
          const res = await apiCall('updateMember', payload);
          if (!res.ok) throw new Error(res.error);
          const idx = state.members.findIndex((m) => String(m.code) === editCode);
          if (idx !== -1) state.members[idx] = res.member;
          saveCloudCache();
          toast('تم تحديث بيانات الكشاف سحابياً!', 'success');
        } else {
          const res = await apiCall('addMember', Object.assign({}, payload, { forceDuplicate }));
          if (!res.ok) {
            if (res.duplicateName) {
              btn.disabled = false;
              askConfirm('اسم مكرر', `${res.error} هل تريد إضافته رغم ذلك؟`, 'إضافة', () => submit(true));
              return;
            }
            throw new Error(res.error);
          }
          state.members.push(res.member);
          saveCloudCache();
          toast(`تمت إضافة ${res.member.name} بكود ${res.member.code}!`, 'success');
        }
        closeModal('modal-member');
        renderAll();
      } catch (err) {
        toast(err.message || 'فشل حفظ العضو', 'error');
      } finally {
        btn.disabled = false;
      }
    };

    await submit(false);
  }

  function openMemberQrCard(code) {
    const m = findMemberByCode(code);
    if (!m) return;
    state.activeQrMember = m;
    $('qr-card-team').textContent = m.team;
    $('qr-card-name').textContent = m.name;
    $('qr-card-dept').textContent = m.dept;
    $('qr-card-code').textContent = m.code;

    const graphic = $('qr-card-graphic');
    if (typeof window.qrcode === 'function') {
      const qr = window.qrcode(0, 'M');
      qr.addData(String(m.code));
      qr.make();
      graphic.innerHTML = qr.createImgTag(6, 4);
    } else {
      graphic.textContent = m.code;
    }

    const callBtn = $('qr-card-call-btn');
    if (m.phone) {
      callBtn.hidden = false;
      callBtn.href = `tel:${m.phone}`;
      callBtn.textContent = `اتصال: ${m.phone}`;
    } else {
      callBtn.hidden = true;
    }

    openModal('modal-qr-card');
  }

  function downloadQrCardPng() {
    const m = state.activeQrMember;
    if (!m || typeof window.qrcode !== 'function') return;

    const W = 640;
    const H = 820;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    // Background card (warm ivory with burgundy header, beige trim, charcoal grey QR)
    ctx.fillStyle = '#FFFDF9';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#6D1A26';
    ctx.fillRect(0, 0, W, 194);
    ctx.fillStyle = '#D6C3A5';
    ctx.fillRect(0, 194, W, 10);

    // Subtle real logo watermark/emblem in header corner
    const logoImg = new Image();
    logoImg.src = './icons/logo-256.png';
    const drawRest = () => {
      // Header text (balanced next to logo on the right)
      ctx.fillStyle = '#FFFDF9';
      ctx.font = 'bold 42px Tajawal, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('كشافة أم النور', 260, 96);
      ctx.fillStyle = '#EADBC6';
      ctx.font = 'bold 27px Tajawal, Arial, sans-serif';
      ctx.fillText(m.team, 260, 146);

      // Draw QR matrix directly onto canvas
      const qr = window.qrcode(0, 'M');
      qr.addData(String(m.code));
      qr.make();
      const count = qr.getModuleCount();
      const qrSize = 360;
      const cellSize = qrSize / count;
      const startX = (W - qrSize) / 2;
      const startY = 250;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(startX - 18, startY - 18, qrSize + 36, qrSize + 36);
      ctx.strokeStyle = '#D6C3A5';
      ctx.lineWidth = 3;
      ctx.strokeRect(startX - 18, startY - 18, qrSize + 36, qrSize + 36);

      ctx.fillStyle = '#434348';
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
          if (qr.isDark(r, c)) {
            ctx.fillRect(
              startX + c * cellSize,
              startY + r * cellSize,
              Math.ceil(cellSize),
              Math.ceil(cellSize)
            );
          }
        }
      }

      // Member info
      ctx.fillStyle = '#232225';
      ctx.font = 'bold 34px Tajawal, Arial, sans-serif';
      ctx.fillText(m.name, W / 2, 685);
      ctx.fillStyle = '#5A585D';
      ctx.font = 'bold 26px Tajawal, Arial, sans-serif';
      ctx.fillText(`${m.dept}  •  كود: ${m.code}`, W / 2, 740);

      const a = document.createElement('a');
      a.download = `scout-${m.code}.png`;
      a.href = canvas.toDataURL('image/png');
      a.click();
      toast('تم تحميل كارت الكشاف بنجاح!', 'success');
    };

    logoImg.onload = () => {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(W - 156, 36, 120, 120, 22);
      ctx.clip();
      ctx.drawImage(logoImg, W - 156, 36, 120, 120);
      ctx.restore();
      ctx.strokeStyle = '#D6C3A5';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(W - 156, 36, 120, 120, 22);
      ctx.stroke();
      drawRest();
    };
    logoImg.onerror = drawRest;
  }

  /* -------- Tab 5: More (Sheet & Accounts) -------- */
  function renderMore() {
    $('stat-members').textContent = String(state.members.length);
    $('stat-attendance').textContent = String(state.attendance.length);
    $('stat-scores').textContent = String(state.scores.length);
    $('link-open-sheet').href = state.spreadsheetUrl || DEFAULT_SPREADSHEET_URL;

    const uList = $('users-list');
    if (!state.user || !state.user.permissions.accounts) return;
    if (state.users.length === 0) {
      uList.innerHTML = '<div class="empty-state">لا توجد حسابات.</div>';
      return;
    }

    uList.innerHTML = state.users
      .map(
        (u) => `
          <div class="item-row">
            <div class="item-main">
              <div class="item-title">${escapeHtml(u.username)} ${u.username === state.user.username ? '<span class="tag">أنت</span>' : ''}</div>
              <div class="item-sub">
                <span class="tag team1">${escapeHtml(u.role)}</span>
                <span>${escapeHtml(u.permsLabel || '')}</span>
                ${u.isHashed ? '<span style="color:#1F6E4A">• مشفر</span>' : '<span style="color:#945B14">• يُشفر عند الدخول</span>'}
              </div>
            </div>
            <div class="item-right">
              <button type="button" class="icon-soft-btn" data-edit-user="${escapeHtml(u.username)}" title="تعديل">✎</button>
              ${u.username !== state.user.username ? `<button type="button" class="remove-btn" data-del-user="${escapeHtml(u.username)}" title="حذف">✕</button>` : ''}
            </div>
          </div>
        `
      )
      .join('');

    uList.querySelectorAll('[data-edit-user]').forEach((btn) => {
      btn.onclick = () => openEditUserModal(btn.dataset.editUser);
    });
    uList.querySelectorAll('[data-del-user]').forEach((btn) => {
      btn.onclick = () => deleteUserAccount(btn.dataset.delUser);
    });
  }

  function openAddUserModal() {
    $('user-modal-title').textContent = 'إضافة حساب جديد';
    $('user-edit-mode').value = 'add';
    $('u-name').value = '';
    $('u-name').disabled = false;
    $('u-pass').value = '';
    $('u-pass').required = true;
    $('u-pass-label').textContent = 'كلمة السر';
    $('u-role').value = 'كابتن';
    document.querySelectorAll('#u-perms-group input[type="checkbox"]').forEach((cb) => {
      cb.checked = cb.value !== 'الشيت السحابي';
    });
    $('u-perms-group').hidden = false;
    openModal('modal-user');
  }

  function openEditUserModal(username) {
    const u = state.users.find((x) => x.username === username);
    if (!u) return;
    $('user-modal-title').textContent = `تعديل الحساب (${username})`;
    $('user-edit-mode').value = 'edit';
    $('u-name').value = username;
    $('u-name').disabled = true;
    $('u-pass').value = '';
    $('u-pass').required = false;
    $('u-pass-label').textContent = 'كلمة سر جديدة (اختياري)';
    $('u-role').value = u.role;
    const labels = permsToLabels(u.permissions || {});
    document.querySelectorAll('#u-perms-group input[type="checkbox"]').forEach((cb) => {
      cb.checked = labels.includes(cb.value);
    });
    $('u-perms-group').hidden = u.role !== 'كابتن';
    openModal('modal-user');
  }

  async function handleUserSubmit(e) {
    e.preventDefault();
    const mode = $('user-edit-mode').value;
    const username = $('u-name').value.trim();
    const password = $('u-pass').value;
    const role = $('u-role').value;
    const permissions =
      role === 'آدمن'
        ? ALL_PERM_LABELS.slice()
        : role === 'عضو'
        ? ['لوحة الصدارة']
        : Array.from(
            document.querySelectorAll('#u-perms-group input[type="checkbox"]:checked')
          ).map((cb) => cb.value);

    if (!username) return;
    if (mode === 'add' && password.length < 4) {
      toast('كلمة السر يجب أن تكون 4 أحرف على الأقل', 'error');
      return;
    }

    try {
      if (!isCloudMode()) {
        const db = loadDemoDb();
        if (mode === 'add') {
          if (db.users.find((u) => u.username === username)) {
            toast('اسم المستخدم موجود بالفعل!', 'error');
            return;
          }
          db.users.push({
            username,
            pass: await hashDemoPassword(password),
            role,
            perms: permissions,
          });
        } else {
          const target = db.users.find((u) => u.username === username);
          if (!target) return;
          target.role = role;
          target.perms = permissions;
          if (password && password.length >= 4) {
            target.pass = await hashDemoPassword(password);
          }
        }
        saveDemoDb(db);
        hydrateFromDemo();
        renderMore();
        closeModal('modal-user');
        toast('تم حفظ الحساب بنجاح!', 'success');
        return;
      }

      if (mode === 'add') {
        const res = await apiCall('addUser', { username, password, role, permissions });
        if (!res.ok) throw new Error(res.error);
      } else {
        const res = await apiCall('updateUser', {
          username,
          newPassword: password || '',
          role,
          permissions,
        });
        if (!res.ok) throw new Error(res.error);
      }
      await refreshAll(true);
      closeModal('modal-user');
      toast('تم حفظ الحساب وتشفير كلمة السر بنجاح!', 'success');
    } catch (err) {
      toast(err.message || 'فشل حفظ الحساب', 'error');
    }
  }

  function deleteUserAccount(username) {
    askConfirm('حذف حساب', `هل أنت متأكد من حذف الحساب (${username}) نهائياً؟`, 'حذف', async () => {
      try {
        if (!isCloudMode()) {
          const db = loadDemoDb();
          db.users = db.users.filter((u) => u.username !== username);
          saveDemoDb(db);
          hydrateFromDemo();
          renderMore();
          toast('تم حذف الحساب', 'info');
          return;
        }
        const res = await apiCall('deleteUser', { username });
        if (!res.ok) throw new Error(res.error);
        await refreshAll(true);
        toast('تم حذف الحساب بنجاح', 'info');
      } catch (err) {
        toast(err.message || 'تعذر حذف الحساب', 'error');
      }
    });
  }

  async function handleChangePassword(e) {
    e.preventDefault();
    const oldPassword = $('pwd-old').value;
    const new1 = $('pwd-new1').value;
    const new2 = $('pwd-new2').value;
    if (new1 !== new2) {
      toast('كلمتا السر غير متطابقتين!', 'error');
      return;
    }
    if (new1.length < 4) {
      toast('كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل', 'error');
      return;
    }

    try {
      if (!isCloudMode()) {
        const db = loadDemoDb();
        const u = db.users.find((x) => x.username === state.user.username);
        const oldHash = await hashDemoPassword(oldPassword);
        if (!u || (u.pass !== oldHash && !(u.pass === 'demo_1234' && oldPassword === '1234'))) {
          toast('كلمة السر الحالية غير صحيحة!', 'error');
          return;
        }
        u.pass = await hashDemoPassword(new1);
        saveDemoDb(db);
        closeModal('modal-password');
        $('password-form').reset();
        toast('تم تحديث كلمة السر وتشفيرها بنجاح!', 'success');
        return;
      }

      const res = await apiCall('changePassword', { oldPassword, newPassword: new1 });
      if (!res.ok) throw new Error(res.error);
      closeModal('modal-password');
      $('password-form').reset();
      toast('تم تحديث كلمة السر وتشفيرها بنجاح!', 'success');
    } catch (err) {
      toast(err.message || 'فشل تغيير كلمة السر', 'error');
    }
  }

  /* ---------------- QR Camera Scanner (Offline Capable) ---------------- */
  let feedbackTimer = null;
  function showScannerFeedback(text, kind = 'ok') {
    const el = $('scanner-feedback');
    el.textContent = text;
    el.className = `scanner-feedback ${kind === 'ok' ? '' : kind}`;
    el.hidden = false;
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      el.hidden = true;
    }, 2400);
  }

  async function openScanner(mode) {
    state.scannerMode = mode;
    state.scannerLastCode = '';
    state.scannerLastTime = 0;
    $('scanner-title').textContent =
      mode === 'attendance' ? `مسح حضور (${state.attTeam})` : 'مسح كارت الكشاف للتقييم';
    $('scanner-feedback').hidden = true;
    $('scanner-status-text').textContent = 'جاري تشغيل الكاميرا...';
    openModal('modal-scanner');

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('scanner-status-text').textContent =
        'الكاميرا غير متاحة في هذا المتصفح. استخدم زر "اختيار صورة كارت".';
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      state.scannerStream = stream;
      const video = $('scanner-video');
      video.srcObject = stream;
      await video.play();
      $('scanner-status-text').textContent = 'وجّه الكاميرا نحو كود QR الموجود على الكارت';
      scanLoop();
    } catch {
      $('scanner-status-text').textContent =
        'تعذر فتح الكاميرا — اسمح بإذن الكاميرا أو استخدم زر "اختيار صورة كارت".';
    }
  }

  function stopScanner() {
    if (state.scannerRaf) {
      cancelAnimationFrame(state.scannerRaf);
      state.scannerRaf = null;
    }
    if (state.scannerStream) {
      state.scannerStream.getTracks().forEach((t) => t.stop());
      state.scannerStream = null;
    }
    const video = $('scanner-video');
    if (video) video.srcObject = null;
  }

  async function decodeCanvasOrVideo(source, width, height) {
    // 1. Native BarcodeDetector (fast on Android Chrome)
    if ('BarcodeDetector' in window) {
      try {
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        const codes = await detector.detect(source);
        if (codes && codes.length > 0 && codes[0].rawValue) {
          return codes[0].rawValue;
        }
      } catch {}
    }

    // 2. Local bundled jsQR (works on iOS Safari & 100% offline!)
    if (typeof window.jsQR === 'function' && width > 0 && height > 0) {
      const canvas = $('scanner-canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(source, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      const result = window.jsQR(imageData.data, width, height, {
        inversionAttempts: 'dontInvert',
      });
      if (result && result.data) return result.data;
    }
    return null;
  }

  async function scanLoop() {
    if (!state.scannerStream) return;
    const video = $('scanner-video');
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      const maxDim = 560;
      const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.floor(video.videoWidth * scale);
      const h = Math.floor(video.videoHeight * scale);
      const raw = await decodeCanvasOrVideo(video, w, h);
      if (raw) {
        onQrDetected(raw);
      }
    }
    state.scannerRaf = requestAnimationFrame(scanLoop);
  }

  function onQrDetected(rawText) {
    const code = extractDigitsOrRaw(rawText);
    if (!code) return;
    const now = Date.now();
    // 2.5s cooldown per identical code to avoid accidental spam
    if (code === state.scannerLastCode && now - state.scannerLastTime < 2500) return;
    state.scannerLastCode = code;
    state.scannerLastTime = now;

    if (state.scannerMode === 'attendance') {
      recordAttendanceScan(code, true);
    } else {
      playBeep(true);
      $('eval-code').value = code;
      updateInlinePreview(code, 'eval-member-preview', 'eval-team');
      closeModal('modal-scanner');
      toast(`تم التقاط الكود: ${code}`, 'success');
    }
  }

  async function handleScannerFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // Reset immediately so old image never re-scans
    if (!file) return;
    const img = new Image();
    img.onload = async () => {
      const raw = await decodeCanvasOrVideo(img, img.width, img.height);
      URL.revokeObjectURL(img.src);
      if (raw) {
        onQrDetected(raw);
      } else {
        playBeep(false);
        showScannerFeedback('لم يتم العثور على QR واضح في الصورة', 'err');
      }
    };
    img.src = URL.createObjectURL(file);
  }

  /* ---------------- Settings & Backup ---------------- */
  function openSettingsModal() {
    $('setting-api-url').value = state.apiUrl || '';
    $('settings-test-result').hidden = true;
    openModal('modal-settings');
  }

  async function testApiConnection() {
    const url = $('setting-api-url').value.trim();
    const box = $('settings-test-result');
    box.hidden = false;
    if (!url) {
      box.className = 'form-info';
      box.textContent = 'الحقل فارغ — سيعمل التطبيق في وضع التجربة المحلي.';
      return;
    }
    box.className = 'form-info';
    box.textContent = 'جاري اختبار الاتصال...';
    try {
      const res = await apiCall('ping', {}, url);
      if (res.ok) {
        box.className = 'form-info ok';
        box.textContent = `الاتصال ناجح! الخادم: ${res.app} v${res.version} — توقيت القاهرة: ${res.serverTime}`;
      } else {
        throw new Error(res.error || 'استجابة غير متوقعة');
      }
    } catch (err) {
      box.className = 'form-info err';
      box.textContent = `فشل الاتصال: ${err.message}. تأكد من نشر Web App بصلاحية Anyone.`;
    }
  }

  function saveSettingsForm(e) {
    e.preventDefault();
    const url = $('setting-api-url').value.trim();
    const changed = url !== state.apiUrl;
    state.apiUrl = url;
    if (url) {
      localStorage.setItem(STORAGE.API_URL, url);
    } else {
      localStorage.removeItem(STORAGE.API_URL);
    }
    closeModal('modal-settings');
    updateModeBanners();
    updateConnectionUI();
    if (changed && state.user) {
      forceLogout('تم تغيير إعدادات الخادم — سجل الدخول مجدداً.');
    } else {
      toast('تم حفظ الإعدادات بنجاح', 'success');
    }
  }

  function exportBackupJson() {
    const data = {
      exportedAt: cairoDateTimeStr(),
      mode: isCloudMode() ? 'cloud' : 'demo',
      members: state.members,
      attendance: state.attendance,
      scores: state.scores,
      sessions: state.sessions,
      drafts: state.drafts,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `scout-backup-${cairoDateStr()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('تم تحميل النسخة الاحتياطية بنجاح!', 'success');
  }

  /* ---------------- Service Worker & Install ---------------- */
  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  function setupInstallPrompt() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      $('btn-install-login').hidden = false;
      $('btn-more-install').hidden = false;
    });
    const triggerInstall = async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      $('btn-install-login').hidden = true;
      $('btn-more-install').hidden = true;
    };
    $('btn-install-login').onclick = triggerInstall;
    $('btn-more-install').onclick = triggerInstall;
  }

  /* ---------------- Wire Event Listeners ---------------- */
  function bindEvents() {
    // Login
    $('login-form').addEventListener('submit', handleLoginSubmit);
    $('btn-toggle-login-pwd').onclick = () => {
      const inp = $('login-password');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    };
    document.querySelectorAll('[data-demo-user]').forEach((chip) => {
      chip.onclick = () => {
        $('login-username').value = chip.dataset.demoUser;
        $('login-password').value = chip.dataset.demoPass;
      };
    });
    $('btn-open-settings-login').onclick = openSettingsModal;

    // Topbar
    $('btn-refresh-all').onclick = () => refreshAll(false);
    $('btn-sync-queue').onclick = flushOfflineQueue;
    $('btn-open-profile').onclick = () => openModal('modal-profile');

    // Bottom nav
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.tab);
    });

    // Attendance
    document.querySelectorAll('[data-att-team]').forEach((btn) => {
      btn.onclick = () => {
        state.attTeam = btn.dataset.attTeam;
        renderAttendance();
      };
    });
    $('btn-open-att-scanner').onclick = () => openScanner('attendance');
    $('manual-att-code').addEventListener('input', (e) => {
      updateInlinePreview(e.target.value, 'manual-att-preview');
    });
    $('manual-att-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('manual-att-code').value.trim();
      if (!code) return;
      await recordAttendanceScan(code, false);
      $('manual-att-code').value = '';
      $('manual-att-preview').hidden = true;
    });

    // Evaluations
    $('btn-scan-eval-qr').onclick = () => openScanner('evaluation');
    $('eval-code').addEventListener('input', (e) => {
      updateInlinePreview(e.target.value, 'eval-member-preview', 'eval-team');
    });
    $('eval-score-range').addEventListener('input', (e) => {
      $('eval-score').value = e.target.value;
      $('eval-score-display').textContent = e.target.value;
    });
    $('eval-score').addEventListener('input', (e) => {
      $('eval-score-range').value = e.target.value;
      $('eval-score-display').textContent = e.target.value;
    });
    $('eval-form').addEventListener('submit', handleEvalSubmit);

    // Leaderboard
    document.querySelectorAll('[data-lb-filter]').forEach((btn) => {
      btn.onclick = () => {
        state.lbFilter = btn.dataset.lbFilter;
        renderLeaderboard();
      };
    });
    $('lb-search').addEventListener('input', (e) => {
      state.lbSearch = e.target.value;
      renderLeaderboard();
    });
    $('btn-sync-leaderboard').onclick = syncLeaderboardToSheet;

    // Directory
    $('btn-open-add-member').onclick = openAddMemberModal;
    $('dir-search').addEventListener('input', (e) => {
      state.dirSearch = e.target.value;
      renderDirectory();
    });
    document.querySelectorAll('[data-dir-team]').forEach((btn) => {
      btn.onclick = () => {
        state.dirTeamFilter = btn.dataset.dirTeam;
        renderDirectory();
      };
    });
    const updateSuggestedDept = () => {
      if (!$('member-edit-code').value) {
        $('m-dept').value = suggestDept($('m-gender').value, $('m-stage').value);
      }
    };
    $('m-gender').addEventListener('change', updateSuggestedDept);
    $('m-stage').addEventListener('change', updateSuggestedDept);
    $('member-form').addEventListener('submit', handleMemberSubmit);

    // QR card modal
    $('btn-download-qr-card').onclick = downloadQrCardPng;
    $('btn-edit-from-qr').onclick = () => {
      if (state.activeQrMember) openEditMemberModal(state.activeQrMember);
    };

    // More & Accounts
    $('btn-copy-sheet-url').onclick = async () => {
      try {
        await navigator.clipboard.writeText(state.spreadsheetUrl || DEFAULT_SPREADSHEET_URL);
        toast('تم نسخ رابط الشيت!', 'success');
      } catch {
        toast('تعذر النسخ التلقائي', 'warn');
      }
    };
    $('btn-open-add-user').onclick = openAddUserModal;
    $('u-role').addEventListener('change', (e) => {
      $('u-perms-group').hidden = e.target.value !== 'كابتن';
    });
    $('user-form').addEventListener('submit', handleUserSubmit);
    $('password-form').addEventListener('submit', handleChangePassword);

    $('btn-more-settings').onclick = openSettingsModal;
    $('btn-export-backup').onclick = exportBackupJson;
    $('btn-more-password').onclick = () => openModal('modal-password');
    $('btn-more-logout').onclick = logoutUser;

    // Profile modal
    $('btn-prof-settings').onclick = () => {
      closeModal('modal-profile');
      openSettingsModal();
    };
    $('btn-prof-pwd').onclick = () => {
      closeModal('modal-profile');
      openModal('modal-password');
    };
    $('btn-prof-logout').onclick = () => {
      closeModal('modal-profile');
      logoutUser();
    };

    // Settings
    $('btn-test-api').onclick = testApiConnection;
    $('settings-form').addEventListener('submit', saveSettingsForm);
    $('btn-reset-demo').onclick = () => {
      askConfirm(
        'إعادة تعيين وضع التجربة',
        'سيتم العودة لوضع التجربة المحلي وإعادة البيانات التجريبية الافتراضية على هذا الجهاز.',
        'إعادة تعيين',
        () => {
          localStorage.removeItem(STORAGE.API_URL);
          localStorage.removeItem(STORAGE.DEMO_DB);
          state.apiUrl = '';
          closeModal('modal-settings');
          forceLogout('تمت إعادة تعيين البيانات التجريبية.');
        }
      );
    };

    // Scanner file input
    $('scanner-file-input').addEventListener('change', handleScannerFile);

    // Confirm dialog
    $('btn-confirm-cancel').onclick = () => {
      state.confirmCallback = null;
      closeModal('modal-confirm');
    };
    $('btn-confirm-ok').onclick = () => {
      const cb = state.confirmCallback;
      state.confirmCallback = null;
      closeModal('modal-confirm');
      if (cb) cb();
    };

    // Close modals by button or backdrop click
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.onclick = () => closeModal(btn.dataset.closeModal);
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeModal(bd.id);
      });
    });

    // Online/Offline reactivity
    window.addEventListener('online', () => {
      state.online = true;
      updateConnectionUI();
      toast('عاد الاتصال بالإنترنت!', 'success');
      if (state.user && isCloudMode()) {
        flushOfflineQueue();
        refreshAll(true);
      }
    });
    window.addEventListener('offline', () => {
      state.online = false;
      updateConnectionUI();
      toast('انقطع الإنترنت — التطبيق يعمل أوفلاين', 'warn');
    });
  }

  /* ---------------- Boot ---------------- */
  function init() {
    registerServiceWorker();
    setupInstallPrompt();
    bindEvents();
    updateModeBanners();

    if (state.user && state.token) {
      enterApp();
    } else {
      $('view-login').hidden = false;
      $('view-main').hidden = true;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
