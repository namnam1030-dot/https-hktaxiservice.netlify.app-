const webpush = require('web-push');

let googleApi = null;
try {
  googleApi = require('googleapis').google;
} catch {
  googleApi = null;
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

function getCalendarClientSafe() {
  if (!googleApi) {
    throw new Error('伺服器未載入 googleapis 套件');
  }
  if (!process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    throw new Error('未設定 GOOGLE_SERVICE_ACCOUNT 或 GOOGLE_CALENDAR_ID');
  }
  const credentials = parseServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT);
  const auth = new googleApi.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return googleApi.calendar({ version: 'v3', auth });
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
  return st === 'completed' || st === 'contacted' || Boolean(bk.contacted);
}

function mapCompletedBookingToOrderItem(bk) {
  const doneAtIso = bk.contactedAtIso || bk.assignedAtIso || bk.startIso || bk.createdAtIso || null;
  return {
    id: bk.id,
    bookingId: bk.bookingId,
    isBookingOrder: true,
    orderType: 'booking',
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
    pickup: bk.pickup || '',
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
    remarks: bk.remarks || '',
    customerName: bk.customerName || '客人',
    customerPhone: bk.customerPhone || '',
    claimedBy: bk.claimedBy || null,
    claimedAt: bk.claimedAt || null,
    claimedAtIso: bk.claimedAtIso || null,
    assignedByAdmin: Boolean(bk.assignedByAdmin),
    reassignedBy: null,
    reassignedFrom: null,
    reassignedTo: null,
    reassignedAt: null,
    reassignmentNote: null,
    reassignmentLogs: [],
    completedAt: bk.contactedAt || (doneAtIso ? formatTimeHK(doneAtIso) : '已完成'),
    completedAtIso: doneAtIso,
    completedBy: bk.contactedByName || bk.claimedBy?.name || '已聯絡／完成',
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

function formatCalendarBookingEvent(ev) {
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

  const bookingId = String(priv.bookingId || ev.id || '').trim();
  const pickup = priv.pickup || '';
  const dropoff = priv.dropoff || '';
  const summaryTitle = String(ev.summary || '').trim();

  let dispatchStatus = String(priv.dispatchStatus || '').trim().toLowerCase();
  const isReleasedPending = dispatchStatus === 'pending';

  const desc = String(ev.description || '');
  const descAssignMatch = isReleasedPending
    ? null
    : desc.match(/\[(?:已指派司機|已指派)：\s*([^\]·\n]+)(?:·\s*([^\]]+))?\]/);

  const assignedDriverName = isReleasedPending
    ? ''
    : String(
        priv.assignedDriverName ||
        (descAssignMatch && descAssignMatch[1] ? descAssignMatch[1].trim() : '') ||
        ''
      ).trim();
  const assignedDriverPhone = isReleasedPending ? '' : String(priv.assignedDriverPhone || '').trim();
  const assignedDriverPlate = isReleasedPending
    ? ''
    : String(
        priv.assignedDriverPlate ||
        (descAssignMatch && descAssignMatch[2] ? descAssignMatch[2].trim() : '') ||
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

  const contactedAtIso = isReleasedPending ? '' : (priv.contactedAt || priv.completedAt || '');
  const contactedAtDisplay = contactedAtIso ? formatTimeHK(contactedAtIso) : '';
  const contactedByName = isReleasedPending ? '' : String(priv.contactedByName || '').trim();

  if (!dispatchStatus) {
    if (contactedAtIso || contactedByName) dispatchStatus = 'contacted';
    else if (assignedDriverName) dispatchStatus = 'assigned';
    else dispatchStatus = 'pending';
  }

  const createdAtIso = priv.createdAt || priv.bookedAt || ev.created || startRaw || '';
  const assignedAtIso = isReleasedPending
    ? ''
    : String(priv.assignedAt || (assignedDriverName ? (priv.updatedAt || ev.updated || createdAtIso || '') : '')).trim();

  const fareMode = String(priv.feeMode || priv.fareMode || priv.selectedFareMode || '').trim();
  const estimatedFare =
    Number(priv.baseFare || 0) + Number(priv.tunnelFee || 0) + Number(priv.surcharge || 0) ||
    priv.estimatedFare ||
    '';

  let stopovers = priv.stopovers || [];
  if (typeof stopovers === 'string') {
    stopovers = stopovers
      .split(/[、,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const isAssignedToDriver = Boolean(
    !isReleasedPending &&
    dispatchStatus !== 'pending' &&
    (assignedDriverId || assignedDriverLoginCode || assignedDriverName)
  );

  const assignedByAdmin =
    !isAssignedToDriver
      ? false
      : priv.assignedByAdmin !== undefined
        ? priv.assignedByAdmin === true || String(priv.assignedByAdmin).toLowerCase() === 'true'
        : true;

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
    dropoff,
    stopovers,
    carType: priv.carDisplayText || priv.carType || priv.selectedCarName || '',
    fareMode,
    discountMode: fareMode,
    selectedFareMode: fareMode,
    customerMessage: priv.customerMessage || priv.summaryText || '',
    estimatedFare,
    tunnelNote: priv.tunnelNote || (Number(priv.tunnelFee || 0) > 0 ? `隧道費 $${Number(priv.tunnelFee)}` : '無'),
    passengers: priv.passengers || '-',
    luggages: priv.luggages || '-',
    remarks: priv.remarks || '',
    customerName: priv.customerName || priv.contactName || '客人',
    customerPhone: priv.phone || priv.customerPhone || '',
    isStaffOrder: priv.isStaffOrder === 'true',
    staffName: priv.staffName || '',
    assignedDriverId,
    assignedDriverLoginCode,
    assignedDriverName,
    assignedAtIso: assignedAtIso || null,
    isAssignedToDriver,
    claimedBy,
    claimedAt: assignedAtIso ? formatTimeHK(assignedAtIso) : null,
    claimedAtIso: assignedAtIso || null,
    assignedByAdmin,
    contacted: Boolean(!isReleasedPending && (contactedAtIso || contactedByName || dispatchStatus === 'contacted' || dispatchStatus === 'completed')),
    contactedAt: contactedAtDisplay,
    contactedAtIso,
    contactedByName,
    description: ev.description || '',
    htmlLink: ev.htmlLink || ''
  };
}

async function autoCompleteExpiredCalendarBookings(items, nowMs = Date.now()) {
  const list = Array.isArray(items) ? items : [];
  const nextItems = [];

  for (const ev of list) {
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const currentStatus = String(priv.dispatchStatus || '').trim().toLowerCase();
    const alreadyDone = currentStatus === 'contacted' || currentStatus === 'completed';
    const startMs = parseBookingStartMs(ev, priv);

    if (!alreadyDone && startMs !== null && startMs < nowMs) {
      try {
        const updatedEv = await updateCalendarBookingDispatch({
          eventId: ev.id,
          patch: {
            dispatchStatus: 'completed',
            contactedAt: new Date(nowMs).toISOString(),
            contactedByName: '系統自動完成'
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

async function listCalendarBookings({ daysAhead = 7 } = {}) {
  const calendar = getCalendarClientSafe();
  const now = new Date();
  const timeMin = new Date(getTodayStartHkIso()).toISOString();
  const timeMax = new Date(now.getTime() + Math.max(1, Number(daysAhead) || 7) * 24 * 60 * 60 * 1000).toISOString();

  const res = await calendar.events.list({
    calendarId: process.env.GOOGLE_CALENDAR_ID,
    timeMin,
    timeMax,
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 150
  });

  const items = Array.isArray(res.data?.items) ? res.data.items : [];
  const bookingEvents = items.filter((ev) => {
    if (!ev || ev.status === 'cancelled') return false;
    const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
    const desc = String(ev.description || '');
    return (
      priv.orderType === 'booking' ||
      Boolean(priv.bookingId) ||
      desc.includes('[網站預約]') ||
      String(ev.summary || '').startsWith('🚕')
    );
  });

  const syncedEvents = await autoCompleteExpiredCalendarBookings(bookingEvents, now.getTime());

  return syncedEvents
    .map(formatCalendarBookingEvent)
    .sort((a, b) => {
      const aMs = Date.parse(a.createdAtIso || a.startIso || '') || 0;
      const bMs = Date.parse(b.createdAtIso || b.startIso || '') || 0;
      return bMs - aMs;
    });
}

function filterBookingsForProfile(bookings, profile) {
  const list = Array.isArray(bookings) ? bookings : [];
  if (!profile) return [];
  if (String(profile.role || '').toLowerCase() === 'admin') {
    return list;
  }

  const profileId = String(profile.id || '').trim().toLowerCase();
  const profileCode = String(profile.login_code || '').trim().toLowerCase();
  const profileName = String(profile.display_name || '').trim().toLowerCase();

  return list.filter((bk) => {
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

  const targetId = cleanBookingId || cleanEventId;
  if (targetId) {
    const listRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      privateExtendedProperty: [`bookingId=${targetId}`],
      maxResults: 5
    });
    const matched = (Array.isArray(listRes.data?.items) ? listRes.data.items : []).find(
      (ev) => ev && ev.status !== 'cancelled'
    );
    if (matched) return matched;

    const searchRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      q: targetId,
      singleEvents: true,
      maxResults: 15
    });
    const fallbackMatched = (Array.isArray(searchRes.data?.items) ? searchRes.data.items : []).find((ev) => {
      if (!ev || ev.status === 'cancelled') return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      return (
        String(priv.bookingId || '').replace(/^#/, '').trim() === targetId ||
        String(ev.description || '').includes(targetId) ||
        String(ev.summary || '').includes(targetId)
      );
    });
    if (fallbackMatched) return fallbackMatched;
  }

  return null;
}

async function deleteCalendarEventSafe({ eventId, bookingId } = {}) {
  if (!googleApi || !process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    return false;
  }
  try {
    const calendar = getCalendarClientSafe();
    const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });
    if (!targetEvent || !targetEvent.id) return false;

    try {
      await calendar.events.delete({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: targetEvent.id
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

async function getSingleCalendarBooking({ eventId, bookingId }) {
  const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });
  if (!targetEvent) return null;
  const [syncedEvent] = await autoCompleteExpiredCalendarBookings([targetEvent], Date.now());
  return formatCalendarBookingEvent(syncedEvent || targetEvent);
}

async function updateCalendarBookingDispatch({ eventId, bookingId, patch = {} }) {
  const calendar = getCalendarClientSafe();
  const targetEvent = await findCalendarBookingEvent({ eventId, bookingId });

  if (!targetEvent || !targetEvent.id) {
    throw new Error('搵唔到對應嘅 Google Calendar 預約行程');
  }

  const existingPriv = (targetEvent.extendedProperties && targetEvent.extendedProperties.private) || {};
  const isRelease = patch.dispatchStatus === 'pending';
  const nowIso = new Date().toISOString();

  const mergedPriv = isRelease
    ? {
        ...existingPriv,
        dispatchStatus: 'pending',
        assignedDriverId: null,
        assignedDriverLoginCode: null,
        assignedDriverName: null,
        assignedDriverPhone: null,
        assignedDriverPlate: null,
        assignedByAdmin: false,
        assignedAt: null,
        contactedAt: null,
        contactedByName: null,
        releasedAt: nowIso
      }
    : {
        ...existingPriv,
        ...(patch.dispatchStatus !== undefined ? { dispatchStatus: String(patch.dispatchStatus) } : {}),
        ...(patch.assignedDriverId !== undefined ? { assignedDriverId: String(patch.assignedDriverId) } : {}),
        ...(patch.assignedDriverLoginCode !== undefined ? { assignedDriverLoginCode: String(patch.assignedDriverLoginCode) } : {}),
        ...(patch.assignedDriverName !== undefined ? { assignedDriverName: String(patch.assignedDriverName) } : {}),
        ...(patch.assignedDriverPhone !== undefined ? { assignedDriverPhone: String(patch.assignedDriverPhone) } : {}),
        ...(patch.assignedDriverPlate !== undefined ? { assignedDriverPlate: String(patch.assignedDriverPlate) } : {}),
        ...(patch.assignedByAdmin !== undefined ? { assignedByAdmin: Boolean(patch.assignedByAdmin) } : {}),
        ...(patch.dispatchStatus === 'assigned'
          ? { assignedAt: String(patch.assignedAt || nowIso) }
          : {}),
        ...(patch.contactedAt !== undefined ? { contactedAt: String(patch.contactedAt) } : {}),
        ...(patch.contactedByName !== undefined ? { contactedByName: String(patch.contactedByName) } : {})
      };

  let nextDescription = targetEvent.description || '';
  if (patch.dispatchStatus === 'assigned' && patch.assignedDriverName) {
    const noteLine = `[已指派：${patch.assignedDriverName}${patch.assignedDriverPlate ? ' · ' + patch.assignedDriverPlate : ''}]`;
    nextDescription = nextDescription.replace(/\n?\[(?:已指派司機|已指派)：[^\]]*\]/g, '') + `\n${noteLine}`;
  } else if (isRelease) {
    nextDescription = nextDescription
      .replace(/\n?\[(?:已指派司機|已指派)：[^\]]*\]/g, '')
      .replace(/\n?\[(?:已聯絡|預約已完成)[^\]]*\]/g, '')
      .trim();
  } else if (patch.dispatchStatus === 'contacted' || patch.dispatchStatus === 'completed') {
    const timeLabel = formatTimeHK(patch.contactedAt || nowIso) || '';
    const actorLabel = patch.contactedByName || existingPriv.contactedByName || '同事';
    const contactLine = `[已聯絡：${actorLabel}${timeLabel ? ' · ' + timeLabel : ''}]`;
    nextDescription = nextDescription.replace(/\n?\[(?:已聯絡|預約已完成)[^\]]*\]/g, '') + `\n${contactLine}`;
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

  return formatCalendarBookingEvent(patchRes.data);
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

async function cleanupExternalMessagesOnCancel(meta = {}) {
  if (process.env.SKIP_EXTERNAL_NOTIFY === 'true' || !meta) return;

  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId =
    meta.telegram_chat_id ||
    meta.tg_chat_id ||
    meta.telegramChatId ||
    meta.tgChatId ||
    process.env.TELEGRAM_CHAT_ID_INSTANT;
  const tgMsgId =
    meta.telegram_message_id ||
    meta.tg_message_id ||
    meta.telegramMessageId ||
    meta.tgMessageId ||
    '';

  const dcBotToken = process.env.DISCORD_BOT_TOKEN;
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
  const dcWebhook = process.env.DISCORD_WEBHOOK_INSTANT || '';

  const tasks = [];

  if (tgMsgId && tgToken && tgChatId) {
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
        }).catch(() => {})
      );
    }
  }

  if (dcMsgId) {
    const cleanDcMsgId = String(dcMsgId).trim();
    if (dcBotToken && dcChannelId) {
      tasks.push(
        fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(String(dcChannelId).trim())}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bot ${dcBotToken}` }
        }).catch(() => {})
      );
    } else {
      const wh = parseDiscordWebhook(dcWebhook);
      if (wh) {
        tasks.push(
          fetch(`https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
            method: 'DELETE'
          }).catch(() => {})
        );
      }
    }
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

  const supabaseUrl = process.env.SUPABASE_URL;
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

  function stripReassignmentTag(remarksText) {
    return String(remarksText || '')
      .replace(/\s*\n?\[(?:已改派|改派|已指派)[：:][^\]]*\]/g, '')
      .trim();
  }

  function formatAssignLineText(prefixLabel, actorName, targetName) {
    return targetName ? `${prefixLabel} · ${actorName} → ${targetName}` : `${prefixLabel} · ${actorName}`;
  }

  const LOG_STAGE_RANK = {
    claim: 1,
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
    if (k === 'claim' || k === 'claimed') return 'claim';
    if (k === 'release' || k === 'released') return 'release';
    if (k === 'reassign' || k === 'reassigned') return 'reassign';
    if (k === 'assign' || k === 'assigned') return 'assign';
    if (k === 'shipped' || k === 'ship') return 'shipped';
    if (k === 'complete' || k === 'completed') return 'complete';
    if (k === 'cancel' || k === 'cancelled') return 'cancel';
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
              ? `已接單 · ${row.claimed_by_name}（已成功配對）`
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

    if (statusBucketMatchesCompleted(row) && (row.completed_at || row.completed_by)) {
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
    const latest = logs.length > 0 ? logs[logs.length - 1] : null;
    if (!latest) {
      return {
        reassignedBy: null,
        reassignedFrom: null,
        reassignedTo: null,
        reassignedAt: null,
        reassignmentNote: null,
        reassignmentLogs: []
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
    if (explicitName) {
      return {
        name: explicitName,
        phone: String(body.shippedByPhone || '').trim()
      };
    }

    return {
      name: '管理員',
      phone: ''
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

    if (!userId || !endpoint || !p256dh || !auth) {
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

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ success: true, count: Array.isArray(savedRows) ? savedRows.length : 0 })
    };
  }

  async function broadcastNewOrderPush(order) {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !order) {
      return { sentCount: 0, failedCount: 0, skipped: 'missing_config' };
    }

    const bookingId = order.bookingId || order.booking_id || '新訂單';

    const activeProfiles = await sbRequest(
      'profiles?select=id,role,is_active,is_approved&limit=200'
    ).catch(() => []);

    const eligibleUserIds = new Set(
      (Array.isArray(activeProfiles) ? activeProfiles : [])
        .filter((p) => p.is_active !== false && (p.role === 'admin' || p.is_approved !== false))
        .map((p) => String(p.id))
    );

    if (eligibleUserIds.size === 0) {
      return { sentCount: 0, failedCount: 0, skipped: 'no_eligible_users' };
    }

    const subs = await sbRequest(
      'push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500'
    ).catch(() => []);

    const targetSubs = (Array.isArray(subs) ? subs : []).filter((s) =>
      eligibleUserIds.has(String(s.user_id))
    );

    if (targetSubs.length === 0) {
      return { sentCount: 0, failedCount: 0, skipped: 'no_subscriptions' };
    }

    const pickup = order.pickup || '未填起點';
    const dropoff = order.dropoff || '未填終點';
    const fareVal = order.estimatedFare ?? order.estimated_fare;
    const fareText = fareVal ? ` · 預計 $${fareVal}` : '';

    const payload = JSON.stringify({
      title: `🚨 新即時單 #${bookingId}`,
      body: `${pickup} → ${dropoff}${fareText}`,
      icon: '/icon192.jpeg',
      badge: '/icon.jpeg',
      tag: `order-${bookingId}`,
      url: '/driver.html'
    });

    const expiredEndpoints = [];
    let sentCount = 0;
    let failedCount = 0;

    await Promise.all(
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
            { TTL: 180 }
          );
          sentCount += 1;
        } catch (err) {
          failedCount += 1;
          if (err && (err.statusCode === 404 || err.statusCode === 410)) {
            expiredEndpoints.push(row.endpoint);
          }
        }
      })
    );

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

    return { sentCount, failedCount, expiredCount: expiredEndpoints.length };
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

  async function fetchDriversList() {
    const rows = await sbRequest('profiles?order=display_name.asc&limit=200');
    return (Array.isArray(rows) ? rows : []).map(mapProfileToDriver).filter(Boolean);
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

  function resolveAssignedByAdminForRow(row, isMatchedOrder) {
    if (!isMatchedOrder) return false;
    if (row && row.assigned_by_admin !== undefined && row.assigned_by_admin !== null) {
      return row.assigned_by_admin === true || String(row.assigned_by_admin).toLowerCase() === 'true';
    }
    return false;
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
    const assignedByAdmin = resolveAssignedByAdminForRow(row, isMatchedOrder);
    const isDriverClaimedOrder = Boolean(isMatchedOrder && !assignedByAdmin);

    const passengerStatusText =
      statusBucket === 'cancelled'
        ? '狀態：已取消'
        : statusBucket === 'completed'
          ? '狀態：已完成'
          : isMatchedOrder
            ? '狀態：已成功配對的士'
            : '狀態：正在配對的士';

    return {
      id: row.id,
      bookingId: row.booking_id,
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
      dropoff: row.dropoff,
      stopovers: row.stopovers || [],
      carType: row.car_type,
      fareMode,
      discountMode: fareMode,
      selectedFareMode: fareMode,
      customerMessage,
      estimatedFare: row.estimated_fare,
      tunnelNote: row.tunnel_note || '無',
      passengers: row.passengers || '-',
      luggages: row.luggages || '-',
      remarks: stripReassignmentTag(row.remarks || ''),
      customerName: row.customer_name || '客人',
      customerPhone: isAdmin || row.status !== 'open' ? row.customer_phone : null,
      isStaffOrder: Boolean(row.is_staff_order),
      staffName: row.staff_name || '',
      claimedBy,
      claimedAt: claimedAtDisplay,
      claimedAtIso: row.claimed_at || null,
      assignedByAdmin,
      isDriverClaimedOrder,
      reassignedBy: reassignInfo.reassignedBy,
      reassignedFrom: reassignInfo.reassignedFrom,
      reassignedTo: reassignInfo.reassignedTo,
      reassignedAt: reassignInfo.reassignedAt,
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
                cleanupExternalMessagesOnCancel(mergedRow),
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

      if (status === 'claimed' || status === 'matched') {
        const refRaw = row.claimed_at || row.updated_at || row.created_at;
        const refMs = refRaw ? Date.parse(refRaw) : NaN;
        if (Number.isFinite(refMs) && nowMs - refMs >= CLAIMED_TIMEOUT_MS) {
          const doneActorName = row.claimed_by_name || '系統自動完成';
          const completeLogText = `已完成 · ${doneActorName}（逾時自動完成）`;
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
              `booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=in.(claimed,matched)`,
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
        const booking = await getSingleCalendarBooking({
          eventId: publicEventId,
          bookingId: publicBookingId
        });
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

      const profiles = await sbRequest(`profiles?id=eq.${encodeURIComponent(userId)}&limit=1`);
      const profile = Array.isArray(profiles) ? profiles[0] : null;
      if (!profile || !profile.is_active) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
        };
      }

      const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

      sbRequest(`instant_orders?created_at=lt.${encodeURIComponent(sevenDaysAgoIso)}`, {
        method: 'DELETE'
      }).catch(() => {});

      const [rows, drivers, allCalendarBookings] = await Promise.all([
        sbRequest(
          `instant_orders?created_at=gte.${encodeURIComponent(sevenDaysAgoIso)}&order=created_at.desc&limit=300`
        ).catch(() => sbRequest('instant_orders?order=created_at.desc&limit=200')),
        fetchDriversList().catch(() => []),
        listCalendarBookings({ daysAhead: Number(params.daysAhead) || 7 }).catch(() => [])
      ]);

      const rawList = Array.isArray(rows) ? rows : [];
      const list = await autoEnforceInstantOrderTimeouts(rawList);
      const openRowsAll = list.filter((r) => normalizeOrderStatusBucket(r.status) === 'open');
      const isAdmin = String(profile.role || '').toLowerCase() === 'admin';

      let filteredRows = list;
      if (!isAdmin) {
        filteredRows = list.filter((r) => {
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

      const filteredProfileBookings = filterBookingsForProfile(allCalendarBookings, profile);
      const activeBookings = filteredProfileBookings.filter((bk) => !isBookingCompletedOrContacted(bk));
      const completedBookingOrders = filteredProfileBookings
        .filter((bk) => isBookingCompletedOrContacted(bk))
        .map(mapCompletedBookingToOrderItem);

      const formattedInstantOrders = filteredRows.map((r) => formatOrderForRole(r, profile.role));
      const mergedOrders = [...formattedInstantOrders, ...completedBookingOrders].sort((a, b) => {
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
          drivers,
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

        const booking = await getSingleCalendarBooking({
          eventId: cleanEventId,
          bookingId: cleanBookingId
        });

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

      if (action === 'save_push_subscription') {
        return await handleSavePushSubscription(body);
      }

      if (action === 'notify_new_order') {
        const cleanBookingId = String(
          body.order?.bookingId || body.order?.booking_id || body.bookingId || ''
        )
          .trim()
          .replace(/^#/, '');

        let orderObj = body.order || null;
        if (!orderObj && cleanBookingId) {
          const foundRows = await sbRequest(
            `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
          ).catch(() => []);
          orderObj = Array.isArray(foundRows) && foundRows[0] ? foundRows[0] : null;
        }

        if (!orderObj) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少 order 物件或找不到對應訂單' })
          };
        }

        const pushStats = await broadcastNewOrderPush(orderObj);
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

        const lockState = await checkRateLimit(rateKey);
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

        if (!/^\d{4}$/.test(inputPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入 4 位數字工作人員密碼' })
          };
        }

        const profiles = await sbRequest('profiles?is_active=eq.true&limit=300');
        const list = Array.isArray(profiles) ? profiles : [];
        const matchedStaff = list.find((p) => {
          if (!p || p.is_active === false) return false;
          if (p.role === 'driver' && p.is_approved === false) return false;
          if (loginCodeHint) {
            const hintLower = loginCodeHint.toLowerCase();
            const codeMatch = String(p.login_code || '').trim().toLowerCase() === hintLower ||
              String(p.phone || '').trim() === loginCodeHint;
            if (!codeMatch) return false;
          }
          return extractFourDigitPin(p) === inputPin;
        });

        if (!matchedStaff) {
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
              error: `工作人員密碼錯誤（還剩 ${failState.remainingAttempts} 次機會）`
            })
          };
        }

        await clearRateLimit(rateKey);
        const staffName = matchedStaff.display_name || matchedStaff.login_code || '工作人員';

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            verified: true,
            isStaffOrder: true,
            staffName,
            staffId: matchedStaff.id,
            staffLoginCode: matchedStaff.login_code || '',
            role: matchedStaff.role || 'driver'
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

        await clearRateLimit(rateKey);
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
        const lockState = await checkRateLimit(rateKey);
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

        const matches = await sbRequest(`profiles?or=(${orFilter})&limit=1`);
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

        await clearRateLimit(rateKey);
        const drivers = await fetchDriversList().catch(() => []);

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            pinVerified: true,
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

        const drivers = await fetchDriversList().catch(() => []);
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

        const drivers = await fetchDriversList().catch(() => []);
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
          const drivers = await fetchDriversList().catch(() => []);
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
            const drivers = await fetchDriversList().catch(() => []);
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
          const drivers = await fetchDriversList().catch(() => []);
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

      /* ===== 司機接單直接跳到成功配對狀態 ===== */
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
        const claimLogText = isDriverAccount
          ? `已接單 · ${actorName}（已成功配對）`
          : `已接單 · ${actorName}`;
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
          status: 'claimed',
          claimed_by_profile_id: driver.id,
          claimed_by_name: driver.display_name,
          claimed_by_phone: driver.phone,
          claimed_by_plate: driver.plate_no || '',
          assigned_by_admin: false,
          claimed_at: nowIso,
          ...(isDriverAccount ? { matched_at: nowIso } : {})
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

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
          fullClaimPatch,
          baseClaimPatch
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({ success: false, error: '手慢一步！訂單已被接走或已取消' })
          };
        }

        const mergedClaimRow = {
          ...updated[0],
          assigned_by_admin: false,
          matched_at: updated[0].matched_at || (isDriverAccount ? nowIso : null),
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
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            assignedByAdmin: formattedOrder.assignedByAdmin,
            isDriverClaimedOrder: formattedOrder.isDriverClaimedOrder,
            ...(isDriverAccount
              ? {
                  matchStatus: 'matched',
                  isMatched: true,
                  passengerStatusText: '狀態：已成功配對的士',
                  matchedAt: mergedClaimRow.matched_at || nowIso
                }
              : {}),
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

        const nowIso = new Date().toISOString();
        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}`,
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: '客人自行取消'
          },
          {
            status: 'cancelled'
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
          cleanupExternalMessagesOnCancel(targetMeta),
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

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(resultRow, 'admin')
          })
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
        const rawBookings = await listCalendarBookings({ daysAhead: Number(body.daysAhead) || 7 });
        const bookings = filterBookingsForProfile(rawBookings, adminAuth.adminUser).filter(
          (bk) => !isBookingCompletedOrContacted(bk)
        );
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
        await Promise.allSettled([
          cleanupExternalMessagesOnCancel({ ...priv, ...body }),
          deleteCalendarEventSafe({ eventId: targetEv?.id || cleanEventId, bookingId: cleanBookingId })
        ]);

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

        if (subAction === 'claim' || subAction === 'self_claim') {
          const me = adminAuth.adminUser;
          patch = {
            dispatchStatus: 'assigned',
            assignedDriverId: me.id || '',
            assignedDriverLoginCode: me.login_code || '',
            assignedDriverName: me.display_name || actorName,
            assignedDriverPhone: me.phone || '',
            assignedDriverPlate: me.plate_no || '',
            assignedByAdmin: false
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
          patch = {
            dispatchStatus: 'assigned',
            assignedDriverId: dUser.id || '',
            assignedDriverLoginCode: dUser.login_code || '',
            assignedDriverName: dUser.display_name,
            assignedDriverPhone: dUser.phone || '',
            assignedDriverPlate: dUser.plate_no || '',
            assignedByAdmin: true
          };
        } else if (subAction === 'release') {
          patch = {
            dispatchStatus: 'pending',
            assignedDriverId: '',
            assignedDriverLoginCode: '',
            assignedDriverName: '',
            assignedDriverPhone: '',
            assignedDriverPlate: '',
            assignedByAdmin: false,
            contactedAt: '',
            contactedByName: ''
          };
        } else if (subAction === 'contacted' || subAction === 'complete') {
          patch = {
            dispatchStatus: 'contacted',
            contactedAt: new Date().toISOString(),
            contactedByName: actorName
          };
        } else {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '不支援嘅預約單操作' })
          };
        }

        const updatedBooking = await updateCalendarBookingDispatch({
          eventId: body.eventId,
          bookingId,
          patch
        });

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

        const isReassign = action === 'reassign';
        const linePrefix = isReassign ? '已改派' : '已指派';
        const statusFilter = isReassign ? 'status=in.(claimed,matched)' : 'status=eq.open';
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
          assigned_by_admin: true,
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

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(mergedUpdatedRow, 'admin')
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

        const currentStatus = String(currentOrder.status || '').trim().toLowerCase();
        const hasAssignedDriver = Boolean(
          String(currentOrder.claimed_by_profile_id || '').trim() ||
          String(currentOrder.claimed_by_name || '').trim()
        );

        if ((currentStatus !== 'claimed' && currentStatus !== 'matched') || !hasAssignedDriver) {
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
          reassignment_logs: nextLogs
        };

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=in.(claimed,matched)`,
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
              assigned_by_admin: false,
              reassignment_logs: Array.isArray(rawReleased.reassignment_logs) && rawReleased.reassignment_logs.length > 0
                ? rawReleased.reassignment_logs
                : nextLogs
            }
          : null;

        if (releasedOrder) {
          await broadcastNewOrderPush(releasedOrder).catch(() => {});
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

        const nowIso = new Date().toISOString();
        const cancelActorName =
          adminAuth.adminUser?.display_name ||
          String(body.cancelledBy || body.cancelOperator || '').trim() ||
          '同事';

        const updated = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(cleanBookingId)}`,
          {
            status: 'cancelled',
            cancelled_at: nowIso,
            cancelled_by: cancelActorName
          },
          {
            status: 'cancelled'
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
          cleanupExternalMessagesOnCancel(targetMeta),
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
```[span_2](start_span)[span_2](end_span)

---

### 2. 完整版 `passenger-order.js`

```javascript
exports.handler = async function (event) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ success: false, error: '只支援 POST 請求' })
    };
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: '伺服器缺少 Supabase 設定' })
    };
  }

  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  const dbHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  async function sbRequest(path, options = {}) {
    const res = await fetch(`${cleanUrl}/rest/v1/${path}`, {
      ...options,
      headers: { ...dbHeaders, ...(options.headers || {}) }
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      throw new Error(typeof data === 'string' ? data : (data?.message || `請求失敗 (${res.status})`));
    }
    return data;
  }

  async function patchOrderSafe(path, fullPatch, fallbackPatch) {
    try {
      return await sbRequest(path, {
        method: 'PATCH',
        body: JSON.stringify(fullPatch)
      });
    } catch (err) {
      const msg = String(err?.message || '');
      if (fallbackPatch && /column|does not exist|schema cache/i.test(msg)) {
        return await sbRequest(path, {
          method: 'PATCH',
          body: JSON.stringify(fallbackPatch)
        });
      }
      throw err;
    }
  }

  function parseDiscordWebhook(url) {
    if (!url) return null;
    const match = String(url).match(/\/webhooks\/(\d+)\/([^/?#]+)/);
    return match ? { id: match[1], token: match[2] } : null;
  }

  async function cleanupExternalMessagesOnCancel(row = {}) {
    if (process.env.SKIP_EXTERNAL_NOTIFY === 'true' || !row) return;

    const tasks = [];

    const tgToken = process.env.TELEGRAM_BOT_TOKEN;
    const tgChatId =
      row.telegram_chat_id ||
      row.tg_chat_id ||
      process.env.TELEGRAM_CHAT_ID_INSTANT ||
      process.env.TELEGRAM_CHAT_ID_BOOKING ||
      '';
    const tgMsgIdRaw = row.telegram_message_id || row.tg_message_id || '';
    const parsedTgMsgId = parseInt(String(tgMsgIdRaw).trim(), 10);

    if (tgToken && tgChatId && Number.isFinite(parsedTgMsgId)) {
      tasks.push(
        fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: String(tgChatId).trim(),
            message_id: parsedTgMsgId
          })
        })
          .then(async (res) => {
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.ok) {
              console.warn('[Passenger Cancel Telegram Delete]', json?.description || res.status);
            }
          })
          .catch((e) => {
            console.warn('[Passenger Cancel Telegram Delete Error]', e?.message || e);
          })
      );
    }

    const dcMsgId = String(row.discord_message_id || row.dc_message_id || '').trim();
    const dcBotToken = process.env.DISCORD_BOT_TOKEN;
    const dcChannelId = String(row.discord_channel_id || row.dc_channel_id || '').trim();
    const dcWebhook =
      process.env.DISCORD_WEBHOOK_INSTANT ||
      process.env.DISCORD_WEBHOOK_BOOKING ||
      '';

    if (dcMsgId) {
      if (dcBotToken && dcChannelId) {
        tasks.push(
          fetch(
            `https://discord.com/api/v10/channels/${encodeURIComponent(dcChannelId)}/messages/${encodeURIComponent(dcMsgId)}`,
            {
              method: 'DELETE',
              headers: { Authorization: `Bot ${dcBotToken}` }
            }
          )
            .then((res) => {
              if (!res.ok && res.status !== 404) {
                console.warn('[Passenger Cancel Discord Bot Delete]', res.status);
              }
            })
            .catch((e) => {
              console.warn('[Passenger Cancel Discord Bot Delete Error]', e?.message || e);
            })
        );
      } else {
        const wh = parseDiscordWebhook(dcWebhook);
        if (wh) {
          tasks.push(
            fetch(
              `https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(dcMsgId)}`,
              { method: 'DELETE' }
            )
              .then((res) => {
                if (!res.ok && res.status !== 404) {
                  console.warn('[Passenger Cancel Discord Webhook Delete]', res.status);
                }
              })
              .catch((e) => {
                console.warn('[Passenger Cancel Discord Webhook Delete Error]', e?.message || e);
              })
          );
        }
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  function normalizeDigits(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length > 8 && digits.startsWith('852')) {
      return digits.slice(3);
    }
    return digits;
  }

  function isPhoneMatched(dbPhoneRaw, inputPhoneRaw) {
    const dbDigits = normalizeDigits(dbPhoneRaw);
    const inputDigits = normalizeDigits(inputPhoneRaw);
    if (!dbDigits || inputDigits.length < 4) return false;
    if (inputDigits.length === 4) {
      return dbDigits.slice(-4) === inputDigits;
    }
    return dbDigits === inputDigits;
  }

  function buildUpdatedCustomerMessage(prevRow, nextFields) {
    const pickup = nextFields.pickup ?? prevRow.pickup ?? '';
    const dropoff = nextFields.dropoff ?? prevRow.dropoff ?? '';
    const carType = nextFields.car_type ?? prevRow.car_type ?? '';
    const passengers = nextFields.passengers ?? prevRow.passengers ?? '';
    const luggages = nextFields.luggages ?? prevRow.luggages ?? '';
    const remarks = nextFields.remarks ?? prevRow.remarks ?? '';
    const estimatedFare = nextFields.estimated_fare ?? prevRow.estimated_fare ?? 0;
    const fareMode = prevRow.fare_mode || prevRow.discount_mode || '';
    const tunnelNote = prevRow.tunnel_note && prevRow.tunnel_note !== '無' ? ` （${prevRow.tunnel_note}）` : '';

    const lines = [
      '⚡ 即時訂單（已修改）',
      `📍 起點：${pickup}`,
      `🏁 終點：${dropoff}${tunnelNote}`,
      `🚘 預約車款：${carType}`
    ];
    if (passengers && passengers !== '1 人') lines.push(`👥 人數：${passengers}`);
    if (luggages && luggages !== '0 件') lines.push(`🧳 行李件數：${luggages}`);
    if (fareMode) lines.push(`💎 收費模式：${fareMode}`);
    lines.push(`💰 預計車費總額：HK$${estimatedFare}`);
    if (remarks) lines.push(`📝 備注：${remarks}`);
    return lines.join('\n');
  }

  function isOrderShipped(row) {
    if (!row || typeof row !== 'object') return false;
    const s = String(row.status || '').trim().toLowerCase();
    if (s === 'shipped' || s === 'matched' || s === 'driver_matched' || s === 'paired') {
      return true;
    }
    return Boolean(row.shipped_at || row.matched_at);
  }

  function isUnshippedMatchingRow(row) {
    if (!row || typeof row !== 'object' || isOrderShipped(row)) return false;
    const s = String(row.status || '').trim().toLowerCase();
    return (
      s === 'matching' ||
      s === 'pairing' ||
      s === 'assigned' ||
      s === 'accepted' ||
      s === 'claimed' ||
      s === 'in_progress' ||
      s === 'dispatched' ||
      s === 'dispatching'
    );
  }

  function getActiveStartTimestampIso(row) {
    return row?.claimed_at || row?.accepted_at || row?.assigned_at || row?.updated_at || row?.created_at || null;
  }

  function buildPassengerStatusText(row, isMatched, isCancelled) {
    if (isCancelled) return '狀態：已取消';
    const st = String(row?.status || '').trim().toLowerCase();
    if (st === 'completed' || st === 'done' || st === 'finished') return '狀態：已完成';
    if (isMatched) return '狀態：已成功配對的士';
    return '狀態：正在配對的士';
  }

  function formatSafeOrder(row) {
    const shipped = isOrderShipped(row);
    const statusLower = String(row.status || '').trim().toLowerCase();
    const isClaimed = shipped || statusLower === 'claimed' || statusLower === 'completed';
    const isMatched = Boolean(
      shipped ||
      statusLower === 'claimed' ||
      statusLower === 'completed' ||
      row.matched_at ||
      row.claimed_by_profile_id ||
      row.claimed_by_name
    );
    const assignedByAdmin = !isMatched
      ? false
      : row.assigned_by_admin !== undefined && row.assigned_by_admin !== null
        ? (row.assigned_by_admin === true || String(row.assigned_by_admin).toLowerCase() === 'true')
        : false;
    const isDriverClaimedOrder = Boolean(isMatched && !assignedByAdmin);
    const rawDriverPhone = isClaimed && row.claimed_by_phone
      ? normalizeDigits(row.claimed_by_phone)
      : '';
    const isCancelled = statusLower === 'cancelled' || statusLower === 'canceled' || statusLower === 'cancelled_by_customer';
    const activeStartAt = getActiveStartTimestampIso(row);

    return {
      bookingId: row.booking_id,
      status: row.status,
      matchStatus: isMatched ? 'matched' : 'unmatched',
      isMatched,
      assignedByAdmin,
      isDriverClaimedOrder,
      passengerStatusText: buildPassengerStatusText(row, isMatched, isCancelled),
      pickup: row.pickup || '',
      dropoff: row.dropoff || '',
      carType: row.car_type || '',
      fareMode: row.fare_mode || row.discount_mode || '',
      estimatedFare: row.estimated_fare,
      tunnelNote: row.tunnel_note || '無',
      passengers: row.passengers || '',
      luggages: row.luggages || '',
      remarks: row.remarks || '',
      customerName: row.customer_name || '客人',
      customerMessage: row.customer_message || '',
      canEdit: row.status === 'open',
      driverPhone: rawDriverPhone,
      driverName: isClaimed ? (row.claimed_by_name || '') : '',
      driverPlate: isClaimed ? (row.claimed_by_plate || '') : '',
      activeStartAt: activeStartAt,
      matchedAt: row.matched_at || row.claimed_at || null,
      shippedAt: row.shipped_at || row.matched_at || null,
      cancelledAt: row.cancelled_at || null,
      cancelledBy: isCancelled ? (row.cancelled_by || '客人自行取消') : null
    };
  }

  const OPEN_TIMEOUT_CANCEL_REASON = '系統自動取消（5分鐘未接單）';
  const MATCHING_TIMEOUT_CANCEL_REASON = '系統自動取消（8分鐘未出貨）';
  const OPEN_TIMEOUT_MS = 5 * 60 * 1000;
  const MATCHING_TIMEOUT_MS = 8 * 60 * 1000;
  const CLAIMED_TIMEOUT_MS = 30 * 60 * 1000;

  async function applyOrderTimeoutsIfNeeded(row) {
    if (!row || !row.booking_id) return row;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const status = String(row.status || '').trim().toLowerCase();
    const bookingIdStr = String(row.booking_id).trim();

    if (status === 'open') {
      const createdMs = row.created_at ? Date.parse(row.created_at) : NaN;
      if (Number.isFinite(createdMs) && nowMs - createdMs >= OPEN_TIMEOUT_MS) {
        try {
          const patched = await patchOrderSafe(
            `instant_orders?booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=eq.open`,
            {
              status: 'cancelled',
              cancelled_at: nowIso,
              cancelled_by: OPEN_TIMEOUT_CANCEL_REASON
            },
            {
              status: 'cancelled'
            }
          );
          const merged = {
            ...row,
            ...(Array.isArray(patched) && patched[0] ? patched[0] : {}),
            status: 'cancelled',
            cancelled_at: (Array.isArray(patched) && patched[0]?.cancelled_at) || nowIso,
            cancelled_by: (Array.isArray(patched) && patched[0]?.cancelled_by) || OPEN_TIMEOUT_CANCEL_REASON
          };
          await cleanupExternalMessagesOnCancel(merged);
          return merged;
        } catch (e) {
          console.warn('[Passenger Auto Cancel Error]', bookingIdStr, e?.message || e);
        }
      }
      return row;
    }

    if (isUnshippedMatchingRow(row)) {
      const refRaw = getActiveStartTimestampIso(row);
      const refMs = refRaw ? Date.parse(refRaw) : NaN;
      if (Number.isFinite(refMs) && nowMs - refMs >= MATCHING_TIMEOUT_MS) {
        try {
          const patched = await patchOrderSafe(
            `instant_orders?booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=eq.${encodeURIComponent(status)}`,
            {
              status: 'cancelled',
              cancelled_at: nowIso,
              cancelled_by: MATCHING_TIMEOUT_CANCEL_REASON
            },
            {
              status: 'cancelled'
            }
          );
          const merged = {
            ...row,
            ...(Array.isArray(patched) && patched[0] ? patched[0] : {}),
            status: 'cancelled',
            cancelled_at: (Array.isArray(patched) && patched[0]?.cancelled_at) || nowIso,
            cancelled_by: (Array.isArray(patched) && patched[0]?.cancelled_by) || MATCHING_TIMEOUT_CANCEL_REASON
          };
          await cleanupExternalMessagesOnCancel(merged);
          return merged;
        } catch (e) {
          console.warn('[Passenger Matching Auto Cancel Error]', bookingIdStr, e?.message || e);
        }
      }
      return row;
    }

    if (status === 'claimed') {
      const refRaw = getActiveStartTimestampIso(row);
      const refMs = refRaw ? Date.parse(refRaw) : NaN;
      if (Number.isFinite(refMs) && nowMs - refMs >= CLAIMED_TIMEOUT_MS) {
        const doneActorName = row.claimed_by_name || '系統自動完成';
        try {
          const patched = await patchOrderSafe(
            `instant_orders?booking_id=eq.${encodeURIComponent(bookingIdStr)}&status=eq.claimed`,
            {
              status: 'completed',
              completed_at: nowIso,
              completed_by: doneActorName
            },
            {
              status: 'completed',
              completed_at: nowIso
            }
          );
          return {
            ...row,
            ...(Array.isArray(patched) && patched[0] ? patched[0] : {}),
            status: 'completed',
            completed_at: (Array.isArray(patched) && patched[0]?.completed_at) || nowIso,
            completed_by: (Array.isArray(patched) && patched[0]?.completed_by) || doneActorName
          };
        } catch (e) {
          console.warn('[Passenger Auto Complete Error]', bookingIdStr, e?.message || e);
        }
      }
    }

    return row;
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const { action, bookingId, phone, updates } = body;

    const cleanBookingId = String(bookingId || '').trim().replace(/^#/, '');

    if (!cleanBookingId) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '請輸入有效嘅訂單編號' })
      };
    }

    // 0. 自動同步查詢訂單狀態（供成功頁 3 秒輪詢，不需輸入電話）
    if (action === 'status') {
      const statusRows = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
      );
      const rawStatusOrder = Array.isArray(statusRows) ? statusRows[0] : null;
      const statusOrder = rawStatusOrder ? await applyOrderTimeoutsIfNeeded(rawStatusOrder) : null;

      if (!statusOrder) {
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({ success: false, error: '搵唔到呢張訂單編號' })
        };
      }

      const safeOrder = formatSafeOrder(statusOrder);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          status: safeOrder.status,
          isMatched: safeOrder.isMatched,
          assignedByAdmin: safeOrder.assignedByAdmin,
          isDriverClaimedOrder: safeOrder.isDriverClaimedOrder,
          matchStatus: safeOrder.matchStatus,
          passengerStatusText: safeOrder.passengerStatusText,
          order: safeOrder
        })
      };
    }

    const inputDigits = normalizeDigits(phone);

    if (inputDigits.length < 4) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '請輸入有效嘅訂單編號及落單電話（或最後 4 位）' })
      };
    }

    const rows = await sbRequest(
      `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
    );
    const rawOrder = Array.isArray(rows) ? rows[0] : null;
    const order = rawOrder ? await applyOrderTimeoutsIfNeeded(rawOrder) : null;

    if (!order) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ success: false, error: '搵唔到呢張訂單編號' })
      };
    }

    if (!isPhoneMatched(order.customer_phone, phone)) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ success: false, error: '電話號碼與訂單紀錄不符' })
      };
    }

    // 1. 查詢訂單狀態
    if (action === 'lookup') {
      const safeOrder = formatSafeOrder(order);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          status: safeOrder.status,
          isMatched: safeOrder.isMatched,
          assignedByAdmin: safeOrder.assignedByAdmin,
          isDriverClaimedOrder: safeOrder.isDriverClaimedOrder,
          matchStatus: safeOrder.matchStatus,
          passengerStatusText: safeOrder.passengerStatusText,
          order: safeOrder
        })
      };
    }

    // 2. 修改訂單（僅限 open 狀態，加 status=eq.open 防撞單）
    if (action === 'update') {
      if (order.status !== 'open') {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '訂單已有同事跟進中或已結束，如需修改請直接聯絡相關同事',
            order: formatSafeOrder(order)
          })
        };
      }

      const patchData = {};
      if (updates?.pickup && String(updates.pickup).trim()) {
        patchData.pickup = String(updates.pickup).trim();
      }
      if (updates?.dropoff && String(updates.dropoff).trim()) {
        patchData.dropoff = String(updates.dropoff).trim();
      }
      if (updates?.carType && String(updates.carType).trim()) {
        patchData.car_type = String(updates.carType).trim();
      }
      if (updates?.passengers !== undefined) {
        patchData.passengers = String(updates.passengers).trim();
      }
      if (updates?.luggages !== undefined) {
        patchData.luggages = String(updates.luggages).trim();
      }
      if (updates?.remarks !== undefined) {
        patchData.remarks = String(updates.remarks).trim();
      }
      if (updates?.estimatedFare !== undefined && !Number.isNaN(Number(updates.estimatedFare))) {
        patchData.estimated_fare = Number(updates.estimatedFare);
      }

      if (Object.keys(patchData).length === 0) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '未有提供需要修改嘅欄位' })
        };
      }

      patchData.customer_message = buildUpdatedCustomerMessage(order, patchData);

      const updated = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.open`,
        {
          method: 'PATCH',
          body: JSON.stringify(patchData)
        }
      );

      if (!Array.isArray(updated) || updated.length === 0) {
        const latestRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        );
        const latestOrder = Array.isArray(latestRows) && latestRows[0] ? formatSafeOrder(latestRows[0]) : null;
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '手慢一步，訂單剛剛已有同事跟進中，如需修改請直接聯絡相關同事',
            order: latestOrder
          })
        };
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(updated[0]) })
      };
    }

    // 3. 客人自行取消訂單（open 或未出貨配對中狀態均可取消）
    if (action === 'cancel') {
      const currentRawStatus = String(order.status || '').trim();
      const canPassengerCancel = currentRawStatus === 'open' || isUnshippedMatchingRow(order);
      if (!canPassengerCancel) {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '訂單已配對司機或已結束，如需取消請直接聯絡客服',
            order: formatSafeOrder(order)
          })
        };
      }

      const nowIso = new Date().toISOString();
      const cancelled = await patchOrderSafe(
        `booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.${encodeURIComponent(currentRawStatus)}`,
        {
          status: 'cancelled',
          cancelled_at: nowIso,
          cancelled_by: '客人自行取消'
        },
        {
          status: 'cancelled'
        }
      );

      if (!Array.isArray(cancelled) || cancelled.length === 0) {
        const latestRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        );
        const latestOrder = Array.isArray(latestRows) && latestRows[0] ? formatSafeOrder(latestRows[0]) : null;
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '訂單狀態已變更，請重新查詢',
            order: latestOrder
          })
        };
      }

      const cancelledRow = {
        ...order,
        ...cancelled[0],
        status: 'cancelled',
        cancelled_at: cancelled[0].cancelled_at || nowIso,
        cancelled_by: cancelled[0].cancelled_by || '客人自行取消'
      };

      await cleanupExternalMessagesOnCancel(cancelledRow);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(cancelledRow) })
      };
    }

    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ success: false, error: '不支援嘅操作' })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: err.message || '伺服器錯誤' })
    };
  }
};
```[span_3](start_span)[span_3](end_span)

---

### 部署後快速確認
* 司機戶口按接單（`claim`）：`assigned_by_admin` 寫入 `false`，回傳 `order.assignedByAdmin === false`、`order.isDriverClaimedOrder === true`[span_4](start_span)[span_4](end_span)。
* 乘客端輪詢 `passenger-order`（`status` / `lookup`）：回傳外層及 `order` 均有 `assignedByAdmin: false`、`isDriverClaimedOrder: true`，配合 `booking-success_2.html` 就會自動撥 `tel:68815441` 並顯示「致電本單客服」[span_5](start_span)[span_5](end_span)[span_6](start_span)[span_6](end_span)。
