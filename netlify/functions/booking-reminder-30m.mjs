import webpush from 'web-push';
import { google } from 'googleapis';

export const config = {
  schedule: '*/5 * * * *'
};

// ===== 測試模式自動分流（備注含 test / 標題含【測試】、測試帳號 1111/2222/3333...） =====
const TEST_REMARK_MARKER_RE = /(?:^|[^a-zA-Z])test(?=$|[^a-zA-Z])|【測試】|\[測試\]|測試/i;
const TEST_TAG_ONLY_RE = /【測試】|\[測試\]/i;

function isTestSiteRuntime() {
  if (String(process.env.IS_TEST_SITE || '').trim().toLowerCase() === 'true') return true;
  if (String(process.env.SITE_MODE || '').trim().toLowerCase() === 'test') return true;
  const envStr = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.SITE_NAME].join(' ');
  return /hktaxiservice-test/i.test(envStr);
}

function isAllowTestToProdEnabled() {
  const v = String(process.env.ALLOW_TEST_TO_PROD || '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

function shouldSiteProcessEvent(ev, isTestSite, allowTestToProd) {
  const evIsTest = isTestCalendarEvent(ev);
  const testRoute = String(ev?.extendedProperties?.private?.testRoute || '').trim().toLowerCase();
  if (!evIsTest) return !isTestSite;
  if (isTestSite) return testRoute !== 'prod';
  return Boolean(allowTestToProd && testRoute !== 'test');
}

function isTestAccountProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const code = String(profile.login_code || profile.loginCode || '').trim().toLowerCase();
  if (!code) return false;
  const extraRaw = String(process.env.TEST_LOGIN_CODES || '').trim();
  if (extraRaw) {
    const extraSet = new Set(extraRaw.split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
    if (extraSet.has(code)) return true;
  }
  return /^([1-9])\1{3}$/.test(code);
}

function hasTestRemarkLine(text) {
  const s = String(text || '');
  if (!s) return false;
  if (TEST_TAG_ONLY_RE.test(s)) return true;
  const m = s.match(/(?:📝\s*)?(?:備注|備註|Remarks?)[：:]\s*([^\n]+)/i);
  if (m && m[1] && TEST_REMARK_MARKER_RE.test(m[1])) return true;
  return false;
}

function isTestCalendarEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  if (priv.isTestOrder === 'true' || priv.isTestOrder === true) return true;
  if (priv.remarks && TEST_REMARK_MARKER_RE.test(String(priv.remarks))) return true;
  if (priv.pickup && TEST_TAG_ONLY_RE.test(String(priv.pickup))) return true;
  const summary = String(ev.summary || '').trim();
  if (summary && TEST_REMARK_MARKER_RE.test(summary)) return true;
  const desc = String(ev.description || '');
  const isWebsite = priv.orderType === 'booking' || Boolean(priv.bookingId) || desc.includes('[網站預約]');
  if (!isWebsite && desc && TEST_REMARK_MARKER_RE.test(desc)) return true;
  if (hasTestRemarkLine(desc)) return true;
  return false;
}

function isTestSyncRow(syncRow) {
  if (!syncRow || typeof syncRow !== 'object') return false;
  if (syncRow.remarks && TEST_REMARK_MARKER_RE.test(String(syncRow.remarks))) return true;
  const pickup = String(syncRow.pickup || '').trim();
  if (pickup && TEST_TAG_ONLY_RE.test(pickup)) return true;
  const isManual = String(syncRow.dropoff || '').trim() === '日曆手動單';
  if (isManual) {
    if (pickup && TEST_REMARK_MARKER_RE.test(pickup)) return true;
    if (syncRow.customer_message && TEST_REMARK_MARKER_RE.test(String(syncRow.customer_message))) return true;
  } else if (hasTestRemarkLine(syncRow.customer_message)) {
    return true;
  }
  return false;
}

function resolveBookingExternalTargets(isTest, isTestSite, allowTestToProd = false, forceRoute = '', channelType = 'booking') {
  const isInstantCh = String(channelType || '').trim().toLowerCase() === 'instant';
  const prodTargets = {
    tgToken: process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isInstantCh ? (process.env.TELEGRAM_CHAT_ID_INSTANT || '') : (process.env.TELEGRAM_CHAT_ID_BOOKING || ''),
    dcWebhook: String(isInstantCh ? (process.env.DISCORD_WEBHOOK_INSTANT || '') : (process.env.DISCORD_WEBHOOK_BOOKING || '')).trim()
  };
  const testOnlyTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isInstantCh ? (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || '') : (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || ''),
    dcWebhook: String(isInstantCh ? (process.env.TEST_DISCORD_WEBHOOK_INSTANT || '') : (process.env.TEST_DISCORD_WEBHOOK_BOOKING || '')).trim()
  };
  const testSiteOwnTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isInstantCh
      ? (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || process.env.TELEGRAM_CHAT_ID_INSTANT || '')
      : (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || process.env.TELEGRAM_CHAT_ID_BOOKING || ''),
    dcWebhook: String(isInstantCh
      ? (process.env.TEST_DISCORD_WEBHOOK_INSTANT || process.env.DISCORD_WEBHOOK_INSTANT || '')
      : (process.env.TEST_DISCORD_WEBHOOK_BOOKING || process.env.DISCORD_WEBHOOK_BOOKING || '')
    ).trim()
  };
  const emptyTargets = { tgToken: '', tgChatId: '', dcWebhook: '' };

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
  if (isTestSite) return emptyTargets;
  return prodTargets;
}

function parseServiceAccountJson(rawValue) {
  let text = String(rawValue || '').trim();
  if (!text) return null;
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"'))
  ) {
    text = text.slice(1, -1).trim();
  }
  let creds;
  try {
    creds = JSON.parse(text);
  } catch {
    const fixedNewlines = text.replace(
      /("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/,
      (_, prefix, keyBody, suffix) => {
        const escapedBody = keyBody
          .replace(/\r\n/g, '\\n')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\n');
        return `${prefix}${escapedBody}${suffix}`;
      }
    );
    creds = JSON.parse(fixedNewlines);
  }
  if (creds && typeof creds.private_key === 'string') {
    creds.private_key = creds.private_key.replace(/\\n/g, '\n');
  }
  return creds;
}

function getCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    throw new Error('未設定 GOOGLE_SERVICE_ACCOUNT 或 GOOGLE_CALENDAR_ID');
  }
  const credentials = parseServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
}

function getTodayStartHkIso() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}T00:00:00+08:00`;
}

function buildManualCalendarCode(eventId) {
  const str = String(eventId || '').trim();
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const code = (hash >>> 0).toString(36).toUpperCase().padStart(5, '0').slice(-5);
  return `C${code}`;
}

function isCalendarTaxiBookingEvent(ev) {
  if (!ev || ev.status === 'cancelled') return false;
  if (!ev.start || !ev.start.dateTime) return false;
  const summary = String(ev.summary || '').trim();
  const desc = String(ev.description || '').trim();
  return Boolean(summary || desc);
}

function isAirportFlightBooking(ev, priv = {}) {
  const isWebsite =
    priv.orderType === 'booking' ||
    Boolean(priv.bookingId) ||
    String(ev?.description || '').includes('[網站預約]');
  if (!isWebsite) return false;
  const pickupText = String(priv.pickup || '').trim();
  const flightNoText = String(priv.flightNo || '').trim();
  if (!pickupText || !flightNoText) return false;
  return /機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(pickupText);
}

function normalizeFlightNo(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function isValidBaggageBeltVal(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  return !/^(?:-|—|–|n\/a|na|none|nil|null|無|沒有|冇)$/i.test(s);
}

function resolveAirportReminderCutoffMs(startMs, priv = {}) {
  const baggageAtMs = priv.flightBaggageAt ? Date.parse(String(priv.flightBaggageAt)) : NaN;
  if (Number.isFinite(baggageAtMs)) {
    return baggageAtMs + 60 * 60 * 1000;
  }
  const atGateAtMs = priv.flightAtGateAt ? Date.parse(String(priv.flightAtGateAt)) : NaN;
  if (Number.isFinite(atGateAtMs)) {
    return atGateAtMs + 90 * 60 * 1000;
  }
  return startMs + 120 * 60 * 1000;
}

function extractInstantFlightInfoForReminder(row) {
  if (!row || typeof row !== 'object') return null;
  const pickupText = String(row.pickup || '').trim();
  if (!/機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(pickupText)) return null;
  const rawRemarks = String(row.remarks || '');
  const rawMsg = String(row.customer_message || '');

  let flightNo = String(row.flight_no || '').trim().toUpperCase();
  if (!flightNo) {
    const rmMatch = rawRemarks.match(/\[航班\s+([^\]]+)\]/);
    if (rmMatch && rmMatch[1]) flightNo = rmMatch[1].trim().replace(/\s+/g, '').toUpperCase();
  }
  if (!flightNo && rawMsg) {
    const m = rawMsg.match(/(?:✈️\s*)?(?:航班編號|航班|Flight)[：:]\s*([A-Za-z0-9\s-]+)/i);
    if (m && m[1]) flightNo = m[1].trim().replace(/\s+/g, '').toUpperCase();
  }
  const normFlight = normalizeFlightNo(flightNo);
  if (!normFlight) return null;

  let arrivalDate = '';
  let arrivalTime = '';
  const tm = rawMsg.match(/(?:⏰\s*)?(?:降落時間|Arrival\s*Time)[：:]\s*(?:(\d{4}-\d{2}-\d{2})\s+)?(\d{1,2}:\d{2})/i);
  if (tm) {
    if (tm[1]) arrivalDate = tm[1].trim();
    if (tm[2]) {
      const [hh, mm] = tm[2].split(':');
      arrivalTime = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
  }
  const createdMs = row.created_at ? Date.parse(row.created_at) : Date.now();
  const baseMs = Number.isFinite(createdMs) ? createdMs : Date.now();
  const createdHk = getHkDatePartsFromMs(baseMs);
  if (!arrivalDate) {
    arrivalDate = createdHk.date;
    if (arrivalTime) {
      const sameDayMs = Date.parse(`${arrivalDate}T${arrivalTime}:00+08:00`);
      if (Number.isFinite(sameDayMs)) {
        if (sameDayMs - baseMs > 12 * 60 * 60 * 1000) {
          arrivalDate = getHkDatePartsFromMs(baseMs - 24 * 60 * 60 * 1000).date;
        } else if (sameDayMs - baseMs < -12 * 60 * 60 * 1000) {
          arrivalDate = getHkDatePartsFromMs(baseMs + 24 * 60 * 60 * 1000).date;
        }
      }
    }
  }
  return {
    flightNo: normFlight,
    date: arrivalDate,
    time: arrivalTime || createdHk.time,
    schedDisplay: [arrivalDate, arrivalTime].filter(Boolean).join(' ').trim()
  };
}

function getHkDatePartsFromMs(ms) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hh = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${hh}:${map.minute}`
  };
}

async function fetchHkiaArrivalFlightsByDate(dateStr) {
  const cleanDate = String(dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return [];
  const url = `https://www.hongkongairport.com/flightinfo-rest/rest/flights/past?date=${encodeURIComponent(cleanDate)}&lang=en&cargo=false&arrival=true`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        'User-Agent': 'HKTaxiDispatch/1.0'
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.warn('[REMINDER-30M HKIA HTTP ERR]', { date: cleanDate, status: res.status });
      return [];
    }
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const dayObj = data.find((d) => d && d.date === cleanDate) || data[0];
    return Array.isArray(dayObj?.list) ? dayObj.list : [];
  } catch (e) {
    console.warn('[REMINDER-30M HKIA FETCH ERR]', cleanDate, e?.message || e);
    return [];
  }
}

function parseHkiaStatusTime(statusRaw, schedDateStr, schedTimeStr) {
  const status = String(statusRaw || '').trim();
  if (!status) return { status, isAtGate: false, isLanded: false, isCancelled: false, targetMs: null, targetDate: null, targetTime: null };

  const isAtGate = /^At gate\b/i.test(status);
  const isLanded = /^(?:At gate|Landed)\b/i.test(status);
  const isCancelled = /^Cancelled\b/i.test(status);
  const timeMatch = status.match(/(\d{1,2}):(\d{2})/);
  if (!timeMatch) {
    return { status, isAtGate, isLanded, isCancelled, targetMs: null, targetDate: null, targetTime: null };
  }

  const hh = String(timeMatch[1]).padStart(2, '0');
  const mm = String(timeMatch[2]).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;

  let dateStr = schedDateStr;
  const dateMatch = status.match(/\((\d{2})\/(\d{2})\/(\d{4})\)/);
  if (dateMatch) {
    dateStr = `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
  } else if (schedDateStr && schedTimeStr) {
    const schedMs = Date.parse(`${schedDateStr}T${schedTimeStr.length === 5 ? `${schedTimeStr}:00` : schedTimeStr}+08:00`);
    const sameDayMs = Date.parse(`${schedDateStr}T${timeStr}:00+08:00`);
    if (Number.isFinite(schedMs) && Number.isFinite(sameDayMs)) {
      if (sameDayMs - schedMs < -6 * 60 * 60 * 1000) {
        const nextDayParts = getHkDatePartsFromMs(schedMs + 24 * 60 * 60 * 1000);
        dateStr = nextDayParts.date;
      } else if (sameDayMs - schedMs > 18 * 60 * 60 * 1000) {
        const prevDayParts = getHkDatePartsFromMs(schedMs - 24 * 60 * 60 * 1000);
        dateStr = prevDayParts.date;
      }
    }
  }

  const targetMs = dateStr ? Date.parse(`${dateStr}T${timeStr}:00+08:00`) : NaN;
  return {
    status,
    isAtGate,
    isLanded,
    isCancelled,
    targetMs: Number.isFinite(targetMs) ? targetMs : null,
    targetDate: dateStr || null,
    targetTime: timeStr
  };
}

function parseBookingStartMs(ev, priv = {}) {
  const startRaw = ev?.start?.dateTime || ev?.start?.date || '';
  if (startRaw) {
    const parsed = Date.parse(startRaw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const dateStr = String(priv.date || '').trim();
  const timeStr = String(priv.time || '').trim();
  if (dateStr) {
    const isoCandidate = timeStr
      ? `${dateStr}T${timeStr.length === 5 ? `${timeStr}:00` : timeStr}+08:00`
      : `${dateStr}T23:59:59+08:00`;
    const parsedLocal = Date.parse(isoCandidate);
    if (!Number.isNaN(parsedLocal)) return parsedLocal;
  }
  return null;
}

function formatStartDisplayHK(startRaw, priv = {}) {
  const dateStr = String(priv.date || '').trim();
  const timeStr = String(priv.time || '').trim();
  if (dateStr && timeStr) return `${dateStr} ${timeStr}`;
  if (!startRaw) return '';
  try {
    const dt = new Date(startRaw);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hh = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}`;
  } catch {
    return String(startRaw);
  }
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).trim().match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

async function cleanupBookingExternalMessages(meta = {}, options = {}) {
  if (process.env.SKIP_EXTERNAL_NOTIFY === 'true' || !meta) return;

  const isTest = options.isTest !== undefined ? Boolean(options.isTest) : isTestSyncRow(meta);
  const isTestSite = options.isTestSite !== undefined ? Boolean(options.isTestSite) : isTestSiteRuntime();
  const allowTestToProd = options.allowTestToProd !== undefined ? Boolean(options.allowTestToProd) : isAllowTestToProdEnabled();
  const forceRoute = String(options.testRoute || meta.testRoute || '').trim().toLowerCase();
  const targets = resolveBookingExternalTargets(isTest, isTestSite, allowTestToProd, forceRoute);

  const tgToken = targets.tgToken;
  const tgChatId = targets.tgChatId;
  const tgMsgId = meta.telegram_message_id || '';

  const dcMsgId = meta.discord_message_id || '';
  const dcWebhook = targets.dcWebhook;

  const tasks = [];

  if (tgMsgId && tgToken && tgChatId) {
    const parsedId = parseInt(String(tgMsgId).trim(), 10);
    if (Number.isFinite(parsedId)) {
      tasks.push(
        fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: String(tgChatId), message_id: parsedId })
        }).catch(() => {})
      );
    }
  }

  if (dcMsgId) {
    const wh = parseDiscordWebhook(dcWebhook);
    if (wh) {
      tasks.push(
        fetch(
          `https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(String(dcMsgId).trim())}`,
          { method: 'DELETE' }
        ).catch(() => {})
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

function formatIntlPhoneForExternal(rawPhone) {
  const raw = String(rawPhone || '').trim();
  if (!raw) return { tel: '', wa: '' };
  const hasPlus = raw.startsWith('+');
  let clean = raw.replace(/\D/g, '');
  if (!clean) return { tel: '', wa: '' };
  if (clean.startsWith('00')) clean = clean.slice(2);
  let intl = '';
  if (hasPlus) intl = '+' + clean;
  else if (clean.length === 8) intl = '+852' + clean;
  else if (clean.length === 11 && clean.startsWith('852')) intl = '+' + clean;
  else if ((clean.length === 12 || clean.length === 13) && clean.startsWith('86')) intl = '+' + clean;
  else if (clean.length === 11 && clean.startsWith('1')) intl = '+86' + clean;
  else intl = '+' + clean;
  return { tel: intl, wa: intl.replace(/^\+/, '') };
}

function escapeHtmlBasic(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sendAtGateExternalNotification(ev, priv, flightNo, gateTimeDisplay, options = {}) {
  if (process.env.SKIP_EXTERNAL_NOTIFY === 'true') return;

  const isTest = options.isTest !== undefined ? Boolean(options.isTest) : isTestCalendarEvent(ev);
  const isTestSite = options.isTestSite !== undefined ? Boolean(options.isTestSite) : isTestSiteRuntime();
  const allowTestToProd = options.allowTestToProd !== undefined ? Boolean(options.allowTestToProd) : isAllowTestToProdEnabled();
  const forceRoute = String(options.testRoute || priv.testRoute || '').trim().toLowerCase();
  const targets = resolveBookingExternalTargets(isTest, isTestSite, allowTestToProd, forceRoute, options.channelType || 'booking');
  const tgToken = targets.tgToken;
  const tgChatId = targets.tgChatId;
  const dcWebhook = targets.dcWebhook;
  if ((!tgToken || !tgChatId) && !dcWebhook) return;
  const testPrefix = isTest ? '【測試】' : '';

  const bookingId = String(priv.bookingId || buildManualCalendarCode(ev.id) || '').trim();
  const pickup = String(priv.pickup || '香港國際機場').trim();
  const dropoff = String(priv.dropoff || '').trim();
  const tunnelNote = String(priv.tunnelNote || '').trim();
  const dropoffLine = (dropoff && tunnelNote && tunnelNote !== '無' && !dropoff.includes(tunnelNote))
    ? `${dropoff} （${tunnelNote}）`
    : dropoff;
  const stopovers = String(priv.stopovers || '').trim();
  const carType = String(priv.carDisplayText || priv.carType || '').trim();
  const fareVal = priv.estimatedFare || priv.totalFare || '';
  const fareMode = String(priv.feeMode || priv.fareMode || '').trim();
  const contactName = [priv.contactSurname, priv.contactTitle].filter(Boolean).join(' ').trim();
  const phoneLinks = formatIntlPhoneForExternal(priv.phone || priv.customerPhone || '');
  const remarks = String(priv.remarks || '').trim();
  const isInstantAtGate = String(options.channelType || '').trim().toLowerCase() === 'instant';
  const editUrl = (!isInstantAtGate && bookingId) ? `https://hktaxiservice.netlify.app/booking.html?edit=${encodeURIComponent(bookingId)}` : '';

  const commonLines = [
    `📍 起點：${pickup}`,
    ...(stopovers ? [`🛑 中途站：${stopovers}`] : []),
    ...(dropoffLine ? [`🏁 終點：${dropoffLine}`] : []),
    `✈️ 航班編號：${flightNo}`,
    `🚪 埋閘時間：${gateTimeDisplay || '已埋閘'}`,
    ...(carType ? [`🚘 預約車款：${carType}`] : []),
    ...(fareMode ? [`💎 收費模式：${fareMode}`] : []),
    ...(fareVal && Number(fareVal) > 0 ? [`💰 預計車費總額：HK$${fareVal}`] : []),
    ...(remarks ? [`📝 備注：${remarks}`] : [])
  ];

  const tasks = [];

  if (dcWebhook) {
    const dcLines = [
      `${testPrefix}✈️ **【航班已埋閘，請準備接機】** | 🚪 ${gateTimeDisplay || '已埋閘'}`,
      '',
      ...commonLines,
      ...(contactName || phoneLinks.tel
        ? [`${contactName ? `👤 聯絡人：${contactName}` : ''}${contactName && phoneLinks.tel ? ' | ' : ''}${phoneLinks.tel ? `📞 <tel:${phoneLinks.tel}> | [WhatsApp](https://wa.me/${phoneLinks.wa})` : ''}`]
        : []),
      ...(bookingId ? [`🆔 \`${bookingId}\`${editUrl ? ` | [📋 查看/修改訂單](${editUrl})` : ''}`] : []),
      '',
      '🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴'
    ];
    tasks.push(
      fetch(dcWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: dcLines.join('\n'), flags: 4 })
      }).catch((e) => console.warn('[REMINDER-30M AT-GATE DC ERR]', e?.message || e))
    );
  }

  if (tgToken && tgChatId) {
    const tgLines = [
      `${testPrefix}✈️ <b>【航班已埋閘，請準備接機】</b> | 🚪 <b>${escapeHtmlBasic(gateTimeDisplay || '已埋閘')}</b>`,
      '',
      ...commonLines.map(escapeHtmlBasic),
      ...(contactName || phoneLinks.tel
        ? [`${contactName ? `👤 聯絡人：${escapeHtmlBasic(contactName)}` : ''}${contactName && phoneLinks.tel ? ' | ' : ''}${phoneLinks.tel ? `📞 <b>${escapeHtmlBasic(phoneLinks.tel)}</b> | <a href="https://wa.me/${escapeHtmlBasic(phoneLinks.wa)}">WhatsApp</a>` : ''}`]
        : []),
      ...(bookingId ? [`🆔 <code>${escapeHtmlBasic(bookingId)}</code>${editUrl ? ` | <a href="${escapeHtmlBasic(editUrl)}">📋 查看/修改訂單</a>` : ''}`] : []),
      '',
      '🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴'
    ];
    tasks.push(
      fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: String(tgChatId),
          text: tgLines.join('\n'),
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      }).catch((e) => console.warn('[REMINDER-30M AT-GATE TG ERR]', e?.message || e))
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
    console.log('[REMINDER-30M AT-GATE TG/DC SENT]', { bookingId, flightNo, gateTimeDisplay });
  }
}

async function sbRequest(path, options = {}) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
  }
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

async function tryAcquireDistributedPushLock(lockKey, nowMs) {
  const cleanKey = String(lockKey || '').trim();
  if (!cleanKey) return true;
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + 10 * 60 * 1000).toISOString();
  try {
    const inserted = await sbRequest('auth_rate_limits?on_conflict=rate_key', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=ignore-duplicates,return=representation'
      },
      body: JSON.stringify([
        {
          rate_key: cleanKey,
          fail_count: 1,
          locked_until: expiresIso,
          updated_at: nowIso
        }
      ])
    });
    return Array.isArray(inserted) && inserted.length > 0;
  } catch (err) {
    console.warn('[REMINDER-30M LOCK WARN]', cleanKey, err?.message || err);
    return true;
  }
}

const COMPACT_CODE_TO_KIND = { f: 'follow', c: 'claim', a: 'assign', r: 'reassign', x: 'release', s: 'shipped', t: 'contacted', d: 'complete', k: 'cancel' };

function decodeCalendarDispatchLogs(rawStr) {
  let parsed = [];
  try { parsed = JSON.parse(rawStr || '[]'); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.map((item) => {
    if (!item) return null;
    if (Array.isArray(item)) {
      const kind = COMPACT_CODE_TO_KIND[String(item[0] || '')] || 'reassign';
      const by = String(item[1] || '').trim();
      const target = String(item[2] || '').trim();
      const sec = Number(item[3] || 0);
      const at = Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : null;
      const timeLabel = at ? formatShortHK(at) : '';
      let text = by;
      if (kind === 'follow') text = `已接手跟進 · ${by || '管理員'}`;
      else if (kind === 'claim') text = `已接單 · ${by || '司機'}`;
      else if (kind === 'assign') text = target ? `已指派 · ${by} → ${target}` : `已指派 · ${by}`;
      else if (kind === 'reassign') text = target ? `已改派 · ${by} → ${target}` : `已改派 · ${by}`;
      else if (kind === 'release') text = target ? `已放出 · ${by}（${target}）` : `已放出 · ${by}`;
      else if (kind === 'shipped') text = `已出貨 · ${by || '管理員'}`;
      else if (kind === 'contacted') text = `已成功聯絡 · ${by || '司機'}`;
      else if (kind === 'complete') text = `已完成 · ${by || '同事'}`;
      else if (kind === 'cancel') text = `已取消 · ${by || '同事'}`;
      return { kind, by: by || null, from: kind === 'release' ? (target || null) : null, to: (kind === 'assign' || kind === 'reassign') ? (target || null) : null, at, timeLabel, text };
    }
    return (typeof item === 'object' && item.text) ? item : null;
  }).filter(Boolean);
}

function isUuidStr(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(val || '').trim());
}

function formatShortHK(isoStr) {
  if (!isoStr) return '';
  try {
    const dt = new Date(isoStr);
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Hong_Kong',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hh = map.hour === '24' ? '00' : map.hour;
    return `${map.month}/${map.day} ${hh}:${map.minute}`;
  } catch {
    return '';
  }
}

async function archiveManualDeletedBooking(syncRow, nowIso) {
  const cleanId = String(syncRow.booking_id || '').trim().replace(/^#/, '');
  if (!cleanId) return false;

  const priorLogs = Array.isArray(syncRow.dispatch_logs) ? [...syncRow.dispatch_logs] : [];
  const cancelEntry = {
    kind: 'cancel',
    by: '日曆手動刪除',
    from: null,
    to: null,
    at: nowIso,
    timeLabel: formatShortHK(nowIso),
    text: '已取消 · 日曆手動刪除'
  };
  const nextLogs = [...priorLogs, cancelEntry].slice(-20);
  const validDrvUuid = isUuidStr(syncRow.claimed_by_profile_id) ? String(syncRow.claimed_by_profile_id).trim() : null;

  try {
    const existing = await sbRequest(
      `instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=*&limit=1`
    ).catch(() => []);

    if (Array.isArray(existing) && existing.length > 0) {
      const prevRowLogs = Array.isArray(existing[0].reassignment_logs) && existing[0].reassignment_logs.length > 0
        ? existing[0].reassignment_logs
        : priorLogs;
      await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'cancelled',
          cancelled_by: '日曆手動刪除',
          cancelled_at: nowIso,
          reassignment_logs: [...prevRowLogs, cancelEntry].slice(-20)
        })
      });
      return true;
    }

    const schedTag = [syncRow.date, syncRow.time].filter(Boolean).join(' ');
    const testTag = isTestSyncRow(syncRow) && !TEST_TAG_ONLY_RE.test(String(syncRow.remarks || '')) ? ' [測試]' : '';
    const baseRemarks = String(syncRow.remarks || '').trim();
    const headerTag = (schedTag ? `[預約單 ${schedTag}]` : '[預約單]') + testTag;
    const remarksWithTag = baseRemarks ? `${headerTag} ${baseRemarks}` : headerTag;

    const baseRow = {
      booking_id: cleanId,
      status: 'cancelled',
      ...(syncRow.created_at ? { created_at: syncRow.created_at } : {}),
      pickup: String(syncRow.pickup || '').trim(),
      dropoff: String(syncRow.dropoff || '').trim(),
      stopovers: Array.isArray(syncRow.stopovers) ? syncRow.stopovers : [],
      car_type: String(syncRow.car_type || '的士').trim(),
      fare_mode: String(syncRow.fare_mode || '正價').trim(),
      discount_mode: String(syncRow.fare_mode || '正價').trim(),
      customer_message: String(syncRow.customer_message || '').trim(),
      estimated_fare: Number(syncRow.estimated_fare) || 0,
      tunnel_note: String(syncRow.tunnel_note || '無').trim(),
      passengers: String(syncRow.passengers || '1 人').trim(),
      luggages: String(syncRow.luggages || '0 件').trim(),
      remarks: remarksWithTag,
      customer_name: String(syncRow.customer_name || '客人').trim(),
      customer_phone: String(syncRow.customer_phone || '').trim(),
      is_staff_order: Boolean(syncRow.is_staff_order),
      staff_name: syncRow.is_staff_order ? String(syncRow.staff_name || '管理員').trim() : null,
      cancelled_by: '日曆手動刪除',
      cancelled_at: nowIso
    };

    const fullRow = {
      ...baseRow,
      claimed_by_profile_id: validDrvUuid,
      claimed_by_name: syncRow.claimed_by_name || null,
      claimed_by_phone: syncRow.claimed_by_phone || null,
      claimed_by_plate: syncRow.claimed_by_plate || null,
      claimed_at: syncRow.claimed_at || null,
      assigned_by_admin: Boolean(syncRow.assigned_by_admin),
      shipped_by: syncRow.shipped_by || null,
      shipped_at: syncRow.shipped_at || null,
      reassignment_logs: nextLogs
    };

    try {
      await sbRequest('instant_orders', {
        method: 'POST',
        body: JSON.stringify(fullRow)
      });
    } catch {
      await sbRequest('instant_orders', {
        method: 'POST',
        body: JSON.stringify(baseRow)
      });
    }
    return true;
  } catch (e) {
    console.warn('[REMINDER-30M] 歸檔日曆手動刪除預約單失敗：', cleanId, e?.message || e);
    return false;
  }
}

async function syncManuallyDeletedCalendarBookings(calendar, calendarItems, nowMs, isTestSite = false, allowTestToProd = false) {
  const nowIso = new Date(nowMs).toISOString();
  let activeSyncRows = [];
  try {
    const fetched = await sbRequest(
      'booking_calendar_sync?status=eq.active&order=created_at.desc&limit=150'
    );
    activeSyncRows = Array.isArray(fetched) ? fetched : [];
  } catch (err) {
    console.warn('[REMINDER-30M BOOKING_SYNC READ ERR]', err?.message || err);
    return 0;
  }

  if (!isTestSite) {
    const fourteenDaysAgoIso = new Date(nowMs - 14 * 24 * 60 * 60 * 1000).toISOString();
    sbRequest(
      `booking_calendar_sync?status=neq.active&updated_at=lt.${encodeURIComponent(fourteenDaysAgoIso)}`,
      { method: 'DELETE' }
    ).catch(() => {});
    sbRequest(
      `booking_calendar_sync?start_iso=lt.${encodeURIComponent(fourteenDaysAgoIso)}`,
      { method: 'DELETE' }
    ).catch(() => {});
  }

  const validItems = (Array.isArray(calendarItems) ? calendarItems : []).filter(isCalendarTaxiBookingEvent);
  const activeSyncIdSet = new Set(activeSyncRows.map((r) => String(r.calendar_event_id || '').trim()).filter(Boolean));

  const backfillEvs = validItems.filter((ev) => {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const ds = String(priv.dispatchStatus || '').trim().toLowerCase();
    if (ds === 'completed' || ds === 'cancelled' || ds === 'canceled' || Boolean(priv.completedAt)) {
      return false;
    }
    if (activeSyncIdSet.has(String(ev.id).trim())) return false;
    if (isTestSite) return shouldSiteProcessEvent(ev, true, allowTestToProd);
    return true;
  });

  const mapRemBackfillBase = (ev) => {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const desc = String(ev.description || '');
    const isWebsite = priv.orderType === 'booking' || Boolean(priv.bookingId) || desc.includes('[網站預約]') || String(ev.summary || '').startsWith('🚕');
    const bkId = String(priv.bookingId || buildManualCalendarCode(ev.id)).trim().replace(/^#/, '');
    return {
      calendar_event_id: String(ev.id).trim(),
      booking_id: bkId,
      status: 'active',
      date: String(priv.date || '').trim(),
      time: String(priv.time || '').trim(),
      start_iso: ev.start?.dateTime || null,
      pickup: String(priv.pickup || ev.summary || '').trim(),
      dropoff: String(priv.dropoff || (isWebsite ? '' : '日曆手動單')).trim(),
      car_type: String(priv.carDisplayText || priv.carType || '的士').trim(),
      fare_mode: String(priv.feeMode || priv.fareMode || '正價').trim(),
      estimated_fare: Number(priv.estimatedFare || priv.totalFare || 0) || 0,
      tunnel_note: String(priv.tunnelNote || '無').trim(),
      passengers: String(priv.passengers || '1 人').trim(),
      luggages: String(priv.luggages || '0 件').trim(),
      remarks: String(priv.remarks || '').trim(),
      customer_name: [priv.contactSurname, priv.contactTitle].filter(Boolean).join('').trim() || (isWebsite ? '客人' : ''),
      customer_phone: String(priv.phone || priv.customerPhone || '').trim(),
      customer_message: isWebsite ? String(priv.customerMessage || '').trim() : desc.trim(),
      is_staff_order: priv.isStaffOrder === 'true',
      staff_name: priv.isStaffOrder === 'true' ? String(priv.staffName || '管理員').trim() : null,
      discord_message_id: String(priv.discordMessageId || '').trim() || null,
      telegram_message_id: String(priv.telegramMessageId || '').trim() || null,
      updated_at: nowIso
    };
  };

  const toBackfill = backfillEvs.map((ev) => {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    return {
      ...mapRemBackfillBase(ev),
      dispatch_logs: decodeCalendarDispatchLogs(priv.dispatchLogs),
      claimed_by_profile_id: priv.claimedByAdmin === 'true' ? null : (String(priv.assignedDriverId || '').trim() || null),
      claimed_by_name: priv.claimedByAdmin === 'true' ? null : (String(priv.assignedDriverName || '').trim() || null),
      claimed_by_phone: priv.claimedByAdmin === 'true' ? null : (String(priv.assignedDriverPhone || '').trim() || null),
      claimed_by_plate: priv.claimedByAdmin === 'true' ? null : (String(priv.assignedDriverPlate || '').trim() || null),
      claimed_at: priv.claimedByAdmin === 'true' ? null : (String(priv.assignedAt || '').trim() || null),
      assigned_by_admin: Boolean(priv.assignedDriverName && priv.claimedByAdmin !== 'true'),
      shipped_by: String(priv.shippedByName || '').trim() || null,
      shipped_at: String(priv.shippedAt || '').trim() || null
    };
  });

  if (toBackfill.length > 0) {
    try {
      await sbRequest('booking_calendar_sync?on_conflict=calendar_event_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(toBackfill)
      });
    } catch (bfErr) {
      const msg = String(bfErr?.message || '');
      if (/schema cache|column|does not exist|could not find|foreign key|invalid input syntax/i.test(msg)) {
        try {
          await sbRequest('booking_calendar_sync?on_conflict=calendar_event_id', {
            method: 'POST',
            headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
            body: JSON.stringify(backfillEvs.map(mapRemBackfillBase))
          });
        } catch (bfErr2) {
          console.warn('[REMINDER-30M BOOKING_SYNC BACKFILL FALLBACK ERR]', bfErr2?.message || bfErr2);
        }
      } else {
        console.warn('[REMINDER-30M BOOKING_SYNC BACKFILL ERR]', msg);
      }
    }
  }

  if (activeSyncRows.length === 0) return 0;

  const calMap = new Map(
    validItems.map((ev) => [String(ev.id).trim(), ev])
  );

  let syncedCount = 0;

  for (const syncRow of activeSyncRows) {
    const evId = String(syncRow.calendar_event_id || '').trim();
    const bkId = String(syncRow.booking_id || '').trim().replace(/^#/, '');
    if (!evId || !bkId) continue;
    const rowIsTestSync = isTestSyncRow(syncRow);
    if (isTestSite && !rowIsTestSync) continue;

    const existingEv = calMap.get(evId);
    if (existingEv) {
      const priv = (existingEv.extendedProperties && existingEv.extendedProperties.private) || {};
      const ds = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (ds === 'completed' || Boolean(priv.completedAt)) {
        await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'completed', updated_at: nowIso })
        }).catch(() => {});
      } else {
        const nextDc = String(priv.discordMessageId || '').trim();
        const nextTg = String(priv.telegramMessageId || '').trim();
        const curDc = String(syncRow.discord_message_id || '').trim();
        const curTg = String(syncRow.telegram_message_id || '').trim();
        const calLogs = decodeCalendarDispatchLogs(priv.dispatchLogs);
        const curLogs = Array.isArray(syncRow.dispatch_logs) ? syncRow.dispatch_logs : [];
        const nextLogs = calLogs.length >= curLogs.length ? calLogs : curLogs;
        const isOnlyAdminFollow = priv.claimedByAdmin === 'true';
        const nextClaimed = isOnlyAdminFollow ? '' : String(priv.assignedDriverName || '').trim();
        const nextShipped = String(priv.shippedByName || '').trim();
        if (
          (nextDc && nextDc !== curDc) ||
          (nextTg && nextTg !== curTg) ||
          nextLogs.length !== curLogs.length ||
          nextClaimed !== String(syncRow.claimed_by_name || '').trim() ||
          nextShipped !== String(syncRow.shipped_by || '').trim()
        ) {
          await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              discord_message_id: nextDc || curDc || null,
              telegram_message_id: nextTg || curTg || null,
              dispatch_logs: nextLogs,
              claimed_by_profile_id: isOnlyAdminFollow ? null : (String(priv.assignedDriverId || '').trim() || null),
              claimed_by_name: nextClaimed || null,
              claimed_by_phone: isOnlyAdminFollow ? null : (String(priv.assignedDriverPhone || '').trim() || null),
              claimed_by_plate: isOnlyAdminFollow ? null : (String(priv.assignedDriverPlate || '').trim() || null),
              claimed_at: isOnlyAdminFollow ? null : (String(priv.assignedAt || '').trim() || null),
              assigned_by_admin: Boolean(nextClaimed && !isOnlyAdminFollow),
              shipped_by: nextShipped || null,
              shipped_at: String(priv.shippedAt || '').trim() || null,
              updated_at: nowIso
            })
          }).catch(() => {});
        }
      }
      continue;
    }

    const createdMs = syncRow.created_at ? Date.parse(syncRow.created_at) : 0;

    let confirmedDeleted = false;
    try {
      const evRes = await calendar.events.get({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: evId
      });
      const evData = evRes?.data;
      if (!evData || evData.status === 'cancelled') {
        confirmedDeleted = true;
      } else {
        continue;
      }
    } catch (getErr) {
      const code = Number(getErr?.code || getErr?.status || getErr?.response?.status || 0);
      if (code === 404 || code === 410) {
        if (Number.isFinite(createdMs) && createdMs > 0 && nowMs - createdMs < 5000) {
          continue;
        }
        confirmedDeleted = true;
      } else {
        continue;
      }
    }

    if (!confirmedDeleted) continue;

    let claimed = [];
    try {
      claimed = await sbRequest(
        `booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}&status=eq.active`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: 'cancelled', updated_at: nowIso })
        }
      );
    } catch {
      continue;
    }

    if (!Array.isArray(claimed) || claimed.length === 0) continue;

    const archivedOk = await archiveManualDeletedBooking(syncRow, nowIso);
    if (!archivedOk) {
      await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'active', updated_at: nowIso })
      }).catch(() => {});
      continue;
    }
    await cleanupBookingExternalMessages(syncRow, { isTest: isTestSyncRow(syncRow), isTestSite, allowTestToProd });
    syncedCount += 1;
    console.log('[REMINDER-30M] 已自動同步日曆手動刪除：', { bookingId: bkId, eventId: evId });
  }

  return syncedCount;
}

export default async function handler() {
  const nowMs = Date.now();
  const IS_TEST_SITE = isTestSiteRuntime();
  const ALLOW_TEST_TO_PROD = isAllowTestToProdEnabled();
  const hasVapid = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  if (hasVapid) {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
  }

  try {
    const calendar = getCalendarClient();
    const timeMin = new Date(getTodayStartHkIso()).toISOString();
    const timeMax = new Date(nowMs + 4 * 24 * 60 * 60 * 1000).toISOString();

    const listRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 150
    });

    const items = Array.isArray(listRes.data?.items) ? listRes.data.items : [];

    // 1. 檢查並同步日曆手動刪除嘅預約單（歸檔至已取消 + 刪除 TG / Discord 訊息）
    const manualDeletedSynced = await syncManuallyDeletedCalendarBookings(calendar, items, nowMs, IS_TEST_SITE, ALLOW_TEST_TO_PROD).catch(() => 0);

    // 2. 檢查「的士預約」日曆內 30 分鐘內出發嘅預約單：
    //    (a) 未指派司機且尚未「已出貨」→ 每 5 分鐘提醒管理員直至已出貨（已指派司機則唔再響管理員）
    //    (b) 已指派司機但司機尚未按「已成功聯絡」→ 每 5 分鐘提醒該司機直至按下已成功聯絡
    const REMINDER30_COOLDOWN_MS = 4.5 * 60 * 1000;

    function isPrivAssignedToDriver(priv, allAdminIdSet) {
      const st = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (st === 'pending' || st === 'open' || st === 'released' || st === 'completed' || st === 'cancelled' || st === 'canceled') {
        return false;
      }
      if (priv.claimedByAdmin === 'true') return false;
      const hasAssigned = Boolean(
        String(priv.assignedDriverId || priv.assignedDriverLoginCode || priv.assignedDriverName || '').trim()
      );
      if (!hasAssigned) return false;
      if (priv.claimedByAdmin !== 'false' && priv.assignedDriverId && allAdminIdSet.has(String(priv.assignedDriverId))) {
        return false;
      }
      return true;
    }

    let firebaseSaRaw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
    if (!firebaseSaRaw) {
      try {
        const secretRows = await sbRequest(
          'app_secrets?key=eq.FIREBASE_SERVICE_ACCOUNT&select=value&limit=1'
        );
        if (Array.isArray(secretRows) && secretRows[0] && secretRows[0].value) {
          firebaseSaRaw = String(secretRows[0].value).trim();
        }
      } catch {}
    }

    const hasFcm = Boolean(firebaseSaRaw);
    let fcmAuthCtx = null;
    if (hasFcm) {
      try {
        const fcmCreds = parseServiceAccountJson(firebaseSaRaw);
        if (fcmCreds && fcmCreds.project_id && fcmCreds.private_key) {
          const fcmAuth = new google.auth.GoogleAuth({
            credentials: fcmCreds,
            scopes: ['https://www.googleapis.com/auth/firebase.messaging']
          });
          const fcmClient = await fcmAuth.getClient();
          const tok = await fcmClient.getAccessToken();
          const accessToken = typeof tok === 'string' ? tok : tok?.token;
          if (accessToken) {
            fcmAuthCtx = { projectId: fcmCreds.project_id, accessToken };
          }
        }
      } catch (fcmErr) {
        console.warn('[REMINDER-30M] FCM Auth 失敗：', fcmErr?.message || fcmErr);
      }
    }

    let profilesList = [];
    let subsList = [];
    let fcmTokensList = [];
    if (hasVapid || fcmAuthCtx) {
      const [activeProfiles, allSubs, allFcm] = await Promise.all([
        sbRequest('profiles?select=id,login_code,display_name,role,is_active,is_approved&limit=200').catch(() => []),
        hasVapid ? sbRequest('push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500').catch(() => []) : Promise.resolve([]),
        fcmAuthCtx ? sbRequest('fcm_tokens?select=id,user_id,token&limit=500').catch(() => []) : Promise.resolve([])
      ]);
      profilesList = Array.isArray(activeProfiles) ? activeProfiles : [];
      subsList = Array.isArray(allSubs) ? allSubs : [];
      fcmTokensList = Array.isArray(allFcm) ? allFcm : [];
    }

    const allAdminIdSet = new Set(
      profilesList
        .filter((p) => p && p.is_active !== false && String(p.role || '').toLowerCase() === 'admin')
        .map((p) => String(p.id))
    );
    const adminIdSet = new Set(
      profilesList
        .filter((p) => p && p.is_active !== false && String(p.role || '').toLowerCase() === 'admin' && isTestAccountProfile(p) === IS_TEST_SITE)
        .map((p) => String(p.id))
    );
    function getAdminRecipientIdsForEvent(ev) {
      const evIsTest = isTestCalendarEvent(ev);
      if (evIsTest) {
        return ALLOW_TEST_TO_PROD ? allAdminIdSet : adminIdSet;
      }
      return adminIdSet;
    }
    function canDriverReceiveEventPush(profile, ev) {
      if (!profile || profile.is_active === false) return false;
      const evIsTest = isTestCalendarEvent(ev);
      if (!evIsTest) return !isTestAccountProfile(profile);
      return ALLOW_TEST_TO_PROD ? true : isTestAccountProfile(profile);
    }

    // 1.5 實時監察香港機場抵港航班（起點為機場且有航班編號）：
    //     降落前 3 小時至降落後 60 分鐘內自動查詢機管局實時狀態（若已埋閘 At gate 則無需再查），時間差距 >= 10 分鐘即自動更新日曆及發送通知
    const FLIGHT_DIFF_THRESHOLD_MS = 10 * 60 * 1000;
    const hkiaAtGateEventIds = new Set();
    const flightUpdateNotices = [];
    let flightAutoUpdatedCount = 0;

    const monitorFlightEvents = items.filter((ev) => {
      if (!isCalendarTaxiBookingEvent(ev)) return false;
      if (!shouldSiteProcessEvent(ev, IS_TEST_SITE, ALLOW_TEST_TO_PROD)) return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      if (!isAirportFlightBooking(ev, priv)) return false;
      const st = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (st === 'completed' || st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer' || Boolean(priv.completedAt)) {
        return false;
      }
      const startMs = parseBookingStartMs(ev, priv);
      if (startMs === null) return false;
      if (/^At gate\b/i.test(String(priv.flightLastStatus || '').trim()) && priv.flightAtGateExternalSent === 'true' && Boolean(priv.flightBaggageAt)) {
        return false;
      }
      const diffToStart = startMs - nowMs;
      return diffToStart <= 3 * 60 * 60 * 1000 && diffToStart >= -120 * 60 * 1000;
    });

    if (monitorFlightEvents.length > 0) {
      const datesNeeded = new Set();
      monitorFlightEvents.forEach((ev) => {
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const startMs = parseBookingStartMs(ev, priv);
        if (startMs !== null) {
          const hkP = getHkDatePartsFromMs(startMs);
          datesNeeded.add(hkP.date);
          if (/^0[0-5]:/.test(hkP.time)) {
            datesNeeded.add(getHkDatePartsFromMs(startMs - 24 * 60 * 60 * 1000).date);
          }
        }
      });

      const hkiaByDate = new Map();
      await Promise.all(
        [...datesNeeded].map(async (dStr) => {
          const list = await fetchHkiaArrivalFlightsByDate(dStr);
          hkiaByDate.set(dStr, list);
        })
      );

      for (const ev of monitorFlightEvents) {
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const targetFlightNo = normalizeFlightNo(priv.flightNo);
        if (!targetFlightNo) continue;
        const currentStartMs = parseBookingStartMs(ev, priv);
        if (currentStartMs === null) continue;
        const curHk = getHkDatePartsFromMs(currentStartMs);
        const dayFlights = hkiaByDate.get(curHk.date) || [];

        const findFlightInList = (arr) =>
          (Array.isArray(arr) ? arr : []).find((item) => {
            const flightsArr = Array.isArray(item?.flight) ? item.flight : [];
            return flightsArr.some((f) => normalizeFlightNo(f?.no) === targetFlightNo);
          });
        let matchedFlight = findFlightInList(dayFlights);
        if (!matchedFlight && /^0[0-5]:/.test(curHk.time)) {
          const prevDateStr = getHkDatePartsFromMs(currentStartMs - 24 * 60 * 60 * 1000).date;
          matchedFlight = findFlightInList(hkiaByDate.get(prevDateStr) || []);
        }
        if (!matchedFlight) {
          console.log('[REMINDER-30M FLIGHT CHECK]', {
            bookingId: priv.bookingId || ev.id,
            flightNo: targetFlightNo,
            date: curHk.date,
            dayFlightsCount: dayFlights.length,
            matched: false
          });
          continue;
        }

        const parsed = parseHkiaStatusTime(matchedFlight.status, curHk.date, matchedFlight.time || curHk.time);
        const baggageBeltStr = isValidBaggageBeltVal(matchedFlight.baggage) ? String(matchedFlight.baggage).trim() : '';
        console.log('[REMINDER-30M FLIGHT CHECK]', {
          bookingId: priv.bookingId || ev.id,
          flightNo: targetFlightNo,
          date: curHk.date,
          matched: true,
          hkiaStatus: matchedFlight.status || '',
          isAtGate: parsed.isAtGate,
          baggage: baggageBeltStr,
          targetTime: parsed.targetTime || ''
        });
        let didPatchForTimeChange = false;
        if (parsed.isAtGate) {
          hkiaAtGateEventIds.add(String(ev.id));
        }

        const shouldTryTimeUpdate = parsed.targetMs !== null && Math.abs(parsed.targetMs - currentStartMs) >= FLIGHT_DIFF_THRESHOLD_MS;
        const acquiredTimeUpd = shouldTryTimeUpdate
          ? await tryAcquireDistributedPushLock(`rem30_lock:${IS_TEST_SITE ? 'test:' : ''}flight_upd:${ev.id}:${parsed.targetDate}_${parsed.targetTime}`, nowMs)
          : false;
        if (shouldTryTimeUpdate && acquiredTimeUpd) {

          const newStartIso = new Date(parsed.targetMs).toISOString();
          const oldEndMs = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : NaN;
          const durationMs = Number.isFinite(oldEndMs) && oldEndMs > currentStartMs
            ? (oldEndMs - currentStartMs)
            : 60 * 60 * 1000;
          const newEndIso = new Date(parsed.targetMs + durationMs).toISOString();
          const nowIsoFlight = new Date(nowMs).toISOString();
          const isDelayed = parsed.targetMs > currentStartMs;
          const changeWord = isDelayed ? '延誤' : '提早';
          const oldTimeDisplay = curHk.time;
          const newTimeDisplay = parsed.targetTime;
          const flightTagLine = `[✈️ 航班 ${targetFlightNo} ${changeWord}：${oldTimeDisplay} → ${newTimeDisplay}]`;
          const nextDesc = String(ev.description || '')
            .replace(/\n?\[✈️\s*航班[^\]]*\]/g, '')
            .trim() + `\n${flightTagLine}`;

          const nextPriv = {
            ...priv,
            date: parsed.targetDate,
            time: parsed.targetTime,
            flightOrigTime: priv.flightOrigTime || oldTimeDisplay,
            flightLastStatus: parsed.status,
            flightUpdatedAt: nowIsoFlight,
            ...(parsed.isAtGate ? {
              flightAtGateTime: priv.flightAtGateTime || (parsed.targetTime || getHkDatePartsFromMs(nowMs).time),
              flightAtGateAt: priv.flightAtGateAt || nowIsoFlight,
              ...(baggageBeltStr ? {
                flightBaggageBelt: priv.flightBaggageBelt || baggageBeltStr,
                flightBaggageAt: priv.flightBaggageAt || ((!priv.flightAtGateAt && parsed.targetMs) ? new Date(parsed.targetMs).toISOString() : nowIsoFlight)
              } : {})
            } : {}),
            ...(isDelayed && parsed.targetMs > nowMs ? {
              reminder30Sent: null,
              reminder30LastSentAt: null,
              reminder30Count: null,
              driverContactRemSent: null,
              driverContactRemLastSentAt: null,
              driverContactRemCount: null
            } : {})
          };

          try {
            await calendar.events.patch({
              calendarId: process.env.GOOGLE_CALENDAR_ID,
              eventId: ev.id,
              resource: {
                start: { dateTime: newStartIso, timeZone: 'Asia/Hong_Kong' },
                end: { dateTime: newEndIso, timeZone: 'Asia/Hong_Kong' },
                description: nextDesc,
                extendedProperties: { private: nextPriv }
              },
              sendUpdates: 'none'
            });

            didPatchForTimeChange = true;
            // 同步更新記憶體內事件物件，讓後續提示判斷即時採用新時間
            ev.start = { dateTime: newStartIso, timeZone: 'Asia/Hong_Kong' };
            ev.end = { dateTime: newEndIso, timeZone: 'Asia/Hong_Kong' };
            ev.description = nextDesc;
            ev.extendedProperties = { ...(ev.extendedProperties || {}), private: nextPriv };

            // 同步更新 Supabase booking_calendar_sync
            await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(String(ev.id))}`, {
              method: 'PATCH',
              body: JSON.stringify({
                date: parsed.targetDate,
                time: parsed.targetTime,
                start_iso: newStartIso,
                updated_at: nowIsoFlight
              })
            }).catch(() => {});

            flightAutoUpdatedCount += 1;
            // 只靜默同步最新降落時間，唔發延誤／提早推播（只喺航班埋閘先發通知）
            console.log('[REMINDER-30M FLIGHT AUTO-UPDATED SILENT]', {
              bookingId: priv.bookingId || ev.id,
              flightNo: targetFlightNo,
              from: `${curHk.date} ${oldTimeDisplay}`,
              to: `${parsed.targetDate} ${newTimeDisplay}`,
              hkiaStatus: parsed.status
            });
          } catch (updErr) {
            console.warn('[REMINDER-30M FLIGHT UPDATE ERR]', targetFlightNo, updErr?.message || updErr);
          }
        }

        const needAtGatePatch = parsed.isAtGate && !didPatchForTimeChange && !/^At gate\b/i.test(String(priv.flightLastStatus || '').trim());
        const needBaggagePatch = parsed.isAtGate && Boolean(baggageBeltStr) && !priv.flightBaggageAt;
        if (needAtGatePatch || (needBaggagePatch && !didPatchForTimeChange)) {
          try {
            const gateNowIso = new Date(nowMs).toISOString();
            const latestPrivBeforeGate = (ev.extendedProperties && ev.extendedProperties.private) || priv;
            const resolvedBaggageAtIso = latestPrivBeforeGate.flightBaggageAt || (
              (!latestPrivBeforeGate.flightAtGateAt && parsed.targetMs)
                ? new Date(parsed.targetMs).toISOString()
                : gateNowIso
            );
            const nextPrivGate = {
              ...latestPrivBeforeGate,
              flightLastStatus: parsed.status,
              flightUpdatedAt: gateNowIso,
              flightAtGateTime: latestPrivBeforeGate.flightAtGateTime || (parsed.targetTime || getHkDatePartsFromMs(nowMs).time),
              flightAtGateAt: latestPrivBeforeGate.flightAtGateAt || gateNowIso,
              ...(baggageBeltStr ? {
                flightBaggageBelt: latestPrivBeforeGate.flightBaggageBelt || baggageBeltStr,
                flightBaggageAt: resolvedBaggageAtIso
              } : {})
            };
            await calendar.events.patch({
              calendarId: process.env.GOOGLE_CALENDAR_ID,
              eventId: ev.id,
              resource: { extendedProperties: { private: nextPrivGate } },
              sendUpdates: 'none'
            });
            ev.extendedProperties = { ...(ev.extendedProperties || {}), private: nextPrivGate };
          } catch (gateErr) {
            console.warn('[REMINDER-30M FLIGHT AT-GATE/BAGGAGE PATCH ERR]', targetFlightNo, gateErr?.message || gateErr);
          }
        }

        const latestPrivAfterGate = (ev.extendedProperties && ev.extendedProperties.private) || priv;
        if (parsed.isAtGate && latestPrivAfterGate.flightAtGateExternalSent !== 'true') {
          const extGateLockOk = await tryAcquireDistributedPushLock(`rem30_lock:${IS_TEST_SITE ? 'test:' : ''}atgate_ext:${ev.id}`, nowMs);
          if (extGateLockOk) {
            const gateTimeLabel = String(
              latestPrivAfterGate.flightAtGateTime || parsed.targetTime || getHkDatePartsFromMs(nowMs).time
            ).trim();
            await sendAtGateExternalNotification(ev, latestPrivAfterGate, targetFlightNo, gateTimeLabel, { isTest: isTestCalendarEvent(ev), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: latestPrivAfterGate.testRoute || '' });
            try {
              const markedPriv = { ...latestPrivAfterGate, flightAtGateExternalSent: 'true' };
              await calendar.events.patch({
                calendarId: process.env.GOOGLE_CALENDAR_ID,
                eventId: ev.id,
                resource: { extendedProperties: { private: markedPriv } },
                sendUpdates: 'none'
              });
              ev.extendedProperties = { ...(ev.extendedProperties || {}), private: markedPriv };
            } catch (markErr) {
              console.warn('[REMINDER-30M AT-GATE EXT MARK ERR]', targetFlightNo, markErr?.message || markErr);
            }
          }
        }
      }
    }

    const dueAdminBookings = items.filter((ev) => {
      if (!isCalendarTaxiBookingEvent(ev)) return false;
      if (!shouldSiteProcessEvent(ev, IS_TEST_SITE, ALLOW_TEST_TO_PROD)) return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      const desc = String(ev.description || '');
      const st = String(priv.dispatchStatus || '').trim().toLowerCase();

      if (st === 'completed' || st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer' || Boolean(priv.completedAt)) {
        return false;
      }
      // 已指派俾司機嘅預約單，管理員唔再收未出貨提示
      if (isPrivAssignedToDriver(priv, allAdminIdSet)) return false;

      const isShipped =
        st === 'shipped' ||
        Boolean(priv.shippedAt || priv.shippedByName) ||
        /\[已出貨/.test(desc);
      if (isShipped) return false;

      const startMs = parseBookingStartMs(ev, priv);
      if (startMs === null) return false;
      const isAirportFlight = isAirportFlightBooking(ev, priv);
      if (isAirportFlight) {
        // 機場起點且有航班編號：只喺機管局顯示已埋閘（At gate）後先開始每 5 分鐘提示，直至行李輸送帶起計 1 小時
        const isHkiaAtGate =
          hkiaAtGateEventIds.has(String(ev.id)) ||
          /^At gate\b/i.test(String(priv.flightLastStatus || '').trim());
        const airportCutoffMs = resolveAirportReminderCutoffMs(startMs, priv);
        if (!isHkiaAtGate || nowMs > airportCutoffMs) return false;
      } else {
        const diffMs = startMs - nowMs;
        if (!(diffMs > 0 && diffMs <= 30 * 60 * 1000)) return false;
      }

      const lastSentMs = priv.reminder30LastSentAt ? Date.parse(priv.reminder30LastSentAt) : NaN;
      if (Number.isFinite(lastSentMs) && nowMs - lastSentMs < REMINDER30_COOLDOWN_MS) {
        return false;
      }
      return true;
    });

    const dueDriverContactBookings = items.filter((ev) => {
      if (!isCalendarTaxiBookingEvent(ev)) return false;
      if (!shouldSiteProcessEvent(ev, IS_TEST_SITE, ALLOW_TEST_TO_PROD)) return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      const st = String(priv.dispatchStatus || '').trim().toLowerCase();

      if (st === 'completed' || st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer' || Boolean(priv.completedAt)) {
        return false;
      }
      if (!isPrivAssignedToDriver(priv, allAdminIdSet)) return false;

      const rawContactedBy = String(priv.contactedByName || '').trim();
      const hasDriverContacted =
        st === 'contacted' ||
        (Boolean(priv.contactedAt || rawContactedBy) && rawContactedBy !== '系統自動完成');
      if (hasDriverContacted) return false;

      const startMs = parseBookingStartMs(ev, priv);
      if (startMs === null) return false;
      const isAirportFlight = isAirportFlightBooking(ev, priv);
      if (isAirportFlight) {
        const isHkiaAtGate =
          hkiaAtGateEventIds.has(String(ev.id)) ||
          /^At gate\b/i.test(String(priv.flightLastStatus || '').trim());
        const airportCutoffMs = resolveAirportReminderCutoffMs(startMs, priv);
        if (!isHkiaAtGate || nowMs > airportCutoffMs) return false;
      } else {
        const diffMs = startMs - nowMs;
        if (!(diffMs > 0 && diffMs <= 30 * 60 * 1000)) return false;
      }

      const lastSentMs = priv.driverContactRemLastSentAt ? Date.parse(priv.driverContactRemLastSentAt) : NaN;
      if (Number.isFinite(lastSentMs) && nowMs - lastSentMs < REMINDER30_COOLDOWN_MS) {
        return false;
      }
      return true;
    });

    let totalSent = 0;
    let totalFailed = 0;
    let totalFcmSent = 0;
    const expiredEndpoints = new Set();
    const expiredFcmTokens = new Set();

    async function sendPushToSubs(targetSubs, payload) {
      if (!hasVapid || !Array.isArray(targetSubs) || targetSubs.length === 0) return;
      await Promise.all(
        targetSubs.map(async (row) => {
          try {
            await webpush.sendNotification(
              {
                endpoint: row.endpoint,
                keys: { p256dh: row.p256dh, auth: row.auth }
              },
              payload,
              { TTL: 1800, headers: { Urgency: 'high' } }
            );
            totalSent += 1;
          } catch (err) {
            totalFailed += 1;
            if (err && (err.statusCode === 404 || err.statusCode === 410)) {
              expiredEndpoints.add(row.endpoint);
            }
          }
        })
      );
    }

    async function sendFcmToTokens(targetTokens, dataPayload) {
      if (!fcmAuthCtx || !Array.isArray(targetTokens) || targetTokens.length === 0) return;
      const endpointUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcmAuthCtx.projectId)}/messages:send`;
      const stringData = {};
      Object.entries(dataPayload || {}).forEach(([k, v]) => {
        stringData[String(k)] = v === undefined || v === null ? '' : String(v);
      });
      await Promise.all(
        targetTokens.map(async (row) => {
          try {
            const res = await fetch(endpointUrl, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${fcmAuthCtx.accessToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                message: {
                  token: row.token,
                  android: { priority: 'HIGH', ttl: '1800s' },
                  data: stringData
                }
              })
            });
            if (res.ok) {
              totalFcmSent += 1;
            } else {
              totalFailed += 1;
              const errBody = await res.text().catch(() => '');
              if (res.status === 404 || /UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/i.test(errBody)) {
                expiredFcmTokens.add(row.token);
              }
            }
          } catch {
            totalFailed += 1;
          }
        })
      );
    }

    // 3. 檢查最近 1 小時內新建立嘅「日曆手動單」，如尚未發送背景推播，即刻向管理員發送 Web Push + FCM 粵語語音提示
    const NEW_MANUAL_WINDOW_MS = 60 * 60 * 1000;
    const newManualBookings = items.filter((ev) => {
      if (!isCalendarTaxiBookingEvent(ev)) return false;
      if (!shouldSiteProcessEvent(ev, IS_TEST_SITE, ALLOW_TEST_TO_PROD)) return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      const desc = String(ev.description || '');
      const isWebsite =
        priv.orderType === 'booking' ||
        Boolean(priv.bookingId) ||
        desc.includes('[網站預約]') ||
        String(ev.summary || '').startsWith('🚕');
      if (isWebsite) return false;
      if (priv.manualPushSent === 'true') return false;
      const st = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (st && st !== 'pending' && st !== 'open') return false;
      const startMs = parseBookingStartMs(ev, priv);
      if (startMs === null || startMs <= nowMs) return false;
      const createdMs = ev.created ? Date.parse(ev.created) : NaN;
      if (!Number.isFinite(createdMs) || nowMs - createdMs > NEW_MANUAL_WINDOW_MS) return false;
      return true;
    });

    // 3.5 實時監察進行中／待接嘅機場航班「即時單」：一旦機管局顯示已埋閘（At gate），發送 TG/Discord 埋閘通知及每 5 分鐘推播
    const instantAtGateAlerts = [];
    try {
      const fourHoursAgoIso = new Date(nowMs - 4 * 60 * 60 * 1000).toISOString();
      const activeInstantRows = await sbRequest(
        `instant_orders?status=in.(open,claimed,matched,matching,shipped)&created_at=gte.${encodeURIComponent(fourHoursAgoIso)}&order=created_at.desc&limit=50`
      ).catch(() => []);
      const flightInstantCandidates = (Array.isArray(activeInstantRows) ? activeInstantRows : [])
        .map((row) => ({ row, info: extractInstantFlightInfoForReminder(row) }))
        .filter(({ row, info }) => {
          if (!info) return false;
          const rowIsTest = isTestSyncRow(row);
          if (IS_TEST_SITE) return rowIsTest;
          return !rowIsTest || ALLOW_TEST_TO_PROD;
        });

      if (flightInstantCandidates.length > 0) {
        const instDates = new Set();
        flightInstantCandidates.forEach(({ info }) => {
          instDates.add(info.date);
          if (/^0[0-5]:/.test(info.time)) {
            const dMs = Date.parse(`${info.date}T00:00:00+08:00`);
            if (Number.isFinite(dMs)) instDates.add(getHkDatePartsFromMs(dMs - 24 * 60 * 60 * 1000).date);
          }
        });
        const instHkiaByDate = new Map();
        await Promise.all(
          [...instDates].map(async (dStr) => {
            const list = await fetchHkiaArrivalFlightsByDate(dStr);
            instHkiaByDate.set(dStr, list);
          })
        );

        for (const { row, info } of flightInstantCandidates) {
          const findInArr = (arr) =>
            (Array.isArray(arr) ? arr : []).find((item) => {
              const flightsArr = Array.isArray(item?.flight) ? item.flight : [];
              return flightsArr.some((f) => normalizeFlightNo(f?.no) === info.flightNo);
            });
          let matched = findInArr(instHkiaByDate.get(info.date) || []);
          if (!matched && /^0[0-5]:/.test(info.time)) {
            const dMs = Date.parse(`${info.date}T00:00:00+08:00`);
            if (Number.isFinite(dMs)) {
              const prevD = getHkDatePartsFromMs(dMs - 24 * 60 * 60 * 1000).date;
              matched = findInArr(instHkiaByDate.get(prevD) || []);
            }
          }
          if (!matched) continue;
          const parsed = parseHkiaStatusTime(matched.status, info.date, matched.time || info.time);
          if (!parsed.isAtGate) continue;

          const rowIsTest = isTestSyncRow(row);
          const gateTimeLabel = String(parsed.targetTime || getHkDatePartsFromMs(nowMs).time).trim();
          const extLockOk = await tryAcquireDistributedPushLock(
            `rem30_lock:${IS_TEST_SITE ? 'test:' : ''}inst_atgate_ext:${row.booking_id}`,
            nowMs
          );
          if (extLockOk) {
            const pseudoPriv = {
              bookingId: row.booking_id,
              pickup: row.pickup,
              dropoff: row.dropoff,
              tunnelNote: row.tunnel_note,
              stopovers: Array.isArray(row.stopovers) ? row.stopovers.join('、') : '',
              carType: row.car_type,
              feeMode: row.fare_mode,
              estimatedFare: row.estimated_fare,
              contactSurname: row.customer_name,
              phone: row.customer_phone,
              remarks: row.remarks
            };
            await sendAtGateExternalNotification(
              { id: row.booking_id },
              pseudoPriv,
              info.flightNo,
              gateTimeLabel,
              { isTest: rowIsTest, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, channelType: 'instant' }
            );
          }

          instantAtGateAlerts.push({ row, info, rowIsTest, gateTimeLabel });
        }
      }
    } catch (instFlightErr) {
      console.warn('[REMINDER-30M INSTANT FLIGHT ERR]', instFlightErr?.message || instFlightErr);
    }

    if ((hasVapid || fcmAuthCtx) && (flightUpdateNotices.length > 0 || newManualBookings.length > 0 || dueAdminBookings.length > 0 || dueDriverContactBookings.length > 0 || instantAtGateAlerts.length > 0)) {
      const nowIso = new Date(nowMs).toISOString();
      const fiveMinSlot = Math.round(nowMs / (5 * 60 * 1000));
      const sixHoursAgoIso = new Date(nowMs - 6 * 60 * 60 * 1000).toISOString();
      sbRequest(
        `auth_rate_limits?rate_key=like.${encodeURIComponent(IS_TEST_SITE ? 'rem30_lock:test:%' : 'rem30_lock:%')}&updated_at=lt.${encodeURIComponent(sixHoursAgoIso)}`,
        { method: 'DELETE' }
      ).catch(() => {});

      for (const notice of flightUpdateNotices) {
        const { ev, priv, flightNo, changeWord, oldTimeDisplay, newTimeDisplay, newDateDisplay } = notice;
        const bookingId = String(priv.bookingId || buildManualCalendarCode(ev.id) || '').trim();
        const rawPickup = String(priv.pickup || '').trim();
        const rawDropoff = String(priv.dropoff || '').trim();
        const routeSummary = `${rawPickup || '機場'} → ${rawDropoff || '未填終點'}`;

        const evIsTestNow = isTestCalendarEvent(ev);
        const evTestPrefix = evIsTestNow ? '【測試】' : '';
        const recipientIds = new Set(getAdminRecipientIdsForEvent(ev));
        if (isPrivAssignedToDriver(priv, allAdminIdSet)) {
          const drvIdDirect = String(priv.assignedDriverId || '').trim();
          const drvCode = String(priv.assignedDriverLoginCode || '').trim().toLowerCase();
          const drvName = String(priv.assignedDriverName || '').trim().toLowerCase();
          const matchedProfile = profilesList.find((p) => {
            if (!p || p.is_active === false) return false;
            return (
              (drvIdDirect && String(p.id) === drvIdDirect) ||
              (drvCode && String(p.login_code || '').trim().toLowerCase() === drvCode) ||
              (drvName && String(p.display_name || '').trim().toLowerCase() === drvName)
            );
          });
          const targetDriverId = (matchedProfile && canDriverReceiveEventPush(matchedProfile, ev)) ? String(matchedProfile.id) : '';
          if (targetDriverId) recipientIds.add(targetDriverId);
        }

        const targetSubs = subsList.filter((s) => recipientIds.has(String(s.user_id)));
        const targetFcm = fcmTokensList.filter((t) => recipientIds.has(String(t.user_id)));
        if (targetSubs.length === 0 && targetFcm.length === 0) continue;

        const pushTitle = `${evTestPrefix}✈️ 航班${changeWord}通知 ${flightNo} #${bookingId}`;
        const pushBody = `降落時間自動更新：${oldTimeDisplay} → ${newDateDisplay} ${newTimeDisplay}｜${routeSummary}`;
        const targetTab = (String(priv.dispatchStatus || '').trim().toLowerCase() === 'assigned' || Boolean(priv.assignedDriverName || priv.followedByName)) ? 'claimed' : 'bookings';

        const payload = JSON.stringify({
          title: pushTitle,
          body: pushBody,
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: `flight-upd-${bookingId}`,
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200, 100, 300],
          orderType: 'booking',
          bookingId,
          tab: targetTab,
          url: `/driver.html?tab=${targetTab}`
        });

        await Promise.all([
          sendPushToSubs(targetSubs, payload),
          sendFcmToTokens(targetFcm, {
            category: 'modified',
            title: pushTitle,
            body: pushBody,
            ttsText: `航班${changeWord}，降落時間已自動更改為${newTimeDisplay}，請留意`,
            bookingId,
            tab: targetTab,
            tag: `flight-upd-${bookingId}`
          })
        ]);
      }

      for (const ev of newManualBookings) {
        const acquired = await tryAcquireDistributedPushLock(`rem30_lock:${IS_TEST_SITE ? 'test:' : ''}manual:${ev.id}`, nowMs);
        if (!acquired) continue;
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const bookingId = String(buildManualCalendarCode(ev.id) || '').trim();
        const rawSummary = String(ev.summary || '').trim() || '新日曆手動預約單';
        const schedTime = formatStartDisplayHK(ev.start?.dateTime || ev.start?.date || '', priv);

        try {
          await calendar.events.patch({
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            eventId: ev.id,
            resource: {
              extendedProperties: {
                private: {
                  ...priv,
                  manualPushSent: 'true',
                  manualPushSentAt: nowIso
                }
              }
            },
            sendUpdates: 'none'
          });
        } catch (patchErr) {
          console.warn('[REMINDER-30M] 標記 manualPushSent 失敗：', bookingId, patchErr?.message || patchErr);
        }

        const evIsTestNow = isTestCalendarEvent(ev);
        const evTestPrefix = evIsTestNow ? '【測試】' : '';
        const manualAdminSet = getAdminRecipientIdsForEvent(ev);
        const targetSubs = subsList.filter((s) => manualAdminSet.has(String(s.user_id)));
        const targetFcm = fcmTokensList.filter((t) => manualAdminSet.has(String(t.user_id)));
        if (targetSubs.length === 0 && targetFcm.length === 0) continue;

        const pushTitle = `${evTestPrefix}📅 新日曆預約單 #${bookingId}`;
        const pushBody = `${schedTime ? `${schedTime}｜` : ''}${rawSummary}`;
        const payload = JSON.stringify({
          title: pushTitle,
          body: pushBody,
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: `booking-${bookingId}`,
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200, 100, 300],
          orderType: 'booking',
          bookingId,
          tab: 'bookings',
          url: '/driver.html?tab=bookings'
        });

        await Promise.all([
          sendPushToSubs(targetSubs, payload),
          sendFcmToTokens(targetFcm, {
            category: 'booking',
            title: pushTitle,
            body: pushBody,
            ttsText: '有新預約訂單，請盡快查看',
            bookingId,
            tab: 'bookings',
            tag: `booking-${bookingId}`
          })
        ]);
      }

      for (const ev of dueAdminBookings) {
        const acquired = await tryAcquireDistributedPushLock(`rem30_lock:${IS_TEST_SITE ? 'test:' : ''}admin:${ev.id}:${fiveMinSlot}`, nowMs);
        if (!acquired) continue;
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const bookingId = String(priv.bookingId || buildManualCalendarCode(ev.id) || '').trim();
        const rawPickup = String(priv.pickup || '').trim();
        const rawDropoff = String(priv.dropoff || '').trim();
        const rawSummary = String(ev.summary || '').trim();
        const routeSummary = (!rawPickup && !rawDropoff && rawSummary)
          ? rawSummary
          : `${rawPickup || '未填起點'} → ${rawDropoff || '未填終點'}`;
        const fareVal = priv.estimatedFare || priv.totalFare || '';
        const fareText = fareVal && Number(fareVal) > 0 ? ` · 預計 $${fareVal}` : '';
        const schedTime = formatStartDisplayHK(ev.start?.dateTime || ev.start?.date || '', priv);
        const startMs = parseBookingStartMs(ev, priv);
        const minutesLeft = startMs !== null ? Math.max(1, Math.ceil((startMs - nowMs) / 60000)) : 0;
        const prevCount = Number(priv.reminder30Count || 0) || (priv.reminder30Sent === 'true' ? 1 : 0);
        const nextCount = prevCount + 1;

        try {
          await calendar.events.patch({
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            eventId: ev.id,
            resource: {
              extendedProperties: {
                private: {
                  ...priv,
                  reminder30Sent: 'true',
                  reminder30LastSentAt: nowIso,
                  reminder30Count: String(nextCount)
                }
              }
            },
            sendUpdates: 'none'
          });
        } catch (patchErr) {
          console.warn('[REMINDER-30M] 標記 reminder30LastSentAt 失敗：', bookingId, patchErr?.message || patchErr);
        }

        const evIsTestNow = isTestCalendarEvent(ev);
        const evTestPrefix = evIsTestNow ? '【測試】' : '';
        const admSetForEv = getAdminRecipientIdsForEvent(ev);
        const targetSubs = subsList.filter((s) => admSetForEv.has(String(s.user_id)));
        const targetFcm = fcmTokensList.filter((t) => admSetForEv.has(String(t.user_id)));
        if (targetSubs.length === 0 && targetFcm.length === 0) continue;

        const isAirportFlight = isAirportFlightBooking(ev, priv);
        const flightNoUpper = String(priv.flightNo || '').trim().toUpperCase();
        const pushTitle = evTestPrefix + (isAirportFlight
          ? (prevCount >= 1
              ? `✈️ 航班已埋閘，請準備接機（未出貨催促）${flightNoUpper ? ` ${flightNoUpper}` : ''} #${bookingId}`
              : `✈️ 航班已埋閘，請準備接機${flightNoUpper ? ` ${flightNoUpper}` : ''} #${bookingId}`)
          : (prevCount >= 1
              ? `⏰ 未出貨催促${minutesLeft > 0 ? `（剩餘 ${minutesLeft} 分鐘）` : ''} #${bookingId}`
              : `⏰ 預約單30分鐘內出發 #${bookingId}`));
        const pushBody = `${schedTime ? `${schedTime}｜` : ''}${routeSummary}${fareText}`;
        const adminTtsText = isAirportFlight
          ? '航班已埋閘，請準備接機'
          : (prevCount >= 1 ? '有未出貨預約訂單即將出發，請盡快出貨' : '有預約訂單將於三十分鐘內出發，請盡快跟進');
        const targetTab = (String(priv.dispatchStatus || '').trim().toLowerCase() === 'assigned' || Boolean(priv.assignedDriverName || priv.followedByName)) ? 'claimed' : 'bookings';

        const payload = JSON.stringify({
          title: pushTitle,
          body: pushBody,
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: `reminder30-${bookingId}`,
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200, 100, 300],
          orderType: 'booking',
          bookingId,
          tab: targetTab,
          url: `/driver.html?tab=${targetTab}`
        });

        await Promise.all([
          sendPushToSubs(targetSubs, payload),
          sendFcmToTokens(targetFcm, {
            category: 'unshipped',
            title: pushTitle,
            body: pushBody,
            ttsText: adminTtsText,
            bookingId,
            tab: targetTab,
            tag: `reminder30-${bookingId}`
          })
        ]);
      }

      for (const ev of dueDriverContactBookings) {
        const acquired = await tryAcquireDistributedPushLock(`rem30_lock:${IS_TEST_SITE ? 'test:' : ''}driver:${ev.id}:${fiveMinSlot}`, nowMs);
        if (!acquired) continue;
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const bookingId = String(priv.bookingId || buildManualCalendarCode(ev.id) || '').trim();
        const drvIdDirect = String(priv.assignedDriverId || '').trim();
        const drvCode = String(priv.assignedDriverLoginCode || '').trim().toLowerCase();
        const drvName = String(priv.assignedDriverName || '').trim().toLowerCase();
        const matchedProfile = profilesList.find((p) => {
          if (!p || p.is_active === false) return false;
          return (
            (drvIdDirect && String(p.id) === drvIdDirect) ||
            (drvCode && String(p.login_code || '').trim().toLowerCase() === drvCode) ||
            (drvName && String(p.display_name || '').trim().toLowerCase() === drvName)
          );
        });
        const targetDriverId = (matchedProfile && canDriverReceiveEventPush(matchedProfile, ev)) ? String(matchedProfile.id) : '';
        if (!targetDriverId) continue;

        const rawPickup = String(priv.pickup || '').trim();
        const rawDropoff = String(priv.dropoff || '').trim();
        const rawSummary = String(ev.summary || '').trim();
        const routeSummary = (!rawPickup && !rawDropoff && rawSummary)
          ? rawSummary
          : `${rawPickup || '未填起點'} → ${rawDropoff || '未填終點'}`;
        const fareVal = priv.estimatedFare || priv.totalFare || '';
        const fareText = fareVal && Number(fareVal) > 0 ? ` · 預計 $${fareVal}` : '';
        const schedTime = formatStartDisplayHK(ev.start?.dateTime || ev.start?.date || '', priv);
        const startMs = parseBookingStartMs(ev, priv);
        const minutesLeft = startMs !== null ? Math.max(1, Math.ceil((startMs - nowMs) / 60000)) : 0;
        const prevCount = Number(priv.driverContactRemCount || 0) || (priv.driverContactRemSent === 'true' ? 1 : 0);
        const nextCount = prevCount + 1;

        try {
          await calendar.events.patch({
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            eventId: ev.id,
            resource: {
              extendedProperties: {
                private: {
                  ...priv,
                  driverContactRemSent: 'true',
                  driverContactRemLastSentAt: nowIso,
                  driverContactRemCount: String(nextCount)
                }
              }
            },
            sendUpdates: 'none'
          });
        } catch (patchErr) {
          console.warn('[REMINDER-30M] 標記 driverContactRemLastSentAt 失敗：', bookingId, patchErr?.message || patchErr);
        }

        const targetSubs = subsList.filter((s) => String(s.user_id) === targetDriverId);
        const targetFcm = fcmTokensList.filter((t) => String(t.user_id) === targetDriverId);
        if (targetSubs.length === 0 && targetFcm.length === 0) continue;

        const isAirportFlight = isAirportFlightBooking(ev, priv);
        const flightNoUpper = String(priv.flightNo || '').trim().toUpperCase();
        const evTestPrefix = isTestCalendarEvent(ev) ? '【測試】' : '';
        const pushTitle = evTestPrefix + (isAirportFlight
          ? `✈️ 航班已埋閘，請準備接機並聯絡客人${flightNoUpper ? ` ${flightNoUpper}` : ''} #${bookingId}`
          : `⏰ 請盡快聯絡預約客人${minutesLeft > 0 ? `（剩餘 ${minutesLeft} 分鐘）` : ''} #${bookingId}`);
        const pushBody = `${schedTime ? `${schedTime}｜` : ''}${routeSummary}${fareText}`;
        const driverTtsText = isAirportFlight
          ? '航班已埋閘，請準備接機並聯絡客人'
          : '有預約訂單將於三十分鐘內出發，尚未聯絡客人，請盡快聯絡';
        const payload = JSON.stringify({
          title: pushTitle,
          body: pushBody,
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: `driver-contact-rem-${bookingId}`,
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200, 100, 300],
          orderType: 'booking',
          bookingId,
          tab: 'bookings',
          url: '/driver.html?tab=bookings'
        });

        await Promise.all([
          sendPushToSubs(targetSubs, payload),
          sendFcmToTokens(targetFcm, {
            category: 'driver_contact',
            title: pushTitle,
            body: pushBody,
            ttsText: driverTtsText,
            bookingId,
            tab: 'bookings',
            tag: `driver-contact-rem-${bookingId}`
          })
        ]);
      }

      for (const item of instantAtGateAlerts) {
        const { row, info, rowIsTest, gateTimeLabel } = item;
        const bookingId = String(row.booking_id || '').trim();
        if (!bookingId) continue;
        const stLower = String(row.status || '').trim().toLowerCase();
        const isShipped = stLower === 'shipped' || Boolean(row.shipped_at || row.shipped_by);
        const claimedDrvId = String(row.claimed_by_profile_id || '').trim();
        const isAssignedExternalDriver = Boolean(
          stLower !== 'open' && claimedDrvId && !allAdminIdSet.has(claimedDrvId)
        );
        const routeSummary = `${String(row.pickup || '機場').trim()} → ${String(row.dropoff || '未填終點').trim()}`;
        const fareText = Number(row.estimated_fare) > 0 ? ` · 預計 $${row.estimated_fare}` : '';
        const testPrefix = rowIsTest ? '【測試】' : '';

        // 1) 未出貨且未指派俾外部司機 → 提醒管理員
        if (!isShipped && !isAssignedExternalDriver) {
          const admLockOk = await tryAcquireDistributedPushLock(
            `rem30_lock:${IS_TEST_SITE ? 'test:' : ''}inst_atgate_adm:${bookingId}:${fiveMinSlot}`,
            nowMs
          );
          if (admLockOk) {
            const admRecipients = rowIsTest
              ? (ALLOW_TEST_TO_PROD ? allAdminIdSet : adminIdSet)
              : adminIdSet;
            const targetSubs = subsList.filter((s) => admRecipients.has(String(s.user_id)));
            const targetFcm = fcmTokensList.filter((t) => admRecipients.has(String(t.user_id)));
            if (targetSubs.length > 0 || targetFcm.length > 0) {
              const targetTab = stLower === 'open' ? 'open' : 'claimed';
              const pushTitle = `${testPrefix}✈️ 航班已埋閘，請準備接機（未出貨） ${info.flightNo} #${bookingId}`;
              const pushBody = `已埋閘 ${gateTimeLabel}｜${routeSummary}${fareText}`;
              const payload = JSON.stringify({
                title: pushTitle,
                body: pushBody,
                icon: '/icon192.jpeg',
                badge: '/icon.jpeg',
                tag: `inst-atgate-adm-${bookingId}`,
                renotify: true,
                requireInteraction: true,
                silent: false,
                vibrate: [200, 100, 200, 100, 300],
                orderType: 'instant',
                bookingId,
                tab: targetTab,
                url: `/driver.html?tab=${targetTab}`
              });
              await Promise.all([
                sendPushToSubs(targetSubs, payload),
                sendFcmToTokens(targetFcm, {
                  category: 'unshipped',
                  title: pushTitle,
                  body: pushBody,
                  ttsText: '航班已埋閘，請準備接機',
                  bookingId,
                  tab: targetTab,
                  tag: `inst-atgate-adm-${bookingId}`
                })
              ]);
            }
          }
        }

        // 2) 已指派／接單司機 → 提醒該司機
        if (isAssignedExternalDriver) {
          const drvLockOk = await tryAcquireDistributedPushLock(
            `rem30_lock:${IS_TEST_SITE ? 'test:' : ''}inst_atgate_drv:${bookingId}:${fiveMinSlot}`,
            nowMs
          );
          if (drvLockOk) {
            const drvProf = profilesList.find((p) => p && p.is_active !== false && String(p.id) === claimedDrvId);
            const canReceive = Boolean(drvProf && (!rowIsTest ? !isTestAccountProfile(drvProf) : (ALLOW_TEST_TO_PROD || isTestAccountProfile(drvProf))));
            if (canReceive) {
              const targetSubs = subsList.filter((s) => String(s.user_id) === claimedDrvId);
              const targetFcm = fcmTokensList.filter((t) => String(t.user_id) === claimedDrvId);
              if (targetSubs.length > 0 || targetFcm.length > 0) {
                const pushTitle = `${testPrefix}✈️ 航班已埋閘，請準備接機並聯絡客人 ${info.flightNo} #${bookingId}`;
                const pushBody = `已埋閘 ${gateTimeLabel}｜${routeSummary}${fareText}`;
                const payload = JSON.stringify({
                  title: pushTitle,
                  body: pushBody,
                  icon: '/icon192.jpeg',
                  badge: '/icon.jpeg',
                  tag: `inst-atgate-drv-${bookingId}`,
                  renotify: true,
                  requireInteraction: true,
                  silent: false,
                  vibrate: [200, 100, 200, 100, 300],
                  orderType: 'instant',
                  bookingId,
                  tab: 'claimed',
                  url: '/driver.html?tab=claimed'
                });
                await Promise.all([
                  sendPushToSubs(targetSubs, payload),
                  sendFcmToTokens(targetFcm, {
                    category: 'driver_contact',
                    title: pushTitle,
                    body: pushBody,
                    ttsText: '航班已埋閘，請準備接機並聯絡客人',
                    bookingId,
                    tab: 'claimed',
                    tag: `inst-atgate-drv-${bookingId}`
                  })
                ]);
              }
            }
          }
        }
      }

      if (expiredEndpoints.size > 0) {
        await Promise.all(
          [...expiredEndpoints].map((ep) =>
            sbRequest(`push_subscriptions?endpoint=eq.${encodeURIComponent(ep)}`, {
              method: 'DELETE'
            }).catch(() => {})
          )
        );
      }
      if (expiredFcmTokens.size > 0) {
        await Promise.all(
          [...expiredFcmTokens].map((tk) =>
            sbRequest(`fcm_tokens?token=eq.${encodeURIComponent(tk)}`, {
              method: 'DELETE'
            }).catch(() => {})
          )
        );
      }
    }

    console.log('[REMINDER-30M] 完成', {
      isTestSite: IS_TEST_SITE,
      allowTestToProd: ALLOW_TEST_TO_PROD,
      checkedEvents: items.length,
      monitoredFlights: monitorFlightEvents.length,
      manualDeletedSynced,
      flightAutoUpdatedCount,
      remindedAdminBookings: dueAdminBookings.length,
      remindedDriverContactBookings: dueDriverContactBookings.length,
      totalSent,
      totalFcmSent,
      totalFailed,
      expiredCleaned: expiredEndpoints.size + expiredFcmTokens.size
    });

    return new Response(
      JSON.stringify({
        ok: true,
        manualDeletedSynced,
        remindedBookings: dueAdminBookings.length,
        remindedDriverContactBookings: dueDriverContactBookings.length,
        totalSent,
        totalFailed
      }),
      { status: 200 }
    );
  } catch (err) {
    console.error('[REMINDER-30M] 執行失敗：', err?.message || err);
    return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }), { status: 500 });
  }
}
