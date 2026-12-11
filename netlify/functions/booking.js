const { google } = require('googleapis');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID_INSTANT = process.env.TELEGRAM_CHAT_ID_INSTANT;
const TELEGRAM_CHAT_ID_BOOKING = process.env.TELEGRAM_CHAT_ID_BOOKING;

const DISCORD_WEBHOOK_INSTANT = process.env.DISCORD_WEBHOOK_INSTANT;
const DISCORD_WEBHOOK_BOOKING = process.env.DISCORD_WEBHOOK_BOOKING;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SKIP_EXTERNAL_NOTIFY = process.env.SKIP_EXTERNAL_NOTIFY === 'true';

const MAX_STAFF_PIN_ATTEMPTS = 3;
const STAFF_PIN_LOCK_MS = 15 * 60 * 1000;
const memoryStaffPinLimits = new Map();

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

function normalizeDigits(val) {
  return String(val ?? '').replace(/\D/g, '');
}

function extractFourDigitPin(record) {
  if (!record || typeof record !== 'object') return '';
  const candidates = [
    record.login_pin,
    record.loginPin,
    record.pin,
    record.passcode,
    record.password
  ];
  for (const c of candidates) {
    if (c === undefined || c === null || String(c).trim() === '') continue;
    const digits = normalizeDigits(c);
    if (/^\d{4}$/.test(digits)) return digits;
  }
  return '';
}

function isAdminProfile(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.is_admin === true || record.isAdmin === true) return true;
  const roleVal = String(record.role || record.user_role || '').trim().toLowerCase();
  return ['admin', 'super_admin', 'superadmin', '管理員', '管理'].includes(roleVal);
}

function requiresAdminRole(bookingData, forceAdmin = false) {
  if (forceAdmin) return true;
  if (!bookingData || typeof bookingData !== 'object') return false;
  if (bookingData.requireAdmin === true || bookingData.isInternalBooking === true) return true;
  const reqRole = String(bookingData.requiredRole || '').trim().toLowerCase();
  return reqRole === 'admin' || reqRole === '管理員';
}

async function sbRest(path, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const res = await fetch(`${cleanUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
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
    const e = new Error(typeof data === 'string' ? data : (data?.message || `Supabase error (${res.status})`));
    e.status = res.status;
    throw e;
  }
  return data;
}

async function checkStaffRateLimit(rateKey) {
  const nowMs = Date.now();
  try {
    const rows = await sbRest(`auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}&limit=1`);
    const rec = Array.isArray(rows) ? rows[0] : null;
    if (rec && rec.locked_until) {
      const lockMs = Date.parse(rec.locked_until);
      if (Number.isFinite(lockMs) && lockMs > nowMs) {
        return { locked: true, remainingMs: lockMs - nowMs, failCount: Number(rec.fail_count) || MAX_STAFF_PIN_ATTEMPTS };
      }
    }
    return { locked: false, remainingMs: 0, failCount: rec ? Number(rec.fail_count) || 0 : 0 };
  } catch {
    const mem = memoryStaffPinLimits.get(rateKey);
    if (mem && mem.lockedUntil && mem.lockedUntil > nowMs) {
      return { locked: true, remainingMs: mem.lockedUntil - nowMs, failCount: mem.failCount || MAX_STAFF_PIN_ATTEMPTS };
    }
    return { locked: false, remainingMs: 0, failCount: mem ? mem.failCount || 0 : 0 };
  }
}

async function recordStaffRateLimitFailure(rateKey) {
  const nowMs = Date.now();
  const current = await checkStaffRateLimit(rateKey);
  const nextCount = (current.locked ? MAX_STAFF_PIN_ATTEMPTS : current.failCount) + 1;
  const shouldLock = nextCount >= MAX_STAFF_PIN_ATTEMPTS;
  const lockedUntilIso = shouldLock ? new Date(nowMs + STAFF_PIN_LOCK_MS).toISOString() : null;

  memoryStaffPinLimits.set(rateKey, {
    failCount: nextCount,
    lockedUntil: shouldLock ? nowMs + STAFF_PIN_LOCK_MS : 0
  });

  try {
    await sbRest('auth_rate_limits?on_conflict=rate_key', {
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
    remainingAttempts: Math.max(0, MAX_STAFF_PIN_ATTEMPTS - nextCount),
    remainingMs: shouldLock ? STAFF_PIN_LOCK_MS : 0
  };
}

async function clearStaffRateLimit(rateKey) {
  memoryStaffPinLimits.delete(rateKey);
  try {
    await sbRest(`auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}`, { method: 'DELETE' });
  } catch {}
}

async function verifyStaffOrderCredentials(event, bookingData, options = {}) {
  const adminRequired = requiresAdminRole(bookingData, Boolean(options.forceAdmin));
  const wantsStaff =
    adminRequired ||
    bookingData.isStaffOrder === true ||
    bookingData.isInternalBooking === true ||
    Boolean(String(bookingData.staffPin || bookingData.pin || '').trim());

  if (!wantsStaff) {
    return { ok: true, isStaffOrder: false, isAdmin: false, role: '', staffName: '' };
  }

  const clientIp = getClientIp(event);
  const rateKey = `staff_pin:${clientIp}`;
  const lockState = await checkStaffRateLimit(rateKey);
  if (lockState.locked) {
    return {
      ok: false,
      status: 429,
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil(lockState.remainingMs / 1000)),
      error: `密碼錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`
    };
  }

  const inputPin = normalizeDigits(bookingData.staffPin ?? bookingData.pin ?? '').slice(0, 4);
  if (!/^\d{4}$/.test(inputPin)) {
    return {
      ok: false,
      status: 400,
      error: adminRequired ? '內部專用落單請輸入 4 位數字管理員密碼' : '工作人員落單請輸入 4 位數字密碼'
    };
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return {
      ok: true,
      isStaffOrder: true,
      isAdmin: adminRequired,
      role: adminRequired ? 'admin' : 'staff',
      staffName: String(bookingData.staffName || (adminRequired ? '管理員' : '工作人員')).trim() || '管理員'
    };
  }

  const profiles = await sbRest('profiles?is_active=eq.true&limit=300').catch(() => []);
  const list = Array.isArray(profiles) ? profiles : [];
  const matched = list.find((p) => {
    if (!p || p.is_active === false) return false;
    if (p.role === 'driver' && p.is_approved === false) return false;
    if (extractFourDigitPin(p) !== inputPin) return false;
    if (adminRequired && !isAdminProfile(p)) return false;
    return true;
  });

  if (!matched) {
    const failState = await recordStaffRateLimitFailure(rateKey);
    const errLabel = adminRequired ? '管理員密碼錯誤或權限不足' : '工作人員密碼錯誤';
    if (failState.locked) {
      return {
        ok: false,
        status: 429,
        locked: true,
        retryAfterSec: Math.ceil(STAFF_PIN_LOCK_MS / 1000),
        error: `連續輸錯 3 次${adminRequired ? '管理員' : '工作人員'}密碼，已暫停驗證 15 分鐘`
      };
    }
    return {
      ok: false,
      status: 401,
      remainingAttempts: failState.remainingAttempts,
      error: `${errLabel}（還剩 ${failState.remainingAttempts} 次機會）`
    };
  }

  await clearStaffRateLimit(rateKey);
  const matchedIsAdmin = isAdminProfile(matched);
  const resolvedRole = matchedIsAdmin ? 'admin' : String(matched.role || 'staff').trim();
  const resolvedStaffName =
    matched.display_name ||
    matched.login_code ||
    String(bookingData.staffName || '').trim() ||
    (matchedIsAdmin ? '管理員' : '工作人員');

  return {
    ok: true,
    isStaffOrder: true,
    isAdmin: matchedIsAdmin,
    role: resolvedRole,
    staffName: resolvedStaffName
  };
}

function generateBookingId() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

function stripTunnelSuffix(text) {
  return String(text || '')
    .replace(/\s*[\(（]\s*(?:[^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|獅子山|將軍澳|中環灣仔|屯門赤鱲角|港珠澳|香園圍|落馬洲|皇崗|深圳灣)[^\)）]*)\s*[\)）]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function dedupeRouteTunnelSuffixes(text) {
  let str = String(text || '');
  str = str.replace(
    /(🚕[^\n→]+→[^\n]+?)((?:\s*[\(（][^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|獅子山|將軍澳|中環灣仔|屯門赤鱲角|港珠澳|香園圍|落馬洲|皇崗|深圳灣)[^\)）]*[\)）]){2,})/gi,
    function(_, prefix, repeated) {
      const matches = repeated.match(/[\(（][^\)）]+[\)）]/g) || [];
      const seen = [];
      for (const m of matches) {
        const inner = m.slice(1, -1).trim();
        if (inner && !seen.includes(inner)) seen.push(inner);
      }
      return prefix + (seen.length > 0 ? ' （' + seen.join('+') + '）' : '');
    }
  );
  str = str.replace(
    /((?:🏁\s*(?:終點|Dropoff)[:：]\s*)[^\n]+?)((?:\s*[\(（][^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|獅子山|將軍澳|中環灣仔|屯門赤鱲角|港珠澳|香園圍|落馬洲|皇崗|深圳灣)[^\)）]*[\)）]){2,})/gi,
    function(_, prefix, repeated) {
      const matches = repeated.match(/[\(（][^\)）]+[\)）]/g) || [];
      const seen = [];
      for (const m of matches) {
        const inner = m.slice(1, -1).trim();
        if (inner && !seen.includes(inner)) seen.push(inner);
      }
      return prefix + (seen.length > 0 ? ' （' + seen.join('+') + '）' : '');
    }
  );
  return str;
}

function getCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error('缺少 GOOGLE_SERVICE_ACCOUNT 環境變數');
  if (!process.env.GOOGLE_CALENDAR_ID) throw new Error('缺少 GOOGLE_CALENDAR_ID 環境變數');
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT),
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = url.match(/\/webhooks\/(\d+)\/([^\/?]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

function resolveInstantFareMode(data) {
  if (data && data.feeMode && String(data.feeMode).trim() !== '') {
    return String(data.feeMode).trim();
  }
  if (data && data.selectedFareMode === 'discount') {
    const isBay =
      data.isShenzhenBay === true ||
      /深圳灣|深圳湾|皇崗|皇岗/.test(String(data.pickup || ''));
    return isBay ? '九折優惠' : '八五折優惠';
  }
  if (data && data.isMinimumCharge) {
    return '最低消費';
  }
  return '正價按錶收費';
}

async function syncInstantOrderToSupabase(data, bookingId, discordMessageId, telegramMessageId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.warn('[Supabase Sync] 缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY，已跳過');
    return null;
  }

  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const passengerLabel =
    [data.contactSurname, data.contactTitle].filter(Boolean).join('') ||
    data.surname ||
    '客人';

  const stopoversArr = Array.isArray(data.stopoverTexts)
    ? data.stopoverTexts.map(s => stripTunnelSuffix(s))
    : (typeof data.stopover === 'string' && data.stopover.trim()
        ? data.stopover.split(' / ').map(s => stripTunnelSuffix(s.trim())).filter(Boolean)
        : []);

  const resolvedFareMode = resolveInstantFareMode(data);
  const isStaffOrder = Boolean(data.isStaffOrder || data.isInternalBooking);
  const staffName = isStaffOrder ? String(data.staffName || '').trim() : '';

  const baseRow = {
    booking_id: String(bookingId),
    status: 'open',
    pickup: stripTunnelSuffix(String(data.pickup || '').trim()),
    dropoff: stripTunnelSuffix(String(data.dropoff || '').trim()),
    stopovers: stopoversArr,
    car_type: String(data.carType || data.selectedCarName || '的士').trim(),
    fare_mode: resolvedFareMode,
    discount_mode: resolvedFareMode,
    customer_message: dedupeRouteTunnelSuffixes(String(data.customerMessage || '').trim()),
    estimated_fare: Number(data.totalFare) || 0,
    base_fare: Number(data.currentBaseFare) || 0,
    tunnel_fee: Number(data.tunnelFee) || 0,
    tunnel_note: String(data.tunnelNote || '無').trim(),
    passengers: String(data.passengers || '1 人').trim(),
    luggages: String(data.luggages || '0 件').trim(),
    remarks: String(data.remarks || '').trim(),
    customer_name: passengerLabel,
    customer_phone: String(data.phone || '').trim(),
    discord_message_id: discordMessageId ? String(discordMessageId) : null,
    telegram_message_id: telegramMessageId ? String(telegramMessageId) : null
  };

  const fullRow = {
    ...baseRow,
    is_staff_order: isStaffOrder,
    staff_name: staffName || null
  };

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  let res = await fetch(`${cleanUrl}/rest/v1/instant_orders`, {
    method: 'POST',
    headers,
    body: JSON.stringify(fullRow)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (/schema cache|column|does not exist|could not find/i.test(errText)) {
      res = await fetch(`${cleanUrl}/rest/v1/instant_orders`, {
        method: 'POST',
        headers,
        body: JSON.stringify(baseRow)
      });
    } else {
      throw new Error(`Supabase instant_orders 寫入失敗 (${res.status}): ${errText}`);
    }
  }

  if (!res.ok) {
    const errText2 = await res.text().catch(() => '');
    throw new Error(`Supabase instant_orders 寫入失敗 (${res.status}): ${errText2}`);
  }

  const inserted = await res.json().catch(() => null);
  console.log('✅ 已寫入 Supabase instant_orders，bookingId:', bookingId);
  return Array.isArray(inserted) ? inserted[0] : inserted;
}

async function patchInstantOrderInSupabase(data, bookingId, discordMessageId, telegramMessageId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) return;
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const passengerLabel =
    [data.contactSurname, data.contactTitle].filter(Boolean).join('') ||
    data.surname ||
    '客人';

  const resolvedFareMode = resolveInstantFareMode(data);
  const isStaffOrder = Boolean(data.isStaffOrder || data.isInternalBooking);
  const staffName = isStaffOrder ? String(data.staffName || '').trim() : '';

  const basePatchBody = {
    pickup: stripTunnelSuffix(String(data.pickup || '').trim()),
    dropoff: stripTunnelSuffix(String(data.dropoff || '').trim()),
    car_type: String(data.carType || data.selectedCarName || '的士').trim(),
    fare_mode: resolvedFareMode,
    discount_mode: resolvedFareMode,
    customer_message: dedupeRouteTunnelSuffixes(String(data.customerMessage || '').trim()),
    estimated_fare: Number(data.totalFare) || 0,
    passengers: String(data.passengers || '1 人').trim(),
    luggages: String(data.luggages || '0 件').trim(),
    remarks: String(data.remarks || '').trim(),
    customer_name: passengerLabel
  };
  if (data.phone) basePatchBody.customer_phone = String(data.phone).trim();
  if (discordMessageId) basePatchBody.discord_message_id = String(discordMessageId);
  if (telegramMessageId) basePatchBody.telegram_message_id = String(telegramMessageId);

  const fullPatchBody = {
    ...basePatchBody,
    ...(isStaffOrder ? { is_staff_order: true, staff_name: staffName || null } : {})
  };

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  const endpoint = `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(String(bookingId))}`;
  let res = await fetch(endpoint, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(fullPatchBody)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (/schema cache|column|does not exist|could not find/i.test(errText)) {
      res = await fetch(endpoint, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(basePatchBody)
      });
    } else {
      throw new Error(`Supabase instant_orders 更新失敗 (${res.status}): ${errText}`);
    }
  }
  if (!res.ok) {
    const errText2 = await res.text().catch(() => '');
    throw new Error(`Supabase instant_orders 更新失敗 (${res.status}): ${errText2}`);
  }
}

async function notifyNewInstantOrderDispatch(event, bookingData, bookingId, insertedRow) {
  try {
    const proto =
      (event && event.headers && (event.headers['x-forwarded-proto'] || event.headers['X-Forwarded-Proto'])) ||
      'https';
    const host =
      (event && event.headers && (event.headers['x-forwarded-host'] || event.headers['host'] || event.headers['Host'])) ||
      '';
    if (!host) {
      console.warn('[Dispatch Notify] 缺少 host header，跳過呼叫 dispatch');
      return;
    }

    const dispatchUrl = `${proto}://${host}/.netlify/functions/dispatch`;
    const orderPayload = insertedRow || {
      booking_id: String(bookingId),
      status: 'open',
      pickup: stripTunnelSuffix(String(bookingData.pickup || '').trim()),
      dropoff: stripTunnelSuffix(String(bookingData.dropoff || '').trim()),
      car_type: String(bookingData.carType || bookingData.selectedCarName || '的士').trim(),
      estimated_fare: Number(bookingData.totalFare) || 0,
      passengers: String(bookingData.passengers || '1 人').trim(),
      luggages: String(bookingData.luggages || '0 件').trim(),
      remarks: String(bookingData.remarks || '').trim(),
      customer_message: dedupeRouteTunnelSuffixes(String(bookingData.customerMessage || '').trim()),
      is_staff_order: Boolean(bookingData.isStaffOrder || bookingData.isInternalBooking),
      staff_name: String(bookingData.staffName || '').trim()
    };

    const res = await fetch(dispatchUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'notify_new_order',
        bookingId: String(bookingId),
        order: orderPayload
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[Dispatch Notify] 呼叫 dispatch 失敗 (${res.status}):`, errText);
    } else {
      console.log('✅ 已觸發 dispatch notify_new_order，bookingId:', bookingId);
    }
  } catch (e) {
    console.warn('[Dispatch Notify] 觸發推播時出錯（不阻斷落單）：', e.message || e);
  }
}

async function cancelConvertedInstantOrder(instantBookingId, newBookingId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !instantBookingId) {
    console.warn('[ConvertInstant] 缺少 Supabase 設定或 instantBookingId，已跳過');
    return;
  }
  const cleanId = String(instantBookingId).trim().replace(/^#/, '');
  if (!cleanId) return;

  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  try {
    const getRes = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=*`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
        }
      }
    );
    const rows = getRes.ok ? await getRes.json().catch(() => []) : [];
    const existingRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;

    const patchRes = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}`,
      {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify({
          status: 'cancelled',
          remarks: existingRow && existingRow.remarks
            ? `${existingRow.remarks}（已轉為預約單 #${newBookingId}）`
            : `已轉為預約單 #${newBookingId}`
        })
      }
    );

    if (patchRes.ok) {
      console.log(`✅ 已將即時單 #${cleanId} 標記為 cancelled（轉為預約單 #${newBookingId}）`);
    }

    if (existingRow && !SKIP_EXTERNAL_NOTIFY) {
      if (existingRow.discord_message_id) {
        await deleteDiscordMessage(existingRow.discord_message_id, 'instant');
      }
      if (existingRow.telegram_message_id) {
        await deleteTelegramMessage(existingRow.telegram_message_id, 'instant');
      }
    }
  } catch (e) {
    console.warn('[ConvertInstant] 取消舊即時單出錯：', e.message || e);
  }
}

function normalizePhone(input) {
  const raw = String(input || '').trim();
  if (!raw) return { display: '', tel: '', wa: '' };

  const hasPlus = raw.charAt(0) === '+';
  let clean = raw.replace(/[^\d]/g, '');
  if (!clean) return { display: raw, tel: '', wa: '' };

  if (clean.indexOf('00') === 0) clean = clean.substring(2);

  let intl = '';
  if (hasPlus) {
    intl = '+' + clean;
  } else if (clean.length === 8) {
    intl = '+852' + clean;
  } else if (clean.length === 11 && clean.indexOf('852') === 0) {
    intl = '+' + clean;
  } else if (clean.length === 13 && clean.indexOf('86') === 0) {
    intl = '+' + clean;
  } else if (clean.length === 12 && clean.indexOf('86') === 0) {
    intl = '+' + clean;
  } else if (clean.length === 11 && clean.charAt(0) === '1') {
    intl = '+86' + clean;
  } else {
    intl = clean;
  }

  return {
    display: raw,
    tel: intl,
    wa: intl.replace(/^\+/, '')
  };
}

function formatPhoneLinksForPlatform(body, platform = 'discord') {
  if (!body) return body;
  let result = String(body);

  function renderPhoneToken(labelText, telOrRaw) {
    const p = normalizePhone(telOrRaw || labelText);
    const intlPhone = p.tel
      ? (p.tel.startsWith('+') ? p.tel : '+' + p.tel)
      : '';

    if (platform === 'telegram') {
      return '📞 **' + (intlPhone || labelText) + '**';
    }

    if (!p.tel) return labelText;
    return '📞 **<tel:' + intlPhone + '>**';
  }

  result = result.replace(/📞\s*\*\*\[([^\]]+)\]\(tel:([^)]+)\)\*\*/g, function(_, label, tel) {
    return renderPhoneToken(label, tel);
  });

  result = result.replace(/📞\s*\[([^\]]+)\]\(tel:([^)]+)\)/g, function(_, label, tel) {
    return renderPhoneToken(label, tel);
  });

  result = result.replace(/📞\s*(\+?\d[\d\s\-]{6,})/g, function(match, phone, offset) {
    const after = result.slice(offset + match.length);
    if (after.startsWith('](') || after.startsWith('**](')) return match;
    return renderPhoneToken(phone, phone);
  });

  return result;
}

function insertBookingIdAfterFare(text, bookingId) {
  if (!bookingId) return text;
  if (text.indexOf('🆔') >= 0) return text;
  const lines = text.split('\n');
  let insertIndex = -1;

  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf('📝 備注：') >= 0 || lines[i].indexOf('📝 Remarks:') >= 0) {
      insertIndex = i + 1;
      break;
    }
  }

  if (insertIndex === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].indexOf('💰') >= 0) {
        insertIndex = i + 1;
        break;
      }
    }
  }

  const idLine = '🆔 `' + bookingId + '`';
  if (insertIndex >= 0) {
    lines.splice(insertIndex, 0, idLine);
  } else {
    lines.push(idLine);
  }
  return lines.join('\n');
}

function buildChangedFieldsText(changedFields, isInstantOrder = false) {
  if (!changedFields || typeof changedFields !== 'object') return '';
  const keys = Object.keys(changedFields);
  if (keys.length === 0) return '';

  const lines = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (isInstantOrder && (key === 'date' || key === 'time')) continue;
    const f = changedFields[key];
    if (!f) continue;
    if (isInstantOrder && (f.label === '日期' || f.label === '時間')) continue;
    const oldVal = (key === 'dropoff' || key === 'pickup') ? stripTunnelSuffix(f.old || '') : (f.old || '');
    const newVal = (key === 'dropoff' || key === 'pickup') ? stripTunnelSuffix(f.new || '') : (f.new || '');
    lines.push('- ' + f.label + '：' + (oldVal || '（空）'));
    lines.push('+ ' + f.label + '：' + (newVal || '（空）'));
  }
  if (lines.length === 0) return '';

  const ticks = String.fromCharCode(96, 96, 96);
  return ticks + 'diff\n' + lines.join('\n') + '\n' + ticks;
}

function ensureDateTime(data) {
  if (!data.date || !data.time) {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mi = String(now.getMinutes()).padStart(2, '0');
    data.date = data.date || (yyyy + '-' + mm + '-' + dd);
    data.time = data.time || (hh + ':' + mi);
  }
  return data;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  try {
    const bookingData = JSON.parse(event.body || '{}');

    // 純粹核對管理員 PIN：只驗證並回傳結果，不建單、不寫入資料庫、不發通知
    if (bookingData.action === 'verify-staff-pin') {
      const pinCheck = await verifyStaffOrderCredentials(
        event,
        {
          ...bookingData,
          isStaffOrder: true,
          requireAdmin: true,
          requiredRole: 'admin'
        },
        { forceAdmin: true }
      );
      if (!pinCheck.ok) {
        return err(pinCheck.status || 401, pinCheck.error, {
          locked: Boolean(pinCheck.locked),
          retryAfterSec: pinCheck.retryAfterSec || 0,
          remainingAttempts: pinCheck.remainingAttempts
        });
      }
      return ok({
        success: true,
        verified: true,
        isStaffOrder: true,
        isAdmin: true,
        role: 'admin',
        staffName: pinCheck.staffName
      });
    }

    // 後端再次核對工作人員／管理員 4 位數密碼，通過先寫入 isStaffOrder / staffName
    const staffCheck = await verifyStaffOrderCredentials(event, bookingData);
    if (!staffCheck.ok) {
      return err(staffCheck.status || 401, staffCheck.error, {
        locked: Boolean(staffCheck.locked),
        retryAfterSec: staffCheck.retryAfterSec || 0,
        remainingAttempts: staffCheck.remainingAttempts
      });
    }

    bookingData.isStaffOrder = staffCheck.isStaffOrder;
    bookingData.isInternalBooking = staffCheck.isStaffOrder;
    bookingData.isAdmin = staffCheck.isAdmin;
    bookingData.role = staffCheck.role;
    bookingData.staffName = staffCheck.staffName;

    const rawConvertedId =
      bookingData.convertedFromInstantId ||
      bookingData.fromInstantBookingId ||
      bookingData.instantBookingId ||
      '';
    const convertedFromInstantId = rawConvertedId
      ? String(rawConvertedId).trim().replace(/^#/, '')
      : null;
    const incomingBookingId = convertedFromInstantId ? null : (bookingData.bookingId || null);
    const changedFields = bookingData.changedFields || null;
    const isInstantOrder = bookingData.orderType === 'instant';
    const isEdit = !!incomingBookingId;

    const channelType = isInstantOrder ? 'instant' : 'booking';

    ensureDateTime(bookingData);

    if (incomingBookingId && !isInstantOrder) {
      const existing = await findExistingBooking(incomingBookingId);
      if (existing) {
        const oldDiscordId = existing.discordMessageId || (bookingData.oldDiscordMessageId ? String(bookingData.oldDiscordMessageId) : null);
        const oldTelegramId = existing.telegramMessageId || (bookingData.oldTelegramMessageId ? String(bookingData.oldTelegramMessageId) : null);
        await updateGoogleCalendar(existing, bookingData);
        if (!SKIP_EXTERNAL_NOTIFY) {
          await updateDiscordNotification({ ...existing, discordMessageId: oldDiscordId }, bookingData, changedFields, channelType);
          await updateTelegramNotification({ ...existing, telegramMessageId: oldTelegramId }, bookingData, changedFields, channelType);
        }
        return ok({
          success: true,
          bookingId: incomingBookingId,
          updated: true,
          isStaffOrder: bookingData.isStaffOrder,
          isAdmin: bookingData.isAdmin,
          role: bookingData.role,
          staffName: bookingData.staffName
        });
      }
    }

    if (isInstantOrder) {
      const instantBookingId = incomingBookingId || generateBookingId();

      let discordMsgId = null;
      let tgResult = null;

      if (!SKIP_EXTERNAL_NOTIFY) {
        const dbIds = isEdit ? await getInstantOrderMessageIds(instantBookingId) : { discordMessageId: null, telegramMessageId: null };
        const oldDiscordMsgId = dbIds.discordMessageId || (bookingData.oldDiscordMessageId ? String(bookingData.oldDiscordMessageId) : null);
        const oldTelegramMsgId = dbIds.telegramMessageId || (bookingData.oldTelegramMessageId ? String(bookingData.oldTelegramMessageId) : null);

        discordMsgId = await sendDiscordNotification(bookingData, instantBookingId, true, isEdit, changedFields, channelType);
        const tgMsg = buildDiscordMessage(bookingData, instantBookingId, isEdit === true, changedFields || null, 'telegram');
        tgResult = await sendTelegramNotification(tgMsg, channelType);

        if (isEdit) {
          if (discordMsgId && oldDiscordMsgId && String(discordMsgId) !== String(oldDiscordMsgId)) {
            await deleteDiscordMessage(oldDiscordMsgId, channelType);
          }
          if (tgResult && tgResult.success && oldTelegramMsgId && String(tgResult.messageId) !== String(oldTelegramMsgId)) {
            await deleteTelegramMessage(oldTelegramMsgId, channelType);
          }
        }
      }

      let insertedInstantRow = null;
      try {
        if (!isEdit) {
          insertedInstantRow = await syncInstantOrderToSupabase(
            bookingData,
            instantBookingId,
            discordMsgId || null,
            (tgResult && tgResult.messageId) || null
          );
          await notifyNewInstantOrderDispatch(event, bookingData, instantBookingId, insertedInstantRow);
        } else {
          await patchInstantOrderInSupabase(
            bookingData,
            instantBookingId,
            discordMsgId || null,
            (tgResult && tgResult.messageId) || null
          );
        }
      } catch (dbErr) {
        console.error('[Supabase Sync] 寫入／更新失敗（不阻斷落單）：', dbErr.message || dbErr);
      }

      return ok({
        success: true,
        bookingId: instantBookingId,
        updated: isEdit,
        isStaffOrder: bookingData.isStaffOrder,
        isAdmin: bookingData.isAdmin,
        role: bookingData.role,
        staffName: bookingData.staffName
      });
    }

    const newBookingId = incomingBookingId || generateBookingId();
    const calendarEvent = await addToGoogleCalendar(bookingData, newBookingId, null);

    let discordMessageId = null;
    let tgResult = null;

    if (!SKIP_EXTERNAL_NOTIFY) {
      discordMessageId = await sendDiscordNotification(bookingData, newBookingId, true, isEdit, changedFields, channelType);
      const tgMsg = buildDiscordMessage(bookingData, newBookingId, isEdit === true, changedFields || null, 'telegram');
      tgResult = await sendTelegramNotification(tgMsg, channelType);
    }

    if (calendarEvent && calendarEvent.id) {
      await patchCalendarMessageIds(
        calendarEvent.id,
        discordMessageId || null,
        (tgResult && tgResult.messageId) || null
      );
    }

    let instantIdToCancel = convertedFromInstantId;

    if (!instantIdToCancel && newBookingId && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
        const cleanLookupId = String(newBookingId).trim().replace(/^#/, '');
        const checkRes = await fetch(
          `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanLookupId)}&select=booking_id,status&limit=1`,
          {
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
            }
          }
        );
        const checkRows = checkRes.ok ? await checkRes.json().catch(() => []) : [];
        if (Array.isArray(checkRows) && checkRows[0] && checkRows[0].status === 'open') {
          instantIdToCancel = String(checkRows[0].booking_id).trim();
        }
      } catch {}
    }

    if (instantIdToCancel) {
      await cancelConvertedInstantOrder(instantIdToCancel, newBookingId);
    }

    return ok({
      success: true,
      bookingId: newBookingId,
      updated: isEdit || !!instantIdToCancel,
      isStaffOrder: bookingData.isStaffOrder,
      isAdmin: bookingData.isAdmin,
      role: bookingData.role,
      staffName: bookingData.staffName
    });

  } catch (error) {
    console.error('處理訂單時出錯：', error);
    return err(500, error.message);
  }
};

function convertToTelegramHtml(text) {
  if (!text) return '';
  let result = String(text);

  result = result.replace(/```(\w*)\n?([\s\S]*?)```/g, function(m, lang, code) {
    return String(code).trim();
  });

  result = result.replace(/`([^`]+)`/g, '<code>$1</code>');

  result = result.replace(/\*\*\[([^\]]+)\]\(<([^>]+)>\)\*\*/g, function(m, text, url) {
    return '<a href="' + url + '"><b>' + text + '</b></a>';
  });
  result = result.replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, function(m, text, url) {
    return '<a href="' + url + '"><b>' + text + '</b></a>';
  });

  result = result.replace(/\[([^\]]+)\]\(<([^>]+)>\)/g, function(m, text, url) {
    return '<a href="' + url + '">' + text + '</a>';
  });
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function(m, text, url) {
    return '<a href="' + url + '">' + text + '</a>';
  });

  result = result.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');

  const placeholders = [];
  result = result.replace(/<a href="[^"]+">[\s\S]*?<\/a>|<b>[^<]+<\/b>|<code>[^<]+<\/code>/g, function(m) {
    placeholders.push(m);
    return '\u0000' + (placeholders.length - 1) + '\u0000';
  });

  result = result.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  result = result.replace(/\u0000(\d+)\u0000/g, function(_, idx) {
    return placeholders[parseInt(idx, 10)];
  });

  return result;
}

async function sendTelegramNotification(message, channelType = 'booking') {
  const chatId = channelType === 'instant' ? TELEGRAM_CHAT_ID_INSTANT : TELEGRAM_CHAT_ID_BOOKING;

  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    return { success: false, messageId: null };
  }

  const url = 'https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/sendMessage';
  const htmlMessage = convertToTelegramHtml(dedupeRouteTunnelSuffixes(message));

  const MAX_LEN = 4000;
  const chunks = [];
  let remaining = htmlMessage;
  while (remaining.length > MAX_LEN) {
    let cut = remaining.lastIndexOf('\n', MAX_LEN);
    if (cut < MAX_LEN / 2) cut = MAX_LEN;
    chunks.push(remaining.substring(0, cut));
    remaining = remaining.substring(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);

  let allSuccess = true;
  let firstMessageId = null;

  for (let i = 0; i < chunks.length; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunks[i],
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      });
      const data = await res.json();
      if (data.ok) {
        if (i === 0) firstMessageId = data.result.message_id;
      } else {
        allSuccess = false;
      }
      if (i < chunks.length - 1) {
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch {
      allSuccess = false;
    }
  }

  return { success: allSuccess, messageId: firstMessageId };
}

async function deleteTelegramMessage(messageId, channelType = 'booking') {
  const chatId = channelType === 'instant' ? TELEGRAM_CHAT_ID_INSTANT : TELEGRAM_CHAT_ID_BOOKING;
  const msgIdNum = parseInt(String(messageId || '').trim(), 10);

  if (!Number.isFinite(msgIdNum) || msgIdNum <= 0 || !TELEGRAM_BOT_TOKEN || !chatId) return false;

  const url = 'https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/deleteMessage';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: msgIdNum
      })
    });
    const data = await res.json();
    return Boolean(data.ok || /message to delete not found|message can't be deleted/i.test(String(data.description || '')));
  } catch {
    return false;
  }
}

async function updateTelegramNotification(existing, data, changedFields, channelType) {
  const oldMessageId = existing.telegramMessageId;

  const message = buildDiscordMessage(data, existing.bookingId, true, changedFields || null, 'telegram');
  const result = await sendTelegramNotification(message, channelType);

  if (!result.success) {
    return;
  }

  if (oldMessageId && String(oldMessageId) !== String(result.messageId)) {
    await deleteTelegramMessage(oldMessageId, channelType);
  }

  await patchCalendarMessageIds(existing.eventId, null, result.messageId);
}

async function findExistingBooking(bookingId) {
  const calendar = getCalendarClient();
  const cleanId = String(bookingId || '').trim().replace(/^#/, '');
  if (!cleanId) return null;

  const res = await calendar.events.list({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    privateExtendedProperty: ['bookingId=' + cleanId],
    singleEvents: true,
    maxResults: 5
  });
  let items = res.data.items || [];
  if (items.length === 0) {
    const fallback = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      q: cleanId,
      singleEvents: true,
      maxResults: 10
    });
    items = (fallback.data.items || []).filter(function(ev) {
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      return String(priv.bookingId || '').trim() === cleanId;
    });
  }
  if (items.length === 0) return null;
  const ev = items[0];
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  return {
    eventId: ev.id,
    bookingId: cleanId,
    discordMessageId: priv.discordMessageId || null,
    telegramMessageId: priv.telegramMessageId || null
  };
}

async function getInstantOrderMessageIds(bookingId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) {
    return { discordMessageId: null, telegramMessageId: null };
  }
  const cleanId = String(bookingId).trim().replace(/^#/, '');
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  try {
    const res = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=discord_message_id,telegram_message_id&limit=1`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
        }
      }
    );
    const rows = res.ok ? await res.json().catch(() => []) : [];
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    return {
      discordMessageId: row && row.discord_message_id ? String(row.discord_message_id) : null,
      telegramMessageId: row && row.telegram_message_id ? String(row.telegram_message_id) : null
    };
  } catch {
    return { discordMessageId: null, telegramMessageId: null };
  }
}

function buildCalendarEvent(data, bookingId, discordMessageId) {
  const startTime = new Date(data.date + 'T' + data.time + ':00+08:00');
  const endTime = new Date(startTime);
  endTime.setMinutes(endTime.getMinutes() + 60);

  const isStaffOrder = Boolean(data.isStaffOrder || data.isInternalBooking);
  const staffLabel = isStaffOrder && data.staffName ? `（${data.staffName}）` : '';
  const bookingSourceMark = isStaffOrder
    ? `\n\n[網站預約] 👤 工作人員落單${staffLabel}`
    : '\n\n[網站預約]';

  let description = data.fullMessage || data.customerMessage
    || ('📞 電話：' + data.phone + '\n📍 ' + data.pickup + ' → ' + data.dropoff);

  description = dedupeRouteTunnelSuffixes(description)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\(tel:[^)]+\)/g, '$1')
    .replace(/\[WhatsApp\]\(<([^>]+)>\)/g, 'WhatsApp：$1')
    .replace(/^⚡ 即時訂單 ⚡\n\n/m, '')
    .replace(/\n\n🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴$/, '')
    .replace(/\n\n🔸🔸🔸🔸🔸🔸🔸🔸🔸🔸🔸🔸$/, '');

  const cleanPhone = String(data.phone || '').replace(/\D/g, '');
  const stopoversStr = Array.isArray(data.stopoverTexts)
    ? data.stopoverTexts.map(function(s) {
        return stripTunnelSuffix(String(s).replace(/中途站\d+:\s*/, ''));
      }).join('、')
    : (typeof data.stopover === 'string' && data.stopover.trim() ? stripTunnelSuffix(data.stopover.trim()) : '');

  if (stopoversStr && description.indexOf('🛑有中途站') < 0) {
    description = '🛑有中途站\n' + description;
  }

  description = insertBookingIdAfterFare(description, bookingId);

  const cleanPickup = stripTunnelSuffix(data.pickup || '');
  const cleanDropoff = stripTunnelSuffix(data.dropoff || '');

  const privateProps = {
    bookingId: bookingId,
    phone: cleanPhone,
    pickup: cleanPickup,
    dropoff: cleanDropoff,
    stopovers: stopoversStr,
    date: data.date || '',
    time: data.time || '',
    flightNo: data.flightNo || '',
    passengers: data.passengers || '',
    luggages: data.luggages || '',
    hasPet: data.hasPet ? 'true' : 'false',
    hasWheelchair: data.hasWheelchair ? 'true' : 'false',
    remarks: data.remarks || '',
    payments: data.paymentMethod || '',
    contactTitle: data.title || '',
    contactSurname: data.surname || '',
    isWechatCustomer: data.isWechatCustomer ? 'true' : 'false',
    carDisplayText: data.carType || '',
    feeMode: data.feeMode || '',
    baseFare: String(data.currentBaseFare || 0),
    tunnelFee: String(data.currentTunnelFee || 0),
    surcharge: String(data.surcharge || 0),
    selectedFareMode: String(data.selectedFareMode || 'normal'),
    selectedCarName: String(data.selectedCarName || ''),
    orderType: data.orderType || 'booking',
    isStaffOrder: isStaffOrder ? 'true' : 'false',
    staffName: isStaffOrder ? String(data.staffName || '') : ''
  };
  if (discordMessageId) privateProps.discordMessageId = String(discordMessageId);

  return {
    summary: '🚕 ' + cleanPickup + ' → ' + cleanDropoff + ' - ' + (data.carType || '的士預約'),
    description: description + bookingSourceMark,
    start: { dateTime: startTime.toISOString(), timeZone: 'Asia/Hong_Kong' },
    end: { dateTime: endTime.toISOString(), timeZone: 'Asia/Hong_Kong' },
    colorId: '10',
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] },
    extendedProperties: { private: privateProps }
  };
}

async function addToGoogleCalendar(data, bookingId, discordMessageId) {
  const calendar = getCalendarClient();
  const resource = buildCalendarEvent(data, bookingId, discordMessageId);
  const result = await calendar.events.insert({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    resource: resource,
    sendUpdates: 'none'
  });
  return result.data;
}

async function updateGoogleCalendar(existing, data) {
  const calendar = getCalendarClient();
  const resource = buildCalendarEvent(data, existing.bookingId, existing.discordMessageId);

  if (existing.telegramMessageId) {
    if (!resource.extendedProperties) resource.extendedProperties = {};
    if (!resource.extendedProperties.private) resource.extendedProperties.private = {};
    resource.extendedProperties.private.telegramMessageId = String(existing.telegramMessageId);
  }

  const result = await calendar.events.patch({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    eventId: existing.eventId,
    resource: resource,
    sendUpdates: 'none'
  });
  return result.data;
}

async function patchCalendarMessageIds(eventId, discordMessageId, telegramMessageId) {
  try {
    const calendar = getCalendarClient();
    const ev = await calendar.events.get({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      eventId: eventId
    });
    const existing = (ev.data.extendedProperties && ev.data.extendedProperties.private) || {};
    const merged = Object.assign({}, existing);

    if (discordMessageId !== null && discordMessageId !== undefined) {
      merged.discordMessageId = String(discordMessageId);
    }
    if (telegramMessageId !== null && telegramMessageId !== undefined) {
      merged.telegramMessageId = String(telegramMessageId);
    }

    await calendar.events.patch({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      eventId: eventId,
      resource: { extendedProperties: { private: merged } }
    });
  } catch (e) {
    console.error('回寫 message IDs 失敗：', e);
  }
}

function buildDiscordMessage(data, bookingId, isUpdate, changedFields, platform = 'discord') {
  let body = dedupeRouteTunnelSuffixes(data.fullMessage || data.description || '收到新訂單');

  let stopoversStr = '';
  if (Array.isArray(data.stopoverTexts)) {
    stopoversStr = data.stopoverTexts.map(function(s) {
      return stripTunnelSuffix(String(s).replace(/中途站\d+:\s*/, ''));
    }).join('、');
  } else if (typeof data.stopover === 'string' && data.stopover.trim()) {
    stopoversStr = stripTunnelSuffix(data.stopover.trim());
  }

  if (stopoversStr && body.indexOf('🛑有中途站') < 0) {
    body = '🛑有中途站\n' + body;
  }

  const isInstantOrder = (body.indexOf('⚡ 即時訂單 ⚡') >= 0) || (data.orderType === 'instant');
  const isStaffOrder = Boolean(data.isStaffOrder || data.isInternalBooking);

  if (isStaffOrder && data.staffName && body.indexOf('工作人員落單') < 0) {
    body += '\n👤 工作人員落單：' + data.staffName;
  }

  if (isUpdate) {
    const now = new Date().toLocaleString('zh-HK', {
      timeZone: 'Asia/Hong_Kong',
      hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    });
    let header = '🔄 **【訂單已修改】** _(' + now + ')_\n';

    const diffText = buildChangedFieldsText(changedFields, isInstantOrder);
    if (diffText) {
      header += '\n**修改內容：**\n' + diffText + '\n\n';
    } else {
      header += '\n_（未能偵測具體修改欄位）_\n\n';
    }
    header += '**最新訂單內容：**\n';
    body = header + body;
  }

  body = body.replace(/🔸/g, '🔴');
  body = insertBookingIdAfterFare(body, bookingId);
  body = formatPhoneLinksForPlatform(body, platform);

  if (!isInstantOrder && bookingId && body.indexOf('查看/修改訂單') < 0) {
    body = body.replace(
      new RegExp('🆔\\s*`' + bookingId + '`', 'g'),
      '🆔 `' + bookingId + '` | [📋 查看/修改訂單](<https://hktaxiservice.netlify.app/booking.html?edit=' + bookingId + '>)'
    );
  }

  return dedupeRouteTunnelSuffixes(body);
}

async function fetchWithRetry(url, options, maxRetries) {
  maxRetries = maxRetries || 3;
  let lastResponse = null;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;

      if (res.status === 429) {
        const waitMs = (attempt + 1) * 3000;
        await new Promise(function(r) { setTimeout(r, waitMs); });
        lastResponse = res;
        continue;
      }
      if (res.status >= 500) {
        const waitMs = (attempt + 1) * 2000;
        await new Promise(function(r) { setTimeout(r, waitMs); });
        lastResponse = res;
        continue;
      }
      return res;
    } catch (e) {
      if (attempt < maxRetries - 1) {
        const waitMs = (attempt + 1) * 2000;
        await new Promise(function(r) { setTimeout(r, waitMs); });
        continue;
      }
      throw e;
    }
  }
  return lastResponse;
}

async function sendDiscordNotification(data, bookingId, waitForId, isUpdate, changedFields, channelType = 'booking') {
  const webhookUrl = channelType === 'instant' ? DISCORD_WEBHOOK_INSTANT : DISCORD_WEBHOOK_BOOKING;

  if (!webhookUrl) {
    return null;
  }

  const randomDelay = Math.floor(Math.random() * 800);
  await new Promise(function(r) { setTimeout(r, randomDelay); });

  const message = buildDiscordMessage(data, bookingId, isUpdate === true, changedFields || null, 'discord');
  const reqBody = JSON.stringify({ content: message, flags: 4 });

  if (waitForId) {
    const urlWithWait = webhookUrl + (webhookUrl.indexOf('?') >= 0 ? '&' : '?') + 'wait=true';
    try {
      const res = await fetchWithRetry(urlWithWait, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: reqBody
      }, 3);
      if (res && res.ok) {
        const json = await res.json();
        return json.id ? String(json.id) : null;
      }
    } catch {}
  }

  try {
    await fetchWithRetry(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody
    }, 3);
    return null;
  } catch {
    return null;
  }
}

async function deleteDiscordMessage(messageId, channelType = 'booking') {
  const cleanMsgId = String(messageId || '').trim();
  if (!cleanMsgId) return false;
  const webhookUrl = channelType === 'instant' ? DISCORD_WEBHOOK_INSTANT : DISCORD_WEBHOOK_BOOKING;

  if (!webhookUrl) return false;

  const wh = parseDiscordWebhook(webhookUrl);
  if (!wh) return false;

  const deleteUrl = 'https://discord.com/api/webhooks/' + wh.id + '/' + wh.token + '/messages/' + encodeURIComponent(cleanMsgId);
  try {
    const res = await fetchWithRetry(deleteUrl, { method: 'DELETE' }, 2);
    return Boolean(res && (res.ok || res.status === 404));
  } catch {
    return false;
  }
}

async function updateDiscordNotification(existing, data, changedFields, channelType) {
  const oldMessageId = existing.discordMessageId;
  const newMessageId = await sendDiscordNotification(data, existing.bookingId, true, true, changedFields, channelType);

  if (!newMessageId) {
    return;
  }
  if (oldMessageId && String(oldMessageId) !== String(newMessageId)) {
    await deleteDiscordMessage(oldMessageId, channelType);
  }
  await patchCalendarMessageIds(existing.eventId, newMessageId, null);
}
