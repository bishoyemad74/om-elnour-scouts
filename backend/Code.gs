/**
 * ============================================================
 *  كشافة أم النور - الخلفية الآمنة (Google Apps Script Backend)
 * ============================================================
 *  - بدون أي مفاتيح خاصة داخل تطبيق التلفون
 *  - كلمات سر مشفرة (SHA-256 + Salt) مع ترقية تلقائية للحسابات القديمة
 *  - حماية ضد التضارب (LockService) عند التسجيل من أكثر من موبايل
 *  - جلسات حية ومسودات حضور محفوظة في أوراق مساعدة (بدون حد 9KB)
 *  - توقيت القاهرة دائماً (Africa/Cairo)
 *  - صلاحيات موحّدة (يدعم "الأعضاء" و"الاعضاء" و"دليل الكشافة")
 * ============================================================
 */

const SPREADSHEET_ID = '1B4Ho5U0x0TDf36bu7KqxXnMZCnvAiVxzfLthX_ga94c';
const CAIRO_TZ = 'Africa/Cairo';
const SESSION_TTL_DAYS = 30;
const FIRST_MEMBER_CODE = 21820261;

const SHEETS = {
  USERS: 'المستخدمين',
  MEMBERS: 'الأعضاء',
  ATTENDANCE: 'الحضور',
  SCORES: 'التقييمات',
  LEADERBOARD: 'ترتيب الأعضاء',
  LIVE_SESSIONS: '_جلسات_حية',
  LIVE_DRAFTS: '_مسودة_حضور',
  TOKENS: '_جلسات_دخول',
};

const HEADERS = {
  USERS: ['اسم المستخدم', 'كلمة السر', 'الصلاحية', 'القوائم المتاحة'],
  MEMBERS: [
    'كود العضو',
    'اسم الكشاف',
    'الفريق',
    'رقم التليفون',
    'النوع',
    'تاريخ الميلاد',
    'المرحلة الدراسية',
    'الفرقة',
    'تاريخ الانضمام',
  ],
  ATTENDANCE: [
    'التاريخ',
    'كود العضو',
    'اسم الكشاف',
    'الفريق',
    'حالة الحضور',
    'وقت التسجيل',
    'درجة الحضور',
  ],
  SCORES: [
    'تاريخ التقييم',
    'كود العضو',
    'اسم الكشاف',
    'الفريق',
    'نوع التقييم',
    'الدرجة (من 10)',
    'ملاحظات',
  ],
  LEADERBOARD: [
    'الترتيب',
    'كود العضو',
    'اسم الكشاف',
    'الفريق',
    'نقاط الحضور',
    'نقاط التقييمات',
    'المجموع الكلي',
  ],
  LIVE_SESSIONS: ['teamKey', 'team', 'user', 'startTime', 'startTs'],
  LIVE_DRAFTS: ['teamKey', 'code', 'name', 'origTeam', 'time', 'score', 'user'],
  TOKENS: ['tokenHash', 'username', 'expiresAt'],
};

const TEAM_MAP = {
  'الفريق الأول': 'team_1',
  'الفريق الثاني': 'team_2',
};

/* ---------------- HTTP Entry Points ---------------- */

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'ping';
  if (action === 'ping') {
    return jsonResponse({
      ok: true,
      app: 'كشافة أم النور',
      version: '2.0.0',
      serverTime: formatCairoDateTime(new Date()),
      spreadsheetId: SPREADSHEET_ID,
    });
  }
  return jsonResponse({ ok: false, error: 'استخدم POST للعمليات.' });
}

function doPost(e) {
  let payload;
  try {
    const raw = (e && e.postData && e.postData.contents) || '{}';
    payload = JSON.parse(raw);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'صيغة البيانات غير صالحة.' });
  }

  const action = String(payload.action || '').trim();
  const lock = LockService.getScriptLock();
  const needsLock = [
    'login',
    'logout',
    'changePassword',
    'startSession',
    'addDraftScan',
    'removeDraftScan',
    'closeSession',
    'addEvaluation',
    'addMember',
    'updateMember',
    'syncLeaderboard',
    'addUser',
    'updateUser',
    'deleteUser',
    'syncBatch',
  ].includes(action);

  let lockAcquired = false;
  try {
    if (needsLock) {
      lockAcquired = lock.tryLock(20000);
      if (!lockAcquired) {
        return jsonResponse({
          ok: false,
          error: 'النظام مشغول بطلب آخر، حاول مرة أخرى بعد ثوانٍ.',
        });
      }
    }

    switch (action) {
      case 'ping':
        return jsonResponse({
          ok: true,
          app: 'كشافة أم النور',
          version: '2.0.0',
          serverTime: formatCairoDateTime(new Date()),
        });

      case 'login':
        return jsonResponse(handleLogin(payload));

      case 'logout':
        return jsonResponse(handleLogout(payload));

      case 'changePassword':
        return jsonResponse(handleChangePassword(payload));

      case 'bootstrap':
        return jsonResponse(handleBootstrap(payload));

      case 'startSession':
        return jsonResponse(handleStartSession(payload));

      case 'addDraftScan':
        return jsonResponse(handleAddDraftScan(payload));

      case 'removeDraftScan':
        return jsonResponse(handleRemoveDraftScan(payload));

      case 'closeSession':
        return jsonResponse(handleCloseSession(payload));

      case 'addEvaluation':
        return jsonResponse(handleAddEvaluation(payload));

      case 'addMember':
        return jsonResponse(handleAddMember(payload));

      case 'updateMember':
        return jsonResponse(handleUpdateMember(payload));

      case 'syncLeaderboard':
        return jsonResponse(handleSyncLeaderboard(payload));

      case 'addUser':
        return jsonResponse(handleAddUser(payload));

      case 'updateUser':
        return jsonResponse(handleUpdateUser(payload));

      case 'deleteUser':
        return jsonResponse(handleDeleteUser(payload));

      case 'syncBatch':
        return jsonResponse(handleSyncBatch(payload));

      default:
        return jsonResponse({ ok: false, error: 'عملية غير معروفة: ' + action });
    }
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: (err && err.message) || 'حدث خطأ غير متوقع في الخادم.',
    });
  } finally {
    if (lockAcquired) {
      try {
        lock.releaseLock();
      } catch (_) {}
    }
  }
}

/* ---------------- Helpers ---------------- */

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function getSpreadsheet() {
  try {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
  } catch (_) {}
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function getOrCreateSheet(name, headers, hide) {
  const ss = getSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (headers && headers.length) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    }
    if (hide) {
      try {
        sheet.hideSheet();
      } catch (_) {}
    }
  } else if (headers && headers.length && sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

function readSheetObjects(name, defaultHeaders) {
  const sheet = getOrCreateSheet(name, defaultHeaders, name.startsWith('_'));
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) {
    return { sheet, headers: defaultHeaders || [], rows: [] };
  }
  const values = sheet.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  const headers = values[0].map((h) => String(h).trim());
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const rowArr = values[i];
    const hasData = rowArr.some((cell) => String(cell).trim() !== '');
    if (!hasData) continue;
    const obj = { _rowIndex: i + 1 };
    headers.forEach((h, idx) => {
      obj[h] = String(rowArr[idx] ?? '').trim();
    });
    rows.push(obj);
  }
  return { sheet, headers, rows };
}

function findColIndex(headers, candidates) {
  const normalized = headers.map((h) => String(h).trim());
  for (const c of candidates) {
    const idx = normalized.indexOf(c);
    if (idx !== -1) return idx;
  }
  return -1;
}

function asTextCell(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  // Preserve leading zeros & prevent formula injection in Sheets
  if (/^[=+\-@\t\r]/.test(s) || /^0\d+$/.test(s)) {
    return "'" + s;
  }
  return s;
}

function formatCairoDate(d) {
  return Utilities.formatDate(d || new Date(), CAIRO_TZ, 'yyyy-MM-dd');
}

function formatCairoTime(d) {
  return Utilities.formatDate(d || new Date(), CAIRO_TZ, 'HH:mm:ss');
}

function formatCairoDateTime(d) {
  return Utilities.formatDate(d || new Date(), CAIRO_TZ, 'yyyy-MM-dd HH:mm');
}

/* ---------------- Security & Passwords ---------------- */

function sha256Hex(input) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(input),
    Utilities.Charset.UTF_8
  );
  return bytes
    .map((b) => {
      const v = b < 0 ? b + 256 : b;
      return ('0' + v.toString(16)).slice(-2);
    })
    .join('');
}

function hashPassword(plainPassword) {
  const salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  const digest = sha256Hex(salt + ':' + String(plainPassword));
  return 'sha256$' + salt + '$' + digest;
}

function verifyPassword(plainPassword, storedValue) {
  const stored = String(storedValue || '').trim();
  if (!stored) return { valid: false, needsUpgrade: false };
  if (stored.startsWith('sha256$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return { valid: false, needsUpgrade: false };
    const salt = parts[1];
    const expected = parts[2];
    const actual = sha256Hex(salt + ':' + String(plainPassword));
    return { valid: constantTimeEqual(actual, expected), needsUpgrade: false };
  }
  // Legacy plaintext compatibility: upgrade automatically upon valid login
  const valid = constantTimeEqual(String(plainPassword).trim(), stored);
  return { valid, needsUpgrade: valid };
}

function constantTimeEqual(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

/* ---------------- Permissions ---------------- */

function parsePermissions(role, rawPerms) {
  const r = String(role || '').trim();
  if (r === 'آدمن') {
    return {
      attendance: true,
      evaluations: true,
      leaderboard: true,
      directory: true,
      sheet: true,
      accounts: true,
    };
  }
  const text = String(rawPerms || '');
  return {
    attendance: text.includes('تسجيل الحضور') || text.includes('attendance'),
    evaluations: text.includes('التقييمات') || text.includes('evaluations'),
    leaderboard: text.includes('لوحة الصدارة') || text.includes('leaderboard'),
    // Backwards-compatible fix for "الاعضاء" vs "الأعضاء" vs "دليل الكشافة"
    directory:
      text.includes('الأعضاء') ||
      text.includes('الاعضاء') ||
      text.includes('دليل الكشافة') ||
      text.includes('directory'),
    sheet: text.includes('الشيت السحابي') || text.includes('sheet'),
    accounts: false,
  };
}

function permsObjectToArabicList(perms) {
  const list = [];
  if (perms.attendance) list.push('تسجيل الحضور');
  if (perms.evaluations) list.push('التقييمات');
  if (perms.leaderboard) list.push('لوحة الصدارة');
  if (perms.directory) list.push('الأعضاء');
  if (perms.sheet) list.push('الشيت السحابي');
  return list;
}

/* ---------------- Session Tokens ---------------- */

function createAuthToken(username) {
  const rawToken =
    Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '');
  const tokenHash = sha256Hex(rawToken);
  const expiresAt = Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
  const sheet = getOrCreateSheet(SHEETS.TOKENS, HEADERS.TOKENS, true);

  // Prune expired tokens occasionally
  pruneExpiredTokens(sheet);
  sheet.appendRow([tokenHash, String(username).trim(), String(expiresAt)]);
  return { token: rawToken, expiresAt };
}

function pruneExpiredTokens(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  const data = sheet.getRange(2, 1, lastRow - 1, 3).getDisplayValues();
  const now = Date.now();
  const keep = data.filter((r) => Number(r[2]) > now);
  if (keep.length !== data.length) {
    sheet.getRange(2, 1, lastRow - 1, 3).clearContent();
    if (keep.length > 0) {
      sheet.getRange(2, 1, keep.length, 3).setValues(keep);
    }
  }
}

function requireAuth(payload, requiredPerm) {
  const token = String(payload.token || '').trim();
  if (!token) {
    throw new Error('انتهت جلسة الدخول، يرجى تسجيل الدخول مجدداً.');
  }
  const tokenHash = sha256Hex(token);
  const tokensData = readSheetObjects(SHEETS.TOKENS, HEADERS.TOKENS);
  const now = Date.now();
  const found = tokensData.rows.find(
    (r) => r.tokenHash === tokenHash && Number(r.expiresAt) > now
  );
  if (!found) {
    throw new Error('جلسة الدخول غير صالحة أو منتهية، سجل الدخول مرة أخرى.');
  }

  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  const userRow = usersData.rows.find(
    (u) => String(u['اسم المستخدم']).trim() === String(found.username).trim()
  );
  if (!userRow) {
    throw new Error('الحساب لم يعد موجوداً.');
  }

  const role = String(userRow['الصلاحية'] || 'عضو').trim();
  const perms = parsePermissions(role, userRow['القوائم المتاحة']);

  if (requiredPerm && !perms[requiredPerm]) {
    throw new Error('ليست لديك صلاحية لتنفيذ هذه العملية.');
  }

  return {
    username: String(userRow['اسم المستخدم']).trim(),
    role,
    permissions: perms,
    tokenHash,
  };
}

/* ---------------- Auth Handlers ---------------- */

function handleLogin(payload) {
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '');
  if (!username || !password) {
    return { ok: false, error: 'يرجى إدخال اسم المستخدم وكلمة السر.' };
  }

  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  if (usersData.rows.length === 0) {
    return {
      ok: false,
      error: 'ورقة المستخدمين فارغة. أضف حساب آدمن أولاً في Google Sheets.',
    };
  }

  const userCol = findColIndex(usersData.headers, ['اسم المستخدم']);
  const passCol = findColIndex(usersData.headers, ['كلمة السر']);
  if (userCol === -1 || passCol === -1) {
    return {
      ok: false,
      error: 'أعمدة ورقة المستخدمين غير مكتملة (اسم المستخدم، كلمة السر).',
    };
  }

  const match = usersData.rows.find(
    (r) => String(r['اسم المستخدم']).trim() === username
  );
  if (!match) {
    return { ok: false, error: 'اسم المستخدم أو كلمة السر غير صحيحة.' };
  }

  const check = verifyPassword(password, match['كلمة السر']);
  if (!check.valid) {
    return { ok: false, error: 'اسم المستخدم أو كلمة السر غير صحيحة.' };
  }

  // Automatic seamless upgrade from plaintext to salted SHA-256
  if (check.needsUpgrade) {
    const hashed = hashPassword(password);
    usersData.sheet.getRange(match._rowIndex, passCol + 1).setValue(hashed);
  }

  const role = String(match['الصلاحية'] || 'عضو').trim();
  const perms = parsePermissions(role, match['القوائم المتاحة']);
  const { token, expiresAt } = createAuthToken(username);

  return {
    ok: true,
    token,
    expiresAt,
    user: {
      username,
      role,
      permissions: perms,
    },
  };
}

function handleLogout(payload) {
  const token = String(payload.token || '').trim();
  if (!token) return { ok: true };
  const tokenHash = sha256Hex(token);
  const tokensData = readSheetObjects(SHEETS.TOKENS, HEADERS.TOKENS);
  const match = tokensData.rows.find((r) => r.tokenHash === tokenHash);
  if (match) {
    tokensData.sheet.deleteRow(match._rowIndex);
  }
  return { ok: true };
}

function handleChangePassword(payload) {
  const auth = requireAuth(payload);
  const oldPassword = String(payload.oldPassword || '');
  const newPassword = String(payload.newPassword || '');
  if (!oldPassword || !newPassword) {
    return { ok: false, error: 'يرجى إدخال كلمة السر الحالية والجديدة.' };
  }
  if (newPassword.length < 4) {
    return { ok: false, error: 'كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل.' };
  }

  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  const passCol = findColIndex(usersData.headers, ['كلمة السر']);
  const match = usersData.rows.find(
    (r) => String(r['اسم المستخدم']).trim() === auth.username
  );
  if (!match || passCol === -1) {
    return { ok: false, error: 'تعذر العثور على الحساب.' };
  }

  const check = verifyPassword(oldPassword, match['كلمة السر']);
  if (!check.valid) {
    return { ok: false, error: 'كلمة السر الحالية غير صحيحة.' };
  }

  usersData.sheet
    .getRange(match._rowIndex, passCol + 1)
    .setValue(hashPassword(newPassword));
  return { ok: true, message: 'تم تحديث كلمة السر وتشفيرها بنجاح.' };
}

/* ---------------- Data Serialization ---------------- */

function normalizeMember(row) {
  return {
    code: String(row['كود العضو'] || '').trim(),
    name: String(row['اسم الكشاف'] || row['الاسم'] || '').trim(),
    team: String(row['الفريق'] || 'الفريق الأول').trim() || 'الفريق الأول',
    phone: String(row['رقم التليفون'] || '').trim(),
    gender: String(row['النوع'] || 'ذكر').trim() || 'ذكر',
    birthDate: String(row['تاريخ الميلاد'] || '').trim(),
    stage: String(row['المرحلة الدراسية'] || '').trim(),
    dept: String(row['الفرقة'] || 'كشاف').trim() || 'كشاف',
    joinDate: String(row['تاريخ الانضمام'] || '').trim(),
  };
}

function normalizeAttendance(row) {
  const scoreRaw =
    row['درجة الحضور'] !== undefined ? row['درجة الحضور'] : row['الدرجة'];
  const scoreNum = parseFloat(String(scoreRaw || '0'));
  return {
    date: String(row['التاريخ'] || '').trim(),
    code: String(row['كود العضو'] || '').trim(),
    name: String(row['اسم الكشاف'] || '').trim(),
    team: String(row['الفريق'] || '').trim(),
    status: String(row['حالة الحضور'] || '').trim(),
    time: String(row['وقت التسجيل'] || '').trim(),
    score: isNaN(scoreNum) ? 0 : scoreNum,
  };
}

function normalizeScore(row) {
  const scoreColKey =
    Object.keys(row).find(
      (k) => k.includes('الدرجة') || k.includes('درجة') || k.includes('Score')
    ) || 'الدرجة (من 10)';
  const scoreNum = parseFloat(String(row[scoreColKey] || '0'));
  return {
    date: String(row['تاريخ التقييم'] || '').trim(),
    code: String(row['كود العضو'] || '').trim(),
    name: String(row['اسم الكشاف'] || '').trim(),
    team: String(row['الفريق'] || '').trim(),
    type: String(row['نوع التقييم'] || '').trim(),
    score: isNaN(scoreNum) ? 0 : scoreNum,
    notes: String(row['ملاحظات'] || '').trim(),
  };
}

function getLiveSessionsAndDrafts() {
  const sessData = readSheetObjects(SHEETS.LIVE_SESSIONS, HEADERS.LIVE_SESSIONS);
  const draftData = readSheetObjects(SHEETS.LIVE_DRAFTS, HEADERS.LIVE_DRAFTS);

  const sessions = {};
  sessData.rows.forEach((r) => {
    sessions[r.teamKey] = {
      teamKey: r.teamKey,
      team: r.team,
      user: r.user,
      startTime: r.startTime,
      startTs: Number(r.startTs) || Date.now(),
    };
  });

  const drafts = { team_1: {}, team_2: {} };
  draftData.rows.forEach((r) => {
    if (!drafts[r.teamKey]) drafts[r.teamKey] = {};
    drafts[r.teamKey][String(r.code).trim()] = {
      code: String(r.code).trim(),
      name: r.name,
      origTeam: r.origTeam,
      time: r.time,
      score: Number(r.score) || 0,
      user: r.user,
    };
  });

  return { sessions, drafts };
}

function handleBootstrap(payload) {
  const auth = requireAuth(payload);
  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const attData = readSheetObjects(SHEETS.ATTENDANCE, HEADERS.ATTENDANCE);
  const scoreData = readSheetObjects(SHEETS.SCORES, HEADERS.SCORES);
  const { sessions, drafts } = getLiveSessionsAndDrafts();

  const members = membersData.rows.map(normalizeMember);
  const attendance = attData.rows.map(normalizeAttendance);
  const scores = scoreData.rows.map(normalizeScore);

  let users = [];
  if (auth.permissions.accounts) {
    const uData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
    users = uData.rows.map((u) => {
      const role = String(u['الصلاحية'] || 'عضو').trim();
      const perms = parsePermissions(role, u['القوائم المتاحة']);
      return {
        username: String(u['اسم المستخدم'] || '').trim(),
        role,
        permissions: perms,
        permsLabel: permsObjectToArabicList(perms).join('، '),
        isHashed: String(u['كلمة السر'] || '').startsWith('sha256$'),
      };
    });
  }

  return {
    ok: true,
    serverTime: formatCairoDateTime(new Date()),
    serverTs: Date.now(),
    spreadsheetUrl:
      'https://docs.google.com/spreadsheets/d/' + SPREADSHEET_ID + '/edit',
    user: {
      username: auth.username,
      role: auth.role,
      permissions: auth.permissions,
    },
    members,
    attendance,
    scores,
    sessions,
    drafts,
    users,
  };
}

/* ---------------- Attendance Session Handlers ---------------- */

function getTeamKey(teamName) {
  const key = TEAM_MAP[String(teamName || '').trim()];
  if (!key) throw new Error('اسم الفريق غير صحيح.');
  return key;
}

function calcAttendanceScore(startTsMs, nowMs) {
  const elapsedMin = Math.max(0, Math.floor((nowMs - startTsMs) / 60000));
  return Math.max(0, Math.round((10 - Math.floor(elapsedMin / 5)) * 10) / 10);
}

function handleStartSession(payload) {
  const auth = requireAuth(payload, 'attendance');
  const team = String(payload.team || '').trim();
  const teamKey = getTeamKey(team);
  const sessData = readSheetObjects(SHEETS.LIVE_SESSIONS, HEADERS.LIVE_SESSIONS);
  const existing = sessData.rows.find((r) => r.teamKey === teamKey);

  if (existing) {
    return {
      ok: false,
      error:
        'توجد جلسة مفتوحة بالفعل لـ (' +
        team +
        ') فتحها القائد (' +
        existing.user +
        ') في ' +
        existing.startTime,
    };
  }

  const nowMs = payload.startTs ? Number(payload.startTs) : Date.now();
  const startTime = formatCairoDateTime(new Date(nowMs));
  sessData.sheet.appendRow([
    teamKey,
    team,
    auth.username,
    startTime,
    String(nowMs),
  ]);

  return {
    ok: true,
    session: {
      teamKey,
      team,
      user: auth.username,
      startTime,
      startTs: nowMs,
    },
  };
}

function handleAddDraftScan(payload) {
  const auth = requireAuth(payload, 'attendance');
  const team = String(payload.team || '').trim();
  const teamKey = getTeamKey(team);
  const code = String(payload.code || '').trim();
  if (!code) return { ok: false, error: 'كود العضو فارغ.' };

  const sessData = readSheetObjects(SHEETS.LIVE_SESSIONS, HEADERS.LIVE_SESSIONS);
  const active = sessData.rows.find((r) => r.teamKey === teamKey);
  if (!active) {
    return { ok: false, error: 'لا توجد جلسة نشطة لهذا الفريق حالياً.' };
  }

  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const memberRow = membersData.rows.find(
    (r) => String(r['كود العضو']).trim() === code
  );
  if (!memberRow) {
    return { ok: false, error: 'الكود (' + code + ') غير مسجل في الأعضاء.' };
  }

  const draftData = readSheetObjects(SHEETS.LIVE_DRAFTS, HEADERS.LIVE_DRAFTS);
  const dup = draftData.rows.find(
    (r) => r.teamKey === teamKey && String(r.code).trim() === code
  );
  if (dup) {
    return {
      ok: true,
      duplicate: true,
      message: 'الكشاف ' + dup.name + ' مسجل بالفعل في هذه الجلسة.',
      scan: {
        code: String(dup.code).trim(),
        name: dup.name,
        origTeam: dup.origTeam,
        time: dup.time,
        score: Number(dup.score) || 0,
        user: dup.user,
      },
    };
  }

  const m = normalizeMember(memberRow);
  const scanMs = payload.timestamp ? Number(payload.timestamp) : Date.now();
  const timeStr = payload.timeStr || formatCairoTime(new Date(scanMs));
  const score =
    payload.score !== undefined && !isNaN(Number(payload.score))
      ? Number(payload.score)
      : calcAttendanceScore(Number(active.startTs) || scanMs, scanMs);

  draftData.sheet.appendRow([
    teamKey,
    asTextCell(m.code),
    m.name,
    m.team,
    timeStr,
    score,
    auth.username,
  ]);

  return {
    ok: true,
    duplicate: false,
    scan: {
      code: m.code,
      name: m.name,
      origTeam: m.team,
      time: timeStr,
      score,
      user: auth.username,
    },
  };
}

function handleRemoveDraftScan(payload) {
  requireAuth(payload, 'attendance');
  const teamKey = getTeamKey(payload.team);
  const code = String(payload.code || '').trim();
  const draftData = readSheetObjects(SHEETS.LIVE_DRAFTS, HEADERS.LIVE_DRAFTS);
  const match = draftData.rows.find(
    (r) => r.teamKey === teamKey && String(r.code).trim() === code
  );
  if (match) {
    draftData.sheet.deleteRow(match._rowIndex);
  }
  return { ok: true };
}

function handleCloseSession(payload) {
  requireAuth(payload, 'attendance');
  const team = String(payload.team || '').trim();
  const teamKey = getTeamKey(team);

  const sessData = readSheetObjects(SHEETS.LIVE_SESSIONS, HEADERS.LIVE_SESSIONS);
  const active = sessData.rows.find((r) => r.teamKey === teamKey);
  if (!active) {
    return { ok: false, error: 'لا توجد جلسة نشطة لهذا الفريق حالياً.' };
  }

  const draftData = readSheetObjects(SHEETS.LIVE_DRAFTS, HEADERS.LIVE_DRAFTS);
  const teamDrafts = draftData.rows.filter((r) => r.teamKey === teamKey);

  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const allMembers = membersData.rows.map(normalizeMember);
  const membersByCode = {};
  allMembers.forEach((m) => {
    membersByCode[m.code] = m;
  });

  const today = formatCairoDate(new Date());
  const rowsToAppend = [];
  const addedRecords = [];
  const scannedSet = {};

  // Present members (including cross-team visitors)
  teamDrafts.forEach((d) => {
    const code = String(d.code).trim();
    scannedSet[code] = true;
    const found = membersByCode[code];
    const name = found ? found.name : d.name || 'غير معروف';
    const origTeam = found ? found.team : d.origTeam || team;
    const score = Number(d.score) || 0;
    const timeStr = d.time || '';

    rowsToAppend.push([
      today,
      asTextCell(code),
      name,
      origTeam,
      'حاضر',
      timeStr,
      score,
    ]);
    addedRecords.push({
      date: today,
      code,
      name,
      team: origTeam,
      status: 'حاضر',
      time: timeStr,
      score,
    });
  });

  // Absent members: ONLY members belonging to the session's team
  allMembers
    .filter((m) => m.team === team && !scannedSet[m.code])
    .forEach((m) => {
      rowsToAppend.push([
        today,
        asTextCell(m.code),
        m.name,
        team,
        'غائب',
        'تلقائي',
        0,
      ]);
      addedRecords.push({
        date: today,
        code: m.code,
        name: m.name,
        team,
        status: 'غائب',
        time: 'تلقائي',
        score: 0,
      });
    });

  if (rowsToAppend.length > 0) {
    const attSheet = getOrCreateSheet(
      SHEETS.ATTENDANCE,
      HEADERS.ATTENDANCE,
      false
    );
    const startRow = attSheet.getLastRow() + 1;
    attSheet
      .getRange(startRow, 1, rowsToAppend.length, rowsToAppend[0].length)
      .setValues(rowsToAppend);
  }

  // Delete drafts for this team (bottom-up to preserve row indexes)
  teamDrafts
    .map((d) => d._rowIndex)
    .sort((a, b) => b - a)
    .forEach((rIdx) => draftData.sheet.deleteRow(rIdx));

  // Delete active session row
  sessData.sheet.deleteRow(active._rowIndex);

  return {
    ok: true,
    team,
    presentCount: teamDrafts.length,
    absentCount: addedRecords.length - teamDrafts.length,
    addedRecords,
  };
}

/* ---------------- Evaluations Handler ---------------- */

function handleAddEvaluation(payload) {
  requireAuth(payload, 'evaluations');
  const code = String(payload.code || '').trim();
  const type = String(payload.type || '').trim();
  const score = Number(payload.score);
  const notes = String(payload.notes || '').trim();

  if (!code) return { ok: false, error: 'يرجى إدخال كود الكشاف.' };
  if (!type) return { ok: false, error: 'يرجى اختيار نوع التقييم.' };
  if (isNaN(score) || score < 0 || score > 10) {
    return { ok: false, error: 'الدرجة يجب أن تكون بين 0 و 10.' };
  }

  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const memberRow = membersData.rows.find(
    (r) => String(r['كود العضو']).trim() === code
  );
  if (!memberRow) {
    return { ok: false, error: 'الكود المدخل غير موجود في الأعضاء.' };
  }

  const m = normalizeMember(memberRow);
  const team = String(payload.team || m.team || 'الفريق الأول').trim();
  const dateStr = payload.date || formatCairoDate(new Date());

  const sheet = getOrCreateSheet(SHEETS.SCORES, HEADERS.SCORES, false);
  sheet.appendRow([
    dateStr,
    asTextCell(m.code),
    m.name,
    team,
    type,
    score,
    notes,
  ]);

  return {
    ok: true,
    evaluation: {
      date: dateStr,
      code: m.code,
      name: m.name,
      team,
      type,
      score,
      notes,
    },
  };
}

/* ---------------- Members Handlers ---------------- */

function handleAddMember(payload) {
  requireAuth(payload, 'directory');
  const rawName = String(payload.name || '').trim();
  const name = rawName.replace(/\s+/g, ' ');
  if (!name) return { ok: false, error: 'يرجى إدخال اسم الكشاف.' };

  const team = String(payload.team || 'الفريق الأول').trim();
  const phone = String(payload.phone || '').trim();
  const gender = String(payload.gender || 'ذكر').trim();
  const birthDate = String(payload.birthDate || '').trim();
  const stage = String(payload.stage || '').trim();
  const dept = String(payload.dept || 'كشاف').trim();
  const forceDuplicate = Boolean(payload.forceDuplicate);

  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);

  if (!forceDuplicate) {
    const dup = membersData.rows.find(
      (r) =>
        String(r['اسم الكشاف'] || '')
          .replace(/\s+/g, ' ')
          .trim() === name
    );
    if (dup) {
      return {
        ok: false,
        duplicateName: true,
        error: 'يوجد عضو بنفس الاسم بالفعل (كود: ' + dup['كود العضو'] + ').',
      };
    }
  }

  let maxCode = FIRST_MEMBER_CODE - 1;
  membersData.rows.forEach((r) => {
    const num = parseInt(String(r['كود العضو'] || '').replace(/\D/g, ''), 10);
    if (!isNaN(num) && num > maxCode) maxCode = num;
  });
  const newCode = String(maxCode + 1);
  const joinDate = formatCairoDate(new Date());

  // Always write using exact unified header mapping if headers exist
  const headers = membersData.headers.length
    ? membersData.headers
    : HEADERS.MEMBERS;
  const rowMap = {
    'كود العضو': asTextCell(newCode),
    'اسم الكشاف': name,
    'الفريق': team,
    'رقم التليفون': asTextCell(phone),
    'النوع': gender,
    'تاريخ الميلاد': birthDate,
    'المرحلة الدراسية': stage,
    'الفرقة': dept,
    'تاريخ الانضمام': joinDate,
  };

  // Ensure missing columns exist
  const sheet = membersData.sheet;
  HEADERS.MEMBERS.forEach((h) => {
    if (!headers.includes(h)) {
      headers.push(h);
      sheet.getRange(1, headers.length).setValue(h);
    }
  });

  const rowValues = headers.map((h) => (rowMap[h] !== undefined ? rowMap[h] : ''));
  sheet.appendRow(rowValues);

  return {
    ok: true,
    member: {
      code: newCode,
      name,
      team,
      phone,
      gender,
      birthDate,
      stage,
      dept,
      joinDate,
    },
  };
}

function handleUpdateMember(payload) {
  requireAuth(payload, 'directory');
  const code = String(payload.code || '').trim();
  if (!code) return { ok: false, error: 'كود العضو مطلوب.' };

  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const target = membersData.rows.find(
    (r) => String(r['كود العضو']).trim() === code
  );
  if (!target) {
    return { ok: false, error: 'لم يتم العثور على العضو.' };
  }

  const headers = membersData.headers;
  const updates = {
    'اسم الكشاف': String(payload.name || target['اسم الكشاف'])
      .replace(/\s+/g, ' ')
      .trim(),
    'الفريق': String(payload.team || target['الفريق']).trim(),
    'رقم التليفون': asTextCell(
      payload.phone !== undefined ? payload.phone : target['رقم التليفون']
    ),
    'النوع': String(payload.gender || target['النوع']).trim(),
    'تاريخ الميلاد': String(
      payload.birthDate !== undefined
        ? payload.birthDate
        : target['تاريخ الميلاد']
    ).trim(),
    'المرحلة الدراسية': String(
      payload.stage || target['المرحلة الدراسية']
    ).trim(),
    'الفرقة': String(payload.dept || target['الفرقة']).trim(),
  };

  Object.keys(updates).forEach((colName) => {
    const idx = headers.indexOf(colName);
    if (idx !== -1) {
      membersData.sheet.getRange(target._rowIndex, idx + 1).setValue(updates[colName]);
    }
  });

  return {
    ok: true,
    member: {
      code,
      name: updates['اسم الكشاف'],
      team: updates['الفريق'],
      phone: String(
        payload.phone !== undefined ? payload.phone : target['رقم التليفون']
      ).trim(),
      gender: updates['النوع'],
      birthDate: updates['تاريخ الميلاد'],
      stage: updates['المرحلة الدراسية'],
      dept: updates['الفرقة'],
      joinDate: target['تاريخ الانضمام'] || '',
    },
  };
}

/* ---------------- Leaderboard Handler ---------------- */

function handleSyncLeaderboard(payload) {
  requireAuth(payload, 'leaderboard');
  const membersData = readSheetObjects(SHEETS.MEMBERS, HEADERS.MEMBERS);
  const attData = readSheetObjects(SHEETS.ATTENDANCE, HEADERS.ATTENDANCE);
  const scoreData = readSheetObjects(SHEETS.SCORES, HEADERS.SCORES);

  const members = membersData.rows.map(normalizeMember);
  const attMap = {};
  attData.rows.map(normalizeAttendance).forEach((a) => {
    attMap[a.code] = (attMap[a.code] || 0) + (Number(a.score) || 0);
  });

  const scMap = {};
  scoreData.rows.map(normalizeScore).forEach((s) => {
    scMap[s.code] = (scMap[s.code] || 0) + (Number(s.score) || 0);
  });

  const ranked = members
    .map((m) => {
      const attPts = Math.round((attMap[m.code] || 0) * 100) / 100;
      const evalPts = Math.round((scMap[m.code] || 0) * 100) / 100;
      return {
        code: m.code,
        name: m.name,
        team: m.team,
        attPts,
        evalPts,
        total: Math.round((attPts + evalPts) * 100) / 100,
      };
    })
    .sort((a, b) => b.total - a.total);

  const sheet = getOrCreateSheet(
    SHEETS.LEADERBOARD,
    HEADERS.LEADERBOARD,
    false
  );
  sheet.clearContents();
  const rows = [HEADERS.LEADERBOARD];
  ranked.forEach((item, idx) => {
    rows.push([
      idx + 1,
      asTextCell(item.code),
      item.name,
      item.team,
      item.attPts,
      item.evalPts,
      item.total,
    ]);
  });
  sheet.getRange(1, 1, rows.length, HEADERS.LEADERBOARD.length).setValues(rows);

  return { ok: true, count: ranked.length };
}

/* ---------------- Accounts (Admin Only) ---------------- */

function handleAddUser(payload) {
  requireAuth(payload, 'accounts');
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '');
  const role = String(payload.role || 'كابتن').trim();
  const permsList = Array.isArray(payload.permissions)
    ? payload.permissions
    : ['لوحة الصدارة'];

  if (!username || !password) {
    return { ok: false, error: 'يرجى إدخال اسم المستخدم وكلمة السر.' };
  }
  if (password.length < 4) {
    return { ok: false, error: 'كلمة السر يجب أن تكون 4 أحرف على الأقل.' };
  }

  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  const dup = usersData.rows.find(
    (u) => String(u['اسم المستخدم']).trim() === username
  );
  if (dup) {
    return { ok: false, error: 'اسم المستخدم موجود بالفعل!' };
  }

  const permsStr =
    role === 'آدمن'
      ? 'تسجيل الحضور, التقييمات, لوحة الصدارة, الأعضاء, الشيت السحابي'
      : role === 'عضو'
      ? 'لوحة الصدارة'
      : permsList.join(', ');

  usersData.sheet.appendRow([
    asTextCell(username),
    hashPassword(password),
    role,
    permsStr,
  ]);

  const parsedPerms = parsePermissions(role, permsStr);
  return {
    ok: true,
    user: {
      username,
      role,
      permissions: parsedPerms,
      permsLabel: permsObjectToArabicList(parsedPerms).join('، '),
      isHashed: true,
    },
  };
}

function handleUpdateUser(payload) {
  requireAuth(payload, 'accounts');
  const username = String(payload.username || '').trim();
  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  const target = usersData.rows.find(
    (u) => String(u['اسم المستخدم']).trim() === username
  );
  if (!target) {
    return { ok: false, error: 'الحساب غير موجود.' };
  }

  const headers = usersData.headers;
  const roleIdx = headers.indexOf('الصلاحية');
  const permsIdx = headers.indexOf('القوائم المتاحة');
  const passIdx = headers.indexOf('كلمة السر');

  const role = String(payload.role || target['الصلاحية']).trim();
  if (roleIdx !== -1) {
    usersData.sheet.getRange(target._rowIndex, roleIdx + 1).setValue(role);
  }
  if (Array.isArray(payload.permissions) && permsIdx !== -1) {
    const permsStr =
      role === 'آدمن'
        ? 'تسجيل الحضور, التقييمات, لوحة الصدارة, الأعضاء, الشيت السحابي'
        : payload.permissions.join(', ');
    usersData.sheet.getRange(target._rowIndex, permsIdx + 1).setValue(permsStr);
  }
  if (payload.newPassword && String(payload.newPassword).length >= 4 && passIdx !== -1) {
    usersData.sheet
      .getRange(target._rowIndex, passIdx + 1)
      .setValue(hashPassword(payload.newPassword));
  }

  return { ok: true };
}

function handleDeleteUser(payload) {
  const auth = requireAuth(payload, 'accounts');
  const username = String(payload.username || '').trim();
  if (username === auth.username) {
    return { ok: false, error: 'لا يمكنك حذف حسابك الحالي.' };
  }
  const usersData = readSheetObjects(SHEETS.USERS, HEADERS.USERS);
  const target = usersData.rows.find(
    (u) => String(u['اسم المستخدم']).trim() === username
  );
  if (!target) {
    return { ok: false, error: 'الحساب غير موجود.' };
  }
  usersData.sheet.deleteRow(target._rowIndex);
  return { ok: true };
}

/* ---------------- Offline Queue Batch Sync ---------------- */

function handleSyncBatch(payload) {
  requireAuth(payload);
  const items = Array.isArray(payload.items) ? payload.items : [];
  const results = [];
  for (const item of items) {
    try {
      const merged = Object.assign({}, item.payload, { token: payload.token });
      let res = { ok: false, error: 'عملية غير مدعومة' };
      if (item.action === 'addDraftScan') res = handleAddDraftScan(merged);
      else if (item.action === 'addEvaluation') res = handleAddEvaluation(merged);
      else if (item.action === 'addMember') res = handleAddMember(merged);
      results.push({ id: item.id, ok: Boolean(res.ok), res });
    } catch (e) {
      results.push({ id: item.id, ok: false, error: e.message });
    }
  }
  return { ok: true, results };
}
