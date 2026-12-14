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
const INSTANT_SHIPPED_STORAGE_KEY = 'taxi_dispatch_instant_shipped_v1';
const CLEAN_BADGE_STATE_PREFIX = 'taxi_clean_badge_v2_';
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

const BADGE_ELEMENT_IDS = [
  'badge-open',
  'badge-bookings',
  'badge-claimed',
  'badge-completed',
  'badge-cancelled',
  'badge-weekly-data'
];

const ACTIVE_INSTANT_STATUSES = new Set([
  'claimed',
  'shipped',
  'in_progress',
  'assigned',
  'accepted',
  'matching',
  'pairing',
  'matched',
  'driver_matched',
  'paired',
  'dispatched',
  'dispatching'
]);

let currentUser = null;
let currentTab = 'open';
let weeklyFilter = 'all';
let orders = [];
let bookings = [];
let bookingsError = '';
let availableDrivers = [];
let activeDispatchBookingId = '';
let activeDispatchEventId = '';
let activeDispatchTargetKind = 'instant'; // 'instant' | 'booking'
let activeDispatchMode = 'assign';
let activeManageBookingId = '';
let activeManageTargetKind = 'instant'; // 'instant' | 'booking'
let activeManageBookingCode = '';
let activeManageEventId = '';
let pollTimer = null;
let isRefreshingOrders = false;
let isVerifyingDriverAdminPin = false;
let isLoggingIn = false;
let swRegistration = null;

let knownOrderIds = new Set();
let isFirstOrderLoad = true;
let soundEnabled = true;
let audioCtx = null;
let activeRingtoneAudio = null;

function isCurrentUserAdmin() {
  return Boolean(currentUser && String(currentUser.role || '').toLowerCase() === 'admin');
}

function getCurrentActorPhone() {
  if (!currentUser || typeof currentUser !== 'object') return '';
  const rawPhone =
    currentUser.phone ||
    currentUser.mobile ||
    currentUser.tel ||
    currentUser.contactPhone ||
    currentUser.contact_phone ||
    '';
  return cleanHkPhoneDigits(rawPhone) || String(rawPhone || '').trim();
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

/* ===== 即時單本地已出貨狀態暫存 ===== */
function readInstantShippedMap() {
  try {
    const raw = localStorage.getItem(INSTANT_SHIPPED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveInstantShippedMap(map) {
  try {
    localStorage.setItem(INSTANT_SHIPPED_STORAGE_KEY, JSON.stringify(map || {}));
  } catch (e) {}
}

function setInstantOrderShippedLocal(bookingId, actorName, actorPhone = '') {
  const key = String(bookingId || '').trim();
  if (!key) return;
  const map = readInstantShippedMap();
  map[key] = {
    shipped: true,
    shippedBy: String(actorName || currentUser?.name || '管理員').trim(),
    shippedByPhone: String(actorPhone || getCurrentActorPhone() || '').trim(),
    shippedAt: formatNowHkShort(),
    ts: Date.now()
  };
  saveInstantShippedMap(map);
}

function clearInstantOrderShippedLocal(bookingId) {
  const key = String(bookingId || '').trim();
  if (!key) return;
  const map = readInstantShippedMap();
  if (map[key]) {
    delete map[key];
    saveInstantShippedMap(map);
  }
}

function isInstantOrderShipped(order) {
  if (!order || typeof order !== 'object') return false;
  if (isOrderCancelled(order) || String(order.status || '').toLowerCase() === 'completed') {
    return false;
  }
  const st = String(order.status || order.dispatchStatus || '').trim().toLowerCase();
  if (st === 'shipped' || order.shipped === true || Boolean(order.shippedAt || order.shipped_at)) {
    return true;
  }
  const keys = [order.bookingId, order.booking_id, order.id]
    .map(v => String(v || '').trim())
    .filter(Boolean);
  const map = readInstantShippedMap();
  return keys.some(k => Boolean(map[k] && map[k].shipped));
}

function isInstantOrderActiveInProgress(order) {
  if (!order || typeof order !== 'object') return false;
  if (isOrderCancelled(order)) return false;
  const st = String(order.status || order.dispatchStatus || order.order_status || '').trim().toLowerCase();
  if (st === 'completed' || st === 'done' || st === 'finished' || st === 'open' || st === 'pending') {
    return false;
  }
  if (ACTIVE_INSTANT_STATUSES.has(st)) {
    return true;
  }
  return isInstantOrderShipped(order);
}

function isOrderAssignedToCurrentUser(order) {
  if (!order || !currentUser) return false;
  const myIds = new Set(
    [currentUser.id, currentUser.loginCode]
      .map(v => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const myName = String(currentUser.name || '').trim().toLowerCase();

  const claimedObj = order.claimedBy && typeof order.claimedBy === 'object' ? order.claimedBy : {};
  const candidateIds = [
    claimedObj.id,
    claimedObj.loginCode,
    claimedObj.login_code,
    order.claimedById,
    order.claimed_by_id,
    order.claimedByLoginCode,
    order.claimed_by_login_code,
    order.driverId,
    order.driver_id,
    order.assignedDriverId,
    order.assigned_driver_id
  ]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean);

  if (candidateIds.some(id => myIds.has(id))) {
    return true;
  }

  const candidateNames = [
    claimedObj.name,
    claimedObj.displayName,
    order.claimedByName,
    order.claimed_by_name,
    order.driverName,
    order.driver_name,
    order.assignedDriverName,
    order.assigned_driver_name
  ]
    .map(v => String(v || '').trim().toLowerCase())
    .filter(Boolean);

  return Boolean(myName && candidateNames.includes(myName));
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
    if (localPatch.dispatchStatus === 'assigned' || localPatch.dispatchStatus === 'contacted' || localPatch.dispatchStatus === 'shipped') {
      if (!merged.assignedDriverName && localPatch.assignedDriverName) merged.assignedDriverName = localPatch.assignedDriverName;
      if (!merged.assignedDriverId && localPatch.assignedDriverId) merged.assignedDriverId = localPatch.assignedDriverId;
      if (!merged.assignedDriverLoginCode && localPatch.assignedDriverLoginCode) merged.assignedDriverLoginCode = localPatch.assignedDriverLoginCode;
      if (!merged.assignedDriverPlate && localPatch.assignedDriverPlate) merged.assignedDriverPlate = localPatch.assignedDriverPlate;
      if (!merged.assignedDriverPhone && localPatch.assignedDriverPhone) merged.assignedDriverPhone = localPatch.assignedDriverPhone;
      if (!merged.assignedAtIso && localPatch.assignedAtIso) merged.assignedAtIso = localPatch.assignedAtIso;
      if (!merged.contactedByName && localPatch.contactedByName) merged.contactedByName = localPatch.contactedByName;
      if (!merged.contactedAt && localPatch.contactedAt) merged.contactedAt = localPatch.contactedAt;
      if (!merged.shippedByName && localPatch.shippedByName) merged.shippedByName = localPatch.shippedByName;
      if (!merged.shippedAt && localPatch.shippedAt) merged.shippedAt = localPatch.shippedAt;
      merged.dispatchStatus = localPatch.dispatchStatus;
    }
    return merged;
  }

  if (!merged.assignedDriverName && localPatch.assignedDriverName) merged.assignedDriverName = localPatch.assignedDriverName;
  if (!merged.assignedDriverId && localPatch.assignedDriverId) merged.assignedDriverId = localPatch.assignedDriverId;
  if (!merged.assignedDriverLoginCode && localPatch.assignedDriverLoginCode) merged.assignedDriverLoginCode = localPatch.assignedDriverLoginCode;
  if (!merged.assignedDriverPlate && localPatch.assignedDriverPlate) merged.assignedDriverPlate = localPatch.assignedDriverPlate;
  if (!merged.assignedDriverPhone && localPatch.assignedDriverPhone) merged.assignedDriverPhone = localPatch.assignedDriverPhone;
  if (!merged.assignedAtIso && localPatch.assignedAtIso) merged.assignedAtIso = localPatch.assignedAtIso;
  if (!merged.contactedByName && localPatch.contactedByName) merged.contactedByName = localPatch.contactedByName;
  if (!merged.contactedAt && localPatch.contactedAt) merged.contactedAt = localPatch.contactedAt;
  if (!merged.shippedByName && localPatch.shippedByName) merged.shippedByName = localPatch.shippedByName;
  if (!merged.shippedAt && localPatch.shippedAt) merged.shippedAt = localPatch.shippedAt;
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
  const isShipped = Boolean(
    bk.shipped === true ||
    st === 'shipped' ||
    String(bk.shippedAt || bk.shipped_at || '').trim() ||
    String(bk.shippedByName || bk.shipped_by || '').trim()
  );
  return hasDriver || isContacted || isShipped || st === 'assigned' || st === 'claimed' || st === 'in_progress';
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

function compareBookingsNewestPlaced(a, b) {
  return getBookingPlacedTimeMs(b) - getBookingPlacedTimeMs(a);
}

/* ===== 紅點標記 ===== */
function clearAllBadgeElements() {
  BADGE_ELEMENT_IDS.forEach(elId => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  });
}

function getCleanBadgeStorageKey() {
  return CLEAN_BADGE_STATE_PREFIX + String(currentUser?.id || 'default');
}

function loadCleanBadgeState() {
  try {
    const raw = localStorage.getItem(getCleanBadgeStorageKey());
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveCleanBadgeState(stateObj) {
  try {
    localStorage.setItem(getCleanBadgeStorageKey(), JSON.stringify(stateObj || {}));
  } catch (e) {}
}

function getOrderUniqueKey(order) {
  return String(order?.bookingId || order?.booking_id || order?.id || '').trim();
}

function getCurrentBucketKeys(bucketKey) {
  const isAdmin = isCurrentUserAdmin();

  if (bucketKey === 'open') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => !isOrderCancelled(o) && String(o.status || '').toLowerCase() === 'open')
      .map(getOrderUniqueKey)
      .filter(Boolean);
  }

  if (bucketKey === 'bookings') {
    const list = isAdmin
      ? (Array.isArray(bookings) ? bookings : []).filter(bk => {
          const st = String(bk?.dispatchStatus || '').toLowerCase();
          return st !== 'completed' && st !== 'cancelled';
        })
      : (Array.isArray(bookings) ? bookings : []).filter(bk => isBookingRelevantToCurrentDriver(bk));
    return list.map(getBookingIdentityKey).filter(Boolean);
  }

  if (bucketKey === 'claimed') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => {
        if (!isInstantOrderActiveInProgress(o)) return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .map(getOrderUniqueKey)
      .filter(Boolean);
  }

  if (bucketKey === 'completed') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => {
        if (isOrderCancelled(o) || String(o.status || '').toLowerCase() !== 'completed') return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .map(getOrderUniqueKey)
      .filter(Boolean);
  }

  if (bucketKey === 'cancelled') {
    if (!isAdmin) return [];
    return (Array.isArray(orders) ? orders : [])
      .filter(o => isOrderCancelled(o))
      .map(getOrderUniqueKey)
      .filter(Boolean);
  }

  if (bucketKey === 'weekly_data') {
    if (!isAdmin) return [];
    return (Array.isArray(orders) ? orders : [])
      .filter(o => isWithinDays(o, 7) && (isOrderCancelled(o) || isInstantOrderActiveInProgress(o) || o.status === 'completed'))
      .map(getOrderUniqueKey)
      .filter(Boolean);
  }

  return [];
}

function setSingleBadge(elId, count) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (count > 0) {
    el.textContent = count > 99 ? '99+' : String(count);
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function markAdminBadgeSeen(bucketKey) {
  if (!currentUser || !bucketKey) return;
  const state = loadCleanBadgeState();
  const currentKeys = getCurrentBucketKeys(bucketKey);
  state[bucketKey] = {
    seenKeys: currentKeys,
    seenCount: currentKeys.length
  };
  saveCleanBadgeState(state);
  updateAdminStatusBadges();
}

function updateAdminStatusBadges() {
  clearAllBadgeElements();
  if (!currentUser) return;

  const state = loadCleanBadgeState();
  const isAdmin = isCurrentUserAdmin();

  function computeNewCountForBucket(bucketKey) {
    const keys = getCurrentBucketKeys(bucketKey);
    const saved = state[bucketKey];

    if (!saved || !Array.isArray(saved.seenKeys)) {
      state[bucketKey] = {
        seenKeys: keys,
        seenCount: keys.length
      };
      saveCleanBadgeState(state);
      return 0;
    }

    const seenSet = new Set(saved.seenKeys.map(String));
    const newItems = keys.filter(k => !seenSet.has(String(k)));
    return newItems.length;
  }

  setSingleBadge('badge-open', computeNewCountForBucket('open'));
  setSingleBadge('badge-bookings', computeNewCountForBucket('bookings'));
  setSingleBadge('badge-claimed', computeNewCountForBucket('claimed'));
  setSingleBadge('badge-completed', computeNewCountForBucket('completed'));

  if (!isAdmin) {
    setSingleBadge('badge-cancelled', 0);
    setSingleBadge('badge-weekly-data', 0);
    return;
  }

  setSingleBadge('badge-cancelled', computeNewCountForBucket('cancelled'));
  setSingleBadge('badge-weekly-data', computeNewCountForBucket('weekly_data'));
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
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller && currentUser) {
          refreshOrders();
        }
      });
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (currentUser) {
        refreshOrders();
      }
    });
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

function setDriverAdminButtonHidden(hidden) {
  try {
    const shouldHide = Boolean(hidden);
    const selectors = [
      '#driver-admin-btn',
      '#admin-drivers-btn',
      '.driver-admin-btn',
      '[data-action="driver-admin"]',
      '[onclick*="openDriverAdminWithGuard"]',
      '[href*="database.html"]'
    ];
    document.querySelectorAll(selectors.join(',')).forEach(el => {
      el.classList.toggle('hidden', shouldHide);
      if (shouldHide) {
        el.setAttribute('hidden', '');
      } else {
        el.removeAttribute('hidden');
      }
    });
    document.querySelectorAll('button, a, [role="button"]').forEach(el => {
      const txt = String(el.textContent || '').replace(/\s+/g, '').trim();
      const onclickAttr = String(el.getAttribute('onclick') || '');
      const hrefAttr = String(el.getAttribute('href') || '');
      if (
        txt === '司機管理' ||
        onclickAttr.includes('openDriverAdminWithGuard') ||
        onclickAttr.includes('database.html') ||
        hrefAttr.includes('database.html')
      ) {
        el.classList.toggle('hidden', shouldHide);
        if (shouldHide) {
          el.setAttribute('hidden', '');
        } else {
          el.removeAttribute('hidden');
        }
      }
    });
  } catch (e) {}
}

function syncDriverAdminButtonVisibility() {
  const isLoggedInAdmin = Boolean(
    currentUser && String(currentUser.role || '').trim().toLowerCase() === 'admin'
  );
  setDriverAdminButtonHidden(!isLoggedInAdmin);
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

/* ===== 狀態時間與經手人紀錄 ===== */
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
        ...Object.entries(entry || {})
          .filter(([k]) => k !== 'reassignedHistory')
          .map(([, v]) => Number(v?.ts) || 0)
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

  const shortMatch = str.match(/^(\d{2}\/\d{2})\s+(\d{1,2}):(\d{2})$/);
  if (shortMatch) {
    return `${shortMatch[1]} ${normalizeHour24(shortMatch[2])}:${shortMatch[3]}`;
  }

  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
  const normalizedIso = !hasTimezone && /^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(str)
    ? `${str.replace(' ', 'T')}+08:00`
    : str;

  const d = new Date(normalizedIso);
  if (!Number.isNaN(d.getTime())) {
    return formatDateParts24Hk(d, false);
  }

  return normalize24HourTimeStr(str);
}

function recordLocalOrderAudit(bookingId, statusKey, actorName, detailNote, extraOpts = {}) {
  if (!bookingId || statusKey === 'reassigned') return;
  const map = readAuditLogs();
  const key = String(bookingId);
  if (!map[key]) map[key] = {};
  const nowShort = formatNowHkShort();
  const nowTs = Date.now();
  const cleanActor = actorName || currentUser?.name || '系統';

  map[key][statusKey] = Object.assign({
    actor: cleanActor,
    time: nowShort,
    ts: nowTs,
    note: detailNote || ''
  }, extraOpts && typeof extraOpts === 'object' ? extraOpts : {});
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
  const auditStore = readAuditLogs();
  const candidateKeys = [order?.bookingId, order?.booking_id, order?.id]
    .map(v => String(v || '').trim())
    .filter(Boolean);
  let localMap = {};
  for (const k of candidateKeys) {
    if (auditStore[k]) {
      localMap = Object.assign({}, localMap, auditStore[k]);
    }
  }
  const entries = [];

  const serverLogs = Array.isArray(order?.reassignmentLogs)
    ? order.reassignmentLogs
    : (Array.isArray(order?.reassignment_logs) ? order.reassignment_logs : []);

  const seenKeys = new Set();
  const pushLogEntry = (label, actorText, timeText) => {
    const cleanLabel = String(label || '').trim() || '處理紀錄';
    const cleanActor = String(actorText || '').trim();
    const cleanTime = formatAnyTimestamp(timeText);
    if (!cleanLabel && !cleanActor && !cleanTime) return;
    const dedupeKey = `${cleanLabel}|${cleanActor}|${cleanTime}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    entries.push({
      label: cleanLabel,
      actor: cleanActor,
      time: cleanTime
    });
  };

  serverLogs.forEach(item => {
    if (!item) return;
    if (typeof item === 'string') {
      const m = item.match(/^(已指派|已改派|已接單|已放出|已出貨|已完成|已取消)\s*[·：:]\s*(.+)$/);
      const label = m ? m[1] : '處理紀錄';
      const actorPart = m ? m[2].trim() : item.trim();
      pushLogEntry(label, actorPart, order.completedAt || order.completed_at || order.reassignedAt || order.reassigned_at || order.claimedAt || order.claimed_at || '');
    } else if (typeof item === 'object') {
      const rawText = String(item.text || item.note || '').trim();
      const m = rawText.match(/^(已指派|已改派|已接單|已放出|已出貨|已完成|已取消)\s*[·：:]\s*(.+)$/);
      const kind = String(item.kind || '').trim().toLowerCase();
      const label = m
        ? m[1]
        : (kind === 'assign' ? '已指派' :
           kind === 'claim' ? '已接單' :
           kind === 'release' ? '已放出' :
           kind === 'shipped' ? '已出貨' :
           kind === 'complete' ? '已完成' :
           kind === 'cancel' ? '已取消' : '已改派');

      let actorPart = '';
      if (item.by && item.to && (label === '已指派' || label === '已改派')) {
        actorPart = `${item.by} → ${item.to}`;
      } else if (item.from && label === '已放出' && item.by) {
        actorPart = `${item.by}（${item.from}）`;
      } else if (m) {
        actorPart = m[2].trim();
      } else {
        actorPart = item.by || item.to || rawText;
      }

      pushLogEntry(
        label,
        actorPart,
        item.at || item.completed_at || item.reassigned_at || item.timeLabel || ''
      );
    }
  });

  if (!entries.some(e => e.label === '已指派' || e.label === '已改派' || e.label === '已接單')) {
    const reassignedTime = formatAnyTimestamp(order.reassignedAt || order.reassigned_at || '');
    const reassignedActor = order.reassignedBy || order.reassigned_by || '';
    const reassignedTarget = order.reassignedTo || order.reassigned_to || '';
    if (reassignedTime || reassignedActor) {
      pushLogEntry(
        order.assignedByAdmin ? '已指派' : '已改派',
        reassignedActor + (reassignedTarget ? ` → ${reassignedTarget}` : ''),
        reassignedTime
      );
    } else if (order.claimedBy?.name && String(order.status || '').toLowerCase() !== 'open') {
      pushLogEntry(
        order.assignedByAdmin ? '已指派' : '已接單',
        order.claimedBy.name,
        order.claimedAt || order.claimed_at || ''
      );
    }
  }

  const shippedTime = formatAnyTimestamp(order?.shippedAt || order?.shipped_at || localMap.shipped?.time);
  const shippedActor = String(order?.shippedBy || order?.shipped_by || localMap.shipped?.actor || '').trim();
  if ((shippedTime || shippedActor) && !entries.some(e => e.label === '已出貨')) {
    pushLogEntry('已出貨', shippedActor, shippedTime);
  }

  const isCompleted = String(order?.status || '').toLowerCase() === 'completed';
  const completedTime = formatAnyTimestamp(
    order?.completedAt || order?.completed_at || localMap.completed?.time
  );
  const localCompletedActor = String(localMap.completed?.actor || '').trim();
  const completedByAdminFlag = Boolean(
    order?.completedByAdmin === true ||
    order?.completed_by_admin === true ||
    localMap.completed?.byAdmin === true
  );
  const completedActor = String(
    (localCompletedActor
      ? localCompletedActor
      : (completedByAdminFlag
          ? (order?.completedByAdminName || order?.completed_by_admin_name || order?.completedBy || order?.completed_by || '')
          : (order?.completedBy || order?.completed_by || order?.claimedBy?.name || '')))
  ).trim();

  if (localCompletedActor) {
    const existingCompletedIdx = entries.findIndex(e => e.label === '已完成');
    if (existingCompletedIdx !== -1) {
      entries[existingCompletedIdx].actor = localCompletedActor;
      if (completedTime) entries[existingCompletedIdx].time = completedTime;
    }
  }

  if ((isCompleted || completedTime) && !entries.some(e => e.label === '已完成')) {
    pushLogEntry('已完成', completedActor, completedTime);
  }

  const isCancelled = isOrderCancelled(order);
  const cancelledTime = formatAnyTimestamp(
    order.cancelledAt || order.cancelled_at || order.canceledAt || order.canceled_at || localMap.cancelled?.time
  );
  const cancelledActor = resolveCancelActor(order, localMap.cancelled);
  if (isCancelled || cancelledTime || localMap.cancelled?.actor) {
    pushLogEntry('已取消', cancelledActor, cancelledTime || formatOrderPlacedTime(order));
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

/* ===== 「管理」彈窗（統一即時單與預約單派單／改派／放出／已出貨／完成／取消管理操作） ===== */
function isInstantOrderOpenStatus(bookingId) {
  const target = String(bookingId || '').trim();
  if (!target) return false;
  const found = (Array.isArray(orders) ? orders : []).find(
    o => String(o?.bookingId || o?.booking_id || o?.id || '').trim() === target
  );
  if (!found) return false;
  return !isOrderCancelled(found) && String(found.status || '').trim().toLowerCase() === 'open';
}

function isBookingOrderOpenStatus(bookingCode = '', eventId = '') {
  const targetCode = String(bookingCode || '').trim().toLowerCase();
  const targetEvent = String(eventId || '').trim().toLowerCase();
  if (!targetCode && !targetEvent) return false;
  const found = (Array.isArray(bookings) ? bookings : []).find(b => {
    const bCode = String(b?.bookingId || '').trim().toLowerCase();
    const bId = String(b?.id || '').trim().toLowerCase();
    return (targetEvent && bId === targetEvent) || (targetCode && (bCode === targetCode || bId === targetCode));
  });
  if (!found) return false;
  const st = String(found.dispatchStatus || '').trim().toLowerCase();
  if (st === 'completed' || st === 'cancelled' || st === 'canceled') return false;
  return !isBookingInProgress(found);
}

function openManageModal(bookingId, targetKind = 'instant', bookingCode = '', eventId = '') {
  if (!isCurrentUserAdmin()) return;
  activeManageBookingId = String(bookingId || '');
  activeManageTargetKind = targetKind === 'booking' ? 'booking' : 'instant';
  activeManageBookingCode = String(bookingCode || bookingId || '');
  activeManageEventId = String(eventId || '');

  window.__currentManageOrderId = activeManageBookingCode || activeManageBookingId;

  const isPendingOpen = activeManageTargetKind === 'booking'
    ? isBookingOrderOpenStatus(activeManageBookingCode, activeManageEventId)
    : isInstantOrderOpenStatus(activeManageBookingId);

  const completeBtn = document.querySelector('#manage-modal-backdrop .manage-choice-btn.complete');
  if (completeBtn) {
    completeBtn.classList.toggle('hidden', isPendingOpen);
    completeBtn.disabled = isPendingOpen;
  }

  const shippedBtn = document.getElementById('manage-shipped-btn');
  if (shippedBtn) {
    shippedBtn.classList.remove('hidden');
    shippedBtn.disabled = false;
  }

  const backdrop = document.getElementById('manage-modal-backdrop');
  const idEl = document.getElementById('manage-target-order-id');
  if (!backdrop) return;
  const displayCode = activeManageBookingCode || activeManageEventId || activeManageBookingId;
  if (idEl) idEl.textContent = displayCode ? `#${displayCode}` : '';
  backdrop.classList.remove('hidden');
}

function closeManageModal() {
  activeManageBookingId = '';
  activeManageTargetKind = 'instant';
  activeManageBookingCode = '';
  activeManageEventId = '';
  window.__currentManageOrderId = '';
  const backdrop = document.getElementById('manage-modal-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function handleManageBackdropClick(event) {
  if (event.target && event.target.id === 'manage-modal-backdrop') {
    closeManageModal();
  }
}

async function manageTriggerShipped() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  const bCode = activeManageBookingCode;
  const eId = activeManageEventId;
  closeManageModal();

  if (kind === 'booking') {
    if (bCode || eId) await adminUpdateBooking(bCode, eId, 'shipped');
  } else {
    const targetOrderId = String(bCode || id || '').trim();
    if (targetOrderId) await shippedOrder(targetOrderId);
  }
}
window.manageTriggerShipped = manageTriggerShipped;

async function manageTriggerComplete() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  const bCode = activeManageBookingCode;
  const eId = activeManageEventId;
  const isPendingOpen = kind === 'booking'
    ? isBookingOrderOpenStatus(bCode, eId)
    : isInstantOrderOpenStatus(id);
  closeManageModal();
  if (isPendingOpen) {
    alert('待接單狀態禁止直接完成，請先接單或派單。');
    return;
  }
  if (kind === 'booking') {
    if (bCode || eId) await adminUpdateBooking(bCode, eId, 'complete');
  } else if (id) {
    await completeOrder(id, { fromAdminManage: true });
  }
}

async function manageTriggerRelease() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  const bCode = activeManageBookingCode;
  const eId = activeManageEventId;
  closeManageModal();
  if (kind === 'booking') {
    if (bCode || eId) await adminUpdateBooking(bCode, eId, 'release');
  } else if (id) {
    await releaseOrder(id);
  }
}

function resolveDispatchModeForTarget(id, kind, bCode, eId) {
  if (kind === 'booking') {
    const targetCode = String(bCode || id || '').trim().toLowerCase();
    const targetEvent = String(eId || '').trim().toLowerCase();
    const bk = (Array.isArray(bookings) ? bookings : []).find(item => {
      const itemCode = String(item?.bookingId || '').trim().toLowerCase();
      const itemId = String(item?.id || '').trim().toLowerCase();
      return (targetEvent && itemId === targetEvent) || (targetCode && (itemCode === targetCode || itemId === targetCode));
    });
    if (bk) {
      const hasDriver = Boolean(String(bk.assignedDriverName || bk.claimedBy?.name || '').trim());
      const st = String(bk.dispatchStatus || '').trim().toLowerCase();
      return (hasDriver || st === 'assigned' || st === 'claimed' || st === 'in_progress') ? 'reassign' : 'assign';
    }
    return 'assign';
  }

  const targetOrderId = String(id || bCode || '').trim().toLowerCase();
  const ord = (Array.isArray(orders) ? orders : []).find(item => {
    const itemId = String(item?.bookingId || item?.booking_id || item?.id || '').trim().toLowerCase();
    return targetOrderId && itemId === targetOrderId;
  });
  if (ord) {
    const st = String(ord.status || '').trim().toLowerCase();
    const hasDriver = Boolean(String(ord.claimedBy?.name || ord.claimedBy?.id || '').trim());
    return (st === 'claimed' || hasDriver) ? 'reassign' : 'assign';
  }
  return 'assign';
}

async function manageTriggerReassign() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  const bCode = activeManageBookingCode;
  const eId = activeManageEventId;
  const dispatchMode = resolveDispatchModeForTarget(id, kind, bCode, eId);
  closeManageModal();
  if (kind === 'booking') {
    await openDispatchModal(bCode || id, dispatchMode, 'booking', eId);
  } else if (id) {
    await openDispatchModal(id, dispatchMode, 'instant', '');
  }
}

async function manageTriggerCancel() {
  const id = activeManageBookingId;
  const kind = activeManageTargetKind;
  const bCode = activeManageBookingCode;
  const eId = activeManageEventId;
  closeManageModal();
  if (kind === 'booking') {
    if (bCode || eId) await adminUpdateBooking(bCode, eId, 'cancel');
  } else if (id) {
    await cancelOrder(id);
  }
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
  clearAllBadgeElements();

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
  closeDispatchModal();
  closeManageModal();
  closeDriverAdminPinModal();
  setLoginError('');
  const pwInput = document.getElementById('login-password');
  if (pwInput) pwInput.value = '';
  isFirstOrderLoad = true;
  knownOrderIds = new Set();
  clearAllBadgeElements();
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
  syncDriverAdminButtonVisibility();

  document.getElementById('current-user-name').innerText = currentUser.name;
  document.getElementById('current-user-plate').innerText = currentUser.plate ? `(${currentUser.plate})` : '';

  switchTab(currentTab);
  updateAdminStatusBadges();
  syncPushSubscriptionForCurrentUser();
  refreshOrders();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(refreshOrders, 3000);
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
  syncDriverAdminButtonVisibility();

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
  if (!currentUser || isRefreshingOrders) return;
  isRefreshingOrders = true;
  try {
    const url = `${DISPATCH_API_URL}?userId=${encodeURIComponent(currentUser.id)}&_t=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store' });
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
      renderOrders();
    }
  } catch (e) {
    console.error('讀取訂單失敗', e);
  } finally {
    isRefreshingOrders = false;
  }
}

/* ===== 訂單欄位解析 ===== */
function extractStaffCreatorName(record) {
  if (!record || typeof record !== 'object') return '';

  const staffFlag =
    record.createdByStaff === true ||
    record.created_by_staff === true ||
    record.isStaffOrder === true ||
    record.is_staff_order === true ||
    record.placedByStaff === true ||
    record.placed_by_staff === true ||
    /^(?:staff|worker|employee|dispatcher|admin_order|工作人員|職員|落單員|客服)$/i.test(
      String(
        record.orderSource ||
        record.order_source ||
        record.createdSource ||
        record.created_source ||
        record.creatorType ||
        record.creator_type ||
        ''
      ).trim()
    );

  const directFields = [
    record.createdByStaffName,
    record.created_by_staff_name,
    record.staffName,
    record.staff_name,
    record.placedByName,
    record.placed_by_name,
    record.orderedBy,
    record.ordered_by,
    record.createdByName,
    record.created_by_name,
    record.creatorName,
    record.creator_name,
    record.createdBy,
    record.created_by,
    record.creator
  ];

  for (const field of directFields) {
    if (!field) continue;
    if (typeof field === 'string') {
      const cleaned = field
        .trim()
        .replace(/^(?:由|工作人員|職員|落單|落單員)[：:\s-]*/i, '')
        .trim();
      if (
        cleaned &&
        !/^(?:customer|passenger|guest|web|app|liff|system|null|undefined|客人|客戶|系統)$/i.test(cleaned)
      ) {
        return cleaned;
      }
    } else if (typeof field === 'object') {
      const roleStr = String(field.role || field.type || field.source || '').trim().toLowerCase();
      if (roleStr && /^(?:customer|passenger|guest|web|app)$/.test(roleStr) && !staffFlag) {
        continue;
      }
      const n = String(
        field.name || field.displayName || field.display_name || field.username || field.label || ''
      ).trim();
      if (n && !/^(?:customer|passenger|guest|system|null|undefined|客人|客戶|系統)$/i.test(n)) {
        return n;
      }
    }
  }

  return '';
}

function buildOrderHeaderMetaHtml(record, fallbackCode = '') {
  const codeText = String(record?.bookingId || record?.booking_id || fallbackCode || '').trim();
  const placedTimeStr = formatOrderPlacedTime(record);
  const isAdmin = isCurrentUserAdmin();
  const staffName = isAdmin ? extractStaffCreatorName(record) : '';

  const idHtml = `<span class="order-id">#${escapeDriverHtml(codeText || '訂單')}</span>`;

  let subParts = [];
  if (isAdmin) {
    subParts.push(staffName ? `由 ${escapeDriverHtml(staffName)} 落單` : '網站自助落單');
    if (placedTimeStr) {
      subParts.push(escapeDriverHtml(placedTimeStr));
    }
  } else if (placedTimeStr) {
    subParts.push(`落單 ${escapeDriverHtml(placedTimeStr)}`);
  }

  const subHtml = subParts.length > 0
    ? `<div class="order-header-sub"><span class="order-time-meta">${subParts.join(' ')}</span></div>`
    : '';

  return { idHtml, subHtml };
}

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

function formatEstimatedFareDisplay(rawFare) {
  if (rawFare === undefined || rawFare === null) return '-';
  const str = String(rawFare).trim();
  if (!str) return '-';
  const numeric = Number(str.replace(/[^\d.]/g, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) return '-';
  return `HK$ ${str}`;
}

function extractRemarks(order) {
  const raw = order.remarks ?? order.remark ?? order.note ?? '';
  const text = String(raw || '')
    .replace(/\s*\n?\[(?:已改派|改派|已指派)[：:][^\]]*\]/g, '')
    .trim();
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
  if (!order || typeof order !== 'object') return '';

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

  const withTitle = candidates.find(c => /(?:先生|小姐|女士|生|太|太太|Mr\.?|Ms\.?|Mrs\.?) $/i.test(c));
  if (withTitle) return withTitle;
  const picked = candidates[0] || '';
  if (!picked || /^客人$/i.test(picked)) return '';
  return picked;
}

function buildCustomerInfoBoxHtml(order, canViewCustomerInfo) {
  if (!canViewCustomerInfo || !order) return '';
  const cleanPhone = cleanHkPhoneDigits(order.customerPhone ?? order.phone);
  const displayName = extractCustomerDisplayName(order);
  const rawPhoneText = String(order.customerPhone ?? order.phone ?? '').trim();

  if (!displayName && !cleanPhone) return '';

  const namePart = displayName ? escapeDriverHtml(displayName) : '';
  const phonePart = cleanPhone
    ? `<span class="customer-phone">${escapeDriverHtml(rawPhoneText || cleanPhone)}</span>`
    : '';
  const joiner = namePart && phonePart ? ' · ' : '';

  return `
    <div class="customer-box">
      <div style="font-weight:800;">
        <i class="fa-solid fa-user"></i> ${namePart}${joiner}${phonePart}
      </div>
    </div>
  `;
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

  const hasLuggageOption = !isMeaninglessValue(luggagesVal);
  const hasPetOption = hasPetRaw === true || String(hasPetRaw || '').trim() === '✅' ||
    (!isMeaninglessValue(hasPetRaw) && !/^(?:false|0|否|no)$/i.test(String(hasPetRaw || '').trim()));
  const hasWheelchairOption = hasWheelchairRaw === true || String(hasWheelchairRaw || '').trim() === '✅' ||
    (!isMeaninglessValue(hasWheelchairRaw) && !/^(?:false|0|否|no)$/i.test(String(hasWheelchairRaw || '').trim()));
  const hasSpecialCargoOrOption = hasLuggageOption || hasPetOption || hasWheelchairOption;

  const paxDigits = String(passengersVal ?? '').replace(/[^0-9.]/g, '').trim();
  const paxNum = paxDigits !== '' ? Number(paxDigits) : NaN;
  const shouldHidePassengers = (paxNum === 1 || String(passengersVal ?? '').trim() === '1人') && !hasSpecialCargoOrOption;

  if (dateVal) addItem('日期', dateVal);
  if (timeVal) addItem('時間', timeVal);
  if (flightVal) addItem('航班編號', flightVal);
  if (!shouldHidePassengers && passengersVal) {
    const paxStr = String(passengersVal).trim();
    addItem('人數', /^\d+$/.test(paxStr) ? `${paxStr}人` : paxStr);
  }
  if (luggagesVal) {
    const lugStr = String(luggagesVal).trim();
    addItem('行李件數', /^\d+$/.test(lugStr) ? `${lugStr}件` : lugStr);
  }
  if (hasPetOption) {
    addItem('寵物', typeof hasPetRaw === 'string' && !/^(?:true|1|✅)$/i.test(hasPetRaw.trim()) ? hasPetRaw.trim() : '有');
  }
  if (hasWheelchairOption) {
    addItem('輪椅放置尾箱', typeof hasWheelchairRaw === 'string' && !/^(?:true|1|✅)$/i.test(hasWheelchairRaw.trim()) ? hasWheelchairRaw.trim() : '有');
  }
  if (isWechatRaw === true || String(isWechatRaw || '').trim() === '✅') {
    addItem('微信客戶', '✅');
  }

  if (Array.isArray(paymentsVal) && paymentsVal.length > 0) {
    addItem('付款方式', paymentsVal.join(' / '));
  } else if (paymentsVal) {
    addItem('付款方式', paymentsVal);
  }

  return items;
}

function renderExtraFieldsGridHtml(extraFields) {
  if (!Array.isArray(extraFields) || extraFields.length === 0) return '';

  const fullItems = [];
  const compactItems = [];
  extraFields.forEach(item => {
    if (shouldItemBeFullRow(item)) {
      fullItems.push(item);
    } else {
      compactItems.push(item);
    }
  });

  const rows = [];
  for (let i = 0; i < compactItems.length; i += 2) {
    const first = compactItems[i];
    const second = compactItems[i + 1];
    if (!second) {
      rows.push([Object.assign({}, first, { _forceFull: true })]);
      continue;
    }
    const w1 = getExtraItemFlexWeight(first);
    const w2 = getExtraItemFlexWeight(second);
    if (w1 + w2 > 42) {
      rows.push([Object.assign({}, first, { _forceFull: true })]);
      rows.push([Object.assign({}, second, { _forceFull: true })]);
    } else {
      rows.push([
        Object.assign({}, first, { _flexGrow: w1 }),
        Object.assign({}, second, { _flexGrow: w2 })
      ]);
    }
  }

  fullItems.forEach(item => {
    rows.push([Object.assign({}, item, { _forceFull: true })]);
  });

  const renderedRows = rows.map(rowItems => {
    if (rowItems.length === 1 && rowItems[0]._forceFull) {
      const it = rowItems[0];
      return `
        <div class="order-extra-row order-extra-row-full">
          <div class="order-extra-item is-full">
            <span class="extra-label">${escapeDriverHtml(it.label)}：</span>
            <span class="extra-value">${escapeDriverHtml(it.value)}</span>
          </div>
        </div>
      `;
    }
    const cellsHtml = rowItems.map(it => {
      const grow = it._flexGrow || 10;
      return `
        <div class="order-extra-item is-compact" style="flex: ${grow} ${grow} 0; min-width: 0;">
          <span class="extra-label">${escapeDriverHtml(it.label)}：</span>
          <span class="extra-value">${escapeDriverHtml(it.value)}</span>
        </div>
      `;
    }).join('');
    return `<div class="order-extra-row order-extra-row-pair">${cellsHtml}</div>`;
  }).join('');

  return `<div class="order-extra-grid">${renderedRows}</div>`;
}

function buildOrderBodyHtml(order, options = {}) {
  const {
    showCustomerInfo = false,
    extraNoteHtml = ''
  } = options;

  const stops = extractStops(order);
  const dropoffText = formatDropoffDisplay(order);
  const fareMode = extractFareMode(order);
  const fareText = formatEstimatedFareDisplay(order.estimatedFare ?? order.estimated_fare);
  const remarksText = extractRemarks(order);
  const extraFields = extractExtraCustomerFields(order);

  const stopsHtml = stops.map(st => `
    <div class="route-line stopover-line">
      <span class="route-dot stopover"></span>
      <span>${escapeDriverHtml(st)}</span>
    </div>
  `).join('');

  const extraFieldsHtml = renderExtraFieldsGridHtml(extraFields);

  const remarksHtml = remarksText
    ? `<div class="order-remarks"><strong>備註：</strong>${escapeDriverHtml(remarksText)}</div>`
    : '';

  const customerHtml = showCustomerInfo
    ? buildCustomerInfoBoxHtml(order, true)
    : '';

  return `
    <div class="route-box">
      <div class="route-line">
        <span class="route-dot pickup"></span>
        <span>${escapeDriverHtml(order.pickup || '')}</span>
      </div>
      ${stopsHtml}
      <div class="route-line">
        <span class="route-dot dropoff"></span>
        <span>${escapeDriverHtml(dropoffText)}</span>
      </div>
    </div>
    <div class="order-meta">
      <span class="meta-tag"><i class="fa-solid fa-car"></i> ${escapeDriverHtml(order.carType || '未註明車型')}</span>
      <span class="meta-tag fare-mode"><i class="fa-solid fa-tag"></i> ${escapeDriverHtml(fareMode)}</span>
      <span class="meta-tag fare-amount"><i class="fa-solid fa-coins"></i> ${escapeDriverHtml(fareText)}</span>
    </div>
    ${extraFieldsHtml}
    ${remarksHtml}
    ${extraNoteHtml}
    ${customerHtml}
  `;
}

/* ===== 預約單顯示與渲染 ===== */
function formatBookingScheduleDisplay(bk) {
  const datePart = String(bk?.date || '').trim();
  const timePart = normalize24HourTimeStr(String(bk?.time || '').trim());
  const combined = `${datePart} ${timePart}`.trim();
  if (combined) return combined;
  const iso = String(bk?.startIso || '').trim();
  if (iso) {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return formatDateParts24Hk(d, true);
    }
  }
  return '未註明時間';
}

function buildBookingCardHtml(bk) {
  const isAdmin = isCurrentUserAdmin();
  const bookingCode = String(bk.bookingId || bk.id || '').trim();
  const eventId = String(bk.id || '').trim();
  const scheduleText = formatBookingScheduleDisplay(bk);
  const { idHtml, subHtml } = buildOrderHeaderMetaHtml(bk, bookingCode);

  const stops = extractStops(bk);
  const dropoffText = formatDropoffDisplay(bk);
  const fareMode = extractFareMode(bk);
  const fareText = formatEstimatedFareDisplay(bk.estimatedFare ?? bk.estimated_fare);
  const remarksText = extractRemarks(bk);
  const extraFields = extractExtraCustomerFields(bk);

  const assignedDriverName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim();
  const assignedDriverPlate = String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim();
  const assignedDriverPhone = String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim();
  const contactedByName = String(bk.contactedByName || '').trim();
  const contactedAtText = formatAnyTimestamp(bk.contactedAt || '');
  const shippedByName = String(bk.shippedByName || bk.shipped_by || '').trim();
  const shippedAtText = formatAnyTimestamp(bk.shippedAt || bk.shipped_at || '');
  const stLower = String(bk.dispatchStatus || '').trim().toLowerCase();
  const isContacted = Boolean(bk.contacted || stLower === 'contacted' || contactedByName || contactedAtText);
  const isShipped = Boolean(bk.shipped || stLower === 'shipped' || shippedByName || shippedAtText);
  const isAssigned = Boolean(assignedDriverName || stLower === 'assigned' || stLower === 'claimed' || stLower === 'in_progress');

  const hasCustomerMod = Boolean(bk.modifiedUnread && Array.isArray(bk.modifiedSummary) && bk.modifiedSummary.length > 0);
  const bookingKeyForMod = getBookingIdentityKey(bk);
  const modAlertHtml = hasCustomerMod ? `
    <div class="order-audit-box" style="border-color: rgba(245, 158, 11, 0.55); background: rgba(245, 158, 11, 0.12); margin-bottom: 10px;">
      <div class="order-audit-line" style="color: #FBBF24; font-weight: 800;">
        <i class="fa-solid fa-pen-to-square"></i> 客人已修改預約單${bk.modifiedTimeText ? `（${escapeDriverHtml(bk.modifiedTimeText)}）` : ''}
      </div>
      ${bk.modifiedSummary.map(ch => `<div class="order-audit-line">• ${escapeDriverHtml(ch)}</div>`).join('')}
      <div style="margin-top: 6px;">
        <button type="button" class="btn btn-secondary" style="padding: 4px 10px; font-size: 12px;" onclick="acknowledgeBookingModified('${escapeDriverHtml(bookingKeyForMod)}')">
          已知悉修改
        </button>
      </div>
    </div>
  ` : '';

  let statusBadgeHtml = '';
  if (isContacted) {
    statusBadgeHtml = `<span class="status-badge completed">已聯絡</span>`;
  } else if (isShipped) {
    statusBadgeHtml = `<span class="status-badge claimed">已出貨</span>`;
  } else if (isAssigned) {
    statusBadgeHtml = `<span class="status-badge claimed">已指派${assignedDriverName ? `：${escapeDriverHtml(assignedDriverName)}` : ''}</span>`;
  } else {
    statusBadgeHtml = `<span class="status-badge open">待接單</span>`;
  }

  let followUpHtml = '';
  const followLines = [];
  if (assignedDriverName) {
    const platePart = assignedDriverPlate ? `（${assignedDriverPlate}）` : '';
    const phonePart = assignedDriverPhone ? ` · ${assignedDriverPhone}` : '';
    followLines.push(`已指派師傅：${assignedDriverName}${platePart}${phonePart}`);
  }
  if (isShipped) {
    followLines.push(`已出貨${shippedByName ? ` · ${shippedByName}` : ''}${shippedAtText ? `（${shippedAtText}）` : ''}`);
  }
  if (isContacted) {
    followLines.push(`已聯絡客人${contactedByName ? ` · ${contactedByName}` : ''}${contactedAtText ? `（${contactedAtText}）` : ''}`);
  }
  if (followLines.length > 0) {
    followUpHtml = `
      <div class="order-audit-box">
        ${followLines.map(line => `<div class="order-audit-line">${escapeDriverHtml(line)}</div>`).join('')}
      </div>
    `;
  }

  const stopsHtml = stops.map(st => `
    <div class="route-line stopover-line">
      <span class="route-dot stopover"></span>
      <span>${escapeDriverHtml(st)}</span>
    </div>
  `).join('');

  const extraFieldsHtml = renderExtraFieldsGridHtml(extraFields);

  const remarksHtml = remarksText
    ? `<div class="order-remarks"><strong>備註：</strong>${escapeDriverHtml(remarksText)}</div>`
    : '';

  const canSeeCustomer = isAdmin || isAssigned || isContacted || isShipped;
  const customerHtml = buildCustomerInfoBoxHtml(bk, canSeeCustomer);

  let actionsHtml = '';
  if (isAdmin) {
    const manageCall = `openManageModal('${escapeDriverHtml(bookingCode || eventId)}', 'booking', '${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}')`;
    const claimCall = `adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'claim')`;
    const assignCall = `openDispatchModal('${escapeDriverHtml(bookingCode || eventId)}', '${isAssigned ? 'reassign' : 'assign'}', 'booking', '${escapeDriverHtml(eventId)}')`;
    const releaseCall = `adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'release')`;
    const completeCall = `adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'complete')`;
    const cancelCall = `adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'cancel')`;

    if (!isAssigned && !isContacted && !isShipped) {
      actionsHtml = `
        <button class="btn btn-claim" onclick="${claimCall}">
          <i class="fa-solid fa-hand-pointer"></i> 接單
        </button>
        <button class="btn btn-assign" onclick="${assignCall}">
          <i class="fa-solid fa-user-plus"></i> 派單
        </button>
        <button class="btn btn-secondary" onclick="${manageCall}">
          <i class="fa-solid fa-sliders"></i> 管理
        </button>
      `;
    } else {
      actionsHtml = `
        <button class="btn btn-secondary" onclick="${manageCall}">
          <i class="fa-solid fa-sliders"></i> 管理
        </button>
        <button class="btn btn-assign" onclick="${assignCall}">
          <i class="fa-solid fa-user-check"></i> ${isAssigned ? '改派' : '派單'}
        </button>
        <button class="btn btn-release" onclick="${releaseCall}">
          <i class="fa-solid fa-rotate-left"></i> 放出
        </button>
        ${!isContacted ? `
          <button class="btn btn-complete" onclick="${completeCall}">
            <i class="fa-solid fa-check-double"></i> 完成
          </button>
        ` : ''}
        <button class="btn btn-cancel" onclick="${cancelCall}">
          <i class="fa-solid fa-ban"></i> 取消
        </button>
      `;
    }
  } else {
    const driverCompleteCall = `adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'complete')`;
    actionsHtml = !isContacted
      ? `<button class="btn btn-complete" onclick="${driverCompleteCall}"><i class="fa-solid fa-check-double"></i> 已聯絡／完成</button>`
      : `<span class="meta-tag"><i class="fa-solid fa-check"></i> 已處理</span>`;
  }

  return `
    <div class="order-card" style="${hasCustomerMod ? 'border-color: rgba(245, 158, 11, 0.75);' : ''}">
      <div class="order-header">
        <div class="order-header-main">
          <div class="order-header-top">
            ${idHtml}
            <span class="meta-tag" style="background: rgba(59, 130, 246, 0.16); color: #93C5FD; border-color: rgba(59, 130, 246, 0.35);">
              <i class="fa-regular fa-calendar-check"></i> ${escapeDriverHtml(scheduleText)}
            </span>
          </div>
          ${subHtml}
        </div>
        ${statusBadgeHtml}
      </div>
      ${modAlertHtml}
      <div class="route-box">
        <div class="route-line">
          <span class="route-dot pickup"></span>
          <span>${escapeDriverHtml(bk.pickup || '')}</span>
        </div>
        ${stopsHtml}
        <div class="route-line">
          <span class="route-dot dropoff"></span>
          <span>${escapeDriverHtml(dropoffText)}</span>
        </div>
      </div>
      <div class="order-meta">
        <span class="meta-tag"><i class="fa-solid fa-car"></i> ${escapeDriverHtml(bk.carType || '未註明車型')}</span>
        <span class="meta-tag fare-mode"><i class="fa-solid fa-tag"></i> ${escapeDriverHtml(fareMode)}</span>
        <span class="meta-tag fare-amount"><i class="fa-solid fa-coins"></i> ${escapeDriverHtml(fareText)}</span>
      </div>
      ${extraFieldsHtml}
      ${remarksHtml}
      ${followUpHtml}
      ${customerHtml}
      <div class="order-actions">
        ${actionsHtml}
      </div>
    </div>
  `;
}

function renderBookingsTab(container) {
  const isAdmin = isCurrentUserAdmin();
  const sourceList = Array.isArray(bookings) ? bookings : [];
  const filtered = (isAdmin
    ? sourceList.filter(bk => {
        const st = String(bk?.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled';
      })
    : sourceList.filter(bk => isBookingRelevantToCurrentDriver(bk))
  ).sort(compareBookingsNewestPlaced);

  if (filtered.length === 0) {
    if (bookingsError) {
      container.innerHTML = `<div class="empty-state">預約單讀取提示：${escapeDriverHtml(bookingsError)}</div>`;
    } else {
      container.innerHTML = `<div class="empty-state">${
        isAdmin ? '暫時未有預約單' : '暫時未有指派畀你嘅預約單'
      }</div>`;
    }
    return;
  }

  container.innerHTML = filtered.map(buildBookingCardHtml).join('');
}

async function adminUpdateBooking(bookingId, eventId, subAction, targetDriverLoginCode = '') {
  if (!currentUser) return;
  const cleanId = String(bookingId || '').trim();
  const cleanEventId = String(eventId || '').trim();
  const isAdmin = isCurrentUserAdmin();

  if (!isAdmin && subAction !== 'complete') {
    alert('只有管理員可以執行此預約單操作');
    return;
  }

  const targetBk = bookings.find(b =>
    (cleanEventId && String(b.id || '').trim() === cleanEventId) ||
    (cleanId && (String(b.bookingId || '').trim() === cleanId || String(b.id || '').trim() === cleanId))
  );
  const bookingKey = getBookingIdentityKey(targetBk) || cleanEventId || cleanId;

  if (subAction === 'cancel') {
    const ok = confirm(`確定要取消預約單 #${cleanId || cleanEventId} 嗎？取消後會同步刪除日曆行程及通知訊息。`);
    if (!ok) return;
  }

  try {
    const actorName = currentUser.name || currentUser.loginCode || (isAdmin ? '管理員' : '司機');
    const actorPhone = getCurrentActorPhone();
    const nowShort = formatNowHkShort();

    if (subAction === 'shipped') {
      if (bookingKey) {
        updateLocalBookingMeta(bookingKey, {
          dispatchStatus: 'shipped',
          shipped: true,
          shippedByName: actorName,
          shippedByPhone: actorPhone,
          shippedAt: nowShort
        });
      }
      bookings = bookings.map(b => {
        if (getBookingIdentityKey(b) === bookingKey) {
          return Object.assign({}, b, {
            dispatchStatus: 'shipped',
            shipped: true,
            shippedByName: actorName,
            shippedByPhone: actorPhone,
            shippedAt: nowShort
          });
        }
        return b;
      });
      renderOrders();
      alert(`預約單 #${cleanId || cleanEventId} 已標記為已出貨（經手人：${actorName}）`);
      return;
    }

    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: subAction === 'cancel' ? 'cancel_booking' : 'update_booking',
        adminId: currentUser.id,
        bookingId: cleanId,
        eventId: cleanEventId || targetBk?.id || '',
        subAction,
        targetDriverLoginCode
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '更新預約單失敗');
      return;
    }

    if (bookingKey) {
      if (subAction === 'cancel' || subAction === 'complete') {
        updateLocalBookingMeta(bookingKey, {}, true);
      } else if (subAction === 'release') {
        updateLocalBookingMeta(bookingKey, {
          dispatchStatus: 'pending',
          assignedDriverId: '',
          assignedDriverLoginCode: '',
          assignedDriverName: '',
          assignedDriverPhone: '',
          assignedDriverPlate: '',
          assignedAtIso: '',
          contactedByName: '',
          contactedAt: ''
        }, true);
      } else if (subAction === 'claim') {
        updateLocalBookingMeta(bookingKey, {
          dispatchStatus: 'assigned',
          assignedDriverId: currentUser.id || '',
          assignedDriverLoginCode: currentUser.loginCode || '',
          assignedDriverName: actorName,
          assignedDriverPhone: currentUser.phone || '',
          assignedDriverPlate: currentUser.plate || '',
          assignedAtIso: new Date().toISOString()
        });
      } else if (subAction === 'assign' || subAction === 'reassign') {
        const assignedDriver = findDriverByCode(targetDriverLoginCode) || data.booking?.claimedBy || {};
        updateLocalBookingMeta(bookingKey, {
          dispatchStatus: 'assigned',
          assignedDriverId: assignedDriver.id || data.booking?.assignedDriverId || '',
          assignedDriverLoginCode: assignedDriver.loginCode || targetDriverLoginCode || '',
          assignedDriverName: assignedDriver.name || data.booking?.assignedDriverName || targetDriverLoginCode,
          assignedDriverPhone: assignedDriver.phone || data.booking?.assignedDriverPhone || '',
          assignedDriverPlate: assignedDriver.plate || data.booking?.assignedDriverPlate || '',
          assignedAtIso: new Date().toISOString()
        });
      } else if (subAction === 'contacted') {
        updateLocalBookingMeta(bookingKey, {
          dispatchStatus: 'contacted',
          contactedByName: actorName,
          contactedAt: nowShort
        });
      }
    }

    if (subAction === 'cancel') {
      bookings = bookings.filter(b => getBookingIdentityKey(b) !== bookingKey);
      renderOrders();
      alert(`預約單 #${cleanId || cleanEventId} 已取消`);
    } else if (subAction === 'complete') {
      bookings = bookings.filter(b => getBookingIdentityKey(b) !== bookingKey);
      renderOrders();
      alert(`預約單 #${cleanId || cleanEventId} 已完成`);
    } else {
      await refreshOrders();
    }
  } catch (e) {
    alert('更新預約單失敗，請稍後再試');
  }
}

/* ===== 訂單卡片渲染（即時單） ===== */
function renderOrders() {
  const container = document.getElementById('orders-container');
  const weeklySection = document.getElementById('weekly-stats-section');
  const isAdmin = isCurrentUserAdmin();

  syncDriverAdminButtonVisibility();
  updateAdminStatusBadges();

  if (currentTab === 'bookings') {
    weeklySection.classList.add('hidden');
    renderBookingsTab(container);
    return;
  }

  let filtered = [];

  if (currentTab === 'open') {
    weeklySection.classList.add('hidden');
    filtered = orders
      .filter(o => !isOrderCancelled(o) && String(o.status || '').toLowerCase() === 'open')
      .sort(compareOrdersNewestPlaced);
  } else if (currentTab === 'claimed') {
    weeklySection.classList.add('hidden');
    filtered = orders
      .filter(o => {
        if (!isInstantOrderActiveInProgress(o)) return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .sort(compareOrdersNewestPlaced);
  } else if (currentTab === 'completed') {
    weeklySection.classList.add('hidden');
    filtered = orders
      .filter(o => {
        if (isOrderCancelled(o) || String(o.status || '').toLowerCase() !== 'completed') return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .sort(compareOrdersNewestPlaced);
  } else if (currentTab === 'weekly') {
    if (!isAdmin) {
      switchTab('open');
      return;
    }
    weeklySection.classList.remove('hidden');
    const weeklyAll = orders.filter(
      o => isWithinDays(o, 7) && (isOrderCancelled(o) || isInstantOrderActiveInProgress(o) || o.status === 'completed')
    );
    const activeCount = weeklyAll.filter(o => isInstantOrderActiveInProgress(o)).length;
    const completedCount = weeklyAll.filter(o => !isOrderCancelled(o) && o.status === 'completed').length;
    const cancelledCount = weeklyAll.filter(o => isOrderCancelled(o)).length;

    document.getElementById('wk-count-all').innerText = weeklyAll.length;
    document.getElementById('wk-count-active').innerText = activeCount;
    document.getElementById('wk-count-completed').innerText = completedCount;
    document.getElementById('wk-count-cancelled').innerText = cancelledCount;

    const searchInputEl = document.getElementById('weekly-search-input');
    const searchQuery = searchInputEl ? searchInputEl.value : '';
    updateWeeklyClearSearchBtn();

    if (weeklyFilter === 'active') {
      filtered = weeklyAll.filter(o => isInstantOrderActiveInProgress(o));
    } else if (weeklyFilter === 'completed') {
      filtered = weeklyAll.filter(o => !isOrderCancelled(o) && o.status === 'completed');
    } else if (weeklyFilter === 'cancelled') {
      filtered = weeklyAll.filter(o => isOrderCancelled(o));
    } else {
      filtered = weeklyAll;
    }

    if (String(searchQuery || '').trim()) {
      filtered = filtered.filter(o => matchesWeeklyOrderQuery(o, searchQuery));
    }

    filtered = filtered.slice().sort(compareOrdersNewestPlaced);
  }

  if (filtered.length === 0) {
    const emptyMsg = currentTab === 'weekly' && String(document.getElementById('weekly-search-input')?.value || '').trim()
      ? '找不到符合搜尋條件嘅一週訂單紀錄'
      : '暫時未有相關訂單';
    container.innerHTML = `<div class="empty-state">${escapeDriverHtml(emptyMsg)}</div>`;
    return;
  }

  container.innerHTML = filtered.map(order => {
    const orderCancelled = isOrderCancelled(order);
    const orderShipped = isInstantOrderShipped(order);
    const orderActive = isInstantOrderActiveInProgress(order);

    let badgeClass = 'open';
    let badgeText = '待接單';
    if (orderCancelled) {
      badgeClass = 'cancelled';
      badgeText = '已取消';
    } else if (order.status === 'completed') {
      badgeClass = 'completed';
      badgeText = '已完成';
    } else if (orderShipped) {
      badgeClass = 'claimed';
      badgeText = '已出貨';
    } else if (orderActive) {
      badgeClass = 'claimed';
      badgeText = '已接單';
    }

    const driverInfo = order.claimedBy
      ? `<div class="driver-box">
          <div><strong>接單司機：</strong>${escapeDriverHtml(order.claimedBy.name)} ${order.claimedBy.plate ? `(${escapeDriverHtml(order.claimedBy.plate)})` : ''}</div>
          ${order.claimedBy.phone ? `<div><strong>司機電話：</strong>${escapeDriverHtml(order.claimedBy.phone)}</div>` : ''}
        </div>`
      : '';

    const auditEntries = isAdmin ? getOrderAuditEntries(order) : [];
    const auditHtml = auditEntries.length > 0
      ? `<div class="order-audit-box">
          ${auditEntries.map(entry => {
            const parts = [entry.label];
            if (entry.actor) parts.push(entry.actor);
            if (entry.time) parts.push(`(${entry.time})`);
            return `<div class="order-audit-line">${escapeDriverHtml(parts.join(' · '))}</div>`;
          }).join('')}
        </div>`
      : '';

    const isAssignedToMe = Boolean(order.claimedBy && isOrderAssignedToCurrentUser(order));
    const canViewCustomer = Boolean(
      !orderCancelled && (
        isAdmin ||
        (order.status !== 'open' && isAssignedToMe)
      )
    );

    const { idHtml, subHtml } = buildOrderHeaderMetaHtml(order);
    const orderCode = String(order.bookingId || order.booking_id || order.id || '').trim();
    const carEligibility = !isAdmin && order.status === 'open' && !orderCancelled
      ? evaluateDriverCarEligibility(currentUser, order)
      : { allowed: true, reason: '' };

    const extraNoteHtml = (!isAdmin && order.status === 'open' && !orderCancelled && !carEligibility.allowed)
      ? `<div class="order-remarks" style="border-left-color:#EF4444;color:#FCA5A5;"><strong>接單提示：</strong>${escapeDriverHtml(carEligibility.reason)}</div>`
      : '';

    const bodyHtml = buildOrderBodyHtml(order, {
      showCustomerInfo: canViewCustomer,
      extraNoteHtml
    });

    let actionsHtml = '';
    if (!orderCancelled) {
      if (order.status === 'open') {
        if (carEligibility.allowed) {
          actionsHtml += `<button class="btn btn-claim" onclick="claimOrder('${escapeDriverHtml(order.bookingId)}')"><i class="fa-solid fa-hand-pointer"></i> 接單</button>`;
        } else {
          actionsHtml += `<button class="btn btn-claim" disabled title="${escapeDriverHtml(carEligibility.reason)}" style="opacity:0.45;cursor:not-allowed;"><i class="fa-solid fa-ban"></i> 車款不符</button>`;
        }
        if (isAdmin) {
          actionsHtml += `<button class="btn btn-assign" onclick="openDispatchModal('${escapeDriverHtml(order.bookingId)}', 'assign', 'instant', '')"><i class="fa-solid fa-user-plus"></i> 派單</button>`;
          actionsHtml += `<button class="btn btn-secondary" onclick="openManageModal('${escapeDriverHtml(order.bookingId)}', 'instant', '${escapeDriverHtml(orderCode)}', '')"><i class="fa-solid fa-sliders"></i> 管理</button>`;
          actionsHtml += `<button class="btn btn-cancel" onclick="cancelOrder('${escapeDriverHtml(order.bookingId)}')"><i class="fa-solid fa-ban"></i> 取消</button>`;
        }
      } else if (orderActive) {
        if (isAdmin || isAssignedToMe) {
          actionsHtml += `<button class="btn btn-complete" onclick="completeOrder('${escapeDriverHtml(order.bookingId)}')"><i class="fa-solid fa-check-double"></i> 完成</button>`;
        }
        if (isAdmin) {
          actionsHtml += `<button class="btn btn-secondary" onclick="openManageModal('${escapeDriverHtml(order.bookingId)}', 'instant', '${escapeDriverHtml(orderCode)}', '')"><i class="fa-solid fa-sliders"></i> 管理</button>`;
          actionsHtml += `<button class="btn btn-assign" onclick="openDispatchModal('${escapeDriverHtml(order.bookingId)}', 'reassign', 'instant', '')"><i class="fa-solid fa-user-check"></i> 改派</button>`;
          actionsHtml += `<button class="btn btn-release" onclick="releaseOrder('${escapeDriverHtml(order.bookingId)}')"><i class="fa-solid fa-rotate-left"></i> 放出</button>`;
          actionsHtml += `<button class="btn btn-cancel" onclick="cancelOrder('${escapeDriverHtml(order.bookingId)}')"><i class="fa-solid fa-ban"></i> 取消</button>`;
        }
      }
    }

    return `
      <div class="order-card">
        <div class="order-header">
          <div class="order-header-main">
            <div class="order-header-top">${idHtml}</div>
            ${subHtml}
          </div>
          <span class="status-badge ${badgeClass}">${badgeText}</span>
        </div>
        ${bodyHtml}
        ${driverInfo}
        ${auditHtml}
        <div class="order-actions">
          ${actionsHtml}
        </div>
      </div>
    `;
  }).join('');
}

async function claimOrder(bookingId) {
  if (!currentUser) return;
  const targetOrder = orders.find(o => String(o.bookingId || o.booking_id || '') === String(bookingId));
  if (targetOrder && !isCurrentUserAdmin()) {
    const check = evaluateDriverCarEligibility(currentUser, targetOrder);
    if (!check.allowed) {
      alert(check.reason || '此訂單車款要求與你的車輛不符');
      return;
    }
  }

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'claim', bookingId, driverId: currentUser.id })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '接單失敗');
      refreshOrders();
      return;
    }
    clearInstantOrderShippedLocal(bookingId);
    recordLocalOrderAudit(bookingId, 'claimed', currentUser.name, '已接單');
    await refreshOrders();
  } catch (e) {
    alert('接單失敗');
  }
}

async function adminAssignOrder(bookingId, targetDriverLoginCode, mode = 'assign') {
  if (!currentUser || !targetDriverLoginCode) return;
  try {
    const actionName = mode === 'reassign' ? 'reassign' : 'assign';
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: actionName,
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
    clearInstantOrderShippedLocal(bookingId);
    const assignedName = data.order?.claimedBy?.name || targetDriverLoginCode;
    recordLocalOrderAudit(
      bookingId,
      'claimed',
      currentUser.name,
      `${mode === 'reassign' ? '改派' : '指派'}予 ${assignedName}`
    );
    await refreshOrders();
  } catch (e) {
    alert('指派失敗');
  }
}

async function shippedOrder(bookingId) {
  if (!currentUser || !isCurrentUserAdmin()) return;
  const cleanId = String(bookingId || '').trim();
  if (!cleanId) return;

  const actorName = currentUser.name || currentUser.loginCode || '管理員';
  const actorPhone = getCurrentActorPhone();

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'shipped',
        adminId: currentUser.id,
        bookingId: cleanId,
        shippedByUserId: currentUser.id || '',
        shippedByName: actorName,
        shippedByPhone: actorPhone
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      alert(data.error || '標記已出貨失敗');
      return;
    }
  } catch (e) {}

  setInstantOrderShippedLocal(cleanId, actorName, actorPhone);
  recordLocalOrderAudit(cleanId, 'shipped', actorName, '已出貨');
  orders = orders.map(o => {
    const oid = String(o?.bookingId || o?.booking_id || o?.id || '').trim();
    if (oid === cleanId) {
      return Object.assign({}, o, {
        status: 'shipped',
        shipped: true,
        shippedBy: actorName,
        shippedByPhone: actorPhone,
        shippedAt: formatNowHkShort()
      });
    }
    return o;
  });
  renderOrders();
  alert(`訂單 #${cleanId} 已標記為已出貨（經手人：${actorName}）`);
}

async function releaseOrder(bookingId) {
  if (!currentUser) return;
  const ok = confirm(`確定要放出訂單 #${bookingId} 畀其他司機接單嗎？`);
  if (!ok) return;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'release', adminId: currentUser.id, bookingId })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '放出失敗');
      return;
    }
    clearInstantOrderShippedLocal(bookingId);
    recordLocalOrderAudit(bookingId, 'released', currentUser.name, '已放出重新派單');
    await refreshOrders();
  } catch (e) {
    alert('放出失敗');
  }
}

async function completeOrder(bookingId, opts = {}) {
  if (!currentUser) return;
  const ok = confirm(`確定要將訂單 #${bookingId} 標記為「已完成」嗎？`);
  if (!ok) return;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'complete', driverId: currentUser.id, bookingId })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '完成失敗');
      return;
    }
    clearInstantOrderShippedLocal(bookingId);
    const isAdminActor = isCurrentUserAdmin();
    const targetOrd = orders.find(o => String(o?.bookingId || o?.booking_id || o?.id || '').trim() === String(bookingId).trim());
    const completedActorName = isAdminActor
      ? (currentUser.name || currentUser.loginCode || '管理員')
      : (targetOrd?.claimedBy?.name || currentUser.name || '司機');
    recordLocalOrderAudit(
      bookingId,
      'completed',
      completedActorName,
      '行程已完成',
      { byAdmin: isAdminActor }
    );
    await refreshOrders();
  } catch (e) {
    alert('完成失敗');
  }
}

async function cancelOrder(bookingId) {
  if (!currentUser) return;
  const ok = confirm(`確定要取消訂單 #${bookingId} 嗎？取消後會同步刪除日曆行程及通知訊息。`);
  if (!ok) return;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel', adminId: currentUser.id, bookingId })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      alert(data.error || '取消失敗');
      return;
    }
    clearInstantOrderShippedLocal(bookingId);
    recordLocalOrderAudit(bookingId, 'cancelled', currentUser.name, '管理員取消訂單');
    await refreshOrders();
  } catch (e) {
    alert('取消失敗');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  loadState();
  registerAppServiceWorker();

  const phoneInput = document.getElementById('login-phone');
  const pwInput = document.getElementById('login-password');
  const pinInput = document.getElementById('driver-admin-pin-input');

  if (pwInput) {
    pwInput.addEventListener('input', () => {
      sanitizeFourDigitInput(pwInput);
      setLoginError('');
    });
    pwInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') handleManualLogin();
    });
  }
  if (phoneInput) {
    phoneInput.addEventListener('input', () => setLoginError(''));
    phoneInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') handleManualLogin();
    });
  }
  if (pinInput) {
    pinInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') submitDriverAdminPin();
    });
  }

  if (currentUser) {
    enterDashboard();
  }
});