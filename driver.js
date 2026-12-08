const DISPATCH_API_URL = '/.netlify/functions/dispatch';
const DRIVER_ADMIN_URL = 'database.html';
const DRIVER_ADMIN_UNLOCK_KEY = 'taxi_driver_admin_unlocked_v1';
const DRIVER_ADMIN_PIN_SESSION_KEY = 'taxi_driver_admin_pin_v1';
const DEFAULT_DRIVER_ADMIN_PIN = '852852';
const DRIVERS_STORAGE_KEY = 'taxi_dispatch_drivers_v1';
const AUDIT_LOG_STORAGE_KEY = 'taxi_dispatch_audit_logs_v1';
const BOOKING_META_STORAGE_KEY = 'taxi_dispatch_booking_meta_v1';
const BOOKING_SNAPSHOT_STORAGE_KEY = 'taxi_dispatch_booking_snapshots_v1';
const BOOKING_MODIFIED_STORAGE_KEY = 'taxi_dispatch_booking_modified_v1';
const ADMIN_BADGE_SEEN_PREFIX = 'taxi_admin_status_badge_seen_v1_';
const RINGTONE_CHOICE_KEY = 'taxi_driver_ringtone_choice';
const SOUND_ENABLED_KEY = 'taxi_driver_sound_enabled';
const FONT_SCALE_KEY = 'taxi_driver_font_scale';
const VALID_FONT_SCALES = ['100%', '112%', '126%', '140%'];
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const VAPID_PUBLIC_KEY = 'BNCkGM0fP0YorW6nyZRtmdU6u1G5hZZbWUq-yMbsWfjRFVrlGpj16TFjA-J9uEE4zCLmD6k6mHjpSpKONyZNuzM';

const CLASSIC_RINGTONE_FILES = {
  classic_1: 'MSN.mp3',
  classic_2: encodeURI('msn震動.mp3'),
  classic_3: 'icq.mp3'
};

let currentUser = null;
let currentTab = 'open';
let weeklyFilter = 'all';
let orders = [];
let bookings = [];
let bookingsError = '';
let availableDrivers = [];
let activeDispatchBookingId = '';
let activeDispatchEventId = '';
let activeDispatchTargetKind = 'instant';
let activeDispatchMode = 'assign';
let activeManageBookingId = '';
let activeManageBookingEventId = '';
let activeManageTargetKind = 'instant';
let pollTimer = null;
let isVerifyingDriverAdminPin = false;
let isLoggingIn = false;
let swRegistration = null;
let latestBadgeTimestamps = {
  open: '',
  bookings: '',
  claimed: '',
  completed: '',
  cancelled: '',
  weekly_data: ''
};

let knownOrderIds = new Set();
let isFirstOrderLoad = true;
let soundEnabled = true;
let audioCtx = null;
let activeRingtoneAudio = null;

function isCurrentUserAdmin() {
  return Boolean(currentUser && String(currentUser.role || '').toLowerCase() === 'admin');
}

/* ===== 24 小時制時間正規化（避免 24:15 顯示） ===== */
function normalizeHour24(hourStr) {
  const h = String(hourStr || '').padStart(2, '0');
  return h === '24' ? '00' : h;
}

function normalize24HourTimeStr(text) {
  return String(text || '').replace(/\b24:([0-5]\d)\b/g, (_, mm) => `00:${mm}`);
}

function formatDateParts24Hk(dateObj, includeYear = false) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(dateObj);

  const map = {};
  parts.forEach(p => {
    map[p.type] = p.value;
  });

  const hh = normalizeHour24(map.hour);
  const mm = String(map.minute || '00').padStart(2, '0');
  const dd = String(map.day || '01').padStart(2, '0');
  const mo = String(map.month || '01').padStart(2, '0');
  const yyyy = String(map.year || '1970');

  if (includeYear) {
    return `${yyyy}-${mo}-${dd} ${hh}:${mm}`;
  }
  return `${mo}/${dd} ${hh}:${mm}`;
}

/* ===== 預約單本地跟進、客人修改偵測與已讀狀態 ===== */
function getBookingIdentityKey(bk) {
  if (!bk || typeof bk !== 'object') return '';
  return String(bk.id || bk.bookingId || '').trim();
}

function readBookingMetaMap() {
  try {
    const raw = localStorage.getItem(BOOKING_META_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveBookingMetaMap(map) {
  try {
    localStorage.setItem(BOOKING_META_STORAGE_KEY, JSON.stringify(map));
  } catch (e) {}
}

function updateLocalBookingMeta(bookingKey, patch, replaceMode = false) {
  if (!bookingKey) return;
  const map = readBookingMetaMap();
  const k = String(bookingKey);
  if (replaceMode) {
    map[k] = Object.assign({}, patch);
  } else {
    map[k] = Object.assign({}, map[k] || {}, patch);
  }
  saveBookingMetaMap(map);
}

function mergeBookingWithLocalMeta(bk) {
  if (!bk || typeof bk !== 'object') return bk;
  const map = readBookingMetaMap();
  const keys = [bk.id, bk.bookingId].map(v => String(v || '').trim()).filter(Boolean);
  let localPatch = {};
  for (const k of keys) {
    if (map[k]) {
      localPatch = Object.assign({}, localPatch, map[k]);
    }
  }

  const merged = Object.assign({}, bk);
  const serverStatus = String(bk.dispatchStatus || '').trim().toLowerCase();

  if (serverStatus === 'pending' && !String(bk.assignedDriverName || '').trim() && !bk.contacted) {
    if (localPatch.dispatchStatus === 'assigned' || localPatch.dispatchStatus === 'contacted') {
      if (!merged.assignedDriverName && localPatch.assignedDriverName) merged.assignedDriverName = localPatch.assignedDriverName;
      if (!merged.assignedDriverId && localPatch.assignedDriverId) merged.assignedDriverId = localPatch.assignedDriverId;
      if (!merged.assignedDriverLoginCode && localPatch.assignedDriverLoginCode) merged.assignedDriverLoginCode = localPatch.assignedDriverLoginCode;
      if (!merged.assignedDriverPlate && localPatch.assignedDriverPlate) merged.assignedDriverPlate = localPatch.assignedDriverPlate;
      if (!merged.assignedDriverPhone && localPatch.assignedDriverPhone) merged.assignedDriverPhone = localPatch.assignedDriverPhone;
      if (!merged.assignedAtIso && localPatch.assignedAtIso) merged.assignedAtIso = localPatch.assignedAtIso;
      if (!merged.contactedByName && localPatch.contactedByName) merged.contactedByName = localPatch.contactedByName;
      if (!merged.contactedAt && localPatch.contactedAt) merged.contactedAt = localPatch.contactedAt;
      merged.dispatchStatus = localPatch.dispatchStatus;
    }
    return merged;
  }

  if (!merged.assignedDriverName && localPatch.assignedDriverName) {
    merged.assignedDriverName = localPatch.assignedDriverName;
  }
  if (!merged.assignedDriverId && localPatch.assignedDriverId) {
    merged.assignedDriverId = localPatch.assignedDriverId;
  }
  if (!merged.assignedDriverLoginCode && localPatch.assignedDriverLoginCode) {
    merged.assignedDriverLoginCode = localPatch.assignedDriverLoginCode;
  }
  if (!merged.assignedDriverPlate && localPatch.assignedDriverPlate) {
    merged.assignedDriverPlate = localPatch.assignedDriverPlate;
  }
  if (!merged.assignedDriverPhone && localPatch.assignedDriverPhone) {
    merged.assignedDriverPhone = localPatch.assignedDriverPhone;
  }
  if (!merged.assignedAtIso && localPatch.assignedAtIso) {
    merged.assignedAtIso = localPatch.assignedAtIso;
  }
  if (!merged.contactedByName && localPatch.contactedByName) {
    merged.contactedByName = localPatch.contactedByName;
  }
  if (!merged.contactedAt && localPatch.contactedAt) {
    merged.contactedAt = localPatch.contactedAt;
  }
  if (localPatch.dispatchStatus && (!merged.dispatchStatus || merged.dispatchStatus === 'pending')) {
    merged.dispatchStatus = localPatch.dispatchStatus;
  }
  return merged;
}

function buildBookingSnapshotPayload(bk) {
  return {
    date: String(bk?.date || '').trim(),
    time: normalize24HourTimeStr(String(bk?.time || '').trim()),
    pickup: String(bk?.pickup || '').trim(),
    stopovers: String(bk?.stopovers || '').trim(),
    dropoff: String(bk?.dropoff || '').trim(),
    carType: String(bk?.carType || '').trim(),
    fareMode: String(bk?.fareMode || '').trim(),
    estimatedFare: String(bk?.estimatedFare ?? '').trim(),
    phone: cleanHkPhoneDigits(bk?.phone || ''),
    remarks: String(bk?.remarks || '').trim(),
    summary: String(bk?.summary || '').trim(),
    signature: JSON.stringify({
      date: String(bk?.date || '').trim(),
      time: normalize24HourTimeStr(String(bk?.time || '').trim()),
      pickup: String(bk?.pickup || '').trim(),
      stopovers: String(bk?.stopovers || '').trim(),
      dropoff: String(bk?.dropoff || '').trim(),
      carType: String(bk?.carType || '').trim(),
      fareMode: String(bk?.fareMode || '').trim(),
      estimatedFare: String(bk?.estimatedFare ?? '').trim(),
      phone: cleanHkPhoneDigits(bk?.phone || ''),
      remarks: String(bk?.remarks || '').trim(),
      summary: String(bk?.summary || '').trim()
    })
  };
}

function diffBookingSnapshots(oldSnap, newSnap) {
  const fields = [
    ['date', '預約日期'],
    ['time', '預約時間'],
    ['pickup', '起點'],
    ['stopovers', '中途站'],
    ['dropoff', '終點'],
    ['carType', '車型'],
    ['fareMode', '收費模式'],
    ['estimatedFare', '預計車費'],
    ['phone', '聯絡電話'],
    ['remarks', '備註'],
    ['summary', '行程摘要']
  ];
  const changes = [];
  for (const [key, label] of fields) {
    const prevVal = String(oldSnap?.[key] ?? '').trim();
    const nextVal = String(newSnap?.[key] ?? '').trim();
    if (prevVal !== nextVal) {
      changes.push(`${label}：${prevVal || '無'} → ${nextVal || '無'}`);
    }
  }
  return changes;
}

function readStorageJsonMap(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function writeStorageJsonMap(storageKey, map) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch (e) {}
}

function processBookingsCustomerModifications(rawBookings) {
  const list = Array.isArray(rawBookings) ? rawBookings : [];
  const snapMap = readStorageJsonMap(BOOKING_SNAPSHOT_STORAGE_KEY);
  const modMap = readStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY);
  const hasExistingSnapshots = Object.keys(snapMap).length > 0;
  const activeKeys = new Set();

  const enriched = list.map(bk => {
    const key = getBookingIdentityKey(bk);
    if (key) activeKeys.add(key);

    const newSnap = buildBookingSnapshotPayload(bk);
    const oldSnap = key ? snapMap[key] : null;
    let modRecord = key ? modMap[key] : null;

    if (key && hasExistingSnapshots && oldSnap && oldSnap.signature !== newSnap.signature) {
      const changes = diffBookingSnapshots(oldSnap, newSnap);
      const nowIso = new Date().toISOString();
      modRecord = {
        modifiedAtIso: nowIso,
        modifiedTimeText: formatNowHkShort(),
        modifiedSummary: changes.length > 0 ? changes : ['客人已更新預約單內容'],
        unread: true
      };
      modMap[key] = modRecord;
    }

    if (key) {
      snapMap[key] = newSnap;
    }

    return Object.assign({}, bk, {
      modifiedAtIso: modRecord?.modifiedAtIso || '',
      modifiedTimeText: modRecord?.modifiedTimeText || '',
      modifiedSummary: Array.isArray(modRecord?.modifiedSummary) ? modRecord.modifiedSummary : [],
      modifiedUnread: Boolean(modRecord && modRecord.unread === true)
    });
  });

  if (activeKeys.size > 0) {
    Object.keys(snapMap).forEach(k => {
      if (!activeKeys.has(k)) delete snapMap[k];
    });
    Object.keys(modMap).forEach(k => {
      if (!activeKeys.has(k)) delete modMap[k];
    });
  }

  writeStorageJsonMap(BOOKING_SNAPSHOT_STORAGE_KEY, snapMap);
  writeStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY, modMap);
  return enriched;
}

function acknowledgeBookingModified(bookingKey) {
  const key = String(bookingKey || '').trim();
  if (!key) return;
  const modMap = readStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY);
  if (modMap[key]) {
    modMap[key].unread = false;
    writeStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY, modMap);
  }
  bookings = bookings.map(bk => {
    if (getBookingIdentityKey(bk) === key) {
      return Object.assign({}, bk, { modifiedUnread: false });
    }
    return bk;
  });
  renderOrders();
}

function isBookingAssignedToCurrentUser(bk) {
  if (!bk || !currentUser) return false;
  const myId = String(currentUser.id || '').trim().toLowerCase();
  const myCode = String(currentUser.loginCode || '').trim().toLowerCase();
  const myName = String(currentUser.name || '').trim().toLowerCase();

  const dId = String(bk.assignedDriverId || bk.claimedBy?.id || '').trim().toLowerCase();
  const dCode = String(bk.assignedDriverLoginCode || bk.claimedBy?.loginCode || '').trim().toLowerCase();
  const dName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim().toLowerCase();

  return (
    (myId && dId && myId === dId) ||
    (myCode && dCode && myCode === dCode) ||
    (myName && dName && myName === dName)
  );
}

function isBookingInProgress(bk) {
  if (!bk || typeof bk !== 'object') return false;
  const st = String(bk.dispatchStatus || '').trim().toLowerCase();
  if (st === 'cancelled' || st === 'canceled' || st === 'completed' || st === 'done' || st === 'finished') {
    return false;
  }
  const hasDriver = Boolean(String(bk.assignedDriverName || bk.claimedBy?.name || '').trim());
  const isContacted = Boolean(
    bk.contacted === true ||
    st === 'contacted' ||
    String(bk.contactedAt || bk.contacted_at || '').trim() ||
    String(bk.contactedByName || bk.contacted_by || '').trim()
  );
  return hasDriver || isContacted || st === 'assigned' || st === 'claimed' || st === 'in_progress';
}

function isBookingRelevantToCurrentDriver(bk) {
  if (!bk) return false;
  const st = String(bk.dispatchStatus || '').toLowerCase();
  if (st === 'completed' || st === 'cancelled') return false;
  return !isBookingInProgress(bk) || isBookingAssignedToCurrentUser(bk);
}

function getBookingPlacedTimeMs(bk) {
  const candidates = [
    bk?.createdAtIso, bk?.created_at_iso,
    bk?.createdAt, bk?.created_at,
    bk?.bookedAt, bk?.booked_at,
    bk?.startIso
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'number' && c > 0) return c;
    const ms = Date.parse(normalize24HourTimeStr(String(c)));
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function getBookingAssignedTimeMs(bk) {
  const candidates = [
    bk?.assignedAtIso,
    bk?.assigned_at_iso,
    bk?.assignedAt,
    bk?.assigned_at,
    bk?.createdAtIso,
    bk?.created_at,
    bk?.startIso
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'number' && c > 0) return c;
    const ms = Date.parse(normalize24HourTimeStr(String(c)));
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function compareBookingsNewestPlaced(a, b) {
  return getBookingPlacedTimeMs(b) - getBookingPlacedTimeMs(a);
}

/* ===== 狀態按鍵新訊息標記（穩定基準線，防止輪詢閃爍） ===== */
function getAdminBadgeStorageKey() {
  return ADMIN_BADGE_SEEN_PREFIX + String(currentUser?.id || 'default');
}

function loadAdminBadgeSeenMap() {
  try {
    const raw = localStorage.getItem(getAdminBadgeStorageKey());
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      open: parsed.open || '',
      bookings: parsed.bookings || '',
      claimed: parsed.claimed || '',
      completed: parsed.completed || '',
      cancelled: parsed.cancelled || '',
      weekly_data: parsed.weekly_data || ''
    };
  } catch (e) {
    return { open: '', bookings: '', claimed: '', completed: '', cancelled: '', weekly_data: '' };
  }
}

function saveAdminBadgeSeenMap(seenMap) {
  try {
    localStorage.setItem(getAdminBadgeStorageKey(), JSON.stringify({
      open: seenMap.open || '',
      bookings: seenMap.bookings || '',
      claimed: seenMap.claimed || '',
      completed: seenMap.completed || '',
      cancelled: seenMap.cancelled || '',
      weekly_data: seenMap.weekly_data || ''
    }));
  } catch (e) {}
}

function getOrderStatusEventIso(order, bucketKey) {
  if (!order || typeof order !== 'object') return '';
  if (bucketKey === 'open') {
    return order.createdAtIso || order.created_at || order.updatedAt || order.updated_at || '';
  }
  if (bucketKey === 'cancelled') {
    return order.cancelledAtIso || order.cancelled_at || order.canceledAt || order.canceled_at || order.updatedAt || order.updated_at || order.createdAtIso || order.created_at || '';
  }
  if (bucketKey === 'completed') {
    return order.completedAtIso || order.completed_at || order.updatedAt || order.updated_at || order.createdAtIso || order.created_at || '';
  }
  if (bucketKey === 'claimed') {
    return order.claimedAtIso || order.claimed_at || order.updatedAt || order.updated_at || order.createdAtIso || order.created_at || '';
  }
  return order.updatedAt || order.updated_at || order.createdAtIso || order.created_at || '';
}

function setBadgeElementState(elId, hasNew, count) {
  const el = document.getElementById(elId);
  if (!el) return;
  const nextText = hasNew ? (count > 99 ? '99+' : (count > 0 ? String(count) : '新')) : '';
  const currentlyHidden = el.classList.contains('hidden');

  if (!hasNew) {
    if (!currentlyHidden) {
      el.classList.add('hidden');
      el.textContent = '';
    }
    return;
  }

  if (el.textContent !== nextText) {
    el.textContent = nextText;
  }
  if (currentlyHidden) {
    el.classList.remove('hidden');
  }
}

function applyBackendBadgeIfPresent(elId, badgeObj) {
  if (!badgeObj || typeof badgeObj !== 'object') return false;
  if (typeof badgeObj.hasNewBadge !== 'boolean') return false;
  const count = Number(badgeObj.newCount) || 0;
  setBadgeElementState(elId, badgeObj.hasNewBadge, count);
  return true;
}

function updateAdminStatusBadges(serverBadges = null) {
  if (!currentUser) {
    ['badge-open', 'badge-bookings', 'badge-claimed', 'badge-completed', 'badge-cancelled', 'badge-weekly-data']
      .forEach(id => setBadgeElementState(id, false, 0));
    return;
  }

  const seenMap = loadAdminBadgeSeenMap();
  const isAdmin = isCurrentUserAdmin();

  function evalOrderBucket(bucketKey, predicateFn) {
    const seenIso = String(seenMap[bucketKey] || '').trim();
    const seenMs = seenIso ? Date.parse(normalize24HourTimeStr(seenIso)) : 0;
    const hasSeen = !Number.isNaN(seenMs) && seenMs > 0;

    let count = 0;
    let latestMs = 0;
    let latestIso = '';

    (Array.isArray(orders) ? orders : []).forEach(o => {
      if (!predicateFn(o)) return;
      const iso = String(getOrderStatusEventIso(o, bucketKey) || '').trim();
      const parsedMs = iso ? Date.parse(normalize24HourTimeStr(iso)) : 0;
      const validMs = !Number.isNaN(parsedMs) && parsedMs > 0 ? parsedMs : 0;

      if (validMs > latestMs) {
        latestMs = validMs;
        latestIso = iso;
      }

      if (!hasSeen) {
        count += 1;
      } else if (validMs > seenMs) {
        count += 1;
      }
    });

    return {
      hasNew: count > 0,
      count,
      latestIso
    };
  }

  const openInfo = evalOrderBucket(
    'open',
    o => !isOrderCancelled(o) && String(o.status || '').toLowerCase() === 'open'
  );
  latestBadgeTimestamps.open = openInfo.latestIso;
  if (!applyBackendBadgeIfPresent('badge-open', serverBadges?.open)) {
    setBadgeElementState('badge-open', currentTab !== 'open' && openInfo.hasNew, openInfo.count);
  }

  const bookingsSeenIso = String(seenMap.bookings || '').trim();
  const bookingsSeenMs = bookingsSeenIso ? Date.parse(normalize24HourTimeStr(bookingsSeenIso)) : 0;
  const hasBookingsSeen = !Number.isNaN(bookingsSeenMs) && bookingsSeenMs > 0;

  let newBookingsCount = 0;
  let latestBookingMs = 0;
  let latestBookingIso = '';

  const targetBookings = isAdmin
    ? (Array.isArray(bookings) ? bookings : []).filter(bk => {
        if (!bk) return false;
        const st = String(bk.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled';
      })
    : (Array.isArray(bookings) ? bookings : []).filter(bk => isBookingRelevantToCurrentDriver(bk));

  targetBookings.forEach(bk => {
    const isUnreadModified = Boolean(bk.modifiedUnread);
    const modMs = bk.modifiedAtIso ? Date.parse(normalize24HourTimeStr(bk.modifiedAtIso)) : 0;
    const baseMs = isAdmin
      ? (getBookingPlacedTimeMs(bk) || 0)
      : (getBookingAssignedTimeMs(bk) || 0);
    const ms = isUnreadModified ? Math.max(modMs || 0, baseMs) : baseMs;
    const iso = isUnreadModified
      ? (bk.modifiedAtIso || '')
      : (isAdmin
          ? (bk.createdAtIso || bk.created_at || bk.startIso || '')
          : (bk.assignedAtIso || bk.createdAtIso || bk.startIso || ''));

    if (ms > latestBookingMs) {
      latestBookingMs = ms;
      latestBookingIso = iso;
    }

    if (isUnreadModified) {
      newBookingsCount += 1;
    } else if (!hasBookingsSeen) {
      newBookingsCount += 1;
    } else if (ms > bookingsSeenMs) {
      newBookingsCount += 1;
    }
  });

  latestBadgeTimestamps.bookings = latestBookingIso;

  const backendBookingsBadge = serverBadges?.bookings;
  if (backendBookingsBadge && typeof backendBookingsBadge.hasNewBadge === 'boolean') {
    const serverCount = Number(backendBookingsBadge.newCount) || 0;
    const finalHasNew = currentTab !== 'bookings' && (backendBookingsBadge.hasNewBadge || newBookingsCount > 0);
    const finalCount = Math.max(serverCount, newBookingsCount);
    setBadgeElementState('badge-bookings', finalHasNew, finalCount);
  } else {
    setBadgeElementState('badge-bookings', currentTab !== 'bookings' && newBookingsCount > 0, newBookingsCount);
  }

  const claimedInfo = evalOrderBucket(
    'claimed',
    o => {
      if (isOrderCancelled(o) || String(o.status || '').toLowerCase() !== 'claimed') return false;
      if (isAdmin) return true;
      return Boolean(o.claimedBy && currentUser && String(o.claimedBy.id) === String(currentUser.id));
    }
  );

  const completedInfo = evalOrderBucket(
    'completed',
    o => {
      if (isOrderCancelled(o) || String(o.status || '').toLowerCase() !== 'completed') return false;
      if (isAdmin) return true;
      return Boolean(o.claimedBy && currentUser && String(o.claimedBy.id) === String(currentUser.id));
    }
  );

  latestBadgeTimestamps.claimed = claimedInfo.latestIso;
  latestBadgeTimestamps.completed = completedInfo.latestIso;

  if (!applyBackendBadgeIfPresent('badge-claimed', serverBadges?.claimed)) {
    setBadgeElementState('badge-claimed', currentTab !== 'claimed' && claimedInfo.hasNew, claimedInfo.count);
  }
  if (!applyBackendBadgeIfPresent('badge-completed', serverBadges?.completed)) {
    setBadgeElementState('badge-completed', currentTab !== 'completed' && completedInfo.hasNew, completedInfo.count);
  }

  if (!isAdmin) {
    setBadgeElementState('badge-cancelled', false, 0);
    setBadgeElementState('badge-weekly-data', false, 0);
    return;
  }

  const cancelledInfo = evalOrderBucket(
    'cancelled',
    o => isOrderCancelled(o)
  );

  const weeklySeenIso = String(seenMap.weekly_data || '').trim();
  const weeklySeenMs = weeklySeenIso ? Date.parse(normalize24HourTimeStr(weeklySeenIso)) : 0;
  const hasWeeklySeen = !Number.isNaN(weeklySeenMs) && weeklySeenMs > 0;
  const cancelledLatestMs = cancelledInfo.latestIso ? Date.parse(normalize24HourTimeStr(cancelledInfo.latestIso)) : 0;
  const weeklyHasNew =
    currentTab !== 'weekly' &&
    cancelledInfo.hasNew &&
    (!hasWeeklySeen ||
      !cancelledLatestMs ||
      cancelledLatestMs > weeklySeenMs);

  latestBadgeTimestamps.cancelled = cancelledInfo.latestIso;
  latestBadgeTimestamps.weekly_data = cancelledInfo.latestIso;

  if (!applyBackendBadgeIfPresent('badge-cancelled', serverBadges?.cancelled)) {
    setBadgeElementState('badge-cancelled', !(currentTab === 'weekly' && weeklyFilter === 'cancelled') && cancelledInfo.hasNew, cancelledInfo.count);
  }
  if (!applyBackendBadgeIfPresent('badge-weekly-data', serverBadges?.weekly_data)) {
    setBadgeElementState('badge-weekly-data', weeklyHasNew, weeklyHasNew ? cancelledInfo.count : 0);
  }
}

function markAdminBadgeSeen(bucketKey) {
  if (!currentUser || !bucketKey) return;
  if (!['open', 'bookings', 'claimed', 'completed'].includes(bucketKey) && !isCurrentUserAdmin()) return;
  const seenMap = loadAdminBadgeSeenMap();
  const latestIso = String(latestBadgeTimestamps[bucketKey] || '').trim();
  const prevIso = String(seenMap[bucketKey] || '').trim();
  const prevMs = prevIso ? Date.parse(normalize24HourTimeStr(prevIso)) : 0;
  const latestMs = latestIso ? Date.parse(normalize24HourTimeStr(latestIso)) : 0;
  const nowIso = new Date().toISOString();

  if (latestMs > 0 && latestMs > prevMs) {
    seenMap[bucketKey] = latestIso;
  } else if (!prevMs) {
    seenMap[bucketKey] = latestMs > 0 ? latestIso : nowIso;
  }

  saveAdminBadgeSeenMap(seenMap);
  updateAdminStatusBadges();
}

/* ===== 乘客車款要求與司機接單限制規則 ===== */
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
    order.carType,
    order.car_type,
    order.vehicleRequirement,
    order.vehicle_requirement,
    order.customerMessage,
    order.customer_message,
    order.summaryText,
    order.summary_text,
    order.orderSummary,
    order.order_summary,
    order.remarks,
    order.remark,
    order.note
  ]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    .map(v => String(v))
    .join('\n');

  if (/接受\s*混能\s*以上\s*任何\s*車款|混能\s*以上.*任何\s*車/i.test(combinedText)) {
    return { mode: 'all', specificCar: '' };
  }

  if (/接受\s*任何\s*五\s*\/\s*六\s*人\s*車款|任何\s*五\s*\/\s*六\s*人\s*車|五\s*\/\s*六\s*人\s*車款/i.test(combinedText)) {
    return { mode: 'exclude_hybrid', specificCar: '' };
  }

  const rawCarType = String(order.carType || order.car_type || '').trim();
  const specificMatch = combinedText.match(/(?:只接受|指明只接受|只限|指定車款[：:]?|預約車款[：:]?)\s*([^\n，,。；;]+)/i);
  const targetCar = (specificMatch && specificMatch[1] ? specificMatch[1] : rawCarType).trim();

  if (targetCar && !/^(?:任何|不限|全部|all)$/i.test(targetCar)) {
    return { mode: 'exact', specificCar: targetCar };
  }

  return { mode: 'all', specificCar: '' };
}

function evaluateDriverCarEligibility(user, order) {
  if (!user || !order) return { allowed: false, reason: '未能確認帳號資料' };
  if (String(user.role || '').toLowerCase() === 'admin') {
    return { allowed: true, reason: '' };
  }

  const driverCar = String(user.car || user.carType || user.car_type || user.plate || '').trim();
  const driverVehicleType = String(user.carType || user.car_type || user.car || '').trim();
  const rule = getOrderVehicleRequirementRule(order);

  if (rule.mode === 'all') {
    return { allowed: true, reason: '' };
  }

  if (rule.mode === 'exclude_hybrid') {
    if (isHybridCar(driverVehicleType)) {
      return {
        allowed: false,
        reason: '此單接受任何五/六人車款（混能車款不可接單）'
      };
    }
    return { allowed: true, reason: '' };
  }

  if (rule.mode === 'exact') {
    const reqCar = normalizeCarTypeText(rule.specificCar);
    const drvCar = normalizeCarTypeText(driverVehicleType || driverCar);
    const matched = Boolean(drvCar && reqCar && (drvCar === reqCar || drvCar.includes(reqCar) || reqCar.includes(drvCar)));
    if (!matched) {
      return {
        allowed: false,
        reason: `此單指明只接受「${rule.specificCar}」接單`
      };
    }
    return { allowed: true, reason: '' };
  }

  return { allowed: true, reason: '' };
}

function sanitizeFourDigitInput(inputEl) {
  if (!inputEl) return;
  const cleaned = String(inputEl.value || '').replace(/\D/g, '').slice(0, 4);
  if (inputEl.value !== cleaned) {
    inputEl.value = cleaned;
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function registerAppServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    swRegistration = reg;
    return reg;
  } catch (e) {
    return null;
  }
}

async function syncPushSubscriptionForCurrentUser() {
  if (!currentUser || !currentUser.id) return;
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return;

  try {
    if (Notification.permission === 'default') {
      await Notification.requestPermission();
    }
    if (Notification.permission !== 'granted') return;

    const reg = swRegistration || (await navigator.serviceWorker.ready);
    if (!reg || !reg.pushManager || !VAPID_PUBLIC_KEY) return;

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
    }

    if (sub) {
      await fetch(DISPATCH_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save_push_subscription',
          userId: currentUser.id,
          subscription: sub.toJSON()
        })
      });
    }
  } catch (e) {}
}

function isDriverAdminUnlockedInSession() {
  try {
    return sessionStorage.getItem(DRIVER_ADMIN_UNLOCK_KEY) === '1';
  } catch (e) {
    return false;
  }
}

function markDriverAdminUnlockedInSession(pinValue) {
  try {
    sessionStorage.setItem(DRIVER_ADMIN_UNLOCK_KEY, '1');
    if (pinValue) {
      sessionStorage.setItem(DRIVER_ADMIN_PIN_SESSION_KEY, String(pinValue).trim());
    }
  } catch (e) {}
}

function navigateToDriverAdmin() {
  window.location.href = DRIVER_ADMIN_URL;
}

function openDriverAdminWithGuard() {
  if (isDriverAdminUnlockedInSession()) {
    navigateToDriverAdmin();
    return;
  }

  const backdrop = document.getElementById('driver-admin-pin-backdrop');
  const input = document.getElementById('driver-admin-pin-input');
  const errEl = document.getElementById('driver-admin-pin-error');
  if (!backdrop) {
    navigateToDriverAdmin();
    return;
  }

  if (errEl) errEl.textContent = '';
  if (input) input.value = '';
  backdrop.classList.remove('hidden');

  setTimeout(() => {
    if (input) input.focus();
  }, 50);
}

function closeDriverAdminPinModal() {
  const backdrop = document.getElementById('driver-admin-pin-backdrop');
  const errEl = document.getElementById('driver-admin-pin-error');
  if (errEl) errEl.textContent = '';
  if (backdrop) backdrop.classList.add('hidden');
}

function handlePinBackdropClick(event) {
  if (event.target && event.target.id === 'driver-admin-pin-backdrop') {
    closeDriverAdminPinModal();
  }
}

async function verifyDriverAdminPin(pinValue) {
  const cleanPin = String(pinValue || '').trim();
  if (!cleanPin) return false;

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verifyDriverAdminPin',
        pin: cleanPin,
        userId: currentUser?.id || ''
      })
    });
    if (res.ok) {
      const data = await res.json();
      if (typeof data.valid === 'boolean') return data.valid;
      if (typeof data.success === 'boolean' && !data.error) return data.success;
    }
  } catch (e) {}

  return cleanPin === DEFAULT_DRIVER_ADMIN_PIN;
}

async function submitDriverAdminPin() {
  if (isVerifyingDriverAdminPin) return;
  const input = document.getElementById('driver-admin-pin-input');
  const errEl = document.getElementById('driver-admin-pin-error');
  const submitBtn = document.getElementById('driver-admin-pin-submit-btn');
  const pinValue = input ? input.value : '';

  if (!String(pinValue || '').trim()) {
    if (errEl) errEl.textContent = '請輸入密碼';
    if (input) input.focus();
    return;
  }

  isVerifyingDriverAdminPin = true;
  if (submitBtn) submitBtn.disabled = true;
  if (errEl) errEl.textContent = '';

  const ok = await verifyDriverAdminPin(pinValue);

  isVerifyingDriverAdminPin = false;
  if (submitBtn) submitBtn.disabled = false;

  if (ok) {
    markDriverAdminUnlockedInSession(pinValue);
    closeDriverAdminPinModal();
    navigateToDriverAdmin();
  } else {
    if (errEl) errEl.textContent = '密碼錯誤，請重新輸入';
    if (input) {
      input.select();
      input.focus();
    }
  }
}

function cleanHkPhoneDigits(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 8 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return digits;
}

function readLocalDriversFromStorage() {
  try {
    const raw = localStorage.getItem(DRIVERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveLocalDriversToStorage(list) {
  try {
    localStorage.setItem(DRIVERS_STORAGE_KEY, JSON.stringify(list));
  } catch (e) {}
}

function extractUserFourDigitPin(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const candidates = [
    raw.pin,
    raw.loginPin,
    raw.login_pin,
    raw.passcode,
    raw.password,
    raw.userPin,
    raw.user_pin
  ];
  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    const digits = String(c).replace(/\D/g, '');
    if (digits.length === 4) return digits;
  }
  return '';
}

function normalizeDriverEntry(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.isActive === false || item.is_active === false || item.active === false) return null;
  if (item.isApproved === false || item.is_approved === false || item.approved === false) return null;

  const code = String(item.loginCode || item.login_code || item.id || '').trim();
  const name = String(item.name || item.display_name || item.driverName || item.driver_name || '').trim();
  if (!code && !name) return null;

  const key = code || name;
  return {
    id: String(item.id || key),
    loginCode: code || key,
    name: name || key,
    plate: String(item.plate || item.plate_no || item.carPlate || item.car_plate || '').trim(),
    phone: String(item.phone || item.driverPhone || item.driver_phone || '').trim(),
    carType: String(item.carType || item.car_type || '').trim(),
    role: String(item.role || 'driver').trim(),
    pin: extractUserFourDigitPin(item),
    isActive: true,
    isApproved: true
  };
}

function dedupeDrivers(list) {
  const uniqueDrivers = [];
  const seen = new Set();

  (Array.isArray(list) ? list : []).forEach(raw => {
    const entry = normalizeDriverEntry(raw);
    if (!entry) return;
    const dedupeKey = `${entry.id.toLowerCase()}|${entry.loginCode.toLowerCase()}|${entry.name.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    uniqueDrivers.push(entry);
  });

  return uniqueDrivers;
}

function syncAvailableDriversFromData(data) {
  const backendLists = [
    data?.drivers,
    data?.dispatchers,
    data?.users
  ].filter(Array.isArray);

  if (backendLists.length > 0) {
    const combinedBackend = backendLists.flat();
    const cleanedBackendDrivers = dedupeDrivers(combinedBackend);
    availableDrivers = cleanedBackendDrivers;
    saveLocalDriversToStorage(cleanedBackendDrivers);
  } else {
    availableDrivers = dedupeDrivers(readLocalDriversFromStorage());
  }

  if (activeDispatchBookingId || activeDispatchEventId) {
    renderDispatchDriverOptions();
  }
}

/* ===== 狀態時間與經手人紀錄（自動只保留一週內） ===== */
function readAuditLogs() {
  try {
    const raw = localStorage.getItem(AUDIT_LOG_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const cutoff = Date.now() - SEVEN_DAYS_MS;
    let changed = false;
    Object.keys(parsed).forEach(orderKey => {
      const entry = parsed[orderKey];
      const latestTs = Math.max(
        0,
        ...Object.values(entry || {}).map(v => Number(v?.ts) || 0)
      );
      if (latestTs > 0 && latestTs < cutoff) {
        delete parsed[orderKey];
        changed = true;
      }
    });
    if (changed) saveAuditLogs(parsed);
    return parsed;
  } catch (e) {
    return {};
  }
}

function saveAuditLogs(map) {
  try {
    localStorage.setItem(AUDIT_LOG_STORAGE_KEY, JSON.stringify(map));
  } catch (e) {}
}

function formatNowHkShort() {
  return formatDateParts24Hk(new Date(), false);
}

function formatAnyTimestamp(rawTs) {
  if (!rawTs) return '';
  const str = normalize24HourTimeStr(String(rawTs).trim());
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})/);
  if (isoMatch) {
    const hh = normalizeHour24(isoMatch[4]);
    return `${isoMatch[2]}/${isoMatch[3]} ${hh}:${isoMatch[5]}`;
  }
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    return formatDateParts24Hk(d, false);
  }
  return normalize24HourTimeStr(str);
}

function recordLocalOrderAudit(bookingId, statusKey, actorName, detailNote) {
  if (!bookingId) return;
  const map = readAuditLogs();
  const key = String(bookingId);
  if (!map[key]) map[key] = {};
  map[key][statusKey] = {
    actor: actorName || currentUser?.name || '系統',
    time: formatNowHkShort(),
    ts: Date.now(),
    note: detailNote || ''
  };
  saveAuditLogs(map);
}

function extractActorNameFromValue(val) {
  if (!val) return '';
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'customer' || lower === 'passenger' || trimmed === '客人') {
      return '客人自行取消';
    }
    return trimmed;
  }
  if (typeof val === 'object') {
    const roleLower = String(val.role || val.type || '').trim().toLowerCase();
    if (roleLower === 'customer' || roleLower === 'passenger') {
      return '客人自行取消';
    }
    return String(val.name || val.displayName || val.display_name || val.username || val.id || '').trim();
  }
  return '';
}

function resolveCancelActor(order, localCancel) {
  if (
    order.cancelledByCustomer === true ||
    order.cancelled_by_customer === true ||
    String(order.cancelSource || order.cancel_source || order.source || '').trim().toLowerCase() === 'customer'
  ) {
    return '客人自行取消';
  }

  const candidateFields = [
    order.cancelledBy, order.cancelled_by,
    order.canceledBy, order.canceled_by,
    order.cancelOperator, order.cancel_operator,
    order.cancelledByAdmin, order.cancelled_by_admin,
    order.updatedBy, order.updated_by,
    order.operatorName, order.operator_name
  ];

  for (const field of candidateFields) {
    const extracted = extractActorNameFromValue(field);
    if (extracted && !/^(?:客人\s*[\/／]\s*取消人|取消人\s*[\/／]\s*客人|admin|system|null|undefined)$/i.test(extracted)) {
      return extracted;
    }
  }

  const localActor = String(localCancel?.actor || '').trim();
  if (localActor && !/^(?:客人\s*[\/／]\s*取消人|取消人\s*[\/／]\s*客人)$/i.test(localActor)) {
    return localActor;
  }

  return '未記錄取消人';
}

function getOrderAuditEntries(order) {
  const oid = String(order?.bookingId || order?.booking_id || '');
  const localMap = readAuditLogs()[oid] || {};
  const entries = [];

  const reassignedTime = formatAnyTimestamp(order.reassignedAt || order.reassigned_at || localMap.reassigned?.time);
  const reassignedActor = order.reassignedBy || order.reassigned_by || localMap.reassigned?.actor || '';
  const reassignedTarget = order.reassignedTo || order.reassigned_to || localMap.reassigned?.note || '';
  if (reassignedTime || reassignedActor) {
    entries.push({
      label: '已改派',
      actor: reassignedActor + (reassignedTarget ? ` → ${reassignedTarget}` : ''),
      time: reassignedTime
    });
  }

  const isCancelled = isOrderCancelled(order);
  const cancelledTime = formatAnyTimestamp(
    order.cancelledAt || order.cancelled_at || order.canceledAt || order.canceled_at || localMap.cancelled?.time
  );
  const cancelledActor = resolveCancelActor(order, localMap.cancelled);
  if (isCancelled || cancelledTime || localMap.cancelled?.actor) {
    entries.push({
      label: '已取消',
      actor: cancelledActor,
      time: cancelledTime || formatOrderPlacedTime(order)
    });
  }

  return entries;
}

function isOrderCancelled(order) {
  const st = String(order?.status || '').toLowerCase();
  return st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer' || order?.isCancelled === true || order?.is_cancelled === true;
}

function getOrderPlacedMs(order) {
  const candidates = [
    order?.createdAtIso, order?.created_at_iso,
    order?.timestamp, order?.createdAt, order?.created_at
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'number' && c > 0) return c;
    const t = Date.parse(normalize24HourTimeStr(String(c)));
    if (!Number.isNaN(t)) return t;
  }
  return 0;
}

function compareOrdersNewestPlaced(a, b) {
  return getOrderPlacedMs(b) - getOrderPlacedMs(a);
}

function getOrderReferenceMs(order) {
  const candidates = [
    order?.updatedAt, order?.updated_at,
    order?.completedAtIso, order?.completed_at,
    order?.cancelledAtIso, order?.cancelled_at,
    order?.claimedAtIso, order?.claimed_at,
    order?.createdAtIso, order?.created_at_iso,
    order?.timestamp, order?.createdAt, order?.created_at
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'number' && c > 0) return c;
    const t = Date.parse(normalize24HourTimeStr(String(c)));
    if (!Number.isNaN(t)) return t;
  }
  return Date.now();
}

function isWithinDays(order, days) {
  const ms = getOrderReferenceMs(order);
  const diffDays = (Date.now() - ms) / (1000 * 60 * 60 * 24);
  return diffDays <= days;
}

/* ===== 一週數據搜尋輔助 ===== */
function updateWeeklyClearSearchBtn() {
  const inputEl = document.getElementById('weekly-search-input');
  const clearBtn = document.getElementById('weekly-search-clear');
  if (!inputEl || !clearBtn) return;
  clearBtn.classList.toggle('hidden', !inputEl.value.trim());
}

function clearWeeklySearch() {
  const inputEl = document.getElementById('weekly-search-input');
  if (inputEl) {
    inputEl.value = '';
    inputEl.focus();
  }
  updateWeeklyClearSearchBtn();
  renderOrders();
}

function matchesWeeklyOrderQuery(order, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return true;

  const qLower = query.toLowerCase();
  const qDigits = query.replace(/\D/g, '');

  const driverName = String(order?.claimedBy?.name || '').trim();
  const driverLoginCode = String(order?.claimedBy?.loginCode || '').trim();
  const driverPlate = String(order?.claimedBy?.plate || '').trim();
  const driverPhoneDigits = cleanHkPhoneDigits(order?.claimedBy?.phone);

  const customerName = String(
    extractCustomerDisplayName(order) || order?.customerName || order?.customer_name || ''
  ).trim();
  const customerPhoneDigits = cleanHkPhoneDigits(order?.customerPhone || order?.customer_phone);

  const auditEntries = getOrderAuditEntries(order);
  const auditActors = auditEntries.map(e => e.actor).join(' ');

  if (qDigits) {
    const bookingDigits = String(order?.bookingId || order?.booking_id || '').replace(/\D/g, '');
    if (
      (driverPhoneDigits && driverPhoneDigits.includes(qDigits)) ||
      (customerPhoneDigits && customerPhoneDigits.includes(qDigits)) ||
      (bookingDigits && bookingDigits.includes(qDigits))
    ) {
      return true;
    }
  }

  const hay = [
    order?.bookingId,
    order?.booking_id,
    order?.pickup,
    order?.dropoff,
    order?.carType,
    driverName,
    driverLoginCode,
    driverPlate,
    order?.claimedBy?.phone,
    customerName,
    order?.customerPhone,
    order?.customer_phone,
    auditActors
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return hay.includes(qLower);
}

/* ===== 「管理」彈窗（支援即時單及預約單） ===== */
function openManageModal(bookingId, targetKind = 'instant', eventId = '') {
  if (!isCurrentUserAdmin()) return;
  activeManageBookingId = String(bookingId || '');
  activeManageBookingEventId = String(eventId || '');
  activeManageTargetKind = targetKind === 'booking' ? 'booking' : 'instant';

  const backdrop = document.getElementById('manage-modal-backdrop');
  const idEl = document.getElementById('manage-target-order-id');
  if (!backdrop) return;
  if (idEl) {
    const prefix = activeManageTargetKind === 'booking' ? '預約 #' : '#';
    idEl.textContent = activeManageBookingId ? `${prefix}${activeManageBookingId}` : '';
  }
  backdrop.classList.remove('hidden');
}

function closeManageModal() {
  activeManageBookingId = '';
  activeManageBookingEventId = '';
  activeManageTargetKind = 'instant';
  const backdrop = document.getElementById('manage-modal-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function handleManageBackdropClick(event) {
  if (event.target && event.target.id === 'manage-modal-backdrop') {
    closeManageModal();
  }
}

async function manageTriggerComplete() {
  const id = activeManageBookingId;
  const evId = activeManageBookingEventId;
  const kind = activeManageTargetKind;
  closeManageModal();
  if (kind === 'booking') {
    if (id || evId) await adminUpdateBooking(id, evId, 'contacted');
  } else {
    if (id) await completeOrder(id);
  }
}

async function manageTriggerRelease() {
  const id = activeManageBookingId;
  const evId = activeManageBookingEventId;
  const kind = activeManageTargetKind;
  closeManageModal();
  if (kind === 'booking') {
    if (id || evId) await adminUpdateBooking(id, evId, 'release');
  } else {
    if (id) await releaseOrder(id);
  }
}

async function manageTriggerReassign() {
  const id = activeManageBookingId;
  const evId = activeManageBookingEventId;
  const kind = activeManageTargetKind;
  closeManageModal();
  if (kind === 'booking') {
    if (id || evId) await openDispatchModal(id, 'reassign', 'booking', evId);
  } else {
    if (id) await openDispatchModal(id, 'reassign', 'instant', '');
  }
}

async function manageTriggerCancel() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  closeManageModal();
  if (kind === 'booking') {
    alert('預約單請於預約日曆或系統後台取消');
    return;
  }
  if (id) await cancelOrder(id);
}

/* ===== 派單 / 改派彈窗（支援即時單及預約單） ===== */
async function openDispatchModal(bookingId, mode = 'assign', targetKind = 'instant', eventId = '') {
  if (!isCurrentUserAdmin()) return;
  syncAvailableDriversFromData({});
  activeDispatchBookingId = String(bookingId || '');
  activeDispatchEventId = String(eventId || '');
  activeDispatchTargetKind = targetKind === 'booking' ? 'booking' : 'instant';
  activeDispatchMode = mode === 'reassign' ? 'reassign' : 'assign';

  const backdrop = document.getElementById('dispatch-modal-backdrop');
  const orderIdEl = document.getElementById('dispatch-target-order-id');
  const titleEl = document.getElementById('dispatch-modal-title');
  const searchInput = document.getElementById('dispatch-search-input');
  if (!backdrop) return;

  const prefix = activeDispatchTargetKind === 'booking' ? '預約單 ' : '';
  if (titleEl) {
    titleEl.textContent = activeDispatchMode === 'reassign' ? `${prefix}選擇改派師傅` : `${prefix}選擇派單師傅`;
  }
  if (orderIdEl) {
    orderIdEl.textContent = activeDispatchBookingId ? `#${activeDispatchBookingId}` : '';
  }
  if (searchInput) {
    searchInput.value = '';
  }
  updateClearSearchBtn();
  renderDispatchDriverOptions();
  backdrop.classList.remove('hidden');

  setTimeout(() => {
    if (searchInput) searchInput.focus();
  }, 50);

  await refreshOrders();
}

function closeDispatchModal() {
  activeDispatchBookingId = '';
  activeDispatchEventId = '';
  activeDispatchTargetKind = 'instant';
  activeDispatchMode = 'assign';
  const backdrop = document.getElementById('dispatch-modal-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function handleDispatchBackdropClick(event) {
  if (event.target && event.target.id === 'dispatch-modal-backdrop') {
    closeDispatchModal();
  }
}

function updateClearSearchBtn() {
  const searchInput = document.getElementById('dispatch-search-input');
  const clearBtn = document.getElementById('dispatch-search-clear');
  if (!searchInput || !clearBtn) return;
  clearBtn.classList.toggle('hidden', !searchInput.value.trim());
}

function clearDispatchSearch() {
  const searchInput = document.getElementById('dispatch-search-input');
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }
  updateClearSearchBtn();
  renderDispatchDriverOptions();
}

function matchesDriverQuery(driver, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return true;

  const qLower = query.toLowerCase();
  const qDigits = query.replace(/\D/g, '');
  const driverDigits = cleanHkPhoneDigits(driver.phone);
  const last4Digits = driverDigits.slice(-4);

  if (qDigits && (
    last4Digits.includes(qDigits) ||
    driverDigits.endsWith(qDigits) ||
    driverDigits.includes(qDigits)
  )) {
    return true;
  }

  const hay = [
    driver.name,
    driver.plate,
    driver.phone,
    driver.carType,
    driver.loginCode
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return hay.includes(qLower);
}

function renderDispatchDriverOptions() {
  updateClearSearchBtn();
  const listEl = document.getElementById('dispatch-driver-list');
  const searchInput = document.getElementById('dispatch-search-input');
  if (!listEl) return;

  const query = searchInput ? searchInput.value : '';
  const filtered = availableDrivers.filter(d => matchesDriverQuery(d, query));

  if (filtered.length === 0) {
    const emptyText = query
      ? `找不到符合「${escapeDriverHtml(query)}」嘅師傅`
      : '暫時未有可用師傅，請先喺司機管理新增或啟用司機';
    listEl.innerHTML = `<div class="empty-state" style="padding:24px 12px;">
      ${emptyText}
    </div>`;
    return;
  }

  listEl.innerHTML = filtered.map(driver => {
    const cleanPhone = cleanHkPhoneDigits(driver.phone);
    const last4 = cleanPhone ? cleanPhone.slice(-4) : '';
    const targetCode = driver.loginCode || driver.id;
    const subParts = [];
    if (driver.plate) subParts.push(`車牌 ${driver.plate}`);
    if (driver.carType) subParts.push(driver.carType);
    if (cleanPhone) subParts.push(`電話 ${cleanPhone}`);

    return `
      <button type="button" class="dispatch-driver-item" onclick="selectDriverToAssign('${escapeDriverHtml(targetCode)}')">
        <div>
          <div class="dispatch-driver-name">${escapeDriverHtml(driver.name)}</div>
          <div class="dispatch-driver-meta">${escapeDriverHtml(subParts.join(' · ') || '已註冊司機')}</div>
        </div>
        ${last4 ? `<span class="dispatch-phone-tag">尾4：${escapeDriverHtml(last4)}</span>` : ''}
      </button>
    `;
  }).join('');
}

function findDriverByCode(targetDriverLoginCode) {
  const code = String(targetDriverLoginCode || '').trim().toLowerCase();
  if (!code) return null;
  return availableDrivers.find(d =>
    String(d.loginCode || '').trim().toLowerCase() === code ||
    String(d.id || '').trim().toLowerCase() === code
  ) || null;
}

async function selectDriverToAssign(targetDriverLoginCode) {
  const bookingId = activeDispatchBookingId;
  const eventId = activeDispatchEventId;
  const targetKind = activeDispatchTargetKind;
  const mode = activeDispatchMode;
  if (!bookingId && !eventId) return;
  if (!targetDriverLoginCode) return;

  const driver = findDriverByCode(targetDriverLoginCode);
  const driverName = driver?.name || targetDriverLoginCode;
  const driverPlate = driver?.plate ? `（車牌：${driver.plate}）` : '';
  const driverPhone = driver?.phone ? `\n電話：${driver.phone}` : '';
  const driverCar = driver?.carType ? `\n車型：${driver.carType}` : '';
  const actionLabel = mode === 'reassign' ? '改派' : '派單';
  const typeLabel = targetKind === 'booking' ? '預約單' : '即時單';

  const confirmed = confirm(
    `請再次確認${actionLabel}：\n\n類型：${typeLabel}\n訂單編號：#${bookingId || eventId}\n指派師傅：${driverName}${driverPlate}${driverPhone}${driverCar}\n\n確定將此${typeLabel}${actionLabel}畀以上師傅嗎？`
  );
  if (!confirmed) return;

  closeDispatchModal();
  if (targetKind === 'booking') {
    await adminUpdateBooking(bookingId, eventId, mode === 'reassign' ? 'reassign' : 'assign', targetDriverLoginCode);
  } else {
    await adminAssignOrder(bookingId, targetDriverLoginCode, mode);
  }
}

/* ===== 設定與音效 ===== */
function toggleSettingsDrawer() {
  const drawer = document.getElementById('settings-drawer');
  if (!drawer) return;
  drawer.classList.toggle('hidden');
}

function updateFontScaleButtons(scale) {
  document.querySelectorAll('.font-size-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-scale') === scale);
  });
}

function setDriverFontScale(scale) {
  const targetScale = VALID_FONT_SCALES.includes(scale) ? scale : '112%';
  document.documentElement.style.fontSize = targetScale;
  document.documentElement.setAttribute('data-font-scale', targetScale);
  try {
    localStorage.setItem(FONT_SCALE_KEY, targetScale);
  } catch (e) {}
  updateFontScaleButtons(targetScale);
}

function initRingtoneSettings() {
  const selectEl = document.getElementById('ringtone-select');
  let savedChoice = 'classic_1';
  try {
    const raw = localStorage.getItem(RINGTONE_CHOICE_KEY);
    const validChoices = [
      'classic_1', 'classic_2', 'classic_3',
      'system_chime', 'system_urgent', 'system_bell',
      'system_taxi', 'system_melody', 'system_phone', 'system_voice'
    ];
    if (raw && validChoices.includes(raw)) {
      savedChoice = raw;
    } else if (raw === 'urgent') {
      savedChoice = 'system_urgent';
    } else if (raw === 'bell') {
      savedChoice = 'system_bell';
    } else if (raw === 'voice') {
      savedChoice = 'system_voice';
    }
  } catch (e) {}

  if (selectEl) {
    selectEl.value = savedChoice;
  }
}

function onRingtoneSelectChange() {
  const selectEl = document.getElementById('ringtone-select');
  if (!selectEl) return;

  const choice = selectEl.value;
  try {
    localStorage.setItem(RINGTONE_CHOICE_KEY, choice);
  } catch (e) {}

  unlockOrderAlertAudio();
  playNewOrderChime(true);
}

function updateSoundButtonState() {
  const btn = document.getElementById('enable-sound-btn');
  const label = document.getElementById('sound-label');
  if (btn) {
    btn.classList.toggle('is-on', soundEnabled);
    const icon = btn.querySelector('i');
    if (icon) {
      icon.className = soundEnabled ? 'fa-solid fa-volume-high' : 'fa-solid fa-volume-xmark';
    }
  }
  if (label) {
    label.textContent = soundEnabled ? '已開聲' : '已靜音';
  }
}

function toggleOrderAlertSound() {
  soundEnabled = !soundEnabled;
  try {
    localStorage.setItem(SOUND_ENABLED_KEY, soundEnabled ? '1' : '0');
  } catch (e) {}
  updateSoundButtonState();
  if (soundEnabled) {
    unlockOrderAlertAudio();
    playNewOrderChime(true);
  }
}

function unlockOrderAlertAudio() {
  try {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) audioCtx = new AudioContextClass();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  } catch (e) {}
}

document.addEventListener('pointerdown', unlockOrderAlertAudio, { once: true });

function playSynthNotes(notes, waveType = 'triangle') {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  if (!audioCtx) audioCtx = new AudioContextClass();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  const now = audioCtx.currentTime;
  notes.forEach(item => {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = waveType;
    osc.frequency.setValueAtTime(item.freq, now + item.start);

    gain.gain.setValueAtTime(0.001, now + item.start);
    gain.gain.exponentialRampToValueAtTime(0.28, now + item.start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + item.start + item.dur);

    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now + item.start);
    osc.stop(now + item.start + item.dur + 0.01);
  });
}

function playNewOrderChime(forcePreview = false) {
  if (!soundEnabled && !forcePreview) return;
  const selectEl = document.getElementById('ringtone-select');
  const choice = selectEl ? selectEl.value : 'classic_1';

  if (CLASSIC_RINGTONE_FILES[choice]) {
    try {
      if (activeRingtoneAudio) {
        activeRingtoneAudio.pause();
        activeRingtoneAudio.currentTime = 0;
      }
      const audio = new Audio(CLASSIC_RINGTONE_FILES[choice]);
      activeRingtoneAudio = audio;
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          playSynthNotes([
            { freq: 880, start: 0, dur: 0.14 },
            { freq: 1174.66, start: 0.16, dur: 0.16 }
          ], 'triangle');
        });
      }
      return;
    } catch (e) {}
  }

  if (choice === 'system_voice' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance('有新即時訂單，請盡快接單');
      utter.lang = 'zh-HK';
      utter.rate = 1.05;
      window.speechSynthesis.speak(utter);
      return;
    } catch (e) {}
  }

  try {
    if (choice === 'system_urgent') {
      playSynthNotes([
        { freq: 1046.5, start: 0, dur: 0.1 },
        { freq: 1318.5, start: 0.12, dur: 0.1 },
        { freq: 1567.98, start: 0.24, dur: 0.16 },
        { freq: 1567.98, start: 0.44, dur: 0.18 }
      ], 'sawtooth');
    } else if (choice === 'system_bell') {
      playSynthNotes([
        { freq: 1318.5, start: 0, dur: 0.28 },
        { freq: 987.77, start: 0.28, dur: 0.45 }
      ], 'sine');
    } else if (choice === 'system_taxi') {
      playSynthNotes([
        { freq: 1975.53, start: 0, dur: 0.08 },
        { freq: 2637.02, start: 0.09, dur: 0.12 },
        { freq: 1975.53, start: 0.25, dur: 0.08 },
        { freq: 2637.02, start: 0.34, dur: 0.16 }
      ], 'square');
    } else if (choice === 'system_melody') {
      playSynthNotes([
        { freq: 523.25, start: 0, dur: 0.14 },
        { freq: 659.25, start: 0.15, dur: 0.14 },
        { freq: 783.99, start: 0.30, dur: 0.16 },
        { freq: 1046.5, start: 0.48, dur: 0.28 }
      ], 'sine');
    } else if (choice === 'system_phone') {
      playSynthNotes([
        { freq: 932.33, start: 0, dur: 0.09 },
        { freq: 1174.66, start: 0.09, dur: 0.09 },
        { freq: 932.33, start: 0.18, dur: 0.09 },
        { freq: 1174.66, start: 0.27, dur: 0.09 },
        { freq: 932.33, start: 0.50, dur: 0.09 },
        { freq: 1174.66, start: 0.59, dur: 0.09 }
      ], 'triangle');
    } else {
      playSynthNotes([
        { freq: 880, start: 0, dur: 0.14 },
        { freq: 1174.66, start: 0.16, dur: 0.16 }
      ], 'triangle');
    }
  } catch (e) {}
}

function escapeDriverHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function triggerNewOrderAlert() {
  if (navigator.vibrate) {
    navigator.vibrate([200, 100, 200]);
  }
}

function handleNewOrderAlerts(allOrders) {
  const openList = (Array.isArray(allOrders) ? allOrders : []).filter(o => o.status === 'open');
  const currentIds = new Set(openList.map(o => String(o.bookingId || o.booking_id || '')).filter(Boolean));

  if (isFirstOrderLoad) {
    knownOrderIds = currentIds;
    isFirstOrderLoad = false;
    return;
  }

  const newlyArrived = openList.filter(o => {
    const oid = String(o.bookingId || o.booking_id || '');
    return oid && !knownOrderIds.has(oid);
  });

  knownOrderIds = currentIds;

  if (newlyArrived.length > 0) {
    playNewOrderChime(false);
    triggerNewOrderAlert();
  }
}

function applyThemeState(isLight) {
  const root = document.documentElement;
  root.classList.toggle('light-theme', isLight);
  root.setAttribute('data-theme', isLight ? 'light' : 'dark');
  root.style.colorScheme = isLight ? 'light' : 'dark';
  root.style.backgroundColor = isLight ? '#F3F4F6' : '#0B0B0B';
  root.style.color = isLight ? '#111827' : '#FFFFFF';

  const label = document.getElementById('theme-label');
  if (label) {
    label.textContent = isLight ? '淺色模式' : '深色模式';
  }
}

function toggleDriverTheme() {
  const isCurrentlyLight = document.documentElement.classList.contains('light-theme');
  const nextIsLight = !isCurrentlyLight;
  try {
    localStorage.setItem('taxiTheme', nextIsLight ? 'light' : 'dark');
    localStorage.setItem('taxiThemeUserOverride', '1');
  } catch (e) {}
  applyThemeState(nextIsLight);
}

function loadState() {
  applyThemeState(document.documentElement.classList.contains('light-theme'));
  const activeScale = VALID_FONT_SCALES.includes(document.documentElement.style.fontSize)
    ? document.documentElement.style.fontSize
    : '112%';
  document.documentElement.setAttribute('data-font-scale', activeScale);
  updateFontScaleButtons(activeScale);

  try {
    const savedSound = localStorage.getItem(SOUND_ENABLED_KEY);
    if (savedSound === '0') soundEnabled = false;
  } catch (e) {}
  updateSoundButtonState();
  initRingtoneSettings();
  syncAvailableDriversFromData({});
  readAuditLogs();

  try {
    const savedUser = localStorage.getItem('taxi_pwa_user') || sessionStorage.getItem('taxi_pwa_user');
    if (savedUser) {
      currentUser = JSON.parse(savedUser);
      if (currentUser && !localStorage.getItem('taxi_pwa_user')) {
        localStorage.setItem('taxi_pwa_user', JSON.stringify(currentUser));
      }
    }
  } catch (e) {}
}

function setLoginError(msg) {
  const el = document.getElementById('login-error-msg');
  if (el) el.textContent = msg || '';
}

function findMatchingLocalDriverPin(code) {
  const cleanCode = String(code || '').trim().toLowerCase();
  const cleanCodeDigits = cleanHkPhoneDigits(code);
  const localList = dedupeDrivers(readLocalDriversFromStorage());
  const matched = localList.find(d => {
    const dCode = String(d.loginCode || '').trim().toLowerCase();
    const dId = String(d.id || '').trim().toLowerCase();
    const dPhoneDigits = cleanHkPhoneDigits(d.phone);
    return (
      (cleanCode && (dCode === cleanCode || dId === cleanCode)) ||
      (cleanCodeDigits && dPhoneDigits && dPhoneDigits === cleanCodeDigits)
    );
  });
  return matched ? String(matched.pin || '').trim() : '';
}

async function loginByCode(code, pin4) {
  if (isLoggingIn) return;
  const submitBtn = document.getElementById('login-submit-btn');
  isLoggingIn = true;
  if (submitBtn) submitBtn.disabled = true;
  setLoginError('');

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'login',
        loginCode: code,
        pin: pin4,
        password: pin4
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      setLoginError(data.error || '登入編號、電話或 4 位數字密碼錯誤');
      return;
    }

    const expectedPin = extractUserFourDigitPin(data.user) || findMatchingLocalDriverPin(code);
    const pinVerifiedByBackend = data.pinVerified === true || data.passwordVerified === true;

    if (!pinVerifiedByBackend) {
      if (expectedPin && pin4 !== expectedPin) {
        setLoginError('4 位數字密碼錯誤，請重新輸入');
        return;
      }
      if (!expectedPin && (data.requirePin === true || data.requirePassword === true || data.passwordRequired === true) && !pin4) {
        setLoginError('請輸入 4 位數字密碼');
        return;
      }
    }

    currentUser = data.user;
    syncAvailableDriversFromData(data);
    try {
      localStorage.setItem('taxi_pwa_user', JSON.stringify(currentUser));
      sessionStorage.setItem('taxi_pwa_user', JSON.stringify(currentUser));
    } catch (e) {}
    const pwInput = document.getElementById('login-password');
    if (pwInput) pwInput.value = '';
    isFirstOrderLoad = true;
    knownOrderIds = new Set();
    enterDashboard();
  } catch (e) {
    setLoginError('連線後端失敗，請檢查 Netlify Function 部署狀態');
  } finally {
    isLoggingIn = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

function handleManualLogin() {
  const phoneInput = document.getElementById('login-phone');
  const pwInput = document.getElementById('login-password');
  const code = phoneInput ? phoneInput.value.trim() : '';
  const pin4 = pwInput ? String(pwInput.value || '').replace(/\D/g, '').slice(0, 4) : '';

  setLoginError('');
  if (!code) {
    setLoginError('請輸入登入編號或電話');
    if (phoneInput) phoneInput.focus();
    return;
  }
  if (!/^\d{4}$/.test(pin4)) {
    setLoginError('請輸入 4 位數字密碼（0-9）');
    if (pwInput) pwInput.focus();
    return;
  }
  loginByCode(code, pin4);
}

function logout() {
  currentUser = null;
  bookings = [];
  bookingsError = '';
  activeDispatchBookingId = '';
  activeDispatchEventId = '';
  activeDispatchTargetKind = 'instant';
  activeManageBookingId = '';
  activeManageBookingEventId = '';
  activeManageTargetKind = 'instant';
  closeDispatchModal();
  closeManageModal();
  closeDriverAdminPinModal();
  setLoginError('');
  const pwInput = document.getElementById('login-password');
  if (pwInput) pwInput.value = '';
  isFirstOrderLoad = true;
  knownOrderIds = new Set();
  updateAdminStatusBadges();
  try {
    localStorage.removeItem('taxi_pwa_user');
    sessionStorage.removeItem('taxi_pwa_user');
  } catch (e) {}
  if (pollTimer) clearInterval(pollTimer);
  document.getElementById('login-section').classList.remove('hidden');
  document.getElementById('dashboard-section').classList.add('hidden');
  document.getElementById('logout-btn').classList.add('hidden');
  document.getElementById('header-role-badge').classList.add('hidden');
}

function enterDashboard() {
  if (!currentUser) return;
  document.getElementById('login-section').classList.add('hidden');
  document.getElementById('dashboard-section').classList.remove('hidden');
  document.getElementById('logout-btn').classList.remove('hidden');

  const badge = document.getElementById('header-role-badge');
  badge.classList.add('hidden');

  const weeklyTopBtn = document.getElementById('weekly-top-btn');
  const bookingsTabBtn = document.getElementById('tab-bookings');
  if (isCurrentUserAdmin()) {
    weeklyTopBtn.classList.remove('hidden');
  } else {
    weeklyTopBtn.classList.add('hidden');
    if (currentTab === 'weekly') currentTab = 'open';
  }
  if (bookingsTabBtn) {
    bookingsTabBtn.classList.remove('hidden');
  }

  document.getElementById('current-user-name').innerText = currentUser.name;
  document.getElementById('current-user-plate').innerText = currentUser.plate ? `(${currentUser.plate})` : '';

  switchTab(currentTab);
  updateAdminStatusBadges();
  syncPushSubscriptionForCurrentUser();
  refreshOrders();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(refreshOrders, 5000);
}

function switchTab(tab) {
  const adminOk = isCurrentUserAdmin();
  if (tab === 'weekly' && !adminOk) {
    tab = 'open';
  }
  currentTab = tab;
  document.getElementById('tab-open').classList.toggle('active', tab === 'open');
  const bookingsTabBtn = document.getElementById('tab-bookings');
  if (bookingsTabBtn) {
    bookingsTabBtn.classList.toggle('active', tab === 'bookings');
  }
  document.getElementById('tab-claimed').classList.toggle('active', tab === 'claimed');
  document.getElementById('tab-completed').classList.toggle('active', tab === 'completed');
  document.getElementById('weekly-top-btn').classList.toggle('active', tab === 'weekly');
  document.getElementById('weekly-stats-section').classList.toggle('hidden', tab !== 'weekly');

  if (tab === 'open') {
    markAdminBadgeSeen('open');
  } else if (tab === 'bookings') {
    markAdminBadgeSeen('bookings');
  } else if (tab === 'claimed') {
    markAdminBadgeSeen('claimed');
  } else if (tab === 'completed') {
    markAdminBadgeSeen('completed');
  } else if (tab === 'weekly' && adminOk) {
    markAdminBadgeSeen('weekly_data');
  }

  renderOrders();
}

function setWeeklyFilter(filterKey) {
  weeklyFilter = filterKey;
  document.querySelectorAll('.weekly-filter-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-wk') === filterKey);
  });
  if (filterKey === 'cancelled' && isCurrentUserAdmin()) {
    markAdminBadgeSeen('cancelled');
  }
  renderOrders();
}

async function refreshOrders() {
  if (!currentUser) return;
  try {
    const seenMap = loadAdminBadgeSeenMap();
    const lastSeenParam = encodeURIComponent(JSON.stringify(seenMap));
    const res = await fetch(`${DISPATCH_API_URL}?userId=${encodeURIComponent(currentUser.id)}&lastSeen=${lastSeenParam}`);
    const data = await res.json();
    if (res.ok && data.success) {
      syncAvailableDriversFromData(data);
      if (Array.isArray(data.orders)) {
        orders = data.orders;
        handleNewOrderAlerts(orders);
      }
      if (Array.isArray(data.bookings)) {
        const mergedBookings = data.bookings.map(mergeBookingWithLocalMeta);
        bookings = processBookingsCustomerModifications(mergedBookings);
        bookingsError = String(data.bookingsError || '');
      } else {
        bookings = [];
        bookingsError = String(data.bookingsError || '');
      }
      renderOrders(data.badges || data.adminBadges || null);
    }
  } catch (e) {
    console.error('讀取訂單失敗', e);
  }
}

/* ===== 訂單欄位解析 ===== */
function formatOrderPlacedTime(order) {
  if (!order || typeof order !== 'object') return '';
  const direct = normalize24HourTimeStr(String(order.createdAt || order.created_at || '').trim());
  if (direct && direct !== '剛剛') {
    const isoMatch = direct.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})/);
    if (isoMatch) {
      const hh = normalizeHour24(isoMatch[4]);
      return `${isoMatch[2]}/${isoMatch[3]} ${hh}:${isoMatch[5]}`;
    }
    return direct;
  }

  const rawTs = order.createdAtIso || order.created_at_iso || order.timestamp || '';
  if (rawTs) {
    const d = new Date(normalize24HourTimeStr(rawTs));
    if (!Number.isNaN(d.getTime())) {
      return formatDateParts24Hk(d, false);
    }
  }

  return direct;
}

function getOrderRawMessage(order) {
  if (!order || typeof order !== 'object') return '';
  return [
    order.customerMessage, order.customer_message,
    order.summaryText, order.summary_text,
    order.orderSummary, order.order_summary,
    order.rawMessage, order.raw_message,
    order.fullMessage, order.full_message
  ]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    .map(v => String(v))
    .join('\n');
}

function cleanTunnelLabel(raw) {
  let s = String(raw || '')
    .replace(/^(?:行經|經|隧道|行經隧道|途經隧道)[：:\s-]*/i, '')
    .replace(/^[（(]+|[）)]+$/g, '')
    .trim();
  if (!s) return '';
  if (/^隧道費$|^行經隧道費$|^無$|^沒有$|^冇$|^none$|^nil$|^na$|^n\/a$/i.test(s)) return '';
  return s;
}

function extractTunnel(order) {
  if (!order || typeof order !== 'object') return '';

  const directFields = [
    order.tunnel, order.tunnelName, order.tunnel_name,
    order.selectedTunnel, order.selected_tunnel,
    order.tunnelNote, order.tunnel_note,
    order.routeTunnel, order.route_tunnel
  ];

  for (const field of directFields) {
    const cleaned = cleanTunnelLabel(field);
    if (cleaned) return cleaned;
  }

  const dropoffStr = String(order.dropoff || '');
  const dropoffParenMatch = dropoffStr.match(/[（(]([^（）()]+)[）)]\s*$/);
  if (dropoffParenMatch && dropoffParenMatch[1]) {
    const cleaned = cleanTunnelLabel(dropoffParenMatch[1]);
    if (cleaned) return cleaned;
  }

  const textSources = [
    getOrderRawMessage(order),
    order.remarks, order.remark, order.note
  ]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    .join('\n');

  if (!textSources) return '';

  const taggedMatch = textSources.match(/(?:行經隧道|途經隧道|經隧道|隧道)[：:\s]*[（(]?([^\n（）()]+)[）)]?/i);
  if (taggedMatch && taggedMatch[1]) {
    const cleaned = cleanTunnelLabel(taggedMatch[1]);
    if (cleaned) return cleaned;
  }

  return '';
}

function formatDropoffDisplay(order) {
  const rawDropoff = String(order?.dropoff || '').trim();
  const tunnel = extractTunnel(order);
  if (!tunnel) return rawDropoff;
  if (/[\(（][^\)）]*[\)）]\s*$/.test(rawDropoff)) {
    return rawDropoff;
  }
  return `${rawDropoff} (${tunnel})`;
}

function extractStops(order) {
  if (!order || typeof order !== 'object') return [];

  const result = [];
  const seen = new Set();

  function addStop(val) {
    const clean = String(val || '')
      .replace(/^🛑\s*(?:中途站\s*\d*\s*[：:]\s*)?/i, '')
      .replace(/^中途站\s*\d*\s*[：:]\s*/i, '')
      .trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    result.push(clean);
  }

  const candidateFields = [
    order.stopovers, order.stops, order.stopover,
    order.waypoints, order.via,
    order.stop1, order.stop2, order.stop3,
    order.stop_1, order.stop_2, order.stop_3,
    order.stopover1, order.stopover2, order.stopover3
  ];

  for (const raw of candidateFields) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      raw.forEach(item => {
        if (typeof item === 'string') addStop(item);
        else if (item && typeof item === 'object') addStop(item.address || item.name || item.location || item.label || '');
      });
      continue;
    }
    const text = String(raw).trim();
    if (!text) continue;
    if (text.startsWith('[') && text.endsWith(']')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          parsed.forEach(item => {
            if (typeof item === 'string') addStop(item);
            else if (item && typeof item === 'object') addStop(item.address || item.name || item.location || '');
          });
          continue;
        }
      } catch (e) {}
    }
    text.split(/\s*(?:\n|\||→|->|、|；|;)\s*/).forEach(addStop);
  }

  const rawMsg = getOrderRawMessage(order);
  if (rawMsg) {
    rawMsg.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      if (/^(?:🛑|中途站\s*\d*\s*[：:])/i.test(trimmed)) {
        addStop(trimmed);
      }
    });
  }

  return result;
}

function extractFareMode(order) {
  if (!order || typeof order !== 'object') return '正價';

  const fullText = [
    getOrderRawMessage(order),
    order.remarks, order.remark, order.note,
    order.tunnelNote, order.tunnel_note,
    order.fareMode, order.fare_mode,
    order.discountMode, order.discount_mode,
    order.discountRate, order.discount_rate,
    order.discount, order.pricingMode, order.pricing_mode,
    order.selectedFareMode, order.selected_fare_mode
  ]
    .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    .map(v => String(v))
    .join('\n');

  if (/八五\s*折|85\s*折|\b0\.85\b/i.test(fullText)) return '85折';
  if (/九\s*折|9\s*折|\b0\.9\b/i.test(fullText)) return '9折';
  if (/最低消費|最低/i.test(fullText)) return '最低消費';
  if (/正價/i.test(fullText)) return '正價';

  const fareNum = Number(order.estimatedFare ?? order.estimated_fare);
  if (fareNum > 0 && fareNum <= 100) return '最低消費';
  return '正價';
}

function extractRemarks(order) {
  const raw = order.remarks ?? order.remark ?? order.note ?? '';
  const text = String(raw || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (['無', '沒有', '冇', 'none', 'nil', 'na', 'n/a', '-'].includes(lower)) return '';
  const filteredLines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^(?:👤\s*(?:聯絡人|Contact)|📞\s*(?:電話|Phone)|聯絡人[：:]|電話[：:])/i.test(l));
  return filteredLines.join('\n');
}

function isMeaninglessValue(val) {
  if (val === undefined || val === null) return true;
  const s = String(val).trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  if (['無', '沒有', '冇', 'none', 'nil', 'na', 'n/a', '-', 'null', 'undefined'].includes(lower)) return true;
  if (/^0(?:\.0+)?(?:\s*(?:人|位|件|個|架|隻|張))?$/.test(s)) return true;
  return false;
}

function extractCustomerDisplayName(order) {
  if (!order || typeof order !== 'object') return '客人';

  const surname = String(order.contactSurname ?? order.contact_surname ?? order.surname ?? '').trim();
  const title = String(order.contactTitle ?? order.contact_title ?? order.title ?? order.salutation ?? '').trim();
  const combined = `${surname}${title}`.trim();

  const candidates = [
    order.contactName, order.contact_name,
    order.customerName, order.customer_name,
    order.contact, combined
  ]
    .map(v => String(v || '').trim())
    .filter(Boolean);

  const rawMessage = getOrderRawMessage(order);
  const msgMatch = rawMessage.match(/(?:👤\s*(?:聯絡人|Contact)[：:])\s*([^\n]+)/i);
  if (msgMatch && msgMatch[1]) {
    const msgContact = msgMatch[1].trim();
    if (msgContact) candidates.unshift(msgContact);
  }

  const withTitle = candidates.find(c => /(?:先生|小姐|女士|生|太|太太|Mr\.?|Ms\.?|Mrs\.?)$/i.test(c));
  if (withTitle) return withTitle;
  return candidates[0] || '客人';
}

function normalizeCanonicalFieldKey(label) {
  const s = String(label || '')
    .replace(/^[\u2600-\u27BF\u1F300-\u1FAFF\uFE0F\s]+/g, '')
    .trim()
    .toLowerCase();

  if (/^(人數|passenger|passengers|pax)/.test(s)) return 'passengers';
  if (/^(行李件數|行李|luggage|luggages)/.test(s)) return 'luggages';
  if (/^(寵物|pet)/.test(s)) return 'pet';
  if (/^(輪椅放置尾箱|輪椅|wheelchair)/.test(s)) return 'wheelchair';
  if (/^(付款方式|付款|payment)/.test(s)) return 'payment';
  if (/^(日期|date)/.test(s)) return 'date';
  if (/^(時間|降落時間|time|arrival time)/.test(s)) return 'time';
  if (/^(航班編號|航班|flight)/.test(s)) return 'flight';
  if (/^(備注|備註|客戶備註|remarks|remark|note)/.test(s)) return 'remarks';
  return s;
}

function shouldItemBeFullRow(item) {
  if (!item) return false;
  const canonical = normalizeCanonicalFieldKey(item.label);
  if (canonical === 'payment' || canonical === 'remarks' || canonical === 'flight') return true;
  const valStr = String(item.value || '').trim();
  const labelStr = String(item.label || '').trim();
  if (valStr.includes('\n') || /[\/／、,，]/.test(valStr)) return true;
  if ((labelStr.length + valStr.length) >= 13) return true;
  return false;
}

function getExtraItemFlexWeight(item) {
  const plainLabel = String(item?.label || '')
    .replace(/^[\u2600-\u27BF\u1F300-\u1FAFF\uFE0F\s]+/g, '')
    .trim();
  const valStr = String(item?.value || '').trim();
  let units = 4;
  for (const ch of (plainLabel + valStr)) {
    units += /[^\x00-\xff]/.test(ch) ? 2 : 1;
  }
  return Math.max(8, units);
}

function extractExtraCustomerFields(order) {
  if (!order || typeof order !== 'object') return [];

  const items = [];
  const seenCanonical = new Set();

  function addItem(label, value) {
    const cleanLabel = String(label || '').trim();
    const cleanVal = normalize24HourTimeStr(String(value ?? '').trim());
    if (!cleanLabel || isMeaninglessValue(cleanVal)) return;

    const canonical = normalizeCanonicalFieldKey(cleanLabel);
    if (seenCanonical.has(canonical)) return;
    seenCanonical.add(canonical);
    items.push({ label: cleanLabel, value: cleanVal });
  }

  const rawMessage = getOrderRawMessage(order);
  if (rawMessage) {
    const lines = rawMessage.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^(?:📍\s*(?:起點|Pickup)|🏁\s*(?:終點|Dropoff)|🛑\s*(?:中途站|Stop)?|中途站\s*\d*\s*[：:]|🚘\s*(?:預約車款|Vehicle)|💰\s*(?:預計車費總額|Estimated Total|收費模式：最低消費|Pricing: Minimum charge)|💎\s*(?:收費模式|Pricing|八五折優惠|九折優惠)|📝\s*(?:備注|備註|Remarks)|👤\s*(?:聯絡人|Contact)|📞\s*(?:電話|Phone))/i.test(line)) {
        continue;
      }

      const kvMatch = line.match(/^([^\u0000-\u001F:：]{1,28})[：:]\s*(.+)$/);
      if (kvMatch) {
        const rawKey = kvMatch[1].trim();
        const rawVal = kvMatch[2].trim();
        const plainKey = rawKey.replace(/^[\u2600-\u27BF\u1F300-\u1FAFF\uFE0F\s]+/g, '').trim();
        if (rawKey && rawVal && !/^(起點|終點|中途站\d*|車款|預約車款|收費模式|預計車費|預計車費總額|備注|備註|聯絡人|電話)$/i.test(plainKey)) {
          addItem(rawKey, rawVal);
        }
      } else if (!/^(起點|終點|中途站|車款|預約車款|收費模式|預計車費|預計車費總額|備注|備註|聯絡人|電話)/i.test(line)) {
        addItem('其他', line);
      }
    }
  }

  const dateVal = order.date ?? order.bookingDate ?? order.booking_date ?? order.pickupDate ?? order.pickup_date ?? '';
  const timeVal = order.time ?? order.pickupTime ?? order.pickup_time ?? order.arrivalTime ?? order.arrival_time ?? '';
  const flightVal = order.flightNo ?? order.flight_no ?? order.flightNumber ?? order.flight_number ?? '';
  const passengersVal = order.passengers ?? order.passengerCount ?? order.passenger_count ?? order.pax ?? '';
  const luggagesVal = order.luggages ?? order.luggageCount ?? order.luggage_count ?? order.luggage ?? '';
  const paymentsVal = order.payments ?? order.paymentMethod ?? order.payment_method ?? order.payment ?? '';

  const hasPetRaw = order.hasPet ?? order.has_pet ?? order.pet;
  const hasWheelchairRaw = order.hasWheelchair ?? order.has_wheelchair ?? order.wheelchair;
  const isWechatRaw = order.isWechatCustomer ?? order.is_wechat_customer ?? order.wechatCustomer ?? order.wechat_customer;

  addItem('📅 日期', dateVal);
  addItem(flightVal ? '⏰ 降落時間' : '⏰ 時間', timeVal);
  addItem('✈️ 航班編號', flightVal);
  addItem('👥 人數', passengersVal);
  addItem('🧳 行李件數', luggagesVal);

  if (hasPetRaw === true || String(hasPetRaw || '').trim() === '✅') addItem('🐶 寵物', '✅');
  if (hasWheelchairRaw === true || String(hasWheelchairRaw || '').trim() === '✅') addItem('♿️ 輪椅放置尾箱', '✅');
  if (paymentsVal && !['現金', 'Cash'].includes(String(paymentsVal).trim())) addItem('💳 付款方式', paymentsVal);
  if (isWechatRaw === true) addItem('💚 備注', '微訊客戶');

  return items;
}

function buildExtraDetailsSection(order) {
  if (!order) return '';
  const extraItems = extractExtraCustomerFields(order);
  if (!extraItems.length) return '';

  const rows = [];
  let i = 0;

  while (i < extraItems.length) {
    const current = extraItems[i];
    if (shouldItemBeFullRow(current)) {
      rows.push([current]);
      i += 1;
      continue;
    }

    const next = i + 1 < extraItems.length ? extraItems[i + 1] : null;
    if (next && !shouldItemBeFullRow(next)) {
      rows.push([current, next]);
      i += 2;
    } else {
      rows.push([current]);
      i += 1;
    }
  }

  const rowsHtml = rows.map(rowItems => {
    if (rowItems.length === 1) {
      const item = rowItems[0];
      return `
        <div class="extra-details-row">
          <div class="extra-detail-item is-full">
            <span class="extra-detail-key">${escapeDriverHtml(item.label)}</span>
            <span class="extra-detail-val">${escapeDriverHtml(item.value)}</span>
          </div>
        </div>
      `;
    }

    const [leftItem, rightItem] = rowItems;
    const leftWeight = getExtraItemFlexWeight(leftItem);
    const rightWeight = getExtraItemFlexWeight(rightItem);

    return `
      <div class="extra-details-row">
        <div class="extra-detail-item" style="flex: ${leftWeight} 1 0%;">
          <span class="extra-detail-key">${escapeDriverHtml(leftItem.label)}</span>
          <span class="extra-detail-val">${escapeDriverHtml(leftItem.value)}</span>
        </div>
        <div class="extra-detail-item" style="flex: ${rightWeight} 1 0%;">
          <span class="extra-detail-key">${escapeDriverHtml(rightItem.label)}</span>
          <span class="extra-detail-val">${escapeDriverHtml(rightItem.value)}</span>
        </div>
      </div>
    `;
  }).join('');

  return `
    <div class="extra-details-box">
      <div class="extra-details-rows">
        ${rowsHtml}
      </div>
    </div>
  `;
}

/* ===== 預約單卡片渲染（跟足即時單排版、狀態顏色、跟進框、客人聯絡框與管理按鍵） ===== */
function buildBookingCardHtml(bk) {
  if (!bk) return '';
  const isAdmin = isCurrentUserAdmin();
  const bookingKey = getBookingIdentityKey(bk);
  const bookingCode = String(bk.bookingId || bk.id || '');
  const eventId = String(bk.id || '');
  const status = String(bk.dispatchStatus || 'pending').toLowerCase();
  const cleanPhone = cleanHkPhoneDigits(bk.phone);
  const assignedName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim();
  const assignedPlate = String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim();
  const assignedPhone = String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim();
  const assignedPhoneDigits = cleanHkPhoneDigits(assignedPhone);
  const contactedByName = String(bk.contactedByName || bk.contacted_by || '').trim();
  const contactedAt = formatAnyTimestamp(bk.contactedAt || bk.contacted_at || '');
  const isAssignedToMe = isBookingAssignedToCurrentUser(bk);
  const inProgress = isBookingInProgress(bk);
  const hasModifiedUnread = Boolean(bk.modifiedUnread);
  const modSummaryList = Array.isArray(bk.modifiedSummary) ? bk.modifiedSummary : [];

  const isCompleted = status === 'completed';
  const isContacted = status === 'contacted' || Boolean(contactedByName || contactedAt);
  const isClaimed = !isCompleted && (inProgress || Boolean(assignedName) || isContacted);

  const visualStatus = isCompleted ? 'completed' : (isClaimed ? 'claimed' : 'open');
  const canViewCustomerInfo = isAdmin || (isAssignedToMe && isClaimed);

  let statusHtml = `<span class="status-pill status-open">待接單</span>`;
  if (isCompleted) {
    statusHtml = `<span class="status-pill status-completed">已完成</span>`;
  } else if (isContacted) {
    statusHtml = `<span class="status-pill status-claimed">已聯絡</span>`;
  } else if (isClaimed) {
    statusHtml = `<span class="status-pill status-claimed">進行中</span>`;
  }

  const placedTimeStr = formatOrderPlacedTime(bk);
  const orderTimeHtml = placedTimeStr
    ? `<span class="order-time-meta">· 落單 ${escapeDriverHtml(placedTimeStr)}</span>`
    : '';

  const headerActionsHtml = [];
  if (!isCompleted && !isClaimed) {
    if (isAdmin) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-dispatch" onclick="openDispatchModal('${escapeDriverHtml(bookingCode)}', 'assign', 'booking', '${escapeDriverHtml(eventId)}')" title="派單">
           <i class="fa-solid fa-paper-plane"></i> 派單
         </button>`
      );
    }
  } else if (!isCompleted && isClaimed) {
    if (isAdmin) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-manage" onclick="openManageModal('${escapeDriverHtml(bookingCode)}', 'booking', '${escapeDriverHtml(eventId)}')" title="管理">
           <i class="fa-solid fa-wrench"></i> 管理
         </button>`
      );
    } else if (isAssignedToMe && !isContacted) {
      headerActionsHtml.push(
        `<button type="button" class="btn-secondary btn-header-mini" onclick="adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'contacted')" title="已聯絡">已聯絡</button>`
      );
    }
  }

  const modifiedBadgeHtml = hasModifiedUnread
    ? `<span class="booking-modified-badge"><i class="fa-solid fa-pen-to-square"></i> 客人已修改</span>`
    : '';

  const modifiedBoxHtml = hasModifiedUnread
    ? `<div class="booking-modified-box">
         <div class="booking-modified-header">
           <span class="booking-modified-title">
             <i class="fa-solid fa-pen-to-square"></i> 客人已修改預約內容${bk.modifiedTimeText ? `（${escapeDriverHtml(bk.modifiedTimeText)}）` : ''}
           </span>
           <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeBookingModified('${escapeDriverHtml(bookingKey)}')">
             已知悉
           </button>
         </div>
         <div class="booking-modified-list">
           ${modSummaryList.map(line => `<div>· ${escapeDriverHtml(line)}</div>`).join('')}
         </div>
       </div>`
    : '';

  const contactedLine = (contactedByName || contactedAt)
    ? `<div style="margin-top:4px; font-weight:800;">
         <i class="fa-solid fa-phone-volume"></i> 已聯絡${contactedByName ? `：${escapeDriverHtml(contactedByName)}` : ''}${contactedAt ? `（${escapeDriverHtml(contactedAt)}）` : ''}
       </div>`
    : '';

  const driverTrackSection = (assignedName || contactedByName || contactedAt)
    ? `<div class="driver-track-box">
         ${assignedName
           ? `<div style="font-weight:900;">
                <i class="fa-solid fa-id-badge"></i> ${escapeDriverHtml(assignedName)}（${escapeDriverHtml(assignedPlate || '無車牌')}）·
                ${assignedPhoneDigits
                  ? `<a href="tel:+852${escapeDriverHtml(assignedPhoneDigits)}" style="color:inherit; font-weight:900; text-decoration:underline;">${escapeDriverHtml(assignedPhone)}</a>`
                  : '<span>無電話</span>'}
              </div>`
           : ''}
         ${contactedLine}
       </div>`
    : '';

  const scheduledTimeStr = normalize24HourTimeStr(
    [bk.date, bk.time].filter(Boolean).join(' ') || bk.startDisplay || '-'
  );

  const pickupText = bk.pickup || bk.summary || '（請查看日曆行程詳情）';
  const dropoffText = bk.dropoff || '-';
  const stopsList = extractStops(Object.assign({}, bk, { stopovers: bk.stopovers }));
  const stopsHtml = stopsList.map(st =>
    `<div class="route-row"><span class="dot-stop">途</span><span>${escapeDriverHtml(st)}</span></div>`
  ).join('');

  const remarksText = extractRemarks(bk);
  const remarksRowHtml = remarksText
    ? `<div class="info-row">
         <span class="info-label">備註</span>
         <span class="info-val">${escapeDriverHtml(remarksText)}</span>
       </div>`
    : '';

  const customerDisplayName = extractCustomerDisplayName(bk);
  const customerSection = canViewCustomerInfo
    ? `<div class="customer-box">
         <div style="font-weight:800;">
           <i class="fa-solid fa-user"></i> ${escapeDriverHtml(customerDisplayName)}${cleanPhone ? ` · <span class="customer-phone">${escapeDriverHtml(bk.phone)}</span>` : ''}
         </div>
       </div>`
    : '';

  let actionsHtml = '';
  if (!isCompleted && !isClaimed) {
    const carEligibility = evaluateDriverCarEligibility(currentUser, bk);
    if (carEligibility.allowed) {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-accept" onclick="claimBookingOrder('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}')">
            <i class="fa-solid fa-bolt"></i> 立即接單
          </button>
        </div>
      `;
    } else {
      actionsHtml = `
        <div class="action-row" style="flex-direction:column; align-items:stretch; gap:6px;">
          <button type="button" class="btn-secondary" disabled style="opacity:0.65; cursor:not-allowed; text-align:center;">
            <i class="fa-solid fa-ban"></i> ${escapeDriverHtml(carEligibility.reason)}
          </button>
        </div>
      `;
    }
  } else if (!isCompleted && isClaimed) {
    if (canViewCustomerInfo && cleanPhone) {
      actionsHtml = `
        <div class="action-row">
          <a href="tel:+852${escapeDriverHtml(cleanPhone)}" class="btn-call">
            <i class="fa-solid fa-phone"></i> 致電
          </a>
          <a href="https://wa.me/852${escapeDriverHtml(cleanPhone)}" target="_blank" class="btn-wa">
            <i class="fa-brands fa-whatsapp"></i> WhatsApp
          </a>
        </div>
      `;
    }
  }

  return `
    <div class="order-card ${escapeDriverHtml(visualStatus)} ${hasModifiedUnread ? 'has-modified-unread' : ''}">
      <div class="order-header">
        <div class="order-header-left">
          <span class="order-id">#${escapeDriverHtml(bookingCode || '預約')}</span>
          ${orderTimeHtml}
          ${headerActionsHtml.join('')}
        </div>
        <div class="order-header-right">
          ${modifiedBadgeHtml}
          ${statusHtml}
        </div>
      </div>

      ${modifiedBoxHtml}
      ${driverTrackSection}

      <div class="booking-time-box">
        <span class="booking-time-label"><i class="fa-regular fa-clock"></i> 預約時間</span>
        <span class="booking-time-val">${escapeDriverHtml(scheduledTimeStr)}</span>
      </div>

      <div class="route-box">
        <div class="route-row"><span class="dot-start">起</span><span>${escapeDriverHtml(pickupText)}</span></div>
        ${stopsHtml}
        <div class="route-row"><span class="dot-end">終</span><span>${escapeDriverHtml(dropoffText)}</span></div>
      </div>

      <div class="info-list">
        <div class="info-row">
          <span class="info-label">車型</span>
          <span class="info-val">${escapeDriverHtml(bk.carType || '-')}</span>
        </div>
        <div class="info-row-split">
          <div class="split-part">
            <span class="info-label">收費模式：</span>
            <span class="info-val">${escapeDriverHtml(bk.fareMode || '正價')}</span>
          </div>
          <div class="split-part">
            <span class="info-label">預計車費：</span>
            <span class="fare-highlight">${bk.estimatedFare ? `HK$ ${escapeDriverHtml(bk.estimatedFare)}` : '-'}</span>
          </div>
        </div>
        ${remarksRowHtml}
      </div>

      ${customerSection}
      ${actionsHtml}
    </div>
  `;
}

/* ===== 渲染訂單與一週數據 ===== */
function renderOrders(serverBadges = null) {
  const isAdmin = isCurrentUserAdmin();
  updateWeeklyClearSearchBtn();

  const openOrders = orders
    .filter(o => o.status === 'open' && !isOrderCancelled(o))
    .sort(compareOrdersNewestPlaced);

  const activeInstantOrders = (isAdmin
    ? orders.filter(o => !isOrderCancelled(o) && o.status === 'claimed')
    : orders.filter(o => !isOrderCancelled(o) && o.status === 'claimed' && o.claimedBy && String(o.claimedBy.id) === String(currentUser.id))
  ).sort(compareOrdersNewestPlaced);

  const bookingsTabList = (isAdmin
    ? (Array.isArray(bookings) ? bookings : []).filter(b => {
        const st = String(b.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled';
      })
    : (Array.isArray(bookings) ? bookings : []).filter(b => isBookingRelevantToCurrentDriver(b))
  ).sort(compareBookingsNewestPlaced);

  const completedRecentOrders = orders
    .filter(o => o.status === 'completed' && !isOrderCancelled(o) && isWithinDays(o, 3))
    .filter(o => isAdmin || (o.claimedBy && currentUser && String(o.claimedBy.id) === String(currentUser.id)))
    .sort((a, b) => getOrderReferenceMs(b) - getOrderReferenceMs(a))
    .slice(0, isAdmin ? 20 : 3);

  const weeklyAllOrders = isAdmin
    ? orders
        .filter(o => isWithinDays(o, 7))
        .filter(o => {
          if (isOrderCancelled(o)) return true;
          return o.status === 'claimed' || o.status === 'completed';
        })
        .sort((a, b) => getOrderReferenceMs(b) - getOrderReferenceMs(a))
    : [];

  document.getElementById('count-open').innerText = openOrders.length;
  const countBookingsEl = document.getElementById('count-bookings');
  if (countBookingsEl) {
    countBookingsEl.innerText = bookingsTabList.length;
  }
  document.getElementById('count-active').innerText = activeInstantOrders.length;
  document.getElementById('count-completed').innerText = completedRecentOrders.length;
  document.getElementById('count-claimed').innerText = completedRecentOrders.length;

  const weeklySearchInput = document.getElementById('weekly-search-input');
  const weeklyQuery = currentTab === 'weekly' && weeklySearchInput ? weeklySearchInput.value : '';

  if (isAdmin) {
    const wkClaimed = weeklyAllOrders.filter(o => !isOrderCancelled(o) && o.status === 'claimed');
    const wkCompleted = weeklyAllOrders.filter(o => !isOrderCancelled(o) && o.status === 'completed');
    const wkCancelled = weeklyAllOrders.filter(o => isOrderCancelled(o));

    const sumFare = list => list.reduce((acc, item) => acc + (Number(item.estimatedFare ?? item.estimated_fare) || 0), 0);

    document.getElementById('count-weekly').innerText = weeklyAllOrders.length;
    document.getElementById('wk-count-claimed').innerText = wkClaimed.length;
    document.getElementById('wk-count-completed').innerText = wkCompleted.length;
    document.getElementById('wk-count-cancelled').innerText = wkCancelled.length;
    document.getElementById('wk-fare-claimed').innerText = `HK$ ${sumFare(wkClaimed)}`;
    document.getElementById('wk-fare-completed').innerText = `HK$ ${sumFare(wkCompleted)}`;
  }

  updateAdminStatusBadges(serverBadges);

  const container = document.getElementById('orders-list');

  if (currentTab === 'bookings') {
    if (bookingsError) {
      container.innerHTML = `<div class="empty-state">
        <i class="fa-solid fa-triangle-exclamation" style="margin-bottom:10px; display:block; color:var(--red);"></i>
        未能載入預約日曆：${escapeDriverHtml(bookingsError)}
      </div>`;
      return;
    }
    if (!Array.isArray(bookingsTabList) || bookingsTabList.length === 0) {
      container.innerHTML = `<div class="empty-state">
        <i class="fa-solid fa-calendar-xmark" style="margin-bottom:10px; display:block;"></i>
        暫時未有預約單
      </div>`;
      return;
    }
    container.innerHTML = bookingsTabList.map(bk => buildBookingCardHtml(bk)).join('');
    return;
  }

  if (currentTab === 'claimed') {
    if (activeInstantOrders.length === 0) {
      container.innerHTML = `<div class="empty-state">
        <i class="fa-solid fa-inbox" style="margin-bottom:10px; display:block;"></i>
        暫時未有進行中訂單
      </div>`;
      return;
    }
    container.innerHTML = activeInstantOrders.map(order => buildOrderCardHtml(order, isAdmin)).join('');
    return;
  }

  let listToRender = [];
  if (currentTab === 'open') {
    listToRender = openOrders;
  } else if (currentTab === 'completed') {
    listToRender = completedRecentOrders;
  } else if (currentTab === 'weekly' && isAdmin) {
    if (weeklyFilter === 'claimed') {
      listToRender = weeklyAllOrders.filter(o => !isOrderCancelled(o) && o.status === 'claimed');
    } else if (weeklyFilter === 'completed') {
      listToRender = weeklyAllOrders.filter(o => !isOrderCancelled(o) && o.status === 'completed');
    } else if (weeklyFilter === 'cancelled') {
      listToRender = weeklyAllOrders.filter(o => isOrderCancelled(o));
    } else {
      listToRender = weeklyAllOrders;
    }

    if (String(weeklyQuery || '').trim()) {
      listToRender = listToRender.filter(o => matchesWeeklyOrderQuery(o, weeklyQuery));
    }
  }

  if (listToRender.length === 0) {
    const emptyMsg = currentTab === 'weekly' && String(weeklyQuery || '').trim()
      ? `找不到符合「${escapeDriverHtml(weeklyQuery.trim())}」嘅一週紀錄`
      : '暫時未有相關訂單';
    container.innerHTML = `<div class="empty-state">
      <i class="fa-solid fa-inbox" style="margin-bottom:10px; display:block;"></i>
      ${emptyMsg}
    </div>`;
    return;
  }

  container.innerHTML = listToRender.map(order => buildOrderCardHtml(order, isAdmin)).join('');
}

function buildOrderCardHtml(order, isAdmin) {
  const isCancelled = isOrderCancelled(order);
  const visualStatus = isCancelled ? 'cancelled' : (order.status || 'open');
  const isMine = order.claimedBy && currentUser && String(order.claimedBy.id) === String(currentUser.id);
  const cleanCustomerPhone = cleanHkPhoneDigits(order.customerPhone);
  const canViewCustomerInfo = isAdmin || (isMine && visualStatus !== 'open');
  const orderPlacedTime = formatOrderPlacedTime(order);
  const stops = extractStops(order);
  const dropoffDisplay = formatDropoffDisplay(order);
  const fareMode = extractFareMode(order);
  const fareVal = order.estimatedFare ?? order.estimated_fare ?? '-';
  const remarks = extractRemarks(order);
  const customerDisplayName = extractCustomerDisplayName(order);

  let statusHtml = '';
  if (isCancelled) {
    statusHtml = `<span class="status-pill status-cancelled">已取消</span>`;
  } else if (order.status === 'open') {
    statusHtml = `<span class="status-pill status-open">待接單</span>`;
  } else if (order.status === 'claimed') {
    statusHtml = `<span class="status-pill status-claimed">進行中</span>`;
  } else {
    statusHtml = `<span class="status-pill status-completed">已完成</span>`;
  }

  const orderTimeHtml = orderPlacedTime
    ? `<span class="order-time-meta">· 落單 ${escapeDriverHtml(orderPlacedTime)}</span>`
    : '';

  const headerActionsHtml = [];
  if (!isCancelled && order.status === 'open' && isAdmin) {
    headerActionsHtml.push(
      `<button type="button" class="btn-header-mini btn-header-dispatch" onclick="openDispatchModal('${escapeDriverHtml(order.bookingId)}', 'assign', 'instant', '')" title="派單">
         <i class="fa-solid fa-paper-plane"></i> 派單
       </button>`
    );
  }
  if (!isCancelled && order.status === 'claimed') {
    if (isAdmin) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-manage" onclick="openManageModal('${escapeDriverHtml(order.bookingId)}')" title="管理">
           <i class="fa-solid fa-wrench"></i> 管理
         </button>`
      );
    } else if (isMine) {
      headerActionsHtml.push(
        `<button type="button" class="btn-secondary btn-header-mini" onclick="completeOrder('${escapeDriverHtml(order.bookingId)}')" title="完成">完成</button>`
      );
    }
  }

  const auditEntries = getOrderAuditEntries(order);
  const auditSectionHtml = auditEntries.length > 0
    ? `<div class="status-audit-box">
         ${auditEntries.map(e => `
           <div class="status-audit-line">
             <span><strong>${escapeDriverHtml(e.label)}</strong>${e.actor ? ` · <span class="status-audit-actor">${escapeDriverHtml(e.actor)}</span>` : ''}</span>
             ${e.time ? `<span class="status-audit-time">${escapeDriverHtml(e.time)}</span>` : ''}
           </div>
         `).join('')}
       </div>`
    : '';

  const stopsHtml = stops.map(st =>
    `<div class="route-row"><span class="dot-stop">途</span><span>${escapeDriverHtml(st)}</span></div>`
  ).join('');

  const remarksRowHtml = remarks
    ? `<div class="info-row">
         <span class="info-label">備註</span>
         <span class="info-val">${escapeDriverHtml(remarks)}</span>
       </div>`
    : '';

  let customerSection = '';
  if (canViewCustomerInfo) {
    customerSection = `
      <div class="customer-box">
        <div style="font-weight:800;">
          <i class="fa-solid fa-user"></i> ${escapeDriverHtml(customerDisplayName)}${cleanCustomerPhone ? ` · <span class="customer-phone">${escapeDriverHtml(order.customerPhone)}</span>` : ''}
        </div>
      </div>
    `;
  }

  let driverTrackSection = '';
  if (order.status !== 'open' && order.claimedBy) {
    const cleanDriverPhone = cleanHkPhoneDigits(order.claimedBy.phone);
    driverTrackSection = `
      <div class="driver-track-box">
        <div style="font-weight:900;">
          <i class="fa-solid fa-id-badge"></i> ${escapeDriverHtml(order.claimedBy.name)}（${escapeDriverHtml(order.claimedBy.plate || '無車牌')}）·
          ${cleanDriverPhone
            ? `<a href="tel:+852${escapeDriverHtml(cleanDriverPhone)}" style="color:inherit; font-weight:900; text-decoration:underline;">${escapeDriverHtml(order.claimedBy.phone)}</a>`
            : '<span>無電話</span>'}
        </div>
      </div>
    `;
  }

  const extraDetailsSection = buildExtraDetailsSection(order);

  let actionsHtml = '';
  if (!isCancelled && order.status === 'open') {
    const carEligibility = evaluateDriverCarEligibility(currentUser, order);
    if (carEligibility.allowed) {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-accept" onclick="claimOrder('${escapeDriverHtml(order.bookingId)}')">
            <i class="fa-solid fa-bolt"></i> 立即接單
          </button>
        </div>
      `;
    } else {
      actionsHtml = `
        <div class="action-row" style="flex-direction:column; align-items:stretch; gap:6px;">
          <button type="button" class="btn-secondary" disabled style="opacity:0.65; cursor:not-allowed; text-align:center;">
            <i class="fa-solid fa-ban"></i> ${escapeDriverHtml(carEligibility.reason)}
          </button>
        </div>
      `;
    }
  } else if (!isCancelled && order.status === 'claimed') {
    if (canViewCustomerInfo && cleanCustomerPhone) {
      actionsHtml = `
        <div class="action-row">
          <a href="tel:+852${escapeDriverHtml(cleanCustomerPhone)}" class="btn-call">
            <i class="fa-solid fa-phone"></i> 致電
          </a>
          <a href="https://wa.me/852${escapeDriverHtml(cleanCustomerPhone)}" target="_blank" class="btn-wa">
            <i class="fa-brands fa-whatsapp"></i> WhatsApp
          </a>
        </div>
      `;
    }
  }

  return `
    <div class="order-card ${escapeDriverHtml(visualStatus)}">
      <div class="order-header">
        <div class="order-header-left">
          <span class="order-id">#${escapeDriverHtml(order.bookingId)}</span>
          ${orderTimeHtml}
          ${headerActionsHtml.join('')}
        </div>
        <div class="order-header-right">
          ${statusHtml}
        </div>
      </div>

      ${auditSectionHtml}
      ${driverTrackSection}

      <div class="route-box">
        <div class="route-row"><span class="dot-start">起</span><span>${escapeDriverHtml(order.pickup)}</span></div>
        ${stopsHtml}
        <div class="route-row"><span class="dot-end">終</span><span>${escapeDriverHtml(dropoffDisplay)}</span></div>
      </div>

      <div class="info-list">
        <div class="info-row">
          <span class="info-label">車型</span>
          <span class="info-val">${escapeDriverHtml(order.carType || '-')}</span>
        </div>
        <div class="info-row-split">
          <div class="split-part">
            <span class="info-label">收費模式：</span>
            <span class="info-val">${escapeDriverHtml(fareMode)}</span>
          </div>
          <div class="split-part">
            <span class="info-label">預計車費：</span>
            <span class="fare-highlight">HK$ ${escapeDriverHtml(fareVal)}</span>
          </div>
        </div>
        ${remarksRowHtml}
      </div>

      ${extraDetailsSection}
      ${customerSection}
      ${actionsHtml}
    </div>
  `;
}

/* ===== 訂單操作 API ===== */
async function claimOrder(bookingId) {
  if (!currentUser) return;
  const targetOrder = orders.find(o => String(o.bookingId || o.booking_id) === String(bookingId));
  if (targetOrder) {
    const carEligibility = evaluateDriverCarEligibility(currentUser, targetOrder);
    if (!carEligibility.allowed) {
      alert(carEligibility.reason);
      return;
    }
  }

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'claim',
        bookingId,
        driverId: currentUser.id
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '接單失敗，訂單可能已被接走');
      await refreshOrders();
      return;
    }
    recordLocalOrderAudit(bookingId, 'claimed', currentUser.name);
    switchTab('claimed');
    await refreshOrders();
  } catch (e) {
    alert('接單請求失敗，請稍後再試');
  }
}

async function claimBookingOrder(bookingId, eventId) {
  if (!currentUser) return;
  const targetCode = String(currentUser.loginCode || currentUser.id || '').trim();
  const patch = {
    dispatchStatus: 'assigned',
    assignedDriverId: currentUser.id,
    assignedDriverLoginCode: targetCode,
    assignedDriverName: currentUser.name,
    assignedDriverPlate: currentUser.plate || '',
    assignedDriverPhone: currentUser.phone || '',
    assignedAtIso: new Date().toISOString()
  };
  updateLocalBookingMeta(eventId, patch);
  updateLocalBookingMeta(bookingId, patch);

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_booking',
        subAction: 'claim',
        driverId: currentUser.id,
        adminId: currentUser.id,
        bookingId,
        eventId,
        targetDriverLoginCode: targetCode
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      alert(data.error || '預約單接單失敗');
      await refreshOrders();
      return;
    }
    await refreshOrders();
  } catch (e) {
    alert('預約單接單請求失敗，請稍後再試');
  }
}

async function adminAssignOrder(bookingId, targetDriverLoginCode, mode = 'assign') {
  if (!isCurrentUserAdmin()) return;
  const driver = findDriverByCode(targetDriverLoginCode);
  const apiAction = mode === 'reassign' ? 'reassign' : 'assign';

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: apiAction,
        adminId: currentUser.id,
        bookingId,
        targetDriverLoginCode
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '指派失敗');
      return;
    }
    if (mode === 'reassign') {
      recordLocalOrderAudit(bookingId, 'reassigned', currentUser.name, driver?.name || targetDriverLoginCode);
    }
    recordLocalOrderAudit(bookingId, 'claimed', driver?.name || targetDriverLoginCode);
    await refreshOrders();
  } catch (e) {
    alert('指派請求失敗');
  }
}

async function adminUpdateBooking(bookingId, eventId, subAction, targetDriverLoginCode = '') {
  if (!currentUser) return;
  if (subAction === 'release' && !confirm(`確定要放出預約單 #${bookingId || eventId} 嗎？`)) return;
  if (subAction === 'contacted' && !confirm(`確定要將預約單 #${bookingId || eventId} 標記為已聯絡嗎？`)) return;

  const targetDriver = targetDriverLoginCode ? findDriverByCode(targetDriverLoginCode) : null;
  if (subAction === 'assign' || subAction === 'reassign') {
    const patch = {
      dispatchStatus: 'assigned',
      assignedDriverId: targetDriver?.id || '',
      assignedDriverLoginCode: targetDriver?.loginCode || targetDriverLoginCode,
      assignedDriverName: targetDriver?.name || targetDriverLoginCode,
      assignedDriverPlate: targetDriver?.plate || '',
      assignedDriverPhone: targetDriver?.phone || '',
      assignedAtIso: new Date().toISOString()
    };
    updateLocalBookingMeta(eventId, patch);
    updateLocalBookingMeta(bookingId, patch);
  } else if (subAction === 'release') {
    const cleanPatch = {
      dispatchStatus: 'pending',
      assignedDriverId: '',
      assignedDriverLoginCode: '',
      assignedDriverName: '',
      assignedDriverPlate: '',
      assignedDriverPhone: '',
      assignedAtIso: '',
      contactedByName: '',
      contactedAt: ''
    };
    updateLocalBookingMeta(eventId, cleanPatch, true);
    updateLocalBookingMeta(bookingId, cleanPatch, true);
  } else if (subAction === 'contacted') {
    const patch = {
      dispatchStatus: 'contacted',
      contactedByName: currentUser.name || '',
      contactedAt: formatNowHkShort()
    };
    updateLocalBookingMeta(eventId, patch);
    updateLocalBookingMeta(bookingId, patch);
  }

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_booking',
        subAction,
        adminId: currentUser.id,
        driverId: currentUser.id,
        bookingId,
        eventId,
        targetDriverLoginCode
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      alert(data.error || '更新預約單失敗');
      return;
    }
    await refreshOrders();
  } catch (e) {
    alert('更新預約單請求失敗');
  }
}

async function releaseOrder(bookingId) {
  if (!isCurrentUserAdmin()) return;
  if (!confirm('確定要放出訂單並重新放回待接即時單嗎？')) return;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'release',
        adminId: currentUser.id,
        bookingId
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '放出訂單失敗');
      return;
    }
    await refreshOrders();
  } catch (e) {
    alert('放出訂單請求失敗');
  }
}

async function completeOrder(bookingId) {
  if (!currentUser) return;
  const payload = {
    action: 'complete',
    bookingId
  };
  if (isCurrentUserAdmin()) {
    payload.adminId = currentUser.id;
  } else {
    payload.driverId = currentUser.id;
  }

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '更新失敗');
      return;
    }
    recordLocalOrderAudit(bookingId, 'completed', currentUser.name);
    await refreshOrders();
  } catch (e) {
    alert('更新請求失敗');
  }
}

async function cancelOrder(bookingId) {
  if (!isCurrentUserAdmin()) return;
  if (!confirm(`確定要取消訂單 #${bookingId} 嗎？`)) return;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'cancel',
        adminId: currentUser.id,
        cancelledBy: currentUser.name,
        cancelOperator: currentUser.name,
        bookingId
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '取消訂單失敗');
      return;
    }
    recordLocalOrderAudit(bookingId, 'cancelled', currentUser.name);
    await refreshOrders();
  } catch (e) {
    alert('取消訂單請求失敗');
  }
}

document.addEventListener('keydown', function(event) {
  if (event.key === 'Escape') {
    const pinBackdrop = document.getElementById('driver-admin-pin-backdrop');
    if (pinBackdrop && !pinBackdrop.classList.contains('hidden')) {
      closeDriverAdminPinModal();
      return;
    }
    if (activeManageBookingId) {
      closeManageModal();
      return;
    }
    if (activeDispatchBookingId || activeDispatchEventId) {
      closeDispatchModal();
    }
  }
});

document.addEventListener('visibilitychange', function() {
  if (document.visibilityState === 'visible' && currentUser) {
    refreshOrders();
    syncPushSubscriptionForCurrentUser();
  }
});

window.addEventListener('storage', function(event) {
  if (event.key === DRIVERS_STORAGE_KEY) {
    syncAvailableDriversFromData({});
  }
});

registerAppServiceWorker();
loadState();
if (currentUser) {
  enterDashboard();
}