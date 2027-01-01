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
function isEnvFlagTrue(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}
const SKIP_EXTERNAL_NOTIFY = isEnvFlagTrue(process.env.SKIP_EXTERNAL_NOTIFY);
const SKIP_DISCORD_NOTIFY = SKIP_EXTERNAL_NOTIFY || isEnvFlagTrue(process.env.SKIP_DISCORD_NOTIFY);
const SKIP_TELEGRAM_NOTIFY = SKIP_EXTERNAL_NOTIFY || isEnvFlagTrue(process.env.SKIP_TELEGRAM_NOTIFY);
const SKIP_WHATSAPP_NOTIFY = SKIP_EXTERNAL_NOTIFY || isEnvFlagTrue(process.env.SKIP_WHATSAPP_NOTIFY);

function getGreenApiUrl() {
  return String(process.env.GREEN_API_URL || 'https://api.green-api.com').replace(/\/+$/, '');
}
function getGreenApiIdInstance() {
  return String(process.env.GREEN_API_ID_INSTANCE || '').trim();
}
function getGreenApiToken() {
  return String(process.env.GREEN_API_TOKEN || '').trim();
}
function getWhatsappChatIdInstant() {
  return String(process.env.WHATSAPP_CHAT_ID_INSTANT || '').trim();
}
function getWhatsappChatIdBooking() {
  return String(process.env.WHATSAPP_CHAT_ID_BOOKING || '').trim();
}

const APP_SECRET_KEYS = [
  'GOOGLE_SERVICE_ACCOUNT',
  'GREEN_API_URL',
  'GREEN_API_ID_INSTANCE',
  'GREEN_API_TOKEN',
  'WHATSAPP_CHAT_ID_INSTANT',
  'WHATSAPP_CHAT_ID_BOOKING',
  'TEST_WHATSAPP_CHAT_ID_INSTANT',
  'TEST_WHATSAPP_CHAT_ID_BOOKING'
];
let _appSecretsLoadedAtMs = 0;
const APP_SECRETS_CACHE_TTL_MS = 10 * 60 * 1000;

async function ensureAppSecretsLoaded() {
  const sbUrl = String(process.env.SUPABASE_URL || '').trim();
  const sbKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!sbUrl || !sbKey) return;

  const nowMs = Date.now();
  if (_appSecretsLoadedAtMs > 0 && (nowMs - _appSecretsLoadedAtMs) < APP_SECRETS_CACHE_TTL_MS) {
    return;
  }

  const missingKeys = APP_SECRET_KEYS.filter((k) => !String(process.env[k] || '').trim());
  if (missingKeys.length === 0) {
    _appSecretsLoadedAtMs = nowMs;
    return;
  }

  try {
    const cleanUrl = sbUrl.replace(/\/+$/, '');
    const inList = missingKeys.join(',');
    const res = await fetch(
      `${cleanUrl}/rest/v1/app_secrets?key=in.(${encodeURIComponent(inList)})&select=key,value`,
      {
        headers: {
          apikey: sbKey,
          Authorization: `Bearer ${sbKey}`
        }
      }
    );
    if (!res.ok) return;
    const rows = await res.json().catch(() => []);
    if (Array.isArray(rows)) {
      rows.forEach((r) => {
        if (r && r.key && r.value !== undefined && r.value !== null) {
          const val = String(r.value).trim();
          if (val && !String(process.env[r.key] || '').trim()) {
            process.env[r.key] = val;
          }
        }
      });
    }
    _appSecretsLoadedAtMs = nowMs;
  } catch (e) {
    console.warn('[AppSecrets] 讀取 Supabase app_secrets 失敗：', e && e.message ? e.message : e);
  }
}


// ===== 測試模式自動分流 + ALLOW_TEST_TO_PROD 隨時發測試單俾正式版同事 =====
const TEST_REMARK_MARKER_RE = /(?:^|[^a-zA-Z])test(?=$|[^a-zA-Z])|【測試】|\[測試\]|測試/i;
const TEST_TAG_ONLY_RE = /【測試】|\[測試\]/i;

function isTestSiteRuntime(event = null) {
  if (String(process.env.IS_TEST_SITE || '').trim().toLowerCase() === 'true') return true;
  if (String(process.env.SITE_MODE || '').trim().toLowerCase() === 'test') return true;
  const hostHint = String(
    (event && event.headers && (event.headers['x-forwarded-host'] || event.headers.host || event.headers.Host)) || ''
  );
  const envStr = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.SITE_NAME, hostHint].join(' ');
  return /hktaxiservice-test/i.test(envStr);
}

function isAllowTestToProdEnabled() {
  const v = String(process.env.ALLOW_TEST_TO_PROD || '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

function isTestBookingPayload(data, existingPriv = null) {
  if (existingPriv && (existingPriv.isTestOrder === 'true' || existingPriv.isTestOrder === true)) return true;
  if (!data || typeof data !== 'object') return false;
  if (data.isTestOrder === true || data.isTestOrder === 'true' || data.is_test_order === true) return true;
  const remarks = String(data.remarks || data.remark || data.note || '').trim();
  if (remarks && TEST_REMARK_MARKER_RE.test(remarks)) return true;
  const pickup = String(data.pickup || '').trim();
  if (pickup && TEST_TAG_ONLY_RE.test(pickup)) return true;
  const fullMsg = String(data.fullMessage || data.customerMessage || '');
  const rm = fullMsg.match(/(?:📝\s*)?(?:備注|備註|Remarks?)[：:]\s*([^\n]+)/i);
  if (rm && rm[1] && TEST_REMARK_MARKER_RE.test(rm[1])) return true;
  if (TEST_TAG_ONLY_RE.test(fullMsg)) return true;
  return false;
}

function ensureTestRemarksIfMissing(data) {
  if (!data || typeof data !== 'object') return;
  const cur = String(data.remarks || '').trim();
  if (!cur) {
    data.remarks = '【測試】';
  } else if (!TEST_REMARK_MARKER_RE.test(cur)) {
    data.remarks = '【測試】' + cur;
  }
}

function resolveExternalTargets(channelType, isTest, isTestSite, allowTestToProd, forceRoute = '') {
  const isBooking = String(channelType || '').trim().toLowerCase() === 'booking';
  const waBase = {
    waUrl: getGreenApiUrl(),
    waIdInstance: getGreenApiIdInstance(),
    waToken: getGreenApiToken()
  };
  const prodTargets = {
    tgToken: TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking ? (TELEGRAM_CHAT_ID_BOOKING || '') : (TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking ? (DISCORD_WEBHOOK_BOOKING || '') : (DISCORD_WEBHOOK_INSTANT || ''),
    ...waBase,
    waChatId: isBooking ? getWhatsappChatIdBooking() : getWhatsappChatIdInstant(),
    routeLabel: 'prod'
  };
  const testOnlyTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking
      ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || '')
      : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking
      ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || '')
      : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || ''),
    ...waBase,
    waChatId: isBooking
      ? String(process.env.TEST_WHATSAPP_CHAT_ID_BOOKING || '').trim()
      : String(process.env.TEST_WHATSAPP_CHAT_ID_INSTANT || '').trim(),
    routeLabel: 'test'
  };
  const testSiteOwnTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking
      ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || TELEGRAM_CHAT_ID_BOOKING || '')
      : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking
      ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || DISCORD_WEBHOOK_BOOKING || '')
      : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || DISCORD_WEBHOOK_INSTANT || ''),
    ...waBase,
    waChatId: isBooking
      ? String(process.env.TEST_WHATSAPP_CHAT_ID_BOOKING || getWhatsappChatIdBooking() || '').trim()
      : String(process.env.TEST_WHATSAPP_CHAT_ID_INSTANT || getWhatsappChatIdInstant() || '').trim(),
    routeLabel: 'test'
  };
  const emptyTargets = { tgToken: '', tgChatId: '', dcWebhook: '', waUrl: '', waIdInstance: '', waToken: '', waChatId: '', routeLabel: 'none' };

  if (isTest) {
    if (isTestSite) {
      if (forceRoute === 'prod') return emptyTargets;
      return testSiteOwnTargets;
    }
    if (forceRoute === 'test') return testOnlyTargets;
    if (forceRoute === 'prod') return prodTargets;
    if (allowTestToProd) return prodTargets;
    return testOnlyTargets;
  }

  if (isTestSite) {
    return emptyTargets;
  }
  return prodTargets;
}

function getEditBaseUrl(isTestSite, allowTestToProd, isTest) {
  if (isTest && isTestSite && !allowTestToProd) {
    return 'https://hktaxiservice-test.netlify.app';
  }
  return 'https://hktaxiservice.netlify.app';
}

function ok(body) {
  return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(body) };
}
function err(code, message, extra) {
  const payload = Object.assign({ success: false, error: message }, extra || {});
  return { statusCode: code, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

const BOOKING_EDIT_CUTOFF_MINUTES = 45;

function extractExistingBookingDepartureMs(existing) {
  const priv = (existing && existing.existingPrivateProps) || {};
  const dm = String(priv.date || '').trim().match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  const tm = String(priv.time || '').trim().match(/(\d{1,2}):(\d{2})/);
  if (dm && tm) {
    const iso = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}T${String(tm[1]).padStart(2, '0')}:${tm[2]}:00+08:00`;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return ms;
  }
  const startRaw = existing && existing.existingStartDateTime ? String(existing.existingStartDateTime).trim() : '';
  if (startRaw) {
    const ms = Date.parse(startRaw);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

function isPendingAdminEditorValid(prevPriv, clientIp) {
  if (!prevPriv || typeof prevPriv !== 'object') return false;
  const pendingName = String(prevPriv.pendingAdminEditorName || '').trim();
  const pendingAtMs = prevPriv.pendingAdminEditorAt ? Date.parse(prevPriv.pendingAdminEditorAt) : NaN;
  if (!pendingName || !Number.isFinite(pendingAtMs)) return false;

  const nowMs = Date.now();
  if ((nowMs - pendingAtMs) < -60000 || (nowMs - pendingAtMs) > 30 * 60 * 1000) {
    return false;
  }

  const pendingIp = String(prevPriv.pendingAdminEditorIp || '').trim();
  const reqIp = String(clientIp || '').trim();
  if (pendingIp && pendingIp !== 'unknown-ip' && reqIp && reqIp !== 'unknown-ip' && pendingIp !== reqIp) {
    return false;
  }
  return true;
}

function generateBookingId() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

const BOOKING_ID_NO_REUSE_DAYS = 180;

async function isBookingIdUsedRecently(candidateId, lookbackDays = BOOKING_ID_NO_REUSE_DAYS) {
  const cleanId = String(candidateId || '').trim().replace(/^#/, '');
  if (!cleanId) return false;
  const cutoffIso = new Date(Date.now() - Math.max(1, Number(lookbackDays) || 180) * 24 * 60 * 60 * 1000).toISOString();

  const checks = [];

  // 1. 檢查 Google Calendar 過去半年內（及未來）有冇用過同一個編號
  if (process.env.GOOGLE_SERVICE_ACCOUNT && process.env.GOOGLE_CALENDAR_ID) {
    checks.push(
      (async () => {
        try {
          const calendar = getCalendarClient();
          const res = await calendar.events.list({
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            privateExtendedProperty: ['bookingId=' + cleanId],
            timeMin: cutoffIso,
            singleEvents: true,
            maxResults: 1
          });
          return Array.isArray(res.data?.items) && res.data.items.length > 0;
        } catch (e) {
          console.warn('[UniqueId] Calendar 檢查失敗（不阻斷落單）：', e.message || e);
          return false;
        }
      })()
    );
  }

  // 2. 檢查 Supabase instant_orders 有冇撞號（覆蓋即時單及最近歸檔紀錄）
  if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    checks.push(
      (async () => {
        try {
          const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
          const res = await fetch(
            `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=booking_id&limit=1`,
            {
              headers: {
                apikey: SUPABASE_SERVICE_ROLE_KEY,
                Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
              }
            }
          );
          if (!res.ok) return false;
          const rows = await res.json().catch(() => []);
          return Array.isArray(rows) && rows.length > 0;
        } catch (e) {
          console.warn('[UniqueId] Supabase 檢查失敗（不阻斷落單）：', e.message || e);
          return false;
        }
      })()
    );
  }

  if (checks.length === 0) return false;
  const results = await Promise.all(checks);
  return results.some(Boolean);
}

async function generateUniqueBookingId(maxAttempts = 8) {
  const tried = new Set();
  for (let i = 0; i < maxAttempts; i++) {
    let candidate = generateBookingId();
    while (tried.has(candidate)) {
      candidate = generateBookingId();
    }
    tried.add(candidate);
    const used = await isBookingIdUsedRecently(candidate, BOOKING_ID_NO_REUSE_DAYS);
    if (!used) return candidate;
    console.log(`[UniqueId] 編號 #${candidate} 於近 ${BOOKING_ID_NO_REUSE_DAYS} 日內已用過，自動重抽 (${i + 1}/${maxAttempts})`);
  }
  return generateBookingId();
}

function stripTunnelSuffix(text) {
  return String(text || '')
    .replace(/\s*[\(（]\s*(?:[^\)）]*(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|尖山|中九龍|中九龍幹線|中九龍繞道|啟德|啟隧|龍升|九龍繞道|青沙|大老山|獅隧|屯赤|屯門公路|吐露港|粉嶺公路|北大嶼山|汲水門|汀九|昂船洲|愉景灣|香港仔|南港島|將軍澳|中環灣仔|屯門赤鱲角|港珠澳|香園圍|落馬洲|皇崗|深圳灣|Cross-Harbour Tunnel|Eastern Harbour Crossing|Western Harbour Crossing|Central Kowloon Route|Tate\'s Cairn Tunnel|Lion Rock Tunnel|Eagle\'s Nest Tunnel|Shing Mun Tunnels|Tuen Mun-Chek Lap Kok Link|Tuen Mun Road|Aberdeen Tunnel|Tai Lam Tunnel|XRL|WHT|EHT|CHT|CKR|TCT|LRT|SMT|TMCLK|TLT|HZMB|HKIA)[^\)）]*)\s*[\)）]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function dedupeRouteTunnelSuffixes(text) {
  let str = String(text || '');
  const collapseParens = function(_, prefix, repeated) {
    const matches = repeated.match(/[\(（][^\)）]+[\)）]/g) || [];
    const seen = [];
    for (const m of matches) {
      const inner = m.slice(1, -1).trim();
      if (inner && !seen.includes(inner)) seen.push(inner);
    }
    return prefix + (seen.length > 0 ? ' （' + seen.join('+') + '）' : '');
  };
  const tunnelRe = '(?:隧|橋|道|線|隧道|大橋|海底隧道|西隧|東隧|紅隧|青馬|大欖|城門|尖山|中九龍|中九龍幹線|中九龍繞道|啟德|啟隧|龍升|九龍繞道|青沙|大老山|獅隧|屯赤|屯門公路|吐露港|粉嶺公路|北大嶼山|汲水門|汀九|昂船洲|愉景灣|香港仔|南港島|將軍澳|中環灣仔|屯門赤鱲角|港珠澳|香園圍|落馬洲|皇崗|深圳灣|Cross-Harbour Tunnel|Eastern Harbour Crossing|Western Harbour Crossing|Central Kowloon Route|Tate\'s Cairn Tunnel|Lion Rock Tunnel|Eagle\'s Nest Tunnel|Shing Mun Tunnels|Tuen Mun-Chek Lap Kok Link|Tuen Mun Road|Aberdeen Tunnel|Tai Lam Tunnel|XRL|WHT|EHT|CHT|CKR|TCT|LRT|SMT|TMCLK|TLT|HZMB|HKIA)';
  str = str.replace(
    new RegExp('(🚕[^\\n→]+→[^\\n]+?)((?:\\s*[\\(（][^\\)）]*' + tunnelRe + '[^\\)）]*[\\)）]){2,})', 'gi'),
    collapseParens
  );
  str = str.replace(
    new RegExp('((?:🏁\\s*(?:終點|Dropoff)[:：]\\s*)[^\\n]+?)((?:\\s*[\\(（][^\\)）]*' + tunnelRe + '[^\\)）]*[\\)）]){2,})', 'gi'),
    collapseParens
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
  const m = String(url).trim().match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

function isFixedFareOrder(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isFixedFare === true || obj.isFixedFare === 'true' || obj.is_fixed_fare === true) return true;
  const fm = String(obj.feeMode || obj.fareMode || obj.fare_mode || obj.discount_mode || '').trim();
  return /一口價/i.test(fm);
}

function resolveInstantFareMode(data) {
  if (isFixedFareOrder(data)) {
    return '一口價';
  }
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

async function syncInstantOrderToSupabase(data, bookingId, discordMessageId, telegramMessageId, whatsappMessageId = null) {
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

  const row = {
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
    remarks: (() => {
      const baseRem = String(data.remarks || '').trim();
      const latNum = Number(data.pickupLat);
      const lngNum = Number(data.pickupLng);
      if (data.pickupIsGps === true && Number.isFinite(latNum) && Number.isFinite(lngNum) && !/\[GPS:/i.test(baseRem)) {
        const gpsTag = `[GPS:${latNum.toFixed(6)},${lngNum.toFixed(6)}]`;
        return baseRem ? `${baseRem} ${gpsTag}` : gpsTag;
      }
      return baseRem;
    })(),
    customer_name: passengerLabel,
    customer_phone: String(data.phone || '').trim(),
    is_staff_order: Boolean(data.isStaffOrder || data.isInternalBooking),
    staff_name: (data.isStaffOrder || data.isInternalBooking)
      ? String(data.staffName || '管理員').trim()
      : null,
    discord_message_id: discordMessageId ? String(discordMessageId) : null,
    telegram_message_id: telegramMessageId ? String(telegramMessageId) : null,
    ...(whatsappMessageId ? { whatsapp_message_id: String(whatsappMessageId) } : {})
  };

  let res = await fetch(`${cleanUrl}/rest/v1/instant_orders`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify(row)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (row.whatsapp_message_id && /whatsapp_message_id|schema cache|column/i.test(errText)) {
      const fallbackRow = Object.assign({}, row);
      delete fallbackRow.whatsapp_message_id;
      res = await fetch(`${cleanUrl}/rest/v1/instant_orders`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(fallbackRow)
      });
      if (!res.ok) {
        const errText2 = await res.text().catch(() => '');
        throw new Error(`Supabase instant_orders 寫入失敗 (${res.status}): ${errText2}`);
      }
    } else {
      throw new Error(`Supabase instant_orders 寫入失敗 (${res.status}): ${errText}`);
    }
  }

  const inserted = await res.json().catch(() => null);
  console.log('✅ 已寫入 Supabase instant_orders，bookingId:', bookingId);
  return Array.isArray(inserted) ? inserted[0] : inserted;
}

async function upsertBookingCalendarSync(data, bookingId, calendarEventId, discordMessageId, telegramMessageId, startIso = null, whatsappMessageId = null) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !calendarEventId || !bookingId) {
    return null;
  }
  try {
    const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
    const passengerLabel =
      [data.contactSurname, data.contactTitle].filter(Boolean).join('') ||
      [data.surname, data.title].filter(Boolean).join('') ||
      '客人';

    const stopoversArr = Array.isArray(data.stopoverTexts)
      ? data.stopoverTexts.map(s => stripTunnelSuffix(String(s).replace(/中途站\d+:\s*/, '')))
      : (typeof data.stopover === 'string' && data.stopover.trim()
          ? data.stopover.split(' / ').map(s => stripTunnelSuffix(s.trim())).filter(Boolean)
          : []);

    let computedStartIso = startIso;
    if (!computedStartIso && data.date && data.time) {
      const parsedDt = new Date(data.date + 'T' + data.time + ':00+08:00');
      if (!Number.isNaN(parsedDt.getTime())) computedStartIso = parsedDt.toISOString();
    }

    const isStaffBooking = data.isInternalBooking === true || data.isStaffOrder === true;
    const resolvedFareMode = resolveInstantFareMode(data);

    const row = {
      calendar_event_id: String(calendarEventId).trim(),
      booking_id: String(bookingId).trim().replace(/^#/, ''),
      status: 'active',
      date: String(data.date || '').trim(),
      time: String(data.time || '').trim(),
      start_iso: computedStartIso || null,
      pickup: stripTunnelSuffix(String(data.pickup || '').trim()),
      dropoff: stripTunnelSuffix(String(data.dropoff || '').trim()),
      stopovers: stopoversArr,
      car_type: String(data.carType || data.selectedCarName || '的士').trim(),
      fare_mode: resolvedFareMode,
      estimated_fare: Number(data.totalFare) || 0,
      tunnel_note: String(data.tunnelNote || '無').trim(),
      passengers: String(data.passengers || '1 人').trim(),
      luggages: String(data.luggages || '0 件').trim(),
      remarks: String(data.remarks || '').trim(),
      customer_name: passengerLabel,
      customer_phone: String(data.phone || '').trim(),
      customer_message: dedupeRouteTunnelSuffixes(String(data.customerMessage || '').trim()),
      is_staff_order: isStaffBooking,
      staff_name: isStaffBooking ? String(data.staffName || '管理員').trim() : null,
      discord_message_id: discordMessageId ? String(discordMessageId).trim() : null,
      telegram_message_id: telegramMessageId ? String(telegramMessageId).trim() : null,
      ...(whatsappMessageId ? { whatsapp_message_id: String(whatsappMessageId).trim() } : {}),
      updated_at: new Date().toISOString()
    };

    let res = await fetch(`${cleanUrl}/rest/v1/booking_calendar_sync?on_conflict=calendar_event_id`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify([row])
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (row.whatsapp_message_id && /whatsapp_message_id|schema cache|column/i.test(errText)) {
        const fbRow = Object.assign({}, row);
        delete fbRow.whatsapp_message_id;
        res = await fetch(`${cleanUrl}/rest/v1/booking_calendar_sync?on_conflict=calendar_event_id`, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=representation'
          },
          body: JSON.stringify([fbRow])
        });
      }
      if (!res.ok) {
        const errText2 = await res.text().catch(() => '');
        console.warn(`[BookingSync] 備份寫入失敗 (${res.status}):`, errText2);
        return null;
      }
    }
    console.log('✅ 已同步預約單備份至 booking_calendar_sync，bookingId:', bookingId);
    return true;
  } catch (e) {
    console.warn('[BookingSync] 備份寫入出錯（不阻斷落單）：', e.message || e);
    return null;
  }
}

async function patchInstantOrderInSupabase(data, bookingId, discordMessageId, telegramMessageId, whatsappMessageId = null) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) return;
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const passengerLabel =
    [data.contactSurname, data.contactTitle].filter(Boolean).join('') ||
    data.surname ||
    '客人';

  const resolvedFareMode = resolveInstantFareMode(data);

  const patchBody = {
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
  if (data.phone) patchBody.customer_phone = String(data.phone).trim();
  if (discordMessageId) patchBody.discord_message_id = String(discordMessageId);
  if (telegramMessageId) patchBody.telegram_message_id = String(telegramMessageId);
  const fullWaPatch = whatsappMessageId ? { whatsapp_message_id: String(whatsappMessageId) } : {};

  const isStaffEdit = Boolean(data.isStaffOrder || data.isInternalBooking);
  const editorName = isStaffEdit ? String(data.staffName || '管理員').trim() : '自助修改';
  const editedAtIso = new Date().toISOString();

  let prevHistory = [];
  try {
    const prevRes = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(String(bookingId))}&select=edit_history,last_edited_by,last_edited_at&limit=1`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
        }
      }
    );
    if (prevRes.ok) {
      const prevRows = await prevRes.json().catch(() => []);
      const prevRow = Array.isArray(prevRows) && prevRows[0] ? prevRows[0] : null;
      if (prevRow) {
        if (Array.isArray(prevRow.edit_history) && prevRow.edit_history.length > 0) {
          prevHistory = prevRow.edit_history;
        } else if (prevRow.last_edited_by || prevRow.last_edited_at) {
          prevHistory = [{ by: prevRow.last_edited_by || '自助修改', at: prevRow.last_edited_at || null }];
        }
      }
    }
  } catch (e) {}

  const nextEditHistory = [...prevHistory, { by: editorName, at: editedAtIso }].slice(-20);

  const fullPatchBody = {
    ...patchBody,
    ...fullWaPatch,
    last_edited_by: editorName,
    last_edited_at: editedAtIso,
    edit_history: nextEditHistory
  };

  let res = await fetch(
    `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(String(bookingId))}`,
    {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(fullPatchBody)
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (/column|does not exist|schema cache/i.test(errText)) {
      res = await fetch(
        `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(String(bookingId))}`,
        {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify(patchBody)
        }
      );
      if (!res.ok) {
        const errText2 = await res.text().catch(() => '');
        throw new Error(`Supabase instant_orders 更新失敗 (${res.status}): ${errText2}`);
      }
    } else {
      throw new Error(`Supabase instant_orders 更新失敗 (${res.status}): ${errText}`);
    }
  }
  const patched = await res.json().catch(() => null);
  return Array.isArray(patched) ? patched[0] : patched;
}

async function patchInstantMessageIdsInSupabase(bookingId, discordMessageId, telegramMessageId, whatsappMessageId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) return;
  const patchBody = {};
  if (discordMessageId) patchBody.discord_message_id = String(discordMessageId);
  if (telegramMessageId) patchBody.telegram_message_id = String(telegramMessageId);
  if (whatsappMessageId) patchBody.whatsapp_message_id = String(whatsappMessageId);
  if (Object.keys(patchBody).length === 0) return;

  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const endpoint = `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(String(bookingId))}`;
  try {
    let res = await fetch(endpoint, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify(patchBody)
    });
    if (!res.ok && patchBody.whatsapp_message_id) {
      const errText = await res.text().catch(() => '');
      if (/whatsapp_message_id|schema cache|column/i.test(errText)) {
        const fb = Object.assign({}, patchBody);
        delete fb.whatsapp_message_id;
        if (Object.keys(fb).length > 0) {
          await fetch(endpoint, {
            method: 'PATCH',
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
              'Content-Type': 'application/json',
              Prefer: 'return=minimal'
            },
            body: JSON.stringify(fb)
          });
        }
      }
    }
  } catch (e) {
    console.warn('[Supabase Sync] 回寫即時單 message IDs 失敗（不阻斷落單）：', e.message || e);
  }
}

function buildShortChangedSummary(changedFields, isInstantOrder = false) {
  if (!changedFields || typeof changedFields !== 'object') return '';
  const items = [];
  for (const key of Object.keys(changedFields)) {
    if (isInstantOrder && (key === 'date' || key === 'time')) continue;
    const f = changedFields[key];
    if (!f || !f.label) continue;
    if (isInstantOrder && (f.label === '日期' || f.label === '時間')) continue;
    const newVal = (key === 'dropoff' || key === 'pickup') ? stripTunnelSuffix(f.new || '') : (f.new || '');
    items.push(`${f.label}改為${newVal || '無'}`);
    if (items.length >= 2) break;
  }
  return items.join('、');
}

async function notifyDispatchNewOrder(event, bookingData, bookingId, insertedRow, options = {}) {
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

    const orderType = options.orderType === 'booking' ? 'booking' : 'instant';
    const isConvertedFromInstant = Boolean(options.isConvertedFromInstant);
    const isTestOrder = Boolean(options.isTestOrder);
    const isModified = Boolean(options.isModified);
    const modifiedSummary = String(options.modifiedSummary || '').trim();
    const existingMeta = (options.existingBookingMeta && typeof options.existingBookingMeta === 'object') ? options.existingBookingMeta : {};
    const dispatchUrl = `${proto}://${host}/.netlify/functions/dispatch`;
    const basePayload = insertedRow || {
      booking_id: String(bookingId),
      status: orderType === 'booking' ? (String(existingMeta.dispatchStatus || '').trim() || 'pending') : 'open',
      pickup: stripTunnelSuffix(String(bookingData.pickup || '').trim()),
      dropoff: stripTunnelSuffix(String(bookingData.dropoff || '').trim()),
      car_type: String(bookingData.carType || bookingData.selectedCarName || '的士').trim(),
      estimated_fare: Number(bookingData.totalFare) || 0,
      passengers: String(bookingData.passengers || '1 人').trim(),
      luggages: String(bookingData.luggages || '0 件').trim(),
      remarks: String(bookingData.remarks || '').trim(),
      customer_message: dedupeRouteTunnelSuffixes(String(bookingData.customerMessage || '').trim())
    };
    const orderPayload = {
      ...basePayload,
      ...(existingMeta.dispatchStatus ? { dispatchStatus: String(existingMeta.dispatchStatus) } : {}),
      ...(existingMeta.assignedDriverId ? { assignedDriverId: String(existingMeta.assignedDriverId) } : {}),
      ...(existingMeta.assignedDriverLoginCode ? { assignedDriverLoginCode: String(existingMeta.assignedDriverLoginCode) } : {}),
      ...(existingMeta.assignedDriverName ? { assignedDriverName: String(existingMeta.assignedDriverName) } : {}),
      ...(existingMeta.followedByName ? { followedByName: String(existingMeta.followedByName) } : {}),
      ...(existingMeta.shippedAt || existingMeta.shippedByName ? { shipped: true } : {}),
      ...(existingMeta.contactedAt || existingMeta.contactedByName ? { contacted: true } : {}),
      orderType,
      isBookingOrder: orderType === 'booking',
      date: orderType === 'booking' ? String(bookingData.date || '').trim() : '',
      time: orderType === 'booking' ? String(bookingData.time || '').trim() : '',
      isConvertedFromInstant,
      isTestOrder,
      isModified,
      modifiedSummary
    };

    const res = await fetch(dispatchUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'notify_new_order',
        orderType,
        isTestOrder,
        isModified,
        modifiedSummary,
        isConvertedFromInstant,
        bookingId: String(bookingId),
        order: orderPayload
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[Dispatch Notify] 呼叫 dispatch 失敗 (${orderType}, ${res.status}):`, errText);
    } else {
      const resJson = await res.json().catch(() => ({}));
      console.log(`✅ 已觸發 dispatch notify_new_order (${orderType})，bookingId:`, bookingId, resJson.push || '');
    }
  } catch (e) {
    console.warn('[Dispatch Notify] 觸發推播時出錯（不阻斷落單）：', e.message || e);
  }
}

async function notifyNewInstantOrderDispatch(event, bookingData, bookingId, insertedRow, isTestOrder = false) {
  return notifyDispatchNewOrder(event, bookingData, bookingId, insertedRow, { orderType: 'instant', isTestOrder });
}

async function cancelConvertedInstantOrder(instantBookingId, newBookingId, fallbackMsgIds = {}, routingOpts = {}) {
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
    console.log(`[ConvertInstant] 查詢舊即時單 #${cleanId} 結果：`, existingRow ? {
      id: existingRow.id,
      status: existingRow.status,
      discord_message_id: existingRow.discord_message_id,
      telegram_message_id: existingRow.telegram_message_id
    } : '搵唔到紀錄');

    const prevStatus = String(existingRow?.status || '').trim().toLowerCase();
    if (prevStatus !== 'cancelled' && prevStatus !== 'canceled' && prevStatus !== 'cancelled_by_customer') {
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
            cancelled_by: '即時單轉預約單',
            cancelled_at: new Date().toISOString(),
            remarks: existingRow && existingRow.remarks
              ? `${existingRow.remarks}（已轉為預約單 #${newBookingId}）`
              : `已轉為預約單 #${newBookingId}`
          })
        }
      );

      if (patchRes.ok) {
        console.log(`✅ 已將即時單 #${cleanId} 標記為 cancelled（轉為預約單 #${newBookingId}）`);
      } else {
        const errText = await patchRes.text().catch(() => '');
        console.warn(`[ConvertInstant] 更新即時單狀態失敗 (${patchRes.status}):`, errText);
      }
    }

    if (!SKIP_DISCORD_NOTIFY || !SKIP_TELEGRAM_NOTIFY || !SKIP_WHATSAPP_NOTIFY) {
      const dcMsgId = existingRow?.discord_message_id || fallbackMsgIds.discordMessageId || null;
      const tgMsgId = existingRow?.telegram_message_id || fallbackMsgIds.telegramMessageId || null;
      const waMsgId = existingRow?.whatsapp_message_id || fallbackMsgIds.whatsappMessageId || null;
      const oldIsTest = Boolean(routingOpts.isTestOrder) || isTestBookingPayload(existingRow);
      const delTargets = resolveExternalTargets(
        'instant',
        oldIsTest,
        Boolean(routingOpts.isTestSite),
        Boolean(routingOpts.allowTestToProd),
        ''
      );
      const tasks = [];

      if (!SKIP_DISCORD_NOTIFY) {
        if (dcMsgId && delTargets.dcWebhook) {
          tasks.push(deleteDiscordMessage(dcMsgId, 'instant', delTargets));
        } else if (!dcMsgId) {
          console.warn(`[ConvertInstant] 即時單 #${cleanId} 冇 discord_message_id，無法刪 Discord 訊息`);
        }
      }
      if (!SKIP_TELEGRAM_NOTIFY) {
        if (tgMsgId && delTargets.tgToken && delTargets.tgChatId) {
          tasks.push(deleteTelegramMessage(tgMsgId, 'instant', delTargets));
        } else if (!tgMsgId) {
          console.warn(`[ConvertInstant] 即時單 #${cleanId} 冇 telegram_message_id，無法刪 Telegram 訊息`);
        }
      }
      if (!SKIP_WHATSAPP_NOTIFY && waMsgId && delTargets.waChatId) {
        tasks.push(deleteWhatsAppMessage(waMsgId, 'instant', delTargets));
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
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

function formatDisplayPhoneWithout852(labelOrRaw, telOrNormalized) {
  const norm = telOrNormalized ? normalizePhone(telOrNormalized) : normalizePhone(labelOrRaw);
  const rawLabel = String(labelOrRaw || norm.display || '').trim();

  if (/^\+852\d{8}$/.test(norm.tel)) {
    const withoutPrefix = rawLabel
      .replace(/^\+?0*852[\s\-]*/i, '')
      .trim();
    if (withoutPrefix) return withoutPrefix;
    return norm.tel.slice(4);
  }

  return rawLabel || norm.display;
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
      return '📞 **' + (intlPhone || String(labelText || '').replace(/\s+/g, '')) + '**';
    }
    if (platform === 'whatsapp') {
      return '📞 ' + (intlPhone || String(labelText || '').replace(/\s+/g, ''));
    }

    if (!p.tel) return labelText;
    return '📞 <tel:' + intlPhone + '>';
  }

  let matchedMarkdownPhone = false;
  result = result.replace(/📞\s*\*\*\[([^\]]+)\]\(tel:([^)]+)\)\*\*/g, function(_, label, tel) {
    matchedMarkdownPhone = true;
    return renderPhoneToken(label, tel);
  });

  result = result.replace(/📞\s*\[([^\]]+)\]\(tel:([^)]+)\)/g, function(_, label, tel) {
    matchedMarkdownPhone = true;
    return renderPhoneToken(label, tel);
  });

  if (!matchedMarkdownPhone) {
    result = result.replace(/📞\s*(\+?\d(?:[\d \-]{5,}\d))/g, function(match, phone, offset) {
      const after = result.slice(offset + match.length);
      if (after.startsWith('](') || after.startsWith('**](')) return match;
      return renderPhoneToken(phone, phone);
    });
  }

  // 確保電話號碼同後面嘅分隔線「|」之間保留空格，避免 Telegram 識別不到電話號碼
  result = result.replace(/(📞\s*(?:\*\*)?\+?\d{8,15}(?:\*\*)?)\|/g, '$1 |');

  if (platform === 'discord') {
    result = result.replace(/\[([^\]]+)\]\(<(https?:\/\/[^>]+)>\)/g, '[$1]($2)');
  }

  return result;
}

function insertBookingIdAfterFare(text, bookingId) {
  if (!bookingId) return text;
  if (text.indexOf('🆔') >= 0) return text;
  const lines = text.split('\n');
  let insertIndex = -1;

  for (let i = lines.length - 1; i >= 0; i--) {
    if (
      lines[i].indexOf('📝 備注：') >= 0 ||
      lines[i].indexOf('📝 Remarks:') >= 0 ||
      lines[i].indexOf('💚 備注：') >= 0
    ) {
      insertIndex = i + 1;
      break;
    }
  }

  if (insertIndex === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].indexOf('💰') >= 0 || lines[i].indexOf('💎') >= 0) {
        insertIndex = i + 1;
        break;
      }
    }
  }

  if (insertIndex === -1) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^[🔴🔸]+$/.test(lines[i].trim())) {
        let j = i;
        while (j > 0 && lines[j - 1].trim() === '') j--;
        insertIndex = j;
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
    lines.push('· ' + f.label + '：' + (oldVal || '無') + ' → ' + (newVal || '無'));
  }
  if (lines.length === 0) return '';

  return lines.join('\n');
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

const STAFF_PIN_MAX_ATTEMPTS = 3;
const STAFF_PIN_LOCK_MS = 15 * 60 * 1000;

function formatPinLockRemainingHk(remainingMs) {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins > 0 && secs > 0) return `${mins} 分 ${secs} 秒`;
  if (mins > 0) return `${mins} 分鐘`;
  return `${secs} 秒`;
}

async function verifyStaffPinDirect(pinRaw, loginCodeHint, clientIp) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const sbHeaders = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json'
  };
  const inputPin = String(pinRaw ?? '').replace(/\D/g, '').slice(0, 4);
  const hint = String(loginCodeHint || '').trim();
  const ipStr = String(clientIp || '').split(',')[0].trim() || 'unknown-ip';
  const rateKey = `staff_pin:${ipStr}`;
  const isPinFormatValid = /^\d{4}$/.test(inputPin);

  const [rateRows, adminRows] = await Promise.all([
    fetch(`${cleanUrl}/rest/v1/auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}&limit=1`, { headers: sbHeaders })
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => []),
    isPinFormatValid
      ? fetch(`${cleanUrl}/rest/v1/profiles?role=eq.admin&is_active=eq.true&select=id,login_code,display_name,phone,role,is_active,login_pin&limit=100`, { headers: sbHeaders })
          .then((r) => (r.ok ? r.json() : []))
          .catch(() => [])
      : Promise.resolve([])
  ]);

  const nowMs = Date.now();
  const rec = Array.isArray(rateRows) ? rateRows[0] : null;
  const failCount = rec ? (Number(rec.fail_count) || 0) : 0;
  const lockUntilMs = rec && rec.locked_until ? Date.parse(rec.locked_until) : NaN;
  if (Number.isFinite(lockUntilMs) && lockUntilMs > nowMs) {
    const remainingMs = lockUntilMs - nowMs;
    return {
      statusCode: 429,
      payload: {
        success: false,
        locked: true,
        retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000)),
        error: `驗證錯誤次數過多，已鎖定，請於 ${formatPinLockRemainingHk(remainingMs)} 後再試`
      }
    };
  }

  if (!isPinFormatValid) {
    return { statusCode: 400, payload: { success: false, error: '密碼錯誤' } };
  }

  const matchedAdmin = (Array.isArray(adminRows) ? adminRows : []).find((p) => {
    if (!p || p.is_active === false) return false;
    if (String(p.role || '').toLowerCase() !== 'admin') return false;
    if (hint) {
      const hintLower = hint.toLowerCase();
      const codeMatch =
        String(p.login_code || '').trim().toLowerCase() === hintLower ||
        String(p.phone || '').trim() === hint;
      if (!codeMatch) return false;
    }
    const storedPin = String(p.login_pin ?? '').replace(/\D/g, '');
    return storedPin.length === 4 && storedPin === inputPin;
  });

  if (!matchedAdmin) {
    const nextCount = failCount + 1;
    const shouldLock = nextCount >= STAFF_PIN_MAX_ATTEMPTS;
    const lockedUntilIso = shouldLock ? new Date(nowMs + STAFF_PIN_LOCK_MS).toISOString() : null;
    await fetch(`${cleanUrl}/rest/v1/auth_rate_limits?on_conflict=rate_key`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{
        rate_key: rateKey,
        fail_count: nextCount,
        locked_until: lockedUntilIso,
        updated_at: new Date(nowMs).toISOString()
      }])
    }).catch(() => {});
    if (shouldLock) {
      return {
        statusCode: 429,
        payload: {
          success: false,
          locked: true,
          retryAfterSec: Math.ceil(STAFF_PIN_LOCK_MS / 1000),
          error: '連續輸錯 3 次密碼，已暫停驗證 15 分鐘'
        }
      };
    }
    const remainingAttempts = Math.max(0, STAFF_PIN_MAX_ATTEMPTS - nextCount);
    return {
      statusCode: 401,
      payload: {
        success: false,
        remainingAttempts,
        error: `密碼錯誤（還剩 ${remainingAttempts} 次機會）`
      }
    };
  }

  if (failCount > 0) {
    fetch(`${cleanUrl}/rest/v1/auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}`, {
      method: 'DELETE',
      headers: sbHeaders
    }).catch(() => {});
  }

  const staffName = matchedAdmin.display_name || matchedAdmin.login_code || '管理員';
  return {
    statusCode: 200,
    payload: {
      success: true,
      verified: true,
      isStaffOrder: true,
      isAdmin: true,
      role: 'admin',
      staffName,
      staffId: matchedAdmin.id,
      staffLoginCode: matchedAdmin.login_code || ''
    }
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return err(405, '只支援 POST 請求');
  }

  try {
    const bookingData = JSON.parse(event.body || '{}');
    const IS_TEST_SITE = isTestSiteRuntime(event);
    const ALLOW_TEST_TO_PROD = isAllowTestToProdEnabled();

    const proto =
      (event && event.headers && (event.headers['x-forwarded-proto'] || event.headers['X-Forwarded-Proto'])) ||
      'https';
    const host =
      (event && event.headers && (event.headers['x-forwarded-host'] || event.headers['host'] || event.headers['Host'])) ||
      '';
    const forwardedIp =
      (event && event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['x-forwarded-for'] || event.headers['X-Forwarded-For'])) ||
      '';

    if (bookingData.action === 'verify-staff-pin' || bookingData.action === 'verify_staff_pin') {
      const directRes = await verifyStaffPinDirect(
        bookingData.staffPin ?? bookingData.pin,
        bookingData.loginCode,
        forwardedIp
      );
      if (directRes) {
        return {
          statusCode: directRes.statusCode,
          headers: CORS_HEADERS,
          body: JSON.stringify(directRes.payload)
        };
      }
      if (!host) return err(500, '密碼錯誤');

      const dispatchRes = await fetch(`${proto}://${host}/.netlify/functions/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(forwardedIp ? { 'x-forwarded-for': String(forwardedIp).split(',')[0].trim() } : {})
        },
        body: JSON.stringify({
          action: 'verify-staff-pin',
          requireAdmin: true,
          requiredRole: 'admin',
          staffPin: bookingData.staffPin,
          pin: bookingData.staffPin,
          loginCode: bookingData.loginCode
        })
      });

      const dispatchJson = await dispatchRes.json().catch(() => ({}));
      const isDispatchAdminOk = Boolean(
        dispatchRes.ok &&
        dispatchJson &&
        dispatchJson.success &&
        dispatchJson.isAdmin !== false &&
        (!dispatchJson.role || String(dispatchJson.role).toLowerCase() === 'admin')
      );
      if (!isDispatchAdminOk) {
        return {
          statusCode: dispatchRes.status || 401,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            success: false,
            locked: Boolean(dispatchJson && dispatchJson.locked),
            remainingAttempts:
              dispatchJson && typeof dispatchJson.remainingAttempts === 'number'
                ? dispatchJson.remainingAttempts
                : undefined,
            error: (dispatchJson && dispatchJson.error) || '密碼錯誤'
          })
        };
      }

      return ok({
        success: true,
        verified: true,
        isStaffOrder: true,
        isAdmin: true,
        role: 'admin',
        staffName: dispatchJson.staffName || '管理員',
        staffId: dispatchJson.staffId || '',
        staffLoginCode: dispatchJson.staffLoginCode || ''
      });
    }

    await ensureAppSecretsLoaded();
    console.log('收到訂單：', bookingData);

    if (
      bookingData.isStaffOrder === true ||
      bookingData.isInternalBooking === true ||
      bookingData.requireAdmin === true
    ) {
      const providedPin = String(bookingData.staffPin || '').trim();
      const providedStaffUserId = String(bookingData.staffUserId || bookingData.adminUserId || '').trim();
      const isUuidStaff = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(providedStaffUserId);

      if (!providedPin && isUuidStaff && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
        const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
        const profRes = await fetch(
          `${cleanUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(providedStaffUserId)}&is_active=eq.true&role=eq.admin&limit=1`,
          {
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
            }
          }
        );
        const profRows = profRes.ok ? await profRes.json().catch(() => []) : [];
        const matchedAdminProf = Array.isArray(profRows) && profRows[0] ? profRows[0] : null;
        if (!matchedAdminProf) {
          return err(403, '只有有效嘅管理員帳號可以使用內部落單');
        }
        bookingData.isStaffOrder = true;
        bookingData.isInternalBooking = true;
        bookingData.staffName = String(
          matchedAdminProf.display_name || matchedAdminProf.login_code || bookingData.staffName || '管理員'
        ).trim();
      } else if (!providedPin) {
        return err(401, '密碼錯誤');
      } else {
      const directRecheck = await verifyStaffPinDirect(providedPin, bookingData.loginCode, forwardedIp);
      if (directRecheck) {
        if (directRecheck.statusCode !== 200 || !directRecheck.payload.success) {
          return {
            statusCode: directRecheck.statusCode || 401,
            headers: CORS_HEADERS,
            body: JSON.stringify(directRecheck.payload)
          };
        }
        bookingData.isStaffOrder = true;
        bookingData.isInternalBooking = true;
        bookingData.staffName = String(
          directRecheck.payload.staffName || bookingData.staffName || '管理員'
        ).trim();
      } else {
      if (!host) return err(401, '密碼錯誤');
      const recheckRes = await fetch(`${proto}://${host}/.netlify/functions/dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(forwardedIp ? { 'x-forwarded-for': String(forwardedIp).split(',')[0].trim() } : {})
        },
        body: JSON.stringify({
          action: 'verify-staff-pin',
          requireAdmin: true,
          requiredRole: 'admin',
          staffPin: providedPin,
          pin: providedPin
        })
      });
      const recheckJson = await recheckRes.json().catch(() => ({}));
      const isRecheckAdminOk = Boolean(
        recheckRes.ok &&
        recheckJson &&
        recheckJson.success &&
        recheckJson.isAdmin !== false &&
        (!recheckJson.role || String(recheckJson.role).toLowerCase() === 'admin')
      );
      if (!isRecheckAdminOk) {
        return {
          statusCode: recheckRes.status || 401,
          headers: CORS_HEADERS,
          body: JSON.stringify({
            success: false,
            locked: Boolean(recheckJson && recheckJson.locked),
            remainingAttempts:
              recheckJson && typeof recheckJson.remainingAttempts === 'number'
                ? recheckJson.remainingAttempts
                : undefined,
            error: (recheckJson && recheckJson.error) || '密碼錯誤'
          })
        };
      }
      bookingData.isStaffOrder = true;
      bookingData.isInternalBooking = true;
      bookingData.staffName = String(
        recheckJson.staffName || bookingData.staffName || '管理員'
      ).trim();
      }
      }
    }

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
    const isTestOrder = IS_TEST_SITE || isTestBookingPayload(bookingData);
    const sendTargets = resolveExternalTargets(channelType, isTestOrder, IS_TEST_SITE, ALLOW_TEST_TO_PROD, '');
    const editBaseUrl = getEditBaseUrl(IS_TEST_SITE, ALLOW_TEST_TO_PROD, isTestOrder);
    if (isTestOrder) {
      bookingData.isTestOrder = true;
      ensureTestRemarksIfMissing(bookingData);
    }

    // ===== 後端防空單／爬蟲驗證 =====
    const reqPickup = String(bookingData.pickup || '').trim();
    const reqDropoff = String(bookingData.dropoff || '').trim();
    const reqPhoneRaw = String(bookingData.phone || bookingData.customerPhone || '').trim();
    const reqPhoneDigits = reqPhoneRaw.replace(/\D/g, '');
    const isWechatWithId = bookingData.isWechatCustomer === true && reqPhoneRaw.length >= 3;

    if (!reqPickup || !reqDropoff) {
      console.warn('[BOOKING BLOCKED] 缺少起點或終點，已攔截空請求', { ip: forwardedIp });
      return err(400, '請填寫起點及終點');
    }

    if (reqPhoneDigits.length < 8 && !isWechatWithId) {
      console.warn('[BOOKING BLOCKED] 聯絡電話無效，已攔截請求', { ip: forwardedIp });
      return err(400, '請輸入有效嘅聯絡電話');
    }

    if (!isInstantOrder) {
      const reqDate = String(bookingData.date || '').trim();
      const reqTime = String(bookingData.time || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(reqDate) || !/^\d{1,2}:\d{2}$/.test(reqTime)) {
        console.warn('[BOOKING BLOCKED] 預約單缺少有效日期或時間，已攔截請求', { ip: forwardedIp });
        return err(400, '請選擇有效嘅預約日期及時間');
      }
    }

    ensureDateTime(bookingData);

    const requestedFixedFare = isFixedFareOrder(bookingData);
    if (requestedFixedFare) {
      const fixedAmtNum = Math.round(Number(bookingData.fixedFareAmount || bookingData.totalFare || 0));
      if (!Number.isFinite(fixedAmtNum) || fixedAmtNum < 100) {
        return err(400, '一口價銀碼不可低於 HK$100');
      }
      bookingData.isFixedFare = true;
      bookingData.fixedFareAmount = fixedAmtNum;
      bookingData.totalFare = fixedAmtNum;
      bookingData.feeMode = '一口價';
      bookingData.isMinimumCharge = false;
    }

    if (incomingBookingId && !isInstantOrder) {
      const existing = await findExistingBooking(incomingBookingId);
      if (existing) {
        const origPrivForTunnel = existing.existingPrivateProps || {};
        const existingStatus1 = String(origPrivForTunnel.status || '').trim().toLowerCase();
        const existingStatus2 = String(origPrivForTunnel.dispatchStatus || '').trim().toLowerCase();
        if (
          existingStatus1 === 'cancelled' || existingStatus1 === 'canceled' || existingStatus1 === 'cancelled_by_customer' ||
          existingStatus2 === 'cancelled' || existingStatus2 === 'canceled' || existingStatus2 === 'cancelled_by_customer'
        ) {
          console.log('[EditLock] 已攔截修改已取消預約單：', incomingBookingId);
          return err(409, '此預約訂單已取消，未能修改。');
        }
        if (
          existingStatus1 === 'completed' || existingStatus1 === 'done' || existingStatus1 === 'finished' ||
          existingStatus2 === 'completed' || existingStatus2 === 'done' || existingStatus2 === 'finished'
        ) {
          console.log('[EditLock] 已攔截修改已完成預約單：', incomingBookingId);
          return err(409, '此預約訂單已完成，未能修改。');
        }

        const clientIpForEdit = String(forwardedIp || '').split(',')[0].trim();
        const isDirectAdminPin = Boolean(bookingData.isStaffOrder || bookingData.isInternalBooking);
        const hasPendingAdmin = isPendingAdminEditorValid(origPrivForTunnel, clientIpForEdit);
        const isVerifiedAdminEdit = isDirectAdminPin || hasPendingAdmin;
        const resolvedAdminEditorName = isDirectAdminPin
          ? String(bookingData.staffName || '管理員').trim()
          : (hasPendingAdmin ? String(origPrivForTunnel.pendingAdminEditorName || '管理員').trim() : '');

        if (!isVerifiedAdminEdit && (isFixedFareOrder(origPrivForTunnel) || /正價\s*\+/i.test(String(origPrivForTunnel.feeMode || origPrivForTunnel.fareMode || '')))) {
          console.log('[EditLock SpecialFare] 已攔截非管理員修改一口價/正價加錢預約：', incomingBookingId);
          return err(409, '如需修改或取消訂單，請直接聯絡客服', { fixedFareLocked: true });
        }
        if (!isVerifiedAdminEdit) {
          const origDepartureMs = extractExistingBookingDepartureMs(existing);
          if (Number.isFinite(origDepartureMs)) {
            const minutesLeft = (origDepartureMs - Date.now()) / (1000 * 60);
            if (minutesLeft < BOOKING_EDIT_CUTOFF_MINUTES) {
              console.log('[EditLock 45min] 已攔截非管理員於出發前 45 分鐘內修改預約：', incomingBookingId, '剩餘分鐘:', Math.round(minutesLeft));
              return err(
                403,
                '距離出發時間不足 45 分鐘，只限管理員密碼修改。如需更改請致電 6881 5441 或 WhatsApp 與我們聯絡。',
                { tooLate: true }
              );
            }
          }
        }
        const normalizeStopoverKey = (val) => {
          if (Array.isArray(val)) {
            return val
              .map((s) => stripTunnelSuffix(String(s || '').replace(/中途站\d+:\s*/, '')))
              .filter(Boolean)
              .join('、');
          }
          return String(val || '')
            .split(/[、,，\/]|➔|→/)
            .map((s) => stripTunnelSuffix(String(s || '').replace(/中途站\d+:\s*/, '')))
            .filter(Boolean)
            .join('、');
        };
        const incomingStopsKey = Array.isArray(bookingData.stopoverTexts)
          ? normalizeStopoverKey(bookingData.stopoverTexts)
          : normalizeStopoverKey(bookingData.stopover || '');
        const origStopsKey = normalizeStopoverKey(origPrivForTunnel.stopovers || '');
        const prevTunnelNote = String(origPrivForTunnel.tunnelNote || '').trim();
        const incomingTunnelNote = String(bookingData.tunnelNote || '').trim();
        const samePickup = stripTunnelSuffix(bookingData.pickup || '') === stripTunnelSuffix(origPrivForTunnel.pickup || '');
        const sameDropoff = stripTunnelSuffix(bookingData.dropoff || '') === stripTunnelSuffix(origPrivForTunnel.dropoff || '');
        const sameStopovers = incomingStopsKey === origStopsKey;
        const sameRoute = samePickup && sameDropoff && sameStopovers;
        const isIncomingTunnelEmpty = !incomingTunnelNote || /^(?:無|沒有|冇|none|nil|na|n\/a|-)$/i.test(incomingTunnelNote);
        const hasValidPrevTunnel = Boolean(prevTunnelNote && !/^(?:無|沒有|冇|none|nil|na|n\/a|-)$/i.test(prevTunnelNote));
        const origTunnelFeeNum = Number(origPrivForTunnel.tunnelFee || 0) || 0;
        const incomingTunnelFeeNum = Number(
          bookingData.currentTunnelFee !== undefined ? bookingData.currentTunnelFee : (bookingData.tunnelFee || 0)
        ) || 0;
        const shouldPreserveOriginalTunnel = sameRoute && (
          bookingData.routeModifiedInEdit === false ||
          (bookingData.routeModifiedInEdit !== true && (
            isIncomingTunnelEmpty ||
            incomingTunnelFeeNum === origTunnelFeeNum
          ))
        );

        if (shouldPreserveOriginalTunnel) {
          const preservedTunnelNote = hasValidPrevTunnel ? prevTunnelNote : '無';
          bookingData.tunnelNote = preservedTunnelNote;
          bookingData.currentTunnelFee = origTunnelFeeNum;
          bookingData.tunnelFee = origTunnelFeeNum;
          if (changedFields && typeof changedFields === 'object') {
            delete changedFields.tunnelNote;
            delete changedFields.tunnel;
          }
          const preservedTunnelDisplay = hasValidPrevTunnel ? prevTunnelNote.replace(/\s*[+＋]\s*/g, '+') : '';
          const syncTunnelInMsg = (msg) => {
            if (!msg) return msg;
            let out = String(msg);
            out = out.replace(/(🏁\s*(?:終點|Dropoff)[：:]\s*)([^\n]+)/, (_, prefix, val) => {
              const cleanVal = stripTunnelSuffix(val);
              return prefix + cleanVal + (preservedTunnelDisplay ? ` （${preservedTunnelDisplay}）` : '');
            });
            out = out.replace(/(🚕[^\n→]+→\s*)([^\n]+)/, (_, prefix, val) => {
              const cleanVal = stripTunnelSuffix(val);
              return prefix + cleanVal + (preservedTunnelDisplay ? ` （${preservedTunnelDisplay}）` : '');
            });
            return out;
          };
          if (bookingData.fullMessage) bookingData.fullMessage = syncTunnelInMsg(bookingData.fullMessage);
          if (bookingData.customerMessage) bookingData.customerMessage = syncTunnelInMsg(bookingData.customerMessage);
        }

        const existingBookingIsTest = Boolean(
          origPrivForTunnel.isTestOrder === 'true' ||
          isTestBookingPayload(origPrivForTunnel) ||
          TEST_REMARK_MARKER_RE.test(String(existing.existingSummary || '')) ||
          TEST_TAG_ONLY_RE.test(String(existing.existingDescription || ''))
        );
        if (IS_TEST_SITE && !existingBookingIsTest) {
          console.warn('[TestSite Guard] 攔截於測試站修改正式預約單：', incomingBookingId);
          return err(403, '測試網站不可修改正式訂單，請使用正式網站操作');
        }
        const oldDiscordId = existing.discordMessageId || (bookingData.oldDiscordMessageId ? String(bookingData.oldDiscordMessageId) : null);
        const oldTelegramId = existing.telegramMessageId || (bookingData.oldTelegramMessageId ? String(bookingData.oldTelegramMessageId) : null);
        const oldWhatsappId = existing.whatsappMessageId || (bookingData.oldWhatsappMessageId ? String(bookingData.oldWhatsappMessageId) : null);
        const effectiveIsTestEdit = isTestOrder || existingBookingIsTest;
        bookingData.isTestOrder = effectiveIsTestEdit;
        if (effectiveIsTestEdit) {
          ensureTestRemarksIfMissing(bookingData);
        }
        const oldTestRoute = String(origPrivForTunnel.testRoute || '').trim().toLowerCase();
        const editSendTargets = resolveExternalTargets(channelType, effectiveIsTestEdit, IS_TEST_SITE, ALLOW_TEST_TO_PROD, '');
        const editDelTargets = resolveExternalTargets(channelType, effectiveIsTestEdit, IS_TEST_SITE, ALLOW_TEST_TO_PROD, oldTestRoute);
        const editLinkBase = getEditBaseUrl(IS_TEST_SITE, ALLOW_TEST_TO_PROD, effectiveIsTestEdit);
        const origIsStaffCreator = origPrivForTunnel.isStaffOrder === 'true';
        const origStaffCreatorName = String(origPrivForTunnel.staffName || '').trim();
        const updatedCalEvent = await updateGoogleCalendar(existing, bookingData, {
          isTestOrder: effectiveIsTestEdit,
          testRoute: effectiveIsTestEdit ? editSendTargets.routeLabel : '',
          adminEditorName: resolvedAdminEditorName,
          clientIp: clientIpForEdit
        });
        let latestDiscordId = oldDiscordId;
        let latestTelegramId = oldTelegramId;
        let latestWhatsappId = oldWhatsappId;
        if (!SKIP_DISCORD_NOTIFY || !SKIP_TELEGRAM_NOTIFY || !SKIP_WHATSAPP_NOTIFY) {
          const editNotifyOpts = {
            sendTargets: editSendTargets,
            delTargets: editDelTargets,
            editBaseUrl: editLinkBase,
            isTestOrder: effectiveIsTestEdit,
            testRoute: effectiveIsTestEdit ? editSendTargets.routeLabel : '',
            adminEditorName: resolvedAdminEditorName,
            origIsStaffOrder: origIsStaffCreator,
            origStaffName: origStaffCreatorName,
            skipCalendarPatch: true
          };
          const [nextDiscordRes, nextTelegramRes, nextWhatsappRes] = await Promise.all([
            !SKIP_DISCORD_NOTIFY
              ? updateDiscordNotification(
                  { ...existing, discordMessageId: oldDiscordId },
                  bookingData,
                  changedFields,
                  channelType,
                  editNotifyOpts
                )
              : Promise.resolve(oldDiscordId),
            !SKIP_TELEGRAM_NOTIFY
              ? updateTelegramNotification(
                  { ...existing, telegramMessageId: oldTelegramId },
                  bookingData,
                  changedFields,
                  channelType,
                  editNotifyOpts
                )
              : Promise.resolve(oldTelegramId),
            !SKIP_WHATSAPP_NOTIFY
              ? updateWhatsAppNotification(
                  { ...existing, whatsappMessageId: oldWhatsappId },
                  bookingData,
                  changedFields,
                  channelType,
                  editNotifyOpts
                )
              : Promise.resolve(oldWhatsappId)
          ]);
          latestDiscordId = nextDiscordRes || oldDiscordId;
          latestTelegramId = nextTelegramRes || oldTelegramId;
          latestWhatsappId = nextWhatsappRes || oldWhatsappId;
          const dcChanged = Boolean(!SKIP_DISCORD_NOTIFY && latestDiscordId && String(latestDiscordId) !== String(oldDiscordId || ''));
          const tgChanged = Boolean(!SKIP_TELEGRAM_NOTIFY && latestTelegramId && String(latestTelegramId) !== String(oldTelegramId || ''));
          const waChanged = Boolean(!SKIP_WHATSAPP_NOTIFY && latestWhatsappId && String(latestWhatsappId) !== String(oldWhatsappId || ''));
          var editCalPatchNeeded = dcChanged || tgChanged || waChanged;
          var editCalPatchArgs = editCalPatchNeeded ? [
            existing.eventId,
            dcChanged ? latestDiscordId : null,
            tgChanged ? latestTelegramId : null,
            editNotifyOpts.testRoute,
            waChanged ? latestWhatsappId : null
          ] : null;
        } else {
          console.log('[Notify Skip] 已跳過更新 Discord、Telegram 及 WhatsApp 通知');
        }
        const origPriv = existing.existingPrivateProps || {};
        const latestCalPriv = (updatedCalEvent && updatedCalEvent.extendedProperties && updatedCalEvent.extendedProperties.private) || origPriv;
        const syncBookingData = Object.assign({}, bookingData, origPriv.isStaffOrder !== undefined ? {
          isStaffOrder: origPriv.isStaffOrder === 'true',
          isInternalBooking: origPriv.isStaffOrder === 'true',
          staffName: origPriv.staffName || ''
        } : {});
        const editPostTasks = [
          upsertBookingCalendarSync(
            syncBookingData,
            incomingBookingId,
            existing.eventId,
            latestDiscordId,
            latestTelegramId,
            updatedCalEvent && updatedCalEvent.start ? updatedCalEvent.start.dateTime : null,
            latestWhatsappId
          ),
          notifyDispatchNewOrder(event, bookingData, incomingBookingId, null, {
            orderType: 'booking',
            isTestOrder: effectiveIsTestEdit,
            isModified: true,
            modifiedSummary: buildShortChangedSummary(changedFields, false),
            existingBookingMeta: latestCalPriv
          })
        ];
        if (typeof editCalPatchArgs !== 'undefined' && editCalPatchArgs) {
          editPostTasks.push(patchCalendarMessageIds(...editCalPatchArgs, latestCalPriv));
        }
        await Promise.allSettled(editPostTasks);
        console.log('訂單已更新：', incomingBookingId);
        return ok({
          success: true,
          bookingId: incomingBookingId,
          updated: true,
          date: bookingData.date || '',
          time: bookingData.time || ''
        });
      }
      console.log('Calendar 搵唔到 bookingId，視為首次入 Calendar：', incomingBookingId);
    }

    if (isInstantOrder) {
      const instantBookingId = incomingBookingId || (await generateUniqueBookingId());
      console.log('即時訂單，跳過 Calendar。bookingId:', instantBookingId);

      const isStaffEdit = Boolean(bookingData.isStaffOrder || bookingData.isInternalBooking);
      if (isEdit && !isStaffEdit) {
        const lockCheck = await checkInstantOrderEditableForCustomer(instantBookingId);
        if (!lockCheck.allowed) {
          console.log('[EditLock] 已攔截自助修改，bookingId:', instantBookingId, lockCheck.error);
          return err(409, lockCheck.error);
        }
      }

      const dbIds = isEdit ? await getInstantOrderMessageIds(instantBookingId) : { found: false, isTestRow: false, discordMessageId: null, telegramMessageId: null };
      if (isEdit && IS_TEST_SITE && dbIds.found && !dbIds.isTestRow) {
        console.warn('[TestSite Guard] 攔截於測試站修改正式即時單：', instantBookingId);
        return err(403, '測試網站不可修改正式訂單，請使用正式網站操作');
      }
      const effectiveInstantIsTest = isTestOrder || Boolean(dbIds.isTestRow);
      if (effectiveInstantIsTest) {
        bookingData.isTestOrder = true;
        ensureTestRemarksIfMissing(bookingData);
      }
      const instantSendTargets = resolveExternalTargets(channelType, effectiveInstantIsTest, IS_TEST_SITE, ALLOW_TEST_TO_PROD, '');
      const instantEditBaseUrl = getEditBaseUrl(IS_TEST_SITE, ALLOW_TEST_TO_PROD, effectiveInstantIsTest);

      const notifyExternalPromise = (!SKIP_DISCORD_NOTIFY || !SKIP_TELEGRAM_NOTIFY || !SKIP_WHATSAPP_NOTIFY)
        ? Promise.all([
            !SKIP_DISCORD_NOTIFY
              ? sendDiscordNotification(bookingData, instantBookingId, true, isEdit, changedFields, channelType, { targets: instantSendTargets, editBaseUrl: instantEditBaseUrl, isTestOrder: effectiveInstantIsTest })
              : Promise.resolve(null),
            !SKIP_TELEGRAM_NOTIFY
              ? (() => {
                  const tgMsg = buildDiscordMessage(bookingData, instantBookingId, isEdit === true, changedFields || null, 'telegram', { editBaseUrl: instantEditBaseUrl, isTestOrder: effectiveInstantIsTest });
                  return sendTelegramNotification(tgMsg, channelType, instantSendTargets);
                })()
              : Promise.resolve(null),
            !SKIP_WHATSAPP_NOTIFY
              ? (() => {
                  const waMsg = buildDiscordMessage(bookingData, instantBookingId, isEdit === true, changedFields || null, 'whatsapp', { editBaseUrl: instantEditBaseUrl, isTestOrder: effectiveInstantIsTest });
                  return sendWhatsAppNotification(waMsg, channelType, instantSendTargets);
                })()
              : Promise.resolve(null)
          ])
        : (console.log('[Notify Skip] 已跳過發送即時單 Discord、Telegram 及 WhatsApp 通知'), Promise.resolve([null, null, null]));

      if (!isEdit) {
        // 新即時單：先寫入 Supabase + 觸發推播，同 WhatsApp/Telegram 通知並行執行，大幅縮短等待時間
        const dbAndPushPromise = (async () => {
          try {
            const insertedInstantRow = await syncInstantOrderToSupabase(bookingData, instantBookingId, null, null, null);
            await notifyNewInstantOrderDispatch(event, bookingData, instantBookingId, insertedInstantRow, effectiveInstantIsTest);
          } catch (dbErr) {
            console.error('[Supabase Sync] 寫入失敗（不阻斷落單）：', dbErr.message || dbErr);
          }
        })();

        const [[discordMsgId, tgResult, waResult]] = await Promise.all([notifyExternalPromise, dbAndPushPromise]);
        const tgId = (tgResult && tgResult.messageId) || null;
        const waId = (waResult && waResult.messageId) || null;
        if (discordMsgId || tgId || waId) {
          await patchInstantMessageIdsInSupabase(instantBookingId, discordMsgId, tgId, waId);
        }
      } else {
        const oldDiscordMsgId = dbIds.discordMessageId || (bookingData.oldDiscordMessageId ? String(bookingData.oldDiscordMessageId) : null);
        const oldTelegramMsgId = dbIds.telegramMessageId || (bookingData.oldTelegramMessageId ? String(bookingData.oldTelegramMessageId) : null);
        const oldWhatsappMsgId = dbIds.whatsappMessageId || (bookingData.oldWhatsappMessageId ? String(bookingData.oldWhatsappMessageId) : null);

        const [discordMsgId, tgResult, waResult] = await notifyExternalPromise;
        const postEditTasks = [];

        if (!SKIP_DISCORD_NOTIFY && discordMsgId && oldDiscordMsgId && String(discordMsgId) !== String(oldDiscordMsgId)) {
          postEditTasks.push(deleteDiscordMessage(oldDiscordMsgId, channelType, instantSendTargets));
        }
        if (!SKIP_TELEGRAM_NOTIFY && tgResult && tgResult.success && oldTelegramMsgId && String(tgResult.messageId) !== String(oldTelegramMsgId)) {
          postEditTasks.push(deleteTelegramMessage(oldTelegramMsgId, channelType, instantSendTargets));
        }
        if (!SKIP_WHATSAPP_NOTIFY && waResult && waResult.success && oldWhatsappMsgId && String(waResult.messageId) !== String(oldWhatsappMsgId)) {
          postEditTasks.push(deleteWhatsAppMessage(oldWhatsappMsgId, channelType, instantSendTargets));
        }

        postEditTasks.push((async () => {
          try {
            const patchedInstantRow = await patchInstantOrderInSupabase(
              bookingData,
              instantBookingId,
              discordMsgId || null,
              (tgResult && tgResult.messageId) || null,
              (waResult && waResult.messageId) || null
            );
            await notifyDispatchNewOrder(event, bookingData, instantBookingId, patchedInstantRow || null, {
              orderType: 'instant',
              isTestOrder: effectiveInstantIsTest,
              isModified: true,
              modifiedSummary: buildShortChangedSummary(changedFields, true)
            });
          } catch (dbErr) {
            console.error('[Supabase Sync] 更新失敗（不阻斷落單）：', dbErr.message || dbErr);
          }
        })());

        await Promise.allSettled(postEditTasks);
      }

      return ok({ success: true, bookingId: instantBookingId, updated: isEdit });
    }

    const newBookingId = incomingBookingId || (await generateUniqueBookingId());

    // 並行執行：寫入 Google Calendar 與發送 Discord / Telegram / WhatsApp 通知同時進行
    const [calendarEvent, discordMessageId, tgResult, waResult] = await Promise.all([
      addToGoogleCalendar(bookingData, newBookingId, null, { isTestOrder, testRoute: isTestOrder ? sendTargets.routeLabel : '' }),
      !SKIP_DISCORD_NOTIFY
        ? sendDiscordNotification(bookingData, newBookingId, true, isEdit, changedFields, channelType, { targets: sendTargets, editBaseUrl, isTestOrder })
        : Promise.resolve(null),
      !SKIP_TELEGRAM_NOTIFY
        ? (() => {
            const tgMsg = buildDiscordMessage(bookingData, newBookingId, isEdit === true, changedFields || null, 'telegram', { editBaseUrl, isTestOrder });
            return sendTelegramNotification(tgMsg, channelType, sendTargets);
          })()
        : Promise.resolve(null),
      !SKIP_WHATSAPP_NOTIFY
        ? (() => {
            const waMsg = buildDiscordMessage(bookingData, newBookingId, isEdit === true, changedFields || null, 'whatsapp', { editBaseUrl, isTestOrder });
            return sendWhatsAppNotification(waMsg, channelType, sendTargets);
          })()
        : Promise.resolve(null)
    ]);

    const isOrderTypeConvert = Boolean(
      changedFields &&
      changedFields.orderType &&
      /即時/.test(String(changedFields.orderType.old || '')) &&
      /預約/.test(String(changedFields.orderType.new || ''))
    );

    let instantIdToCancel = convertedFromInstantId;

    if (!instantIdToCancel && newBookingId && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
        const cleanLookupId = String(newBookingId).trim().replace(/^#/, '');
        const checkRes = await fetch(
          `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanLookupId)}&select=booking_id,status,shipped_at,matched_at&limit=1`,
          {
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
            }
          }
        );
        const checkRows = checkRes.ok ? await checkRes.json().catch(() => []) : [];
        const matchedInstant = Array.isArray(checkRows) ? checkRows[0] : null;
        if (matchedInstant) {
          const st = String(matchedInstant.status || '').trim().toLowerCase();
          const isUnshippedActive =
            st === 'open' ||
            st === 'pending' ||
            st === 'matching' ||
            (st === 'claimed' && !matchedInstant.shipped_at && !matchedInstant.matched_at);
          if (isUnshippedActive || isOrderTypeConvert) {
            instantIdToCancel = String(matchedInstant.booking_id).trim();
            console.log(`[ConvertInstant Auto] 偵測到即時單 #${instantIdToCancel}（status=${st}），將自動轉單清理`);
          }
        }
      } catch (autoErr) {
        console.warn('[ConvertInstant Auto] 檢查舊即時單出錯：', autoErr.message || autoErr);
      }
    }

    const postBookingTasks = [];
    if (calendarEvent && calendarEvent.id) {
      const tgMsgIdToSave = (tgResult && tgResult.messageId) || null;
      const waMsgIdToSave = (waResult && waResult.messageId) || null;
      const calPrivKnown = (calendarEvent.extendedProperties && calendarEvent.extendedProperties.private) || null;
      postBookingTasks.push(
        upsertBookingCalendarSync(
          bookingData,
          newBookingId,
          calendarEvent.id,
          discordMessageId || null,
          tgMsgIdToSave,
          calendarEvent.start ? calendarEvent.start.dateTime : null,
          waMsgIdToSave
        )
      );
      if (discordMessageId || tgMsgIdToSave || waMsgIdToSave) {
        postBookingTasks.push(
          patchCalendarMessageIds(
            calendarEvent.id,
            discordMessageId || null,
            tgMsgIdToSave,
            undefined,
            waMsgIdToSave,
            calPrivKnown
          )
        );
      }
    }

    if (instantIdToCancel) {
      postBookingTasks.push(
        cancelConvertedInstantOrder(instantIdToCancel, newBookingId, {
          discordMessageId: bookingData.oldDiscordMessageId || null,
          telegramMessageId: bookingData.oldTelegramMessageId || null
        }, { isTestOrder, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD })
      );
    }

    if (!isEdit || Boolean(instantIdToCancel)) {
      postBookingTasks.push(
        notifyDispatchNewOrder(event, bookingData, newBookingId, null, {
          orderType: 'booking',
          isTestOrder,
          isConvertedFromInstant: Boolean(instantIdToCancel)
        })
      );
    } else {
      postBookingTasks.push(
        notifyDispatchNewOrder(event, bookingData, newBookingId, null, {
          orderType: 'booking',
          isTestOrder,
          isModified: true,
          modifiedSummary: buildShortChangedSummary(changedFields, false)
        })
      );
    }

    await Promise.allSettled(postBookingTasks);

    return ok({
      success: true,
      bookingId: newBookingId,
      updated: isEdit || !!instantIdToCancel,
      instantOrderCancelled: Boolean(instantIdToCancel),
      date: bookingData.date || '',
      time: bookingData.time || ''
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

async function sendTelegramNotification(message, channelType = 'booking', targetsOverride = null) {
  if (SKIP_TELEGRAM_NOTIFY) {
    console.log('[Telegram] SKIP_TELEGRAM_NOTIFY 已啟用，跳過發送 (' + channelType + ')');
    return { success: false, messageId: null, skipped: true };
  }
  const botToken = targetsOverride ? targetsOverride.tgToken : TELEGRAM_BOT_TOKEN;
  const chatId = targetsOverride ? targetsOverride.tgChatId : (channelType === 'instant' ? TELEGRAM_CHAT_ID_INSTANT : TELEGRAM_CHAT_ID_BOOKING);

  if (!botToken || !chatId) {
    console.log('[Telegram] 未設定或依測試分流跳過 (' + channelType + ')');
    return { success: false, messageId: null };
  }

  const url = 'https://api.telegram.org/bot' + botToken + '/sendMessage';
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
        console.log('✅ Telegram 發送成功 (' + channelType + ')，message_id:', data.result.message_id);
        if (i === 0) firstMessageId = data.result.message_id;
      } else {
        console.error('❌ Telegram 失敗 (' + channelType + '):', data.description);
        allSuccess = false;
      }
      if (i < chunks.length - 1) {
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch (e) {
      console.error('❌ Telegram 拋錯：', e.message);
      allSuccess = false;
    }
  }

  return { success: allSuccess, messageId: firstMessageId };
}

async function deleteTelegramMessage(messageId, channelType = 'booking', targetsOverride = null) {
  if (SKIP_TELEGRAM_NOTIFY) return false;
  const botToken = targetsOverride ? targetsOverride.tgToken : TELEGRAM_BOT_TOKEN;
  const chatId = targetsOverride ? targetsOverride.tgChatId : (channelType === 'instant' ? TELEGRAM_CHAT_ID_INSTANT : TELEGRAM_CHAT_ID_BOOKING);
  const msgIdNum = parseInt(String(messageId || '').trim(), 10);

  if (!Number.isFinite(msgIdNum) || msgIdNum <= 0 || !botToken || !chatId) return false;

  const url = 'https://api.telegram.org/bot' + botToken + '/deleteMessage';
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
    if (data.ok || /message to delete not found|message can't be deleted/i.test(String(data.description || ''))) {
      console.log('✅ Telegram 舊訊息已刪除或已不存在 (' + channelType + ')：', msgIdNum);
      return true;
    }
    console.error('❌ Telegram 刪除失敗：', data.description);
    return false;
  } catch (e) {
    console.error('❌ Telegram 刪除拋錯：', e.message);
    return false;
  }
}

async function updateTelegramNotification(existing, data, changedFields, channelType, opts = {}) {
  console.log('Telegram：發新訊息 + 刪舊訊息 (' + channelType + ')');
  const oldMessageId = existing.telegramMessageId;

  const message = buildDiscordMessage(data, existing.bookingId, true, changedFields || null, 'telegram', opts);
  const result = await sendTelegramNotification(message, channelType, opts.sendTargets || null);

  if (!result.success) {
    if (opts.sendTargets && !opts.sendTargets.tgChatId) {
      return oldMessageId || null;
    }
    console.error('Telegram 新訊息發送失敗，保留舊訊息唔刪');
    return oldMessageId || null;
  }

  if (oldMessageId && String(oldMessageId) !== String(result.messageId)) {
    await deleteTelegramMessage(oldMessageId, channelType, opts.delTargets || opts.sendTargets || null);
  }

  if (!opts.skipCalendarPatch && result.messageId) {
    await patchCalendarMessageIds(existing.eventId, null, result.messageId, opts.testRoute);
  }
  return result.messageId ? String(result.messageId) : (oldMessageId || null);
}

async function findExistingBooking(bookingId) {
  const calendar = getCalendarClient();
  const cleanId = String(bookingId || '').trim().replace(/^#/, '');
  if (!cleanId) return null;

  const res = await calendar.events.list({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    privateExtendedProperty: ['bookingId=' + cleanId],
    singleEvents: true,
    maxResults: 50
  });
  let items = (res.data.items || []).filter(function(ev) {
    return ev && ev.status !== 'cancelled';
  });
  if (items.length === 0) {
    const fallback = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      q: cleanId,
      singleEvents: true,
      maxResults: 50
    });
    items = (fallback.data.items || []).filter(function(ev) {
      if (!ev || ev.status === 'cancelled') return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      return String(priv.bookingId || '').trim() === cleanId;
    });
  }
  if (items.length === 0) return null;
  items.sort(function(a, b) {
    const aPriv = (a.extendedProperties && a.extendedProperties.private) || {};
    const bPriv = (b.extendedProperties && b.extendedProperties.private) || {};
    const aCreated = Date.parse(a.created || aPriv.createdAt || (a.start && a.start.dateTime) || '') || 0;
    const bCreated = Date.parse(b.created || bPriv.createdAt || (b.start && b.start.dateTime) || '') || 0;
    if (bCreated !== aCreated) return bCreated - aCreated;
    const aStart = Date.parse((a.start && (a.start.dateTime || a.start.date)) || '') || 0;
    const bStart = Date.parse((b.start && (b.start.dateTime || b.start.date)) || '') || 0;
    return bStart - aStart;
  });
  const ev = items[0];
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  let editHistory = [];
  if (priv.editHistory) {
    try {
      const parsed = JSON.parse(priv.editHistory);
      if (Array.isArray(parsed)) editHistory = parsed;
    } catch {}
  } else if (priv.lastEditedBy || priv.lastEditedAt) {
    editHistory = [{ by: priv.lastEditedBy || '自助修改', at: priv.lastEditedAt || null }];
  }
  return {
    eventId: ev.id,
    bookingId: cleanId,
    discordMessageId: priv.discordMessageId || null,
    telegramMessageId: priv.telegramMessageId || null,
    whatsappMessageId: priv.whatsappMessageId || null,
    existingPrivateProps: priv,
    existingStartDateTime: (ev.start && (ev.start.dateTime || ev.start.date)) || '',
    existingSummary: String(ev.summary || ''),
    existingDescription: String(ev.description || ''),
    editHistory
  };
}

async function checkInstantOrderEditableForCustomer(bookingId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) {
    return { allowed: true };
  }
  const cleanId = String(bookingId).trim().replace(/^#/, '');
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  try {
    const res = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=status,shipped_at,matched_at,fare_mode,discount_mode&limit=1`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
        }
      }
    );
    if (!res.ok) return { allowed: true };
    const rows = await res.json().catch(() => []);
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row) return { allowed: true };

    const st = String(row.status || '').trim().toLowerCase();
    const isCompleted = st === 'completed' || st === 'done' || st === 'finished';
    const isCancelled = st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer';
    const isShipped = st === 'shipped' || Boolean(row.shipped_at);
    const isDriverMatchedOrAssigned =
      st === 'matched' ||
      st === 'claimed' ||
      st === 'assigned' ||
      st === 'accepted' ||
      st === 'driver_matched' ||
      st === 'paired' ||
      Boolean(row.matched_at);

    if (isCancelled) {
      return { allowed: false, error: '此訂單已取消，未能修改。' };
    }
    if (isCompleted) {
      return { allowed: false, error: '此訂單已完成，未能修改。' };
    }
    if (/(?:一口價|正價\s*\+)/i.test(String(row.fare_mode || row.discount_mode || ''))) {
      return { allowed: false, error: '如需修改或取消訂單，請直接聯絡客服' };
    }
    if (isShipped || isDriverMatchedOrAssigned) {
      return { allowed: false, error: '司機已接單或訂單已出貨，如需修改請直接聯絡司機或客服。' };
    }

    // open / pending / matching（未出貨、未派司機）容許自助修改
    return { allowed: true };
  } catch (e) {
    console.warn('[EditLockCheck] 檢查訂單狀態出錯：', e.message || e);
    return { allowed: true };
  }
}

async function getInstantOrderMessageIds(bookingId) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !bookingId) {
    return { discordMessageId: null, telegramMessageId: null };
  }
  const cleanId = String(bookingId).trim().replace(/^#/, '');
  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  try {
    let res = await fetch(
      `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=discord_message_id,telegram_message_id,whatsapp_message_id,remarks,pickup,customer_message&limit=1`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
        }
      }
    );
    if (!res.ok) {
      res = await fetch(
        `${cleanUrl}/rest/v1/instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=discord_message_id,telegram_message_id,remarks,pickup,customer_message&limit=1`,
        {
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
          }
        }
      );
    }
    const rows = res.ok ? await res.json().catch(() => []) : [];
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    return {
      found: Boolean(row),
      isTestRow: row ? isTestBookingPayload({ remarks: row.remarks, pickup: row.pickup, customerMessage: row.customer_message }) : false,
      discordMessageId: row && row.discord_message_id ? String(row.discord_message_id) : null,
      telegramMessageId: row && row.telegram_message_id ? String(row.telegram_message_id) : null,
      whatsappMessageId: row && row.whatsapp_message_id ? String(row.whatsapp_message_id) : null
    };
  } catch (e) {
    console.warn('[InstantMsgIds] 讀取舊訊息 ID 失敗：', e.message || e);
    return { discordMessageId: null, telegramMessageId: null };
  }
}

function buildCalendarEvent(data, bookingId, discordMessageId, routingOpts = {}) {
  const startTime = new Date(data.date + 'T' + data.time + ':00+08:00');
  const endTime = new Date(startTime);
  endTime.setMinutes(endTime.getMinutes() + 60);

  const isStaffBooking = data.isInternalBooking === true || data.isStaffOrder === true;
  const resolvedStaffName = isStaffBooking ? String(data.staffName || '工作人員').trim() : '';
  const bookingSourceMark = isStaffBooking
    ? ('\n\n[網站預約] 👤 由 ' + resolvedStaffName + ' 落單')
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
    ...(data.pickupIsGps === true && Number.isFinite(Number(data.pickupLat)) && Number.isFinite(Number(data.pickupLng))
      ? {
          pickupIsGps: 'true',
          pickupLat: Number(data.pickupLat).toFixed(6),
          pickupLng: Number(data.pickupLng).toFixed(6)
        }
      : {}),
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
    feeMode: isFixedFareOrder(data) ? '一口價' : (data.feeMode || ''),
    isFixedFare: isFixedFareOrder(data) ? 'true' : 'false',
    fixedFareAmount: isFixedFareOrder(data) ? String(data.fixedFareAmount || data.totalFare || '') : '',
    estimatedFare: String(isFixedFareOrder(data) ? (data.fixedFareAmount || data.totalFare || '') : (data.totalFare || '')),
    tunnelNote: String(data.tunnelNote || '').trim(),
    baseFare: String(data.currentBaseFare || 0),
    tunnelFee: String(data.currentTunnelFee || 0),
    surcharge: String(data.surcharge || 0),
    selectedFareMode: String(data.selectedFareMode || 'normal'),
    selectedCarName: String(data.selectedCarName || ''),
    orderType: data.orderType || 'booking',
    isStaffOrder: isStaffBooking ? 'true' : 'false',
    staffName: resolvedStaffName,
    ...(routingOpts.isTestOrder || isTestBookingPayload(data) ? { isTestOrder: 'true' } : {}),
    ...(routingOpts.testRoute ? { testRoute: String(routingOpts.testRoute) } : {})
  };
  if (discordMessageId) privateProps.discordMessageId = String(discordMessageId);

  const routeArrow = stopoversStr ? ' →（有中途站）→ ' : ' → ';
  const isTestCal = Boolean(routingOpts.isTestOrder || isTestBookingPayload(data));
  const testPrefix = isTestCal ? '【測試】' : '';

  const isAirportFlight = Boolean(
    /機場|机场|airport|hkia/i.test(cleanPickup) &&
    String(data.flightNo || '').trim()
  );

  return {
    summary: testPrefix + '🚕 ' + cleanPickup + routeArrow + cleanDropoff + ' - ' + (data.carType || '的士預約'),
    description: description + bookingSourceMark,
    start: { dateTime: startTime.toISOString(), timeZone: 'Asia/Hong_Kong' },
    end: { dateTime: endTime.toISOString(), timeZone: 'Asia/Hong_Kong' },
    colorId: '10',
    reminders: isAirportFlight
      ? { useDefault: false, overrides: [] }
      : { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] },
    extendedProperties: { private: privateProps }
  };
}

async function addToGoogleCalendar(data, bookingId, discordMessageId, routingOpts = {}) {
  const calendar = getCalendarClient();
  const resource = buildCalendarEvent(data, bookingId, discordMessageId, routingOpts);
  const result = await calendar.events.insert({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    resource: resource,
    sendUpdates: 'none'
  });
  console.log('成功加入日曆：', result.data.htmlLink);
  return result.data;
}

async function updateGoogleCalendar(existing, data, routingOpts = {}) {
  const calendar = getCalendarClient();
  const prevPriv = existing.existingPrivateProps || {};
  const hasPrevCreatorFlag = prevPriv.isStaffOrder !== undefined && prevPriv.isStaffOrder !== null && String(prevPriv.isStaffOrder).trim() !== '';
  const origCreatorIsStaff = hasPrevCreatorFlag ? (String(prevPriv.isStaffOrder) === 'true') : false;
  const origCreatorName = hasPrevCreatorFlag ? String(prevPriv.staffName || '').trim() : '';
  const dataForCalCreator = Object.assign({}, data, {
    isStaffOrder: origCreatorIsStaff,
    isInternalBooking: origCreatorIsStaff,
    staffName: origCreatorName
  });
  const resource = buildCalendarEvent(dataForCalCreator, existing.bookingId, existing.discordMessageId, routingOpts);

  if (!resource.extendedProperties) resource.extendedProperties = {};
  if (!resource.extendedProperties.private) resource.extendedProperties.private = {};
  if (existing.telegramMessageId) {
    resource.extendedProperties.private.telegramMessageId = String(existing.telegramMessageId);
  }
  if (existing.whatsappMessageId) {
    resource.extendedProperties.private.whatsappMessageId = String(existing.whatsappMessageId);
  }
  const preserveKeys = [
    'dispatchStatus', 'claimedByAdmin', 'followedByName', 'followedAt',
    'assignedDriverId', 'assignedDriverLoginCode', 'assignedDriverName',
    'assignedDriverPhone', 'assignedDriverPlate', 'assignedAt',
    'contactedAt', 'contactedByName',
    'shippedAt', 'shippedByName', 'shippedByPhone',
    'dispatchLogs', 'reminder30Sent', 'reminder30LastSentAt', 'reminder30Count'
  ];
  preserveKeys.forEach((k) => {
    if (prevPriv[k] !== undefined && prevPriv[k] !== null && String(prevPriv[k]).trim() !== '') {
      resource.extendedProperties.private[k] = String(prevPriv[k]);
    }
  });
  const prevDesc = String(existing.existingDescription || '');
  const preservedTags = prevDesc.match(/[\[［](?:已接手跟進|已指派司機|已指派|已出貨)[^\]］]*[\]］]/g) || [];
  preservedTags.forEach((tag) => {
    if (resource.description.indexOf(tag) < 0) {
      resource.description = resource.description + '\n' + tag;
    }
  });
  // 保留原本落單者身份（避免修改訂單時覆蓋「網站自助落單」或「由 XX 落單」）
  if (prevPriv.isStaffOrder !== undefined && prevPriv.isStaffOrder !== null && String(prevPriv.isStaffOrder).trim() !== '') {
    resource.extendedProperties.private.isStaffOrder = String(prevPriv.isStaffOrder);
    resource.extendedProperties.private.staffName = String(prevPriv.staffName || '').trim();
  }

  let calEditorName = '自助修改';
  if (routingOpts && routingOpts.adminEditorName) {
    calEditorName = String(routingOpts.adminEditorName).trim();
  } else if (data.isStaffOrder || data.isInternalBooking) {
    calEditorName = String(data.staffName || '管理員').trim();
  } else if (isPendingAdminEditorValid(prevPriv, routingOpts && routingOpts.clientIp)) {
    calEditorName = String(prevPriv.pendingAdminEditorName || '管理員').trim();
  }
  const calEditedAtIso = new Date().toISOString();
  const prevCalHistory = Array.isArray(existing.editHistory) ? existing.editHistory : [];
  const nextCalHistory = [...prevCalHistory, { by: calEditorName, at: calEditedAtIso }].slice(-15);
  resource.extendedProperties.private.lastEditedBy = calEditorName;
  resource.extendedProperties.private.lastEditedAt = calEditedAtIso;
  resource.extendedProperties.private.editHistory = JSON.stringify(nextCalHistory);
  // 單次消耗後立即清除待修改管理員標記，避免日後客人自助修改誤記為管理員
  resource.extendedProperties.private.pendingAdminEditorName = null;
  resource.extendedProperties.private.pendingAdminEditorAt = null;
  resource.extendedProperties.private.pendingAdminEditorIp = null;

  const result = await calendar.events.patch({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    eventId: existing.eventId,
    resource: resource,
    sendUpdates: 'none'
  });
  console.log('日曆已更新：', result.data.htmlLink);
  return result.data;
}

async function patchCalendarMessageIds(eventId, discordMessageId, telegramMessageId, testRoute = undefined, whatsappMessageId = null, knownPrivateProps = null) {
  const hasDc = discordMessageId !== null && discordMessageId !== undefined && String(discordMessageId).trim() !== '';
  const hasTg = telegramMessageId !== null && telegramMessageId !== undefined && String(telegramMessageId).trim() !== '';
  const hasWa = whatsappMessageId !== null && whatsappMessageId !== undefined && String(whatsappMessageId).trim() !== '';
  const hasRoute = testRoute !== undefined && testRoute !== null && String(testRoute).trim() !== '';
  if (!eventId || (!hasDc && !hasTg && !hasWa && !hasRoute)) return;
  try {
    const calendar = getCalendarClient();
    let existing = knownPrivateProps && typeof knownPrivateProps === 'object' ? knownPrivateProps : null;
    if (!existing) {
      const ev = await calendar.events.get({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: eventId
      });
      existing = (ev.data.extendedProperties && ev.data.extendedProperties.private) || {};
    }
    const merged = Object.assign({}, existing);

    if (discordMessageId !== null && discordMessageId !== undefined) {
      merged.discordMessageId = String(discordMessageId);
    }
    if (telegramMessageId !== null && telegramMessageId !== undefined) {
      merged.telegramMessageId = String(telegramMessageId);
    }
    if (whatsappMessageId !== null && whatsappMessageId !== undefined) {
      merged.whatsappMessageId = String(whatsappMessageId);
    }
    if (testRoute !== undefined && testRoute !== null && String(testRoute).trim() !== '') {
      merged.testRoute = String(testRoute).trim();
    }

    await calendar.events.patch({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      eventId: eventId,
      resource: { extendedProperties: { private: merged } }
    });
    console.log('已回寫 message IDs');
  } catch (e) {
    console.error('回寫 message IDs 失敗：', e);
  }
}

function buildDiscordMessage(data, bookingId, isUpdate, changedFields, platform = 'discord', opts = {}) {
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

  if (isUpdate) {
    const now = new Date().toLocaleString('zh-HK', {
      timeZone: 'Asia/Hong_Kong',
      hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    });
    const editorNote = (opts && opts.adminEditorName) ? (' · 由 **' + String(opts.adminEditorName).trim() + '** 修改') : '';
    let header = '🔄 **【訂單已修改】** _(' + now + ')_' + editorNote + '\n';

    const diffText = buildChangedFieldsText(changedFields, isInstantOrder);
    if (diffText) {
      header += '\n**修改內容：**\n' + diffText + '\n\n';
    } else if (data.convertedFromInstantId) {
      header += '\n**修改內容：**\n· 訂單類型：即時訂單 → 預約訂單\n\n';
    } else {
      header += '\n_（未能偵測具體修改欄位）_\n\n';
    }
    header += '**最新訂單內容：**\n';
    body = header + body;
  }

  body = body.replace(/\n*[🔴🔸]+\s*$/g, '').replace(/^\s*[🔴🔸]+\s*$/gm, '').replace(/(📅[^\n]*?)\s*(⏰)/g, '$1\n$2').replace(/\n{3,}/g, '\n\n').trim();
  body = insertBookingIdAfterFare(body, bookingId);
  body = formatPhoneLinksForPlatform(body, platform);

  if (!isInstantOrder && bookingId && body.indexOf('查看/修改訂單') < 0) {
    const editBase = String(opts.editBaseUrl || 'https://hktaxiservice.netlify.app').replace(/\/+$/, '');
    body = body.replace(
      new RegExp('🆔\\s*`' + bookingId + '`', 'g'),
      '🆔 `' + bookingId + '` | [📋 查看/修改訂單](' + editBase + '/booking.html?edit=' + bookingId + ')'
    );
  }

  const hasOrigCreatorOverride = isUpdate && opts && typeof opts.origIsStaffOrder === 'boolean';
  const isStaffBooking = hasOrigCreatorOverride
    ? opts.origIsStaffOrder
    : (data.isInternalBooking === true || data.isStaffOrder === true);
  const hasStaffLine = /(?:👤|🧑‍💼)\s*由\s*[^\n]+\s*(?:落單|轉預約單)|⚡\s*即時訂單\s*⚡\s*\*\*[^\n]+\*\*\s*落單/.test(body);
  if (isStaffBooking && !hasStaffLine) {
    const resolvedStaffName = hasOrigCreatorOverride
      ? String(opts.origStaffName || '管理員').trim()
      : String(data.staffName || '管理員').trim();
    if (body.indexOf('⚡ 即時訂單 ⚡') >= 0) {
      body = body.replace('⚡ 即時訂單 ⚡', '⚡ 即時訂單 ⚡ **' + resolvedStaffName + '** 落單');
    } else {
      const staffLine = '👤 由 **' + resolvedStaffName + '** 落單';
      const idLineRegex = /(🆔\s*`[^`]+`[^\n]*)/;
      if (idLineRegex.test(body)) {
        body = body.replace(idLineRegex, '$1\n' + staffLine);
      } else {
        const dividerMatch = body.match(/\n*🔴+$/);
        if (dividerMatch) {
          body = body.slice(0, dividerMatch.index) + '\n\n' + staffLine + '\n\n' + dividerMatch[0].replace(/^\n+/, '');
        } else {
          body = body + '\n\n' + staffLine;
        }
      }
    }
  }

  const isTestMsg = Boolean(opts.isTestOrder || isTestBookingPayload(data));
  if (isTestMsg && body.indexOf('【測試】') < 0) {
    body = '【測試】' + body;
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
        console.warn('[Retry] 429 Rate Limit，等 ' + waitMs + 'ms 後重試');
        await new Promise(function(r) { setTimeout(r, waitMs); });
        lastResponse = res;
        continue;
      }
      if (res.status >= 500) {
        const waitMs = (attempt + 1) * 2000;
        console.warn('[Retry] ' + res.status + ' Server Error，等 ' + waitMs + 'ms 後重試');
        await new Promise(function(r) { setTimeout(r, waitMs); });
        lastResponse = res;
        continue;
      }
      return res;
    } catch (e) {
      if (attempt < maxRetries - 1) {
        const waitMs = (attempt + 1) * 2000;
        console.warn('[Retry] 網絡錯誤：' + e.message);
        await new Promise(function(r) { setTimeout(r, waitMs); });
        continue;
      }
      throw e;
    }
  }
  return lastResponse;
}

async function sendDiscordNotification(data, bookingId, waitForId, isUpdate, changedFields, channelType = 'booking', opts = {}) {
  if (SKIP_DISCORD_NOTIFY) {
    console.log('[Discord] SKIP_DISCORD_NOTIFY 已啟用，跳過發送 (' + channelType + ')');
    return null;
  }
  const webhookUrl = opts.targets ? opts.targets.dcWebhook : (channelType === 'instant' ? DISCORD_WEBHOOK_INSTANT : DISCORD_WEBHOOK_BOOKING);

  if (!webhookUrl) {
    console.log('Discord 未設定或依測試分流跳過 (' + channelType + ')');
    return null;
  }

  const randomDelay = Math.floor(Math.random() * 800);
  await new Promise(function(r) { setTimeout(r, randomDelay); });

  const message = buildDiscordMessage(data, bookingId, isUpdate === true, changedFields || null, 'discord', opts);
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
        console.log('Discord 已發送 (' + channelType + ')，含 messageId：', json.id);
        return json.id ? String(json.id) : null;
      }
      const errText = res ? await res.text().catch(function() { return ''; }) : '';
      console.warn('[Discord] wait=true 失敗 (' + channelType + ')。狀態:', res ? res.status : '無回應', errText);
    } catch (e) {
      console.warn('[Discord] wait=true 拋錯 (' + channelType + ')：', e.message);
    }
  }

  try {
    const res = await fetchWithRetry(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: reqBody
    }, 3);
    if (res && res.ok) {
      console.log('Discord 通知已發送 (' + channelType + ')，無 messageId');
    } else {
      const errText = res ? await res.text().catch(function() { return ''; }) : '';
      console.error('[Discord] 普通 POST 失敗 (' + channelType + ')。狀態:', res ? res.status : '無回應', errText);
    }
    return null;
  } catch (error) {
    console.error('[Discord] 普通 POST 拋錯 (' + channelType + ')：', error);
    return null;
  }
}

async function deleteDiscordMessage(messageId, channelType = 'booking', targetsOverride = null) {
  if (SKIP_DISCORD_NOTIFY) return false;
  const cleanMsgId = String(messageId || '').trim();
  if (!cleanMsgId) return false;
  const webhookUrl = targetsOverride ? targetsOverride.dcWebhook : (channelType === 'instant' ? DISCORD_WEBHOOK_INSTANT : DISCORD_WEBHOOK_BOOKING);

  if (!webhookUrl) return false;

  const wh = parseDiscordWebhook(webhookUrl);
  if (!wh) {
    console.error('無法解析 Discord webhook URL (' + channelType + ')');
    return false;
  }

  const deleteUrl = 'https://discord.com/api/webhooks/' + wh.id + '/' + wh.token + '/messages/' + encodeURIComponent(cleanMsgId);
  try {
    const res = await fetchWithRetry(deleteUrl, { method: 'DELETE' }, 2);
    if (res && (res.ok || res.status === 404)) {
      console.log('Discord 舊訊息已刪除或已不存在 (' + channelType + ')：', cleanMsgId);
      return true;
    }
    const errText = res ? await res.text().catch(function() { return ''; }) : '';
    console.error('[Discord] 刪除失敗 (' + (res ? res.status : '無回應') + ')：', errText);
    return false;
  } catch (e) {
    console.error('[Discord] 刪除拋錯：', e);
    return false;
  }
}

async function updateDiscordNotification(existing, data, changedFields, channelType, opts = {}) {
  console.log('Discord：發新訊息 + 刪舊訊息 (' + channelType + ')');
  const oldMessageId = existing.discordMessageId;
  const newMessageId = await sendDiscordNotification(data, existing.bookingId, true, true, changedFields, channelType, {
    targets: opts.sendTargets || null,
    editBaseUrl: opts.editBaseUrl,
    isTestOrder: opts.isTestOrder,
    adminEditorName: opts.adminEditorName || '',
    origIsStaffOrder: opts.origIsStaffOrder,
    origStaffName: opts.origStaffName || ''
  });

  if (!newMessageId) {
    if (opts.sendTargets && !opts.sendTargets.dcWebhook) {
      return oldMessageId || null;
    }
    console.error('Discord 新訊息發送失敗，保留舊訊息唔刪');
    return oldMessageId || null;
  }
  if (oldMessageId && String(oldMessageId) !== String(newMessageId)) {
    await deleteDiscordMessage(oldMessageId, channelType, opts.delTargets || opts.sendTargets || null);
  }
  if (!opts.skipCalendarPatch && newMessageId) {
    await patchCalendarMessageIds(existing.eventId, newMessageId, null, opts.testRoute);
  }
  return String(newMessageId);
}


function convertToWhatsAppText(text) {
  if (!text) return '';
  let result = String(text);

  result = result.replace(/```(\w*)\n?([\s\S]*?)```/g, function(_, lang, code) {
    return String(code).trim();
  });
  result = result.replace(/\*\*\[([^\]]+)\]\(<([^>]+)>\)\*\*/g, function(_, label, url) {
    return url.startsWith('tel:') ? ('*' + label + '*') : (label + '：' + url);
  });
  result = result.replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, function(_, label, url) {
    return url.startsWith('tel:') ? ('*' + label + '*') : (label + '：' + url);
  });
  result = result.replace(/\[([^\]]+)\]\(<([^>]+)>\)/g, function(_, label, url) {
    return url.startsWith('tel:') ? label : (label + '：' + url);
  });
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function(_, label, url) {
    return url.startsWith('tel:') ? label : (label + '：' + url);
  });
  result = result.replace(/\*\*(.+?)\*\*/g, '*$1*');
  result = result.replace(/`([^`]+)`/g, '$1');
  result = result.replace(/<tel:([^>]+)>/g, '$1');
  // 僅針對 WhatsApp：移除冗長嘅 wa.me 連結（直接撳電話號碼即可對話）同最底紅點分隔線
  result = result.replace(/\s*\|\s*WhatsApp\s*[：:]\s*https?:\/\/wa\.me\/\d+/gi, '');
  result = result.replace(/\n*[🔴🔸]+\s*$/g, '').replace(/^\s*[🔴🔸]+\s*$/gm, '').replace(/\n{3,}/g, '\n\n');
  return result.trim();
}

async function sendWhatsAppNotification(message, channelType = 'booking', targetsOverride = null) {
  if (SKIP_WHATSAPP_NOTIFY) {
    console.log('[WhatsApp] SKIP_WHATSAPP_NOTIFY 已啟用，跳過發送 (' + channelType + ')');
    return { success: false, messageId: null, skipped: true };
  }
  const waUrl = (targetsOverride && targetsOverride.waUrl) || getGreenApiUrl();
  const waIdInstance = (targetsOverride && targetsOverride.waIdInstance) || getGreenApiIdInstance();
  const waToken = (targetsOverride && targetsOverride.waToken) || getGreenApiToken();
  const chatId = targetsOverride
    ? targetsOverride.waChatId
    : (channelType === 'instant' ? getWhatsappChatIdInstant() : getWhatsappChatIdBooking());

  if (!waUrl || !waIdInstance || !waToken || !chatId) {
    console.log('[WhatsApp] 未設定 GREEN-API 或依測試分流跳過 (' + channelType + ')');
    return { success: false, messageId: null };
  }

  const endpoint = `${String(waUrl).replace(/\/+$/, '')}/waInstance${encodeURIComponent(waIdInstance)}/sendMessage/${encodeURIComponent(waToken)}`;
  const waText = convertToWhatsAppText(dedupeRouteTunnelSuffixes(message));

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: String(chatId),
          message: waText,
          linkPreview: false
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    const data = res ? await res.json().catch(() => ({})) : {};
    if (res && res.ok && data && data.idMessage) {
      console.log('✅ WhatsApp 發送成功 (' + channelType + ')，idMessage:', data.idMessage);
      return { success: true, messageId: String(data.idMessage) };
    }
    console.error('❌ WhatsApp 發送失敗 (' + channelType + '):', res ? res.status : '無回應', data);
    return { success: false, messageId: null };
  } catch (e) {
    console.error('❌ WhatsApp 發送拋錯：', e.message);
    return { success: false, messageId: null };
  }
}

async function deleteWhatsAppMessage(messageId, channelType = 'booking', targetsOverride = null) {
  if (SKIP_WHATSAPP_NOTIFY) return false;
  const cleanMsgId = String(messageId || '').trim();
  const waUrl = (targetsOverride && targetsOverride.waUrl) || getGreenApiUrl();
  const waIdInstance = (targetsOverride && targetsOverride.waIdInstance) || getGreenApiIdInstance();
  const waToken = (targetsOverride && targetsOverride.waToken) || getGreenApiToken();
  const chatId = targetsOverride
    ? targetsOverride.waChatId
    : (channelType === 'instant' ? getWhatsappChatIdInstant() : getWhatsappChatIdBooking());

  if (!cleanMsgId || !waUrl || !waIdInstance || !waToken || !chatId) return false;

  const endpoint = `${String(waUrl).replace(/\/+$/, '')}/waInstance${encodeURIComponent(waIdInstance)}/deleteMessage/${encodeURIComponent(waToken)}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: String(chatId),
          idMessage: cleanMsgId
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    if (res && (res.ok || res.status === 404)) {
      console.log('✅ WhatsApp 舊訊息已刪除 (' + channelType + ')：', cleanMsgId);
      return true;
    }
    const errText = res ? await res.text().catch(() => '') : '';
    console.warn('❌ WhatsApp 刪除失敗 (' + channelType + '):', res ? res.status : '無回應', errText);
    return false;
  } catch (e) {
    console.warn('❌ WhatsApp 刪除拋錯：', e.message);
    return false;
  }
}

async function updateWhatsAppNotification(existing, data, changedFields, channelType, opts = {}) {
  console.log('WhatsApp：發新訊息 + 刪舊訊息 (' + channelType + ')');
  const oldMessageId = existing.whatsappMessageId;

  const message = buildDiscordMessage(data, existing.bookingId, true, changedFields || null, 'whatsapp', opts);
  const result = await sendWhatsAppNotification(message, channelType, opts.sendTargets || null);

  if (!result.success) {
    if (opts.sendTargets && !opts.sendTargets.waChatId) {
      return oldMessageId || null;
    }
    console.error('WhatsApp 新訊息發送失敗，保留舊訊息唔刪');
    return oldMessageId || null;
  }

  if (oldMessageId && String(oldMessageId) !== String(result.messageId)) {
    await deleteWhatsAppMessage(oldMessageId, channelType, opts.delTargets || opts.sendTargets || null);
  }

  if (!opts.skipCalendarPatch && result.messageId) {
    await patchCalendarMessageIds(existing.eventId, null, null, opts.testRoute, result.messageId);
  }
  return result.messageId ? String(result.messageId) : (oldMessageId || null);
}
