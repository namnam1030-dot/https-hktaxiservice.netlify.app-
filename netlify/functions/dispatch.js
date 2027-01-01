const webpush = require('web-push');

const crypto = require('crypto');
const googleApi = true; // 原生 crypto + fetch 實作，移除龐大 googleapis 套件以大幅縮短冷啟動

const _googleOAuthTokenCache = new Map();

function _base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getGoogleOAuthTokenNative(credentials, scope) {
  const cacheKey = `${credentials.client_email || ''}|${scope}`;
  const nowMs = Date.now();
  const cached = _googleOAuthTokenCache.get(cacheKey);
  if (cached && nowMs < cached.expMs - 60 * 1000) {
    return cached.token;
  }
  const nowSec = Math.floor(nowMs / 1000);
  const tokenUri = credentials.token_uri || 'https://oauth2.googleapis.com/token';
  const header = _base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = _base64UrlEncode(JSON.stringify({
    iss: credentials.client_email,
    scope,
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const unsignedJwt = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  const privKey = String(credentials.private_key || '').replace(/\\n/g, '\n');
  const signature = _base64UrlEncode(signer.sign(privKey));
  const assertion = `${unsignedJwt}.${signature}`;

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error('Google OAuth 失敗：' + (data.error_description || data.error || res.status));
  }
  _googleOAuthTokenCache.set(cacheKey, {
    token: data.access_token,
    expMs: nowMs + (Number(data.expires_in) || 3600) * 1000
  });
  return data.access_token;
}

const hasVapidPublic = Boolean(process.env.VAPID_PUBLIC_KEY);
const hasVapidPrivate = Boolean(process.env.VAPID_PRIVATE_KEY);

if (hasVapidPublic && hasVapidPrivate) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

const MAX_PIN_ATTEMPTS = 3;
const PIN_LOCK_DURATION_MS = 15 * 60 * 1000;
const memoryRateLimitStore = new Map();
const bookingClaimLockMap = new Map();
const reminder30LockMap = new Map();
const driverContactRemLockMap = new Map();
const hkiaLiveCache = new Map();
const hkiaBaggagePatchedSet = new Set();
const HKIA_LIVE_CACHE_TTL_MS = 60 * 1000;
const DRIVERS_CACHE_TTL_MS = 5 * 60 * 1000;
const PROFILE_CACHE_TTL_MS = 60 * 1000;
const PRUNE_OLD_ORDERS_INTERVAL_MS = 30 * 60 * 1000;
const SYNC_DELETED_CAL_INTERVAL_MS = 60 * 1000;
let driversListCache = { list: null, fetchedAtMs: 0 };
const userProfileCache = new Map();
let lastPruneOldOrdersMs = 0;
let lastSyncDeletedCalMs = 0;

function normalizeFlightNoForHkia(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function isValidBaggageBeltVal(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  return !/^(?:-|—|–|n\/a|na|none|nil|null|無|沒有|冇)$/i.test(s);
}

function resolveAirportAutoCompleteThresholdMs(startMs, priv = {}) {
  const baggageAtMs = priv.flightBaggageAt ? Date.parse(String(priv.flightBaggageAt)) : NaN;
  if (Number.isFinite(baggageAtMs)) {
    return baggageAtMs + 60 * 60 * 1000;
  }
  const atGateAtMs = priv.flightAtGateAt ? Date.parse(String(priv.flightAtGateAt)) : NaN;
  if (Number.isFinite(atGateAtMs)) {
    return atGateAtMs + 90 * 60 * 1000;
  }
  if (/^(?:Cancelled|Diverted)\b/i.test(String(priv.flightLastStatus || '').trim())) {
    return Number.isFinite(startMs) ? startMs + 60 * 60 * 1000 : null;
  }
  return null;
}

async function lookupHkiaFlightForCalendarEvent(ev, priv = {}, startMs = null) {
  const fNo = normalizeFlightNoForHkia(priv.flightNo);
  if (!fNo) return { found: false, ok: false, liveInfo: null };

  let dateStr = String(priv.date || '').trim();
  let timeStr = String(priv.time || '').trim();
  if (Number.isFinite(startMs)) {
    const hk = getHkDatePartsFromMsServer(startMs);
    if (!dateStr) dateStr = hk.date;
    if (!timeStr) timeStr = hk.time;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { found: false, ok: false, liveInfo: null };
  }

  const datesToTry = [dateStr];
  if (Number.isFinite(startMs) && /^0[0-5]:/.test(timeStr)) {
    datesToTry.push(getHkDatePartsFromMsServer(startMs - 24 * 60 * 60 * 1000).date);
  } else if (Number.isFinite(startMs) && /^(?:2[1-3]):/.test(timeStr)) {
    datesToTry.push(getHkDatePartsFromMsServer(startMs + 24 * 60 * 60 * 1000).date);
  }

  let anyOk = false;
  for (const dStr of datesToTry) {
    const res = await fetchHkiaArrivalFlightsCached(dStr);
    if (res && res.ok) anyOk = true;
    const matched = (Array.isArray(res?.list) ? res.list : []).find((fItem) => {
      const flightsArr = Array.isArray(fItem?.flight) ? fItem.flight : [];
      return flightsArr.some((f) => normalizeFlightNoForHkia(f?.no) === fNo);
    });
    if (matched) {
      const liveInfo = buildHkiaLiveInfoFromMatch(matched, res.fetchedAtIso, dStr);
      return { found: true, ok: true, liveInfo };
    }
  }
  return { found: false, ok: anyOk, liveInfo: null };
}

function getHkDatePartsFromMsServer(ms) {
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

async function fetchHkiaArrivalFlightsCached(dateStr) {
  const cleanDate = String(dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return { ok: false, list: [], fetchedAtIso: null };
  }
  const nowMs = Date.now();
  const cached = hkiaLiveCache.get(cleanDate);
  if (cached && nowMs - cached.fetchedAtMs < HKIA_LIVE_CACHE_TTL_MS) {
    return { ok: cached.ok, list: cached.list, fetchedAtIso: cached.fetchedAtIso };
  }

  const url = `https://www.hongkongairport.com/flightinfo-rest/rest/flights/past?date=${encodeURIComponent(cleanDate)}&lang=en&cargo=false&arrival=true&_t=${nowMs}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache, no-store, max-age=0',
        Pragma: 'no-cache',
        'User-Agent': 'HKTaxiDispatch/1.0'
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      if (cached && cached.ok && nowMs - cached.fetchedAtMs < 10 * 60 * 1000) {
        return { ok: true, list: cached.list, fetchedAtIso: cached.fetchedAtIso };
      }
      return { ok: false, list: [], fetchedAtIso: null };
    }
    const data = await res.json();
    const dayObj = Array.isArray(data) ? (data.find((x) => x && x.date === cleanDate) || data[0]) : null;
    const list = Array.isArray(dayObj?.list) ? dayObj.list : [];
    const fetchedAtIso = new Date(nowMs).toISOString();
    hkiaLiveCache.set(cleanDate, { ok: true, list, fetchedAtMs: nowMs, fetchedAtIso });
    return { ok: true, list, fetchedAtIso };
  } catch (e) {
    if (cached && cached.ok && nowMs - cached.fetchedAtMs < 10 * 60 * 1000) {
      return { ok: true, list: cached.list, fetchedAtIso: cached.fetchedAtIso };
    }
    return { ok: false, list: [], fetchedAtIso: null };
  }
}

function formatFlightElapsedHk(diffMs) {
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 1) return '剛剛';
  if (mins < 60) return `${mins} 分鐘`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs} 小時 ${rem} 分鐘` : `${hrs} 小時`;
}

function parseHkiaStatusTimestampMs(rawStatus, baseDateStr, schedTime) {
  const status = String(rawStatus || '').trim();
  const timeMatch = status.match(/(\d{1,2}):(\d{2})/);
  if (!timeMatch) return null;
  const hh = String(timeMatch[1]).padStart(2, '0');
  const mm = String(timeMatch[2]).padStart(2, '0');
  const timeStr = `${hh}:${mm}`;

  let dateStr = String(baseDateStr || '').trim();
  const fullDateMatch = status.match(/\((\d{2})\/(\d{2})\/(\d{4})\)/);
  if (fullDateMatch) {
    dateStr = `${fullDateMatch[3]}-${fullDateMatch[2]}-${fullDateMatch[1]}`;
  } else if (dateStr && schedTime) {
    const normSched = schedTime.length === 5 ? `${schedTime}:00` : schedTime;
    const schedMs = Date.parse(`${dateStr}T${normSched}+08:00`);
    const sameDayMs = Date.parse(`${dateStr}T${timeStr}:00+08:00`);
    if (Number.isFinite(schedMs) && Number.isFinite(sameDayMs)) {
      if (sameDayMs - schedMs < -6 * 60 * 60 * 1000) {
        dateStr = getHkDatePartsFromMsServer(schedMs + 24 * 60 * 60 * 1000).date;
      } else if (sameDayMs - schedMs > 18 * 60 * 60 * 1000) {
        dateStr = getHkDatePartsFromMsServer(schedMs - 24 * 60 * 60 * 1000).date;
      }
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const ms = Date.parse(`${dateStr}T${timeStr}:00+08:00`);
  return Number.isFinite(ms) ? ms : null;
}

function buildHkiaLiveInfoFromMatch(matchedFlight, fetchedAtIso, matchedDateStr = '') {
  const rawStatus = String(matchedFlight?.status || '').trim();
  const schedTime = String(matchedFlight?.time || '').trim();
  const baggage = String(matchedFlight?.baggage || '').trim();
  const hall = String(matchedFlight?.hall || '').trim();
  const stand = String(matchedFlight?.stand || '').trim();
  const timeMatch = rawStatus.match(/(\d{1,2}:\d{2})/);
  const statusTime = timeMatch ? timeMatch[1].padStart(5, '0') : '';
  const dateSuffixMatch = rawStatus.match(/\((\d{2}\/\d{2})\/\d{4}\)/);
  const dateSuffix = dateSuffixMatch ? ` (${dateSuffixMatch[1]})` : '';
  const statusTimeMs = parseHkiaStatusTimestampMs(rawStatus, matchedDateStr, schedTime);
  const nowMs = Date.now();

  let state = 'scheduled';
  let label = schedTime ? `按原定時間 ${schedTime}` : '按原定時間';
  let arrivedAtMs = null;
  let estAtMs = null;

  if (/^At gate\b/i.test(rawStatus)) {
    state = 'at_gate';
    arrivedAtMs = statusTimeMs;
    const elapsed = Number.isFinite(arrivedAtMs) && nowMs >= arrivedAtMs ? formatFlightElapsedHk(nowMs - arrivedAtMs) : '';
    const timePart = statusTime ? ` ${statusTime}${dateSuffix}` : '';
    const elapsedPart = elapsed ? (elapsed === '剛剛' ? '（剛剛）' : `（已過 ${elapsed}）`) : '';
    label = `已埋閘${timePart}${elapsedPart}`;
  } else if (/^Landed\b/i.test(rawStatus)) {
    state = 'landed';
    arrivedAtMs = statusTimeMs;
    const elapsed = Number.isFinite(arrivedAtMs) && nowMs >= arrivedAtMs ? formatFlightElapsedHk(nowMs - arrivedAtMs) : '';
    const timePart = statusTime ? ` ${statusTime}${dateSuffix}` : '';
    const elapsedPart = elapsed ? (elapsed === '剛剛' ? '（剛剛）' : `（已過 ${elapsed}）`) : '';
    label = `已降落${timePart}${elapsedPart}`;
  } else if (/^Approaching\b/i.test(rawStatus)) {
    state = 'approaching';
    estAtMs = statusTimeMs;
    label = statusTime ? `即將降落 ${statusTime}` : '即將降落';
  } else if (/^Est at\b/i.test(rawStatus)) {
    state = 'est';
    estAtMs = statusTimeMs;
    label = statusTime ? `預計抵港 ${statusTime}${dateSuffix}` : rawStatus;
  } else if (/^Delayed\b/i.test(rawStatus)) {
    state = 'delayed';
    estAtMs = statusTimeMs;
    label = statusTime ? `航班延誤 ${statusTime}${dateSuffix}` : '航班延誤';
  } else if (/^Cancelled\b/i.test(rawStatus)) {
    state = 'cancelled';
    label = '航班取消';
  } else if (/^Diverted\b/i.test(rawStatus)) {
    state = 'diverted';
    label = '轉飛其他機場';
  } else if (rawStatus) {
    state = 'est';
    estAtMs = statusTimeMs;
    label = rawStatus;
  }

  return {
    state,
    label,
    rawStatus,
    scheduledTime: schedTime,
    estTime: statusTime,
    arrivedAtMs,
    estAtMs,
    baggage,
    hall,
    stand,
    syncedAt: fetchedAtIso || new Date().toISOString(),
    syncedAtDisplay: formatTimeHK(fetchedAtIso || new Date().toISOString()) || ''
  };
}

async function enrichBookingsWithLiveHkia(bookings) {
  const list = Array.isArray(bookings) ? bookings : [];
  if (list.length === 0) return list;

  const nowMs = Date.now();
  const targetItems = [];
  const datesToFetch = new Set();

  for (const bk of list) {
    if (!bk || typeof bk !== 'object') continue;
    const fNo = normalizeFlightNoForHkia(bk.flightNo);
    if (!fNo) continue;

    const startMs = bk.startIso ? Date.parse(bk.startIso) : NaN;
    let dateStr = String(bk.date || '').trim();
    let timeStr = String(bk.time || '').trim();
    if (Number.isFinite(startMs)) {
      const hk = getHkDatePartsFromMsServer(startMs);
      if (!dateStr) dateStr = hk.date;
      if (!timeStr) timeStr = hk.time;
    }

    const withinLiveWindow = Number.isFinite(startMs)
      ? (startMs - nowMs <= 36 * 60 * 60 * 1000 && startMs - nowMs >= -12 * 60 * 60 * 1000)
      : Boolean(dateStr);

    if (!withinLiveWindow || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      bk.flightLive = {
        state: 'pending_window',
        label: '未到實時查詢時段',
        rawStatus: String(bk.flightLastStatus || '').trim(),
        scheduledTime: timeStr,
        estTime: '',
        baggage: '',
        hall: '',
        stand: '',
        syncedAt: null,
        syncedAtDisplay: ''
      };
      continue;
    }

    datesToFetch.add(dateStr);
    let prevDateStr = '';
    if (Number.isFinite(startMs) && /^0[0-5]:/.test(timeStr)) {
      prevDateStr = getHkDatePartsFromMsServer(startMs - 24 * 60 * 60 * 1000).date;
      datesToFetch.add(prevDateStr);
    }
    targetItems.push({ bk, fNo, dateStr, prevDateStr, timeStr });
  }

  if (targetItems.length === 0) return list;

  const hkiaMap = new Map();
  await Promise.all(
    [...datesToFetch].map(async (dStr) => {
      const res = await fetchHkiaArrivalFlightsCached(dStr);
      hkiaMap.set(dStr, res);
    })
  );

  for (const item of targetItems) {
    const { bk, fNo, dateStr, prevDateStr, timeStr } = item;
    const primary = hkiaMap.get(dateStr) || { ok: false, list: [], fetchedAtIso: null };
    const findMatch = (arr) =>
      (Array.isArray(arr) ? arr : []).find((fItem) => {
        const flightsArr = Array.isArray(fItem?.flight) ? fItem.flight : [];
        return flightsArr.some((f) => normalizeFlightNoForHkia(f?.no) === fNo);
      });

    let matched = findMatch(primary.list);
    let usedFetch = primary;
    let usedDateStr = dateStr;
    if (!matched && prevDateStr) {
      const prevRes = hkiaMap.get(prevDateStr) || { ok: false, list: [], fetchedAtIso: null };
      const prevMatched = findMatch(prevRes.list);
      if (prevMatched) {
        matched = prevMatched;
        usedFetch = prevRes;
        usedDateStr = prevDateStr;
      }
    }

    if (matched) {
      const liveInfo = buildHkiaLiveInfoFromMatch(matched, usedFetch.fetchedAtIso, usedDateStr);
      bk.flightLive = liveInfo;
      if (liveInfo.state === 'at_gate' || liveInfo.state === 'landed') {
        const isAtGate = liveInfo.state === 'at_gate';
        const actualIso = Number.isFinite(liveInfo.arrivedAtMs)
          ? new Date(liveInfo.arrivedAtMs).toISOString()
          : '';
        const needStatusUpgrade = !bk.flightLastStatus || (isAtGate && !/^At gate\b/i.test(String(bk.flightLastStatus || '')));
        const patchFields = {};
        if (needStatusUpgrade && liveInfo.rawStatus) {
          bk.flightLastStatus = liveInfo.rawStatus;
          patchFields.flightLastStatus = liveInfo.rawStatus;
        }
        if ((!bk.flightAtGateTime || needStatusUpgrade) && liveInfo.estTime) {
          bk.flightAtGateTime = liveInfo.estTime;
          patchFields.flightAtGateTime = liveInfo.estTime;
        }
        if ((!bk.flightAtGateAt || needStatusUpgrade) && actualIso) {
          bk.flightAtGateAt = actualIso;
          patchFields.flightAtGateAt = actualIso;
        }
        if (isAtGate && isValidBaggageBeltVal(liveInfo.baggage) && !bk.flightBaggageAt) {
          const nowBaggageIso = new Date(nowMs).toISOString();
          let resolvedBaggageIso = actualIso || nowBaggageIso;
          if (!actualIso && liveInfo.estTime && usedDateStr) {
            const parsedGateMs = Date.parse(`${usedDateStr}T${liveInfo.estTime}:00+08:00`);
            if (Number.isFinite(parsedGateMs) && Math.abs(nowMs - parsedGateMs) <= 6 * 60 * 60 * 1000) {
              resolvedBaggageIso = new Date(parsedGateMs).toISOString();
            }
          }
          bk.flightBaggageAt = resolvedBaggageIso;
          bk.flightBaggageBelt = String(liveInfo.baggage).trim();
          patchFields.flightBaggageBelt = String(liveInfo.baggage).trim();
          patchFields.flightBaggageAt = resolvedBaggageIso;
        }

        const evIdForPatch = String(bk.id || '').trim();
        const patchKey = `${evIdForPatch}:${liveInfo.state}:${patchFields.flightBaggageBelt || ''}`;
        if (evIdForPatch && Object.keys(patchFields).length > 0 && !hkiaBaggagePatchedSet.has(patchKey)) {
          hkiaBaggagePatchedSet.add(patchKey);
          (async () => {
            try {
              const cal = getCalendarClientSafe();
              const getRes = await cal.events.get({
                calendarId: process.env.GOOGLE_CALENDAR_ID,
                eventId: evIdForPatch
              });
              const curPriv = (getRes.data && getRes.data.extendedProperties && getRes.data.extendedProperties.private) || {};
              const mergedFlightPriv = {
                ...curPriv,
                ...patchFields,
                flightUpdatedAt: new Date(nowMs).toISOString()
              };
              await cal.events.patch({
                calendarId: process.env.GOOGLE_CALENDAR_ID,
                eventId: evIdForPatch,
                resource: {
                  extendedProperties: {
                    private: mergedFlightPriv
                  }
                },
                sendUpdates: 'none'
              });
            } catch {
              hkiaBaggagePatchedSet.delete(patchKey);
            }
          })();
        }
      }
    } else if (primary.ok && primary.list.length > 0) {
      const fallbackRaw = String(bk.flightLastStatus || '').trim();
      bk.flightLive = {
        state: 'not_found',
        label: '機管局暫無此抵港班次',
        rawStatus: fallbackRaw,
        scheduledTime: timeStr,
        estTime: '',
        baggage: '',
        hall: '',
        stand: '',
        syncedAt: primary.fetchedAtIso,
        syncedAtDisplay: primary.fetchedAtIso ? (formatTimeHK(primary.fetchedAtIso) || '') : ''
      };
    } else {
      const fallbackRaw = String(bk.flightLastStatus || '').trim();
      bk.flightLive = {
        state: /^At gate\b/i.test(fallbackRaw) ? 'at_gate' : (/^Landed\b/i.test(fallbackRaw) ? 'landed' : 'unavailable'),
        label: fallbackRaw ? fallbackRaw : '暫未能連接機管局',
        rawStatus: fallbackRaw,
        scheduledTime: timeStr,
        estTime: '',
        baggage: '',
        hall: '',
        stand: '',
        syncedAt: null,
        syncedAtDisplay: ''
      };
    }
  }

  return list;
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

let cachedFirebaseSaRaw = undefined;
let cachedFirebaseSaFetchedAtMs = 0;

// ===== 測試模式自動分流（備注含 test / 標題含【測試】、測試帳號 1111/2222/3333...） =====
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

function canAccountAccessOrder(profile, orderIsTest, allowTestToProd) {
  const acctIsTest = isTestAccountProfile(profile);
  if (!orderIsTest) return !acctIsTest;
  if (acctIsTest) return true;
  return Boolean(allowTestToProd);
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

function isTestOrderEntity(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.isTestOrder === true || obj.isTestOrder === 'true' || obj.is_test_order === true) return true;
  const priv = (obj.extendedProperties && obj.extendedProperties.private) || null;
  if (priv) {
    if (priv.isTestOrder === 'true' || priv.isTestOrder === true) return true;
    if (priv.remarks && TEST_REMARK_MARKER_RE.test(String(priv.remarks))) return true;
    if (priv.pickup && TEST_TAG_ONLY_RE.test(String(priv.pickup))) return true;
  }
  const summary = String(obj.summary || '').trim();
  if (summary && TEST_REMARK_MARKER_RE.test(summary)) return true;
  const remarks = String(obj.remarks || obj.remark || obj.note || '').trim();
  if (remarks && TEST_REMARK_MARKER_RE.test(remarks)) return true;
  const pickup = String(obj.pickup || '').trim();
  if (pickup && TEST_TAG_ONLY_RE.test(pickup)) return true;
  const dropoff = String(obj.dropoff || '').trim();
  const isManual = Boolean(obj.isManualCalendarBooking || dropoff === '日曆手動單');
  if (isManual) {
    if (pickup && TEST_REMARK_MARKER_RE.test(pickup)) return true;
    const manDesc = String(obj.manualDescription || obj.customer_message || obj.customerMessage || obj.description || '');
    if (manDesc && TEST_REMARK_MARKER_RE.test(manDesc)) return true;
  }
  if (hasTestRemarkLine(obj.customer_message || obj.customerMessage || obj.description || '')) return true;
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

function resolveExternalTargets(channelType, isTest, isTestSite, allowTestToProd = false, forceRoute = '') {
  const isBooking = String(channelType || '').trim().toLowerCase() === 'booking';
  const waBase = {
    waUrl: String(process.env.GREEN_API_URL || 'https://api.green-api.com').replace(/\/+$/, ''),
    waIdInstance: String(process.env.GREEN_API_ID_INSTANCE || '').trim(),
    waToken: String(process.env.GREEN_API_TOKEN || '').trim()
  };
  const prodTargets = {
    tgToken: process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking
      ? (process.env.TELEGRAM_CHAT_ID_BOOKING || '')
      : (process.env.TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking
      ? (process.env.DISCORD_WEBHOOK_BOOKING || '')
      : (process.env.DISCORD_WEBHOOK_INSTANT || ''),
    dcBotToken: process.env.DISCORD_BOT_TOKEN || '',
    ...waBase,
    waChatId: isBooking
      ? String(process.env.WHATSAPP_CHAT_ID_BOOKING || '').trim()
      : String(process.env.WHATSAPP_CHAT_ID_INSTANT || '').trim()
  };
  const testOnlyTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking
      ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || '')
      : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking
      ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || '')
      : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || ''),
    dcBotToken: process.env.TEST_DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '',
    ...waBase,
    waChatId: isBooking
      ? String(process.env.TEST_WHATSAPP_CHAT_ID_BOOKING || '').trim()
      : String(process.env.TEST_WHATSAPP_CHAT_ID_INSTANT || '').trim()
  };
  const testSiteOwnTargets = {
    tgToken: process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '',
    tgChatId: isBooking
      ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || process.env.TELEGRAM_CHAT_ID_BOOKING || '')
      : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || process.env.TELEGRAM_CHAT_ID_INSTANT || ''),
    dcWebhook: isBooking
      ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || process.env.DISCORD_WEBHOOK_BOOKING || '')
      : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || process.env.DISCORD_WEBHOOK_INSTANT || ''),
    dcBotToken: process.env.TEST_DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '',
    ...waBase,
    waChatId: isBooking
      ? String(process.env.TEST_WHATSAPP_CHAT_ID_BOOKING || process.env.WHATSAPP_CHAT_ID_BOOKING || '').trim()
      : String(process.env.TEST_WHATSAPP_CHAT_ID_INSTANT || process.env.WHATSAPP_CHAT_ID_INSTANT || '').trim()
  };
  const emptyTargets = { tgToken: '', tgChatId: '', dcWebhook: '', dcBotToken: '', waUrl: '', waIdInstance: '', waToken: '', waChatId: '' };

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

function normalizeCarTypeText(val) {
  return String(val || '').trim().toLowerCase();
}

function isHybridCar(carTypeStr) {
  const s = normalizeCarTypeText(carTypeStr);
  if (!s) return false;
  return /混能|hybrid|豐田混能|prius|comfort\s*hybrid/i.test(s);
}

function getOrderVehicleRequirementRule(order) {
  if (!order || typeof order !== 'object') {
    return { mode: 'all', specificCar: '' };
  }

  const combinedText = [
    order.car_type,
    order.carType,
    order.vehicle_requirement,
    order.vehicleRequirement,
    order.customer_message,
    order.customerMessage,
    order.summary_text,
    order.summaryText,
    order.order_summary,
    order.orderSummary,
    order.remarks,
    order.remark,
    order.note
  ]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v))
    .join('\n');

  if (/接受\s*混能\s*以上\s*任何\s*車款|混能\s*以上.*任何\s*車/i.test(combinedText)) {
    return { mode: 'all', specificCar: '' };
  }

  if (/接受\s*任何\s*五\s*\/\s*六\s*人\s*車款|任何\s*五\s*\/\s*六\s*人\s*車|五\s*\/\s*六\s*人\s*車款/i.test(combinedText)) {
    return { mode: 'exclude_hybrid', specificCar: '' };
  }

  const rawCarType = String(order.car_type || order.carType || '').trim();
  const specificMatch = combinedText.match(
    /(?:只接受|指明只接受|只限|指定車款[：:]?|預約車款[：:]?)\s*([^\n，,。；;]+)/i
  );
  const targetCar = (specificMatch && specificMatch[1] ? specificMatch[1] : rawCarType).trim();

  if (targetCar && !/^(?:任何|不限|全部|all)$/i.test(targetCar)) {
    return { mode: 'exact', specificCar: targetCar };
  }

  return { mode: 'all', specificCar: '' };
}

function canDriverClaimOrder(driver, order) {
  if (!driver || !order) {
    return { ok: false, reason: '缺少司機或訂單資料' };
  }
  if (String(driver.role || '').toLowerCase() === 'admin') {
    return { ok: true, reason: '' };
  }

  const driverCar = String(driver.car_type || driver.carType || driver.car || '').trim();
  const rule = getOrderVehicleRequirementRule(order);

  if (rule.mode === 'all') {
    return { ok: true, reason: '' };
  }

  if (rule.mode === 'exclude_hybrid') {
    if (isHybridCar(driverCar)) {
      return {
        ok: false,
        reason: '此訂單接受任何五/六人車款（混能車款不可接單）'
      };
    }
    return { ok: true, reason: '' };
  }

  if (rule.mode === 'exact') {
    const reqCar = normalizeCarTypeText(rule.specificCar);
    const drvCar = normalizeCarTypeText(driverCar);
    const matched = Boolean(
      drvCar &&
      reqCar &&
      (drvCar === reqCar || drvCar.includes(reqCar) || reqCar.includes(drvCar))
    );
    if (!matched) {
      return {
        ok: false,
        reason: `此訂單指明只接受「${rule.specificCar}」接單`
      };
    }
    return { ok: true, reason: '' };
  }

  return { ok: true, reason: '' };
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

let _cachedNativeCalClient = null;
function getCalendarClientSafe() {
  if (_cachedNativeCalClient) return _cachedNativeCalClient;
  if (!process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    throw new Error('未設定 GOOGLE_SERVICE_ACCOUNT 或 GOOGLE_CALENDAR_ID');
  }
  const credentials = parseServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT);
  const getToken = () => getGoogleOAuthTokenNative(credentials, 'https://www.googleapis.com/auth/calendar');
  const buildErr = (status, data, fallback) => {
    const e = new Error((data && data.error && data.error.message) || `${fallback} (${status})`);
    e.code = status;
    e.status = status;
    return e;
  };
  _cachedNativeCalClient = {
    events: {
      list: async (params = {}) => {
        const token = await getToken();
        const qs = new URLSearchParams();
        if (params.timeMin) qs.set('timeMin', params.timeMin);
        if (params.timeMax) qs.set('timeMax', params.timeMax);
        if (params.singleEvents !== undefined) qs.set('singleEvents', String(params.singleEvents));
        if (params.orderBy) qs.set('orderBy', params.orderBy);
        if (params.maxResults !== undefined) qs.set('maxResults', String(params.maxResults));
        if (params.q) qs.set('q', params.q);
        const props = Array.isArray(params.privateExtendedProperty) ? params.privateExtendedProperty : [];
        props.forEach((p) => qs.append('privateExtendedProperty', p));
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events?${qs.toString()}`;
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw buildErr(r.status, data, 'Calendar list failed');
        return { data };
      },
      get: async (params = {}) => {
        const token = await getToken();
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}`;
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw buildErr(r.status, data, 'Calendar get failed');
        return { data };
      },
      patch: async (params = {}) => {
        const token = await getToken();
        const qs = new URLSearchParams();
        if (params.sendUpdates) qs.set('sendUpdates', params.sendUpdates);
        const qStr = qs.toString() ? `?${qs.toString()}` : '';
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}${qStr}`;
        const r = await fetch(url, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(params.resource || params.requestBody || {})
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw buildErr(r.status, data, 'Calendar patch failed');
        return { data };
      },
      delete: async (params = {}) => {
        const token = await getToken();
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(params.calendarId)}/events/${encodeURIComponent(params.eventId)}`;
        const r = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
        if (!r.ok && r.status !== 204) {
          const data = await r.json().catch(() => ({}));
          throw buildErr(r.status, data, 'Calendar delete failed');
        }
        return { data: {} };
      }
    }
  };
  return _cachedNativeCalClient;
}

function formatTimeHK(isoStr) {
  if (!isoStr) return null;
  const raw = String(isoStr).trim();
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const candidate = !hasTimezone && /^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}+08:00`
    : raw;
  const d = new Date(candidate);
  if (Number.isNaN(d.getTime())) return raw;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Hong_Kong',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(d);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hh = String(map.hour || '00').padStart(2, '0') === '24' ? '00' : String(map.hour || '00').padStart(2, '0');
    const mm = String(map.minute || '00').padStart(2, '0');
    const dd = String(map.day || '01').padStart(2, '0');
    const mo = String(map.month || '01').padStart(2, '0');
    return `${mo}/${dd} ${hh}:${mm}`;
  } catch {
    return raw;
  }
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

function isBookingCompletedOrContacted(bk) {
  if (!bk) return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  return st === 'completed' || Boolean(bk.isCompleted || bk.completedAtIso);
}

function isBookingAdminSelfFollow(bk, priv = {}, rawDesc = '') {
  if (!bk && !priv) return false;
  const p = priv || {};
  const st = String(bk?.dispatchStatus || bk?.status || p.dispatchStatus || '').trim().toLowerCase();
  const isShipped = Boolean(
    bk?.shipped ||
    st === 'shipped' ||
    p.shippedAt ||
    p.shippedByName
  );
  const contactedBy = String(bk?.contactedByName || p.contactedByName || '').trim();
  const isContacted = Boolean(
    (bk?.contacted || st === 'contacted' || p.contactedAt || contactedBy) &&
    contactedBy !== '系統自動完成'
  );
  if (isShipped || isContacted) return false;
  if (bk?.claimedByAdmin === true || String(p.claimedByAdmin || '').trim().toLowerCase() === 'true') {
    return true;
  }
  if (String(p.claimedByAdmin || '').trim().toLowerCase() === 'false') {
    return false;
  }
  const followedName = String(bk?.followedByName || p.followedByName || '').trim();
  const assignedName = String(bk?.assignedDriverName || p.assignedDriverName || bk?.claimedBy?.name || '').trim();
  if (followedName && assignedName && followedName === assignedName) {
    return true;
  }
  const descText = String(rawDesc || bk?.description || '');
  if (/[\[［]已接手跟進/.test(descText) && !/[\[［]已指派[：:]/.test(descText)) {
    return true;
  }
  return false;
}

function isBookingAssignedToDriver(bk, priv = {}, rawDesc = '') {
  if (!bk) return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  if (st === 'pending' || st === 'open' || st === 'released' || st === 'completed' || st === 'cancelled' || st === 'canceled') {
    return false;
  }
  if (isBookingAdminSelfFollow(bk, priv, rawDesc)) return false;
  return Boolean(
    String(bk.assignedDriverId || bk.assignedDriverLoginCode || bk.assignedDriverName || bk.claimedBy?.name || '').trim()
  );
}

function isBookingCancelled(bk) {
  if (!bk) return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  return st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer';
}

function mapCancelledBookingToOrderItem(bk) {
  const cancelAtIso = bk.cancelledAtIso || bk.assignedAtIso || bk.startIso || bk.createdAtIso || null;
  const cancelActor = String(bk.cancelledBy || '客人自行取消').trim();
  return {
    id: bk.id,
    bookingId: bk.bookingId,
    isBookingOrder: true,
    isTestOrder: Boolean(bk.isTestOrder || isTestOrderEntity(bk)),
    orderType: 'booking',
    isManualCalendarBooking: Boolean(bk.isManualCalendarBooking),
    calendarCreatorName: bk.calendarCreatorName || '',
    bookingSource: bk.bookingSource || (bk.isManualCalendarBooking ? 'calendar_manual' : 'website'),
    summary: bk.summary || '',
    manualDescription: bk.manualDescription || '',
    date: bk.date || '',
    time: bk.time || '',
    startDisplay: bk.startDisplay || '',
    startIso: bk.startIso || null,
    status: 'cancelled',
    statusBucket: 'cancelled',
    matchStatus: 'unmatched',
    isMatched: false,
    passengerStatusText: '狀態：已取消',
    matchedAt: null,
    matchedAtIso: null,
    eventAtIso: cancelAtIso,
    createdAt: bk.createdAt || '剛剛',
    createdAtIso: bk.createdAtIso || null,
    pickup: bk.pickup || bk.summary || '',
    dropoff: bk.dropoff || '',
    stopovers: bk.stopovers || [],
    carType: bk.carType || '',
    fareMode: bk.fareMode || '',
    discountMode: bk.discountMode || bk.fareMode || '',
    selectedFareMode: bk.selectedFareMode || bk.fareMode || '',
    customerMessage: bk.customerMessage || '',
    estimatedFare: bk.estimatedFare ?? '',
    tunnelNote: bk.tunnelNote || '無',
    passengers: bk.passengers || '-',
    luggages: bk.luggages || '-',
    hasPet: Boolean(bk.hasPet),
    hasWheelchair: Boolean(bk.hasWheelchair),
    payments: bk.payments || '',
    paymentMethod: bk.payments || '',
    flightNo: bk.flightNo || '',
    flightLastStatus: bk.flightLastStatus || '',
    flightAtGateTime: bk.flightAtGateTime || '',
    flightAtGateAt: bk.flightAtGateAt || '',
    flightBaggageBelt: bk.flightBaggageBelt || '',
    flightBaggageAt: bk.flightBaggageAt || '',
    isWechatCustomer: Boolean(bk.isWechatCustomer),
    remarks: bk.remarks || '',
    customerName: bk.customerName || (bk.isManualCalendarBooking ? '' : '客人'),
    customerPhone: bk.customerPhone || '',
    isStaffOrder: Boolean(bk.isStaffOrder),
    staffName: bk.staffName || '',
    claimedBy: bk.claimedByAdmin ? null : (bk.claimedBy || null),
    claimedAt: bk.claimedAt || null,
    claimedAtIso: bk.claimedAtIso || null,
    assignedByAdmin: Boolean(bk.assignedByAdmin),
    reassignedBy: null,
    reassignedFrom: null,
    reassignedTo: null,
    reassignedAt: null,
    reassignmentNote: null,
    reassignmentLogs: Array.isArray(bk.dispatchLogs) ? bk.dispatchLogs : (Array.isArray(bk.reassignmentLogs) ? bk.reassignmentLogs : []),
    completedAt: null,
    completedAtIso: null,
    completedBy: null,
    cancelledAt: bk.cancelledAt || (cancelAtIso ? formatTimeHK(cancelAtIso) : '已取消'),
    cancelledAtIso: cancelAtIso,
    cancelledBy: cancelActor,
    cancelledByCustomer: /客人自行取消|customer|passenger/i.test(cancelActor)
  };
}

function stripPassengerContactLinesForDriver(text) {
  const raw = String(text || '');
  if (!raw) return '';
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:👤\s*(?:聯絡人|Contact)|📞\s*(?:電話|Phone)|聯絡人[：:]|電話[：:])/i.test(line))
    .join('\n')
    .replace(/(?:\+?852[\s-]?)?[456789]\d{3}[\s-]?\d{4}/g, '[已隱藏]')
    .trim();
}

function mapCompletedBookingToOrderItem(bk, isAdmin = true) {
  const doneAtIso = bk.completedAtIso || bk.contactedAtIso || bk.assignedAtIso || bk.startIso || bk.createdAtIso || null;
  const hideContact = !isAdmin;
  return {
    id: bk.id,
    bookingId: bk.bookingId,
    isBookingOrder: true,
    isTestOrder: Boolean(bk.isTestOrder || isTestOrderEntity(bk)),
    orderType: 'booking',
    isManualCalendarBooking: Boolean(bk.isManualCalendarBooking),
    calendarCreatorName: bk.calendarCreatorName || '',
    bookingSource: bk.bookingSource || (bk.isManualCalendarBooking ? 'calendar_manual' : 'website'),
    summary: hideContact ? stripPassengerContactLinesForDriver(bk.summary || '') : (bk.summary || ''),
    manualDescription: hideContact ? stripPassengerContactLinesForDriver(bk.manualDescription || '') : (bk.manualDescription || ''),
    date: bk.date || '',
    time: bk.time || '',
    startDisplay: bk.startDisplay || '',
    startIso: bk.startIso || null,
    status: 'completed',
    statusBucket: 'completed',
    matchStatus: 'matched',
    isMatched: true,
    passengerStatusText: '狀態：已完成',
    matchedAt: bk.claimedAt || null,
    matchedAtIso: bk.claimedAtIso || null,
    eventAtIso: doneAtIso,
    createdAt: bk.createdAt || '剛剛',
    createdAtIso: bk.createdAtIso || null,
    pickup: bk.pickup || (hideContact ? stripPassengerContactLinesForDriver(bk.summary || '') : (bk.summary || '')),
    dropoff: bk.dropoff || '',
    stopovers: bk.stopovers || [],
    carType: bk.carType || '',
    fareMode: bk.fareMode || '',
    discountMode: bk.discountMode || bk.fareMode || '',
    selectedFareMode: bk.selectedFareMode || bk.fareMode || '',
    customerMessage: hideContact ? stripPassengerContactLinesForDriver(bk.customerMessage || '') : (bk.customerMessage || ''),
    estimatedFare: bk.estimatedFare ?? '',
    tunnelNote: bk.tunnelNote || '無',
    passengers: bk.passengers || '-',
    luggages: bk.luggages || '-',
    flightNo: bk.flightNo || '',
    flightLastStatus: bk.flightLastStatus || '',
    flightAtGateTime: bk.flightAtGateTime || '',
    flightAtGateAt: bk.flightAtGateAt || '',
    flightBaggageBelt: bk.flightBaggageBelt || '',
    flightBaggageAt: bk.flightBaggageAt || '',
    remarks: bk.remarks || '',
    customerName: hideContact ? '' : (bk.customerName || (bk.isManualCalendarBooking ? '' : '客人')),
    customerPhone: hideContact ? '' : (bk.customerPhone || ''),
    claimedBy: bk.claimedByAdmin ? null : (bk.claimedBy || null),
    claimedAt: bk.claimedAt || null,
    claimedAtIso: bk.claimedAtIso || null,
    assignedByAdmin: Boolean(bk.assignedByAdmin),
    reassignedBy: null,
    reassignedFrom: null,
    reassignedTo: null,
    reassignedAt: null,
    reassignmentNote: null,
    reassignmentLogs: Array.isArray(bk.dispatchLogs) ? bk.dispatchLogs : (Array.isArray(bk.reassignmentLogs) ? bk.reassignmentLogs : []),
    claimedByAdmin: Boolean(bk.claimedByAdmin),
    followedByName: bk.followedByName || '',
    followedAt: bk.followedAt || '',
    shipped: Boolean(bk.shipped),
    shippedAt: bk.shippedAt || null,
    shippedAtIso: bk.shippedAtIso || null,
    shippedBy: bk.shippedByName || null,
    contacted: Boolean(bk.contacted),
    contactedAt: bk.contactedAt || null,
    contactedAtIso: bk.contactedAtIso || null,
    contactedByName: bk.contactedByName || '',
    completedAt: bk.completedAt || (doneAtIso ? formatTimeHK(doneAtIso) : '已完成'),
    completedAtIso: doneAtIso,
    completedBy: bk.completedByName || bk.claimedBy?.name || '已完成',
    cancelledAt: null,
    cancelledAtIso: null,
    cancelledBy: null,
    cancelledByCustomer: false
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

function isWebsiteBookingEvent(ev) {
  if (!ev) return false;
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  const desc = String(ev.description || '');
  return (
    priv.orderType === 'booking' ||
    Boolean(priv.bookingId) ||
    desc.includes('[網站預約]') ||
    String(ev.summary || '').startsWith('🚕')
  );
}

function isCalendarTaxiBookingEvent(ev) {
  if (!ev || ev.status === 'cancelled') return false;
  // 排除全天事件（如公眾假期、生日等只有 start.date 冇 start.dateTime 嘅項目）
  if (!ev.start || !ev.start.dateTime) return false;
  const summary = String(ev.summary || '').trim();
  const desc = String(ev.description || '').trim();
  if (!summary && !desc) return false;
  return true;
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

function stripCalendarDispatchTags(text) {
  return String(text || '')
    .replace(/\n?[\[［](?:已指派司機|已指派|已接手跟進|已出貨|已聯絡|已完成|預約已完成)[^\]］]*[\]］]/g, '')
    .trim();
}

const DEFAULT_CALENDAR_CREATOR_MAP = {
  'taxi-booking@lateral-music-507017-e8.iam.gserviceaccount.com': '網站預約',
  'ceo-taxi-calender@hktaxi-504613.iam.gserviceaccount.com': 'ceotaxi',
  '852hktaxi@gmail.com': 'CEO-taxi',
  'hktaxi688@gmail.com': '藍叔',
  'lhimtaxi@gmail.com': '謙叔',
  'johnbbchan@gmail.com': '鬼陳',
  '4884mark@gmail.com': '伍叔',
  'chiho491@gmail.com': '濠叔',
  'chingcc9999@gmail.com': '正叔',
  'nobo37312@gmail.com': '寶哥',
  'txavengers@gmail.com': '藍叔',
  'tom986hk@gmail.com': '光仔',
  'whoami1238@gmail.com': '暉哥'
};

function resolveCalendarCreatorName(ev, priv = {}) {
  const fromPriv = String(
    priv.calendarCreatorName || priv.creatorName || priv.createdByName || priv.createdBy || ''
  ).trim();
  if (fromPriv && fromPriv !== '(未知)') return fromPriv;

  const creator = ev && ev.creator && typeof ev.creator === 'object' ? ev.creator : null;
  const email = String(creator?.email || '').trim();
  const displayName = String(creator?.displayName || '').trim();
  const lowerEmail = email.toLowerCase();
  const isSvcAcct = /gserviceaccount\.com$/i.test(email);

  if (lowerEmail) {
    if (process.env.CALENDAR_CREATOR_MAP) {
      try {
        const mapObj = JSON.parse(process.env.CALENDAR_CREATOR_MAP);
        if (mapObj && typeof mapObj === 'object') {
          for (const [k, v] of Object.entries(mapObj)) {
            if (String(k || '').trim().toLowerCase() === lowerEmail && String(v || '').trim()) {
              return String(v).trim();
            }
          }
        }
      } catch {}
    }
    if (DEFAULT_CALENDAR_CREATOR_MAP[lowerEmail]) {
      return DEFAULT_CALENDAR_CREATOR_MAP[lowerEmail];
    }
  }

  if (displayName && !/gserviceaccount\.com$/i.test(displayName)) {
    return displayName;
  }
  if (email && !isSvcAcct) {
    return email.split('@')[0] || email;
  }
  return '';
}

function normalizePhoneTextForScan(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/＋/g, '+')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
}

function canonicalizeExtractedPhone(rawMatch) {
  const trimmed = String(rawMatch || '').trim();
  if (!trimmed) return null;

  if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(trimmed) || /^\d{1,2}[-./]\d{1,2}[-./]\d{4}$/.test(trimmed)) {
    return null;
  }

  const hasExplicitIntlPrefix = /^(?:\+|00|\(\s*\+)/.test(trimmed);
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;

  let had00 = false;
  if (digits.startsWith('00') && digits.length >= 10) {
    digits = digits.slice(2);
    had00 = true;
  }

  if (/^20[2-3]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(digits)) {
    return null;
  }

  if (digits.length === 11 && digits.startsWith('852') && /^[23456789]\d{7}$/.test(digits.slice(3))) {
    const local8 = digits.slice(3);
    return { display: local8, canonical: '852' + local8, tel: '+852' + local8, wa: '852' + local8 };
  }

  if (!hasExplicitIntlPrefix && !had00 && digits.length === 8 && /^[23456789]\d{7}$/.test(digits)) {
    return { display: digits, canonical: '852' + digits, tel: '+852' + digits, wa: '852' + digits };
  }

  if (digits.length === 13 && digits.startsWith('86') && /^1[3-9]\d{9}$/.test(digits.slice(2))) {
    return { display: '+' + digits, canonical: digits, tel: '+' + digits, wa: digits };
  }

  if (!hasExplicitIntlPrefix && !had00 && digits.length === 11 && /^1[3-9]\d{9}$/.test(digits)) {
    return { display: '+86' + digits, canonical: '86' + digits, tel: '+86' + digits, wa: '86' + digits };
  }

  if (digits.length === 11 && digits.startsWith('853') && /^[628]\d{7}$/.test(digits.slice(3))) {
    return { display: '+' + digits, canonical: digits, tel: '+' + digits, wa: digits };
  }

  if ((hasExplicitIntlPrefix || had00) && digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')) {
    return { display: '+' + digits, canonical: digits, tel: '+' + digits, wa: digits };
  }

  return null;
}

function extractPhonesFromText(text, options = {}) {
  const rawStr = String(text || '');
  if (!rawStr) return [];

  const excludeCanonicals = new Set(['85268815441']);
  const extraExclude = Array.isArray(options.excludePhones) ? options.excludePhones : [];
  extraExclude.forEach((p) => {
    const c = canonicalizeExtractedPhone(normalizePhoneTextForScan(p));
    if (c && c.canonical) excludeCanonicals.add(c.canonical);
    const d = String(p || '').replace(/\D/g, '');
    if (d.length === 8) excludeCanonicals.add('852' + d);
    else if (d.length >= 8) excludeCanonicals.add(d);
  });

  let cleaned = stripCalendarDispatchTags(rawStr);
  cleaned = normalizePhoneTextForScan(cleaned);

  const candidates = [];
  let seq = 0;

  const pushCandidate = (info, priority) => {
    if (!info || !info.canonical) return;
    if (excludeCanonicals.has(info.canonical)) return;
    const existing = candidates.find((c) => c.canonical === info.canonical);
    if (existing) {
      if (priority > existing.priority) existing.priority = priority;
      return;
    }
    candidates.push({ ...info, priority, seq: seq++ });
  };

  const linkRe = /(?:wa\.me\/|tel:)([+\d][\d \t\-().]{6,20}\d)/gi;
  let lm;
  while ((lm = linkRe.exec(cleaned)) !== null) {
    const rawNum = lm[1].trim();
    const isWaMe = /^wa\.me\//i.test(lm[0]);
    const info = canonicalizeExtractedPhone(isWaMe && !rawNum.startsWith('+') ? '+' + rawNum : rawNum);
    if (info) pushCandidate(info, 3);
  }

  let textScan = cleaned.replace(/https?:\/\/\S+/gi, ' ');
  textScan = textScan.replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, ' | ');
  textScan = textScan.replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{4}\b/g, ' | ');
  textScan = textScan.replace(/\b\d{1,2}\/\d{1,2}\b/g, ' | ');
  textScan = textScan.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' | ');
  textScan = textScan.replace(/\d{1,2}[ \t]*月(?:[ \t]*\d{1,2}[ \t]*[日號])?/g, ' | ');
  textScan = textScan.replace(/\b\d{1,2}[ \t]*(?:am|pm)\b/gi, ' | ');
  textScan = textScan.replace(/\b[A-Za-z]{1,4}\d{1,4}\b/g, ' | ');
  textScan = textScan.replace(/(?:HK\$|\$)[ \t]*\d+(?:\.\d+)?/gi, ' | ');

  const phoneRe = /(?:(?:\+|00)[ \t]*\d{1,3}[ \t\-.()]*|\([ \t]*\+?\d{1,3}[ \t]*\)[ \t\-.]*|(?:852|853|86)[ \t\-.]+)?\d(?:[\d \t\-.()]{6,18}\d)/g;
  const CONTACT_KW_RE = /📞|☎️|📱|電話|電[：:\s]|聯絡|客人|乘客|聯繫|联系|tel|phone|mobile|whatsapp|wa\b|call|contact|手提|手機/i;

  let m;
  while ((m = phoneRe.exec(textScan)) !== null) {
    const startIdx = m.index;
    const endIdx = startIdx + m[0].length;
    const prevChar = startIdx > 0 ? textScan[startIdx - 1] : '';
    const nextChar = endIdx < textScan.length ? textScan[endIdx] : '';

    if (/\d/.test(prevChar) || /\d/.test(nextChar)) continue;
    if (prevChar === '$' || prevChar === '#') continue;

    const beforeCtx = textScan.slice(Math.max(0, startIdx - 18), startIdx);
    const afterCtx = textScan.slice(endIdx, Math.min(textScan.length, endIdx + 10));
    if (/(?:單號[：:\s#]*|編號[：:\s#]*)$/i.test(beforeCtx.trim())) continue;
    if (/^(?:元|蚊|蚊雞|km|公里|分鐘)/i.test(afterCtx.trim())) continue;

    let rawToken = m[0].trim();
    if (!rawToken.includes('(') && rawToken.endsWith(')')) {
      rawToken = rawToken.replace(/\)+$/, '').trim();
    }

    const info = canonicalizeExtractedPhone(rawToken);
    if (!info) {
      if (/[ \t\-.()]/.test(m[0])) {
        phoneRe.lastIndex = startIdx + 1;
      }
      continue;
    }

    const lineStart = textScan.lastIndexOf('\n', startIdx - 1) + 1;
    const lineEndIdx = textScan.indexOf('\n', endIdx);
    const lineText = textScan.slice(lineStart, lineEndIdx === -1 ? textScan.length : lineEndIdx);

    let priority = 1;
    if (CONTACT_KW_RE.test(beforeCtx)) priority = 3;
    else if (CONTACT_KW_RE.test(lineText)) priority = 2;

    pushCandidate(info, priority);
  }

  candidates.sort((a, b) => (b.priority - a.priority) || (a.seq - b.seq));
  return candidates.slice(0, 4).map((c) => c.display);
}

function extractHkPhoneFromText(text, options = {}) {
  const list = extractPhonesFromText(text, options);
  return list.length > 0 ? list[0] : '';
}

function compareBookingsPriorityServer(a, b) {
  const aStart = a?.startIso ? Date.parse(a.startIso) : NaN;
  const bStart = b?.startIso ? Date.parse(b.startIso) : NaN;
  const aStartVal = Number.isFinite(aStart) ? aStart : Number.MAX_SAFE_INTEGER;
  const bStartVal = Number.isFinite(bStart) ? bStart : Number.MAX_SAFE_INTEGER;

  if (aStartVal !== bStartVal) return aStartVal - bStartVal;

  const aCreated = Date.parse(a?.createdAtIso || a?.startIso || '') || 0;
  const bCreated = Date.parse(b?.createdAtIso || b?.startIso || '') || 0;
  return bCreated - aCreated;
}

const COMPACT_LOG_KIND_TO_CODE = {
  follow: 'f',
  claim: 'c',
  assign: 'a',
  reassign: 'r',
  release: 'x',
  shipped: 's',
  contacted: 't',
  complete: 'd',
  cancel: 'k'
};
const COMPACT_LOG_CODE_TO_KIND = {
  f: 'follow',
  c: 'claim',
  a: 'assign',
  r: 'reassign',
  x: 'release',
  s: 'shipped',
  t: 'contacted',
  d: 'complete',
  k: 'cancel'
};

function expandCompactDispatchLogItem(item) {
  if (!item) return null;
  if (Array.isArray(item)) {
    const code = String(item[0] || '').trim();
    const kind = COMPACT_LOG_CODE_TO_KIND[code] || 'reassign';
    const by = String(item[1] || '').trim();
    const target = String(item[2] || '').trim();
    const sec = Number(item[3] || 0);
    const at = Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : null;
    const timeLabel = at ? formatTimeHK(at) : '';
    let text = '';
    let fromVal = null;
    let toVal = null;
    if (kind === 'follow') {
      text = `已接手跟進 · ${by || '管理員'}`;
      toVal = by || null;
    } else if (kind === 'claim') {
      text = `已接單 · ${by || '司機'}`;
      toVal = by || null;
    } else if (kind === 'assign') {
      text = target ? `已指派 · ${by} → ${target}` : `已指派 · ${by}`;
      toVal = target || null;
    } else if (kind === 'reassign') {
      text = target ? `已改派 · ${by} → ${target}` : `已改派 · ${by}`;
      toVal = target || null;
    } else if (kind === 'release') {
      text = target ? `已放出 · ${by}（${target}）` : `已放出 · ${by}`;
      fromVal = target || null;
    } else if (kind === 'shipped') {
      text = `已出貨 · ${by || '管理員'}`;
    } else if (kind === 'contacted') {
      text = `已成功聯絡 · ${by || '司機'}`;
    } else if (kind === 'complete') {
      text = `已完成 · ${by || '同事'}`;
    } else if (kind === 'cancel') {
      text = `已取消 · ${by || '同事'}`;
    } else {
      text = by;
    }
    return { kind, by: by || null, from: fromVal, to: toVal, at, timeLabel, text };
  }
  if (typeof item === 'object' && item.text) {
    return item;
  }
  return null;
}

function serializeCompactDispatchLogsForCalendar(logs, maxBytes = 940) {
  const list = (Array.isArray(logs) ? logs : [])
    .map(expandCompactDispatchLogItem)
    .filter((x) => x && x.text && x.kind !== 'edit' && x.kind !== 'edited' && !/^已修改/.test(String(x.text || '').trim()));
  if (list.length === 0) return null;

  const tuples = list.slice(-30).map((e) => {
    const code = COMPACT_LOG_KIND_TO_CODE[e.kind] || 'r';
    const by = String(e.by || '').trim();
    const target = e.kind === 'release'
      ? String(e.from || '').trim()
      : (e.kind === 'assign' || e.kind === 'reassign' ? String(e.to || '').trim() : '');
    const ms = e.at ? Date.parse(e.at) : NaN;
    const sec = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
    return [code, by, target, sec];
  });

  while (tuples.length > 1) {
    const str = JSON.stringify(tuples);
    if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
      return str;
    }
    tuples.shift();
  }
  const finalStr = JSON.stringify(tuples);
  return Buffer.byteLength(finalStr, 'utf8') <= 1000 ? finalStr : null;
}

function mergeBookingDispatchLogLists(listA, listB) {
  const expandedA = (Array.isArray(listA) ? listA : []).map(expandCompactDispatchLogItem).filter(Boolean);
  const expandedB = (Array.isArray(listB) ? listB : []).map(expandCompactDispatchLogItem).filter(Boolean);
  if (expandedA.length === 0) return expandedB.slice(-30);
  if (expandedB.length === 0) return expandedA.slice(-30);

  const merged = [];
  const all = [...expandedA, ...expandedB].sort((x, y) => {
    const xm = x.at ? Date.parse(x.at) : 0;
    const ym = y.at ? Date.parse(y.at) : 0;
    return (Number.isFinite(xm) ? xm : 0) - (Number.isFinite(ym) ? ym : 0);
  });
  for (const item of all) {
    const itemMs = item.at ? Date.parse(item.at) : NaN;
    const dup = merged.some((m) => {
      if (m.text !== item.text) return false;
      const mMs = m.at ? Date.parse(m.at) : NaN;
      if (Number.isFinite(itemMs) && Number.isFinite(mMs)) {
        return Math.abs(itemMs - mMs) <= 15000;
      }
      return String(m.timeLabel || '') === String(item.timeLabel || '');
    });
    if (!dup) merged.push(item);
  }
  return merged.slice(-30);
}

function parseBookingDispatchLogs(priv = {}, fallbackBk = null) {
  let logs = [];
  if (priv && priv.dispatchLogs) {
    try {
      const parsed = typeof priv.dispatchLogs === 'string'
        ? JSON.parse(priv.dispatchLogs)
        : priv.dispatchLogs;
      if (Array.isArray(parsed)) {
        logs = parsed.map(expandCompactDispatchLogItem).filter((x) => x && x.text);
      }
    } catch {}
  }

  if (logs.length === 0) {
    const src = fallbackBk || priv || {};
    const statusLower = String(src.dispatchStatus || '').trim().toLowerCase();
    const isReleased = statusLower === 'pending';

    if (!isReleased) {
      const isAdminFollow = src.claimedByAdmin === true || src.claimedByAdmin === 'true';
      const followName = String(src.followedByName || '').trim();
      const followAt = String(src.followedAtIso || src.followedAt || '').trim();
      const drvName = String(src.assignedDriverName || src.claimedBy?.name || '').trim();
      const assignAt = String(src.assignedAtIso || src.assignedAt || src.claimedAtIso || '').trim();

      if (isAdminFollow && (followName || drvName)) {
        const actor = followName || drvName;
        const at = followAt || assignAt || null;
        logs.push({
          kind: 'follow',
          by: actor,
          from: null,
          to: actor,
          at,
          timeLabel: at ? formatTimeHK(at) : '',
          text: `已接手跟進 · ${actor}`
        });
      } else if (drvName) {
        const at = assignAt || null;
        logs.push({
          kind: 'assign',
          by: drvName,
          from: null,
          to: drvName,
          at,
          timeLabel: at ? formatTimeHK(at) : '',
          text: `已指派 · ${drvName}`
        });
      }

      const shipName = String(src.shippedByName || src.shippedBy || '').trim();
      const shipAt = String(src.shippedAtIso || src.shippedAt || '').trim();
      if (shipName || shipAt) {
        const actor = shipName || '管理員';
        logs.push({
          kind: 'shipped',
          by: actor,
          from: null,
          to: drvName || null,
          at: shipAt || null,
          timeLabel: shipAt ? formatTimeHK(shipAt) : '',
          text: `已出貨 · ${actor}`
        });
      }

      const isLegacyDoneInContacted = (
        statusLower === 'completed' &&
        !String(src.completedAtIso || src.completedAt || '').trim() &&
        !String(src.completedByName || '').trim() &&
        Boolean(String(src.contactedAtIso || src.contactedAt || src.contactedByName || '').trim())
      );

      if (!isLegacyDoneInContacted) {
        const cName = String(src.contactedByName || '').trim();
        const cAt = String(src.contactedAtIso || src.contactedAt || '').trim();
        if ((cName && cName !== '系統自動完成') || cAt) {
          const actor = cName || drvName || '司機';
          logs.push({
            kind: 'contacted',
            by: actor,
            from: null,
            to: null,
            at: cAt || null,
            timeLabel: cAt ? formatTimeHK(cAt) : '',
            text: `已成功聯絡 · ${actor}`
          });
        }
      }

      const doneName = String(src.completedByName || (isLegacyDoneInContacted ? src.contactedByName : '') || '').trim();
      const doneAt = String(src.completedAtIso || src.completedAt || (isLegacyDoneInContacted ? (src.contactedAtIso || src.contactedAt) : '') || '').trim();
      if (doneName || doneAt) {
        const actor = doneName || drvName || '同事';
        logs.push({
          kind: 'complete',
          by: actor,
          from: null,
          to: null,
          at: doneAt || null,
          timeLabel: doneAt ? formatTimeHK(doneAt) : '',
          text: `已完成 · ${actor}`
        });
      }
    }
  }

  return logs.slice(-30);
}

function appendBookingDispatchLog(existingLogs, newEntry) {
  const list = Array.isArray(existingLogs) ? [...existingLogs] : [];
  if (!newEntry || !newEntry.text) return list.slice(-30);
  const last = list.length > 0 ? list[list.length - 1] : null;
  if (last && last.text === newEntry.text) {
    const lastMs = last.at ? Date.parse(last.at) : NaN;
    const newMs = newEntry.at ? Date.parse(newEntry.at) : NaN;
    if (Number.isFinite(lastMs) && Number.isFinite(newMs) && Math.abs(newMs - lastMs) <= 5000) {
      return list.slice(-30);
    }
  }
  list.push(newEntry);
  return list.slice(-30);
}

function formatCalendarBookingEvent(ev) {
  if (ev && ev.isBookingOrder === true && !ev.extendedProperties && !ev.start) {
    return ev;
  }
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  const startRaw = ev.start?.dateTime || ev.start?.date || '';
  let dateStr = String(priv.date || '').trim();
  let timeStr = String(priv.time || '').trim();
  let startDisplay = '';

  if (startRaw) {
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
      if (!dateStr) dateStr = `${map.year}-${map.month}-${map.day}`;
      if (!timeStr) timeStr = `${map.hour}:${map.minute}`;
      startDisplay = `${map.month}-${map.day} ${map.hour}:${map.minute}`;
    } catch {
      startDisplay = startRaw;
    }
  }

  const isWebsiteBooking = isWebsiteBookingEvent(ev);
  const isManualCalendarBooking = !isWebsiteBooking;
  const bookingId = String(
    priv.bookingId || (isManualCalendarBooking ? buildManualCalendarCode(ev.id) : ev.id) || ''
  ).trim();
  const pickup = priv.pickup || '';
  const dropoff = priv.dropoff || '';
  const summaryTitle = String(ev.summary || '').trim();

  let dispatchStatus = String(priv.dispatchStatus || '').trim().toLowerCase();
  const isReleasedPending = dispatchStatus === 'pending';

  const desc = String(ev.description || '');
  const descAssignMatch = isReleasedPending
    ? null
    : desc.match(/[\[［](?:已指派司機|已指派|已接手跟進)[：:\s·•]*([^\]］·•\n]+)(?:[·•]\s*([^\]］]+))?[\]］]/);

  const assignedDriverName = isReleasedPending
    ? ''
    : String(
        priv.assignedDriverName ||
        (descAssignMatch && descAssignMatch[1] ? descAssignMatch[1].trim() : '') ||
        ''
      ).trim();
  const assignedDriverPhone = isReleasedPending ? '' : String(priv.assignedDriverPhone || '').trim();
  const descPlateCandidate = descAssignMatch && descAssignMatch[2]
    ? descAssignMatch[2].trim().replace(/\s*[·•]\s*\d{2}\/\d{2}\s+\d{2}:\d{2}$/, '').replace(/^\d{2}\/\d{2}\s+\d{2}:\d{2}$/, '').trim()
    : '';
  const assignedDriverPlate = isReleasedPending
    ? ''
    : String(
        priv.assignedDriverPlate ||
        descPlateCandidate ||
        ''
      ).trim();
  const assignedDriverLoginCode = isReleasedPending ? '' : String(priv.assignedDriverLoginCode || '').trim();
  const assignedDriverId = isReleasedPending ? '' : String(priv.assignedDriverId || '').trim();

  const claimedBy = assignedDriverName
    ? {
        id: assignedDriverId || '',
        loginCode: assignedDriverLoginCode || '',
        name: assignedDriverName,
        phone: assignedDriverPhone,
        plate: assignedDriverPlate
      }
    : null;

  const isLegacyDoneInContacted = Boolean(
    !isReleasedPending &&
    dispatchStatus === 'completed' &&
    !String(priv.completedAt || '').trim() &&
    !String(priv.completedByName || '').trim() &&
    Boolean(String(priv.contactedAt || priv.contactedByName || '').trim())
  );

  const completedAtIso = isReleasedPending
    ? ''
    : String(priv.completedAt || (isLegacyDoneInContacted ? (priv.contactedAt || '') : '')).trim();
  const completedAtDisplay = completedAtIso ? formatTimeHK(completedAtIso) : '';
  const completedByName = isReleasedPending
    ? ''
    : String(priv.completedByName || (isLegacyDoneInContacted ? (priv.contactedByName || '') : '')).trim();

  const rawContactedBy = isReleasedPending ? '' : String(priv.contactedByName || '').trim();
  const contactedAtIso = (isReleasedPending || isLegacyDoneInContacted || rawContactedBy === '系統自動完成')
    ? ''
    : String(priv.contactedAt || '').trim();
  const contactedAtDisplay = contactedAtIso ? formatTimeHK(contactedAtIso) : '';
  const contactedByName = (isReleasedPending || isLegacyDoneInContacted || rawContactedBy === '系統自動完成')
    ? ''
    : rawContactedBy;

  const descShippedMatch = isReleasedPending
    ? null
    : desc.match(/\[已出貨[：:\s·•]*([^\]·•\n]+?)(?:\s*[·•]\s*([^\]\n]+))?\]/);
  const shippedAtIso = isReleasedPending ? '' : String(priv.shippedAt || '').trim();
  const shippedAtDisplay = shippedAtIso
    ? formatTimeHK(shippedAtIso)
    : (descShippedMatch && descShippedMatch[2] ? descShippedMatch[2].trim() : '');
  const shippedByName = isReleasedPending
    ? ''
    : String(priv.shippedByName || (descShippedMatch && descShippedMatch[1] ? descShippedMatch[1].trim() : '') || '').trim();
  const shippedByPhone = isReleasedPending ? '' : String(priv.shippedByPhone || '').trim();

  if (!dispatchStatus) {
    if (completedAtIso || completedByName) dispatchStatus = 'completed';
    else if (contactedAtIso || contactedByName) dispatchStatus = 'contacted';
    else if (shippedAtIso || shippedByName) dispatchStatus = 'shipped';
    else if (assignedDriverName) dispatchStatus = 'assigned';
    else dispatchStatus = 'pending';
  }

  const createdAtIso = priv.createdAt || priv.bookedAt || ev.created || startRaw || '';
  const assignedAtIso = isReleasedPending
    ? ''
    : String(priv.assignedAt || (assignedDriverName ? (priv.updatedAt || ev.updated || createdAtIso || '') : '')).trim();

  const fareMode = String(priv.feeMode || priv.fareMode || priv.selectedFareMode || '').trim();
  const descFareMatch = desc.match(/預計(?:參考)?車費(?:總額)?[：:\s]*HK\$\s*(\d+)/i);
  const isPlusFareMode = /正價\s*\+/i.test(fareMode);
  const estimatedFare = isPlusFareMode
    ? ''
    : (
        (priv.estimatedFare && Number(priv.estimatedFare) > 0 ? Number(priv.estimatedFare) : null) ||
        (priv.totalFare && Number(priv.totalFare) > 0 ? Number(priv.totalFare) : null) ||
        (descFareMatch && Number(descFareMatch[1]) > 0 ? Number(descFareMatch[1]) : null) ||
        (Number(priv.baseFare || 0) + Number(priv.tunnelFee || 0) + Number(priv.surcharge || 0)) ||
        ''
      );
  const descTunnelMatch = desc.match(/→[^\n]*?[（(]([^（）()]+)[）)]/);
  const resolvedTunnelNote =
    (priv.tunnelNote && priv.tunnelNote !== '無' ? priv.tunnelNote : '') ||
    (descTunnelMatch && descTunnelMatch[1] ? descTunnelMatch[1].trim() : '') ||
    '無';

  let stopovers = priv.stopovers || [];
  if (typeof stopovers === 'string') {
    stopovers = stopovers
      .split(/[、;；\n|]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const isAssignedToDriver = Boolean(
    !isReleasedPending &&
    dispatchStatus !== 'pending' &&
    (assignedDriverId || assignedDriverLoginCode || assignedDriverName)
  );

  return {
    id: ev.id,
    bookingId,
    isBookingOrder: true,
    orderType: 'booking',
    status: dispatchStatus,
    dispatchStatus,
    summary: summaryTitle,
    date: dateStr,
    time: timeStr,
    startDisplay: startDisplay || `${dateStr} ${timeStr}`.trim(),
    startIso: startRaw,
    createdAt: createdAtIso ? formatTimeHK(createdAtIso) : '剛剛',
    createdAtIso: createdAtIso || null,
    pickup,
    pickupIsGps: priv.pickupIsGps === 'true' && Number.isFinite(Number(priv.pickupLat)) && Number.isFinite(Number(priv.pickupLng)),
    pickupLat: priv.pickupIsGps === 'true' && Number.isFinite(Number(priv.pickupLat)) ? Number(priv.pickupLat) : null,
    pickupLng: priv.pickupIsGps === 'true' && Number.isFinite(Number(priv.pickupLng)) ? Number(priv.pickupLng) : null,
    dropoff,
    stopovers,
    carType: priv.carDisplayText || priv.carType || priv.selectedCarName || '',
    fareMode: (priv.isFixedFare === 'true' || /一口價/i.test(fareMode)) ? '一口價' : fareMode,
    discountMode: (priv.isFixedFare === 'true' || /一口價/i.test(fareMode)) ? '一口價' : fareMode,
    selectedFareMode: (priv.isFixedFare === 'true' || /一口價/i.test(fareMode)) ? '一口價' : fareMode,
    isFixedFare: Boolean(priv.isFixedFare === 'true' || /一口價/i.test(fareMode)),
    fixedFareAmount: (priv.isFixedFare === 'true' || /一口價/i.test(fareMode)) ? (Number(priv.fixedFareAmount || estimatedFare || 0) || 0) : 0,
    customerMessage: priv.customerMessage || priv.summaryText || '',
    estimatedFare,
    tunnelNote: resolvedTunnelNote,
    passengers: priv.passengers || '-',
    luggages: priv.luggages || '-',
    hasPet: priv.hasPet === 'true',
    hasWheelchair: priv.hasWheelchair === 'true',
    payments: priv.payments || '',
    paymentMethod: priv.payments || '',
    flightNo: priv.flightNo || '',
    flightLastStatus: priv.flightLastStatus || '',
    flightUpdatedAt: priv.flightUpdatedAt || '',
    flightAtGateTime: priv.flightAtGateTime || '',
    flightAtGateAt: priv.flightAtGateAt || '',
    flightBaggageBelt: priv.flightBaggageBelt || '',
    flightBaggageAt: priv.flightBaggageAt || '',
    isWechatCustomer: priv.isWechatCustomer === 'true',
    isTestOrder: isTestOrderEntity(ev),
    testRoute: String(priv.testRoute || '').trim().toLowerCase(),
    contactSurname: priv.contactSurname || '',
    contactTitle: priv.contactTitle || '',
    remarks: priv.remarks || '',
    isManualCalendarBooking,
    calendarCreatorName: isManualCalendarBooking ? resolveCalendarCreatorName(ev, priv) : '',
    bookingSource: isManualCalendarBooking ? 'calendar_manual' : 'website',
    manualDescription: isManualCalendarBooking ? stripCalendarDispatchTags(desc) : '',
    customerName: [priv.contactSurname, priv.contactTitle].filter(Boolean).join(' ').trim() || priv.customerName || priv.contactName || (isManualCalendarBooking ? '' : '客人'),
    ...(() => {
      const explicitPhone = String(priv.phone || priv.customerPhone || '').trim();
      const shouldScanText = isManualCalendarBooking || !explicitPhone;
      const scannedPhones = shouldScanText
        ? extractPhonesFromText(`${summaryTitle}\n${stripCalendarDispatchTags(desc)}`, {
            excludePhones: [assignedDriverPhone]
          })
        : [];
      const mergedPhones = [];
      const seenCanon = new Set();
      const addP = (rawP) => {
        const s = String(rawP || '').trim();
        if (!s) return;
        const c = canonicalizeExtractedPhone(normalizePhoneTextForScan(s));
        const key = c ? c.canonical : s.replace(/\D/g, '');
        if (!key || seenCanon.has(key)) return;
        seenCanon.add(key);
        mergedPhones.push(c ? c.display : s);
      };
      if (explicitPhone) addP(explicitPhone);
      scannedPhones.forEach(addP);
      const primaryPhone = explicitPhone || mergedPhones[0] || '';
      return {
        phone: primaryPhone,
        customerPhone: primaryPhone,
        extractedPhones: mergedPhones
      };
    })(),
    cancelledAt: priv.cancelledAt ? formatTimeHK(priv.cancelledAt) : null,
    cancelledAtIso: priv.cancelledAt || null,
    cancelledBy: priv.cancelledBy || '',
    isStaffOrder: priv.isStaffOrder === 'true',
    staffName: priv.staffName || '',
    lastEditedBy: priv.lastEditedBy || '',
    lastEditedAt: priv.lastEditedAt ? formatTimeHK(priv.lastEditedAt) : null,
    lastEditedAtIso: priv.lastEditedAt || null,
    editHistory: (() => {
      let arr = [];
      if (priv.editHistory) {
        try {
          const parsed = JSON.parse(priv.editHistory);
          if (Array.isArray(parsed)) arr = parsed;
        } catch {}
      }
      if (arr.length === 0 && (priv.lastEditedBy || priv.lastEditedAt)) {
        arr = [{ by: priv.lastEditedBy || '自助修改', at: priv.lastEditedAt || null }];
      }
      return arr.map((item) => ({
        by: String(item?.by || '自助修改').trim(),
        at: item?.at || null,
        atDisplay: item?.at ? formatTimeHK(item.at) : ''
      }));
    })(),
    claimedByAdmin: !isReleasedPending && priv.claimedByAdmin === 'true',
    followedByName: isReleasedPending ? '' : String(priv.followedByName || '').trim(),
    followedAt: (!isReleasedPending && priv.followedAt) ? formatTimeHK(priv.followedAt) : '',
    followedAtIso: isReleasedPending ? '' : String(priv.followedAt || '').trim(),
    assignedDriverId,
    assignedDriverLoginCode,
    assignedDriverName,
    assignedAtIso: assignedAtIso || null,
    isAssignedToDriver,
    claimedBy,
    claimedAt: assignedAtIso ? formatTimeHK(assignedAtIso) : null,
    claimedAtIso: assignedAtIso || null,
    assignedByAdmin: Boolean(priv.assignedByAdmin ?? assignedDriverName),
    isCompleted: Boolean(!isReleasedPending && (dispatchStatus === 'completed' || completedAtIso)),
    completedAt: completedAtDisplay,
    completedAtIso: completedAtIso || null,
    completedByName,
    contacted: Boolean(!isReleasedPending && (dispatchStatus === 'contacted' || Boolean(contactedAtIso || contactedByName))),
    contactedAt: contactedAtDisplay,
    contactedAtIso: contactedAtIso || null,
    contactedByName,
    shipped: Boolean(!isReleasedPending && (shippedAtIso || shippedByName || dispatchStatus === 'shipped')),
    shippedAt: shippedAtDisplay,
    shippedAtIso: shippedAtIso || null,
    shippedByName,
    shippedByPhone,
    releasedAtIso: String(priv.releasedAt || '').trim() || null,
    discordMessageId: String(priv.discordMessageId || '').trim(),
    telegramMessageId: String(priv.telegramMessageId || '').trim(),
    whatsappMessageId: String(priv.whatsappMessageId || '').trim(),
    dispatchLogs: parseBookingDispatchLogs(priv),
    reassignmentLogs: parseBookingDispatchLogs(priv),
    reminder30Sent: priv.reminder30Sent === 'true',
    reminder30LastSentAt: String(priv.reminder30LastSentAt || '').trim(),
    reminder30Count: Number(priv.reminder30Count || 0) || 0,
    driverContactRemSent: priv.driverContactRemSent === 'true',
    driverContactRemLastSentAt: String(priv.driverContactRemLastSentAt || '').trim(),
    driverContactRemCount: Number(priv.driverContactRemCount || 0) || 0,
    description: ev.description || '',
    htmlLink: ev.htmlLink || ''
  };
}

async function autoCompleteExpiredCalendarBookings(items, nowMs = Date.now(), options = {}) {
  const list = Array.isArray(items) ? items : [];
  const isTestSite = options.filterTestOnly === true;
  const allowTestToProd = options.allowTestToProd === true;
  const nextItems = [];

  for (const ev of list) {
    const evIsTest = isTestOrderEntity(ev);
    const evRoute = String((ev?.extendedProperties?.private?.testRoute) || '').trim().toLowerCase();
    if (isTestSite) {
      if (!evIsTest || evRoute === 'prod') { nextItems.push(ev); continue; }
    } else {
      if (evIsTest && (!allowTestToProd || evRoute === 'test')) { nextItems.push(ev); continue; }
    }
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const currentStatus = String(priv.dispatchStatus || '').trim().toLowerCase();
    const alreadyDone = currentStatus === 'completed' || currentStatus === 'cancelled' || currentStatus === 'canceled' || Boolean(priv.completedAt);
    const startMs = parseBookingStartMs(ev, priv);

    const isAirportFlightBooking = Boolean(
      isWebsiteBookingEvent(ev) &&
      /機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(String(priv.pickup || '').trim()) &&
      String(priv.flightNo || '').trim()
    );

    let effectivePriv = priv;
    let flightPatch = {};

    // 若屬機場航班預約單且尚未記錄確實埋閘／降落時間，先向機管局查詢確實時間
    if (
      isAirportFlightBooking &&
      startMs !== null &&
      nowMs >= startMs - 30 * 60 * 1000 &&
      nowMs - startMs <= 36 * 60 * 60 * 1000 &&
      (!priv.flightAtGateAt || !priv.flightAtGateTime || !/^At gate\b/i.test(String(priv.flightLastStatus || '').trim()))
    ) {
      const hkiaLookup = await lookupHkiaFlightForCalendarEvent(ev, priv, startMs).catch(() => ({ found: false, ok: false, liveInfo: null }));
      if (hkiaLookup && hkiaLookup.found && hkiaLookup.liveInfo) {
        const li = hkiaLookup.liveInfo;
        if (li.state === 'at_gate' || li.state === 'landed') {
          const actualIso = Number.isFinite(li.arrivedAtMs) ? new Date(li.arrivedAtMs).toISOString() : '';
          flightPatch = {
            flightLastStatus: li.rawStatus || (li.state === 'at_gate' ? 'At gate' : 'Landed'),
            ...(li.estTime ? { flightAtGateTime: li.estTime } : {}),
            ...(actualIso ? { flightAtGateAt: actualIso } : {}),
            ...(li.state === 'at_gate' && isValidBaggageBeltVal(li.baggage) && !priv.flightBaggageAt
              ? {
                  flightBaggageBelt: String(li.baggage).trim(),
                  flightBaggageAt: actualIso || new Date(nowMs).toISOString()
                }
              : {}),
            flightUpdatedAt: new Date(nowMs).toISOString()
          };
          effectivePriv = { ...priv, ...flightPatch };
        } else if (li.state === 'cancelled' || li.state === 'diverted') {
          flightPatch = {
            flightLastStatus: li.rawStatus || li.label,
            flightUpdatedAt: new Date(nowMs).toISOString()
          };
          effectivePriv = { ...priv, ...flightPatch };
        }
      }
    }

    // 已完成但缺少確實埋閘／降落時間嘅機場單（36 小時內）：自動補寫入日曆
    if (alreadyDone && isAirportFlightBooking && !priv.flightAtGateTime && Object.keys(flightPatch).length > 0 && flightPatch.flightAtGateTime) {
      try {
        const backfilledEv = await updateCalendarBookingDispatch({
          eventId: ev.id,
          returnRawEvent: true,
          patch: flightPatch
        });
        nextItems.push(backfilledEv);
        continue;
      } catch (err) {
        console.warn('[BACKFILL COMPLETED FLIGHT TIME FAILED]', {
          eventId: ev.id,
          message: err?.message || String(err)
        });
      }
    }

    let autoCompleteThresholdMs = isAirportFlightBooking
      ? resolveAirportAutoCompleteThresholdMs(startMs, effectivePriv)
      : (startMs !== null ? startMs + 15 * 60 * 1000 : null);

    // 機場單安全兜底：若已超過原定時間 12 小時仍查唔到機管局確實降落／埋閘紀錄（例如航班號填錯），先允許自動完成避免永遠掛起
    if (isAirportFlightBooking && autoCompleteThresholdMs === null && startMs !== null && (nowMs - startMs) >= 12 * 60 * 60 * 1000) {
      autoCompleteThresholdMs = startMs + 12 * 60 * 60 * 1000;
    }

    if (!alreadyDone && startMs !== null && autoCompleteThresholdMs !== null && autoCompleteThresholdMs < nowMs) {
      try {
        const doneMs = Math.min(nowMs, autoCompleteThresholdMs);
        const doneIso = new Date(doneMs).toISOString();
        const updatedEv = await updateCalendarBookingDispatch({
          eventId: ev.id,
          returnRawEvent: true,
          patch: {
            ...flightPatch,
            dispatchStatus: 'completed',
            completedAt: doneIso,
            completedByName: '系統自動完成',
            _logEntry: {
              kind: 'complete',
              by: '系統自動完成',
              from: null,
              to: null,
              at: doneIso,
              timeLabel: formatTimeHK(doneIso),
              text: '已完成 · 系統自動完成'
            }
          }
        });
        nextItems.push(updatedEv);
        continue;
      } catch (err) {
        console.warn('[AUTO COMPLETE EXPIRED BOOKING FAILED]', {
          eventId: ev.id,
          message: err?.message || String(err)
        });
      }
    }

    nextItems.push(ev);
  }

  return nextItems;
}

async function listCalendarBookings({ daysAhead = 4, isTestSite = false, allowTestToProd = false } = {}) {
  const calendar = getCalendarClientSafe();
  const now = new Date();
  const timeMin = new Date(getTodayStartHkIso()).toISOString();
  const timeMax = new Date(now.getTime() + Math.max(1, Number(daysAhead) || 4) * 24 * 60 * 60 * 1000).toISOString();

  const res = await calendar.events.list({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    timeMin,
    timeMax,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 150
  });

  const items = Array.isArray(res.data?.items) ? res.data.items : [];
  const bookingEvents = items.filter(isCalendarTaxiBookingEvent);

  const syncedEvents = await autoCompleteExpiredCalendarBookings(bookingEvents, now.getTime(), { filterTestOnly: isTestSite, filterRealOnly: !isTestSite, allowTestToProd });

  return syncedEvents
    .map(formatCalendarBookingEvent)
    .sort(compareBookingsPriorityServer);
}

function filterBookingsForProfile(bookings, profile, allowTestToProd = false) {
  const list = Array.isArray(bookings) ? bookings : [];
  if (!profile) return [];
  const scopedList = list.filter((bk) => canAccountAccessOrder(profile, Boolean(bk && (bk.isTestOrder || isTestOrderEntity(bk))), allowTestToProd));
  if (String(profile.role || '').toLowerCase() === 'admin') {
    return scopedList;
  }

  const profileId = String(profile.id || '').trim().toLowerCase();
  const profileCode = String(profile.login_code || '').trim().toLowerCase();
  const profileName = String(profile.display_name || '').trim().toLowerCase();

  return scopedList.filter((bk) => {
    if (!bk) return false;
    const status = String(bk.dispatchStatus || '').trim().toLowerCase();
    if (!status || status === 'pending' || status === 'open' || status === 'released') {
      return false;
    }

    const assignedId = String(bk.assignedDriverId || bk.claimedBy?.id || '').trim().toLowerCase();
    const assignedCode = String(bk.assignedDriverLoginCode || bk.claimedBy?.loginCode || '').trim().toLowerCase();
    const assignedName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim().toLowerCase();

    const matchedById = Boolean(profileId && assignedId && profileId === assignedId);
    const matchedByCode = Boolean(profileCode && assignedCode && profileCode === assignedCode);
    const matchedByName = Boolean(!assignedId && !assignedCode && profileName && assignedName && profileName === assignedName);

    return matchedById || matchedByCode || matchedByName;
  });
}

async function findCalendarBookingEvent({ eventId, bookingId }) {
  const calendar = getCalendarClientSafe();
  const cleanEventId = String(eventId || '').trim();
  const cleanBookingId = String(bookingId || '').replace(/^#/, '').trim();

  if (cleanEventId) {
    try {
      const getRes = await calendar.events.get({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: cleanEventId
      });
      if (getRes.data && getRes.data.status !== 'cancelled') {
        return getRes.data;
      }
    } catch {}
  }

  const pickLatestCalendarEvent = (events) => {
    const valid = (Array.isArray(events) ? events : []).filter((ev) => ev && ev.status !== 'cancelled');
    if (valid.length === 0) return null;
    if (valid.length === 1) return valid[0];
    valid.sort((a, b) => {
      const aPriv = (a.extendedProperties && a.extendedProperties.private) || {};
      const bPriv = (b.extendedProperties && b.extendedProperties.private) || {};
      const aCreated = Date.parse(a.created || aPriv.createdAt || a.start?.dateTime || '') || 0;
      const bCreated = Date.parse(b.created || bPriv.createdAt || b.start?.dateTime || '') || 0;
      if (bCreated !== aCreated) return bCreated - aCreated;
      const aStart = Date.parse(a.start?.dateTime || a.start?.date || '') || 0;
      const bStart = Date.parse(b.start?.dateTime || b.start?.date || '') || 0;
      return bStart - aStart;
    });
    return valid[0];
  };

  const targetId = cleanBookingId || cleanEventId;
  if (targetId) {
    const listRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      privateExtendedProperty: [`bookingId=${targetId}`],
      maxResults: 50
    });
    const matched = pickLatestCalendarEvent(listRes.data?.items);
    if (matched) return matched;

    const searchRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      q: targetId,
      singleEvents: true,
      maxResults: 50
    });
    const fallbackCandidates = (Array.isArray(searchRes.data?.items) ? searchRes.data.items : []).filter((ev) => {
      if (!ev || ev.status === 'cancelled') return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      return (
        String(priv.bookingId || '').replace(/^#/, '').trim() === targetId ||
        String(ev.description || '').includes(targetId) ||
        String(ev.summary || '').includes(targetId)
      );
    });
    const fallbackMatched = pickLatestCalendarEvent(fallbackCandidates);
    if (fallbackMatched) return fallbackMatched;
  }

  return null;
}

async function deleteCalendarEventSafe({ eventId, bookingId, directEventId = false } = {}) {
  if (!googleApi || !process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    return false;
  }
  try {
    const calendar = getCalendarClientSafe();
    let resolvedEventId = directEventId ? String(eventId || '').trim() : '';
    if (!resolvedEventId) {
      const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });
      if (!targetEvent || !targetEvent.id) return false;
      resolvedEventId = targetEvent.id;
    }

    try {
      await calendar.events.delete({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: resolvedEventId
      });
      return true;
    } catch (delErr) {
      if (delErr && (delErr.code === 404 || delErr.code === 410 || delErr.status === 404 || delErr.status === 410)) {
        return true;
      }
      console.warn('[Calendar Delete] 刪除事件失敗：', delErr?.message || delErr);
      return false;
    }
  } catch (e) {
    console.warn('[Calendar Delete] 查詢或刪除事件出錯：', e?.message || e);
    return false;
  }
}

async function getSingleCalendarBooking({ eventId, bookingId, isTestSite = false, allowTestToProd = false }) {
  const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });
  if (!targetEvent) return null;
  const [syncedEvent] = await autoCompleteExpiredCalendarBookings([targetEvent], Date.now(), { filterTestOnly: isTestSite, filterRealOnly: !isTestSite, allowTestToProd });
  return formatCalendarBookingEvent(syncedEvent || targetEvent);
}

async function updateCalendarBookingDispatch({ eventId, bookingId, patch = {}, returnRawEvent = false }) {
  const calendar = getCalendarClientSafe();
  const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });

  if (!targetEvent || !targetEvent.id) {
    throw new Error('搵唔到對應嘅 Google Calendar 預約行程');
  }

  const existingPriv = (targetEvent.extendedProperties && targetEvent.extendedProperties.private) || {};
  const isRelease = patch.dispatchStatus === 'pending';
  const nowIso = new Date().toISOString();

  const calLogs = parseBookingDispatchLogs(existingPriv);
  const seedLogs = Array.isArray(patch._existingLogs) && patch._existingLogs.length > 0
    ? mergeBookingDispatchLogLists(patch._existingLogs, calLogs)
    : calLogs;
  let nextDispatchLogs = seedLogs;
  if (patch._logEntry) {
    nextDispatchLogs = appendBookingDispatchLog(nextDispatchLogs, patch._logEntry);
  }
  const serializedLogs = nextDispatchLogs.length > 0
    ? serializeCompactDispatchLogsForCalendar(nextDispatchLogs)
    : (existingPriv.dispatchLogs || null);

  const mergedPriv = isRelease
    ? {
        ...existingPriv,
        dispatchStatus: 'pending',
        assignedDriverId: null,
        assignedDriverLoginCode: null,
        assignedDriverName: null,
        assignedDriverPhone: null,
        assignedDriverPlate: null,
        assignedAt: null,
        contactedAt: null,
        contactedByName: null,
        completedAt: null,
        completedByName: null,
        shippedAt: null,
        shippedByName: null,
        shippedByPhone: null,
        claimedByAdmin: null,
        followedByName: null,
        followedAt: null,
        reminder30Sent: null,
        reminder30LastSentAt: null,
        reminder30Count: null,
        driverContactRemSent: null,
        driverContactRemLastSentAt: null,
        driverContactRemCount: null,
        releasedAt: nowIso,
        ...(serializedLogs ? { dispatchLogs: serializedLogs } : {})
      }
    : {
        ...existingPriv,
        ...(patch.dispatchStatus !== undefined ? { dispatchStatus: patch.dispatchStatus === null ? null : String(patch.dispatchStatus) } : {}),
        ...(patch.assignedDriverId !== undefined ? { assignedDriverId: patch.assignedDriverId === null ? null : String(patch.assignedDriverId) } : {}),
        ...(patch.assignedDriverLoginCode !== undefined ? { assignedDriverLoginCode: patch.assignedDriverLoginCode === null ? null : String(patch.assignedDriverLoginCode) } : {}),
        ...(patch.assignedDriverName !== undefined ? { assignedDriverName: patch.assignedDriverName === null ? null : String(patch.assignedDriverName) } : {}),
        ...(patch.assignedDriverPhone !== undefined ? { assignedDriverPhone: patch.assignedDriverPhone === null ? null : String(patch.assignedDriverPhone) } : {}),
        ...(patch.assignedDriverPlate !== undefined ? { assignedDriverPlate: patch.assignedDriverPlate === null ? null : String(patch.assignedDriverPlate) } : {}),
        ...(patch.dispatchStatus === 'assigned'
          ? { assignedAt: String(patch.assignedAt || nowIso) }
          : {}),
        ...(patch.contactedAt !== undefined ? { contactedAt: patch.contactedAt === null ? null : String(patch.contactedAt) } : {}),
        ...(patch.contactedByName !== undefined ? { contactedByName: patch.contactedByName === null ? null : String(patch.contactedByName) } : {}),
        ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt === null ? null : String(patch.completedAt) } : {}),
        ...(patch.completedByName !== undefined ? { completedByName: patch.completedByName === null ? null : String(patch.completedByName) } : {}),
        ...(patch.shippedAt !== undefined ? { shippedAt: patch.shippedAt === null ? null : String(patch.shippedAt) } : {}),
        ...(patch.shippedByName !== undefined ? { shippedByName: patch.shippedByName === null ? null : String(patch.shippedByName) } : {}),
        ...(patch.shippedByPhone !== undefined ? { shippedByPhone: patch.shippedByPhone === null ? null : String(patch.shippedByPhone) } : {}),
        ...(patch.claimedByAdmin !== undefined ? { claimedByAdmin: patch.claimedByAdmin === null ? null : String(patch.claimedByAdmin) } : {}),
        ...(patch.followedByName !== undefined ? { followedByName: patch.followedByName === null ? null : String(patch.followedByName) } : {}),
        ...(patch.followedAt !== undefined ? { followedAt: patch.followedAt === null ? null : String(patch.followedAt) } : {}),
        ...(patch.cancelledAt !== undefined ? { cancelledAt: patch.cancelledAt === null ? null : String(patch.cancelledAt) } : {}),
        ...(patch.cancelledBy !== undefined ? { cancelledBy: patch.cancelledBy === null ? null : String(patch.cancelledBy) } : {}),
        ...(patch.reminder30Sent !== undefined ? { reminder30Sent: patch.reminder30Sent === null ? null : String(patch.reminder30Sent) } : {}),
        ...(patch.reminder30LastSentAt !== undefined ? { reminder30LastSentAt: patch.reminder30LastSentAt === null ? null : String(patch.reminder30LastSentAt) } : {}),
        ...(patch.reminder30Count !== undefined ? { reminder30Count: patch.reminder30Count === null ? null : String(patch.reminder30Count) } : {}),
        ...(patch.driverContactRemSent !== undefined ? { driverContactRemSent: patch.driverContactRemSent === null ? null : String(patch.driverContactRemSent) } : {}),
        ...(patch.driverContactRemLastSentAt !== undefined ? { driverContactRemLastSentAt: patch.driverContactRemLastSentAt === null ? null : String(patch.driverContactRemLastSentAt) } : {}),
        ...(patch.driverContactRemCount !== undefined ? { driverContactRemCount: patch.driverContactRemCount === null ? null : String(patch.driverContactRemCount) } : {}),
        ...(patch.fareMode !== undefined ? { fareMode: patch.fareMode === null ? null : String(patch.fareMode), feeMode: patch.fareMode === null ? null : String(patch.fareMode) } : {}),
        ...(patch.estimatedFare !== undefined ? { estimatedFare: patch.estimatedFare === null ? null : String(patch.estimatedFare) } : {}),
        ...(patch.isFixedFare !== undefined ? { isFixedFare: patch.isFixedFare === null ? null : String(patch.isFixedFare) } : {}),
        ...(patch.fixedFareAmount !== undefined ? { fixedFareAmount: patch.fixedFareAmount === null ? null : String(patch.fixedFareAmount) } : {}),
        ...(patch.telegramMessageId !== undefined ? { telegramMessageId: patch.telegramMessageId === null ? null : String(patch.telegramMessageId) } : {}),
        ...(patch.whatsappMessageId !== undefined ? { whatsappMessageId: patch.whatsappMessageId === null ? null : String(patch.whatsappMessageId) } : {}),
        ...(patch.lastEditedBy !== undefined ? { lastEditedBy: patch.lastEditedBy === null ? null : String(patch.lastEditedBy) } : {}),
        ...(patch.lastEditedAt !== undefined ? { lastEditedAt: patch.lastEditedAt === null ? null : String(patch.lastEditedAt) } : {}),
        ...(patch.editHistory !== undefined ? { editHistory: patch.editHistory === null ? null : String(patch.editHistory) } : {}),
        ...(patch.flightLastStatus !== undefined ? { flightLastStatus: patch.flightLastStatus === null ? null : String(patch.flightLastStatus) } : {}),
        ...(patch.flightAtGateTime !== undefined ? { flightAtGateTime: patch.flightAtGateTime === null ? null : String(patch.flightAtGateTime) } : {}),
        ...(patch.flightAtGateAt !== undefined ? { flightAtGateAt: patch.flightAtGateAt === null ? null : String(patch.flightAtGateAt) } : {}),
        ...(patch.flightBaggageBelt !== undefined ? { flightBaggageBelt: patch.flightBaggageBelt === null ? null : String(patch.flightBaggageBelt) } : {}),
        ...(patch.flightBaggageAt !== undefined ? { flightBaggageAt: patch.flightBaggageAt === null ? null : String(patch.flightBaggageAt) } : {}),
        ...(patch.flightUpdatedAt !== undefined ? { flightUpdatedAt: patch.flightUpdatedAt === null ? null : String(patch.flightUpdatedAt) } : {}),
        ...(serializedLogs ? { dispatchLogs: serializedLogs } : {})
      };

  let nextDescription = patch._updatedDescription !== undefined ? String(patch._updatedDescription || '') : (targetEvent.description || '');
  const assignTagRegex = /\n?[\[［](?:已指派司機|已指派|已接手跟進)[^\]］]*[\]］]/g;
  if (patch.dispatchStatus === 'assigned' && patch.assignedDriverName) {
    const isAdminFollow = patch.claimedByAdmin === 'true' || patch.claimedByAdmin === true;
    const timeLabel = formatTimeHK(
      (isAdminFollow ? (patch.followedAt || patch.assignedAt) : (patch.assignedAt || patch.followedAt)) || nowIso
    ) || '';
    const noteLine = isAdminFollow
      ? `[已接手跟進：${patch.followedByName || patch.assignedDriverName}${timeLabel ? ' · ' + timeLabel : ''}]`
      : `[已指派：${patch.assignedDriverName}${patch.assignedDriverPlate ? ' · ' + patch.assignedDriverPlate : ''}${timeLabel ? ' · ' + timeLabel : ''}]`;
    nextDescription = nextDescription.replace(assignTagRegex, '') + `\n${noteLine}`;
  } else if (isRelease) {
    nextDescription = nextDescription
      .replace(assignTagRegex, '')
      .replace(/\n?\[(?:已成功聯絡|已聯絡|已完成|已出貨|預約已完成)[^\]]*\]/g, '')
      .trim();
  } else if (patch.dispatchStatus === 'shipped') {
    const timeLabel = formatTimeHK(patch.shippedAt || nowIso) || '';
    const actorLabel = patch.shippedByName || existingPriv.shippedByName || '管理員';
    const shippedLine = `[已出貨：${actorLabel}${timeLabel ? ' · ' + timeLabel : ''}]`;
    nextDescription = nextDescription.replace(/\n?\[已出貨[^\]]*\]/g, '') + `\n${shippedLine}`;
  } else if (patch.dispatchStatus === 'contacted') {
    const timeLabel = formatTimeHK(patch.contactedAt || nowIso) || '';
    const actorLabel = patch.contactedByName || existingPriv.contactedByName || '司機';
    const contactLine = `[已聯絡：${actorLabel}${timeLabel ? ' · ' + timeLabel : ''}]`;
    nextDescription = nextDescription.replace(/\n?\[(?:已成功聯絡|已聯絡)[^\]]*\]/g, '') + `\n${contactLine}`;
  } else if (patch.dispatchStatus === 'completed') {
    const timeLabel = formatTimeHK(patch.completedAt || nowIso) || '';
    const actorLabel = patch.completedByName || existingPriv.completedByName || '同事';
    const completeLine = `[已完成：${actorLabel}${timeLabel ? ' · ' + timeLabel : ''}]`;
    nextDescription = nextDescription.replace(/\n?\[(?:已完成|預約已完成)[^\]]*\]/g, '') + `\n${completeLine}`;
  }

  const patchRes = await calendar.events.patch({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    eventId: targetEvent.id,
    resource: {
      description: nextDescription,
      extendedProperties: {
        private: mergedPriv
      }
    },
    sendUpdates: 'none'
  });

  targetEvent.description = patchRes.data?.description ?? nextDescription;
  targetEvent.extendedProperties = patchRes.data?.extendedProperties ?? { private: mergedPriv };

  if (returnRawEvent) {
    return {
      ...targetEvent,
      ...(patchRes.data || {}),
      description: patchRes.data?.description ?? nextDescription,
      extendedProperties: patchRes.data?.extendedProperties ?? { private: mergedPriv }
    };
  }

  const formatted = formatCalendarBookingEvent(patchRes.data);
  if (nextDispatchLogs.length > 0) {
    formatted.dispatchLogs = nextDispatchLogs;
    formatted.reassignmentLogs = nextDispatchLogs;
  }
  return formatted;
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

function isEnvFlagTrue(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function escapeTgHtmlServer(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildFareUpdateTelegramHtml({ orderType, bookingId, isTest, actorName, prevFareLabel, nextFareLabel, baseText, isStaffOrder, staffName }) {
  const isBooking = orderType === 'booking';
  const nowHk = new Date().toLocaleString('zh-HK', {
    timeZone: 'Asia/Hong_Kong',
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  });
  const testPrefix = isTest ? '【測試】' : '';
  const cleanId = String(bookingId || '').trim().replace(/^#/, '');
  const cleanBase = String(baseText || '')
    .replace(/\n?\[[網站預約|已接手跟進|已指派|已出貨|已聯絡|已完成][^\]]*\][^\n]*/g, '')
    .replace(/\n*\[網站預約\][^\n]*/g, '')
    .replace(/\n*[🔴🔸]+\s*$/g, '')
    .replace(/(📅[^\n]*?)\s*(⏰)/g, '$1\n$2')
    .trim();

  const bodyLines = cleanBase.split(/\r?\n/).map((line) => {
    let l = line.trim();
    if (!l) return '';
    // Convert plain WhatsApp URL back to clickable link for Telegram
    l = l.replace(/WhatsApp[：:]\s*(https?:\/\/wa\.me\/\d+)/i, (_, url) => `<a href="${url}">WhatsApp</a>`);
    // Highlight phone number & ensure WhatsApp link is always present
    l = l.replace(/📞\s*(?:電話[：:]\s*|Phone[：:]\s*)?(\+?[\d\s-]{8,18})/i, (fullMatch, rawNum) => {
      const digits = String(rawNum || '').replace(/\D/g, '');
      if (digits.length < 8) return fullMatch;
      const waDigits = digits.length === 8 ? '852' + digits : (digits.startsWith('00') ? digits.slice(2) : digits);
      const intl = '+' + waDigits;
      return `📞 <b>${intl}</b>`;
    });
    if (/📞\s*<b>(\+\d{8,15})<\/b>/.test(l) && !/WhatsApp/i.test(l)) {
      const mPhone = l.match(/📞\s*<b>\+(\d{8,15})<\/b>/);
      if (mPhone && mPhone[1]) {
        l = `${l} | <a href="https://wa.me/${mPhone[1]}">WhatsApp</a>`;
      }
    }
    // Upgrade 🆔 line to include edit link for booking
    if (/^🆔\s*`?\d+`?$/.test(l) && isBooking && cleanId) {
      const editUrl = `https://hktaxiservice.netlify.app/booking.html?edit=${encodeURIComponent(cleanId)}`;
      return `🆔 <code>${escapeTgHtmlServer(cleanId)}</code> | <a href="${editUrl}">📋 查看/修改訂單</a>`;
    }
    if (/^🆔\s*`([^`]+)`$/.test(l)) {
      return l.replace(/^🆔\s*`([^`]+)`$/, (_, id) => `🆔 <code>${escapeTgHtmlServer(id)}</code>`);
    }
    // Escape non-tag text safely (lines without <a / <b> / <code>)
    if (!/<(?:a |b>|code>)/.test(l)) {
      return escapeTgHtmlServer(l);
    }
    return l;
  }).filter(Boolean);

  if (cleanId && !bodyLines.some((l) => l.startsWith('🆔'))) {
    if (isBooking) {
      const editUrl = `https://hktaxiservice.netlify.app/booking.html?edit=${encodeURIComponent(cleanId)}`;
      bodyLines.push(`🆔 <code>${escapeTgHtmlServer(cleanId)}</code> | <a href="${editUrl}">📋 查看/修改訂單</a>`);
    } else {
      bodyLines.push(`🆔 <code>${escapeTgHtmlServer(cleanId)}</code>`);
    }
  }
  if (isStaffOrder && staffName && !bodyLines.some((l) => /由\s*.*落單/.test(l))) {
    bodyLines.push(`👤 由 <b>${escapeTgHtmlServer(staffName)}</b> 落單`);
  }

  const diffLine = prevFareLabel
    ? `· 收費模式：${escapeTgHtmlServer(prevFareLabel)} → ${escapeTgHtmlServer(nextFareLabel)}`
    : `· 收費模式：${escapeTgHtmlServer(nextFareLabel)}`;

  const headerLines = [
    `${testPrefix}🔄 <b>【訂單已修改】</b> (${escapeTgHtmlServer(nowHk)}) · 由 <b>${escapeTgHtmlServer(actorName || '管理員')}</b> 修改`,
    '',
    '<b>修改內容：</b>',
    diffLine,
    '',
    '<b>最新訂單內容：</b>'
  ];

  return [...headerLines, ...bodyLines].join('\n');
}

async function resendTelegramOnFareUpdate(meta = {}, channelType = 'booking', htmlText = '', options = {}) {
  const skipAll = isEnvFlagTrue(process.env.SKIP_EXTERNAL_NOTIFY);
  const skipTelegram = skipAll || isEnvFlagTrue(process.env.SKIP_TELEGRAM_NOTIFY);
  if (skipTelegram || !htmlText) return null;

  const isBooking = String(channelType || '').trim().toLowerCase() === 'booking';
  const isTest = options.isTest !== undefined ? Boolean(options.isTest) : isTestOrderEntity(meta);
  const isTestSite = options.isTestSite !== undefined ? Boolean(options.isTestSite) : isTestSiteRuntime();
  const allowTestToProd = options.allowTestToProd !== undefined ? Boolean(options.allowTestToProd) : isAllowTestToProdEnabled();
  const metaRoute = String(options.testRoute || meta.testRoute || meta.test_route || '').trim().toLowerCase();
  const targets = resolveExternalTargets(isBooking ? 'booking' : 'instant', isTest, isTestSite, allowTestToProd, metaRoute);

  const tgToken = targets.tgToken;
  const tgChatId = targets.tgChatId;
  if (!tgToken || !tgChatId) return null;

  const oldTgMsgId = meta.telegram_message_id || meta.tg_message_id || meta.telegramMessageId || meta.tgMessageId || '';
  let newMsgId = null;

  try {
    const sendRes = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: String(tgChatId),
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    const sendData = await sendRes.json().catch(() => ({}));
    if (sendRes.ok && sendData.ok && sendData.result && sendData.result.message_id) {
      newMsgId = String(sendData.result.message_id);
    } else {
      console.warn('[TG FARE UPDATE SEND FAIL]', { channelType, desc: sendData.description || sendRes.status });
      return null;
    }
  } catch (e) {
    console.warn('[TG FARE UPDATE SEND ERR]', e?.message || e);
    return null;
  }

  if (oldTgMsgId && String(oldTgMsgId).trim() !== newMsgId) {
    const parsedOldId = parseInt(String(oldTgMsgId).trim(), 10);
    if (Number.isFinite(parsedOldId) && parsedOldId > 0) {
      await fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: String(tgChatId),
          message_id: parsedOldId
        })
      }).catch((e) => console.warn('[TG FARE UPDATE DEL ERR]', e?.message || e));
    }
  }

  return newMsgId;
}

function convertTgHtmlToWhatsAppText(htmlText) {
  return String(htmlText || '')
    .replace(/<a\s+href="([^"]+)">([\s\S]*?)<\/a>/gi, (_, url, label) => `${String(label).replace(/<[^>]+>/g, '')}：${url}`)
    .replace(/<b>([\s\S]*?)<\/b>/gi, '*$1*')
    .replace(/<code>([\s\S]*?)<\/code>/gi, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s*\|\s*WhatsApp\s*[：:]\s*https?:\/\/wa\.me\/\d+/gi, '')
    .replace(/\n*[🔴🔸]+\s*$/g, '')
    .replace(/^\s*[🔴🔸]+\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function resendWhatsAppOnFareUpdate(meta = {}, channelType = 'booking', htmlOrText = '', options = {}) {
  const skipAll = isEnvFlagTrue(process.env.SKIP_EXTERNAL_NOTIFY);
  const skipWhatsapp = skipAll || isEnvFlagTrue(process.env.SKIP_WHATSAPP_NOTIFY);
  if (skipWhatsapp || !htmlOrText) return null;

  const isBooking = String(channelType || '').trim().toLowerCase() === 'booking';
  const isTest = options.isTest !== undefined ? Boolean(options.isTest) : isTestOrderEntity(meta);
  const isTestSite = options.isTestSite !== undefined ? Boolean(options.isTestSite) : isTestSiteRuntime();
  const allowTestToProd = options.allowTestToProd !== undefined ? Boolean(options.allowTestToProd) : isAllowTestToProdEnabled();
  const metaRoute = String(options.testRoute || meta.testRoute || meta.test_route || '').trim().toLowerCase();
  const targets = resolveExternalTargets(isBooking ? 'booking' : 'instant', isTest, isTestSite, allowTestToProd, metaRoute);

  const { waUrl, waIdInstance, waToken, waChatId } = targets;
  if (!waUrl || !waIdInstance || !waToken || !waChatId) return null;

  const oldWaMsgId = meta.whatsapp_message_id || meta.wa_message_id || meta.whatsappMessageId || meta.waMessageId || '';
  const waText = convertTgHtmlToWhatsAppText(htmlOrText);
  let newMsgId = null;

  try {
    const sendRes = await fetch(
      `${waUrl}/waInstance${encodeURIComponent(waIdInstance)}/sendMessage/${encodeURIComponent(waToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: String(waChatId),
          message: waText,
          linkPreview: false
        })
      }
    );
    const sendData = await sendRes.json().catch(() => ({}));
    if (sendRes.ok && sendData && sendData.idMessage) {
      newMsgId = String(sendData.idMessage);
    } else {
      console.warn('[WA FARE UPDATE SEND FAIL]', { channelType, status: sendRes.status, sendData });
      return null;
    }
  } catch (e) {
    console.warn('[WA FARE UPDATE SEND ERR]', e?.message || e);
    return null;
  }

  if (oldWaMsgId && String(oldWaMsgId).trim() !== newMsgId) {
    await fetch(
      `${waUrl}/waInstance${encodeURIComponent(waIdInstance)}/deleteMessage/${encodeURIComponent(waToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: String(waChatId),
          idMessage: String(oldWaMsgId).trim()
        })
      }
    ).catch((e) => console.warn('[WA FARE UPDATE DEL ERR]', e?.message || e));
  }

  return newMsgId;
}

async function cleanupExternalMessagesOnCancel(meta = {}, channelType = '', options = {}) {
  const skipAll = isEnvFlagTrue(process.env.SKIP_EXTERNAL_NOTIFY);
  const skipDiscord = skipAll || isEnvFlagTrue(process.env.SKIP_DISCORD_NOTIFY);
  const skipTelegram = skipAll || isEnvFlagTrue(process.env.SKIP_TELEGRAM_NOTIFY);
  const skipWhatsapp = skipAll || isEnvFlagTrue(process.env.SKIP_WHATSAPP_NOTIFY);
  if ((skipDiscord && skipTelegram && skipWhatsapp) || !meta) return;

  const resolvedChannel = String(
    channelType || meta.orderType || meta.order_type || (meta.isBookingOrder ? 'booking' : '')
  ).trim().toLowerCase();
  const isBooking = resolvedChannel === 'booking';
  const isTest = options.isTest !== undefined ? Boolean(options.isTest) : isTestOrderEntity(meta);
  const isTestSite = options.isTestSite !== undefined ? Boolean(options.isTestSite) : isTestSiteRuntime();
  const allowTestToProd = options.allowTestToProd !== undefined ? Boolean(options.allowTestToProd) : isAllowTestToProdEnabled();
  const metaRoute = String(options.testRoute || meta.testRoute || meta.test_route || (meta.extendedProperties && meta.extendedProperties.private && meta.extendedProperties.private.testRoute) || '').trim().toLowerCase();
  const targets = resolveExternalTargets(isBooking ? 'booking' : 'instant', isTest, isTestSite, allowTestToProd, metaRoute);

  const tgToken = targets.tgToken;
  const metaTgChatId = meta.telegram_chat_id || meta.tg_chat_id || meta.telegramChatId || meta.tgChatId || '';
  const prodTgChatId = isBooking ? process.env.TELEGRAM_CHAT_ID_BOOKING : process.env.TELEGRAM_CHAT_ID_INSTANT;
  let tgChatId = targets.tgChatId;
  if (metaTgChatId) {
    if (isTest && !isTestSite && prodTgChatId && String(metaTgChatId) === String(prodTgChatId)) {
      tgChatId = targets.tgChatId;
    } else if (!isTest && isTestSite) {
      tgChatId = '';
    } else {
      tgChatId = metaTgChatId;
    }
  }
  const tgMsgId =
    meta.telegram_message_id ||
    meta.tg_message_id ||
    meta.telegramMessageId ||
    meta.tgMessageId ||
    '';

  const dcBotToken = targets.dcBotToken;
  const dcChannelId =
    meta.discord_channel_id ||
    meta.dc_channel_id ||
    meta.discordChannelId ||
    meta.dcChannelId ||
    '';
  const dcMsgId =
    meta.discord_message_id ||
    meta.dc_message_id ||
    meta.discordMessageId ||
    meta.dcMessageId ||
    '';
  const dcWebhook = String(targets.dcWebhook || '').trim();

  const tasks = [];

  if (!skipTelegram && tgMsgId && tgToken && tgChatId) {
    const parsedId = parseInt(String(tgMsgId).trim(), 10);
    if (Number.isFinite(parsedId)) {
      tasks.push(
        fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: String(tgChatId),
            message_id: parsedId
          })
        })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) {
              console.warn('[TG CANCEL DELETE FAIL]', { resolvedChannel, parsedId, desc: data.description || res.status });
            }
          })
          .catch((e) => console.warn('[TG CANCEL DELETE ERR]', e?.message || e))
      );
    }
  } else if (!skipTelegram && tgMsgId) {
    console.warn('[TG CANCEL DELETE SKIP] 缺少 TELEGRAM_BOT_TOKEN 或 chatId', { resolvedChannel, isBooking });
  }

  if (!skipDiscord && dcMsgId) {
    const cleanDcMsgId = String(dcMsgId).trim();
    if (dcBotToken && dcChannelId) {
      tasks.push(
        fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(String(dcChannelId).trim())}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bot ${dcBotToken}` }
        })
          .then(async (res) => {
            if (!res.ok && res.status !== 404) {
              console.warn('[DC BOT CANCEL DELETE FAIL]', { resolvedChannel, cleanDcMsgId, status: res.status });
            }
          })
          .catch((e) => console.warn('[DC BOT CANCEL DELETE ERR]', e?.message || e))
      );
    } else {
      const wh = parseDiscordWebhook(dcWebhook);
      if (wh) {
        tasks.push(
          fetch(`https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
            method: 'DELETE'
          })
            .then(async (res) => {
              if (!res.ok && res.status !== 404) {
                const txt = await res.text().catch(() => '');
                console.warn('[DC WH CANCEL DELETE FAIL]', { resolvedChannel, cleanDcMsgId, status: res.status, txt });
              }
            })
            .catch((e) => console.warn('[DC WH CANCEL DELETE ERR]', e?.message || e))
        );
      } else {
        console.warn('[DC CANCEL DELETE SKIP] 無法解析 webhook', { resolvedChannel, isBooking });
      }
    }
  }

  const waMsgId =
    meta.whatsapp_message_id ||
    meta.wa_message_id ||
    meta.whatsappMessageId ||
    meta.waMessageId ||
    '';
  if (!skipWhatsapp && waMsgId && targets.waUrl && targets.waIdInstance && targets.waToken && targets.waChatId) {
    const cleanWaMsgId = String(waMsgId).trim();
    tasks.push(
      fetch(
        `${targets.waUrl}/waInstance${encodeURIComponent(targets.waIdInstance)}/deleteMessage/${encodeURIComponent(targets.waToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chatId: String(targets.waChatId),
            idMessage: cleanWaMsgId
          })
        }
      )
        .then(async (res) => {
          if (!res.ok && res.status !== 404) {
            const txt = await res.text().catch(() => '');
            console.warn('[WA CANCEL DELETE FAIL]', { resolvedChannel, cleanWaMsgId, status: res.status, txt });
          }
        })
        .catch((e) => console.warn('[WA CANCEL DELETE ERR]', e?.message || e))
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

exports.handler = async function (event) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  const IS_TEST_SITE = isTestSiteRuntime(event);
  const ALLOW_TEST_TO_PROD = isAllowTestToProdEnabled();

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = String(
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();
  const realtimeConfig = (supabaseUrl && supabaseAnonKey)
    ? { url: supabaseUrl, anonKey: supabaseAnonKey }
    : null;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const driverAdminPin = String(process.env.DRIVER_ADMIN_PIN || '852852').trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        success: false,
        error: '缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 環境變數'
      })
    };
  }

  let _preParsedPostAction = '';
  if (event.httpMethod === 'POST' && event.body) {
    try {
      const _tmpBody = JSON.parse(event.body);
      _preParsedPostAction = String((_tmpBody && _tmpBody.action) || '').trim();
    } catch {}
  }
  const _skipSecretsActions = new Set(['login', 'verify_staff_pin', 'verify-staff-pin', 'verifyDriverAdminPin']);
  if (!_skipSecretsActions.has(_preParsedPostAction)) {
    await ensureAppSecretsLoaded();
  }

  const dbHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  async function sbRequest(path, options = {}) {
    const cleanUrl = supabaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${cleanUrl}/rest/v1/${path}`, {
      ...options,
      headers: {
        ...dbHeaders,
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
      const msg = typeof data === 'string' ? data : (data?.message || `Supabase 請求失敗 (${res.status})`);
      const err = new Error(msg);
      err.code = data?.code || '';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function checkRateLimit(rateKey) {
    const nowMs = Date.now();
    try {
      const rows = await sbRequest(
        `auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}&limit=1`
      );
      const rec = Array.isArray(rows) ? rows[0] : null;
      if (rec && rec.locked_until) {
        const lockUntilMs = Date.parse(rec.locked_until);
        if (Number.isFinite(lockUntilMs) && lockUntilMs > nowMs) {
          return {
            locked: true,
            remainingMs: lockUntilMs - nowMs,
            failCount: Number(rec.fail_count) || MAX_PIN_ATTEMPTS
          };
        }
      }
      return {
        locked: false,
        remainingMs: 0,
        failCount: rec ? Number(rec.fail_count) || 0 : 0
      };
    } catch {
      const mem = memoryRateLimitStore.get(rateKey);
      if (mem && mem.lockedUntil && mem.lockedUntil > nowMs) {
        return {
          locked: true,
          remainingMs: mem.lockedUntil - nowMs,
          failCount: mem.failCount || MAX_PIN_ATTEMPTS
        };
      }
      return { locked: false, remainingMs: 0, failCount: mem ? mem.failCount || 0 : 0 };
    }
  }

  async function recordRateLimitFailure(rateKey) {
    const nowMs = Date.now();
    const current = await checkRateLimit(rateKey);
    const baseCount = current.locked ? MAX_PIN_ATTEMPTS : current.failCount;
    const nextCount = baseCount + 1;
    const shouldLock = nextCount >= MAX_PIN_ATTEMPTS;
    const lockedUntilIso = shouldLock ? new Date(nowMs + PIN_LOCK_DURATION_MS).toISOString() : null;

    memoryRateLimitStore.set(rateKey, {
      failCount: nextCount,
      lockedUntil: shouldLock ? nowMs + PIN_LOCK_DURATION_MS : 0
    });

    try {
      await sbRequest('auth_rate_limits?on_conflict=rate_key', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify([
          {
            rate_key: rateKey,
            fail_count: nextCount,
            locked_until: lockedUntilIso,
            updated_at: new Date(nowMs).toISOString()
          }
        ])
      });
    } catch {}

    return {
      locked: shouldLock,
      failCount: nextCount,
      remainingAttempts: Math.max(0, MAX_PIN_ATTEMPTS - nextCount),
      remainingMs: shouldLock ? PIN_LOCK_DURATION_MS : 0
    };
  }

  async function clearRateLimit(rateKey) {
    memoryRateLimitStore.delete(rateKey);
    try {
      await sbRequest(`auth_rate_limits?rate_key=eq.${encodeURIComponent(rateKey)}`, {
        method: 'DELETE'
      });
    } catch {}
  }

  async function patchOrderSafe(filterQuery, fullPatch, fallbackPatch) {
    try {
      return await sbRequest(`instant_orders?${filterQuery}`, {
        method: 'PATCH',
        body: JSON.stringify(fullPatch)
      });
    } catch (err) {
      const msg = String(err?.message || '');
      console.warn('[DISPATCH PATCH WARN]', { filterQuery, message: msg });
      if (fallbackPatch && /schema cache|column|does not exist|could not find/i.test(msg)) {
        return await sbRequest(`instant_orders?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify(fallbackPatch)
        });
      }
      throw err;
    }
  }

  async function archiveCancelledBookingToSupabase(bk, cancelledBy, cancelledAtIso) {
    if (!bk || !bk.bookingId) return;
    const cleanId = String(bk.bookingId).trim().replace(/^#/, '');
    if (!cleanId) return;
    const nowIso = cancelledAtIso || new Date().toISOString();
    const actor = String(cancelledBy || '客人自行取消').trim();

    const priorLogs = Array.isArray(bk.dispatchLogs) && bk.dispatchLogs.length > 0
      ? bk.dispatchLogs
      : (Array.isArray(bk.reassignmentLogs) && bk.reassignmentLogs.length > 0
          ? bk.reassignmentLogs
          : parseBookingDispatchLogs(null, bk));

    const cancelLogEntry = {
      kind: 'cancel',
      by: actor,
      from: null,
      to: null,
      at: nowIso,
      timeLabel: formatTimeHK(nowIso),
      text: `已取消 · ${actor}`
    };
    const mergedLogs = appendBookingDispatchLog(priorLogs, cancelLogEntry);

    const isOnlyAdminFollow = Boolean(bk.claimedByAdmin === true || bk.claimedByAdmin === 'true');
    const rawDriverId = isOnlyAdminFollow ? '' : String(bk.assignedDriverId || bk.claimedBy?.id || '').trim();
    const validDriverUuid = isUuid(rawDriverId) ? rawDriverId : null;
    const claimedName = isOnlyAdminFollow ? null : (String(bk.assignedDriverName || bk.claimedBy?.name || '').trim() || null);
    const claimedPhone = isOnlyAdminFollow ? null : (String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim() || null);
    const claimedPlate = isOnlyAdminFollow ? null : (String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim() || null);
    const claimedAtIso = isOnlyAdminFollow ? null : (bk.assignedAtIso || bk.claimedAtIso || null);
    const shippedByVal = String(bk.shippedByName || bk.shippedBy || '').trim() || null;
    const shippedAtIso = bk.shippedAtIso || null;

    try {
      const existing = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=*&limit=1`
      ).catch(() => []);

      if (Array.isArray(existing) && existing.length > 0) {
        const existingRow = existing[0];
        const prevRowLogs = Array.isArray(existingRow.reassignment_logs) && existingRow.reassignment_logs.length > 0
          ? existingRow.reassignment_logs
          : priorLogs;
        const nextRowLogs = appendBookingDispatchLog(prevRowLogs, cancelLogEntry);
        const patched = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanId)}`,
          {
            status: 'cancelled',
            cancelled_by: actor,
            cancelled_at: nowIso,
            reassignment_logs: nextRowLogs,
            ...(validDriverUuid && !existingRow.claimed_by_profile_id ? { claimed_by_profile_id: validDriverUuid } : {}),
            ...(claimedName && !existingRow.claimed_by_name ? { claimed_by_name: claimedName } : {}),
            ...(claimedPhone && !existingRow.claimed_by_phone ? { claimed_by_phone: claimedPhone } : {}),
            ...(claimedPlate && !existingRow.claimed_by_plate ? { claimed_by_plate: claimedPlate } : {}),
            ...(claimedAtIso && !existingRow.claimed_at ? { claimed_at: claimedAtIso } : {}),
            ...(shippedByVal && !existingRow.shipped_by ? { shipped_by: shippedByVal } : {}),
            ...(shippedAtIso && !existingRow.shipped_at ? { shipped_at: shippedAtIso } : {})
          },
          {
            status: 'cancelled',
            cancelled_by: actor,
            cancelled_at: nowIso
          }
        );
        return Array.isArray(patched) && patched[0] ? patched[0] : null;
      }

      const schedTag = [bk.date, bk.time].filter(Boolean).join(' ');
      const flightTag = String(bk.flightNo || '').trim() ? ` [航班 ${String(bk.flightNo).trim().toUpperCase()}]` : '';
      const gateTagVal = String(bk.flightAtGateTime || '').trim();
      const gateTag = gateTagVal ? ` [埋閘 ${gateTagVal}]` : '';
      const testTag = (bk.isTestOrder || isTestOrderEntity(bk)) && !TEST_TAG_ONLY_RE.test(String(bk.remarks || '')) ? ' [測試]' : '';
      const baseRemarks = String(bk.remarks || '').trim();
      const headerTags = (schedTag ? `[預約單 ${schedTag}]` : '[預約單]') + flightTag + gateTag + testTag;
      const remarksWithTag = baseRemarks ? `${headerTags} ${baseRemarks}` : headerTags;

      const editHistoryList = Array.isArray(bk.editHistory) ? bk.editHistory : [];
      const logsWithoutEdits = mergedLogs.filter((entry) => {
        if (!entry) return false;
        const k = String(entry.kind || '').trim().toLowerCase();
        const t = String(entry.text || entry.note || '').trim();
        return k !== 'edit' && k !== 'edited' && !/^已修改/.test(t);
      });

      const originalCreatedIso = bk.createdAtIso || bk.created_at || null;
      const baseRow = {
        booking_id: cleanId,
        status: 'cancelled',
        ...(originalCreatedIso ? { created_at: originalCreatedIso } : {}),
        pickup: String(bk.pickup || bk.summary || '').trim(),
        dropoff: String(bk.dropoff || (bk.isManualCalendarBooking ? '日曆手動單' : '')).trim(),
        stopovers: Array.isArray(bk.stopovers) ? bk.stopovers : [],
        car_type: String(bk.carType || '的士').trim(),
        fare_mode: String(bk.fareMode || '正價').trim(),
        discount_mode: String(bk.fareMode || '正價').trim(),
        customer_message: String(bk.isManualCalendarBooking ? (bk.manualDescription || bk.customerMessage || '') : (bk.customerMessage || '')).trim(),
        estimated_fare: Number(bk.estimatedFare) || 0,
        tunnel_note: String(bk.tunnelNote || '無').trim(),
        passengers: String(bk.passengers || '1 人').trim(),
        luggages: String(bk.luggages || '0 件').trim(),
        remarks: remarksWithTag,
        customer_name: String(bk.customerName || (bk.isManualCalendarBooking ? '' : '客人')).trim(),
        customer_phone: String(bk.customerPhone || bk.phone || '').trim(),
        is_staff_order: Boolean(bk.isStaffOrder),
        staff_name: bk.isStaffOrder ? (String(bk.staffName || '管理員').trim()) : (bk.isManualCalendarBooking && bk.calendarCreatorName ? String(bk.calendarCreatorName).trim() : null),
        cancelled_by: actor,
        cancelled_at: nowIso
      };

      const latestEditItem = editHistoryList.length > 0 ? editHistoryList[editHistoryList.length - 1] : null;
      const fullRow = {
        ...baseRow,
        claimed_by_profile_id: validDriverUuid,
        claimed_by_name: claimedName,
        claimed_by_phone: claimedPhone,
        claimed_by_plate: claimedPlate,
        claimed_at: claimedAtIso,
        assigned_by_admin: Boolean(bk.assignedByAdmin || bk.claimedByAdmin),
        shipped_by: shippedByVal,
        shipped_at: shippedAtIso,
        ...(latestEditItem ? {
          last_edited_by: String(latestEditItem.by || bk.lastEditedBy || '').trim() || null,
          last_edited_at: latestEditItem.at || bk.lastEditedAtIso || null,
          edit_history: editHistoryList.map((eh) => ({ by: String(eh.by || '自助修改').trim(), at: eh.at || null }))
        } : (bk.lastEditedBy || bk.lastEditedAtIso ? {
          last_edited_by: String(bk.lastEditedBy || '').trim() || null,
          last_edited_at: bk.lastEditedAtIso || null
        } : {})),
        reassignment_logs: logsWithoutEdits
      };

      let inserted = null;
      try {
        inserted = await sbRequest('instant_orders', {
          method: 'POST',
          body: JSON.stringify(fullRow)
        });
      } catch (insErr) {
        const msg = String(insErr?.message || '');
        if (/schema cache|column|does not exist|could not find|foreign key/i.test(msg)) {
          inserted = await sbRequest('instant_orders', {
            method: 'POST',
            body: JSON.stringify(baseRow)
          });
        } else {
          throw insErr;
        }
      }
      return Array.isArray(inserted) && inserted[0] ? inserted[0] : fullRow;
    } catch (e) {
      console.warn('[ARCHIVE CANCELLED BOOKING WARN]', cleanId, e?.message || e);
      return null;
    }
  }

  async function markBookingSyncStatus({ eventId = '', bookingId = '', status = 'cancelled' } = {}) {
    const cleanEventId = String(eventId || '').trim();
    const cleanBookingId = String(bookingId || '').trim().replace(/^#/, '');
    if (!cleanEventId && !cleanBookingId) return;
    const nowIso = new Date().toISOString();
    try {
      if (cleanEventId) {
        await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(cleanEventId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status, updated_at: nowIso })
        });
      } else if (cleanBookingId) {
        await sbRequest(`booking_calendar_sync?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.active`, {
          method: 'PATCH',
          body: JSON.stringify({ status, updated_at: nowIso })
        });
      }
    } catch {}
  }

  async function syncBookingAuditToSyncTable(bk) {
    if (!bk || !bk.id) return;
    const evId = String(bk.id).trim();
    const nowIso = new Date().toISOString();
    const isOnlyAdminFollow = Boolean(bk.claimedByAdmin === true || bk.claimedByAdmin === 'true');
    const rawDrvId = isOnlyAdminFollow ? '' : String(bk.assignedDriverId || bk.claimedBy?.id || '').trim();
    const logs = Array.isArray(bk.dispatchLogs) ? bk.dispatchLogs : [];
    const patchBody = {
      dispatch_logs: logs,
      claimed_by_profile_id: rawDrvId || null,
      claimed_by_name: isOnlyAdminFollow ? null : (String(bk.assignedDriverName || bk.claimedBy?.name || '').trim() || null),
      claimed_by_phone: isOnlyAdminFollow ? null : (String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim() || null),
      claimed_by_plate: isOnlyAdminFollow ? null : (String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim() || null),
      claimed_at: isOnlyAdminFollow ? null : (bk.assignedAtIso || bk.claimedAtIso || null),
      assigned_by_admin: Boolean(bk.assignedByAdmin && !isOnlyAdminFollow),
      shipped_by: String(bk.shippedByName || '').trim() || null,
      shipped_at: bk.shippedAtIso || null,
      updated_at: nowIso
    };
    try {
      await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patchBody)
      });
    } catch {}
  }

  async function syncManuallyDeletedCalendarBookings(allCalendarBookings, daysAhead = 4, options = {}) {
    if (!googleApi || !process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
      return [];
    }
    const list = Array.isArray(allCalendarBookings) ? allCalendarBookings : [];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const allowTestArchiveOnProd = Boolean(ALLOW_TEST_TO_PROD || options.profileIsTest);

    let activeSyncRows = [];
    try {
      const fetched = await sbRequest(
        'booking_calendar_sync?status=eq.active&order=created_at.desc&limit=200'
      );
      activeSyncRows = Array.isArray(fetched) ? fetched : [];
    } catch (err) {
      console.warn('[BOOKING_SYNC READ ERR]', err?.message || err);
      return [];
    }

    // 只清理非 active 且 14 日前嘅舊紀錄，或出發時間已過 14 日嘅過期紀錄（避免誤刪提早 14+ 日預約嘅未來單！）
    if (!IS_TEST_SITE) {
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

    // 將日曆入面現有未入備份表嘅預約單 await 寫入去（避免 Serverless 結束時被中斷，並支援缺失欄位自動降級）
    const activeSyncIdSet = new Set(activeSyncRows.map((r) => String(r.calendar_event_id || '').trim()).filter(Boolean));
    const backfillCandidates = list.filter((bk) => {
      if (!bk || !bk.id || !bk.bookingId || isBookingCompletedOrContacted(bk) || isBookingCancelled(bk) || activeSyncIdSet.has(String(bk.id))) return false;
      const bkIsTest = Boolean(bk.isTestOrder || isTestOrderEntity(bk));
      const bkRoute = String(bk.testRoute || '').trim().toLowerCase();
      if (IS_TEST_SITE) return bkIsTest && bkRoute !== 'prod';
      return !bkIsTest || allowTestArchiveOnProd;
    });

    const mapBackfillBase = (bk) => ({
      calendar_event_id: String(bk.id).trim(),
      booking_id: String(bk.bookingId).trim().replace(/^#/, ''),
      status: 'active',
      date: String(bk.date || '').trim(),
      time: String(bk.time || '').trim(),
      start_iso: bk.startIso || null,
      pickup: String(bk.pickup || bk.summary || '').trim(),
      dropoff: String(bk.dropoff || (bk.isManualCalendarBooking ? '日曆手動單' : '')).trim(),
      stopovers: Array.isArray(bk.stopovers) ? bk.stopovers : [],
      car_type: String(bk.carType || '的士').trim(),
      fare_mode: String(bk.fareMode || '正價').trim(),
      estimated_fare: Number(bk.estimatedFare) || 0,
      tunnel_note: String(bk.tunnelNote || '無').trim(),
      passengers: String(bk.passengers || '1 人').trim(),
      luggages: String(bk.luggages || '0 件').trim(),
      remarks: String(bk.remarks || '').trim(),
      customer_name: String(bk.customerName || (bk.isManualCalendarBooking ? '' : '客人')).trim(),
      customer_phone: String(bk.customerPhone || bk.phone || '').trim(),
      customer_message: String(bk.isManualCalendarBooking ? (bk.manualDescription || '') : (bk.customerMessage || '')).trim(),
      is_staff_order: Boolean(bk.isStaffOrder),
      staff_name: bk.isStaffOrder ? String(bk.staffName || '管理員').trim() : (bk.isManualCalendarBooking && bk.calendarCreatorName ? String(bk.calendarCreatorName).trim() : null),
      discord_message_id: bk.discordMessageId || null,
      telegram_message_id: bk.telegramMessageId || null,
      updated_at: nowIso
    });

    const toBackfill = backfillCandidates.map((bk) => ({
      ...mapBackfillBase(bk),
      dispatch_logs: Array.isArray(bk.dispatchLogs) ? bk.dispatchLogs : [],
      claimed_by_profile_id: bk.claimedByAdmin ? null : (String(bk.assignedDriverId || bk.claimedBy?.id || '').trim() || null),
      claimed_by_name: bk.claimedByAdmin ? null : (String(bk.assignedDriverName || bk.claimedBy?.name || '').trim() || null),
      claimed_by_phone: bk.claimedByAdmin ? null : (String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim() || null),
      claimed_by_plate: bk.claimedByAdmin ? null : (String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim() || null),
      claimed_at: bk.claimedByAdmin ? null : (bk.assignedAtIso || bk.claimedAtIso || null),
      assigned_by_admin: Boolean(bk.assignedByAdmin && !bk.claimedByAdmin),
      shipped_by: String(bk.shippedByName || '').trim() || null,
      shipped_at: bk.shippedAtIso || null
    }));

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
              body: JSON.stringify(backfillCandidates.map(mapBackfillBase))
            });
          } catch (bfErr2) {
            console.warn('[BOOKING_SYNC BACKFILL FALLBACK ERR]', bfErr2?.message || bfErr2);
          }
        } else {
          console.warn('[BOOKING_SYNC BACKFILL ERR]', msg);
        }
      }
    }

    if (activeSyncRows.length === 0) return [];

    const calMap = new Map(list.map((bk) => [String(bk.id || '').trim(), bk]));
    let calendar = null;
    const newlyArchivedRows = [];

    for (const syncRow of activeSyncRows) {
      const evId = String(syncRow.calendar_event_id || '').trim();
      const bkId = String(syncRow.booking_id || '').trim().replace(/^#/, '');
      if (!evId || !bkId) continue;
      const rowIsTestSync = isTestSyncRow(syncRow);
      if (IS_TEST_SITE && !rowIsTestSync) continue;
      if (!IS_TEST_SITE && rowIsTestSync && !allowTestArchiveOnProd) continue;

      const existingBk = calMap.get(evId);
      if (existingBk) {
        if (isBookingCompletedOrContacted(existingBk)) {
          await markBookingSyncStatus({ eventId: evId, status: 'completed' });
        } else if (isBookingCancelled(existingBk)) {
          await markBookingSyncStatus({ eventId: evId, status: 'cancelled' });
        } else {
          // 若日曆後來回寫咗新嘅 discordMessageId / telegramMessageId 或改咗單內容，即時同步到備份表
          const nextDc = String(existingBk.discordMessageId || '').trim();
          const nextTg = String(existingBk.telegramMessageId || '').trim();
          const curDc = String(syncRow.discord_message_id || '').trim();
          const curTg = String(syncRow.telegram_message_id || '').trim();
          const nextPickup = String(existingBk.pickup || existingBk.summary || '').trim();
          const nextDropoff = String(existingBk.dropoff || (existingBk.isManualCalendarBooking ? '日曆手動單' : '')).trim();
          const filterOutEditLogs = (arr) => (Array.isArray(arr) ? arr : []).filter((entry) => {
            if (!entry) return false;
            const k = String(entry.kind || '').trim().toLowerCase();
            const t = String(entry.text || entry.note || '').trim();
            return k !== 'edit' && k !== 'edited' && !/^已修改/.test(t);
          });
          const calLogs = filterOutEditLogs(existingBk.dispatchLogs);
          const dbLogs = filterOutEditLogs(syncRow.dispatch_logs);
          const mergedLogs = mergeBookingDispatchLogLists(dbLogs, calLogs);
          if (mergedLogs.length > 0) {
            existingBk.dispatchLogs = mergedLogs;
            existingBk.reassignmentLogs = mergedLogs;
          }
          const isOnlyAdminFollow = Boolean(existingBk.claimedByAdmin === true || existingBk.claimedByAdmin === 'true');
          const nextClaimedName = isOnlyAdminFollow ? '' : String(existingBk.assignedDriverName || existingBk.claimedBy?.name || '').trim();
          const nextShippedBy = String(existingBk.shippedByName || '').trim();
          const needSyncPatch =
            (nextDc && nextDc !== curDc) ||
            (nextTg && nextTg !== curTg) ||
            (nextPickup && nextPickup !== String(syncRow.pickup || '').trim()) ||
            (String(existingBk.date || '').trim() !== String(syncRow.date || '').trim()) ||
            (String(existingBk.time || '').trim() !== String(syncRow.time || '').trim()) ||
            (mergedLogs.length !== dbLogs.length) ||
            (nextClaimedName !== String(syncRow.claimed_by_name || '').trim()) ||
            (nextShippedBy !== String(syncRow.shipped_by || '').trim());
          if (needSyncPatch) {
            const basePatchSync = {
              date: String(existingBk.date || '').trim(),
              time: String(existingBk.time || '').trim(),
              start_iso: existingBk.startIso || syncRow.start_iso || null,
              pickup: nextPickup || syncRow.pickup || '',
              dropoff: nextDropoff || syncRow.dropoff || '',
              remarks: String(existingBk.remarks || '').trim(),
              estimated_fare: Number(existingBk.estimatedFare) || 0,
              discord_message_id: nextDc || curDc || null,
              telegram_message_id: nextTg || curTg || null,
              updated_at: nowIso
            };
            const fullPatchSync = {
              ...basePatchSync,
              dispatch_logs: mergedLogs,
              claimed_by_profile_id: isOnlyAdminFollow ? null : (String(existingBk.assignedDriverId || existingBk.claimedBy?.id || '').trim() || null),
              claimed_by_name: nextClaimedName || null,
              claimed_by_phone: isOnlyAdminFollow ? null : (String(existingBk.assignedDriverPhone || existingBk.claimedBy?.phone || '').trim() || null),
              claimed_by_plate: isOnlyAdminFollow ? null : (String(existingBk.assignedDriverPlate || existingBk.claimedBy?.plate || '').trim() || null),
              claimed_at: isOnlyAdminFollow ? null : (existingBk.assignedAtIso || existingBk.claimedAtIso || null),
              assigned_by_admin: Boolean(existingBk.assignedByAdmin && !isOnlyAdminFollow),
              shipped_by: nextShippedBy || null,
              shipped_at: existingBk.shippedAtIso || null
            };
            try {
              await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
                method: 'PATCH',
                body: JSON.stringify(fullPatchSync)
              });
            } catch (pErr) {
              if (/schema cache|column|does not exist|could not find|foreign key|invalid input syntax/i.test(String(pErr?.message || ''))) {
                await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
                  method: 'PATCH',
                  body: JSON.stringify(basePatchSync)
                }).catch(() => {});
              }
            }
          }
        }
        continue;
      }

      // 超過目前讀取窗口（例如 4 日後）嘅遠期單交由 5 分鐘排程檢查，避免每次輪詢重覆查 events.get
      const windowEndMs = nowMs + Math.max(1, Number(daysAhead) || 4) * 24 * 60 * 60 * 1000;
      const syncStartMs = syncRow.start_iso ? Date.parse(syncRow.start_iso) : NaN;
      if (Number.isFinite(syncStartMs) && syncStartMs > windowEndMs) {
        continue;
      }

      const createdMs = syncRow.created_at ? Date.parse(syncRow.created_at) : 0;

      // 用 events.get 直接向 Google Calendar 二次確認係咪真係被刪除（404 / 410 / status=cancelled）
      let confirmedDeleted = false;
      try {
        if (!calendar) calendar = getCalendarClientSafe();
        const evRes = await calendar.events.get({
          calendarId: process.env.GOOGLE_CALENDAR_ID,
          eventId: evId
        });
        const evData = evRes?.data;
        if (!evData || evData.status === 'cancelled') {
          confirmedDeleted = true;
        } else {
          const priv = (evData.extendedProperties && evData.extendedProperties.private) || {};
          const ds = String(priv.dispatchStatus || '').trim().toLowerCase();
          if (ds === 'completed' || ds === 'contacted' || Boolean(priv.contactedAt || priv.completedAt)) {
            await markBookingSyncStatus({ eventId: evId, status: 'completed' });
          }
          continue;
        }
      } catch (getErr) {
        const code = Number(getErr?.code || getErr?.status || getErr?.response?.status || 0);
        if (code === 404 || code === 410) {
          // 若 404 發生於剛建立 5 秒內，先跳過以防 Google Calendar 寫入延遲
          if (Number.isFinite(createdMs) && createdMs > 0 && nowMs - createdMs < 5000) {
            continue;
          }
          confirmedDeleted = true;
        } else {
          console.warn('[BOOKING_SYNC GET EVENT ERR]', { evId, bkId, code, msg: getErr?.message });
          continue;
        }
      }

      if (!confirmedDeleted) continue;

      // 原子條件更新：確保同一張被刪預約單只會被處理一次（避免多部手機同時輪詢撞車）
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

      const isManualRow = String(syncRow.dropoff || '').trim() === '日曆手動單';
      const bkObj = {
        bookingId: bkId,
        createdAtIso: syncRow.created_at || null,
        isManualCalendarBooking: isManualRow,
        summary: isManualRow ? (syncRow.pickup || '') : '',
        manualDescription: isManualRow ? (syncRow.customer_message || '') : '',
        date: syncRow.date || '',
        time: syncRow.time || '',
        pickup: syncRow.pickup || '',
        dropoff: syncRow.dropoff || '',
        stopovers: Array.isArray(syncRow.stopovers) ? syncRow.stopovers : [],
        carType: syncRow.car_type || '的士',
        fareMode: syncRow.fare_mode || '正價',
        customerMessage: syncRow.customer_message || '',
        estimatedFare: syncRow.estimated_fare || 0,
        tunnelNote: syncRow.tunnel_note || '無',
        passengers: syncRow.passengers || '1 人',
        luggages: syncRow.luggages || '0 件',
        remarks: syncRow.remarks || '',
        customerName: syncRow.customer_name || (isManualRow ? '' : '客人'),
        customerPhone: syncRow.customer_phone || '',
        isStaffOrder: Boolean(syncRow.is_staff_order),
        staffName: syncRow.staff_name || '',
        dispatchLogs: Array.isArray(syncRow.dispatch_logs) ? syncRow.dispatch_logs : [],
        assignedDriverId: syncRow.claimed_by_profile_id || '',
        assignedDriverName: syncRow.claimed_by_name || '',
        assignedDriverPhone: syncRow.claimed_by_phone || '',
        assignedDriverPlate: syncRow.claimed_by_plate || '',
        assignedAtIso: syncRow.claimed_at || null,
        assignedByAdmin: Boolean(syncRow.assigned_by_admin),
        shippedByName: syncRow.shipped_by || '',
        shippedAtIso: syncRow.shipped_at || null
      };

      const archived = await archiveCancelledBookingToSupabase(bkObj, '日曆手動刪除', nowIso);
      if (!archived) {
        await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'active', updated_at: nowIso })
        }).catch(() => {});
        console.warn('[CALENDAR MANUAL DELETE ARCHIVE FAILED - ROLLED BACK]', { bookingId: bkId, eventId: evId });
        continue;
      }
      await cleanupExternalMessagesOnCancel(
        {
          discord_message_id: syncRow.discord_message_id,
          telegram_message_id: syncRow.telegram_message_id,
          whatsapp_message_id: syncRow.whatsapp_message_id,
          remarks: syncRow.remarks,
          pickup: syncRow.pickup
        },
        'booking',
        { isTest: isTestSyncRow(syncRow), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }
      );

      const wasSyncInProg = Boolean(
        String(syncRow.claimed_by_profile_id || syncRow.claimed_by_name || syncRow.shipped_by || '').trim() ||
        syncRow.assigned_by_admin
      );
      if (wasSyncInProg) {
        await broadcastNewOrderPush(bkObj, {
          orderType: 'booking',
          isTest: isTestSyncRow(syncRow),
          isCancelled: true
        }).catch(() => {});
      }
      newlyArchivedRows.push(archived);
      console.log('[CALENDAR MANUAL DELETE SYNCED]', { bookingId: bkId, eventId: evId });
    }

    return newlyArchivedRows;
  }

  async function findCancelledBookingFallbackFromSupabase(bookingId) {
    const cleanId = String(bookingId || '').trim().replace(/^#/, '');
    if (!cleanId) return null;
    try {
      const rows = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&order=created_at.desc&limit=1`
      );
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      const st = String(row.status || '').trim().toLowerCase();
      if (st !== 'cancelled' && st !== 'canceled' && st !== 'cancelled_by_customer') return null;
      return {
        id: row.id,
        bookingId: row.booking_id,
        isBookingOrder: true,
        orderType: 'booking',
        status: 'cancelled',
        dispatchStatus: 'cancelled',
        cancelledAt: row.cancelled_at ? formatTimeHK(row.cancelled_at) : null,
        cancelledAtIso: row.cancelled_at || null,
        cancelledBy: row.cancelled_by || '客人自行取消'
      };
    } catch {
      return null;
    }
  }

  function stripReassignmentTag(remarksText) {
    return String(remarksText || '')
      .replace(/\s*\n?\[(?:已改派|改派|已指派)[：:][^\]]*\]/g, '')
      .trim();
  }

  function formatAssignLineText(prefixLabel, actorName, targetName) {
    return targetName ? `${prefixLabel} · ${actorName} → ${targetName}` : `${prefixLabel} · ${actorName}`;
  }

  const LOG_STAGE_RANK = {
    follow: 1,
    claim: 1,
    edit: 2,
    assign: 2,
    reassign: 2,
    release: 2,
    shipped: 3,
    complete: 4,
    cancel: 5
  };

  function parseTimestampSafeMs(rawVal) {
    if (!rawVal) return NaN;
    if (typeof rawVal === 'number') {
      return Number.isFinite(rawVal) ? (rawVal > 1e12 ? rawVal : rawVal * 1000) : NaN;
    }
    const str = String(rawVal).trim();
    if (!str) return NaN;
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
    const normalized = !hasTz && /^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(str)
      ? `${str.replace(' ', 'T')}+08:00`
      : str;
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? NaN : ms;
  }

  function inferLogKind(kind, text) {
    const k = String(kind || '').trim().toLowerCase();
    if (k === 'follow' || k === 'followed') return 'follow';
    if (k === 'claim' || k === 'claimed') return 'claim';
    if (k === 'release' || k === 'released') return 'release';
    if (k === 'reassign' || k === 'reassigned') return 'reassign';
    if (k === 'assign' || k === 'assigned') return 'assign';
    if (k === 'shipped' || k === 'ship') return 'shipped';
    if (k === 'complete' || k === 'completed') return 'complete';
    if (k === 'cancel' || k === 'cancelled') return 'cancel';
    if (k === 'edit' || k === 'edited' || /^已修改/.test(text)) return 'edit';
    if (/^已接手跟進/.test(text)) return 'follow';
    if (/^已接單/.test(text)) return 'claim';
    if (/^已放出/.test(text)) return 'release';
    if (/^已改派/.test(text)) return 'reassign';
    if (/^已指派/.test(text)) return 'assign';
    if (/^已出貨/.test(text)) return 'shipped';
    if (/^已完成/.test(text)) return 'complete';
    if (/^已取消/.test(text)) return 'cancel';
    return 'reassign';
  }

  function parseReassignmentLogsFromRow(row) {
    if (!row || typeof row !== 'object') return [];

    const logs = [];
    const pushLog = (item) => {
      if (!item || !item.text) return;
      const ms = parseTimestampSafeMs(item.at);
      const sortMs = Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
      const rank = LOG_STAGE_RANK[item.kind] ?? 99;
      const isDuplicate = logs.some((x) => {
        if (x.text !== item.text) return false;
        if (x._sortMs === Number.MAX_SAFE_INTEGER || sortMs === Number.MAX_SAFE_INTEGER) {
          return String(x.timeLabel || '') === String(item.timeLabel || '');
        }
        return Math.abs(x._sortMs - sortMs) <= 15000 && x._rank === rank;
      });
      if (!isDuplicate) {
        logs.push({
          ...item,
          _sortMs: sortMs,
          _rank: rank
        });
      }
    };

    if (Array.isArray(row.reassignment_logs)) {
      row.reassignment_logs.forEach((entry) => {
        if (!entry) return;
        if (typeof entry === 'string') {
          const cleanText = entry.trim();
          const kind = inferLogKind('', cleanText);
          const at = kind === 'complete'
            ? (row.completed_at || null)
            : (kind === 'shipped' ? (row.shipped_at || row.matched_at || null) : (row.reassigned_at || row.claimed_at || null));
          pushLog({
            kind,
            text: cleanText,
            at,
            timeLabel: at ? formatTimeHK(at) : ''
          });
        } else if (typeof entry === 'object') {
          const rawText = String(
            entry.text ||
            entry.note ||
            (entry.by && entry.to ? formatAssignLineText(entry.kind === 'assign' ? '已指派' : '已改派', entry.by, entry.to) : '') ||
            (entry.by ? `${entry.by}` : '')
          ).trim();
          const kind = inferLogKind(entry.kind, rawText);
          const at = entry.at || (
            kind === 'complete' ? (entry.completed_at || row.completed_at || null) :
            kind === 'shipped' ? (entry.shipped_at || row.shipped_at || row.matched_at || null) :
            (entry.reassigned_at || null)
          );
          let text = rawText;
          if (kind === 'claim' && !/^已接單/.test(text) && (entry.by || entry.to)) {
            text = `已接單 · ${entry.by || entry.to}`;
          } else if (kind === 'release' && !/^已放出/.test(text) && entry.by) {
            text = entry.from ? `已放出 · ${entry.by}（${entry.from}）` : `已放出 · ${entry.by}`;
          } else if (kind === 'shipped' && !/^已出貨/.test(text) && entry.by) {
            text = `已出貨 · ${entry.by}`;
          } else if (kind === 'complete' && !/^已完成/.test(text) && entry.by) {
            text = `已完成 · ${entry.by}`;
          }
          pushLog({
            kind,
            by: entry.by || null,
            from: entry.from || null,
            to: entry.to || null,
            at,
            timeLabel: entry.timeLabel || (at ? formatTimeHK(at) : ''),
            text
          });
        }
      });
    }

    if (logs.length === 0) {
      const statusBucket = normalizeOrderStatusBucket(row.status);
      const rawNote = String(row.reassignment_note || '').trim();
      const byVal = String(row.reassigned_by || row.assigned_by_name || '').trim();
      const fromVal = String(row.reassigned_from || row.previous_claimed_by_name || '').trim();
      const toVal = String(row.reassigned_to || row.claimed_by_name || '').trim();
      const atVal = row.reassigned_at || row.claimed_at || null;

      if (rawNote && statusBucket !== 'open') {
        const m = rawNote.match(/^(已指派|已改派|改派|已接單|已放出|已出貨|已完成)\s*[·：:]\s*(.+)$/);
        const kind = inferLogKind('', m ? m[1] : rawNote);
        const prefix =
          kind === 'assign' ? '已指派' :
          kind === 'claim' ? '已接單' :
          kind === 'release' ? '已放出' :
          kind === 'shipped' ? '已出貨' :
          kind === 'complete' ? '已完成' : '已改派';
        const restPart = m ? m[2].trim() : rawNote;
        pushLog({
          kind,
          by: byVal || null,
          from: fromVal || null,
          to: toVal || null,
          at: atVal,
          timeLabel: atVal ? formatTimeHK(atVal) : '',
          text: m ? `${prefix} · ${restPart}` : rawNote
        });
      } else if (row.claimed_by_name && row.claimed_at && statusBucket !== 'open') {
        if (row.assigned_by_admin && byVal) {
          pushLog({
            kind: 'assign',
            by: byVal,
            from: fromVal || null,
            to: row.claimed_by_name,
            at: atVal,
            timeLabel: atVal ? formatTimeHK(atVal) : '',
            text: formatAssignLineText('已指派', byVal, row.claimed_by_name)
          });
        } else {
          const isDriverMatched = Boolean(row.matched_at) && !row.assigned_by_admin;
          pushLog({
            kind: 'claim',
            by: row.claimed_by_name,
            from: null,
            to: row.claimed_by_name,
            at: row.claimed_at,
            timeLabel: formatTimeHK(row.claimed_at),
            text: isDriverMatched
              ? `已接單 · ${row.claimed_by_name}（司機接單）`
              : `已接單 · ${row.claimed_by_name}`
          });
        }
      }
    }

    const shippedAtVal = row.shipped_at || null;
    if (shippedAtVal || row.shipped_by) {
      const shipActor = String(row.shipped_by || '管理員').trim();
      pushLog({
        kind: 'shipped',
        by: shipActor,
        from: null,
        to: row.claimed_by_name || null,
        at: shippedAtVal,
        timeLabel: shippedAtVal ? formatTimeHK(shippedAtVal) : '',
        text: `已出貨 · ${shipActor}`
      });
    }

    if (statusBucketMatchesCompleted(row) && (row.completed_at || row.completed_by) && !logs.some((l) => l.kind === 'complete')) {
      const doneActor = String(row.completed_by || row.claimed_by_name || '已完成').trim();
      const doneAt = row.completed_at || null;
      const doneText = `已完成 · ${doneActor}`;
      pushLog({
        kind: 'complete',
        by: doneActor,
        from: null,
        to: null,
        at: doneAt,
        timeLabel: doneAt ? formatTimeHK(doneAt) : '',
        text: doneText
      });
    }

    return logs
      .sort((a, b) => {
        if (a._sortMs !== b._sortMs) return a._sortMs - b._sortMs;
        return a._rank - b._rank;
      })
      .map(({ _sortMs, _rank, ...rest }) => rest);
  }

  function statusBucketMatchesCompleted(row) {
    return normalizeOrderStatusBucket(row?.status) === 'completed';
  }

  function parseReassignmentInfoFromRow(row) {
    const logs = parseReassignmentLogsFromRow(row);
    const assignLogs = logs.filter((l) => l && ['assign', 'reassign', 'claim', 'follow', 'release'].includes(String(l.kind || '').toLowerCase()));
    const latest = assignLogs.length > 0 ? assignLogs[assignLogs.length - 1] : null;
    if (!latest) {
      return {
        reassignedBy: null,
        reassignedFrom: null,
        reassignedTo: null,
        reassignedAt: null,
        reassignmentNote: null,
        reassignmentLogs: logs
      };
    }

    return {
      reassignedBy: latest.by || null,
      reassignedFrom: latest.from || null,
      reassignedTo: latest.to || row?.claimed_by_name || null,
      reassignedAt: latest.at || row?.reassigned_at || null,
      reassignmentNote: latest.text,
      reassignmentLogs: logs
    };
  }

  function isUuid(val) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      String(val || '').trim()
    );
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
      if (/^\d{4}$/.test(digits)) {
        return digits;
      }
    }
    return '';
  }

  function buildProfileFilter(idVal, loginCodeVal) {
    const cleanId = String(idVal || '').trim();
    const cleanCode = String(loginCodeVal || '').trim();
    if (isUuid(cleanId)) {
      return `id=eq.${encodeURIComponent(cleanId)}`;
    }
    if (cleanCode) {
      return `login_code=ilike.${encodeURIComponent(cleanCode)}`;
    }
    return '';
  }

  function formatFriendlyDbError(err, fallbackMsg) {
    const raw = String(err?.message || '');
    if (err?.code === '23505' || /duplicate key|unique constraint/i.test(raw)) {
      if (/phone/i.test(raw)) return '此電話號碼已登記，請使用其他號碼';
      if (/login_code/i.test(raw)) return '此登入編號已存在，請更改編號';
      return '資料重覆，請檢查登入編號或電話';
    }
    return raw || fallbackMsg || '伺服器錯誤';
  }

  async function verifyAdminUser(adminId) {
    if (!adminId || !isUuid(adminId)) {
      return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    }
    const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(String(adminId).trim())}&limit=1`);
    const adminUser = Array.isArray(rows) ? rows[0] : null;
    if (!adminUser || adminUser.role !== 'admin' || !adminUser.is_active) {
      return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    }
    return { ok: true, adminUser };
  }

  async function hasDuplicateAdminPin(pin4, excludeId = '', excludeLoginCode = '') {
    const cleanPin = normalizeDigits(pin4).slice(0, 4);
    if (!/^\d{4}$/.test(cleanPin)) return false;
    const exId = String(excludeId || '').trim().toLowerCase();
    const exCode = String(excludeLoginCode || '').trim().toLowerCase();
    const adminRows = await sbRequest('profiles?role=eq.admin&limit=300').catch(() => []);
    const list = Array.isArray(adminRows) ? adminRows : [];
    return list.some((p) => {
      if (!p) return false;
      const pId = String(p.id || '').trim().toLowerCase();
      const pCode = String(p.login_code || '').trim().toLowerCase();
      if (exId && pId && pId === exId) return false;
      if (exCode && pCode && pCode === exCode) return false;
      return extractFourDigitPin(p) === cleanPin;
    });
  }

  async function resolveShippedActor(adminAuth, body = {}) {
    const explicitId = String(
      body.shippedByUserId || body.shippedById || body.operatorId || body.actorId || ''
    ).trim();

    if (explicitId && isUuid(explicitId)) {
      const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(explicitId)}&limit=1`).catch(() => []);
      const prof = Array.isArray(rows) ? rows[0] : null;
      if (prof && (prof.display_name || prof.login_code)) {
        return {
          name: String(prof.display_name || prof.login_code).trim(),
          phone: String(prof.phone || '').trim()
        };
      }
    }

    const adminUser = adminAuth?.adminUser;
    if (adminUser && (adminUser.display_name || adminUser.login_code)) {
      return {
        name: String(adminUser.display_name || adminUser.login_code).trim(),
        phone: String(adminUser.phone || '').trim()
      };
    }

    const explicitName = String(
      body.shippedByName || body.shippedBy || body.operatorName || body.actorName || ''
    ).trim();
    const explicitPhone = String(
      body.shippedByPhone || body.shipped_by_phone || body.adminPhone || body.dispatcherPhone || ''
    ).trim();
    if (explicitName) {
      return {
        name: explicitName,
        phone: explicitPhone
      };
    }

    if (adminAuth && adminAuth.ok) {
      return {
        name: String(adminAuth.adminUser?.display_name || adminAuth.adminUser?.login_code || '管理員').trim(),
        phone: String(adminAuth.adminUser?.phone || explicitPhone || '').trim()
      };
    }

    return {
      name: '管理員',
      phone: explicitPhone
    };
  }

  async function authorizeAdminAction(body) {
    const providedPin = String(body?.pin || body?.adminPin || '').trim();
    if (providedPin && providedPin === driverAdminPin) {
      return { ok: true };
    }
    if (body?.adminId) {
      return await verifyAdminUser(body.adminId);
    }
    return {
      ok: false,
      status: 403,
      error: '請先輸入正確嘅管理密碼或以管理員身份驗證'
    };
  }

  async function handleSavePushSubscription(body) {
    const userId = String(body.userId || '').trim();
    const sub = body.subscription || {};
    const endpoint = String(sub.endpoint || '').trim();
    const p256dh = String(sub.keys?.p256dh || '').trim();
    const auth = String(sub.keys?.auth || '').trim();

    if (!userId || !isUuid(userId) || !endpoint || !p256dh || !auth) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '缺少必要嘅推送訂閱資料' })
      };
    }

    const savedRows = await sbRequest('push_subscriptions?on_conflict=endpoint', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify([
        {
          user_id: userId,
          endpoint,
          p256dh,
          auth,
          updated_at: new Date().toISOString()
        }
      ])
    });

    // 自動清走同一帳號嘅舊推播訂閱，只保留最新 1 條（避免 iOS 重裝主畫面圖示後重複響聲）
    await sbRequest(
      `push_subscriptions?user_id=eq.${encodeURIComponent(userId)}&endpoint=neq.${encodeURIComponent(endpoint)}`,
      { method: 'DELETE' }
    ).catch(() => {});

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ success: true, count: Array.isArray(savedRows) ? savedRows.length : 0 })
    };
  }

  async function handleSaveFcmToken(body) {
    const userId = String(body.userId || '').trim();
    const token = String(body.token || body.fcmToken || '').trim();
    const platform = String(body.platform || 'android').trim().toLowerCase() || 'android';

    if (!userId || !isUuid(userId) || !token) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '缺少必要嘅 FCM Token 或 userId' })
      };
    }

    const savedRows = await sbRequest('fcm_tokens?on_conflict=token', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify([
        {
          user_id: userId,
          token,
          platform,
          updated_at: new Date().toISOString()
        }
      ])
    });

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ success: true, count: Array.isArray(savedRows) ? savedRows.length : 0 })
    };
  }

  async function resolveFirebaseServiceAccountRaw() {
    if (process.env.FIREBASE_SERVICE_ACCOUNT && String(process.env.FIREBASE_SERVICE_ACCOUNT).trim()) {
      return String(process.env.FIREBASE_SERVICE_ACCOUNT).trim();
    }
    const nowMs = Date.now();
    const ttlMs = cachedFirebaseSaRaw ? 10 * 60 * 1000 : 60 * 1000;
    if (cachedFirebaseSaRaw !== undefined && nowMs - cachedFirebaseSaFetchedAtMs < ttlMs) {
      return cachedFirebaseSaRaw;
    }
    try {
      const rows = await sbRequest(
        'app_secrets?key=eq.FIREBASE_SERVICE_ACCOUNT&select=value&limit=1'
      );
      const val = Array.isArray(rows) && rows[0] && rows[0].value
        ? String(rows[0].value).trim()
        : '';
      cachedFirebaseSaRaw = val || null;
      cachedFirebaseSaFetchedAtMs = nowMs;
      return cachedFirebaseSaRaw;
    } catch (e) {
      cachedFirebaseSaRaw = null;
      cachedFirebaseSaFetchedAtMs = nowMs;
      return null;
    }
  }

  async function getFcmAuthContext() {
    const rawSa = await resolveFirebaseServiceAccountRaw();
    if (!rawSa) return null;
    try {
      const credentials = parseServiceAccountJson(rawSa);
      if (!credentials || !credentials.project_id || !credentials.private_key) return null;
      const accessToken = await getGoogleOAuthTokenNative(
        credentials,
        'https://www.googleapis.com/auth/firebase.messaging'
      );
      if (!accessToken) return null;
      return { projectId: credentials.project_id, accessToken };
    } catch (e) {
      console.warn('[FCM AUTH ERR]', e?.message || e);
      return null;
    }
  }

  async function sendFcmDataPushToUsers(eligibleUserIds, dataPayload, ttlSeconds = 1800) {
    if (!eligibleUserIds || eligibleUserIds.size === 0) {
      return { sentCount: 0, failedCount: 0, expiredCount: 0 };
    }
    const fcmCtx = await getFcmAuthContext();
    if (!fcmCtx) return { sentCount: 0, failedCount: 0, expiredCount: 0 };

    const tokenRows = await sbRequest('fcm_tokens?select=id,user_id,token&limit=500').catch(() => []);
    const targetTokens = (Array.isArray(tokenRows) ? tokenRows : []).filter((r) =>
      r && r.token && eligibleUserIds.has(String(r.user_id))
    );
    if (targetTokens.length === 0) {
      return { sentCount: 0, failedCount: 0, expiredCount: 0 };
    }

    const endpointUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcmCtx.projectId)}/messages:send`;
    const stringData = {};
    Object.entries(dataPayload || {}).forEach(([k, v]) => {
      stringData[String(k)] = v === undefined || v === null ? '' : String(v);
    });

    let sentCount = 0;
    let failedCount = 0;
    const expiredTokens = [];

    await Promise.all(
      targetTokens.map(async (row) => {
        try {
          const res = await fetch(endpointUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${fcmCtx.accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              message: {
                token: row.token,
                android: {
                  priority: 'HIGH',
                  ttl: `${Math.max(60, Number(ttlSeconds) || 1800)}s`
                },
                data: stringData
              }
            })
          });
          if (res.ok) {
            sentCount += 1;
          } else {
            failedCount += 1;
            const errBody = await res.text().catch(() => '');
            if (res.status === 404 || /UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/i.test(errBody)) {
              expiredTokens.push(row.token);
            }
          }
        } catch (err) {
          failedCount += 1;
          console.warn('[FCM SEND FAIL]', err?.message || err);
        }
      })
    );

    if (expiredTokens.length > 0) {
      const uniqueExpired = [...new Set(expiredTokens)];
      await Promise.all(
        uniqueExpired.map((tk) =>
          sbRequest(`fcm_tokens?token=eq.${encodeURIComponent(tk)}`, {
            method: 'DELETE'
          }).catch(() => {})
        )
      );
    }

    return { sentCount, failedCount, expiredCount: expiredTokens.length };
  }

  async function broadcastNewOrderPush(order, options = {}) {
    const hasWebPush = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
    const firebaseSaRaw = googleApi ? await resolveFirebaseServiceAccountRaw() : null;
    const hasFcm = Boolean(googleApi && firebaseSaRaw);
    if ((!hasWebPush && !hasFcm) || !order) {
      return { sentCount: 0, failedCount: 0, skipped: 'missing_config' };
    }

    const bookingId = order.bookingId || order.booking_id || '新訂單';
    const orderType = String(
      options.orderType ||
      order.orderType ||
      (order.isBookingOrder ? 'booking' : 'instant')
    ).trim().toLowerCase();
    const isBooking = orderType === 'booking';
    const isModified = Boolean(options.isModified || order.isModified);
    const modifiedSummary = String(options.modifiedSummary || order.modifiedSummary || '').trim();
    const isReleased = Boolean(options.isReleased || order.isReleased);
    const isConvertedFromInstant = Boolean(options.isConvertedFromInstant || order.isConvertedFromInstant);
    const isReminder30 = Boolean(options.isReminder30 || order.isReminder30);
    const isReminder30Repeat = Boolean(options.reminder30Repeat || order.reminder30Repeat);
    const isDriverContactReminder = Boolean(options.isDriverContactReminder || order.isDriverContactReminder);
    const isDriverAssigned = Boolean(options.isDriverAssigned || order.isDriverAssigned);
    const isCancelledNotice = Boolean(options.isCancelled || order.isCancelledNotice);
    const reminderMinutesLeft = Number(options.minutesLeft || order.minutesLeft || 0);
    const explicitTargetIds = Array.isArray(options.targetUserIds)
      ? new Set(options.targetUserIds.map((id) => String(id || '').trim()).filter(Boolean))
      : null;

    const orderIsTest = Boolean(options.isTest !== undefined ? options.isTest : isTestOrderEntity(order));

    const activeProfiles = await sbRequest(
      'profiles?select=id,login_code,display_name,role,is_active,is_approved&limit=200'
    ).catch(() => []);

    const rawStatusLower = String(order.dispatchStatus || order.status || '').trim().toLowerCase();
    const assignedDrvId = String(order.assignedDriverId || order.claimed_by_profile_id || order.claimedBy?.id || '').trim().toLowerCase();
    const assignedDrvCode = String(order.assignedDriverLoginCode || order.claimedBy?.loginCode || '').trim().toLowerCase();
    const assignedDrvName = String(order.assignedDriverName || order.claimed_by_name || order.claimedBy?.name || '').trim().toLowerCase();
    const isInstantClaimed = !isBooking && Boolean(
      (rawStatusLower && rawStatusLower !== 'open' && rawStatusLower !== 'pending') ||
      assignedDrvId ||
      assignedDrvName
    );
    const matchesAssignedDriver = (p) => {
      if (!p) return false;
      const pId = String(p.id || '').trim().toLowerCase();
      const pCode = String(p.login_code || '').trim().toLowerCase();
      const pName = String(p.display_name || '').trim().toLowerCase();
      return Boolean(
        (assignedDrvId && pId && pId === assignedDrvId) ||
        (assignedDrvCode && pCode && pCode === assignedDrvCode) ||
        (!assignedDrvId && !assignedDrvCode && assignedDrvName && pName && pName === assignedDrvName)
      );
    };

    const eligibleUserIds = new Set(
      (Array.isArray(activeProfiles) ? activeProfiles : [])
        .filter((p) => {
          if (!p || p.is_active === false) return false;
          if (!canAccountAccessOrder(p, orderIsTest, ALLOW_TEST_TO_PROD)) return false;
          if (explicitTargetIds && explicitTargetIds.size > 0) {
            return explicitTargetIds.has(String(p.id));
          }
          const isAdmin = String(p.role || '').toLowerCase() === 'admin';
          if (isCancelledNotice) {
            if (isAdmin) return true;
            return p.is_approved !== false && matchesAssignedDriver(p);
          }
          if (isModified) {
            if (isAdmin) return true;
            if (isBooking) {
              return p.is_approved !== false && matchesAssignedDriver(p);
            }
            if (isInstantClaimed) {
              return p.is_approved !== false && matchesAssignedDriver(p);
            }
            return p.is_approved !== false;
          }
          if (isBooking) return isAdmin;
          return isAdmin || p.is_approved !== false;
        })
        .map((p) => String(p.id))
    );

    if (eligibleUserIds.size === 0) {
      return { sentCount: 0, failedCount: 0, skipped: orderIsTest ? 'no_test_users' : 'no_eligible_users' };
    }

    const subs = hasWebPush
      ? await sbRequest('push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500').catch(() => [])
      : [];

    const targetSubs = (Array.isArray(subs) ? subs : []).filter((s) =>
      eligibleUserIds.has(String(s.user_id))
    );

    const rawPickup = String(order.pickup || '').trim();
    const rawDropoff = String(order.dropoff || '').trim();
    const rawSummary = String(order.summary || '').trim();
    const fareVal = order.estimatedFare ?? order.estimated_fare;
    const fareText = fareVal && Number(fareVal) > 0 ? ` · 預計 $${fareVal}` : '';
    const schedTime = isBooking
      ? ([order.date, order.time].filter(Boolean).join(' ') || String(order.startDisplay || '').trim())
      : '';
    const isManualTextOnly = Boolean(
      isBooking &&
      (!rawDropoff || rawDropoff === '日曆手動單') &&
      (rawPickup || rawSummary)
    );
    const routeSummary = (!rawPickup && !rawDropoff && rawSummary)
      ? rawSummary
      : (isManualTextOnly
          ? (rawPickup || rawSummary)
          : `${rawPickup || '未填起點'} → ${rawDropoff || '未填終點'}`);
    const baseBodyText = isBooking
      ? `${schedTime ? `${schedTime}｜` : ''}${routeSummary}${fareText}`
      : `${routeSummary}${fareText}`;
    const bodyText = (isModified && modifiedSummary)
      ? `${modifiedSummary}｜${baseBodyText}`.slice(0, 220)
      : baseBodyText;

    let titleText = `🚨 新即時單 #${bookingId}`;
    if (isCancelledNotice) {
      titleText = `❌ 訂單 #${bookingId} 已取消`;
    } else if (isModified) {
      titleText = isBooking ? `✏️ 預約單已修改 #${bookingId}` : `✏️ 即時單已修改 #${bookingId}`;
    } else if (isBooking) {
      if (isDriverContactReminder) {
        titleText = `⏰ 請盡快聯絡預約客人${reminderMinutesLeft > 0 ? `（剩餘 ${reminderMinutesLeft} 分鐘）` : ''} #${bookingId}`;
      } else if (isReminder30) {
        titleText = isReminder30Repeat
          ? `⏰ 未出貨催促${reminderMinutesLeft > 0 ? `（剩餘 ${reminderMinutesLeft} 分鐘）` : ''} #${bookingId}`
          : `⏰ 預約單30分鐘內出發 #${bookingId}`;
      }
      else if (isDriverAssigned) titleText = `📅 收到專屬預約單，請及時聯絡 #${bookingId}`;
      else if (isReleased) titleText = `🔄 放出預約單 #${bookingId}`;
      else if (isConvertedFromInstant) titleText = `🔄 即時轉預約 #${bookingId}`;
      else titleText = `📅 新預約單 #${bookingId}`;
    } else if (isDriverAssigned) {
      titleText = `🚨 收到專屬即時單，請及時聯絡 #${bookingId}`;
    } else if (isReleased) {
      titleText = `🔄 放出即時單 #${bookingId}`;
    }

    if (orderIsTest && !titleText.includes('【測試】')) {
      titleText = `【測試】${titleText}`;
    }
    const bkStatusLower = String(order.dispatchStatus || order.status || '').trim().toLowerCase();
    const isBookingInProg = isBooking && (
      bkStatusLower === 'assigned' ||
      bkStatusLower === 'claimed' ||
      bkStatusLower === 'shipped' ||
      bkStatusLower === 'contacted' ||
      Boolean(order.assignedDriverName || order.followedByName || order.shipped || order.contacted)
    );
    const targetTab = isCancelledNotice
      ? 'completed'
      : (isDriverAssigned
      ? 'claimed'
      : (isDriverContactReminder
          ? 'claimed'
          : (isBooking ? (isBookingInProg ? 'claimed' : 'bookings') : (isInstantClaimed ? 'claimed' : 'open'))));
    const pushTagPrefix = isCancelledNotice
      ? 'order-cancelled'
      : (isDriverContactReminder
      ? 'driver-contact-rem'
      : (isDriverAssigned ? 'booking-assigned' : (isReminder30 ? 'reminder30' : (isModified ? 'modified' : (isBooking ? 'booking' : 'instant')))));
    const payload = JSON.stringify({
      title: titleText,
      body: bodyText,
      icon: '/icon192.jpeg',
      badge: '/icon.jpeg',
      tag: `${pushTagPrefix}-${bookingId}`,
      renotify: true,
      requireInteraction: true,
      silent: false,
      vibrate: [200, 100, 200, 100, 300],
      orderType: isBooking ? 'booking' : 'instant',
      bookingId: String(bookingId),
      tab: targetTab,
      url: `/driver.html?tab=${targetTab}`
    });

    const fcmCategory = isCancelledNotice
      ? 'modified'
      : (isDriverContactReminder
      ? 'driver_contact'
      : (isReminder30 ? 'unshipped' : (isModified ? 'modified' : (isBooking ? 'booking' : 'instant'))));
    let ttsText = '有新即時訂單，請盡快接單';
    if (isCancelledNotice) {
      ttsText = '訂單已取消';
    } else if (isDriverAssigned) {
      ttsText = isBooking ? '收到專屬預約單，請及時聯絡' : '收到專屬即時單，請及時聯絡';
    } else if (fcmCategory === 'driver_contact') {
      ttsText = '有預約訂單將於三十分鐘內出發，尚未聯絡客人，請盡快聯絡';
    } else if (fcmCategory === 'unshipped') {
      ttsText = isReminder30Repeat
        ? '有未出貨預約訂單即將出發，請盡快出貨'
        : '有預約訂單將於三十分鐘內出發，請盡快跟進';
    } else if (fcmCategory === 'modified') {
      ttsText = '有訂單修改，請留意';
    } else if (fcmCategory === 'booking') {
      ttsText = '有新預約訂單，請盡快查看';
    }

    const expiredEndpoints = [];
    let sentCount = 0;
    let failedCount = 0;

    const webPushTask = hasWebPush && targetSubs.length > 0
      ? Promise.all(
          targetSubs.map(async (row) => {
            try {
              await webpush.sendNotification(
                {
                  endpoint: row.endpoint,
                  keys: {
                    p256dh: row.p256dh,
                    auth: row.auth
                  }
                },
                payload,
                {
                  TTL: isBooking ? 3600 : 1800,
                  headers: { Urgency: 'high' }
                }
              );
              sentCount += 1;
            } catch (err) {
              failedCount += 1;
              console.warn('[WEB PUSH SEND FAIL]', {
                userId: row.user_id,
                statusCode: err && err.statusCode,
                message: err && err.message
              });
              if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                expiredEndpoints.push(row.endpoint);
              }
            }
          })
        )
      : Promise.resolve();

    const fcmTask = hasFcm
      ? sendFcmDataPushToUsers(
          eligibleUserIds,
          {
            category: fcmCategory,
            title: titleText,
            body: bodyText,
            ttsText,
            bookingId: String(bookingId),
            tab: targetTab,
            tag: `${pushTagPrefix}-${bookingId}`
          },
          isBooking ? 3600 : 1800
        )
      : Promise.resolve({ sentCount: 0, failedCount: 0, expiredCount: 0 });

    const [, fcmRes] = await Promise.all([webPushTask, fcmTask]);

    if (expiredEndpoints.length > 0) {
      const uniqueExpired = [...new Set(expiredEndpoints)];
      await Promise.all(
        uniqueExpired.map((ep) =>
          sbRequest(`push_subscriptions?endpoint=eq.${encodeURIComponent(ep)}`, {
            method: 'DELETE'
          }).catch(() => {})
        )
      );
    }

    return {
      orderType: isBooking ? 'booking' : 'instant',
      sentCount,
      failedCount,
      expiredCount: expiredEndpoints.length,
      fcm: fcmRes
    };
  }

  function mapProfileToDriver(row) {
    if (!row) return null;
    return {
      id: row.id,
      loginCode: row.login_code || row.id,
      name: row.display_name || row.login_code || '未命名司機',
      phone: row.phone || '',
      plate: row.plate_no || '',
      carType: row.car_type || '混能',
      role: row.role || 'driver',
      note: row.note || '',
      pin: extractFourDigitPin(row),
      loginPin: extractFourDigitPin(row),
      isActive: row.is_active !== false,
      isApproved: row.is_approved !== false
    };
  }

  async function fetchDriversList(forceRefresh = false) {
    const nowMs = Date.now();
    if (!forceRefresh && Array.isArray(driversListCache.list) && (nowMs - driversListCache.fetchedAtMs) < DRIVERS_CACHE_TTL_MS) {
      return driversListCache.list;
    }
    const rows = await sbRequest('profiles?order=display_name.asc&limit=200');
    const mapped = (Array.isArray(rows) ? rows : []).map(mapProfileToDriver).filter(Boolean);
    driversListCache = { list: mapped, fetchedAtMs: nowMs };
    return mapped;
  }

  function invalidateProfilesCaches() {
    driversListCache = { list: null, fetchedAtMs: 0 };
    userProfileCache.clear();
  }

  async function getUserProfileCached(userId) {
    const key = String(userId || '').trim();
    if (!key) return null;
    const nowMs = Date.now();
    const cached = userProfileCache.get(key);
    if (cached && (nowMs - cached.fetchedAtMs) < PROFILE_CACHE_TTL_MS) {
      return cached.profile;
    }
    const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(key)}&limit=1`);
    const prof = Array.isArray(rows) ? rows[0] : null;
    if (prof) {
      userProfileCache.set(key, { profile: prof, fetchedAtMs: nowMs });
    }
    return prof;
  }

  function resolveFareModeFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const candidates = [
      row.fare_mode,
      row.discount_mode,
      row.discount_rate,
      row.pricing_mode,
      row.selected_fare_mode
    ];
    for (const val of candidates) {
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
    const combined = [
      row.customer_message,
      row.summary_text,
      row.order_summary,
      row.raw_message,
      row.full_message,
      row.remarks,
      row.tunnel_note,
      row.car_type
    ]
      .filter(Boolean)
      .join(' ');
    if (/一口價/i.test(combined)) return '一口價';
    if (/八五\s*折|85\s*折|\b0\.85\b/i.test(combined)) return '85折';
    if (/九\s*折|9\s*折|\b0\.9\b/i.test(combined)) return '9折';
    if (/最低消費|最低/i.test(combined)) return '最低消費';
    if (/正價/i.test(combined)) return '正價';
    return '';
  }

  function resolveCancelledByFromRow(row) {
    if (!row || typeof row !== 'object') return '未記錄取消人';
    const isCancelledStatus =
      row.status === 'cancelled' ||
      row.status === 'canceled' ||
      row.status === 'cancelled_by_customer';
    if (!isCancelledStatus) return null;

    if (
      row.status === 'cancelled_by_customer' ||
      row.cancelled_by_customer === true ||
      String(row.cancel_source || '').trim().toLowerCase() === 'customer'
    ) {
      return '客人自行取消';
    }

    const rawActor = String(
      row.cancelled_by ||
      row.canceled_by ||
      row.cancel_operator ||
      row.updated_by ||
      ''
    ).trim();

    if (rawActor) {
      const lower = rawActor.toLowerCase();
      if (lower === 'customer' || lower === 'passenger' || rawActor === '客人') {
        return '客人自行取消';
      }
      return rawActor;
    }

    const remarksText = String(row.remarks || '');
    const remarkMatch = remarksText.match(/\[取消人[：:]\s*([^\]]+)\]/);
    if (remarkMatch && remarkMatch[1]) {
      return remarkMatch[1].trim();
    }

    return '未記錄取消人';
  }

  function normalizeOrderStatusBucket(statusVal) {
    const s = String(statusVal || '').trim().toLowerCase();
    if (
      s === 'claimed' ||
      s === 'matched' ||
      s === 'matching' ||
      s === 'shipped' ||
      s === 'in_progress' ||
      s === 'ongoing' ||
      s === 'active'
    ) {
      return 'claimed';
    }
    if (s === 'completed' || s === 'done' || s === 'finished') {
      return 'completed';
    }
    if (s === 'cancelled' || s === 'canceled' || s === 'cancelled_by_customer') {
      return 'cancelled';
    }
    return 'open';
  }

  function getOrderEventTimeMs(row, bucket) {
    if (bucket === 'open') {
      const createdMs = row.created_at ? Date.parse(row.created_at) : NaN;
      if (!Number.isNaN(createdMs)) return createdMs;
    }
    if (bucket === 'cancelled') {
      const ms = row.cancelled_at ? Date.parse(row.cancelled_at) : NaN;
      if (!Number.isNaN(ms)) return ms;
    }
    if (bucket === 'completed') {
      const ms = row.completed_at ? Date.parse(row.completed_at) : NaN;
      if (!Number.isNaN(ms)) return ms;
    }
    if (bucket === 'claimed') {
      const ms = row.claimed_at ? Date.parse(row.claimed_at) : NaN;
      if (!Number.isNaN(ms)) return ms;
    }
    const fallbackRaw = row.created_at || row.updated_at;
    const fallbackMs = fallbackRaw ? Date.parse(fallbackRaw) : NaN;
    return Number.isNaN(fallbackMs) ? 0 : fallbackMs;
  }

  function buildBookingsBadge(bookingsForProfile, isAdmin, lastSeenMap = {}) {
    const list = Array.isArray(bookingsForProfile) ? bookingsForProfile : [];
    const seenIso = lastSeenMap.bookings || lastSeenMap.scheduled_bookings || '';
    const seenMs = seenIso ? Date.parse(seenIso) : 0;
    const hasValidSeen = !Number.isNaN(seenMs) && seenMs > 0;

    const targetBookings = isAdmin
      ? list.filter((bk) => String(bk.dispatchStatus || '').trim().toLowerCase() === 'pending')
      : list.filter((bk) => Boolean(bk && bk.isAssignedToDriver));

    let latestMs = 0;
    const unread = [];

    for (const bk of targetBookings) {
      const timeCandidate = isAdmin
        ? (bk.createdAtIso || bk.startIso || '')
        : (bk.assignedAtIso || bk.createdAtIso || bk.startIso || '');
      const ms = timeCandidate ? Date.parse(timeCandidate) : 0;
      if (ms > latestMs) latestMs = ms;

      if (hasValidSeen) {
        if (ms === 0 || ms > seenMs) {
          unread.push(bk);
        }
      } else if (!isAdmin && !bk.contacted && String(bk.dispatchStatus || '').toLowerCase() !== 'completed') {
        unread.push(bk);
      }
    }

    return {
      key: 'bookings',
      hasNewBadge: unread.length > 0,
      newCount: unread.length,
      badgeText: unread.length > 0 ? (unread.length > 99 ? '99+' : String(unread.length)) : '',
      latestEventAtIso: latestMs > 0 ? new Date(latestMs).toISOString() : null
    };
  }

  function buildOrderBadges(rowsForTabBadges, allOpenRows, bookingsForProfile, isAdmin, lastSeenMap = {}) {
    function calcBucketBadge(bucketKey, sourceRows, seenIso, includeAllWhenNoSeen = false) {
      const seenMs = seenIso ? Date.parse(seenIso) : 0;
      const hasValidSeen = !Number.isNaN(seenMs) && seenMs > 0;

      const items = (Array.isArray(sourceRows) ? sourceRows : []).filter(
        (r) => normalizeOrderStatusBucket(r.status) === bucketKey
      );

      let latestMs = 0;
      const unread = [];

      for (const r of items) {
        const ms = getOrderEventTimeMs(r, bucketKey);
        if (ms > latestMs) latestMs = ms;
        if (hasValidSeen) {
          if (ms === 0 || ms > seenMs) {
            unread.push({ row: r, ms });
          }
        } else if (includeAllWhenNoSeen) {
          unread.push({ row: r, ms });
        }
      }

      return {
        key: bucketKey,
        hasNewBadge: unread.length > 0,
        newCount: unread.length,
        badgeText: unread.length > 0 ? (unread.length > 99 ? '99+' : String(unread.length)) : '',
        latestEventAtIso: latestMs > 0 ? new Date(latestMs).toISOString() : null
      };
    }

    const openBadge = calcBucketBadge(
      'open',
      allOpenRows,
      lastSeenMap.open || lastSeenMap.instant_orders || '',
      true
    );
    const claimedBadge = calcBucketBadge('claimed', rowsForTabBadges, lastSeenMap.claimed || '', false);
    const completedBadge = calcBucketBadge('completed', rowsForTabBadges, lastSeenMap.completed || '', false);
    const cancelledBadge = calcBucketBadge('cancelled', rowsForTabBadges, lastSeenMap.cancelled || '', false);
    const bookingsBadge = buildBookingsBadge(bookingsForProfile, isAdmin, lastSeenMap);

    const weeklySeenIso = lastSeenMap.weekly_data || '';
    const weeklySeenMs = weeklySeenIso ? Date.parse(weeklySeenIso) : 0;
    const hasWeeklySeen = !Number.isNaN(weeklySeenMs) && weeklySeenMs > 0;

    const weeklySourceRows = (Array.isArray(rowsForTabBadges) ? rowsForTabBadges : []).filter((r) => {
      const b = normalizeOrderStatusBucket(r.status);
      return b === 'completed' || b === 'cancelled';
    });

    let weeklyLatestMs = 0;
    let weeklyUnreadCount = 0;

    for (const r of weeklySourceRows) {
      const b = normalizeOrderStatusBucket(r.status);
      const ms = getOrderEventTimeMs(r, b);
      if (ms > weeklyLatestMs) weeklyLatestMs = ms;
      if (hasWeeklySeen && ms > weeklySeenMs) {
        weeklyUnreadCount += 1;
      }
    }

    const weeklyDataBadge = {
      key: 'weekly_data',
      hasNewBadge: weeklyUnreadCount > 0,
      newCount: weeklyUnreadCount,
      badgeText: weeklyUnreadCount > 0 ? (weeklyUnreadCount > 99 ? '99+' : String(weeklyUnreadCount)) : '',
      latestEventAtIso: weeklyLatestMs > 0 ? new Date(weeklyLatestMs).toISOString() : null
    };

    return {
      open: openBadge,
      claimed: claimedBadge,
      completed: completedBadge,
      cancelled: cancelledBadge,
      bookings: bookingsBadge,
      weekly_data: weeklyDataBadge
    };
  }

  function formatOrderForRole(row, role) {
    if (!row) return null;
    const isAdmin = String(role || '').toLowerCase() === 'admin';
    const claimedBy = row.claimed_by_profile_id
      ? {
          id: row.claimed_by_profile_id,
          name: row.claimed_by_name || '已指派司機',
          phone: row.claimed_by_phone || '',
          plate: row.claimed_by_plate || ''
        }
      : null;

    const claimedAtDisplay = row.claimed_at ? formatTimeHK(row.claimed_at) : null;
    const completedAtDisplay = row.completed_at ? formatTimeHK(row.completed_at) : null;
    const cancelledAtDisplay = row.cancelled_at ? formatTimeHK(row.cancelled_at) : null;
    const cancelledByLabel = resolveCancelledByFromRow(row);
    const statusBucket = normalizeOrderStatusBucket(row.status);
    const eventMs = getOrderEventTimeMs(row, statusBucket);
    const reassignInfo = isAdmin
      ? parseReassignmentInfoFromRow(row)
      : {
          reassignedBy: null,
          reassignedFrom: null,
          reassignedTo: null,
          reassignedAt: null,
          reassignmentNote: null,
          reassignmentLogs: []
        };

    const fareMode = resolveFareModeFromRow(row);
    const customerMessage =
      row.customer_message ||
      row.summary_text ||
      row.order_summary ||
      row.raw_message ||
      row.full_message ||
      '';

    const rawStatus = String(row.status || '').trim().toLowerCase();
    const isMatchedOrder = Boolean(
      row.claimed_by_profile_id &&
      (row.matched_at || rawStatus === 'claimed' || rawStatus === 'matched' || rawStatus === 'shipped' || rawStatus === 'completed')
    );

    const passengerStatusText =
      statusBucket === 'cancelled'
        ? '狀態：已取消'
        : statusBucket === 'completed'
          ? '狀態：已完成'
          : isMatchedOrder
            ? '狀態：已成功配對的士'
            : '狀態：正在配對的士';

    const isArchivedManualBooking = String(row.dropoff || '').trim() === '日曆手動單';
    const rawRemarksStr = String(row.remarks || '');
    const schedFromRemarks = rawRemarksStr.match(/^\[預約單\s+([^\]]+)\]/);
    const archivedSchedDisplay = schedFromRemarks && schedFromRemarks[1] ? schedFromRemarks[1].trim() : '';
    const flightFromRemarks = rawRemarksStr.match(/\[航班\s+([^\]]+)\]/);
    const archivedFlightNo = flightFromRemarks && flightFromRemarks[1] ? flightFromRemarks[1].trim().toUpperCase() : '';
    const gateFromRemarks = rawRemarksStr.match(/\[埋閘\s+([^\]]+)\]/);
    const archivedAtGateTime = gateFromRemarks && gateFromRemarks[1] ? gateFromRemarks[1].trim() : '';
    const gpsFromRemarks = rawRemarksStr.match(/\[GPS:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]/i);
    const pickupGpsLat = gpsFromRemarks ? Number(gpsFromRemarks[1]) : null;
    const pickupGpsLng = gpsFromRemarks ? Number(gpsFromRemarks[2]) : null;
    const pickupIsGps = Boolean(Number.isFinite(pickupGpsLat) && Number.isFinite(pickupGpsLng));

    return {
      id: row.id,
      bookingId: row.booking_id,
      ...(isArchivedManualBooking
        ? {
            isBookingOrder: true,
            orderType: 'booking',
            isManualCalendarBooking: true,
            summary: row.pickup || '',
            manualDescription: customerMessage || '',
            startDisplay: archivedSchedDisplay
          }
        : (schedFromRemarks
            ? {
                isBookingOrder: true,
                orderType: 'booking',
                startDisplay: archivedSchedDisplay
              }
            : {})),
      status: row.status,
      statusBucket,
      matchStatus: isMatchedOrder ? 'matched' : 'unmatched',
      isMatched: isMatchedOrder,
      passengerStatusText,
      matchedAt: row.matched_at ? formatTimeHK(row.matched_at) : claimedAtDisplay,
      matchedAtIso: row.matched_at || row.claimed_at || null,
      eventAtIso: eventMs > 0 ? new Date(eventMs).toISOString() : null,
      createdAt: formatTimeHK(row.created_at) || '剛剛',
      createdAtIso: row.created_at || null,
      pickup: row.pickup,
      pickupIsGps,
      pickupLat: pickupIsGps ? pickupGpsLat : null,
      pickupLng: pickupIsGps ? pickupGpsLng : null,
      dropoff: row.dropoff,
      stopovers: row.stopovers || [],
      carType: row.car_type,
      fareMode,
      discountMode: fareMode,
      selectedFareMode: fareMode,
      isFixedFare: /一口價/i.test(String(fareMode || '')),
      customerMessage: (!isAdmin && (statusBucket === 'completed' || statusBucket === 'cancelled')) ? stripPassengerContactLinesForDriver(customerMessage) : customerMessage,
      estimatedFare: row.estimated_fare,
      tunnelNote: row.tunnel_note || '無',
      passengers: row.passengers || '-',
      luggages: row.luggages || '-',
      ...(archivedFlightNo ? { flightNo: archivedFlightNo } : {}),
      ...(archivedAtGateTime ? { flightAtGateTime: archivedAtGateTime } : {}),
      remarks: stripReassignmentTag(rawRemarksStr.replace(/\s*\[(?:航班|埋閘)\s+[^\]]*\]/g, '').replace(/\s*\[GPS:[^\]]*\]/gi, '')),
      customerName: (!isAdmin && (statusBucket === 'completed' || statusBucket === 'cancelled')) ? '' : (row.customer_name || '客人'),
      customerPhone: (!isAdmin && (statusBucket === 'completed' || statusBucket === 'cancelled')) ? null : (isAdmin || row.status !== 'open' ? row.customer_phone : null),
      isTestOrder: isTestOrderEntity(row),
      isStaffOrder: Boolean(row.is_staff_order),
      staffName: row.staff_name || '',
      ...(() => {
        if (!isAdmin) {
          return { lastEditedBy: '', lastEditedAt: null, lastEditedAtIso: null, editHistory: [] };
        }
        const mergedEdits = [];
        const pushEdit = (byVal, atVal) => {
          const cleanBy = String(byVal || '自助修改').trim();
          const cleanAt = atVal || null;
          if (!cleanBy && !cleanAt) return;
          const atMs = cleanAt ? Date.parse(cleanAt) : NaN;
          const dup = mergedEdits.some((e) => {
            if (e.by !== cleanBy) return false;
            const eMs = e.at ? Date.parse(e.at) : NaN;
            if (Number.isFinite(atMs) && Number.isFinite(eMs)) return Math.abs(atMs - eMs) <= 15000;
            return String(e.at || '') === String(cleanAt || '');
          });
          if (!dup) {
            mergedEdits.push({
              by: cleanBy,
              at: cleanAt,
              atDisplay: cleanAt ? formatTimeHK(cleanAt) : ''
            });
          }
        };
        if (Array.isArray(row.edit_history)) {
          row.edit_history.forEach((item) => pushEdit(item?.by, item?.at));
        }
        if (mergedEdits.length === 0 && (row.last_edited_by || row.last_edited_at)) {
          pushEdit(row.last_edited_by, row.last_edited_at);
        }
        if (Array.isArray(row.reassignment_logs)) {
          row.reassignment_logs.forEach((entry) => {
            if (!entry || typeof entry !== 'object') return;
            const k = String(entry.kind || '').trim().toLowerCase();
            const txt = String(entry.text || entry.note || '').trim();
            if (k === 'edit' || k === 'edited' || /^已修改/.test(txt)) {
              pushEdit(entry.by || '管理員', entry.at || null);
            }
          });
        }
        const latestEdit = mergedEdits.length > 0 ? mergedEdits[mergedEdits.length - 1] : null;
        const resolvedBy = String(row.last_edited_by || latestEdit?.by || '').trim();
        const resolvedAtIso = row.last_edited_at || latestEdit?.at || null;
        return {
          lastEditedBy: resolvedBy,
          lastEditedAt: resolvedAtIso ? formatTimeHK(resolvedAtIso) : null,
          lastEditedAtIso: resolvedAtIso,
          editHistory: mergedEdits
        };
      })(),
      claimedBy,
      claimedAt: claimedAtDisplay,
      claimedAtIso: row.claimed_at || null,
      assignedByAdmin: Boolean(row.assigned_by_admin),
      reassignedBy: reassignInfo.reassignedBy,
      reassignedFrom: reassignInfo.reassignedFrom,
      reassignedTo: reassignInfo.reassignedTo,
      reassignedAt: reassignInfo.reassignedAt,
      releasedAtIso: row.status === 'open' ? (row.reassigned_at || null) : null,
      reassignmentNote: reassignInfo.reassignmentNote,
      reassignmentLogs: reassignInfo.reassignmentLogs,
      shippedAt: row.shipped_at ? formatTimeHK(row.shipped_at) : null,
      shippedAtIso: row.shipped_at || null,
      shippedBy: row.shipped_by || null,
      completedAt: completedAtDisplay,
      completedAtIso: row.completed_at || null,
      completedBy: row.status === 'completed' ? (row.completed_by || claimedBy?.name || '系統') : null,
      cancelledAt: cancelledAtDisplay,
      cancelledAtIso: row.cancelled_at || null,
      cancelledBy: cancelledByLabel,
      cancelledByCustomer: cancelledByLabel === '客人自行取消'
    };
  }

  const OPEN_TIMEOUT_CANCEL_REASON = '系統自動取消（5分鐘未接單）';
  const OPEN_TIMEOUT_MS = 5 * 60 * 1000;
  const CLAIMED_TIMEOUT_MS = 30 * 60 * 1000;

  async function autoEnforceInstantOrderTimeouts(orderRows) {
    const rows = Array.isArray(orderRows) ? orderRows : [];
    if (rows.length === 0) return rows;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const updatedRows = [...rows];

    for (let i = 0; i < updatedRows.length; i += 1) {
      const row = updatedRows[i];
      if (!row || !row.booking_id) continue;
      const rowIsTestTimeout = isTestOrderEntity(row);
      if (IS_TEST_SITE && !rowIsTestTimeout) continue;
      if (!IS_TEST_SITE && rowIsTestTimeout && !ALLOW_TEST_TO_PROD) continue;

      const status = String(row.status || '').trim().toLowerCase();
      const bookingIdStr = String(row.booking_id).trim();

      if (status === 'open') {
        const createdMs = row.created_at ? Date.parse(row.created_at) : NaN;
        if (Number.isFinite(createdMs) && nowMs - createdMs >= OPEN_TIMEOUT_MS) {
          try {
            const patched = await patchOrderSafe(
              `booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=eq.open`,
              {
                status: 'cancelled',
                cancelled_at: nowIso,
                cancelled_by: OPEN_TIMEOUT_CANCEL_REASON
              },
              {
                status: 'cancelled'
              }
            );
            if (Array.isArray(patched) && patched.length > 0) {
              const mergedRow = {
                ...row,
                ...patched[0],
                status: 'cancelled',
                cancelled_at: patched[0].cancelled_at || nowIso,
                cancelled_by: patched[0].cancelled_by || OPEN_TIMEOUT_CANCEL_REASON
              };
              updatedRows[i] = mergedRow;
              await Promise.allSettled([
                cleanupExternalMessagesOnCancel(mergedRow, 'instant', { isTest: isTestOrderEntity(mergedRow), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }),
                deleteCalendarEventSafe({
                  eventId: mergedRow.calendar_event_id || mergedRow.google_event_id,
                  bookingId: bookingIdStr
                })
              ]);
            }
          } catch (e) {
            console.warn('[AUTO_CANCEL_TIMEOUT_ERR]', bookingIdStr, e?.message || e);
          }
        }
        continue;
      }

      if (status === 'claimed' || status === 'matched' || status === 'matching' || status === 'shipped') {
        const refRaw = (status === 'shipped' ? (row.shipped_at || row.claimed_at) : row.claimed_at) || row.updated_at || row.created_at;
        const refMs = refRaw ? Date.parse(refRaw) : NaN;
        if (Number.isFinite(refMs) && nowMs - refMs >= CLAIMED_TIMEOUT_MS) {
          const doneActorName = '系統自動完成';
          const completeLogText = '已完成 · 系統自動完成';
          const prevLogs = Array.isArray(row.reassignment_logs)
            ? row.reassignment_logs
            : parseReassignmentLogsFromRow(row);
          const nextLogs = [
            ...prevLogs,
            {
              kind: 'complete',
              by: doneActorName,
              from: null,
              to: null,
              at: nowIso,
              timeLabel: formatTimeHK(nowIso),
              text: completeLogText
            }
          ];

          try {
            const patched = await patchOrderSafe(
              `booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=in.(claimed,matched,matching,shipped)`,
              {
                status: 'completed',
                completed_at: nowIso,
                completed_by: doneActorName,
                reassignment_logs: nextLogs
              },
              {
                status: 'completed',
                completed_at: nowIso
              }
            );
            if (Array.isArray(patched) && patched.length > 0) {
              updatedRows[i] = {
                ...row,
                ...patched[0],
                status: 'completed',
                completed_at: patched[0].completed_at || nowIso,
                completed_by: patched[0].completed_by || doneActorName,
                reassignment_logs:
                  Array.isArray(patched[0].reassignment_logs) && patched[0].reassignment_logs.length > 0
                    ? patched[0].reassignment_logs
                    : nextLogs
              };
            }
          } catch (e) {
            console.warn('[AUTO_COMPLETE_TIMEOUT_ERR]', bookingIdStr, e?.message || e);
          }
        }
      }
    }

    return updatedRows;
  }

  try {
    if (event.httpMethod === 'GET') {
      const params = event.queryStringParameters || {};
      const userId = String(params.userId || '').trim();
      const publicBookingId = String(params.bookingId || '').trim();
      const publicEventId = String(params.eventId || '').trim();

      if (!userId && (publicBookingId || publicEventId)) {
        const booking =
          (await getSingleCalendarBooking({
            eventId: publicEventId,
            bookingId: publicBookingId,
            isTestSite: IS_TEST_SITE,
            allowTestToProd: ALLOW_TEST_TO_PROD
          })) || (await findCancelledBookingFallbackFromSupabase(publicBookingId));
        if (!booking) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該預約單' })
          };
        }
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, booking })
        };
      }

      if (!userId || !isUuid(userId)) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少或無效嘅 userId' })
        };
      }

      const profile = await getUserProfileCached(userId);
      if (!profile || !profile.is_active) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
        };
      }

      const nowMs = Date.now();
      const sevenDaysAgoIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
      const scopeParam = String(params.scope || '').trim().toLowerCase();
      const includeDrivers = String(params.includeDrivers || '1').trim() !== '0';
      const recentOrFilter = `or=(created_at.gte.${sevenDaysAgoIso},cancelled_at.gte.${sevenDaysAgoIso},completed_at.gte.${sevenDaysAgoIso})`;
      const recentInstantQuery = `instant_orders?${encodeURIComponent(recentOrFilter).replace(/%3D/g, '=').replace(/%28/g, '(').replace(/%29/g, ')').replace(/%2C/g, ',')}&order=created_at.desc&limit=300`;

      if (scopeParam === 'instant') {
        const rows = await sbRequest(recentInstantQuery).catch(() => sbRequest('instant_orders?order=created_at.desc&limit=250'));
        const rawList = Array.isArray(rows) ? [...rows] : [];
        const list = await autoEnforceInstantOrderTimeouts(rawList);
        const scopedList = list.filter((r) => canAccountAccessOrder(profile, isTestOrderEntity(r), ALLOW_TEST_TO_PROD));
        const isAdmin = String(profile.role || '').toLowerCase() === 'admin';
        const filteredRows = isAdmin
          ? scopedList
          : scopedList.filter((r) => r.status === 'open' || r.claimed_by_profile_id === profile.id);
        const formattedInstantOrders = filteredRows.map((r) => formatOrderForRole(r, profile.role));

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            scope: 'instant',
            allowTestToProd: ALLOW_TEST_TO_PROD,
            ...(realtimeConfig ? { realtimeConfig } : {}),
            orders: formattedInstantOrders
          })
        };
      }

      if (!IS_TEST_SITE && (nowMs - lastPruneOldOrdersMs) >= PRUNE_OLD_ORDERS_INTERVAL_MS) {
        lastPruneOldOrdersMs = nowMs;
        const pruneFilter = `and=(created_at.lt.${sevenDaysAgoIso},or(cancelled_at.is.null,cancelled_at.lt.${sevenDaysAgoIso}),or(completed_at.is.null,completed_at.lt.${sevenDaysAgoIso}))`;
        sbRequest(`instant_orders?${encodeURIComponent(pruneFilter).replace(/%3D/g, '=').replace(/%28/g, '(').replace(/%29/g, ')').replace(/%2C/g, ',')}`, {
          method: 'DELETE'
        }).catch(() => {});
      }

      let calendarFetchOk = false;
      const [rows, drivers, allCalendarBookings] = await Promise.all([
        sbRequest(recentInstantQuery).catch(() => sbRequest('instant_orders?order=created_at.desc&limit=250')),
        includeDrivers ? fetchDriversList().catch(() => []) : Promise.resolve(null),
        listCalendarBookings({ daysAhead: Number(params.daysAhead) || 4, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD })
          .then((listRes) => {
            calendarFetchOk = true;
            return listRes;
          })
          .catch(() => [])
      ]);

      const rawList = Array.isArray(rows) ? [...rows] : [];
      const profileIsTest = isTestAccountProfile(profile);
      if (calendarFetchOk && (nowMs - lastSyncDeletedCalMs) >= SYNC_DELETED_CAL_INTERVAL_MS) {
        lastSyncDeletedCalMs = nowMs;
        const syncedDeletedRows = await syncManuallyDeletedCalendarBookings(
          allCalendarBookings,
          Number(params.daysAhead) || 4,
          { profileIsTest }
        ).catch(() => []);
        if (Array.isArray(syncedDeletedRows) && syncedDeletedRows.length > 0) {
          const existingIds = new Set(rawList.map((r) => String(r?.booking_id || '').trim()));
          for (const sr of syncedDeletedRows) {
            const sid = String(sr?.booking_id || '').trim();
            if (sid && !existingIds.has(sid)) {
              rawList.unshift(sr);
              existingIds.add(sid);
            }
          }
        }
      }
      const list = await autoEnforceInstantOrderTimeouts(rawList);
      const scopedList = list.filter((r) => canAccountAccessOrder(profile, isTestOrderEntity(r), ALLOW_TEST_TO_PROD));
      const openRowsAll = scopedList.filter((r) => normalizeOrderStatusBucket(r.status) === 'open');
      const isAdmin = String(profile.role || '').toLowerCase() === 'admin';
      const scopedDrivers = Array.isArray(drivers)
        ? (ALLOW_TEST_TO_PROD
            ? drivers
            : (profileIsTest ? drivers.filter((drv) => isTestAccountProfile(drv)) : drivers.filter((drv) => !isTestAccountProfile(drv))))
        : null;

      let filteredRows = scopedList;
      if (!isAdmin) {
        filteredRows = scopedList.filter((r) => {
          if (r.status === 'open') return true;
          return r.claimed_by_profile_id === profile.id;
        });
      }

      let lastSeenMap = {};
      if (params.lastSeen) {
        try {
          lastSeenMap = typeof params.lastSeen === 'string' ? JSON.parse(params.lastSeen) : params.lastSeen;
        } catch {
          lastSeenMap = {};
        }
      }

      // 30 分鐘未出貨及司機未聯絡每 5 分鐘推播統一由排程 booking-reminder-30m.mjs 發送，避免與輪詢重複觸發

      const filteredProfileBookings = filterBookingsForProfile(allCalendarBookings, profile, ALLOW_TEST_TO_PROD);
      const activeBookings = filteredProfileBookings.filter((bk) => !isBookingCompletedOrContacted(bk) && !isBookingCancelled(bk));
      await enrichBookingsWithLiveHkia(activeBookings).catch(() => {});
      const completedBookingOrders = filteredProfileBookings
        .filter((bk) => isBookingCompletedOrContacted(bk))
        .map((bk) => mapCompletedBookingToOrderItem(bk, isAdmin));
      const cancelledBookingOrders = filteredProfileBookings
        .filter((bk) => isBookingCancelled(bk))
        .map(mapCancelledBookingToOrderItem);

      const formattedInstantOrders = filteredRows.map((r) => formatOrderForRole(r, profile.role));
      const mergedOrders = [...formattedInstantOrders, ...completedBookingOrders, ...cancelledBookingOrders].sort((a, b) => {
        const aMs = Date.parse(a.eventAtIso || a.createdAtIso || '') || 0;
        const bMs = Date.parse(b.eventAtIso || b.createdAtIso || '') || 0;
        return bMs - aMs;
      });

      const orderBadges = buildOrderBadges(mergedOrders, openRowsAll, activeBookings, isAdmin, lastSeenMap);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          allowTestToProd: ALLOW_TEST_TO_PROD,
          ...(realtimeConfig ? { realtimeConfig } : {}),
          ...(Array.isArray(scopedDrivers) ? { drivers: scopedDrivers } : {}),
          badges: orderBadges,
          ...(isAdmin ? { adminBadges: orderBadges } : {}),
          bookings: activeBookings,
          orders: mergedOrders
        })
      };
    }

    if (event.httpMethod === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const action = String(body.action || '').trim();
      const clientIp = getClientIp(event);

      if (action === 'public_booking_status') {
        const cleanBookingId = String(body.bookingId || '').trim().replace(/^#/, '');
        const cleanEventId = String(body.eventId || '').trim();
        if (!cleanBookingId && !cleanEventId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少預約編號' })
          };
        }

        const booking =
          (await getSingleCalendarBooking({
            eventId: cleanEventId,
            bookingId: cleanBookingId,
            isTestSite: IS_TEST_SITE,
            allowTestToProd: ALLOW_TEST_TO_PROD
          })) || (await findCancelledBookingFallbackFromSupabase(cleanBookingId));

        if (!booking) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該預約單' })
          };
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, booking })
        };
      }

      if (action === 'customer_cancel_booking') {
        const cleanBookingId = String(body.bookingId || '').trim().replace(/^#/, '');
        const cleanEventId = String(body.eventId || '').trim();
        const inputDigits = normalizeDigits(body.phone || '');
        if (!cleanBookingId && !cleanEventId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少預約編號' })
          };
        }
        const targetEv = await findCalendarBookingEvent({ eventId: cleanEventId, bookingId: cleanBookingId });
        if (!targetEv) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該預約單' })
          };
        }
        const priv = (targetEv.extendedProperties && targetEv.extendedProperties.private) || {};
        const dbDigits = normalizeDigits(priv.phone || priv.customerPhone || '').replace(/^852(?=\d{8}$)/, '');
        const normInput = inputDigits.replace(/^852(?=\d{8}$)/, '');
        if (dbDigits && normInput.length >= 4) {
          const matched = normInput.length === 4 ? dbDigits.slice(-4) === normInput : dbDigits === normInput;
          if (!matched) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '電話號碼與預約紀錄不符' })
            };
          }
        }
        const nowIso = new Date().toISOString();
        const formattedBk = formatCalendarBookingEvent(targetEv);
        const bkStatusLower = String(formattedBk.dispatchStatus || formattedBk.status || '').trim().toLowerCase();
        if (bkStatusLower === 'cancelled' || bkStatusLower === 'canceled' || bkStatusLower === 'cancelled_by_customer') {
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
              success: true,
              alreadyCancelled: true,
              booking: formattedBk
            })
          };
        }
        if (bkStatusLower === 'completed' || bkStatusLower === 'done' || bkStatusLower === 'finished') {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: '此預約單已完成，未能取消'
            })
          };
        }

        const isFixedFareBk = Boolean(formattedBk.isFixedFare || priv.isFixedFare === 'true' || /(?:一口價|正價\s*\+)/i.test(String(priv.feeMode || priv.fareMode || '')));
        if (isFixedFareBk) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              fixedFareLocked: true,
              error: '如需修改或取消訂單，請直接聯絡客服'
            })
          };
        }
        const isShippedBk = Boolean(formattedBk.shipped || bkStatusLower === 'shipped' || priv.shippedAt || priv.shippedByName);
        const isContactedBk = Boolean(
          (formattedBk.contacted || bkStatusLower === 'contacted' || priv.contactedAt || priv.contactedByName) &&
          String(formattedBk.contactedByName || priv.contactedByName || '').trim() !== '系統自動完成'
        );
        let isAdminFollowBk = isBookingAdminSelfFollow(formattedBk, priv, targetEv.description);
        if (!isAdminFollowBk && !isShippedBk && !isContactedBk && String(priv.claimedByAdmin || '').trim().toLowerCase() !== 'false' && formattedBk.assignedDriverId && isUuid(formattedBk.assignedDriverId)) {
          const assignedProf = await getUserProfileCached(formattedBk.assignedDriverId).catch(() => null);
          if (assignedProf && String(assignedProf.role || '').trim().toLowerCase() === 'admin') {
            isAdminFollowBk = true;
          }
        }
        const bkHasExternalDriver = !isAdminFollowBk && isBookingAssignedToDriver(formattedBk, priv, targetEv.description);
        const bkIsLockedByDispatch = Boolean(
          isShippedBk ||
          isContactedBk ||
          bkHasExternalDriver ||
          (!isAdminFollowBk && ['matched', 'driver_matched', 'paired'].includes(bkStatusLower))
        );
        if (bkIsLockedByDispatch) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: '此預約單已指派司機或已出貨，未能自助取消，請直接聯絡客服或跟進同事'
            })
          };
        }
        const bkStartMs = parseBookingStartMs(targetEv, priv);
        if (bkStartMs !== null && (bkStartMs - Date.now()) < 45 * 60 * 1000) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: '距離出發時間不足 45 分鐘，無法自行取消訂單。如需取消請致電 6881 5441 或 WhatsApp 與我們聯絡'
            })
          };
        }
        try {
          const syncRec = await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(targetEv.id)}&select=dispatch_logs&limit=1`);
          if (Array.isArray(syncRec) && syncRec[0] && Array.isArray(syncRec[0].dispatch_logs)) {
            formattedBk.dispatchLogs = mergeBookingDispatchLogLists(syncRec[0].dispatch_logs, formattedBk.dispatchLogs);
          }
        } catch {}
        await markBookingSyncStatus({ eventId: targetEv.id, bookingId: cleanBookingId, status: 'cancelled' });
        await archiveCancelledBookingToSupabase(formattedBk, '客人自行取消', nowIso);
        const customerCancelBkTasks = [
          cleanupExternalMessagesOnCancel(priv, 'booking', { isTest: isTestOrderEntity(targetEv), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: String(priv.testRoute || '').trim().toLowerCase() }),
          deleteCalendarEventSafe({ eventId: targetEv.id, bookingId: cleanBookingId })
        ];
        if (isAdminFollowBk) {
          customerCancelBkTasks.push(
            broadcastNewOrderPush(formattedBk, {
              orderType: 'booking',
              isTest: isTestOrderEntity(targetEv),
              isCancelled: true
            }).catch(() => {})
          );
        }
        await Promise.allSettled(customerCancelBkTasks);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            deleted: true,
            booking: {
              ...formattedBk,
              status: 'cancelled',
              dispatchStatus: 'cancelled',
              cancelledAt: formatTimeHK(nowIso),
              cancelledAtIso: nowIso,
              cancelledBy: '客人自行取消'
            }
          })
        };
      }

      if (action === 'save_push_subscription') {
        return await handleSavePushSubscription(body);
      }

      if (action === 'save_fcm_token') {
        return await handleSaveFcmToken(body);
      }

      if (action === 'notify_new_order') {
        const cleanBookingId = String(
          body.order?.bookingId || body.order?.booking_id || body.bookingId || ''
        )
          .trim()
          .replace(/^#/, '');
        const reqOrderType = String(
          body.orderType ||
          body.order?.orderType ||
          (body.order?.isBookingOrder ? 'booking' : '')
        ).trim().toLowerCase();

        let orderObj = body.order || null;
        if (!orderObj && cleanBookingId) {
          if (reqOrderType === 'booking') {
            orderObj = await getSingleCalendarBooking({ bookingId: cleanBookingId, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }).catch(() => null);
          } else {
            const foundRows = await sbRequest(
              `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
            ).catch(() => []);
            orderObj = Array.isArray(foundRows) && foundRows[0] ? foundRows[0] : null;
            if (!orderObj) {
              orderObj = await getSingleCalendarBooking({ bookingId: cleanBookingId, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }).catch(() => null);
            }
          }
        }

        if (!orderObj) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少 order 物件或找不到對應訂單' })
          };
        }

        const resolvedType = reqOrderType || (orderObj.isBookingOrder ? 'booking' : 'instant');
        const pushStats = await broadcastNewOrderPush(orderObj, {
          orderType: resolvedType,
          isTest: body.isTestOrder === true || body.isTestOrder === 'true' || isTestOrderEntity(orderObj),
          isModified: Boolean(body.isModified || orderObj.isModified),
          modifiedSummary: String(body.modifiedSummary || orderObj.modifiedSummary || '').trim(),
          isReleased: Boolean(body.isReleased),
          isConvertedFromInstant: Boolean(body.isConvertedFromInstant)
        });
        console.log('[PUSH NOTIFY]', { bookingId: cleanBookingId, resolvedType, pushStats });
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, push: pushStats })
        };
      }

      if (action === 'verify_staff_pin' || action === 'verify-staff-pin') {
        const inputPin = normalizeDigits(body.pin ?? body.staffPin ?? body.password ?? '').slice(0, 4);
        const loginCodeHint = String(body.loginCode || body.staffCode || '').trim();
        const rateKey = `staff_pin:${clientIp}`;
        const isPinFormatValid = /^\d{4}$/.test(inputPin);

        const [lockState, profiles] = await Promise.all([
          checkRateLimit(rateKey),
          isPinFormatValid
            ? sbRequest('profiles?role=eq.admin&is_active=eq.true&select=id,login_code,display_name,phone,role,is_active,login_pin&limit=100').catch(() => [])
            : Promise.resolve([])
        ]);

        if (lockState.locked) {
          const retryAfterSec = Math.max(1, Math.ceil(lockState.remainingMs / 1000));
          return {
            statusCode: 429,
            headers,
            body: JSON.stringify({
              success: false,
              locked: true,
              retryAfterSec,
              error: `驗證錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`
            })
          };
        }

        if (!isPinFormatValid) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '密碼錯誤' })
          };
        }

        const list = Array.isArray(profiles) ? profiles : [];
        const matchedAdmin = list.find((p) => {
          if (!p || p.is_active === false) return false;
          if (String(p.role || '').toLowerCase() !== 'admin') return false;
          if (loginCodeHint) {
            const hintLower = loginCodeHint.toLowerCase();
            const codeMatch =
              String(p.login_code || '').trim().toLowerCase() === hintLower ||
              String(p.phone || '').trim() === loginCodeHint;
            if (!codeMatch) return false;
          }
          return extractFourDigitPin(p) === inputPin;
        });

        if (!matchedAdmin) {
          const failState = await recordRateLimitFailure(rateKey);
          if (failState.locked) {
            return {
              statusCode: 429,
              headers,
              body: JSON.stringify({
                success: false,
                locked: true,
                retryAfterSec: Math.ceil(PIN_LOCK_DURATION_MS / 1000),
                error: '連續輸錯 3 次密碼，已暫停驗證 15 分鐘'
              })
            };
          }
          return {
            statusCode: 401,
            headers,
            body: JSON.stringify({
              success: false,
              remainingAttempts: failState.remainingAttempts,
              error: `密碼錯誤（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }

        if (lockState.failCount > 0) {
          clearRateLimit(rateKey).catch(() => {});
        }
        const staffName = matchedAdmin.display_name || matchedAdmin.login_code || '管理員';

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            verified: true,
            isStaffOrder: true,
            isAdmin: true,
            staffName,
            staffId: matchedAdmin.id,
            staffLoginCode: matchedAdmin.login_code || '',
            role: 'admin'
          })
        };
      }

      if (action === 'verifyDriverAdminPin') {
        const inputPin = String(body.pin || '').trim();
        const rateKey = `admin_pin:${clientIp}`;
        const lockState = await checkRateLimit(rateKey);
        if (lockState.locked) {
          return {
            statusCode: 429,
            headers,
            body: JSON.stringify({
              success: false,
              valid: false,
              locked: true,
              retryAfterSec: Math.max(1, Math.ceil(lockState.remainingMs / 1000)),
              error: `管理密碼錯誤次數過多，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`
            })
          };
        }

        const valid = Boolean(inputPin) && inputPin === driverAdminPin;
        if (!valid) {
          const failState = await recordRateLimitFailure(rateKey);
          return {
            statusCode: failState.locked ? 429 : 200,
            headers,
            body: JSON.stringify({
              success: false,
              valid: false,
              locked: failState.locked,
              remainingAttempts: failState.remainingAttempts,
              error: failState.locked
                ? '連續輸錯 3 次管理密碼，已暫停驗證 15 分鐘'
                : `密碼錯誤（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }

        if (lockState.failCount > 0) {
          clearRateLimit(rateKey).catch(() => {});
        }
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            valid: true
          })
        };
      }

      if (action === 'login') {
        const loginInput = String(body.loginCode || '').trim();
        const inputPin = normalizeDigits(body.pin ?? body.password ?? '').slice(0, 4);

        if (!loginInput) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入登入編號或電話' })
          };
        }

        if (!/^\d{4}$/.test(inputPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入 4 位數字密碼（0-9）' })
          };
        }

        const rateKey = `driver_login:${clientIp}:${loginInput.toLowerCase()}`;
        const digits = loginInput.replace(/[^\d]/g, '');
        const candidates = [loginInput];
        if (digits) {
          candidates.push(digits);
          if (digits.length === 8) candidates.push(`+852${digits}`, `852${digits}`);
          if (digits.length === 11 && digits.startsWith('852')) {
            candidates.push(digits.slice(3), `+${digits}`);
          }
        }
        const uniqueCandidates = [...new Set(candidates)];
        const orFilter = uniqueCandidates
          .map((c) => `login_code.ilike.${encodeURIComponent(c)},phone.eq.${encodeURIComponent(c)}`)
          .join(',');

        const [lockState, matches] = await Promise.all([
          checkRateLimit(rateKey),
          sbRequest(`profiles?or=(${orFilter})&limit=1`).catch(() => [])
        ]);

        if (lockState.locked) {
          return {
            statusCode: 429,
            headers,
            body: JSON.stringify({
              success: false,
              locked: true,
              retryAfterSec: Math.max(1, Math.ceil(lockState.remainingMs / 1000)),
              error: `登入錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`
            })
          };
        }
        const user = Array.isArray(matches) ? matches[0] : null;

        if (!user) {
          const failState = await recordRateLimitFailure(rateKey);
          return {
            statusCode: failState.locked ? 429 : 404,
            headers,
            body: JSON.stringify({
              success: false,
              locked: failState.locked,
              remainingAttempts: failState.remainingAttempts,
              error: failState.locked
                ? '連續輸錯 3 次，已暫停登入 15 分鐘'
                : `搵唔到呢個司機或帳號（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }
        if (!user.is_active) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號已停用' })
          };
        }
        if (user.role === 'driver' && !user.is_approved) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '司機帳號尚未獲批準' })
          };
        }

        const storedPin = extractFourDigitPin(user);
        if (!/^\d{4}$/.test(storedPin)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號尚未設定 4 位數字密碼' })
          };
        }

        if (inputPin !== storedPin) {
          const failState = await recordRateLimitFailure(rateKey);
          return {
            statusCode: failState.locked ? 429 : 401,
            headers,
            body: JSON.stringify({
              success: false,
              locked: failState.locked,
              remainingAttempts: failState.remainingAttempts,
              error: failState.locked
                ? '連續輸錯 3 次密碼，已暫停登入 15 分鐘'
                : `登入編號、電話或 4 位數字密碼錯誤（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }

        if (lockState.failCount > 0) {
          clearRateLimit(rateKey).catch(() => {});
        }
        const cachedAllDrivers = Array.isArray(driversListCache.list) ? driversListCache.list : [];
        const drivers = ALLOW_TEST_TO_PROD ? cachedAllDrivers : (isTestAccountProfile(user) ? cachedAllDrivers.filter((drv) => isTestAccountProfile(drv)) : cachedAllDrivers.filter((drv) => !isTestAccountProfile(drv)));

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            pinVerified: true,
            allowTestToProd: ALLOW_TEST_TO_PROD,
            ...(realtimeConfig ? { realtimeConfig } : {}),
            drivers,
            user: {
              id: user.id,
              loginCode: user.login_code,
              name: user.display_name,
              phone: user.phone,
              role: user.role,
              plate: user.plate_no || '',
              car: user.car_type || ''
            }
          })
        };
      }

      if (action === 'change_pin' || action === 'change_password') {
        const userId = String(body.userId || '').trim();
        const currentPin = normalizeDigits(body.currentPin ?? body.oldPin ?? body.currentPassword ?? '').slice(0, 4);
        const newPin = normalizeDigits(body.newPin ?? body.newPassword ?? body.pin ?? '').slice(0, 4);

        if (!userId || !isUuid(userId)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '無效嘅帳號資料，請重新登入後再試' })
          };
        }

        if (!/^\d{4}$/.test(currentPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入目前嘅 4 位數字密碼（0-9）' })
          };
        }

        if (!/^\d{4}$/.test(newPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '新密碼必須為 4 位數字（0-9）' })
          };
        }

        if (currentPin === newPin) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '新密碼不可與目前密碼相同' })
          };
        }

        const rateKey = `change_pin:${clientIp}:${userId.toLowerCase()}`;
        const lockState = await checkRateLimit(rateKey);
        if (lockState.locked) {
          return {
            statusCode: 429,
            headers,
            body: JSON.stringify({
              success: false,
              locked: true,
              retryAfterSec: Math.max(1, Math.ceil(lockState.remainingMs / 1000)),
              error: `目前密碼輸入錯誤次數過多，已鎖定，請於 ${formatRemainingLockText(lockState.remainingMs)} 後再試`
            })
          };
        }

        const userRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(userId)}&limit=1`);
        const targetUser = Array.isArray(userRows) ? userRows[0] : null;
        if (!targetUser) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該帳號資料' })
          };
        }
        if (!targetUser.is_active) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號已停用' })
          };
        }
        if (targetUser.role === 'driver' && !targetUser.is_approved) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '司機帳號尚未獲批準' })
          };
        }

        const storedPin = extractFourDigitPin(targetUser);
        if (!/^\d{4}$/.test(storedPin)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號尚未設定密碼，請聯絡管理員重設' })
          };
        }

        if (currentPin !== storedPin) {
          const failState = await recordRateLimitFailure(rateKey);
          return {
            statusCode: failState.locked ? 429 : 401,
            headers,
            body: JSON.stringify({
              success: false,
              locked: failState.locked,
              remainingAttempts: failState.remainingAttempts,
              error: failState.locked
                ? '連續輸錯 3 次目前密碼，已暫停修改密碼 15 分鐘'
                : `目前密碼錯誤（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }

        await clearRateLimit(rateKey);

        if (String(targetUser.role || '').toLowerCase() === 'admin') {
          const isDupAdminPin = await hasDuplicateAdminPin(newPin, targetUser.id, targetUser.login_code);
          if (isDupAdminPin) {
            return {
              statusCode: 409,
              headers,
              body: JSON.stringify({ success: false, error: '新密碼不適用，請更改' })
            };
          }
        }

        const updatedRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(targetUser.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ login_pin: newPin })
        });

        if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
          return {
            statusCode: 500,
            headers,
            body: JSON.stringify({ success: false, error: '更新密碼失敗，請稍後再試' })
          };
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            message: '密碼已成功更新'
          })
        };
      }

      if (action === 'set_role') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const targetId = String(body.targetId || body.userId || '').trim();
        const targetCode = String(body.targetLoginCode || body.loginCode || '').trim();
        const nextRole = body.role === 'admin' ? 'admin' : 'driver';
        const filterQuery = buildProfileFilter(targetId, targetCode);

        if (!filterQuery) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標帳號 ID 或登入編號' })
          };
        }

        if (nextRole === 'admin') {
          const existingRows = await sbRequest(`profiles?${filterQuery}&limit=1`).catch(() => []);
          const existingUser = Array.isArray(existingRows) ? existingRows[0] : null;
          if (existingUser) {
            const existingPin = extractFourDigitPin(existingUser);
            if (existingPin) {
              const isDupAdminPin = await hasDuplicateAdminPin(existingPin, existingUser.id, existingUser.login_code);
              if (isDupAdminPin) {
                return {
                  statusCode: 409,
                  headers,
                  body: JSON.stringify({ success: false, error: '新密碼不適用，請更改' })
                };
              }
            }
          }
        }

        const updated = await sbRequest(`profiles?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify({
            role: nextRole,
            is_approved: true
          })
        });

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標帳號' })
          };
        }

        invalidateProfilesCaches();
        const drivers = await fetchDriversList(true).catch(() => []);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            user: mapProfileToDriver(updated[0]),
            drivers
          })
        };
      }

      if (action === 'set_permission') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const targetId = String(body.targetId || body.userId || '').trim();
        const targetCode = String(body.targetLoginCode || body.loginCode || '').trim();
        const filterQuery = buildProfileFilter(targetId, targetCode);

        if (!filterQuery) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標帳號 ID 或登入編號' })
          };
        }

        const patchPayload = {};
        if (typeof body.isActive === 'boolean') patchPayload.is_active = body.isActive;
        if (typeof body.is_active === 'boolean') patchPayload.is_active = body.is_active;
        if (typeof body.isApproved === 'boolean') patchPayload.is_approved = body.isApproved;
        if (typeof body.is_approved === 'boolean') patchPayload.is_approved = body.is_approved;

        if (Object.keys(patchPayload).length === 0) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少要更新嘅權限狀態' })
          };
        }

        const updated = await sbRequest(`profiles?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify(patchPayload)
        });

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標帳號' })
          };
        }

        invalidateProfilesCaches();
        const drivers = await fetchDriversList(true).catch(() => []);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            user: mapProfileToDriver(updated[0]),
            drivers
          })
        };
      }

      if (action === 'create_driver' || action === 'update_driver' || action === 'delete_driver') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const d = body.driver || {};
        const loginCode = String(d.loginCode || d.login_code || '').trim();
        const name = String(d.name || d.display_name || '').trim();
        const phone = String(d.phone || '').replace(/[^\d]/g, '').replace(/^852(?=\d{8}$)/, '');
        const plate = String(d.plate || d.plate_no || '').trim().toUpperCase();
        const carType = String(d.carType || d.car_type || '混能').trim();
        const note = String(d.note || '').trim();
        const hasPinInput = [d.loginPin, d.login_pin, d.pin, d.password].some(
          (v) => v !== undefined && v !== null && String(v).trim() !== ''
        );
        const normalizedPin = normalizeDigits(d.loginPin ?? d.login_pin ?? d.pin ?? d.password ?? '').slice(0, 4);
        const isActive = typeof d.isActive === 'boolean'
          ? d.isActive
          : (typeof d.is_active === 'boolean' ? d.is_active : true);
        const isApproved = typeof d.isApproved === 'boolean'
          ? d.isApproved
          : (typeof d.is_approved === 'boolean' ? d.is_approved : true);

        if (action === 'delete_driver') {
          const filterQuery = buildProfileFilter(d.id, loginCode);
          if (!filterQuery) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少目標司機 ID 或登入編號' })
            };
          }

          await sbRequest(`profiles?${filterQuery}`, { method: 'DELETE' });
          invalidateProfilesCaches();
        const drivers = await fetchDriversList(true).catch(() => []);
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({ success: true, drivers })
          };
        }

        if (!name || !loginCode) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少司機姓名或登入編號' })
          };
        }

        if (hasPinInput && !/^\d{4}$/.test(normalizedPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '登入密碼必須為 4 位數字（0-9）' })
          };
        }

        try {
          if (action === 'create_driver') {
            if (d.role === 'admin' && /^\d{4}$/.test(normalizedPin)) {
              const isDupAdminPin = await hasDuplicateAdminPin(normalizedPin, d.id, loginCode);
              if (isDupAdminPin) {
                return {
                  statusCode: 409,
                  headers,
                  body: JSON.stringify({ success: false, error: '新密碼不適用，請更改' })
                };
              }
            }

            const insertPayload = {
              login_code: loginCode,
              display_name: name,
              phone,
              plate_no: plate,
              car_type: carType,
              note,
              role: d.role === 'admin' ? 'admin' : 'driver',
              is_active: isActive,
              is_approved: isApproved
            };
            if (/^\d{4}$/.test(normalizedPin)) {
              insertPayload.login_pin = normalizedPin;
            }
            if (isUuid(d.id)) {
              insertPayload.id = String(d.id).trim();
            }

            const created = await sbRequest('profiles', {
              method: 'POST',
              body: JSON.stringify(insertPayload)
            });
            invalidateProfilesCaches();
        const drivers = await fetchDriversList(true).catch(() => []);
            return {
              statusCode: 200,
              headers,
              body: JSON.stringify({
                success: true,
                driver: mapProfileToDriver(Array.isArray(created) ? created[0] : created),
                drivers
              })
            };
          }

          const filterQuery = buildProfileFilter(d.id, loginCode);
          if (!filterQuery) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少要更新嘅司機 ID 或登入編號' })
            };
          }

          if (d.role === 'admin') {
            let effectivePin = /^\d{4}$/.test(normalizedPin) ? normalizedPin : '';
            let excludeIdVal = String(d.id || '').trim();
            let excludeCodeVal = loginCode;
            if (!effectivePin || !isUuid(excludeIdVal)) {
              const existingRows = await sbRequest(`profiles?${filterQuery}&limit=1`).catch(() => []);
              const existingUser = Array.isArray(existingRows) ? existingRows[0] : null;
              if (existingUser) {
                if (!effectivePin) effectivePin = extractFourDigitPin(existingUser);
                if (!isUuid(excludeIdVal) && existingUser.id) excludeIdVal = String(existingUser.id).trim();
                if (!excludeCodeVal && existingUser.login_code) excludeCodeVal = String(existingUser.login_code).trim();
              }
            }
            if (/^\d{4}$/.test(effectivePin)) {
              const isDupAdminPin = await hasDuplicateAdminPin(effectivePin, excludeIdVal, excludeCodeVal);
              if (isDupAdminPin) {
                return {
                  statusCode: 409,
                  headers,
                  body: JSON.stringify({ success: false, error: '新密碼不適用，請更改' })
                };
              }
            }
          }

          const updatePayload = {
            login_code: loginCode,
            display_name: name,
            phone,
            plate_no: plate,
            car_type: carType,
            note,
            role: d.role === 'admin' ? 'admin' : 'driver',
            is_active: isActive,
            is_approved: isApproved
          };
          if (/^\d{4}$/.test(normalizedPin)) {
            updatePayload.login_pin = normalizedPin;
          }

          const updated = await sbRequest(`profiles?${filterQuery}`, {
            method: 'PATCH',
            body: JSON.stringify(updatePayload)
          });
          invalidateProfilesCaches();
        const drivers = await fetchDriversList(true).catch(() => []);
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
              success: true,
              driver: mapProfileToDriver(Array.isArray(updated) ? updated[0] : updated),
              drivers
            })
          };
        } catch (dbErr) {
          return {
            statusCode: dbErr.code === '23505' ? 409 : 400,
            headers,
            body: JSON.stringify({
              success: false,
              error: formatFriendlyDbError(dbErr, '儲存司機資料失敗')
            })
          };
        }
      }

      /* ===== 司機接單直接跳到成功配對狀態；管理員接單先入配對中，按已出貨才成功配對 ===== */
      if (action === 'claim') {
        const { bookingId, driverId } = body;
        console.log('[DISPATCH DEBUG CLAIM]', { bookingId, driverId });

        if (!bookingId || !driverId || !isUuid(driverId)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少或無效嘅訂單或司機資料' })
          };
        }

        const driverRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(driverId)}&limit=1`);
        const driver = Array.isArray(driverRows) ? driverRows[0] : null;
        if (!driver || !driver.is_active || !driver.is_approved) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '司機帳號未獲批準接單' })
          };
        }

        const orderRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&limit=1`
        );
        const targetOrder = Array.isArray(orderRows) ? orderRows[0] : null;
        if (!targetOrder) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        if (!canAccountAccessOrder(driver, isTestOrderEntity(targetOrder), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: isTestOrderEntity(targetOrder) ? '測試單只供測試帳戶接單' : '測試帳戶不可接正式訂單' })
          };
        }

        const carCheck = canDriverClaimOrder(driver, targetOrder);
        if (!carCheck.ok) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: carCheck.reason })
          };
        }

        const nowIso = new Date().toISOString();
        const actorName = driver.display_name || driver.login_code || '司機';
        const isDriverAccount = String(driver.role || '').toLowerCase() === 'driver';
        const nextStatus = isDriverAccount ? 'matched' : 'matching';
        const claimLogText = isDriverAccount
          ? `已接單 · ${actorName}（司機接單）`
          : `已接單 · ${actorName}（配對中）`;
        const prevLogs = Array.isArray(targetOrder?.reassignment_logs)
          ? targetOrder.reassignment_logs
          : parseReassignmentLogsFromRow(targetOrder);
        const nextLogs = [
          ...prevLogs,
          {
            kind: 'claim',
            by: actorName,
            from: null,
            to: actorName,
            at: nowIso,
            timeLabel: formatTimeHK(nowIso),
            text: claimLogText
          }
        ];

        const baseClaimPatch = {
          status: nextStatus,
          claimed_by_profile_id: driver.id,
          claimed_by_name: driver.display_name,
          claimed_by_phone: driver.phone,
          claimed_by_plate: driver.plate_no || '',
          assigned_by_admin: !isDriverAccount,
          claimed_at: nowIso,
          matched_at: isDriverAccount ? nowIso : null,
          shipped_at: null,
          shipped_by: null
        };

        const fullClaimPatch = {
          ...baseClaimPatch,
          reassigned_by: actorName,
          reassigned_from: null,
          reassigned_to: actorName,
          reassigned_at: nowIso,
          reassignment_note: claimLogText,
          reassignment_logs: nextLogs
        };

        let updated = null;
        try {
          updated = await patchOrderSafe(
            `booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
            fullClaimPatch,
            baseClaimPatch
          );
        } catch (claimErr) {
          const errMsg = String(claimErr?.message || '');
          if (/instant_orders_status_check|violates check constraint/i.test(errMsg)) {
            const fallbackClaimedPatch = {
              ...fullClaimPatch,
              status: 'claimed',
              matched_at: isDriverAccount ? nowIso : null
            };
            const fallbackBaseClaimedPatch = {
              ...baseClaimPatch,
              status: 'claimed',
              matched_at: isDriverAccount ? nowIso : null
            };
            updated = await patchOrderSafe(
              `booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
              fallbackClaimedPatch,
              fallbackBaseClaimedPatch
            );
          } else {
            throw claimErr;
          }
        }

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({ success: false, error: '手慢一步！訂單已被接走或已取消' })
          };
        }

        const mergedClaimRow = {
          ...updated[0],
          status: updated[0].status || nextStatus,
          matched_at: isDriverAccount ? (updated[0].matched_at || nowIso) : null,
          shipped_at: null,
          shipped_by: null,
          reassignment_logs:
            Array.isArray(updated[0].reassignment_logs) && updated[0].reassignment_logs.length > 0
              ? updated[0].reassignment_logs
              : nextLogs
        };

        const formattedOrder = formatOrderForRole(mergedClaimRow, driver.role || 'driver');
        if (isDriverAccount) {
          formattedOrder.matchStatus = 'matched';
          formattedOrder.isMatched = true;
          formattedOrder.passengerStatusText = '狀態：已成功配對的士';
          formattedOrder.matchedAt = formatTimeHK(mergedClaimRow.matched_at || nowIso);
          formattedOrder.matchedAtIso = mergedClaimRow.matched_at || nowIso;
        } else {
          formattedOrder.matchStatus = 'unmatched';
          formattedOrder.isMatched = false;
          formattedOrder.passengerStatusText = '狀態：正在配對的士';
          formattedOrder.matchedAt = null;
          formattedOrder.matchedAtIso = null;
        }

        formattedOrder.statusBucket = 'claimed';
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            status: formattedOrder.status,
            statusBucket: 'claimed',
            matchStatus: formattedOrder.matchStatus,
            isMatched: formattedOrder.isMatched,
            passengerStatusText: formattedOrder.passengerStatusText,
            ...(isDriverAccount ? { matchedAt: mergedClaimRow.matched_at || nowIso } : {}),
            order: formattedOrder
          })
        };
      }

      if (action === 'complete') {
        const actorId = String(body.driverId || body.adminId || '').trim();
        const { bookingId } = body;
        if (!actorId || !bookingId || !isUuid(actorId)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少或無效嘅操作人或訂單參數' })
          };
        }

        const actorRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(actorId)}&limit=1`);
        const actor = Array.isArray(actorRows) ? actorRows[0] : null;
        if (!actor || !actor.is_active) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
          };
        }

        const orderRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&limit=1`
        );
        const targetOrder = Array.isArray(orderRows) ? orderRows[0] : null;
        if (!targetOrder) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        if (!canAccountAccessOrder(actor, isTestOrderEntity(targetOrder), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作訂單' })
          };
        }
        if (actor.role !== 'admin' && targetOrder.claimed_by_profile_id !== actor.id) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '只有接單司機或管理員可以完成此行程' })
          };
        }

        const nowIso = new Date().toISOString();
        const doneActorName = actor.display_name || actor.login_code || targetOrder.claimed_by_name || '已完成';
        const completeLogText = `已完成 · ${doneActorName}`;
        const prevLogs = Array.isArray(targetOrder?.reassignment_logs)
          ? targetOrder.reassignment_logs
          : parseReassignmentLogsFromRow(targetOrder);
        const nextLogs = [
          ...prevLogs,
          {
            kind: 'complete',
            by: doneActorName,
            from: null,
            to: null,
            at: nowIso,
            timeLabel: formatTimeHK(nowIso),
            text: completeLogText
          }
        ];

        const baseCompletePatch = {
          status: 'completed',
          completed_at: nowIso
        };

        const fullCompletePatch = {
          ...baseCompletePatch,
          completed_by: doneActorName,
          reassignment_logs: nextLogs
        };

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}`,
          fullCompletePatch,
          baseCompletePatch
        );

        const mergedCompleteRow = {
          ...(updated?.[0] || targetOrder),
          status: 'completed',
          completed_at: updated?.[0]?.completed_at || nowIso,
          completed_by: updated?.[0]?.completed_by || doneActorName,
          reassignment_logs:
            Array.isArray(updated?.[0]?.reassignment_logs) && updated[0].reassignment_logs.length > 0
              ? updated[0].reassignment_logs
              : nextLogs
        };

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(mergedCompleteRow, actor.role)
          })
        };
      }

      if (action === 'customer_cancel') {
        const cleanBookingId = String(body.bookingId || '').trim().replace(/^#/, '');
        if (!cleanBookingId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少訂單編號' })
          };
        }

        const existingRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        ).catch(() => []);
        const existingRow = Array.isArray(existingRows) ? existingRows[0] : null;
        let wasInstantAdminFollow = false;
        if (existingRow) {
          if (/(?:一口價|正價\s*\+)/i.test(String(existingRow.fare_mode || existingRow.discount_mode || ''))) {
            return {
              statusCode: 409,
              headers,
              body: JSON.stringify({
                success: false,
                fixedFareLocked: true,
                error: '如需修改或取消訂單，請直接聯絡客服'
              })
            };
          }
          const instStatusLower = String(existingRow.status || '').trim().toLowerCase();
          const instIsShipped = Boolean(existingRow.shipped_at || instStatusLower === 'shipped');
          const instIsDriverMatched = Boolean(existingRow.matched_at || ['matched', 'driver_matched', 'paired'].includes(instStatusLower));
          const instIsFinished = ['completed', 'done', 'finished', 'cancelled', 'canceled', 'cancelled_by_customer'].includes(instStatusLower);
          let claimedRole = '';
          if (!instIsShipped && !instIsDriverMatched && !instIsFinished && existingRow.claimed_by_profile_id && isUuid(existingRow.claimed_by_profile_id)) {
            const prof = await getUserProfileCached(existingRow.claimed_by_profile_id).catch(() => null);
            claimedRole = String(prof?.role || '').trim().toLowerCase();
          }
          const instLogs = parseReassignmentLogsFromRow(existingRow);
          const lastAssignLog = [...instLogs].reverse().find((l) => l && ['assign', 'reassign', 'claim', 'follow', 'release'].includes(String(l.kind || '').toLowerCase()));
          const isExplicitAdminSelfClaim = Boolean(
            !instIsShipped &&
            !instIsDriverMatched &&
            !instIsFinished &&
            (
              instStatusLower === 'matching' ||
              claimedRole === 'admin' ||
              (lastAssignLog && (lastAssignLog.kind === 'follow' || (lastAssignLog.kind === 'claim' && /配對中/.test(String(lastAssignLog.text || '')))))
            ) &&
            claimedRole !== 'driver'
          );
          wasInstantAdminFollow = isExplicitAdminSelfClaim;
          const canCustomerCancelInst = ['open', 'pending'].includes(instStatusLower) || isExplicitAdminSelfClaim;
          if (!canCustomerCancelInst) {
            return {
              statusCode: 409,
              headers,
              body: JSON.stringify({
                success: false,
                error: '此訂單已指派司機或已出貨，未能自助取消，請直接聯絡客服或跟進同事'
              })
            };
          }
        }

        const nowIso = new Date().toISOString();
        const prevInstLogs = existingRow
          ? (Array.isArray(existingRow.reassignment_logs) && existingRow.reassignment_logs.length > 0
              ? existingRow.reassignment_logs
              : parseReassignmentLogsFromRow(existingRow))
          : [];
        const nextInstCancelLogs = appendBookingDispatchLog(prevInstLogs, {
          kind: 'cancel',
          by: '客人自行取消',
          from: null,
          to: null,
          at: nowIso,
          timeLabel: formatTimeHK(nowIso),
          text: '已取消 · 客人自行取消'
        });
        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}`,
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: '客人自行取消',
            reassignment_logs: nextInstCancelLogs
          },
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: '客人自行取消'
          }
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        const targetMeta = existingRow || body;
        await Promise.allSettled([
          cleanupExternalMessagesOnCancel(targetMeta, 'instant', { isTest: isTestOrderEntity(targetMeta), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }),
          deleteCalendarEventSafe({
            eventId: existingRow?.calendar_event_id || existingRow?.google_event_id || body.eventId,
            bookingId: cleanBookingId
          })
        ]);

        const resultRow = {
          ...updated[0],
          status: 'cancelled',
          cancelled_at: updated[0].cancelled_at || nowIso,
          cancelled_by: updated[0].cancelled_by || '客人自行取消'
        };

        if (wasInstantAdminFollow) {
          await broadcastNewOrderPush(resultRow, {
            orderType: 'instant',
            isTest: isTestOrderEntity(resultRow),
            isCancelled: true
          }).catch(() => {});
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(resultRow, 'admin')
          })
        };
      }

      if (action === 'update_booking' && String(body.subAction || '').trim() === 'contacted') {
        const actorUserId = String(body.driverId || body.userId || body.adminId || '').trim();
        if (!actorUserId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少操作帳號參數' })
          };
        }
        const actorRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(actorUserId)}&limit=1`).catch(() => []);
        const actorProfile = Array.isArray(actorRows) ? actorRows[0] : null;
        if (!actorProfile || actorProfile.is_active === false) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
          };
        }
        const targetEv = await findCalendarBookingEvent({ eventId: body.eventId, bookingId: body.bookingId });
        if (!targetEv || !targetEv.id) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到對應嘅預約行程' })
          };
        }
        const formattedTarget = formatCalendarBookingEvent(targetEv);
        const isActorAdmin = String(actorProfile.role || '').toLowerCase() === 'admin';
        const myId = String(actorProfile.id || '').trim().toLowerCase();
        const myCode = String(actorProfile.login_code || '').trim().toLowerCase();
        const myName = String(actorProfile.display_name || '').trim().toLowerCase();
        const assignedId = String(formattedTarget.assignedDriverId || formattedTarget.claimedBy?.id || '').trim().toLowerCase();
        const assignedCode = String(formattedTarget.assignedDriverLoginCode || formattedTarget.claimedBy?.loginCode || '').trim().toLowerCase();
        const assignedName = String(formattedTarget.assignedDriverName || formattedTarget.claimedBy?.name || '').trim().toLowerCase();
        const isAssignedActor = Boolean(
          (myId && assignedId && myId === assignedId) ||
          (myCode && assignedCode && myCode === assignedCode) ||
          (myName && assignedName && myName === assignedName)
        );
        if (!canAccountAccessOrder(actorProfile, isTestOrderEntity(targetEv), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: isTestOrderEntity(targetEv) ? '測試單只供測試帳戶操作' : '測試帳戶不可操作正式預約單' })
          };
        }
        if (!isActorAdmin && !isAssignedActor) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此預約單並非指派給你' })
          };
        }
        const actorName = actorProfile.display_name || actorProfile.login_code || '司機';
        const nowContactIso = new Date().toISOString();
        let dbSeedLogs = [];
        try {
          const cleanEvIdForLog = String(targetEv.id || body.eventId || '').trim();
          if (cleanEvIdForLog) {
            const syncRecs = await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(cleanEvIdForLog)}&select=dispatch_logs&limit=1`);
            if (Array.isArray(syncRecs) && syncRecs[0] && Array.isArray(syncRecs[0].dispatch_logs)) {
              dbSeedLogs = syncRecs[0].dispatch_logs;
            }
          }
        } catch {}
        const updatedBooking = await updateCalendarBookingDispatch({
          eventId: targetEv.id,
          bookingId: body.bookingId,
          patch: {
            dispatchStatus: 'contacted',
            contactedAt: nowContactIso,
            contactedByName: actorName,
            driverContactRemSent: null,
            driverContactRemLastSentAt: null,
            driverContactRemCount: null,
            ...(dbSeedLogs.length > 0 ? { _existingLogs: dbSeedLogs } : {}),
            _logEntry: {
              kind: 'contacted',
              by: actorName,
              from: null,
              to: null,
              at: nowContactIso,
              timeLabel: formatTimeHK(nowContactIso),
              text: `已成功聯絡 · ${actorName}`
            }
          }
        });
        if (updatedBooking) {
          await syncBookingAuditToSyncTable(updatedBooking);
        }
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, booking: updatedBooking })
        };
      }

      const { adminId, bookingId, targetDriverLoginCode } = body;
      if (!adminId) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少操作帳號參數' })
        };
      }

      const adminAuth = await verifyAdminUser(adminId);
      if (!adminAuth.ok) {
        return {
          statusCode: adminAuth.status,
          headers,
          body: JSON.stringify({ success: false, error: adminAuth.error })
        };
      }

      if (action === 'list_bookings') {
        const rawBookings = await listCalendarBookings({ daysAhead: Number(body.daysAhead) || 4, isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD });
        const bookings = filterBookingsForProfile(rawBookings, adminAuth.adminUser, ALLOW_TEST_TO_PROD).filter(
          (bk) => !isBookingCompletedOrContacted(bk)
        );
        await enrichBookingsWithLiveHkia(bookings).catch(() => {});
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, bookings })
        };
      }

      if (action === 'cancel_booking') {
        const cleanBookingId = String(bookingId || '').trim().replace(/^#/, '');
        const cleanEventId = String(body.eventId || '').trim();
        if (!cleanBookingId && !cleanEventId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少預約編號或日曆事件 ID' })
          };
        }

        let targetEv = null;
        try {
          targetEv = await findCalendarBookingEvent({ eventId: cleanEventId, bookingId: cleanBookingId });
        } catch {}

        const priv = (targetEv && targetEv.extendedProperties && targetEv.extendedProperties.private) || {};
        const cancelActorName = adminAuth.adminUser?.display_name || adminAuth.adminUser?.login_code || '同事';
        let dbCancelLogs = [];
        try {
          const evKey = String(targetEv?.id || cleanEventId || '').trim();
          if (evKey) {
            const syncRec = await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evKey)}&select=dispatch_logs&limit=1`);
            if (Array.isArray(syncRec) && syncRec[0] && Array.isArray(syncRec[0].dispatch_logs)) dbCancelLogs = syncRec[0].dispatch_logs;
          }
        } catch {}
        if (targetEv && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(targetEv), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉取消預約單' })
          };
        }
        const cancelMeta = { ...body };
        Object.entries(priv).forEach(([k, v]) => {
          if (v !== undefined && v !== null && String(v).trim() !== '') cancelMeta[k] = v;
        });
        const cancelTasks = [
          markBookingSyncStatus({ eventId: targetEv?.id || cleanEventId, bookingId: cleanBookingId, status: 'cancelled' }),
          cleanupExternalMessagesOnCancel(cancelMeta, 'booking', { isTest: targetEv ? isTestOrderEntity(targetEv) : isTestOrderEntity(cancelMeta), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: String(priv.testRoute || cancelMeta.testRoute || '').trim().toLowerCase() }),
          deleteCalendarEventSafe({ eventId: targetEv?.id || cleanEventId, bookingId: cleanBookingId, directEventId: Boolean(targetEv?.id) })
        ];
        if (targetEv) {
          const formattedCancelBk = formatCalendarBookingEvent(targetEv);
          if (dbCancelLogs.length > 0) {
            formattedCancelBk.dispatchLogs = mergeBookingDispatchLogLists(dbCancelLogs, formattedCancelBk.dispatchLogs);
          }
          cancelTasks.push(archiveCancelledBookingToSupabase(formattedCancelBk, cancelActorName, new Date().toISOString()));
          const bkSt = String(formattedCancelBk.dispatchStatus || '').trim().toLowerCase();
          const wasBkInProg = Boolean(
            formattedCancelBk.assignedDriverName ||
            formattedCancelBk.assignedDriverId ||
            formattedCancelBk.shipped ||
            formattedCancelBk.contacted ||
            ['assigned', 'claimed', 'matched', 'matching', 'shipped', 'contacted'].includes(bkSt)
          );
          if (wasBkInProg) {
            cancelTasks.push(
              broadcastNewOrderPush(formattedCancelBk, {
                orderType: 'booking',
                isTest: isTestOrderEntity(targetEv),
                isCancelled: true
              }).catch(() => {})
            );
          }
        }
        await Promise.allSettled(cancelTasks);

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            deleted: true,
            bookingId: cleanBookingId || String(priv.bookingId || '').trim()
          })
        };
      }

      if (action === 'update_booking') {
        const subAction = String(body.subAction || 'assign').trim();
        const actorName = adminAuth.adminUser?.display_name || adminAuth.adminUser?.login_code || '同事';
        let patch = {};
        let assignedTargetUserId = '';

        if (subAction === 'claim' || subAction === 'self_claim') {
          const me = adminAuth.adminUser;
          const nowFollowIso = new Date().toISOString();
          const followActor = me.display_name || actorName;
          const lockKey = String(body.eventId || bookingId || '').trim();
          const nowLockMs = Date.now();
          const existingLock = lockKey ? bookingClaimLockMap.get(lockKey) : null;
          if (existingLock && nowLockMs - existingLock.ts < 15000 && existingLock.by !== followActor) {
            return {
              statusCode: 409,
              headers,
              body: JSON.stringify({
                success: false,
                error: `手慢一步！此預約單已被 ${existingLock.by} 接手跟進`
              })
            };
          }
          const curEvCheck = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (curEvCheck) {
            if (!canAccountAccessOrder(me, isTestOrderEntity(curEvCheck), ALLOW_TEST_TO_PROD)) {
              return {
                statusCode: 403,
                headers,
                body: JSON.stringify({ success: false, error: isTestOrderEntity(curEvCheck) ? '測試單只供測試帳戶接手' : '測試帳戶不可接手正式預約單' })
              };
            }
            const curPriv = (curEvCheck.extendedProperties && curEvCheck.extendedProperties.private) || {};
            const curSt = String(curPriv.dispatchStatus || '').trim().toLowerCase();
            const curHolder = String(curPriv.assignedDriverName || curPriv.followedByName || '').trim();
            const alreadyTaken =
              (curSt && curSt !== 'pending' && curSt !== 'open' && curSt !== 'released') ||
              Boolean(curHolder);
            if (alreadyTaken) {
              return {
                statusCode: 409,
                headers,
                body: JSON.stringify({
                  success: false,
                  error: `手慢一步！此預約單已被 ${curHolder || '其他同事'} 接手跟進或指派`
                })
              };
            }
          }
          if (lockKey) {
            bookingClaimLockMap.set(lockKey, { by: followActor, ts: nowLockMs });
          }
          patch = {
            dispatchStatus: 'assigned',
            claimedByAdmin: 'true',
            followedByName: followActor,
            followedAt: nowFollowIso,
            assignedDriverId: me.id || '',
            assignedDriverLoginCode: me.login_code || '',
            assignedDriverName: followActor,
            assignedDriverPhone: me.phone || '',
            assignedDriverPlate: me.plate_no || '',
            _logEntry: {
              kind: 'follow',
              by: followActor,
              from: null,
              to: followActor,
              at: nowFollowIso,
              timeLabel: formatTimeHK(nowFollowIso),
              text: `已接手跟進 · ${followActor}`
            }
          };
        } else if (subAction === 'assign' || subAction === 'reassign') {
          if (!targetDriverLoginCode) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少目標司機編號' })
            };
          }
          const dRows = await sbRequest(
            `profiles?login_code=ilike.${encodeURIComponent(String(targetDriverLoginCode).trim())}&limit=1`
          );
          const dUser = Array.isArray(dRows) ? dRows[0] : null;
          if (!dUser || !dUser.is_active || (dUser.role === 'driver' && !dUser.is_approved)) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '目標司機帳號未啟用或未批準' })
            };
          }
          const assignEvCheck = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (assignEvCheck && (!canAccountAccessOrder(dUser, isTestOrderEntity(assignEvCheck), ALLOW_TEST_TO_PROD) || !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(assignEvCheck), ALLOW_TEST_TO_PROD))) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '測試單與正式單不可交叉派單（測試單只可派俾測試帳戶）' })
            };
          }
          const nowAssignIso = new Date().toISOString();
          const isReassignSub = subAction === 'reassign';
          let prevDriverName = null;
          if (isReassignSub) {
            const prevEv = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
            const prevPriv = (prevEv && prevEv.extendedProperties && prevEv.extendedProperties.private) || {};
            prevDriverName = String(prevPriv.assignedDriverName || prevPriv.followedByName || '').trim() || null;
          }
          assignedTargetUserId = String(dUser.id || '').trim();
          const targetName = dUser.display_name || dUser.login_code || '司機';
          const prefixTxt = isReassignSub ? '已改派' : '已指派';
          patch = {
            dispatchStatus: 'assigned',
            claimedByAdmin: 'false',
            assignedDriverId: dUser.id || '',
            assignedDriverLoginCode: dUser.login_code || '',
            assignedDriverName: dUser.display_name,
            assignedDriverPhone: dUser.phone || '',
            assignedDriverPlate: dUser.plate_no || '',
            assignedAt: nowAssignIso,
            contactedAt: null,
            contactedByName: null,
            driverContactRemSent: null,
            driverContactRemLastSentAt: null,
            driverContactRemCount: null,
            _logEntry: {
              kind: isReassignSub ? 'reassign' : 'assign',
              by: actorName,
              from: prevDriverName,
              to: targetName,
              at: nowAssignIso,
              timeLabel: formatTimeHK(nowAssignIso),
              text: `${prefixTxt} · ${actorName} → ${targetName}`
            }
          };
        } else if (subAction === 'release') {
          const nowRelIso = new Date().toISOString();
          const prevEv = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (prevEv && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(prevEv), ALLOW_TEST_TO_PROD)) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作預約單' })
            };
          }
          const prevPriv = (prevEv && prevEv.extendedProperties && prevEv.extendedProperties.private) || {};
          const prevName = String(prevPriv.assignedDriverName || prevPriv.followedByName || '').trim() || null;
          patch = {
            dispatchStatus: 'pending',
            assignedDriverId: '',
            assignedDriverLoginCode: '',
            assignedDriverName: '',
            assignedDriverPhone: '',
            assignedDriverPlate: '',
            contactedAt: '',
            contactedByName: '',
            shippedAt: '',
            shippedByName: '',
            shippedByPhone: '',
            _logEntry: {
              kind: 'release',
              by: actorName,
              from: prevName,
              to: null,
              at: nowRelIso,
              timeLabel: formatTimeHK(nowRelIso),
              text: prevName ? `已放出 · ${actorName}（${prevName}）` : `已放出 · ${actorName}`
            }
          };
        } else if (subAction === 'update_fare') {
          const fareEvCheck = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (!fareEvCheck) {
            return {
              statusCode: 404,
              headers,
              body: JSON.stringify({ success: false, error: '搵唔到對應嘅預約單' })
            };
          }
          if (!canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(fareEvCheck), ALLOW_TEST_TO_PROD)) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作預約單' })
            };
          }
          const rawFareMode = String(body.fareMode || '').trim();
          const isFixed = Boolean(body.isFixedFare === true || body.isFixedFare === 'true' || /一口價/i.test(rawFareMode));
          const parsedFareNum = Number(String(body.estimatedFare ?? '').replace(/[^\d.]/g, ''));
          if (!rawFareMode) {
            return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: '請選擇收費模式' }) };
          }
          if (isFixed && (!Number.isFinite(parsedFareNum) || parsedFareNum < 100)) {
            return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: '一口價銀碼最少為 HK$100' }) };
          }
          const nowEditIso = new Date().toISOString();
          const cleanFareMode = isFixed ? '一口價' : rawFareMode;
          const nextEstimatedFare = isFixed ? String(Math.round(parsedFareNum)) : '';
          const fareLine = isFixed
            ? `💰 一口價：HK$${nextEstimatedFare}`
            : `💎 ${cleanFareMode}`;
          const fareEvPriv = (fareEvCheck.extendedProperties && fareEvCheck.extendedProperties.private) || {};
          const prevFareLabelBk = fareEvPriv.isFixedFare === 'true'
            ? `一口價 HK$${fareEvPriv.fixedFareAmount || fareEvPriv.estimatedFare || ''}`
            : String(fareEvPriv.feeMode || fareEvPriv.fareMode || '').trim();
          const nextFareLabelBk = isFixed ? `一口價 HK$${nextEstimatedFare}` : cleanFareMode;
          const prevDesc = String(fareEvCheck.description || '');
          const isFareDescLine = (t) => /^(?:💰\s*(?:一口價|Fixed Fare|預計車費總額|Estimated Total|預計車費|收費模式[：:]?\s*最低消費|Pricing[：:]?\s*Minimum charge).*|💎\s*.+|🔒\s*(?:如需修改或取消訂單|To modify or cancel).*)$/i.test(t);
          const rawDescLines = prevDesc.split(/\r?\n/);
          const descLines = [];
          let fareInserted = false;
          for (const line of rawDescLines) {
            const t = line.trim();
            if (isFareDescLine(t)) {
              if (!fareInserted) {
                descLines.push(fareLine);
                fareInserted = true;
              }
              continue;
            }
            descLines.push(line);
          }
          if (!fareInserted) {
            const insertIdx = descLines.findIndex(l => /^(?:🆔|\[網站預約\]|\[已接手跟進|\[已指派)/.test(l.trim()));
            if (insertIdx !== -1) descLines.splice(insertIdx, 0, fareLine);
            else descLines.push(fareLine);
          }
          const nextDesc = descLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
          const tgHtmlBk = buildFareUpdateTelegramHtml({
            orderType: 'booking',
            bookingId: bookingId || fareEvPriv.bookingId || '',
            isTest: isTestOrderEntity(fareEvCheck),
            actorName,
            prevFareLabel: prevFareLabelBk,
            nextFareLabel: nextFareLabelBk,
            baseText: nextDesc,
            isStaffOrder: fareEvPriv.isStaffOrder === 'true',
            staffName: fareEvPriv.staffName || ''
          });
          const [newBkTgMsgId, newBkWaMsgId] = await Promise.all([
            resendTelegramOnFareUpdate(
              fareEvPriv,
              'booking',
              tgHtmlBk,
              { isTest: isTestOrderEntity(fareEvCheck), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: String(fareEvPriv.testRoute || '').trim().toLowerCase() }
            ).catch(() => null),
            resendWhatsAppOnFareUpdate(
              fareEvPriv,
              'booking',
              tgHtmlBk,
              { isTest: isTestOrderEntity(fareEvCheck), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: String(fareEvPriv.testRoute || '').trim().toLowerCase() }
            ).catch(() => null)
          ]);
          let prevFareEditHistory = [];
          if (fareEvPriv.editHistory) {
            try {
              const parsedEh = JSON.parse(fareEvPriv.editHistory);
              if (Array.isArray(parsedEh)) prevFareEditHistory = parsedEh;
            } catch {}
          } else if (fareEvPriv.lastEditedBy || fareEvPriv.lastEditedAt) {
            prevFareEditHistory = [{ by: fareEvPriv.lastEditedBy || '自助修改', at: fareEvPriv.lastEditedAt || null }];
          }
          const nextFareEditHistory = [...prevFareEditHistory, { by: actorName, at: nowEditIso }].slice(-15);
          patch = {
            fareMode: cleanFareMode,
            estimatedFare: nextEstimatedFare,
            isFixedFare: isFixed ? 'true' : 'false',
            fixedFareAmount: isFixed ? nextEstimatedFare : '',
            ...(newBkTgMsgId ? { telegramMessageId: newBkTgMsgId } : {}),
            ...(newBkWaMsgId ? { whatsappMessageId: newBkWaMsgId } : {}),
            lastEditedBy: actorName,
            lastEditedAt: nowEditIso,
            editHistory: JSON.stringify(nextFareEditHistory),
            _updatedDescription: nextDesc
          };
        } else if (subAction === 'shipped') {
          const shipEvCheck = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (shipEvCheck && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(shipEvCheck), ALLOW_TEST_TO_PROD)) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作預約單' })
            };
          }
          if (shipEvCheck) {
            const shipPriv = (shipEvCheck.extendedProperties && shipEvCheck.extendedProperties.private) || {};
            const shipSt = String(shipPriv.dispatchStatus || '').trim().toLowerCase();
            if (shipSt === 'completed' || shipSt === 'cancelled' || shipSt === 'canceled' || Boolean(shipPriv.completedAt)) {
              return {
                statusCode: 409,
                headers,
                body: JSON.stringify({ success: false, error: '此預約單已完成或已取消，未能標記為已出貨' })
              };
            }
          }
          const shipper = await resolveShippedActor(adminAuth, body);
          const nowShipIso = new Date().toISOString();
          const shipActorName = shipper.name || actorName;
          const shipActorPhone = shipper.phone || String(body.actorPhone || body.adminPhone || '').trim();
          patch = {
            dispatchStatus: 'shipped',
            shippedAt: nowShipIso,
            shippedByName: shipActorName,
            shippedByPhone: shipActorPhone,
            _logEntry: {
              kind: 'shipped',
              by: shipActorName,
              from: null,
              to: null,
              at: nowShipIso,
              timeLabel: formatTimeHK(nowShipIso),
              text: `已出貨 · ${shipActorName}`
            }
          };
        } else if (subAction === 'complete') {
          const checkEv = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          if (checkEv) {
            if (!canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(checkEv), ALLOW_TEST_TO_PROD)) {
              return {
                statusCode: 403,
                headers,
                body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作預約單' })
              };
            }
            const checkPriv = (checkEv.extendedProperties && checkEv.extendedProperties.private) || {};
            const startMs = parseBookingStartMs(checkEv, checkPriv);
            if (startMs !== null && startMs > Date.now()) {
              return {
                statusCode: 409,
                headers,
                body: JSON.stringify({ success: false, error: '未到預約時間，禁止提前按完成' })
              };
            }
          }
          const nowDoneIso = new Date().toISOString();
          patch = {
            dispatchStatus: 'completed',
            completedAt: nowDoneIso,
            completedByName: actorName,
            _logEntry: {
              kind: 'complete',
              by: actorName,
              from: null,
              to: null,
              at: nowDoneIso,
              timeLabel: formatTimeHK(nowDoneIso),
              text: `已完成 · ${actorName}`
            }
          };
        } else if (subAction === 'cancel') {
          const targetEv = await findCalendarBookingEvent({ eventId: body.eventId, bookingId }).catch(() => null);
          const priv = (targetEv && targetEv.extendedProperties && targetEv.extendedProperties.private) || {};
          const nowIso = new Date().toISOString();
          let dbCancelLogs = [];
          try {
            const evKey = String(targetEv?.id || body.eventId || '').trim();
            if (evKey) {
              const syncRec = await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evKey)}&select=dispatch_logs&limit=1`);
              if (Array.isArray(syncRec) && syncRec[0] && Array.isArray(syncRec[0].dispatch_logs)) dbCancelLogs = syncRec[0].dispatch_logs;
            }
          } catch {}
          if (targetEv && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(targetEv), ALLOW_TEST_TO_PROD)) {
            return {
              statusCode: 403,
              headers,
              body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉取消預約單' })
            };
          }
          const cancelMeta = { ...body };
          Object.entries(priv).forEach(([k, v]) => {
            if (v !== undefined && v !== null && String(v).trim() !== '') cancelMeta[k] = v;
          });
          const cancelTasks = [
            markBookingSyncStatus({ eventId: targetEv?.id || body.eventId, bookingId: bookingId, status: 'cancelled' }),
            cleanupExternalMessagesOnCancel(cancelMeta, 'booking', { isTest: targetEv ? isTestOrderEntity(targetEv) : isTestOrderEntity(cancelMeta), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD, testRoute: String(priv.testRoute || cancelMeta.testRoute || '').trim().toLowerCase() }),
            deleteCalendarEventSafe({ eventId: targetEv?.id || body.eventId, bookingId, directEventId: Boolean(targetEv?.id) })
          ];
          if (targetEv) {
            const formattedCancelBk = formatCalendarBookingEvent(targetEv);
            if (dbCancelLogs.length > 0) {
              formattedCancelBk.dispatchLogs = mergeBookingDispatchLogLists(dbCancelLogs, formattedCancelBk.dispatchLogs);
            }
            cancelTasks.push(archiveCancelledBookingToSupabase(formattedCancelBk, actorName, nowIso));
            const bkSt = String(formattedCancelBk.dispatchStatus || '').trim().toLowerCase();
            const wasBkInProg = Boolean(
              formattedCancelBk.assignedDriverName ||
              formattedCancelBk.assignedDriverId ||
              formattedCancelBk.shipped ||
              formattedCancelBk.contacted ||
              ['assigned', 'claimed', 'matched', 'matching', 'shipped', 'contacted'].includes(bkSt)
            );
            if (wasBkInProg) {
              cancelTasks.push(
                broadcastNewOrderPush(formattedCancelBk, {
                  orderType: 'booking',
                  isTest: isTestOrderEntity(targetEv),
                  isCancelled: true
                }).catch(() => {})
              );
            }
          }
          await Promise.allSettled(cancelTasks);
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
              success: true,
              deleted: true,
              bookingId: String(bookingId || priv.bookingId || '').trim()
            })
          };
        } else {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '不支援嘅預約單操作' })
          };
        }

        let dbSeedLogs = [];
        try {
          const cleanEvIdForLog = String(body.eventId || '').trim();
          const cleanBkIdForLog = String(bookingId || '').trim().replace(/^#/, '');
          const filterLogQ = cleanEvIdForLog
            ? `calendar_event_id=eq.${encodeURIComponent(cleanEvIdForLog)}`
            : (cleanBkIdForLog ? `booking_id=eq.${encodeURIComponent(cleanBkIdForLog)}&status=eq.active` : '');
          if (filterLogQ) {
            const syncRecs = await sbRequest(`booking_calendar_sync?${filterLogQ}&select=dispatch_logs&limit=1`);
            if (Array.isArray(syncRecs) && syncRecs[0] && Array.isArray(syncRecs[0].dispatch_logs)) {
              dbSeedLogs = syncRecs[0].dispatch_logs;
            }
          }
        } catch {}
        if (dbSeedLogs.length > 0) {
          patch._existingLogs = dbSeedLogs;
        }

        const updatedBooking = await updateCalendarBookingDispatch({
          eventId: body.eventId,
          bookingId,
          patch
        });

        if (updatedBooking) {
          await syncBookingAuditToSyncTable(updatedBooking);
        }

        if (subAction === 'complete' && updatedBooking) {
          await markBookingSyncStatus({
            eventId: updatedBooking.id || body.eventId,
            bookingId: updatedBooking.bookingId || bookingId,
            status: 'completed'
          });
        }

        if ((subAction === 'assign' || subAction === 'reassign') && updatedBooking && assignedTargetUserId) {
          await broadcastNewOrderPush(updatedBooking, {
            orderType: 'booking',
            isTest: Boolean(updatedBooking.isTestOrder || isTestOrderEntity(updatedBooking)),
            isDriverAssigned: true,
            targetUserIds: [assignedTargetUserId]
          }).catch(() => {});
        }

        if (subAction === 'release' && updatedBooking) {
          await broadcastNewOrderPush(updatedBooking, {
            orderType: 'booking',
            isTest: Boolean(updatedBooking.isTestOrder || isTestOrderEntity(updatedBooking)),
            isReleased: true
          }).catch(() => {});
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, booking: updatedBooking })
        };
      }

      if (!bookingId) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少訂單參數' })
        };
      }

      if (action === 'assign' || action === 'reassign') {
        if (!targetDriverLoginCode) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標司機編號' })
          };
        }

        const dRows = await sbRequest(
          `profiles?login_code=ilike.${encodeURIComponent(String(targetDriverLoginCode).trim())}&limit=1`
        );
        const dUser = Array.isArray(dRows) ? dRows[0] : null;
        if (!dUser) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標司機' })
          };
        }
        if (!dUser.is_active || (dUser.role === 'driver' && !dUser.is_approved)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '目標司機帳號未啟用或未批準' })
          };
        }

        const currentRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&limit=1`
        ).catch(() => []);
        const currentOrder = Array.isArray(currentRows) ? currentRows[0] : null;
        if (currentOrder && (!canAccountAccessOrder(dUser, isTestOrderEntity(currentOrder), ALLOW_TEST_TO_PROD) || !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(currentOrder), ALLOW_TEST_TO_PROD))) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試單與正式單不可交叉派單（測試單只可派俾測試帳戶）' })
          };
        }

        const isReassign = action === 'reassign';
        const linePrefix = isReassign ? '已改派' : '已指派';
        const statusFilter = isReassign ? 'status=in.(claimed,matched,matching)' : 'status=eq.open';
        const nowIso = new Date().toISOString();
        const actorName =
          adminAuth.adminUser?.display_name ||
          adminAuth.adminUser?.login_code ||
          '管理員';
        const prevDriverName = currentOrder?.claimed_by_name || null;
        const targetDriverName = dUser.display_name || dUser.login_code || '已指派司機';
        const nextReassignNote = formatAssignLineText(linePrefix, actorName, targetDriverName);
        const cleanedRemarks = stripReassignmentTag(currentOrder?.remarks || '');
        const prevLogs = Array.isArray(currentOrder?.reassignment_logs)
          ? currentOrder.reassignment_logs
          : parseReassignmentLogsFromRow(currentOrder);
        const nextLogs = [
          ...prevLogs,
          {
            kind: isReassign ? 'reassign' : 'assign',
            by: actorName,
            from: prevDriverName,
            to: targetDriverName,
            at: nowIso,
            timeLabel: formatTimeHK(nowIso),
            text: nextReassignNote
          }
        ];

        const baseAssignPatch = {
          status: 'claimed',
          claimed_by_profile_id: dUser.id,
          claimed_by_name: dUser.display_name,
          claimed_by_phone: dUser.phone,
          claimed_by_plate: dUser.plate_no || '',
          assigned_by_admin: true,
          claimed_at: nowIso,
          remarks: cleanedRemarks
        };

        const fullPatch = {
          ...baseAssignPatch,
          reassigned_by: actorName,
          reassigned_from: prevDriverName,
          reassigned_to: targetDriverName,
          reassigned_at: nowIso,
          reassignment_note: nextReassignNote,
          reassignment_logs: nextLogs
        };

        const fallbackPatch = { ...baseAssignPatch };

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}&${statusFilter}`,
          fullPatch,
          fallbackPatch
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: isReassign
                ? '只可改派進行中（已接單）嘅訂單'
                : '訂單已被接走、已完成或已取消，未能指派'
            })
          };
        }

        const mergedUpdatedRow = {
          ...updated[0],
          reassigned_by: updated[0].reassigned_by || actorName,
          reassigned_from: updated[0].reassigned_from ?? prevDriverName,
          reassigned_to: updated[0].reassigned_to || targetDriverName,
          reassigned_at: updated[0].reassigned_at || nowIso,
          reassignment_note: updated[0].reassignment_note || nextReassignNote,
          reassignment_logs: Array.isArray(updated[0].reassignment_logs) && updated[0].reassignment_logs.length > 0
            ? updated[0].reassignment_logs
            : nextLogs,
          remarks: stripReassignmentTag(updated[0].remarks ?? cleanedRemarks)
        };

        await broadcastNewOrderPush(mergedUpdatedRow, {
          orderType: 'instant',
          isTest: isTestOrderEntity(mergedUpdatedRow),
          isDriverAssigned: true,
          targetUserIds: [String(dUser.id)]
        }).catch(() => {});

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(mergedUpdatedRow, 'admin')
          })
        };
      }

      if (action === 'update_fare') {
        const cleanBookingId = String(bookingId || '').trim().replace(/^#/, '');
        const currentRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        ).catch(() => []);
        const currentOrder = Array.isArray(currentRows) ? currentRows[0] : null;
        if (!currentOrder) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }
        if (!canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(currentOrder), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作訂單' })
          };
        }
        const rawFareMode = String(body.fareMode || '').trim();
        const isFixed = Boolean(body.isFixedFare === true || body.isFixedFare === 'true' || /一口價/i.test(rawFareMode));
        const parsedFareNum = Number(String(body.estimatedFare ?? '').replace(/[^\d.]/g, ''));
        if (!rawFareMode) {
          return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: '請選擇收費模式' }) };
        }
        if (isFixed && (!Number.isFinite(parsedFareNum) || parsedFareNum < 100)) {
          return { statusCode: 400, headers, body: JSON.stringify({ success: false, error: '一口價銀碼最少為 HK$100' }) };
        }
        const actorName = String(adminAuth.adminUser?.display_name || adminAuth.adminUser?.login_code || '管理員').trim();
        const nowEditIso = new Date().toISOString();
        const cleanFareMode = isFixed ? '一口價' : rawFareMode;
        const nextEstimatedFare = isFixed ? Math.round(parsedFareNum) : (Number(currentOrder.estimated_fare) || 0);
        const fareLine = isFixed
          ? `💰 一口價：HK$${Math.round(parsedFareNum)}`
          : `💎 收費模式：${cleanFareMode}`;
        const prevFareLabelInst = String(currentOrder.fare_mode || currentOrder.discount_mode || '').trim();
        const nextFareLabelInst = isFixed ? `一口價 HK$${Math.round(parsedFareNum)}` : cleanFareMode;
        const prevMsg = String(currentOrder.customer_message || '');
        const isFareMsgLine = (t) => /^(?:💰\s*(?:一口價|Fixed Fare|預計車費總額|Estimated Total|預計車費|收費模式[：:]?\s*最低消費|Pricing[：:]?\s*Minimum charge).*|💎\s*.+|🔒\s*(?:如需修改或取消訂單|To modify or cancel).*)$/i.test(t);
        const rawMsgLines = prevMsg ? prevMsg.split(/\r?\n/) : [];
        const msgLines = [];
        let instFareInserted = false;
        for (const line of rawMsgLines) {
          const t = line.trim();
          if (isFareMsgLine(t)) {
            if (!instFareInserted) {
              msgLines.push(fareLine);
              instFareInserted = true;
            }
            continue;
          }
          msgLines.push(line);
        }
        if (!instFareInserted) {
          msgLines.push(fareLine);
        }
        const nextMsg = msgLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
        const tgHtmlInst = buildFareUpdateTelegramHtml({
          orderType: 'instant',
          bookingId: cleanBookingId,
          isTest: isTestOrderEntity(currentOrder),
          actorName,
          prevFareLabel: prevFareLabelInst,
          nextFareLabel: nextFareLabelInst,
          baseText: nextMsg,
          isStaffOrder: Boolean(currentOrder.is_staff_order),
          staffName: currentOrder.staff_name || ''
        });
        const [newInstTgMsgId, newInstWaMsgId] = await Promise.all([
          resendTelegramOnFareUpdate(
            currentOrder,
            'instant',
            tgHtmlInst,
            { isTest: isTestOrderEntity(currentOrder), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }
          ).catch(() => null),
          resendWhatsAppOnFareUpdate(
            currentOrder,
            'instant',
            tgHtmlInst,
            { isTest: isTestOrderEntity(currentOrder), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }
          ).catch(() => null)
        ]);
        const prevLogs = Array.isArray(currentOrder.reassignment_logs) ? currentOrder.reassignment_logs : [];
        const editLog = {
          kind: 'edit',
          by: actorName,
          from: null,
          to: null,
          at: nowEditIso,
          timeLabel: formatTimeHK(nowEditIso),
          text: `已修改收費 · ${actorName} → ${isFixed ? `一口價 HK$${Math.round(parsedFareNum)}` : cleanFareMode}`
        };
        const nextLogs = [...prevLogs, editLog];
        const prevEditHistory = Array.isArray(currentOrder.edit_history) ? currentOrder.edit_history : [];
        const nextEditHistory = [...prevEditHistory, { by: actorName, at: nowEditIso }];
        const updatePayload = {
          fare_mode: cleanFareMode,
          estimated_fare: isFixed ? Math.round(parsedFareNum) : (cleanFareMode === '85折' || cleanFareMode === '9折' || cleanFareMode === '正價' || /^正價\+/.test(cleanFareMode) ? 0 : nextEstimatedFare),
          customer_message: nextMsg,
          ...(newInstTgMsgId ? { telegram_message_id: newInstTgMsgId } : {}),
          ...(newInstWaMsgId ? { whatsapp_message_id: newInstWaMsgId } : {}),
          last_edited_by: actorName,
          last_edited_at: nowEditIso,
          edit_history: nextEditHistory,
          reassignment_logs: nextLogs
        };
        let updatedRows = null;
        try {
          updatedRows = await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}`, {
            method: 'PATCH',
            body: JSON.stringify(updatePayload)
          });
        } catch (err) {
          // 若資料庫未有 fare_mode 欄位則退回只更新 estimated_fare + customer_message + reassignment_logs
          updatedRows = await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              estimated_fare: updatePayload.estimated_fare,
              customer_message: nextMsg,
              reassignment_logs: nextLogs
            })
          });
        }
        const updatedRow = (Array.isArray(updatedRows) && updatedRows[0])
          ? updatedRows[0]
          : Object.assign({}, currentOrder, updatePayload);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(updatedRow, 'admin')
          })
        };
      }

      if (action === 'shipped') {
        const cleanBookingId = String(bookingId).trim().replace(/^#/, '');
        const currentRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        ).catch(() => []);
        const currentOrder = Array.isArray(currentRows) ? currentRows[0] : null;

        if (!currentOrder) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        if (!canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(currentOrder), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作訂單' })
          };
        }
        const currentStatus = String(currentOrder.status || '').trim().toLowerCase();
        const hasAssignedDriver = Boolean(
          String(currentOrder.claimed_by_profile_id || '').trim() ||
          String(currentOrder.claimed_by_name || '').trim()
        );

        if ((currentStatus !== 'claimed' && currentStatus !== 'matched' && currentStatus !== 'matching') || !hasAssignedDriver) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: '訂單尚未接單或指派司機，請先接單／指派後再按已出貨'
            })
          };
        }

        const nowIso = new Date().toISOString();
        const shipper = await resolveShippedActor(adminAuth, body);
        const actorName = shipper.name;
        const actorPhone = shipper.phone;

        console.log('[DISPATCH DEBUG SHIPPED]', {
          bookingId: cleanBookingId,
          currentStatus,
          adminId,
          adminUser: adminAuth.adminUser?.display_name || adminAuth.adminUser?.login_code,
          shippedByUserId: body.shippedByUserId,
          shippedByName: body.shippedByName,
          resolvedActorName: actorName,
          claimedByName: currentOrder.claimed_by_name
        });

        const shippedLogText = `已出貨 · ${actorName}`;
        const prevLogs = Array.isArray(currentOrder?.reassignment_logs)
          ? currentOrder.reassignment_logs
          : parseReassignmentLogsFromRow(currentOrder);
        const nextLogs = [
          ...prevLogs,
          {
            kind: 'shipped',
            by: actorName,
            phone: actorPhone || null,
            from: null,
            to: currentOrder?.claimed_by_name || null,
            at: nowIso,
            timeLabel: formatTimeHK(nowIso),
            text: shippedLogText
          }
        ];

        const baseShippedPatch = {
          status: 'shipped',
          shipped_at: nowIso
        };

        const fullShippedPatch = {
          ...baseShippedPatch,
          shipped_by: actorName,
          shipped_by_phone: actorPhone || null,
          reassignment_logs: nextLogs
        };

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=in.(claimed,matched,matching)`,
          fullShippedPatch,
          baseShippedPatch
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({
              success: false,
              error: '訂單狀態已變更，未能標記為已出貨'
            })
          };
        }

        const mergedShippedRow = {
          ...updated[0],
          status: 'shipped',
          shipped_at: updated[0].shipped_at || nowIso,
          shipped_by: updated[0].shipped_by || actorName,
          reassignment_logs:
            Array.isArray(updated[0].reassignment_logs) && updated[0].reassignment_logs.length > 0
              ? updated[0].reassignment_logs
              : nextLogs
        };

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            status: 'shipped',
            shippedAt: mergedShippedRow.shipped_at,
            shippedByName: actorName,
            shippedByPhone: actorPhone,
            order: formatOrderForRole(mergedShippedRow, 'admin')
          })
        };
      }

      if (action === 'release') {
        const currentRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&limit=1`
        ).catch(() => []);
        const currentOrder = Array.isArray(currentRows) ? currentRows[0] : null;
        if (currentOrder && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(currentOrder), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉操作訂單' })
          };
        }
        const cleanedRemarks = stripReassignmentTag(currentOrder?.remarks || '');
        const nowIso = new Date().toISOString();
        const actorName =
          adminAuth.adminUser?.display_name ||
          adminAuth.adminUser?.login_code ||
          '管理員';
        const prevDriverName = currentOrder?.claimed_by_name || null;
        const releaseText = prevDriverName
          ? `已放出 · ${actorName}（${prevDriverName}）`
          : `已放出 · ${actorName}`;
        const prevLogs = Array.isArray(currentOrder?.reassignment_logs)
          ? currentOrder.reassignment_logs
          : parseReassignmentLogsFromRow(currentOrder);
        const nextLogs = [
          ...prevLogs,
          {
            kind: 'release',
            by: actorName,
            from: prevDriverName,
            to: null,
            at: nowIso,
            timeLabel: formatTimeHK(nowIso),
            text: releaseText
          }
        ];

        const baseReleasePatch = {
          status: 'open',
          claimed_by_profile_id: null,
          claimed_by_name: null,
          claimed_by_phone: null,
          claimed_by_plate: null,
          assigned_by_admin: false,
          claimed_at: null,
          matched_at: null,
          shipped_at: null,
          shipped_by: null,
          remarks: cleanedRemarks
        };

        const fullReleasePatch = {
          ...baseReleasePatch,
          reassigned_by: actorName,
          reassigned_from: prevDriverName,
          reassigned_to: null,
          reassigned_at: nowIso,
          reassignment_note: releaseText,
          reassignment_logs: nextLogs
        };

        const fallbackReleasePatch = { ...baseReleasePatch };

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}`,
          fullReleasePatch,
          fallbackReleasePatch
        );

        const rawReleased = Array.isArray(updated) && updated[0] ? updated[0] : null;
        const releasedOrder = rawReleased
          ? {
              ...rawReleased,
              reassignment_logs: Array.isArray(rawReleased.reassignment_logs) && rawReleased.reassignment_logs.length > 0
                ? rawReleased.reassignment_logs
                : nextLogs
            }
          : null;

        if (releasedOrder) {
          await broadcastNewOrderPush(releasedOrder, { isTest: isTestOrderEntity(releasedOrder) }).catch(() => {});
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(releasedOrder || null, 'admin')
          })
        };
      }

      if (action === 'cancel') {
        const cleanBookingId = String(bookingId).trim().replace(/^#/, '');
        const existingRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        ).catch(() => []);
        const existingRow = Array.isArray(existingRows) ? existingRows[0] : null;
        if (existingRow && !canAccountAccessOrder(adminAuth.adminUser, isTestOrderEntity(existingRow), ALLOW_TEST_TO_PROD)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '測試帳戶與正式帳戶不可交叉取消訂單' })
          };
        }

        const nowIso = new Date().toISOString();
        const requestedCancelActor = String(body.cancelledBy || body.cancelOperator || '').trim();
        const isConvertedToBooking = requestedCancelActor === '即時單轉預約單' || body.isConvertedFromInstant === true;
        const cancelActorName = isConvertedToBooking
          ? '即時單轉預約單'
          : (adminAuth.adminUser?.display_name || requestedCancelActor || '同事');

        const prevAdminCancelLogs = existingRow
          ? (Array.isArray(existingRow.reassignment_logs) && existingRow.reassignment_logs.length > 0
              ? existingRow.reassignment_logs
              : parseReassignmentLogsFromRow(existingRow))
          : [];
        const nextAdminCancelLogs = appendBookingDispatchLog(prevAdminCancelLogs, {
          kind: 'cancel',
          by: isConvertedToBooking ? '由即時單改預約單' : cancelActorName,
          from: null,
          to: null,
          at: nowIso,
          timeLabel: formatTimeHK(nowIso),
          text: isConvertedToBooking ? '已轉預約單 · 由即時單改預約單' : `已取消 · ${cancelActorName}`
        });
        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}`,
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: cancelActorName,
            reassignment_logs: nextAdminCancelLogs
          },
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: cancelActorName
          }
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        const targetMeta = existingRow || body;
        await Promise.allSettled([
          cleanupExternalMessagesOnCancel(targetMeta, 'instant', { isTest: isTestOrderEntity(targetMeta), isTestSite: IS_TEST_SITE, allowTestToProd: ALLOW_TEST_TO_PROD }),
          deleteCalendarEventSafe({
            eventId: existingRow?.calendar_event_id || existingRow?.google_event_id || body.eventId,
            bookingId: cleanBookingId
          })
        ]);

        const resultRow = {
          ...updated[0],
          status: 'cancelled',
          cancelled_at: updated[0].cancelled_at || nowIso,
          cancelled_by: updated[0].cancelled_by || cancelActorName
        };

        const prevInstSt = String(existingRow?.status || '').trim().toLowerCase();
        const wasInstInProg = Boolean(
          existingRow && (
            existingRow.claimed_by_profile_id ||
            existingRow.claimed_by_name ||
            existingRow.shipped_at ||
            ['claimed', 'matched', 'matching', 'shipped', 'in_progress'].includes(prevInstSt)
          )
        );
        if (wasInstInProg && !isConvertedToBooking) {
          await broadcastNewOrderPush(resultRow, {
            orderType: 'instant',
            isTest: isTestOrderEntity(resultRow),
            isCancelled: true
          }).catch(() => {});
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(resultRow, 'admin')
          })
        };
      }

      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '不支援嘅操作' })
      };
    }

    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ success: false, error: '只支援 GET 或 POST' })
    };
  } catch (err) {
    console.error('[DISPATCH FATAL ERROR]', {
      message: err?.message || String(err),
      stack: err?.stack || ''
    });
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: err.message || '伺服器錯誤' })
    };
  }
};
