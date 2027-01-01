const crypto = require('crypto');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const MAX_LOOKUP_ATTEMPTS = 3;
const LOOKUP_LOCK_DURATION_MS = 15 * 60 * 1000;
const memoryLookupRateLimits = new Map();

function ok(body) {
  return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(body) };
}
function err(code, message, extra) {
  const payload = Object.assign({ success: false, error: message }, extra || {});
  return { statusCode: code, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

function getClientIp(event) {
  const h = (event && event.headers) || {};
  const forwarded = h['x-nf-client-connection-ip'] || h['x-forwarded-for'] || h['X-Forwarded-For'] || '';
  return String(forwarded).split(',')[0].trim() || 'unknown-ip';
}

function formatRemainingLockText(remainingMs) {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins > 0 && secs > 0) return `${mins} 分 ${secs} 秒`;
  if (mins > 0) return `${mins} 分鐘`;
  return `${secs} 秒`;
}

async function sbLookupRateRequest(path, options = {}) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return null;

  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error(typeof data === 'string' ? data : (data?.message || `Supabase error (${res.status})`));
  }
  return data;
}

async function checkLookupRateLimit(rateKey) {
  const nowMs = Date.now();
  try {
    const rows = await sbLookupRateRequest(`auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}&limit=1`);
    const rec = Array.isArray(rows) ? rows[0] : null;
    if (rec && rec.locked_until) {
      const lockMs = Date.parse(rec.locked_until);
      if (Number.isFinite(lockMs) && lockMs > nowMs) {
        return {
          locked: true,
          remainingMs: lockMs - nowMs,
          failCount: Number(rec.fail_count) || MAX_LOOKUP_ATTEMPTS
        };
      }
      // 鎖定期已過，歸零失敗次數避免第 1 次輸錯即刻再鎖
      await clearLookupRateLimit(rateKey);
      return { locked: false, remainingMs: 0, failCount: 0 };
    }
    return { locked: false, remainingMs: 0, failCount: rec ? Number(rec.fail_count) || 0 : 0 };
  } catch {
    const mem = memoryLookupRateLimits.get(rateKey);
    if (mem && mem.lockedUntil) {
      if (mem.lockedUntil > nowMs) {
        return {
          locked: true,
          remainingMs: mem.lockedUntil - nowMs,
          failCount: mem.failCount || MAX_LOOKUP_ATTEMPTS
        };
      }
      memoryLookupRateLimits.delete(rateKey);
      return { locked: false, remainingMs: 0, failCount: 0 };
    }
    return { locked: false, remainingMs: 0, failCount: mem ? mem.failCount || 0 : 0 };
  }
}

async function recordLookupFailure(rateKey) {
  const nowMs = Date.now();
  const current = await checkLookupRateLimit(rateKey);
  const nextCount = (current.locked ? MAX_LOOKUP_ATTEMPTS : current.failCount) + 1;
  const shouldLock = nextCount >= MAX_LOOKUP_ATTEMPTS;
  const lockedUntilIso = shouldLock ? new Date(nowMs + LOOKUP_LOCK_DURATION_MS).toISOString() : null;

  memoryLookupRateLimits.set(rateKey, {
    failCount: nextCount,
    lockedUntil: shouldLock ? nowMs + LOOKUP_LOCK_DURATION_MS : 0
  });

  try {
    await sbLookupRateRequest('auth_rate_limits?on_conflict=rate_key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify([{
        rate_key: rateKey,
        fail_count: nextCount,
        locked_until: lockedUntilIso,
        updated_at: new Date(nowMs).toISOString()
      }])
    });
  } catch {}

  return {
    locked: shouldLock,
    remainingAttempts: Math.max(0, MAX_LOOKUP_ATTEMPTS - nextCount),
    remainingMs: shouldLock ? LOOKUP_LOCK_DURATION_MS : 0
  };
}

async function clearLookupRateLimit(rateKey) {
  memoryLookupRateLimits.delete(rateKey);
  try {
    await sbLookupRateRequest(`auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}`, { method: 'DELETE' });
  } catch {}
}

function extractFourDigitPinFromProfile(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const candidates = [
    profile.login_pin,
    profile.loginPin,
    profile.pin,
    profile.passcode,
    profile.password
  ];
  for (const c of candidates) {
    if (c === undefined || c === null || String(c).trim() === '') continue;
    const digits = String(c).replace(/\D/g, '');
    if (/^\d{4}$/.test(digits)) return digits;
  }
  return '';
}

let _cachedAdminProfiles = null;
let _cachedAdminProfilesAtMs = 0;
const ADMIN_PROFILES_CACHE_TTL_MS = 5 * 60 * 1000;

async function findAdminByPersonalPin(pin4) {
  const cleanPin = String(pin4 || '').replace(/\D/g, '');
  if (!/^\d{4}$/.test(cleanPin)) return null;
  try {
    const nowMs = Date.now();
    let list = _cachedAdminProfiles;
    if (!Array.isArray(list) || (nowMs - _cachedAdminProfilesAtMs) >= ADMIN_PROFILES_CACHE_TTL_MS) {
      const rows = await sbLookupRateRequest('profiles?is_active=eq.true&role=eq.admin&select=id,login_code,display_name,role,is_active,login_pin&limit=100');
      list = Array.isArray(rows) ? rows : [];
      _cachedAdminProfiles = list;
      _cachedAdminProfilesAtMs = nowMs;
    }
    const matched = list.find((p) => {
      if (!p || p.is_active === false) return false;
      if (String(p.role || '').toLowerCase() !== 'admin') return false;
      return extractFourDigitPinFromProfile(p) === cleanPin;
    });
    if (!matched) return null;
    return {
      id: matched.id || '',
      loginCode: matched.login_code || '',
      name: String(matched.display_name || matched.login_code || '管理員').trim()
    };
  } catch (e) {
    console.warn('[Lookup] 查詢管理員個人密碼失敗：', e && e.message ? e.message : e);
    return null;
  }
}

let _cachedGoogleAccessToken = '';
let _cachedGoogleTokenExpMs = 0;
let _cachedCalendarClient = null;

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getGoogleAccessToken() {
  const nowMs = Date.now();
  if (_cachedGoogleAccessToken && nowMs < _cachedGoogleTokenExpMs - 60 * 1000) {
    return _cachedGoogleAccessToken;
  }
  if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error('缺少 GOOGLE_SERVICE_ACCOUNT 環境變數');
  const creds = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT);
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/calendar',
    aud: creds.token_uri || 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const unsignedJwt = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  const signature = base64UrlEncode(signer.sign(String(creds.private_key || '').replace(/\\n/g, '\n')));
  const assertion = `${unsignedJwt}.${signature}`;

  const tokenRes = await fetch(creds.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error('Google 驗證失敗：' + (tokenData.error_description || tokenData.error || tokenRes.status));
  }
  _cachedGoogleAccessToken = tokenData.access_token;
  _cachedGoogleTokenExpMs = nowMs + (Number(tokenData.expires_in) || 3600) * 1000;
  return _cachedGoogleAccessToken;
}

function getCalendarClient() {
  if (_cachedCalendarClient) return _cachedCalendarClient;
  if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error('缺少 GOOGLE_SERVICE_ACCOUNT 環境變數');
  if (!process.env.GOOGLE_CALENDAR_ID) throw new Error('缺少 GOOGLE_CALENDAR_ID 環境變數');
  _cachedCalendarClient = {
    events: {
      list: async (params) => {
        const token = await getGoogleAccessToken();
        const qs = new URLSearchParams();
        if (params.timeMin) qs.set('timeMin', params.timeMin);
        if (params.singleEvents !== undefined) qs.set('singleEvents', String(params.singleEvents));
        if (params.maxResults !== undefined) qs.set('maxResults', String(params.maxResults));
        if (params.fields) qs.set('fields', params.fields);
        const props = Array.isArray(params.privateExtendedProperty) ? params.privateExtendedProperty : [];
        props.forEach((p) => qs.append('privateExtendedProperty', p));
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events?${qs.toString()}`;
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((data.error && data.error.message) || `Calendar list failed (${r.status})`);
        return { data };
      },
      patch: async (params) => {
        const token = await getGoogleAccessToken();
        const qs = new URLSearchParams();
        if (params.sendUpdates) qs.set('sendUpdates', params.sendUpdates);
        const qStr = qs.toString() ? `?${qs.toString()}` : '';
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}${qStr}`;
        const r = await fetch(url, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(params.requestBody || {})
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((data.error && data.error.message) || `Calendar patch failed (${r.status})`);
        return { data };
      }
    }
  };
  return _cachedCalendarClient;
}

function extractPhoneFromDescription(description) {
  if (!description) return '';
  const m1 = description.match(/📞\s*電話[：:]\s*([+\d\s\-()]+)/);
  if (m1 && m1[1]) return String(m1[1]).replace(/\D/g, '');
  const m2 = description.match(/📞\s*([+\d][\d\s\-()]{6,})/);
  if (m2 && m2[1]) return String(m2[1]).replace(/\D/g, '');
  return '';
}

function cleanPhone(s) {
  let digits = String(s || '').replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  // 香港號碼：+852 / 852 + 8位 -> 統一為 8位本地號碼
  if (digits.length === 11 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  // 大陸手機號碼：11位（1字頭）-> 統一為 13位（86 + 11位），方便與 13位紀錄完全比對
  if (digits.length === 11 && digits.startsWith('1')) {
    return '86' + digits;
  }
  return digits;
}

function isValidFullPhone(cleanedDigits) {
  if (!cleanedDigits) return false;
  // 香港 8 位電話
  if (/^\d{8}$/.test(cleanedDigits)) return true;
  // 大陸 13 位（86 + 11位）或其他完整國際號碼（8 至 15 位）
  if (/^86\d{11}$/.test(cleanedDigits)) return true;
  if (/^\d{8,15}$/.test(cleanedDigits)) return true;
  return false;
}

function isPhoneMatched(storedPhoneRaw, inputPhoneRaw) {
  const stored = cleanPhone(storedPhoneRaw);
  const input = cleanPhone(inputPhoneRaw);
  if (!stored || !input) return false;
  if (!isValidFullPhone(input)) return false;
  return stored === input;
}

function extractStopoversFromDescription(description) {
  if (!description) return '';

  const m = description.match(/🛑\s*中途站[：:]\s*([^\n]+)/);
  if (m) return m[1].trim();

  const routeMatch = description.match(/（經\s*([^）]+)）/);
  if (routeMatch) return routeMatch[1].trim();

  return '';
}

function extractTunnelNoteFromDescription(description) {
  if (!description) return '';
  const str = String(description);
  const patterns = [
    /🏁\s*(?:終點|Dropoff)[：:]\s*[^\n]*?[\(（]([^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|獅子山|將軍澳|中環灣仔|屯門赤鱲角|屯門公路|香港仔)[^\)）]*)[\)）]/i,
    /🚕[^\n→]+→[^\n]*?[\(（]([^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|獅子山|將軍澳|中環灣仔|屯門赤鱲角|屯門公路|香港仔)[^\)）]*)[\)）]/i
  ];
  for (const re of patterns) {
    const m = str.match(re);
    if (m && m[1]) {
      return m[1].replace(/\s*[+＋]\s*/g, ' + ').trim();
    }
  }
  return '';
}

function calcTotalFareFromExt(ext) {
  const baseFare = parseInt(ext.baseFare || '0', 10) || 0;
  const tunnelFee = parseInt(ext.tunnelFee || '0', 10) || 0;
  const surcharge = parseInt(ext.surcharge || '0', 10) || 0;
  const carName = ext.selectedCarName || '';
  const fareMode = ext.selectedFareMode || 'normal';
  const pickup = ext.pickup || '';

  if (baseFare <= 0) return 0;

  const isSZ = pickup.indexOf('深圳灣') >= 0 || pickup.indexOf('深圳湾') >= 0 ||
               pickup.indexOf('皇崗') >= 0 || pickup.indexOf('皇岗') >= 0;
  const rate = isSZ ? 0.9 : 0.85;

  if (carName === '豐田混能的士') {
    if (fareMode === 'discount') {
      const discountedBase = Math.max(Math.round(baseFare * rate), 100);
      let discountTunnelFee = 0;
      if (tunnelFee > 0) {
        const harborCount = Math.floor(tunnelFee / 50);
        discountTunnelFee = harborCount * 25 + (tunnelFee % 50);
      }
      return discountedBase + discountTunnelFee;
    }
    return Math.max(baseFare, 100) + tunnelFee;
  }

  if (carName === 'MAXUS MIFA 7') {
    const adjustedBase = Math.max(baseFare, 80);
    const basePlusSurcharge = adjustedBase + 50;
    if (basePlusSurcharge >= 250) return basePlusSurcharge - 50 + tunnelFee;
    return basePlusSurcharge + tunnelFee;
  }

  return Math.max(baseFare, 80) + surcharge + tunnelFee;
}

const EDIT_CUTOFF_MINUTES = 45;

function extractHktDateTimeFromCalendarEvent(ev, ext) {
  const safeExt = ext || {};
  let dateStr = '';
  let timeStr = '';

  const dm = String(safeExt.date || '').trim().match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (dm) {
    dateStr = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}`;
  }
  const tm = String(safeExt.time || '').trim().match(/(\d{1,2}):(\d{2})/);
  if (tm) {
    timeStr = `${String(tm[1]).padStart(2, '0')}:${tm[2]}`;
  }

  let departureMs = NaN;
  if (dateStr && timeStr) {
    departureMs = Date.parse(`${dateStr}T${timeStr}:00+08:00`);
  }

  const startRaw = ev && ev.start ? (ev.start.dateTime || ev.start.date || '') : '';
  if (startRaw && (!dateStr || !timeStr || !Number.isFinite(departureMs))) {
    const parsedStart = new Date(startRaw);
    if (!Number.isNaN(parsedStart.getTime())) {
      if (!Number.isFinite(departureMs)) departureMs = parsedStart.getTime();
      try {
        const parts = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Hong_Kong',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).formatToParts(parsedStart);
        const map = {};
        parts.forEach((p) => { map[p.type] = p.value; });
        if (!dateStr && map.year && map.month && map.day) {
          dateStr = `${map.year}-${map.month}-${map.day}`;
        }
        if (!timeStr && map.hour && map.minute) {
          const hh = map.hour === '24' ? '00' : map.hour;
          timeStr = `${hh}:${map.minute}`;
        }
      } catch {}
    }
  }

  return { date: dateStr, time: timeStr, departureMs };
}

function getBookingGuardState(ev, ext) {
  const safeExt = ext || {};
  const st1 = String(safeExt.status || '').trim().toLowerCase();
  const st2 = String(safeExt.dispatchStatus || '').trim().toLowerCase();
  const calSt = String((ev && ev.status) || '').trim().toLowerCase();

  const isCancelled = (
    calSt === 'cancelled' ||
    st1 === 'cancelled' || st1 === 'canceled' || st1 === 'cancelled_by_customer' ||
    st2 === 'cancelled' || st2 === 'canceled' || st2 === 'cancelled_by_customer'
  );
  const isCompleted = (
    st1 === 'completed' || st1 === 'done' || st1 === 'finished' ||
    st2 === 'completed' || st2 === 'done' || st2 === 'finished'
  );
  const isShipped = Boolean(
    safeExt.shippedAt ||
    safeExt.shippedByName ||
    st2 === 'shipped'
  );
  const isContacted = Boolean(
    (safeExt.contactedAt || safeExt.contactedByName || st2 === 'contacted') &&
    String(safeExt.contactedByName || '').trim() !== '系統自動完成'
  );
  const descStr = String((ev && ev.description) || '');
  const isAdminSelfFollow = Boolean(
    !isShipped &&
    !isContacted &&
    (
      String(safeExt.claimedByAdmin || '').trim().toLowerCase() === 'true' ||
      (
        String(safeExt.claimedByAdmin || '').trim().toLowerCase() !== 'false' &&
        (
          (safeExt.followedByName && safeExt.assignedDriverName && String(safeExt.followedByName).trim() === String(safeExt.assignedDriverName).trim()) ||
          (/[\[［]已接手跟進/.test(descStr) && !/[\[［]已指派[：:]/.test(descStr))
        )
      )
    )
  );
  const isAssignedOrShipped = Boolean(
    isShipped ||
    isContacted ||
    (
      !isAdminSelfFollow &&
      (
        safeExt.assignedDriverId ||
        safeExt.assignedDriverName ||
        ['assigned', 'matched', 'claimed', 'accepted', 'driver_matched', 'paired'].includes(st2)
      )
    )
  );

  const isFixedFare = Boolean(
    safeExt.isFixedFare === 'true' ||
    safeExt.isFixedFare === true ||
    /一口價/i.test(String(safeExt.feeMode || safeExt.fareMode || '')) ||
    /💰\s*一口價/i.test(descStr)
  );
  const isPlusFare = Boolean(
    /正價\s*\+/i.test(String(safeExt.feeMode || safeExt.fareMode || '')) ||
    /💎\s*正價\s*\+/i.test(descStr)
  );
  const isSpecialFareLocked = isFixedFare || isPlusFare;

  const dtInfo = extractHktDateTimeFromCalendarEvent(ev, safeExt);
  const minutesUntilDeparture = Number.isFinite(dtInfo.departureMs)
    ? (dtInfo.departureMs - Date.now()) / (1000 * 60)
    : null;
  const isTooLate = minutesUntilDeparture !== null && minutesUntilDeparture < EDIT_CUTOFF_MINUTES;

  return {
    isCancelled,
    isCompleted,
    isAssignedOrShipped,
    isFixedFare,
    isPlusFare,
    isSpecialFareLocked,
    date: dtInfo.date,
    time: dtInfo.time,
    departureMs: dtInfo.departureMs,
    minutesUntilDeparture,
    isTooLate
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return err(405, 'Method Not Allowed');
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const action = String(body.action || 'lookup').trim().toLowerCase();
    const inputBookingId = String(body.bookingId || '').trim().replace(/^#/, '');
    const inputPhoneRaw = String(body.phone || '').trim();
    const inputPhone = inputPhoneRaw.replace(/\D/g, '');
    const inputAccessKey = String(body.accessKey || '').trim();

    if (!inputBookingId || !/^\d{4}$/.test(inputBookingId)) {
      return err(400, '請輸入 4 位數字預約編號');
    }

    const internalKey = String(process.env.INTERNAL_ACCESS_KEY || '').trim();
    const driverAdminPin = String(process.env.DRIVER_ADMIN_PIN || '').trim();
    const fallbackAdminPin = (!internalKey && !driverAdminPin) ? '852852' : '';

    const adminSecrets = [internalKey, driverAdminPin, fallbackAdminPin].filter(Boolean);
    const isStaticAdminKey = adminSecrets.some(
      (secret) => (inputAccessKey && inputAccessKey === secret) || (inputPhoneRaw && inputPhoneRaw === secret)
    );

    if (!isStaticAdminKey && !inputPhoneRaw && !inputAccessKey) {
      return err(400, '請輸入完整電話號碼（香港 8 位或大陸 13 位）或管理員密碼');
    }

    const clientIp = getClientIp(event);
    const rateKey = `lookup:${clientIp}:${inputBookingId}`;
    const pinRateKey = `lookup-pin:${clientIp}`;

    let isInternalAccess = isStaticAdminKey;
    let matchedAdmin = null;
    let adminEditorName = isStaticAdminKey ? '管理員' : '';
    let lockState = { locked: false, remainingMs: 0, failCount: 0 };
    let pinLockState = { locked: false, remainingMs: 0, failCount: 0 };

    // 支援每位管理員自己嘅 4 位個人登入密碼（直接喺電話欄或 accessKey 輸入均可）
    const fourDigitCandidate = !isStaticAdminKey
      ? (/^\d{4}$/.test(inputPhoneRaw) ? inputPhoneRaw : (/^\d{4}$/.test(inputAccessKey) ? inputAccessKey : ''))
      : '';

    const calendar = getCalendarClient();
    // 縮小搜尋時間範圍至過去 30 日起，加快 Google Calendar 查詢速度
    const timeMinIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const calListPromise = calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      privateExtendedProperty: ['bookingId=' + inputBookingId],
      timeMin: timeMinIso,
      singleEvents: true,
      maxResults: 10,
      fields: 'items(id,status,summary,description,start,created,extendedProperties)'
    });

    if (!isStaticAdminKey) {
      const [rlRes, pinRlRes, adminRes] = await Promise.all([
        checkLookupRateLimit(rateKey),
        fourDigitCandidate ? checkLookupRateLimit(pinRateKey) : Promise.resolve({ locked: false, remainingMs: 0, failCount: 0 }),
        fourDigitCandidate ? findAdminByPersonalPin(fourDigitCandidate) : Promise.resolve(null)
      ]);
      lockState = rlRes;
      pinLockState = pinRlRes;

      if (lockState.locked) {
        return err(
          429,
          `查詢驗證錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`,
          {
            locked: true,
            retryAfterSec: Math.max(1, Math.ceil(lockState.remainingMs / 1000))
          }
        );
      }

      if (fourDigitCandidate) {
        if (pinLockState.locked) {
          return err(
            429,
            `管理員密碼錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(pinLockState.remainingMs)} 後再試`,
            {
              locked: true,
              retryAfterSec: Math.max(1, Math.ceil(pinLockState.remainingMs / 1000))
            }
          );
        }

        matchedAdmin = adminRes;
        if (matchedAdmin) {
          isInternalAccess = true;
          adminEditorName = matchedAdmin.name || '管理員';
        }
      }

      if (!isInternalAccess) {
        const cleanedInputPhone = cleanPhone(inputPhone);
        if (!isValidFullPhone(cleanedInputPhone)) {
          const [failState, pinFailState] = await Promise.all([
            recordLookupFailure(rateKey),
            fourDigitCandidate ? recordLookupFailure(pinRateKey) : Promise.resolve(null)
          ]);
          const lockedNow = failState.locked || Boolean(pinFailState && pinFailState.locked);
          const remainingAttempts = pinFailState
            ? Math.min(failState.remainingAttempts, pinFailState.remainingAttempts)
            : failState.remainingAttempts;

          if (lockedNow) {
            return err(429, '連續輸錯 3 次查詢資料，已暫停查詢 15 分鐘', {
              locked: true,
              retryAfterSec: Math.ceil(LOOKUP_LOCK_DURATION_MS / 1000)
            });
          }
          return err(
            400,
            `請輸入完整聯絡電話（香港 8 位或大陸 13 位數字）或正確嘅管理員密碼（還剩 ${remainingAttempts} 次機會）`,
            { remainingAttempts }
          );
        }
      }
    }

    const res = await calListPromise;

    const items = (res.data.items || []).filter((e) => e && e.status !== 'cancelled');
    items.sort((a, b) => {
      const aPriv = (a.extendedProperties && a.extendedProperties.private) || {};
      const bPriv = (b.extendedProperties && b.extendedProperties.private) || {};
      const aCreated = Date.parse(a.created || aPriv.createdAt || (a.start && a.start.dateTime) || '') || 0;
      const bCreated = Date.parse(b.created || bPriv.createdAt || (b.start && b.start.dateTime) || '') || 0;
      if (bCreated !== aCreated) return bCreated - aCreated;
      const aStart = Date.parse((a.start && (a.start.dateTime || a.start.date)) || '') || 0;
      const bStart = Date.parse((b.start && (b.start.dateTime || b.start.date)) || '') || 0;
      return bStart - aStart;
    });
    if (items.length === 0) {
      if (!isInternalAccess) {
        const failState = await recordLookupFailure(rateKey);
        if (failState.locked) {
          return err(429, '連續輸錯 3 次查詢資料，已暫停查詢 15 分鐘', {
            locked: true,
            retryAfterSec: Math.ceil(LOOKUP_LOCK_DURATION_MS / 1000)
          });
        }
        return err(404, `搵唔到呢個預約編號（還剩 ${failState.remainingAttempts} 次機會）`, {
          remainingAttempts: failState.remainingAttempts
        });
      }
      return err(404, '搵唔到呢個預約編號');
    }

    const ev = items[0];
    const ext = (ev.extendedProperties && ev.extendedProperties.private) || {};

    if (!isInternalAccess) {
      let phoneMatch = false;

      if (ext.phone && isPhoneMatched(ext.phone, inputPhone)) {
        phoneMatch = true;
      }

      if (!phoneMatch) {
        const descPhone = extractPhoneFromDescription(ev.description);
        if (descPhone && isPhoneMatched(descPhone, inputPhone)) {
          phoneMatch = true;
        }
      }

      if (!phoneMatch) {
        const failState = await recordLookupFailure(rateKey);
        if (failState.locked) {
          return err(429, '連續輸錯 3 次預約編號或電話，已暫停查詢 15 分鐘', {
            locked: true,
            retryAfterSec: Math.ceil(LOOKUP_LOCK_DURATION_MS / 1000)
          });
        }
        return err(403, `預約編號或電話唔正確（還剩 ${failState.remainingAttempts} 次機會）`, {
          remainingAttempts: failState.remainingAttempts
        });
      }

      if (lockState.failCount > 0) clearLookupRateLimit(rateKey).catch(() => {});
    } else if (matchedAdmin) {
      if (lockState.failCount > 0) clearLookupRateLimit(rateKey).catch(() => {});
      if (pinLockState.failCount > 0) clearLookupRateLimit(pinRateKey).catch(() => {});
    }

    const guardState = getBookingGuardState(ev, ext);

    // ===== 取消預約單 =====
    if (action === 'cancel') {
      if (guardState.isCancelled) {
        return ok({
          success: true,
          alreadyCancelled: true,
          bookingId: inputBookingId,
          message: '此預約訂單已經取消'
        });
      }
      if (guardState.isCompleted) {
        return err(409, '此預約訂單已完成，無法取消。', { statusLocked: true, noPenalty: true });
      }
      if (!isInternalAccess) {
        if (guardState.isSpecialFareLocked) {
          const fareLabel = guardState.isFixedFare ? '一口價' : '正價加錢';
          return err(403, `此訂單為${fareLabel}訂單，如需修改或取消請致電 6881 5441 或 WhatsApp 與我們聯絡。`, {
            fixedFareLocked: true,
            noPenalty: true
          });
        }
        if (guardState.isAssignedOrShipped) {
          return err(409, '此預約單已指派司機或已出貨，如需取消請致電 6881 5441 或 WhatsApp 聯絡我們。', { statusLocked: true, noPenalty: true });
        }
        if (guardState.isTooLate) {
          return err(403, '距離出發時間不足 45 分鐘，無法自行取消訂單。如需更改或取消請致電 6881 5441 或 WhatsApp 與我們聯絡。', {
            tooLate: true,
            noPenalty: true
          });
        }
      }

      const nextSummary = String(ev.summary || '').startsWith('❌ 【已取消】')
        ? String(ev.summary || '')
        : '❌ 【已取消】 ' + String(ev.summary || '');

      const cancelActorLabel = isInternalAccess && adminEditorName ? adminEditorName : '客人自行取消';
      const cancelNote = isInternalAccess && adminEditorName
        ? '\n❌ 由 ' + adminEditorName + ' 取消訂單（' + new Date().toLocaleString('zh-HK', { timeZone: 'Asia/Hong_Kong', hour12: false }) + '）'
        : '\n❌ 客人已自行取消訂單（' + new Date().toLocaleString('zh-HK', { timeZone: 'Asia/Hong_Kong', hour12: false }) + '）';
      const nextDescription = (String(ev.description || '').includes('客人已自行取消訂單') || String(ev.description || '').includes('取消訂單（'))
        ? String(ev.description || '')
        : String(ev.description || '') + cancelNote;

      await calendar.events.patch({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: ev.id,
        requestBody: {
          summary: nextSummary,
          description: nextDescription,
          extendedProperties: {
            private: Object.assign({}, ext, {
              status: 'cancelled',
              dispatchStatus: 'cancelled',
              cancelledBy: cancelActorLabel,
              cancelledAt: new Date().toISOString()
            })
          }
        }
      });

      return ok({
        success: true,
        bookingId: inputBookingId,
        status: 'cancelled',
        message: '已成功取消預約訂單'
      });
    }

    // ===== 查詢修改前檢查訂單狀態 =====
    if (guardState.isCancelled) {
      return err(409, '此預約訂單已經取消，無法修改。', { statusLocked: true, noPenalty: true });
    }
    if (guardState.isCompleted) {
      return err(409, '此預約訂單已完成，無法修改。', { statusLocked: true, noPenalty: true });
    }
    if (!isInternalAccess && guardState.isSpecialFareLocked) {
      const fareLabel = guardState.isFixedFare ? '一口價' : '正價加錢';
      return err(
        403,
        `此訂單為${fareLabel}訂單，只限管理員密碼修改。如需更改或取消請致電 6881 5441 或 WhatsApp 與我們聯絡。`,
        { fixedFareLocked: true, noPenalty: true }
      );
    }
    if (!isInternalAccess && guardState.isTooLate) {
      return err(
        403,
        '距離出發時間不足 45 分鐘，只限管理員密碼修改。如需更改請致電 6881 5441 或 WhatsApp 與我們聯絡。',
        { tooLate: true, noPenalty: true }
      );
    }

    // ===== 組裝返回資料 =====
    let orderData = {};

    if (ext.pickup || ext.dropoff || ext.date) {
      let stopovers = ext.stopovers || '';
      if (!stopovers) {
        stopovers = extractStopoversFromDescription(ev.description);
      }

      orderData = {
        pickup: ext.pickup || '',
        dropoff: ext.dropoff || '',
        stopovers: stopovers,
        date: guardState.date || ext.date || '',
        time: guardState.time || ext.time || '',
        flightNo: ext.flightNo || '',
        passengers: ext.passengers || '',
        luggages: ext.luggages || '',
        hasPet: ext.hasPet === 'true',
        hasWheelchair: ext.hasWheelchair === 'true',
        remarks: ext.remarks || '',
        payments: ext.payments || '',
        contactTitle: ext.contactTitle || '',
        contactSurname: ext.contactSurname || '',
        phone: ext.phone || '',
        isWechatCustomer: ext.isWechatCustomer === 'true',
        carDisplayText: ext.carDisplayText || '',
        feeMode: ext.feeMode || ext.fareMode || '',
        isFixedFare: guardState.isFixedFare,
        baseFare: parseInt(ext.baseFare || '0', 10) || 0,
        tunnelFee: parseInt(ext.tunnelFee || '0', 10) || 0,
        tunnelNote: String(ext.tunnelNote || '').trim() || extractTunnelNoteFromDescription(ev.description),
        surcharge: parseInt(ext.surcharge || '0', 10) || 0,
        selectedFareMode: ext.selectedFareMode || 'normal',
        selectedCarName: ext.selectedCarName || '',
        totalFare: calcTotalFareFromExt(ext),
        status: ext.status || 'pending'
      };
    } else {
      const desc = ev.description || '';
      const summaryMatch = (ev.summary || '').match(/🚕\s*(.+?)\s*→\s*(.+?)\s*-\s*/);
      const pickupFromSummary = summaryMatch ? summaryMatch[1].trim() : '';
      const dropoffFromSummary = summaryMatch ? summaryMatch[2].trim() : '';

      const pickupMatch = desc.match(/📍\s*起點[：:]\s*(.+)/);
      const dropoffMatch = desc.match(/🏁\s*終點[：:]\s*(.+)/);
      const passengersMatch = desc.match(/👥\s*人數[：:]\s*(.+)/);
      const paymentMatch = desc.match(/💳\s*付款方式[：:]\s*(.+)/);
      const surnameMatch = desc.match(/👤\s*聯絡人[：:]\s*(.+)/);
      const stopoversFromDesc = extractStopoversFromDescription(desc);

      orderData = {
        pickup: pickupMatch ? pickupMatch[1].trim() : pickupFromSummary,
        dropoff: dropoffMatch ? dropoffMatch[1].trim() : dropoffFromSummary,
        stopovers: stopoversFromDesc,
        date: guardState.date || '',
        time: guardState.time || '',
        flightNo: '',
        passengers: passengersMatch ? passengersMatch[1].trim() : '',
        luggages: '',
        hasPet: false,
        hasWheelchair: false,
        remarks: '',
        payments: paymentMatch ? paymentMatch[1].trim() : '',
        contactTitle: '',
        contactSurname: surnameMatch ? surnameMatch[1].trim() : '',
        phone: inputPhone,
        isWechatCustomer: false,
        carDisplayText: '',
        feeMode: '',
        baseFare: 0,
        tunnelFee: 0,
        tunnelNote: extractTunnelNoteFromDescription(desc),
        surcharge: 0,
        selectedFareMode: 'normal',
        selectedCarName: '',
        totalFare: 0,
        status: ext.status || 'pending',
        isLegacy: true
      };
    }

    // 記錄／清除「即將修改此訂單嘅管理員身份」，等 booking.js 提交修改時自動寫入「由 XXX 修改」
    try {
      const prevPendingAtMs = ext.pendingAdminEditorAt ? Date.parse(ext.pendingAdminEditorAt) : NaN;
      const isSamePendingFresh = Boolean(
        isInternalAccess &&
        adminEditorName &&
        ext.pendingAdminEditorName === adminEditorName &&
        ext.pendingAdminEditorIp === clientIp &&
        Number.isFinite(prevPendingAtMs) &&
        (Date.now() - prevPendingAtMs) < 10 * 60 * 1000
      );
      if (isInternalAccess && adminEditorName && !isSamePendingFresh) {
        await calendar.events.patch({
          calendarId: process.env.GOOGLE_CALENDAR_ID,
          eventId: ev.id,
          requestBody: {
            extendedProperties: {
              private: Object.assign({}, ext, {
                pendingAdminEditorName: adminEditorName,
                pendingAdminEditorAt: new Date().toISOString(),
                pendingAdminEditorIp: clientIp
              })
            }
          },
          sendUpdates: 'none'
        });
      } else if (ext.pendingAdminEditorName || ext.pendingAdminEditorAt || ext.pendingAdminEditorIp) {
        await calendar.events.patch({
          calendarId: process.env.GOOGLE_CALENDAR_ID,
          eventId: ev.id,
          requestBody: {
            extendedProperties: {
              private: Object.assign({}, ext, {
                pendingAdminEditorName: null,
                pendingAdminEditorAt: null,
                pendingAdminEditorIp: null
              })
            }
          },
          sendUpdates: 'none'
        });
      }
    } catch (pendingErr) {
      console.warn('[Lookup] 更新 pendingAdminEditor 失敗（不阻斷查詢）：', pendingErr && pendingErr.message ? pendingErr.message : pendingErr);
    }

    return ok({
      success: true,
      bookingId: inputBookingId,
      orderData: orderData,
      isInternalAccess: isInternalAccess,
      isAdmin: isInternalAccess,
      staffRole: isInternalAccess ? 'admin' : '',
      isStaffAccess: Boolean(matchedAdmin),
      staffName: adminEditorName || '',
      staffId: matchedAdmin ? matchedAdmin.id : ''
    });

  } catch (error) {
    console.error('[Lookup] 出錯：', error);
    return err(500, error.message);
  }
};
