const { google } = require('googleapis');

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
    }
    return { locked: false, remainingMs: 0, failCount: rec ? Number(rec.fail_count) || 0 : 0 };
  } catch {
    const mem = memoryLookupRateLimits.get(rateKey);
    if (mem && mem.lockedUntil && mem.lockedUntil > nowMs) {
      return {
        locked: true,
        remainingMs: mem.lockedUntil - nowMs,
        failCount: mem.failCount || MAX_LOOKUP_ATTEMPTS
      };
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

function getCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error('缺少 GOOGLE_SERVICE_ACCOUNT 環境變數');
  if (!process.env.GOOGLE_CALENDAR_ID) throw new Error('缺少 GOOGLE_CALENDAR_ID 環境變數');
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT),
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
}

function extractPhoneFromDescription(description) {
  if (!description) return '';
  const m = description.match(/📞\s*電話[：:]\s*([+\d\s\-()]+)/);
  if (!m) return '';
  return String(m[1]).replace(/\D/g, '');
}

function cleanPhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  if (digits.length > 8 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return digits;
}

function isPhoneMatched(storedPhoneRaw, inputPhoneRaw) {
  const stored = cleanPhone(storedPhoneRaw);
  const input = cleanPhone(inputPhoneRaw);
  if (!stored || !input) return false;
  if (input.length === 4 && /^\d{4}$/.test(input)) {
    return stored.length >= 4 && stored.slice(-4) === input;
  }
  return stored === input || (stored.length >= 4 && input.length >= 4 && stored.slice(-4) === input.slice(-4));
}

function extractStopoversFromDescription(description) {
  if (!description) return '';

  const m = description.match(/🛑\s*中途站[：:]\s*([^\n]+)/);
  if (m) return m[1].trim();

  const routeMatch = description.match(/（經\s*([^）]+)）/);
  if (routeMatch) return routeMatch[1].trim();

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
    const inputPhone = String(body.phone || '').replace(/\D/g, '');
    const inputAccessKey = String(body.accessKey || '').trim();

    if (!inputBookingId || !/^\d{4}$/.test(inputBookingId)) {
      return err(400, '請輸入 4 位數字預約編號');
    }

    const internalKey = process.env.INTERNAL_ACCESS_KEY || '';
    const isInternalAccess = Boolean(inputAccessKey && internalKey && inputAccessKey === internalKey);

    if (!isInternalAccess && !inputPhone) {
      return err(400, '請輸入電話號碼或最後 4 位數字');
    }

    const clientIp = getClientIp(event);
    const rateKey = `lookup:${clientIp}:${inputBookingId}`;

    if (!isInternalAccess) {
      const lockState = await checkLookupRateLimit(rateKey);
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
    }

    const calendar = getCalendarClient();

    const res = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      privateExtendedProperty: ['bookingId=' + inputBookingId],
      maxResults: 1
    });

    const items = res.data.items || [];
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

      await clearLookupRateLimit(rateKey);
    }

    // ===== 取消預約單 =====
    if (action === 'cancel') {
      const currentStatus = String(ext.status || ext.dispatchStatus || '').trim().toLowerCase();
      if (currentStatus === 'cancelled' || currentStatus === 'canceled') {
        return ok({
          success: true,
          alreadyCancelled: true,
          bookingId: inputBookingId,
          message: '此預約訂單已經取消'
        });
      }

      const nextSummary = String(ev.summary || '').startsWith('❌ 【已取消】')
        ? String(ev.summary || '')
        : '❌ 【已取消】 ' + String(ev.summary || '');

      const cancelNote = '\n❌ 客人已自行取消訂單（' + new Date().toLocaleString('zh-HK', { timeZone: 'Asia/Hong_Kong', hour12: false }) + '）';
      const nextDescription = String(ev.description || '').includes('客人已自行取消訂單')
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
              dispatchStatus: 'cancelled'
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
        date: ext.date || '',
        time: ext.time || '',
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
        feeMode: ext.feeMode || '',
        baseFare: parseInt(ext.baseFare || '0', 10) || 0,
        tunnelFee: parseInt(ext.tunnelFee || '0', 10) || 0,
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
        date: '',
        time: '',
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
        surcharge: 0,
        selectedFareMode: 'normal',
        selectedCarName: '',
        totalFare: 0,
        status: ext.status || 'pending',
        isLegacy: true
      };
    }

    return ok({
      success: true,
      bookingId: inputBookingId,
      orderData: orderData,
      isInternalAccess: isInternalAccess
    });

  } catch (error) {
    console.error('[Lookup] 出錯：', error);
    return err(500, error.message);
  }
};
