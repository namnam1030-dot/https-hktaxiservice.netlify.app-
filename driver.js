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
const BOOKING_NEW_ACK_STORAGE_KEY = 'taxi_dispatch_booking_new_ack_v1';
const BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY = 'taxi_dispatch_booking_just_claimed_pin_v1';
const ORDER_SNAPSHOT_STORAGE_KEY = 'taxi_dispatch_order_snapshots_v1';
const ORDER_MODIFIED_STORAGE_KEY = 'taxi_dispatch_order_modified_v1';
const BOOKING_REMINDER30_STORAGE_KEY = 'taxi_dispatch_booking_rem30_v1';
const DRIVER_CONTACT_REM_STORAGE_KEY = 'taxi_dispatch_driver_contact_rem_v1';
const INSTANT_SHIPPED_STORAGE_KEY = 'taxi_dispatch_instant_shipped_v1';
const CLEAN_BADGE_STATE_PREFIX = 'taxi_clean_badge_v2_';
const RINGTONE_CHOICE_KEY = 'taxi_driver_ringtone_choice';
const ADMIN_CATEGORY_SOUNDS_KEY = 'taxi_admin_category_sounds_v1';
const VALID_RINGTONE_CHOICES = [
  'classic_1', 'classic_2', 'classic_3',
  'system_chime', 'system_urgent', 'system_bell',
  'system_taxi', 'system_melody', 'system_phone', 'system_voice',
  'none'
];
const DEFAULT_RINGTONE_OPTIONS = [
  { value: 'classic_1', label: '🎵 經典 MSN' },
  { value: 'classic_2', label: '📳 經典 MSN 震動' },
  { value: 'classic_3', label: '💬 經典 ICQ' },
  { value: 'system_chime', label: '🔔 系統清脆提示音' },
  { value: 'system_urgent', label: '🚨 緊急搶單提示音' },
  { value: 'system_bell', label: '🛎️ 門鈴叮噹聲' },
  { value: 'system_taxi', label: '🚕 的士咪錶提示聲' },
  { value: 'system_melody', label: '🎶 輕快旋律' },
  { value: 'system_phone', label: '📞 電話響鈴' },
  { value: 'system_voice', label: '🗣️ 粵語語音播報' },
  { value: 'none', label: '🔇 關閉此類提示聲' }
];
const ADMIN_SOUND_CATEGORIES = [
  { key: 'instant', label: '⚡ 即時單', previewType: 'instant' },
  { key: 'booking', label: '📅 預約單', previewType: 'booking' },
  { key: 'unshipped', label: '⏰ 未出貨提醒', previewType: 'reminder30_repeat' },
  { key: 'modified', label: '✏️ 修改單', previewType: 'modified' }
];
const SOUND_ENABLED_KEY = 'taxi_driver_sound_enabled';
const USE_ALARM_STREAM_KEY = 'taxi_driver_use_alarm_stream_v1';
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
let isRefreshingInstantOnly = false;
let pendingRealtimeRefresh = false;
let pendingInstantRealtimeRefresh = false;
let realtimeConfigCache = null;
let supabaseRealtimeClient = null;
let supabaseRealtimeChannel = null;
let supabaseRealtimeConnected = false;
let supabaseSdkLoadingPromise = null;
let realtimeRefreshDebounceTimer = null;
let realtimeInstantDebounceTimer = null;
let lastDriversFetchedAtMs = 0;
const DRIVERS_REFRESH_TTL_MS = 5 * 60 * 1000;
const POLL_INTERVAL_NORMAL_MS = 3000;
const POLL_INTERVAL_REALTIME_MS = 10000;

function resetOrderPollTimer() {
  if (pollTimer) clearInterval(pollTimer);
  if (!currentUser) return;
  const intervalMs = supabaseRealtimeConnected ? POLL_INTERVAL_REALTIME_MS : POLL_INTERVAL_NORMAL_MS;
  pollTimer = setInterval(refreshOrders, intervalMs);
}

function scheduleRealtimeOrdersRefresh() {
  if (!currentUser) return;
  if (realtimeRefreshDebounceTimer) clearTimeout(realtimeRefreshDebounceTimer);
  realtimeRefreshDebounceTimer = setTimeout(() => {
    realtimeRefreshDebounceTimer = null;
    if (!currentUser) return;
    if (isRefreshingOrders) {
      pendingRealtimeRefresh = true;
      return;
    }
    refreshOrders();
  }, 150);
}

function scheduleRealtimeInstantRefresh() {
  if (!currentUser) return;
  if (realtimeInstantDebounceTimer) clearTimeout(realtimeInstantDebounceTimer);
  realtimeInstantDebounceTimer = setTimeout(() => {
    realtimeInstantDebounceTimer = null;
    if (!currentUser) return;
    if (isRefreshingInstantOnly || isRefreshingOrders) {
      pendingInstantRealtimeRefresh = true;
      return;
    }
    refreshInstantOrdersOnly();
  }, 100);
}

function loadSupabaseRealtimeSdk() {
  if (window.supabase && typeof window.supabase.createClient === 'function') {
    return Promise.resolve(window.supabase);
  }
  if (supabaseSdkLoadingPromise) return supabaseSdkLoadingPromise;
  supabaseSdkLoadingPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
    script.async = true;
    script.onload = () => {
      if (window.supabase && typeof window.supabase.createClient === 'function') {
        resolve(window.supabase);
      } else {
        reject(new Error('Supabase SDK loaded but createClient missing'));
      }
    };
    script.onerror = () => {
      supabaseSdkLoadingPromise = null;
      reject(new Error('Failed to load Supabase SDK'));
    };
    document.head.appendChild(script);
  });
  return supabaseSdkLoadingPromise;
}

function disconnectSupabaseRealtime() {
  if (realtimeRefreshDebounceTimer) {
    clearTimeout(realtimeRefreshDebounceTimer);
    realtimeRefreshDebounceTimer = null;
  }
  if (realtimeInstantDebounceTimer) {
    clearTimeout(realtimeInstantDebounceTimer);
    realtimeInstantDebounceTimer = null;
  }
  pendingRealtimeRefresh = false;
  pendingInstantRealtimeRefresh = false;
  if (supabaseRealtimeChannel && supabaseRealtimeClient) {
    try {
      supabaseRealtimeClient.removeChannel(supabaseRealtimeChannel);
    } catch (e) {}
  }
  supabaseRealtimeChannel = null;
  supabaseRealtimeConnected = false;
}

async function ensureSupabaseRealtimeConnected(cfg) {
  if (!currentUser) return;
  const targetCfg = (cfg && cfg.url && cfg.anonKey) ? cfg : realtimeConfigCache;
  if (!targetCfg || !targetCfg.url || !targetCfg.anonKey) return;
  realtimeConfigCache = targetCfg;
  if (supabaseRealtimeChannel) return;

  try {
    const sbGlobal = await loadSupabaseRealtimeSdk();
    if (!currentUser || supabaseRealtimeChannel) return;
    if (!supabaseRealtimeClient) {
      supabaseRealtimeClient = sbGlobal.createClient(targetCfg.url, targetCfg.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        realtime: { params: { eventsPerSecond: 5 } }
      });
    }
    const ch = supabaseRealtimeClient
      .channel('taxi_dispatch_realtime_' + String(currentUser.id || 'user'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'instant_orders' }, () => {
        scheduleRealtimeInstantRefresh();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'booking_calendar_sync' }, () => {
        scheduleRealtimeOrdersRefresh();
      })
      .subscribe((status) => {
        const isSub = status === 'SUBSCRIBED';
        if (supabaseRealtimeConnected !== isSub) {
          supabaseRealtimeConnected = isSub;
          resetOrderPollTimer();
        }
        if (isSub) {
          console.log('[Realtime] ✅ 已連線 Supabase Realtime（即時單＋預約同步 0.5 秒內更新）');
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          supabaseRealtimeConnected = false;
          resetOrderPollTimer();
        }
      });
    supabaseRealtimeChannel = ch;
  } catch (e) {
    supabaseRealtimeConnected = false;
    console.warn('[Realtime] 連線失敗，沿用 3 秒輪詢：', e && e.message ? e.message : e);
  }
}
let isVerifyingDriverAdminPin = false;
let isChangingOwnPin = false;
let isLoggingIn = false;
let swRegistration = null;
let lastSwError = '';

let knownOrderIds = new Set();
let isFirstOrderLoad = true;
let knownBookingIds = new Set();
let isFirstBookingLoad = true;
let knownInProgressMap = new Map();
let hasInitializedInProgressTracker = false;
let cancelledOrderToastTimer = null;
const deletingOrderKeys = new Set();
const deletingOrderEntries = new Map(); // idKey -> { kind, keys, displayId, bookingSnapshot, orderSnapshot }
const orderBusyEntries = new Map(); // idKey -> { kind, prefix, keys, displayId, action, shortLabel, detail }
const globalBusyEntries = new Map(); // key -> { label }
let successToastTimer = null;
let hasLoadedOrdersOnce = false;
let isInitialDashboardLoading = false;
let isRefreshingDispatchDrivers = false;
const recentlySelfCancelledMap = new Map(); // cleanId -> timestampMs
const SELF_CANCEL_SUPPRESS_MS = 20000;
let soundEnabled = true;
let audioCtx = null;
let activeRingtoneAudio = null;
let preloadedRingtoneMap = {};
let unlockedAudioKeys = new Set();
let audioFilesUnlocked = false;
let speechVoicesUnlocked = false;
let activeAlertQueueTimers = [];
let activeSpeechUtterances = [];
let pendingBlockedVoiceAlert = null;
let isSyncingPush = false;
let initialTabApplied = false;
let serverAllowTestToProd = false;

function isCurrentUserAdmin() {
  return Boolean(currentUser && String(currentUser.role || '').toLowerCase() === 'admin');
}

function isTestAccountClient(user) {
  if (!user || typeof user !== 'object') return false;
  const code = String(user.loginCode || user.login_code || '').trim().toLowerCase();
  if (!code) return false;
  return /^([1-9])\1{3}$/.test(code);
}

function isTestOrderClient(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.isTestOrder === true || record.isTestOrder === 'true' || record.is_test_order === true) return true;
  const testRe = /(?:^|[^a-zA-Z])test(?=$|[^a-zA-Z])|【測試】|\[測試\]|測試/i;
  if (record.summary && testRe.test(String(record.summary))) return true;
  if (record.remarks && testRe.test(String(record.remarks))) return true;
  if (record.pickup && /【測試】|\[測試\]/.test(String(record.pickup))) return true;
  return false;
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

const LOCAL_BOOKING_META_TTL_MS = 15000;

function updateLocalBookingMeta(bookingKey, patch, replaceMode = false) {
  if (!bookingKey) return;
  const map = readBookingMetaMap();
  const k = String(bookingKey);
  const stampedPatch = Object.assign({}, patch, { updatedAtMs: Date.now() });
  if (replaceMode) {
    map[k] = stampedPatch;
  } else {
    map[k] = Object.assign({}, map[k] || {}, stampedPatch);
  }
  saveBookingMetaMap(map);
}

function removeLocalBookingMeta(...bookingKeys) {
  const map = readBookingMetaMap();
  let dirty = false;
  bookingKeys.forEach(rawKey => {
    const k = String(rawKey || '').trim();
    if (k && Object.prototype.hasOwnProperty.call(map, k)) {
      delete map[k];
      dirty = true;
    }
  });
  if (dirty) saveBookingMetaMap(map);
}

function mergeBookingWithLocalMeta(bk) {
  if (!bk || typeof bk !== 'object') return bk;
  const map = readBookingMetaMap();
  const keys = [bk.id, bk.bookingId].map(v => String(v || '').trim()).filter(Boolean);
  let localPatch = {};
  let hasLocalPatch = false;
  for (const k of keys) {
    if (map[k]) {
      localPatch = Object.assign({}, localPatch, map[k]);
      hasLocalPatch = true;
    }
  }

  if (!hasLocalPatch) return bk;

  const updatedAtMs = Number(localPatch.updatedAtMs || 0);
  const isFresh = updatedAtMs > 0 && (Date.now() - updatedAtMs) <= LOCAL_BOOKING_META_TTL_MS;
  if (!isFresh) {
    removeLocalBookingMeta(...keys);
    return bk;
  }

  const merged = Object.assign({}, bk);
  const serverStatus = String(bk.dispatchStatus || '').trim().toLowerCase();
  const serverHasShipped = Boolean(bk.shipped || bk.shippedByName || bk.shippedAt);

  if (serverStatus === 'pending' && !String(bk.assignedDriverName || '').trim() && !bk.contacted && !serverHasShipped) {
    if (localPatch.dispatchStatus === 'assigned' || localPatch.dispatchStatus === 'contacted' || localPatch.dispatchStatus === 'shipped') {
      if (!merged.assignedDriverName && localPatch.assignedDriverName) merged.assignedDriverName = localPatch.assignedDriverName;
      if (!merged.assignedDriverId && localPatch.assignedDriverId) merged.assignedDriverId = localPatch.assignedDriverId;
      if (!merged.assignedDriverLoginCode && localPatch.assignedDriverLoginCode) merged.assignedDriverLoginCode = localPatch.assignedDriverLoginCode;
      if (!merged.assignedDriverPlate && localPatch.assignedDriverPlate) merged.assignedDriverPlate = localPatch.assignedDriverPlate;
      if (!merged.assignedDriverPhone && localPatch.assignedDriverPhone) merged.assignedDriverPhone = localPatch.assignedDriverPhone;
      if (localPatch.claimedByAdmin !== undefined) merged.claimedByAdmin = localPatch.claimedByAdmin;
      if (!merged.followedByName && localPatch.followedByName) merged.followedByName = localPatch.followedByName;
      if (!merged.followedAt && localPatch.followedAt) merged.followedAt = localPatch.followedAt;
      if (!merged.assignedAtIso && localPatch.assignedAtIso) merged.assignedAtIso = localPatch.assignedAtIso;
      if (localPatch.contacted !== undefined && !merged.contacted) merged.contacted = localPatch.contacted;
      if (!merged.contactedByName && localPatch.contactedByName) merged.contactedByName = localPatch.contactedByName;
      if (!merged.contactedAt && localPatch.contactedAt) merged.contactedAt = localPatch.contactedAt;
      if (!merged.contactedAtIso && localPatch.contactedAtIso) merged.contactedAtIso = localPatch.contactedAtIso;
      if (!merged.shippedByName && localPatch.shippedByName) merged.shippedByName = localPatch.shippedByName;
      if (!merged.shippedByPhone && localPatch.shippedByPhone) merged.shippedByPhone = localPatch.shippedByPhone;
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
  if (localPatch.contacted !== undefined && !merged.contacted) merged.contacted = localPatch.contacted;
  if (!merged.contactedByName && localPatch.contactedByName) merged.contactedByName = localPatch.contactedByName;
  if (!merged.contactedAt && localPatch.contactedAt) merged.contactedAt = localPatch.contactedAt;
  if (!merged.contactedAtIso && localPatch.contactedAtIso) merged.contactedAtIso = localPatch.contactedAtIso;
  if (!merged.shippedByName && localPatch.shippedByName) merged.shippedByName = localPatch.shippedByName;
  if (!merged.shippedByPhone && localPatch.shippedByPhone) merged.shippedByPhone = localPatch.shippedByPhone;
  if (!merged.shippedAt && localPatch.shippedAt) merged.shippedAt = localPatch.shippedAt;
  if (localPatch.dispatchStatus && (!merged.dispatchStatus || merged.dispatchStatus === 'pending')) {
    merged.dispatchStatus = localPatch.dispatchStatus;
  }
  return merged;
}

function stripSystemDispatchTagsForSnapshot(text) {
  return String(text || '')
    .replace(/\n?[\[［](?:已指派司機|已指派|已接手跟進|已出貨|已成功聯絡|已聯絡|已完成|預約已完成|已改派|改派)[^\]］]*[\]］]/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function buildBookingSnapshotPayload(bk) {
  const payload = {
    date: String(bk?.date || '').trim(),
    time: normalize24HourTimeStr(String(bk?.time || '').trim()),
    pickup: String(bk?.pickup || '').trim(),
    stopovers: Array.isArray(bk?.stopovers) ? bk.stopovers.join('、') : String(bk?.stopovers || '').trim(),
    dropoff: String(bk?.dropoff || '').trim(),
    tunnelNote: String(bk?.tunnelNote || '').trim(),
    flightNo: String(bk?.flightNo || '').trim(),
    passengers: String(bk?.passengers || '').trim(),
    luggages: String(bk?.luggages || '').trim(),
    hasPet: bk?.hasPet === true || String(bk?.hasPet) === 'true' ? '有' : '無',
    hasWheelchair: bk?.hasWheelchair === true || String(bk?.hasWheelchair) === 'true' ? '有' : '無',
    payments: String(bk?.payments || bk?.paymentMethod || '').trim(),
    customerName: String(bk?.customerName || '').trim(),
    phone: cleanHkPhoneDigits(bk?.customerPhone || bk?.phone || ''),
    carType: String(bk?.carType || '').trim(),
    fareMode: String(bk?.fareMode || '').trim(),
    estimatedFare: String(bk?.estimatedFare ?? '').trim(),
    summary: bk?.isManualCalendarBooking ? String(bk?.summary || '').trim() : '',
    manualDescription: bk?.isManualCalendarBooking ? stripSystemDispatchTagsForSnapshot(bk?.manualDescription) : '',
    remarks: stripSystemDispatchTagsForSnapshot(bk?.remarks),
    isWechatCustomer: bk?.isWechatCustomer === true || String(bk?.isWechatCustomer) === 'true' ? '是' : '否'
  };
  return Object.assign({}, payload, { signature: JSON.stringify(payload) });
}

function diffBookingSnapshots(oldSnap, newSnap) {
  const fields = [
    ['date', '預約日期'],
    ['time', '預約時間'],
    ['pickup', '起點'],
    ['stopovers', '中途站'],
    ['dropoff', '終點'],
    ['tunnelNote', '行經隧道'],
    ['flightNo', '航班編號'],
    ['passengers', '人數'],
    ['luggages', '行李件數'],
    ['hasPet', '寵物'],
    ['hasWheelchair', '輪椅放置尾箱'],
    ['payments', '付款方式'],
    ['customerName', '聯絡人'],
    ['phone', '聯絡電話'],
    ['carType', '車型'],
    ['fareMode', '收費模式'],
    ['estimatedFare', '預計車費'],
    ['summary', '日曆標題'],
    ['manualDescription', '日曆詳情'],
    ['remarks', '備註'],
    ['isWechatCustomer', '微信客戶']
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

function getUserScopedStorageKey(baseKey) {
  const uid = String(currentUser?.id || currentUser?.loginCode || 'default').trim();
  return `${baseKey}_${uid}`;
}

function readUserScopedStorageJsonMap(baseKey) {
  const scopedKey = getUserScopedStorageKey(baseKey);
  try {
    const scopedRaw = localStorage.getItem(scopedKey);
    if (scopedRaw !== null) {
      const parsed = JSON.parse(scopedRaw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    }
    const legacyRaw = localStorage.getItem(baseKey);
    if (legacyRaw) {
      const legacyParsed = JSON.parse(legacyRaw);
      if (legacyParsed && typeof legacyParsed === 'object') {
        localStorage.setItem(scopedKey, JSON.stringify(legacyParsed));
        return legacyParsed;
      }
    }
  } catch (e) {}
  return {};
}

function writeUserScopedStorageJsonMap(baseKey, map) {
  writeStorageJsonMap(getUserScopedStorageKey(baseKey), map);
}

let lastNewlyModifiedBookingsCount = 0;
let lastNewlyModifiedOrdersCount = 0;

function processBookingsCustomerModifications(rawBookings) {
  const list = Array.isArray(rawBookings) ? rawBookings : [];
  const snapMap = readUserScopedStorageJsonMap(BOOKING_SNAPSHOT_STORAGE_KEY);
  const modMap = readUserScopedStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY);
  const newAckMap = readUserScopedStorageJsonMap(BOOKING_NEW_ACK_STORAGE_KEY);
  const hasExistingSnapshots = Object.keys(snapMap).length > 0;
  const isNewAckInitialized = Boolean(newAckMap._initialized);
  if (!isNewAckInitialized) {
    newAckMap._initialized = true;
    newAckMap._initAtMs = Date.now();
  }
  const activeKeys = new Set();
  const isAdmin = isCurrentUserAdmin();
  let newlyModifiedCount = 0;

  const enriched = list.map(bk => {
    const key = getBookingIdentityKey(bk);
    if (key) activeKeys.add(key);

    const newSnap = buildBookingSnapshotPayload(bk);
    const oldSnap = key ? snapMap[key] : null;
    let modRecord = key ? modMap[key] : null;

    const st = String(bk?.dispatchStatus || '').trim().toLowerCase();
    const isBookingFinished = (
      st === 'completed' || st === 'done' || st === 'finished' ||
      st === 'cancelled' || st === 'canceled' ||
      bk?.isCompleted === true || Boolean(bk?.completedAtIso)
    );
    const isTrackableBooking = !isBookingFinished &&
      (isAdmin || isBookingRelevantToCurrentDriver(bk));

    const serverEditAtIso = String(bk?.lastEditedAtIso || '').trim();
    const serverEditBy = String(bk?.lastEditedBy || '').trim();
    const serverEditTimeText = String(
      bk?.lastEditedAt || (serverEditAtIso ? formatAnyTimestamp(serverEditAtIso) : '')
    ).trim();

    const isSuspectBlankPayload = Boolean(
      oldSnap &&
      (oldSnap.pickup || oldSnap.dropoff || oldSnap.summary) &&
      !newSnap.pickup &&
      !newSnap.dropoff &&
      !newSnap.date &&
      !newSnap.time &&
      !newSnap.summary
    );
    const hasSnapshotDiff = Boolean(
      isTrackableBooking &&
      !isSuspectBlankPayload &&
      key &&
      hasExistingSnapshots &&
      oldSnap &&
      oldSnap.signature !== newSnap.signature
    );
    const hasUnackedServerEdit = Boolean(
      isTrackableBooking &&
      key &&
      serverEditAtIso &&
      String(modRecord?.ackedServerEditIso || '').trim() !== serverEditAtIso &&
      String(modRecord?.serverEditAtIso || '').trim() !== serverEditAtIso
    );

    if (hasSnapshotDiff) {
      const changes = diffBookingSnapshots(oldSnap, newSnap);
      const flightUpdMs = bk?.flightUpdatedAt ? Date.parse(bk.flightUpdatedAt) : NaN;
      const isOnlyAutoFlightTimeSync = Boolean(
        changes.length > 0 &&
        changes.every((c) => /^預約(?:日期|時間)：/.test(c)) &&
        isAirportFlightBookingClient(bk) &&
        !hasUnackedServerEdit &&
        Number.isFinite(flightUpdMs) &&
        (Date.now() - flightUpdMs) <= 15 * 60 * 1000
      );
      if (isOnlyAutoFlightTimeSync) {
        snapMap[key] = newSnap;
        // 僅屬機管局自動靜默同步降落時間，唔觸發修改單提示（只喺埋閘先發通知）
      } else {
      const nowIso = new Date().toISOString();
      const useServerMeta = Boolean(
        serverEditAtIso && String(modRecord?.ackedServerEditIso || '').trim() !== serverEditAtIso
      );
      modRecord = {
        modifiedAtIso: useServerMeta ? serverEditAtIso : nowIso,
        modifiedTimeText: useServerMeta ? (serverEditTimeText || formatNowHkShort()) : formatNowHkShort(),
        modifiedBy: useServerMeta ? serverEditBy : '',
        modifiedSummary: changes.length > 0 ? changes : ['預約單內容已更新'],
        serverEditAtIso: serverEditAtIso || String(modRecord?.serverEditAtIso || '').trim(),
        ackedServerEditIso: '',
        unread: true
      };
      modMap[key] = modRecord;
      newlyModifiedCount += 1;
      }
    } else if (hasUnackedServerEdit) {
      const fallbackLine = (serverEditBy && serverEditBy !== '自助修改')
        ? `由 ${serverEditBy} 修改，請核對最新預約內容`
        : '客人已自助修改預約內容，請核對最新資料';
      modRecord = {
        modifiedAtIso: serverEditAtIso,
        modifiedTimeText: serverEditTimeText || formatNowHkShort(),
        modifiedBy: serverEditBy,
        modifiedSummary: [fallbackLine],
        serverEditAtIso: serverEditAtIso,
        ackedServerEditIso: '',
        unread: true
      };
      modMap[key] = modRecord;
      const editMs = Date.parse(serverEditAtIso);
      const isRecentEdit = Number.isFinite(editMs) && (Date.now() - editMs) <= 10 * 60 * 1000;
      if (oldSnap !== null || isRecentEdit) {
        newlyModifiedCount += 1;
      }
    }

    if (key && !isSuspectBlankPayload) {
      snapMap[key] = newSnap;
    }

    const isPendingNewCandidate = Boolean(
      key &&
      !isBookingFinished &&
      (isAdmin ? !isBookingInProgress(bk) : (isBookingRelevantToCurrentDriver(bk) && !isBookingDriverContacted(bk)))
    );
    const latestReleaseStamp = isPendingNewCandidate ? getLatestReleaseStampForRecord(bk) : '';
    let newAckRecord = key ? newAckMap[key] : null;
    if (key && !newAckRecord) {
      if (!isNewAckInitialized) {
        newAckRecord = {
          unread: false,
          isReleasedPin: false,
          seenReleaseStamp: latestReleaseStamp || '',
          ackedReleaseStamp: latestReleaseStamp || '',
          detectedAtIso: new Date().toISOString()
        };
      } else if (isPendingNewCandidate) {
        newAckRecord = {
          unread: true,
          isReleasedPin: Boolean(latestReleaseStamp),
          seenReleaseStamp: latestReleaseStamp || '',
          ackedReleaseStamp: '',
          detectedAtIso: bk?.releasedAtIso || bk?.createdAtIso || new Date().toISOString()
        };
      } else {
        newAckRecord = { unread: false, isReleasedPin: false, detectedAtIso: new Date().toISOString() };
      }
      newAckMap[key] = newAckRecord;
    } else if (
      key &&
      isPendingNewCandidate &&
      latestReleaseStamp &&
      String(newAckRecord.ackedReleaseStamp || '') !== latestReleaseStamp &&
      String(newAckRecord.seenReleaseStamp || '') !== latestReleaseStamp
    ) {
      newAckRecord = Object.assign({}, newAckRecord, {
        unread: true,
        isReleasedPin: true,
        seenReleaseStamp: latestReleaseStamp,
        detectedAtIso: bk?.releasedAtIso || new Date().toISOString()
      });
      newAckMap[key] = newAckRecord;
    } else if (key && newAckRecord && newAckRecord.unread && !isPendingNewCandidate) {
      newAckRecord = Object.assign({}, newAckRecord, { unread: false, isReleasedPin: false });
      newAckMap[key] = newAckRecord;
    }

    const isNewBookingUnreadFlag = Boolean(isPendingNewCandidate && newAckRecord && newAckRecord.unread === true);
    return Object.assign({}, bk, {
      modifiedAtIso: modRecord?.modifiedAtIso || '',
      modifiedTimeText: modRecord?.modifiedTimeText || '',
      modifiedBy: modRecord?.modifiedBy || '',
      modifiedSummary: Array.isArray(modRecord?.modifiedSummary) ? modRecord.modifiedSummary : [],
      modifiedUnread: Boolean(modRecord && modRecord.unread === true),
      newBookingUnread: isNewBookingUnreadFlag,
      releasedPinUnread: Boolean(isNewBookingUnreadFlag && newAckRecord && newAckRecord.isReleasedPin === true),
      newBookingDetectedAtIso: newAckRecord?.detectedAtIso || ''
    });
  });

  if (activeKeys.size > 0) {
    Object.keys(snapMap).forEach(k => {
      if (!activeKeys.has(k)) delete snapMap[k];
    });
    Object.keys(modMap).forEach(k => {
      if (!activeKeys.has(k)) delete modMap[k];
    });
    Object.keys(newAckMap).forEach(k => {
      if (k !== '_initialized' && k !== '_initAtMs' && !activeKeys.has(k)) delete newAckMap[k];
    });
  }

  writeUserScopedStorageJsonMap(BOOKING_SNAPSHOT_STORAGE_KEY, snapMap);
  writeUserScopedStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY, modMap);
  writeUserScopedStorageJsonMap(BOOKING_NEW_ACK_STORAGE_KEY, newAckMap);
  lastNewlyModifiedBookingsCount = newlyModifiedCount;
  return enriched;
}

function acknowledgeBookingModified(bookingKey) {
  const key = String(bookingKey || '').trim();
  if (!key) return;
  const modMap = readUserScopedStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY);
  const targetBk = (Array.isArray(bookings) ? bookings : []).find(bk => getBookingIdentityKey(bk) === key);
  const prev = modMap[key] || {};
  const resolvedServerIso = String(targetBk?.lastEditedAtIso || prev.serverEditAtIso || '').trim();
  modMap[key] = Object.assign({}, prev, {
    unread: false,
    ackedAtIso: new Date().toISOString(),
    serverEditAtIso: resolvedServerIso,
    ackedServerEditIso: resolvedServerIso
  });
  writeUserScopedStorageJsonMap(BOOKING_MODIFIED_STORAGE_KEY, modMap);
  bookings = bookings.map(bk => {
    if (getBookingIdentityKey(bk) === key) {
      return Object.assign({}, bk, { modifiedUnread: false });
    }
    return bk;
  });
  renderOrders();
}

function acknowledgeNewBooking(bookingKey, silent = false) {
  const key = String(bookingKey || '').trim();
  if (!key) return;
  const targetBk = (Array.isArray(bookings) ? bookings : []).find(bk => getBookingIdentityKey(bk) === key);
  const latestRel = targetBk ? getLatestReleaseStampForRecord(targetBk) : '';
  const newAckMap = readUserScopedStorageJsonMap(BOOKING_NEW_ACK_STORAGE_KEY);
  const prev = newAckMap[key] || {};
  const resolvedRel = latestRel || String(prev.seenReleaseStamp || '');
  newAckMap[key] = Object.assign({}, prev, {
    unread: false,
    isReleasedPin: false,
    seenReleaseStamp: resolvedRel,
    ackedReleaseStamp: resolvedRel,
    ackedAtIso: new Date().toISOString()
  });
  writeUserScopedStorageJsonMap(BOOKING_NEW_ACK_STORAGE_KEY, newAckMap);
  bookings = bookings.map(bk => {
    if (getBookingIdentityKey(bk) === key) {
      return Object.assign({}, bk, { newBookingUnread: false, releasedPinUnread: false });
    }
    return bk;
  });
  if (!silent) renderOrders();
}
window.acknowledgeNewBooking = acknowledgeNewBooking;

function markBookingJustClaimedPin(bookingId, eventId) {
  if (!currentUser) return;
  const keys = [eventId, bookingId].map(v => String(v || '').trim()).filter(Boolean);
  if (!keys.length) return;
  const nowMs = Date.now();
  const pinMap = readUserScopedStorageJsonMap(BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY);
  keys.forEach(k => {
    pinMap[k] = { pinnedAtMs: nowMs };
  });
  Object.keys(pinMap).forEach(k => {
    const ts = Number(pinMap[k]?.pinnedAtMs || 0);
    if (ts > 0 && nowMs - ts > SEVEN_DAYS_MS) {
      delete pinMap[k];
    }
  });
  writeUserScopedStorageJsonMap(BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY, pinMap);
}

function getBookingJustClaimedPinMs(bk) {
  if (!bk || !currentUser) return 0;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  if (st === 'completed' || st === 'cancelled' || st === 'canceled' || bk.isCompleted === true || Boolean(bk.completedAtIso)) {
    return 0;
  }
  const pinMap = readUserScopedStorageJsonMap(BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY);
  const keys = [getBookingIdentityKey(bk), bk.id, bk.bookingId].map(v => String(v || '').trim()).filter(Boolean);
  let maxMs = 0;
  keys.forEach(k => {
    const ts = Number(pinMap[k]?.pinnedAtMs || 0);
    if (ts > maxMs) maxMs = ts;
  });
  return maxMs;
}

function acknowledgeJustClaimedBooking(bookingKey, fallbackId = '', silent = false) {
  if (!currentUser) return;
  const keys = [bookingKey, fallbackId].map(v => String(v || '').trim()).filter(Boolean);
  if (!keys.length) return;
  const pinMap = readUserScopedStorageJsonMap(BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY);
  let dirty = false;
  keys.forEach(k => {
    if (Object.prototype.hasOwnProperty.call(pinMap, k)) {
      delete pinMap[k];
      dirty = true;
    }
  });
  if (dirty) {
    writeUserScopedStorageJsonMap(BOOKING_JUST_CLAIMED_PIN_STORAGE_KEY, pinMap);
  }
  if (!silent) renderOrders();
}
window.acknowledgeJustClaimedBooking = acknowledgeJustClaimedBooking;

function buildOrderSnapshotPayload(ord) {
  const payload = {
    pickup: String(ord?.pickup || '').trim(),
    stopovers: Array.isArray(ord?.stopovers) ? ord.stopovers.join('、') : String(ord?.stopovers || '').trim(),
    dropoff: String(ord?.dropoff || '').trim(),
    tunnelNote: String(ord?.tunnelNote || '').trim(),
    passengers: String(ord?.passengers || '').trim(),
    luggages: String(ord?.luggages || '').trim(),
    carType: String(ord?.carType || '').trim(),
    fareMode: String(ord?.fareMode || '').trim(),
    estimatedFare: String(ord?.estimatedFare ?? ord?.estimated_fare ?? '').trim(),
    customerName: String(ord?.customerName || '').trim(),
    phone: cleanHkPhoneDigits(ord?.customerPhone || ord?.phone || ''),
    remarks: stripSystemDispatchTagsForSnapshot(ord?.remarks)
  };
  const sigPayload = Object.assign({}, payload, {
    phone: isCurrentUserAdmin() ? payload.phone : ''
  });
  return Object.assign({}, payload, { signature: JSON.stringify(sigPayload) });
}

function diffOrderSnapshots(oldSnap, newSnap) {
  const fields = [
    ['pickup', '起點'],
    ['stopovers', '中途站'],
    ['dropoff', '終點'],
    ['tunnelNote', '行經隧道'],
    ['passengers', '人數'],
    ['luggages', '行李件數'],
    ['customerName', '聯絡人'],
    ['phone', '聯絡電話'],
    ['carType', '車型'],
    ['fareMode', '收費模式'],
    ['estimatedFare', '預計車費'],
    ['remarks', '備註']
  ];
  const changes = [];
  for (const [key, label] of fields) {
    const prevVal = String(oldSnap?.[key] ?? '').trim();
    const nextVal = String(newSnap?.[key] ?? '').trim();
    if (key === 'phone' && (!prevVal || !nextVal)) continue;
    if (prevVal !== nextVal) {
      changes.push(`${label}：${prevVal || '無'} → ${nextVal || '無'}`);
    }
  }
  return changes;
}

function processInstantOrdersModifications(rawOrders) {
  const list = Array.isArray(rawOrders) ? rawOrders : [];
  const snapMap = readUserScopedStorageJsonMap(ORDER_SNAPSHOT_STORAGE_KEY);
  const modMap = readUserScopedStorageJsonMap(ORDER_MODIFIED_STORAGE_KEY);
  const hasExistingSnapshots = Object.keys(snapMap).length > 0;
  const activeKeys = new Set();
  const isAdmin = isCurrentUserAdmin();
  let newlyModifiedCount = 0;

  const enriched = list.map(ord => {
    const key = getOrderUniqueKey(ord);
    const isArchivedBooking = Boolean(ord?.isBookingOrder || ord?.orderType === 'booking');
    const st = String(ord?.status || '').trim().toLowerCase();
    const isTrackableOrder = Boolean(
      isAdmin &&
      key &&
      !isArchivedBooking &&
      !isOrderCancelled(ord) &&
      st !== 'completed' &&
      st !== 'done' &&
      st !== 'finished' &&
      (st === 'open' || isInstantOrderActiveInProgress(ord))
    );

    if (!isTrackableOrder) {
      return Object.assign({}, ord, {
        modifiedAtIso: '',
        modifiedTimeText: '',
        modifiedBy: '',
        modifiedSummary: [],
        modifiedUnread: false
      });
    }

    activeKeys.add(key);

    const newSnap = buildOrderSnapshotPayload(ord);
    const oldSnap = snapMap[key] || null;
    let modRecord = modMap[key] || null;

    const serverEditAtIso = String(ord?.lastEditedAtIso || '').trim();
    const serverEditBy = String(ord?.lastEditedBy || '').trim();
    const serverEditTimeText = String(
      ord?.lastEditedAt || (serverEditAtIso ? formatAnyTimestamp(serverEditAtIso) : '')
    ).trim();

    const hasSnapshotDiff = Boolean(hasExistingSnapshots && oldSnap && oldSnap.signature !== newSnap.signature);
    const hasUnackedServerEdit = Boolean(
      serverEditAtIso &&
      String(modRecord?.ackedServerEditIso || '').trim() !== serverEditAtIso &&
      String(modRecord?.serverEditAtIso || '').trim() !== serverEditAtIso
    );

    if (hasSnapshotDiff) {
      const changes = diffOrderSnapshots(oldSnap, newSnap);
      if (changes.length > 0 || hasUnackedServerEdit) {
        const nowIso = new Date().toISOString();
        const useServerMeta = Boolean(
          serverEditAtIso && String(modRecord?.ackedServerEditIso || '').trim() !== serverEditAtIso
        );
        modRecord = {
          modifiedAtIso: useServerMeta ? serverEditAtIso : nowIso,
          modifiedTimeText: useServerMeta ? (serverEditTimeText || formatNowHkShort()) : formatNowHkShort(),
          modifiedBy: useServerMeta ? serverEditBy : '',
          modifiedSummary: changes.length > 0 ? changes : ['即時單內容已更新'],
          serverEditAtIso: serverEditAtIso || String(modRecord?.serverEditAtIso || '').trim(),
          ackedServerEditIso: '',
          unread: true
        };
        modMap[key] = modRecord;
        newlyModifiedCount += 1;
      }
    } else if (hasUnackedServerEdit) {
      const fallbackLine = (serverEditBy && serverEditBy !== '自助修改')
        ? `由 ${serverEditBy} 修改，請核對最新訂單內容`
        : '客人已自助修改訂單內容，請核對最新資料';
      modRecord = {
        modifiedAtIso: serverEditAtIso,
        modifiedTimeText: serverEditTimeText || formatNowHkShort(),
        modifiedBy: serverEditBy,
        modifiedSummary: [fallbackLine],
        serverEditAtIso: serverEditAtIso,
        ackedServerEditIso: '',
        unread: true
      };
      modMap[key] = modRecord;
      const editMs = Date.parse(serverEditAtIso);
      const isRecentEdit = Number.isFinite(editMs) && (Date.now() - editMs) <= 10 * 60 * 1000;
      if (oldSnap !== null || isRecentEdit) {
        newlyModifiedCount += 1;
      }
    }

    snapMap[key] = newSnap;

    return Object.assign({}, ord, {
      modifiedAtIso: modRecord?.modifiedAtIso || '',
      modifiedTimeText: modRecord?.modifiedTimeText || '',
      modifiedBy: modRecord?.modifiedBy || '',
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

  writeUserScopedStorageJsonMap(ORDER_SNAPSHOT_STORAGE_KEY, snapMap);
  writeUserScopedStorageJsonMap(ORDER_MODIFIED_STORAGE_KEY, modMap);
  lastNewlyModifiedOrdersCount = newlyModifiedCount;
  return enriched;
}

function acknowledgeInstantOrderModified(orderKey) {
  const key = String(orderKey || '').trim();
  if (!key) return;
  const modMap = readUserScopedStorageJsonMap(ORDER_MODIFIED_STORAGE_KEY);
  const targetOrd = (Array.isArray(orders) ? orders : []).find(o => getOrderUniqueKey(o) === key);
  const prev = modMap[key] || {};
  const resolvedServerIso = String(targetOrd?.lastEditedAtIso || prev.serverEditAtIso || '').trim();
  modMap[key] = Object.assign({}, prev, {
    unread: false,
    ackedAtIso: new Date().toISOString(),
    serverEditAtIso: resolvedServerIso,
    ackedServerEditIso: resolvedServerIso
  });
  writeUserScopedStorageJsonMap(ORDER_MODIFIED_STORAGE_KEY, modMap);
  orders = orders.map(o => {
    if (getOrderUniqueKey(o) === key) {
      return Object.assign({}, o, { modifiedUnread: false });
    }
    return o;
  });
  renderOrders();
}
window.acknowledgeInstantOrderModified = acknowledgeInstantOrderModified;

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

function isBookingAssignedToExternalDriver(bk) {
  if (!bk || typeof bk !== 'object') return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  if (st === 'pending' || st === 'open' || st === 'released' || st === 'completed' || st === 'cancelled' || st === 'canceled') {
    return false;
  }
  if (bk.claimedByAdmin === true || bk.claimedByAdmin === 'true') return false;
  const assignedId = String(bk.assignedDriverId || bk.claimedBy?.id || '').trim();
  const assignedCode = String(bk.assignedDriverLoginCode || bk.claimedBy?.loginCode || '').trim();
  const assignedName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim();
  if (!assignedId && !assignedCode && !assignedName) return false;
  // 若有管理員接手跟進紀錄且最後一筆指派並非改派俾外部司機，仍屬管理員跟進
  const followedName = String(bk.followedByName || '').trim();
  if (followedName && followedName === assignedName && bk.claimedByAdmin !== false && bk.claimedByAdmin !== 'false') {
    return false;
  }
  if (/\[已接手跟進/.test(String(bk.description || '')) && bk.claimedByAdmin !== false && bk.claimedByAdmin !== 'false') {
    return false;
  }
  if (bk.claimedByAdmin !== false && bk.claimedByAdmin !== 'false') {
    const isAdminProfile = availableDrivers.some(d =>
      String(d.role || '').toLowerCase() === 'admin' &&
      ((assignedId && String(d.id || '') === assignedId) || (assignedName && String(d.name || '') === assignedName))
    );
    if (isAdminProfile) return false;
  }
  return true;
}

function isAirportFlightBookingClient(bk) {
  if (!bk || typeof bk !== 'object') return false;
  const pickupText = String(bk.pickup || '').trim();
  const flightNoText = String(bk.flightNo || bk.flight_no || '').trim();
  if (!pickupText || !flightNoText) return false;
  return /機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(pickupText);
}

const AIRPORT_FALLBACK_PAST_ETA_MS = 10 * 60 * 1000;
const LANDED_FALLBACK_DELAY_MS = 15 * 60 * 1000;

function formatFlightElapsedTextClient(diffMs) {
  if (!Number.isFinite(diffMs) || diffMs < 0) return '剛剛';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '剛剛';
  if (mins < 60) return `${mins} 分鐘`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs} 小時 ${rem} 分鐘` : `${hrs} 小時`;
}

function parseClientHkTimeNearStart(hhmmStr, bk, startMs) {
  const clean = String(hhmmStr || '').trim();
  if (!/^\d{1,2}:\d{2}$/.test(clean)) return null;
  const baseDate = String(bk?.date || '').trim()
    || (Number.isFinite(startMs) ? formatDateParts24Hk(new Date(startMs), true).split(' ')[0] : '');
  if (!baseDate) return null;
  let ms = Date.parse(`${baseDate}T${clean.padStart(5, '0')}:00+08:00`);
  if (!Number.isFinite(ms)) return null;
  if (Number.isFinite(startMs)) {
    if (ms - startMs < -6 * 60 * 60 * 1000) ms += 24 * 60 * 60 * 1000;
    else if (ms - startMs > 18 * 60 * 60 * 1000) ms -= 24 * 60 * 60 * 1000;
  }
  return ms;
}

function getAirportFlightArrivedInfoClient(bk, nowMs = Date.now()) {
  if (!bk || typeof bk !== 'object') return { mode: '', refMs: null, elapsedText: '', shortLabel: '' };
  const live = bk.flightLive && typeof bk.flightLive === 'object' ? bk.flightLive : null;
  const liveState = String(live?.state || '').trim().toLowerCase();
  const statusStr = String(bk.flightLastStatus || bk.flight_last_status || '').trim();
  const gateTime = String(bk.flightAtGateTime || bk.flight_at_gate_time || '').trim();
  const gateAt = String(bk.flightAtGateAt || bk.flight_at_gate_at || '').trim();
  const startMs = getBookingScheduledStartMs(bk);

  if (liveState === 'cancelled' || liveState === 'diverted' || /^(?:Cancelled|Diverted)\b/i.test(statusStr)) {
    return { mode: '', refMs: null, elapsedText: '', shortLabel: '' };
  }

  let mode = '';
  if (liveState === 'at_gate' || /^At gate\b/i.test(statusStr) || Boolean(gateTime || gateAt)) {
    mode = 'at_gate';
  } else if (liveState === 'landed' || /^Landed\b/i.test(statusStr)) {
    mode = 'landed';
  }

  if (mode === 'at_gate' || mode === 'landed') {
    let refMs = null;
    if (live && Number.isFinite(Number(live.arrivedAtMs)) && Number(live.arrivedAtMs) > 0) {
      refMs = Number(live.arrivedAtMs);
    } else if (live && live.estTime) {
      refMs = parseClientHkTimeNearStart(live.estTime, bk, startMs);
    }
    if (!Number.isFinite(refMs) && mode === 'at_gate' && gateTime) {
      refMs = parseClientHkTimeNearStart(gateTime, bk, startMs);
    }
    if (!Number.isFinite(refMs) && mode === 'at_gate' && gateAt) {
      const parsedGateAt = Date.parse(gateAt);
      if (Number.isFinite(parsedGateAt)) refMs = parsedGateAt;
    }
    if (!Number.isFinite(refMs) && Number.isFinite(startMs)) {
      refMs = startMs;
    }
    const rawTimeCandidate = String(
      (live && live.estTime) ||
      (mode === 'at_gate' ? gateTime : '') ||
      (statusStr.match(/(\d{1,2}:\d{2})/) ? statusStr.match(/(\d{1,2}:\d{2})/)[1].padStart(5, '0') : '')
    ).trim();
    const displayTime = rawTimeCandidate ? normalize24HourTimeStr(rawTimeCandidate) : '';
    const elapsedMs = Number.isFinite(refMs) && nowMs >= refMs ? (nowMs - refMs) : 0;
    const elapsedText = Number.isFinite(refMs) && nowMs >= refMs ? formatFlightElapsedTextClient(elapsedMs) : '';
    const isLandedTaxiing = mode === 'landed' && elapsedMs < LANDED_FALLBACK_DELAY_MS;
    const prefix = mode === 'at_gate' ? '已埋閘' : '已降落';
    const timePart = displayTime ? ` ${displayTime}` : '';
    const elapsedPart = isLandedTaxiing
      ? '（滑行中）'
      : (elapsedText ? (elapsedText === '剛剛' ? '（剛剛）' : `（已過 ${elapsedText}）`) : '');
    const shortLabel = `${prefix}${timePart}${elapsedPart}`;
    return { mode: isLandedTaxiing ? 'landed_taxiing' : mode, isAlertDue: !isLandedTaxiing, refMs, elapsedText, shortLabel };
  }

  // 平時機管局實時資料正常連線時，停用 10 分鐘後備自動響；只喺 API 斷線／查無班次時先啟用後備提示
  const isHkiaUnavailableOrNotFound = !live || !liveState || liveState === 'unavailable' || liveState === 'not_found';
  if (!isHkiaUnavailableOrNotFound || startMs === null) {
    return { mode: '', refMs: null, elapsedText: '', shortLabel: '' };
  }
  if ((nowMs - startMs) >= AIRPORT_FALLBACK_PAST_ETA_MS) {
    const elapsedText = formatFlightElapsedTextClient(nowMs - startMs);
    return {
      mode: 'eta_fallback',
      refMs: startMs,
      elapsedText,
      shortLabel: `預計已抵港（已過 ${elapsedText}）`
    };
  }
  return { mode: '', refMs: null, elapsedText: '', shortLabel: '' };
}

function getAirportFlightAlertModeClient(bk, nowMs = Date.now()) {
  const info = getAirportFlightArrivedInfoClient(bk, nowMs);
  if (!info.mode || info.mode === 'landed_taxiing' || info.isAlertDue === false) return '';
  return info.mode;
}

function isFlightAtGateClient(bk, nowMs = Date.now()) {
  return Boolean(getAirportFlightAlertModeClient(bk, nowMs));
}

function isBookingDueUnshippedForAdmin(bk, nowMs = Date.now()) {
  if (!bk || !isCurrentUserAdmin()) return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  const isShipped = st === 'shipped' || bk.shipped === true || Boolean(bk.shippedAt || bk.shipped_at || bk.shippedByName || bk.shipped_by);
  if (isShipped || st === 'completed' || st === 'cancelled' || st === 'canceled' || bk.isCompleted === true || Boolean(bk.completedAtIso)) {
    return false;
  }
  if (isBookingAssignedToExternalDriver(bk)) return false;
  const startMs = getBookingScheduledStartMs(bk);
  if (startMs === null) return false;
  if (isAirportFlightBookingClient(bk)) {
    if (!getAirportFlightAlertModeClient(bk, nowMs)) return false;
    const baggageAtMs = bk.flightBaggageAt ? Date.parse(String(bk.flightBaggageAt)) : NaN;
    if (Number.isFinite(baggageAtMs)) return nowMs <= baggageAtMs + 60 * 60 * 1000;
    const atGateAtMs = bk.flightAtGateAt ? Date.parse(String(bk.flightAtGateAt)) : NaN;
    if (Number.isFinite(atGateAtMs)) return nowMs <= atGateAtMs + 90 * 60 * 1000;
    return (nowMs - startMs) <= 120 * 60 * 1000;
  }
  const diffMs = startMs - nowMs;
  return diffMs > 0 && diffMs <= 30 * 60 * 1000;
}

function isBookingDueUncontactedForDriver(bk, nowMs = Date.now()) {
  if (!bk || !currentUser || isCurrentUserAdmin()) return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  const isFinished = st === 'completed' || st === 'cancelled' || st === 'canceled' || bk.isCompleted === true || Boolean(bk.completedAtIso);
  if (isFinished || !isBookingAssignedToCurrentUser(bk) || isBookingDriverContacted(bk)) {
    return false;
  }
  const startMs = getBookingScheduledStartMs(bk);
  if (startMs === null) return false;
  if (isAirportFlightBookingClient(bk)) {
    if (!getAirportFlightAlertModeClient(bk, nowMs)) return false;
    const baggageAtMs = bk.flightBaggageAt ? Date.parse(String(bk.flightBaggageAt)) : NaN;
    if (Number.isFinite(baggageAtMs)) return nowMs <= baggageAtMs + 60 * 60 * 1000;
    const atGateAtMs = bk.flightAtGateAt ? Date.parse(String(bk.flightAtGateAt)) : NaN;
    if (Number.isFinite(atGateAtMs)) return nowMs <= atGateAtMs + 90 * 60 * 1000;
    return (nowMs - startMs) <= 120 * 60 * 1000;
  }
  const diffMs = startMs - nowMs;
  return diffMs > 0 && diffMs <= 30 * 60 * 1000;
}

function getBookingDueAlertInfo(bk, nowMs = Date.now()) {
  if (!bk || typeof bk !== 'object') return null;
  const isAdmin = isCurrentUserAdmin();
  const isAirport = isAirportFlightBookingClient(bk);
  const airportInfo = isAirport ? getAirportFlightArrivedInfoClient(bk, nowMs) : { mode: '', elapsedText: '', shortLabel: '' };
  const airportMode = airportInfo.mode;
  const arrivedPhrase = airportInfo.shortLabel || (airportMode === 'eta_fallback' ? '預計已抵港' : '已抵港');
  if (isAdmin && isBookingDueUnshippedForAdmin(bk, nowMs)) {
    if (isAirport) {
      return {
        isAirport: true,
        badgeText: `${arrivedPhrase}・待安排`,
        bannerText: `✈️ 航班${arrivedPhrase}，請準備接機（未出貨）`
      };
    }
    const startMs = getBookingScheduledStartMs(bk);
    const minsLeft = startMs !== null ? Math.max(1, Math.ceil((startMs - nowMs) / 60000)) : 0;
    return {
      isAirport: false,
      badgeText: minsLeft > 0 ? `剩 ${minsLeft} 分鐘・未出貨` : '即將出發・未出貨',
      bannerText: minsLeft > 0
        ? `⏰ 即將出發（剩餘 ${minsLeft} 分鐘），尚未出貨`
        : '⏰ 預約單即將出發，尚未出貨'
    };
  }
  if (!isAdmin && isBookingDueUncontactedForDriver(bk, nowMs)) {
    if (isAirport) {
      return {
        isAirport: true,
        badgeText: `${arrivedPhrase}・未聯絡`,
        bannerText: `✈️ 航班${arrivedPhrase}，請盡快聯絡客人並按「已成功聯絡」`
      };
    }
    const startMs = getBookingScheduledStartMs(bk);
    const minsLeft = startMs !== null ? Math.max(1, Math.ceil((startMs - nowMs) / 60000)) : 0;
    return {
      isAirport: false,
      badgeText: minsLeft > 0 ? `剩 ${minsLeft} 分鐘・未聯絡` : '即將出發・未聯絡',
      bannerText: minsLeft > 0
        ? `⏰ 即將出發（剩餘 ${minsLeft} 分鐘），請盡快聯絡客人`
        : '⏰ 預約單即將出發，請盡快聯絡客人'
    };
  }
  return null;
}

function isBookingDriverContacted(bk) {
  if (!bk || typeof bk !== 'object') return false;
  const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
  if (st === 'completed' || st === 'cancelled' || st === 'canceled' || bk.isCompleted === true || Boolean(bk.completedAtIso)) {
    return false;
  }
  const contactedBy = String(bk.contactedByName || bk.contacted_by || '').trim();
  if (contactedBy === '系統自動完成') return false;
  return Boolean(
    bk.contacted === true ||
    st === 'contacted' ||
    String(bk.contactedAt || bk.contactedAtIso || bk.contacted_at || '').trim() ||
    contactedBy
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

function compareBookingsPriority(a, b) {
  const aInProg = isBookingInProgress(a) ? 1 : 0;
  const bInProg = isBookingInProgress(b) ? 1 : 0;
  if (aInProg !== bInProg) return aInProg - bInProg;

  const aStart = getBookingScheduledStartMs(a);
  const bStart = getBookingScheduledStartMs(b);
  const aStartVal = aStart !== null ? aStart : Number.MAX_SAFE_INTEGER;
  const bStartVal = bStart !== null ? bStart : Number.MAX_SAFE_INTEGER;

  // 按預約出發時間由早到遲排序；同一出發時間則最新落單排前面
  if (aStartVal !== bStartVal) return aStartVal - bStartVal;
  return getBookingPlacedTimeMs(b) - getBookingPlacedTimeMs(a);
}

function compareBookingsSoonestStart(a, b) {
  const aStart = getBookingScheduledStartMs(a);
  const bStart = getBookingScheduledStartMs(b);
  const aStartVal = aStart !== null ? aStart : Number.MAX_SAFE_INTEGER;
  const bStartVal = bStart !== null ? bStart : Number.MAX_SAFE_INTEGER;
  if (aStartVal !== bStartVal) return aStartVal - bStartVal;
  return getBookingPlacedTimeMs(b) - getBookingPlacedTimeMs(a);
}

function getBookingModifiedTimeMs(bk) {
  const raw = bk?.modifiedAtIso || bk?.lastEditedAtIso || '';
  if (!raw) return 0;
  const ms = Date.parse(normalize24HourTimeStr(String(raw)));
  return Number.isNaN(ms) ? 0 : ms;
}

function compareUnreadModifiedFirst(a, b, fallbackComparator) {
  const aDue = (a?.isBookingOrder && getBookingDueAlertInfo(a)) ? 1 : 0;
  const bDue = (b?.isBookingOrder && getBookingDueAlertInfo(b)) ? 1 : 0;
  if (aDue !== bDue) return bDue - aDue;
  const aUnread = (a?.modifiedUnread || a?.newBookingUnread || a?.releasedPinUnread) ? 1 : 0;
  const bUnread = (b?.modifiedUnread || b?.newBookingUnread || b?.releasedPinUnread) ? 1 : 0;
  if (aUnread !== bUnread) return bUnread - aUnread;
  if (aUnread === 1) {
    const parseIsoSafe = (v) => {
      if (!v) return 0;
      const ms = Date.parse(normalize24HourTimeStr(String(v)));
      return Number.isNaN(ms) ? 0 : ms;
    };
    const aTime = Math.max(
      getBookingModifiedTimeMs(a),
      parseIsoSafe(a?.releasedAtIso || a?.newBookingDetectedAtIso),
      getBookingPlacedTimeMs(a)
    );
    const bTime = Math.max(
      getBookingModifiedTimeMs(b),
      parseIsoSafe(b?.releasedAtIso || b?.newBookingDetectedAtIso),
      getBookingPlacedTimeMs(b)
    );
    if (aTime !== bTime) return bTime - aTime;
  }
  return fallbackComparator(a, b);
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

function getLatestReleaseStampForRecord(record) {
  if (!record || typeof record !== 'object') return '';
  const direct = String(record.releasedAtIso || record.released_at || '').trim();
  if (direct) return direct;
  const logs = Array.isArray(record.dispatchLogs)
    ? record.dispatchLogs
    : (Array.isArray(record.reassignmentLogs)
        ? record.reassignmentLogs
        : (Array.isArray(record.reassignment_logs) ? record.reassignment_logs : []));
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const item = logs[i];
    if (!item) continue;
    if (typeof item === 'object') {
      const k = String(item.kind || '').trim().toLowerCase();
      const txt = String(item.text || item.note || '').trim();
      if (k === 'release' || /^已放出/.test(txt)) {
        const stamp = String(item.at || item.timeLabel || '').trim();
        if (stamp) return stamp;
      }
    }
  }
  return '';
}

function getOpenOrderAlertKey(order) {
  const base = getOrderUniqueKey(order);
  if (!base) return '';
  const rel = getLatestReleaseStampForRecord(order);
  return rel ? `${base}@rel:${rel}` : base;
}

function getBookingBucketAlertKey(bk) {
  const base = getBookingIdentityKey(bk);
  if (!base) return '';
  const rel = getLatestReleaseStampForRecord(bk);
  return rel ? `${base}@rel:${rel}` : base;
}

function clearSeenBadgeKeyForBucket(bucketKey, rawId) {
  if (!currentUser || !bucketKey || !rawId) return;
  const target = String(rawId).trim();
  if (!target) return;
  const state = loadCleanBadgeState();
  const saved = state[bucketKey];
  if (!saved || !Array.isArray(saved.seenKeys)) return;
  const nextKeys = saved.seenKeys.filter(k => {
    const s = String(k || '');
    return s !== target && !s.startsWith(`${target}@rel:`);
  });
  if (nextKeys.length !== saved.seenKeys.length) {
    state[bucketKey] = {
      seenKeys: nextKeys,
      seenCount: nextKeys.length
    };
    saveCleanBadgeState(state);
  }
}

function getCurrentBucketKeys(bucketKey) {
  const isAdmin = isCurrentUserAdmin();

  if (bucketKey === 'open') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => !isOrderCancelled(o) && String(o.status || '').toLowerCase() === 'open')
      .map(getOpenOrderAlertKey)
      .filter(Boolean);
  }

  if (bucketKey === 'bookings') {
    const list = isAdmin
      ? (Array.isArray(bookings) ? bookings : []).filter(bk => {
          const st = String(bk?.dispatchStatus || '').toLowerCase();
          return st !== 'completed' && st !== 'cancelled' && !isBookingInProgress(bk);
        })
      : (Array.isArray(bookings) ? bookings : []).filter(bk => isBookingRelevantToCurrentDriver(bk) && !isBookingDriverContacted(bk));
    return list.map(getBookingBucketAlertKey).filter(Boolean);
  }

  if (bucketKey === 'claimed') {
    const instantKeys = (Array.isArray(orders) ? orders : [])
      .filter(o => {
        if (!isInstantOrderActiveInProgress(o)) return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .map(getOrderUniqueKey)
      .filter(Boolean);

    const bookingKeys = (Array.isArray(bookings) ? bookings : [])
      .filter(bk => {
        const st = String(bk?.dispatchStatus || '').toLowerCase();
        if (st === 'completed' || st === 'cancelled') return false;
        if (isAdmin) return isBookingInProgress(bk);
        return isBookingAssignedToCurrentUser(bk) && isBookingDriverContacted(bk);
      })
      .map(bk => {
        const k = getBookingIdentityKey(bk);
        return k ? `bk:${k}` : '';
      })
      .filter(Boolean);

    return [...instantKeys, ...bookingKeys];
  }

  if (bucketKey === 'completed') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => {
        const isDoneOrCancel = isOrderCancelled(o) || String(o.status || '').toLowerCase() === 'completed';
        if (!isDoneOrCancel) return false;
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

function markReminderAlertsSeenForBucket(bucketKey) {
  if (!currentUser) return;
  const nowMs = Date.now();
  const isAdmin = isCurrentUserAdmin();

  if (isAdmin && (bucketKey === 'bookings' || bucketKey === 'claimed')) {
    const remMap = readUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY);
    let dirty = false;
    (Array.isArray(bookings) ? bookings : []).forEach(bk => {
      if (!isBookingDueUnshippedForAdmin(bk, nowMs)) return;
      const inProg = isBookingInProgress(bk);
      if ((bucketKey === 'claimed' && !inProg) || (bucketKey === 'bookings' && inProg)) return;
      const key = getBookingIdentityKey(bk);
      if (!key) return;
      const prev = remMap[key];
      const normalized = typeof prev === 'number'
        ? { lastMs: prev, count: 1, alertAtMs: prev, seenAtMs: 0 }
        : Object.assign({ lastMs: 0, count: 0, alertAtMs: 0, seenAtMs: 0 }, prev || {});
      normalized.seenAtMs = nowMs;
      remMap[key] = normalized;
      dirty = true;
    });
    if (dirty) writeUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY, remMap);
    if (pendingBlockedVoiceAlert && pendingBlockedVoiceAlert.targetTab === bucketKey) {
      dismissPendingVoiceAlertBanner();
    }
  } else if (!isAdmin && bucketKey === 'bookings') {
    const remMap = readUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY);
    let dirty = false;
    (Array.isArray(bookings) ? bookings : []).forEach(bk => {
      if (!isBookingDueUncontactedForDriver(bk, nowMs)) return;
      const key = getBookingIdentityKey(bk);
      if (!key) return;
      const prev = remMap[key];
      const normalized = typeof prev === 'number'
        ? { lastMs: prev, count: 1, alertAtMs: prev, seenAtMs: 0 }
        : Object.assign({ lastMs: 0, count: 0, alertAtMs: 0, seenAtMs: 0 }, prev || {});
      normalized.seenAtMs = nowMs;
      remMap[key] = normalized;
      dirty = true;
    });
    if (dirty) writeUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY, remMap);
    if (pendingBlockedVoiceAlert && pendingBlockedVoiceAlert.targetTab === bucketKey) {
      dismissPendingVoiceAlertBanner();
    }
  }
}

function getUnreadReminderBucketKeys(bucketKey) {
  if (!currentUser) return [];
  const isAdmin = isCurrentUserAdmin();
  const nowMs = Date.now();

  if (isAdmin && (bucketKey === 'bookings' || bucketKey === 'claimed')) {
    const remMap = readUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY);
    const result = [];
    (Array.isArray(bookings) ? bookings : []).forEach(bk => {
      if (!isBookingDueUnshippedForAdmin(bk, nowMs)) return;
      const inProg = isBookingInProgress(bk);
      if ((bucketKey === 'claimed' && !inProg) || (bucketKey === 'bookings' && inProg)) return;
      const key = getBookingIdentityKey(bk);
      if (!key) return;
      const entry = remMap[key];
      const alertAtMs = typeof entry === 'number' ? entry : Number(entry?.alertAtMs || entry?.lastMs || 0);
      const seenAtMs = typeof entry === 'number' ? 0 : Number(entry?.seenAtMs || 0);
      if (alertAtMs > seenAtMs) {
        result.push(bucketKey === 'claimed' ? `bk:${key}` : getBookingBucketAlertKey(bk));
      }
    });
    return result.filter(Boolean);
  }

  if (!isAdmin && bucketKey === 'bookings') {
    const remMap = readUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY);
    const result = [];
    (Array.isArray(bookings) ? bookings : []).forEach(bk => {
      if (!isBookingDueUncontactedForDriver(bk, nowMs)) return;
      const key = getBookingIdentityKey(bk);
      if (!key) return;
      const entry = remMap[key];
      const alertAtMs = typeof entry === 'number' ? entry : Number(entry?.alertAtMs || entry?.lastMs || 0);
      const seenAtMs = typeof entry === 'number' ? 0 : Number(entry?.seenAtMs || 0);
      if (alertAtMs > seenAtMs) {
        result.push(getBookingBucketAlertKey(bk));
      }
    });
    return result.filter(Boolean);
  }

  return [];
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
  markReminderAlertsSeenForBucket(bucketKey);
  updateAdminStatusBadges();
}

function getUnreadModifiedBucketKeys(bucketKey) {
  const isAdmin = isCurrentUserAdmin();

  if (bucketKey === 'open') {
    return (Array.isArray(orders) ? orders : [])
      .filter(o => !isOrderCancelled(o) && String(o.status || '').toLowerCase() === 'open' && Boolean(o.modifiedUnread))
      .map(getOpenOrderAlertKey)
      .filter(Boolean);
  }

  if (bucketKey === 'bookings') {
    const list = isAdmin
      ? (Array.isArray(bookings) ? bookings : []).filter(bk => {
          const st = String(bk?.dispatchStatus || '').toLowerCase();
          return st !== 'completed' && st !== 'cancelled' && !isBookingInProgress(bk);
        })
      : (Array.isArray(bookings) ? bookings : []).filter(bk => isBookingRelevantToCurrentDriver(bk) && !isBookingDriverContacted(bk));
    return list
      .filter(bk => Boolean(bk.modifiedUnread || bk.newBookingUnread))
      .map(getBookingBucketAlertKey)
      .filter(Boolean);
  }

  if (bucketKey === 'claimed') {
    const modInstantKeys = (Array.isArray(orders) ? orders : [])
      .filter(o => {
        if (!isInstantOrderActiveInProgress(o) || !o.modifiedUnread) return false;
        if (isAdmin) return true;
        return isOrderAssignedToCurrentUser(o);
      })
      .map(getOrderUniqueKey)
      .filter(Boolean);

    const modBookingKeys = (Array.isArray(bookings) ? bookings : [])
      .filter(bk => {
        const st = String(bk?.dispatchStatus || '').toLowerCase();
        if (st === 'completed' || st === 'cancelled' || !bk.modifiedUnread) return false;
        if (isAdmin) return isBookingInProgress(bk);
        return isBookingAssignedToCurrentUser(bk) && isBookingDriverContacted(bk);
      })
      .map(bk => {
        const k = getBookingIdentityKey(bk);
        return k ? `bk:${k}` : '';
      })
      .filter(Boolean);

    return [...modInstantKeys, ...modBookingKeys];
  }

  return [];
}

function updateAdminStatusBadges() {
  clearAllBadgeElements();
  if (!currentUser) return;

  const state = loadCleanBadgeState();
  const isAdmin = isCurrentUserAdmin();

  let badgeStateDirty = false;
  function computeNewCountForBucket(bucketKey) {
    const keys = getCurrentBucketKeys(bucketKey);
    const unreadModKeys = getUnreadModifiedBucketKeys(bucketKey);
    const unreadRemKeys = getUnreadReminderBucketKeys(bucketKey);
    const saved = state[bucketKey];

    if (!saved || !Array.isArray(saved.seenKeys)) {
      state[bucketKey] = {
        seenKeys: keys,
        seenCount: keys.length
      };
      badgeStateDirty = true;
      return new Set([...unreadModKeys.map(String), ...unreadRemKeys.map(String)]).size;
    }

    const canPruneDeparted = bucketKey === 'bookings'
      ? (!isFirstBookingLoad && !bookingsError)
      : (bucketKey === 'claimed'
          ? (!isFirstOrderLoad && !isFirstBookingLoad && !bookingsError)
          : !isFirstOrderLoad);

    let effectiveSeenKeys = saved.seenKeys.map(String);
    if (canPruneDeparted) {
      const currentKeySet = new Set(keys.map(String));
      const pruned = effectiveSeenKeys.filter(k => currentKeySet.has(k));
      if (pruned.length !== effectiveSeenKeys.length) {
        effectiveSeenKeys = pruned;
        state[bucketKey] = {
          seenKeys: pruned,
          seenCount: pruned.length
        };
        badgeStateDirty = true;
      }
    }

    const seenSet = new Set(effectiveSeenKeys);
    const newItems = keys.filter(k => !seenSet.has(String(k)));
    if (unreadModKeys.length === 0 && unreadRemKeys.length === 0) return newItems.length;
    return new Set([
      ...newItems.map(String),
      ...unreadModKeys.map(String),
      ...unreadRemKeys.map(String)
    ]).size;
  }

  setSingleBadge('badge-open', computeNewCountForBucket('open'));
  setSingleBadge('badge-bookings', computeNewCountForBucket('bookings'));
  setSingleBadge('badge-claimed', computeNewCountForBucket('claimed'));
  setSingleBadge('badge-completed', computeNewCountForBucket('completed'));

  if (!isAdmin) {
    setSingleBadge('badge-cancelled', 0);
    setSingleBadge('badge-weekly-data', 0);
    if (badgeStateDirty) saveCleanBadgeState(state);
    return;
  }

  setSingleBadge('badge-cancelled', computeNewCountForBucket('cancelled'));
  setSingleBadge('badge-weekly-data', 0);
  if (badgeStateDirty) saveCleanBadgeState(state);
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

function waitForServiceWorkerActivation(reg, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (!reg) {
      reject(new Error('找不到 Service Worker 註冊物件'));
      return;
    }
    if (reg.active && reg.active.state === 'activated') {
      resolve(reg);
      return;
    }

    let settled = false;
    let timer = null;

    const finishResolve = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    };

    const watchWorker = (worker) => {
      if (!worker) return;
      if (worker.state === 'activated') {
        finishResolve(reg);
        return;
      }
      if (worker.state === 'redundant') {
        finishReject(new Error('sw.js 安裝失敗（進入 redundant 狀態）'));
        return;
      }
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') {
          finishResolve(reg);
        } else if (worker.state === 'redundant') {
          finishReject(new Error('sw.js 安裝失敗（進入 redundant 狀態）'));
        }
      });
    };

    timer = setTimeout(() => {
      if (reg.active && reg.active.state === 'activated') {
        finishResolve(reg);
      } else {
        finishReject(new Error('等待 sw.js 啟用逾時，請確認 /sw.js 可正常載入並重開 App'));
      }
    }, timeoutMs);

    if (reg.installing) {
      watchWorker(reg.installing);
    } else if (reg.waiting) {
      watchWorker(reg.waiting);
    }

    reg.addEventListener('updatefound', () => {
      watchWorker(reg.installing);
    });

    if (navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready
        .then(readyReg => {
          if (readyReg && readyReg.active && readyReg.active.state === 'activated') {
            finishResolve(readyReg);
          }
        })
        .catch(() => {});
    }
  });
}

async function getActiveServiceWorkerRegistration(timeoutMs = 10000) {
  if (!('serviceWorker' in navigator)) {
    throw new Error('此瀏覽器不支援 Service Worker');
  }

  if (swRegistration && swRegistration.active && swRegistration.active.state === 'activated') {
    return swRegistration;
  }

  let reg = null;
  try {
    reg = await navigator.serviceWorker.getRegistration('/');
  } catch (_) {}

  if (!reg) {
    try {
      reg = await navigator.serviceWorker.getRegistration();
    } catch (_) {}
  }

  if (reg && reg.active && reg.active.state === 'activated') {
    swRegistration = reg;
    lastSwError = '';
    return reg;
  }

  if (!reg) {
    try {
      reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    } catch (e) {
      lastSwError = (e && e.message) ? e.message : String(e);
      throw new Error(`無法註冊 /sw.js：${lastSwError}`);
    }
  } else {
    try {
      reg.update().catch(() => {});
    } catch (_) {}
  }

  if (reg && reg.active && reg.active.state === 'activated') {
    swRegistration = reg;
    lastSwError = '';
    return reg;
  }

  if (lastSwError && !reg.installing && !reg.waiting) {
    throw new Error(`sw.js 未能啟動：${lastSwError}`);
  }

  const activeReg = await waitForServiceWorkerActivation(reg, timeoutMs);
  if (!activeReg || !activeReg.active || activeReg.active.state !== 'activated') {
    throw new Error('sw.js 尚未完成啟用，請完全關閉 App 後重開再試');
  }
  swRegistration = activeReg;
  lastSwError = '';
  return activeReg;
}

let swListenersBound = false;

async function registerAppServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  if (isNativeAndroidApp()) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      regs.forEach(r => r.unregister().catch(() => {}));
    } catch (e) {}
    return null;
  }
  if (!swListenersBound) {
    swListenersBound = true;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (currentUser) {
        refreshOrders();
      }
    });
    navigator.serviceWorker.addEventListener('message', event => {
      const msg = event && event.data ? event.data : {};
      if (msg.type === 'PUSH_RECEIVED' && currentUser) {
        refreshOrders();
      } else if (msg.type === 'OPEN_TAB' && currentUser) {
        const fallbackTab = isCurrentUserAdmin() ? 'open' : 'claimed';
        const targetTab = ['open', 'bookings', 'claimed', 'completed'].includes(msg.tab) ? msg.tab : fallbackTab;
        switchTab(targetTab);
        refreshOrders();
      }
    });
  }
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
    lastSwError = '';
    if (reg && reg.active && reg.active.state === 'activated') {
      swRegistration = reg;
    }
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'activated') {
          swRegistration = reg;
          lastSwError = '';
        } else if (installing.state === 'redundant' && !reg.active) {
          lastSwError = 'sw.js 安裝失敗（進入 redundant 狀態）';
        }
        if (installing.state === 'installed' && navigator.serviceWorker.controller && currentUser) {
          refreshOrders();
        }
      });
    });
    return reg;
  } catch (e) {
    lastSwError = (e && e.message) ? e.message : String(e);
    console.warn('[SW Register Fail]', e);
    return null;
  }
}

function isIosNonStandalone() {
  const ua = String(navigator.userAgent || '');
  const isIos = /iPad|iPhone|iPod/.test(ua);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  return isIos && !isStandalone;
}

function updatePushStatusUI(message, tone = 'muted') {
  const el = document.getElementById('push-status-text');
  if (!el) return;
  el.textContent = message || '';
  if (tone === 'ok') el.style.color = 'var(--green)';
  else if (tone === 'err') el.style.color = 'var(--red)';
  else if (tone === 'warn') el.style.color = 'var(--fare-color)';
  else el.style.color = 'var(--text-muted)';
}

function isNativeAndroidApp() {
  try {
    return Boolean(window.TaxiNative && typeof window.TaxiNative.isAndroidApp === 'function' && window.TaxiNative.isAndroidApp());
  } catch (e) {
    return false;
  }
}

let cachedNativeAppVersion = null;
let latestRemoteAppRelease = null;
let hasAutoCheckedAppUpdate = false;

function getNativeAppVersionInfo() {
  if (!isNativeAndroidApp()) return null;
  if (cachedNativeAppVersion) return cachedNativeAppVersion;
  try {
    if (typeof window.TaxiNative.getAppVersionInfo === 'function') {
      const parsed = JSON.parse(window.TaxiNative.getAppVersionInfo() || '{}');
      cachedNativeAppVersion = {
        versionCode: Number(parsed.versionCode || 1) || 1,
        versionName: String(parsed.versionName || '1.0.0').trim(),
        packageName: String(parsed.packageName || '').trim()
      };
      return cachedNativeAppVersion;
    }
  } catch (e) {}
  cachedNativeAppVersion = { versionCode: 1, versionName: '1.0.0', packageName: '' };
  return cachedNativeAppVersion;
}

function setNativeUpdateStatusText(msg, tone = 'muted') {
  const el = document.getElementById('native-app-update-status');
  if (!el) return;
  el.textContent = msg || '';
  if (tone === 'ok') el.style.color = 'var(--green)';
  else if (tone === 'err') el.style.color = 'var(--red)';
  else if (tone === 'warn') el.style.color = 'var(--fare-color)';
  else el.style.color = 'var(--text-muted)';
}

function ensureNativeAppUpdateUI() {
  if (!isNativeAndroidApp()) return;
  const drawer = document.getElementById('settings-drawer');
  if (drawer && !document.getElementById('native-app-update-section')) {
    const ver = getNativeAppVersionInfo();
    const sec = document.createElement('div');
    sec.id = 'native-app-update-section';
    sec.style.cssText = 'margin-top:12px; padding-top:12px; border-top:1px solid rgba(148,163,184,0.25);';
    sec.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px;">
        <span style="font-size:0.86rem; font-weight:800;"><i class="fa-solid fa-arrows-rotate"></i> App 版本與更新</span>
        <span id="native-app-version-label" style="font-size:0.8rem; opacity:0.8;">v${escapeDriverHtml(ver.versionName)} (Build ${ver.versionCode})</span>
      </div>
      <div id="native-app-update-status" style="font-size:0.8rem; margin-bottom:8px; color:var(--text-muted);">如有原生功能或圖示更新，可在此一鍵檢查</div>
      <div style="display:flex; gap:8px;">
        <button type="button" id="check-native-update-btn" class="btn-secondary" style="flex:1; padding:9px 12px; border-radius:10px; font-weight:800; font-size:0.88rem;" onclick="checkNativeAppUpdate(true)">
          <i class="fa-solid fa-cloud-arrow-down"></i> 檢查 App 更新
        </button>
        <button type="button" id="start-native-update-btn" class="btn-accept hidden" style="flex:1; padding:9px 12px; border-radius:10px; font-weight:800; font-size:0.88rem;" onclick="triggerNativeApkDownload()">
          <i class="fa-solid fa-download"></i> 立即更新
        </button>
      </div>
    `;
    const changePinSec = document.getElementById('change-pin-settings-section');
    if (changePinSec && changePinSec.parentNode === drawer) {
      drawer.insertBefore(sec, changePinSec);
    } else {
      drawer.appendChild(sec);
    }
  }
}

function showNativeUpdateBanner(releaseInfo) {
  if (!releaseInfo || !document.body) return;
  let banner = document.getElementById('native-app-update-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'native-app-update-banner';
    banner.style.cssText = [
      'position:fixed', 'bottom:14px', 'left:12px', 'right:12px',
      'z-index:9997', 'background:#18181B', 'color:#FFFFFF',
      'border:2px solid #FACC15', 'border-radius:14px',
      'padding:12px 14px', 'box-shadow:0 12px 30px rgba(0,0,0,0.45)',
      'display:flex', 'align-items:center', 'justify-content:space-between', 'gap:10px'
    ].join(';');
    document.body.appendChild(banner);
  }
  const notesHtml = releaseInfo.notes
    ? `<div style="font-size:0.78rem; opacity:0.85; margin-top:2px;">${escapeDriverHtml(releaseInfo.notes)}</div>`
    : '';
  banner.innerHTML = `
    <div style="min-width:0; flex:1;">
      <div style="font-weight:900; font-size:0.9rem; color:#FACC15;">
        <i class="fa-solid fa-circle-arrow-up"></i> 發現新版 App v${escapeDriverHtml(releaseInfo.versionName)}
      </div>
      ${notesHtml}
    </div>
    <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
      <button type="button" onclick="triggerNativeApkDownload()" style="background:#FACC15; color:#111827; border:none; border-radius:9px; padding:8px 12px; font-weight:900; font-size:0.84rem; cursor:pointer;">立即更新</button>
      ${releaseInfo.forceUpdate ? '' : '<button type="button" onclick="dismissNativeUpdateBanner()" style="background:transparent; color:#9CA3AF; border:none; font-size:1.2rem; padding:4px 6px; cursor:pointer;" aria-label="稍後">&times;</button>'}
    </div>
  `;
  banner.style.display = 'flex';
}

function dismissNativeUpdateBanner() {
  const banner = document.getElementById('native-app-update-banner');
  if (banner) banner.style.display = 'none';
}

async function checkNativeAppUpdate(isManual = false) {
  if (!isNativeAndroidApp()) return;
  ensureNativeAppUpdateUI();
  const localVer = getNativeAppVersionInfo();
  const checkBtn = document.getElementById('check-native-update-btn');
  const installBtn = document.getElementById('start-native-update-btn');

  let checkBtnOrigHtml = '';
  if (isManual) {
    if (checkBtn) {
      checkBtnOrigHtml = checkBtn.dataset.origHtml || checkBtn.innerHTML;
      checkBtn.dataset.origHtml = checkBtnOrigHtml;
      checkBtn.disabled = true;
      checkBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 檢查中…';
    }
    setNativeUpdateStatusText('正在檢查最新版本...', 'muted');
    setGlobalBusy('app_update', '正在檢查 App 更新…');
  }

  try {
    const res = await fetch(`/app-version.json?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) {
      if (isManual) {
        setNativeUpdateStatusText(`目前已是最新版本（v${localVer.versionName}）`, 'ok');
      }
      return;
    }
    const remote = await res.json();
    const remoteCode = Number(remote?.versionCode || 0);
    const remoteName = String(remote?.versionName || '').trim() || `Build ${remoteCode}`;
    const apkUrl = String(remote?.apkUrl || '').trim();

    if (remoteCode > localVer.versionCode && apkUrl) {
      latestRemoteAppRelease = {
        versionCode: remoteCode,
        versionName: remoteName,
        apkUrl,
        notes: String(remote?.notes || '').trim(),
        forceUpdate: Boolean(remote?.forceUpdate)
      };
      setNativeUpdateStatusText(
        `發現新版本 v${remoteName}${latestRemoteAppRelease.notes ? `：${latestRemoteAppRelease.notes}` : ''}`,
        'warn'
      );
      if (installBtn) installBtn.classList.remove('hidden');
      showNativeUpdateBanner(latestRemoteAppRelease);
    } else {
      latestRemoteAppRelease = null;
      if (installBtn) installBtn.classList.add('hidden');
      dismissNativeUpdateBanner();
      if (isManual) {
        setNativeUpdateStatusText(`目前已是最新版本（v${localVer.versionName}）`, 'ok');
      }
    }
  } catch (e) {
    if (isManual) {
      setNativeUpdateStatusText('檢查更新失敗，請稍後再試', 'err');
    }
  } finally {
    if (isManual) {
      setGlobalBusy('app_update', '');
      if (checkBtn) {
        checkBtn.disabled = false;
        checkBtn.innerHTML = checkBtn.dataset.origHtml || '<i class="fa-solid fa-cloud-arrow-down"></i> 檢查 App 更新';
      }
    }
  }
}

function triggerNativeApkDownload() {
  if (!latestRemoteAppRelease || !latestRemoteAppRelease.apkUrl) {
    checkNativeAppUpdate(true);
    return;
  }
  const url = latestRemoteAppRelease.apkUrl;
  setNativeUpdateStatusText('正在準備下載新版 APK...', 'warn');
  if (isNativeAndroidApp() && typeof window.TaxiNative.downloadAndInstallApk === 'function') {
    window.TaxiNative.downloadAndInstallApk(url);
  } else if (isNativeAndroidApp() && typeof window.TaxiNative.openExternalUrl === 'function') {
    window.TaxiNative.openExternalUrl(url);
  } else {
    window.open(url, '_blank');
  }
}

window.onNativeUpdateProgress = function(percent, message) {
  setNativeUpdateStatusText(message || `正在下載更新 (${percent}%)...`, 'warn');
  const banner = document.getElementById('native-app-update-banner');
  if (banner && banner.style.display !== 'none') {
    const btn = banner.querySelector('button');
    if (btn) btn.textContent = percent >= 100 ? '啟動安裝...' : `${percent}%`;
  }
};

window.onNativeUpdateStatus = function(status, message) {
  const tone = (status === 'error') ? 'err' : (status === 'installing' ? 'ok' : 'warn');
  setNativeUpdateStatusText(message || '', tone);
  if (status === 'need_permission') {
    alert(message || '請先開啟「允許安裝未知應用程式」權限，返回後再按一次「立即更新」');
  } else if (status === 'installing') {
    dismissNativeUpdateBanner();
  }
};

window.checkNativeAppUpdate = checkNativeAppUpdate;
window.triggerNativeApkDownload = triggerNativeApkDownload;
window.dismissNativeUpdateBanner = dismissNativeUpdateBanner;

function getUseAlarmStreamSetting() {
  try {
    return localStorage.getItem(USE_ALARM_STREAM_KEY) === '1';
  } catch (e) {
    return false;
  }
}

function setUseAlarmStreamSetting(useAlarm) {
  const nextVal = Boolean(useAlarm);
  try {
    localStorage.setItem(USE_ALARM_STREAM_KEY, nextVal ? '1' : '0');
  } catch (e) {}
  syncAudioOutputModeUI();
  syncNativeAndroidSoundSettings();
  if (soundEnabled) {
    unlockOrderAlertAudio();
    speakCantoneseText(
      nextVal ? '已切換為鬧鐘模式，手機同藍牙會一齊播聲' : '已切換為藍牙優先，連住藍牙時只會喺藍牙播放',
      { cancelExisting: true, forcePreview: true }
    );
  }
}

function ensureAudioOutputModeUI() {
  const drawer = document.getElementById('settings-drawer');
  if (!drawer || document.getElementById('audio-output-mode-section')) return;

  const sec = document.createElement('div');
  sec.id = 'audio-output-mode-section';
  sec.style.cssText = 'margin-top:10px; padding-top:10px; border-top:1px solid rgba(148,163,184,0.25);';
  sec.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px;">
      <label for="audio-output-mode-select" style="font-size:0.86rem; font-weight:800; display:flex; align-items:center; gap:6px;">
        <i class="fa-solid fa-headphones"></i> 語音輸出模式（藍牙設定）
      </label>
    </div>
    <select id="audio-output-mode-select" class="admin-sound-select" style="width:100%; padding:8px 10px;" onchange="onAudioOutputModeChange()">
      <option value="bluetooth">🎧 藍牙優先（連藍牙時只在藍牙播 · 媒體音量）</option>
      <option value="alarm">📢 鬧鐘模式（手機＋藍牙一齊播 · 鬧鐘音量）</option>
    </select>
    <div id="audio-output-mode-hint" style="font-size:0.76rem; color:var(--text-muted); margin-top:5px; line-height:1.4;">
      連住藍牙耳機／車機時只會喺藍牙播放，斷開藍牙會自動用手機喇叭播（請確保媒體音量未靜音）。
    </div>
  `;

  const adminSoundSec = document.getElementById('admin-sound-settings-section');
  const nativeUpdateSec = document.getElementById('native-app-update-section');
  const changePinSec = document.getElementById('change-pin-settings-section');
  if (adminSoundSec && adminSoundSec.parentNode === drawer) {
    drawer.insertBefore(sec, adminSoundSec.nextSibling);
  } else if (nativeUpdateSec && nativeUpdateSec.parentNode === drawer) {
    drawer.insertBefore(sec, nativeUpdateSec);
  } else if (changePinSec && changePinSec.parentNode === drawer) {
    drawer.insertBefore(sec, changePinSec);
  } else {
    drawer.appendChild(sec);
  }
  syncAudioOutputModeUI();
}

function syncAudioOutputModeUI() {
  const sel = document.getElementById('audio-output-mode-select');
  const hint = document.getElementById('audio-output-mode-hint');
  const useAlarm = getUseAlarmStreamSetting();
  if (sel) sel.value = useAlarm ? 'alarm' : 'bluetooth';
  if (hint) {
    hint.textContent = useAlarm
      ? '鬧鐘聲道播報：連住藍牙時手機喇叭同藍牙都會一齊響（音量跟手機鬧鐘音量）。'
      : '連住藍牙耳機／車機時只會喺藍牙播放，斷開藍牙會自動用手機喇叭播（請確保媒體音量未靜音）。';
  }
}

function onAudioOutputModeChange() {
  const sel = document.getElementById('audio-output-mode-select');
  if (!sel) return;
  setUseAlarmStreamSetting(sel.value === 'alarm');
}

window.onAudioOutputModeChange = onAudioOutputModeChange;

function syncNativeAndroidSoundSettings() {
  if (!isNativeAndroidApp()) return;
  try {
    const adminMap = loadAdminCategorySoundSettings();
    const singleChoice = getDefaultSingleRingtoneChoice();
    const payload = {
      soundEnabled: Boolean(soundEnabled),
      isAdmin: isCurrentUserAdmin(),
      instant: adminMap.instant,
      booking: adminMap.booking,
      unshipped: adminMap.unshipped,
      modified: adminMap.modified,
      singleChoice,
      useAlarmStream: getUseAlarmStreamSetting()
    };
    window.TaxiNative.syncSoundSettings(JSON.stringify(payload));
  } catch (e) {}
}

async function saveNativeFcmTokenToServer(token) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken || !currentUser || !currentUser.id) return false;
  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'save_fcm_token',
        userId: currentUser.id,
        token: cleanToken,
        platform: 'android'
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      updatePushStatusUI(`原生推播綁定失敗：${data.error || res.status}`, 'err');
      return false;
    }
    updatePushStatusUI('已開啟 Android 原生背景粵語語音推播', 'ok');
    return true;
  } catch (e) {
    updatePushStatusUI('原生推播綁定失敗，請檢查網絡後重試', 'err');
    return false;
  }
}

window.onNativeFcmToken = function(token) {
  if (token && currentUser && currentUser.id) {
    saveNativeFcmTokenToServer(token);
  }
};

window.onNativeNotificationOpen = function(tab) {
  if (!currentUser) return;
  const targetTab = ['open', 'bookings', 'claimed', 'completed'].includes(tab) ? tab : 'open';
  switchTab(targetTab);
  refreshOrders();
};

async function syncPushSubscriptionForCurrentUser(isManual = false) {
  if (isSyncingPush) return false;
  if (!currentUser || !currentUser.id) {
    updatePushStatusUI('登入後即可啟用背景推播通知', 'muted');
    return false;
  }
  if (isNativeAndroidApp()) {
    isSyncingPush = true;
    try {
      syncNativeAndroidSoundSettings();
      const cached = typeof window.TaxiNative.getFcmToken === 'function' ? window.TaxiNative.getFcmToken() : '';
      if (cached) {
        await saveNativeFcmTokenToServer(cached);
      } else {
        updatePushStatusUI('正在向 Android 裝置取得原生推播權杖...', 'muted');
      }
      if (typeof window.TaxiNative.requestFcmToken === 'function') {
        window.TaxiNative.requestFcmToken();
      }
      return true;
    } finally {
      isSyncingPush = false;
    }
  }
  if (isIosNonStandalone()) {
    updatePushStatusUI('iPhone 請先於 Safari 按分享 →「加到主畫面」開啟 App，再啟用背景推播。', 'warn');
    return false;
  }
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    updatePushStatusUI('此瀏覽器暫不支援背景推播通知。', 'err');
    return false;
  }

  isSyncingPush = true;
  try {
    if (Notification.permission === 'default' && isManual) {
      await Notification.requestPermission();
    }
    if (Notification.permission === 'denied') {
      updatePushStatusUI('通知權限已被封鎖，請到手機「設定 → 通知」開啟後再重試。', 'err');
      return false;
    }
    if (Notification.permission !== 'granted') {
      updatePushStatusUI('尚未開啟背景推播，請按下方「開啟／重試推播」。', 'warn');
      return false;
    }

    updatePushStatusUI('正在確認背景推播元件（sw.js）...', 'muted');
    const reg = await getActiveServiceWorkerRegistration(10000);
    if (!reg || !reg.active || reg.active.state !== 'activated' || !reg.pushManager || !VAPID_PUBLIC_KEY) {
      updatePushStatusUI('Service Worker 或推播金鑰尚未就緒。', 'err');
      return false;
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
      });
    }

    if (!sub) {
      updatePushStatusUI('建立推播訂閱失敗，請重試。', 'err');
      return false;
    }

    const saveRes = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'save_push_subscription',
        userId: currentUser.id,
        subscription: sub.toJSON()
      })
    });
    const saveData = await saveRes.json().catch(() => ({}));
    if (!saveRes.ok || saveData.success === false) {
      console.warn('[Push Subscribe Save Fail]', saveRes.status, saveData);
      updatePushStatusUI(`訂閱儲存失敗：${saveData.error || saveRes.status}`, 'err');
      return false;
    }

    updatePushStatusUI('已開啟背景推播（新即時單及新預約單均會通知）', 'ok');
    return true;
  } catch (e) {
    console.warn('[Push Subscribe Fail]', e);
    updatePushStatusUI(`推播設定失敗：${(e && e.message) || '請重試'}`, 'err');
    return false;
  } finally {
    isSyncingPush = false;
  }
}

async function manualEnablePushSubscription() {
  unlockOrderAlertAudio();
  const btn = document.querySelector('button[onclick*="manualEnablePushSubscription"]');
  if (btn && btn.disabled) return;
  if (btn) {
    btn.dataset.origHtml = btn.dataset.origHtml || btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>設定中…</span>';
  }
  setGlobalBusy('push_setup', '正在設定背景推播…');
  try {
    const ok = await syncPushSubscriptionForCurrentUser(true);
    if (ok) {
      playNewOrderChime(true, 'instant');
      showSuccessToast('背景推播設定完成');
    }
  } finally {
    setGlobalBusy('push_setup', '');
    if (btn) {
      btn.disabled = false;
      if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
    }
  }
}

async function testLocalNotification() {
  unlockOrderAlertAudio();
  const btn = document.querySelector('button[onclick*="testLocalNotification"]');
  if (btn && btn.disabled) return;
  if (btn) {
    btn.dataset.origHtml = btn.dataset.origHtml || btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i><span>發送測試中…</span>';
  }
  setGlobalBusy('push_test', '正在發送測試通知…');
  try {
    if (isNativeAndroidApp() && typeof window.TaxiNative.testNativeAlert === 'function') {
      syncNativeAndroidSoundSettings();
      window.TaxiNative.testNativeAlert(
        'instant',
        '🔔 測試 Android 原生背景語音',
        '原生背景粵語語音及通知設定正常（鎖機或背景同樣會播聲）',
        '有新即時訂單，請盡快接單'
      );
      updatePushStatusUI('已觸發 Android 原生通知與粵語語音測試', 'ok');
      showSuccessToast('已觸發 Android 原生測試通知');
      return;
    }
    playNewOrderChime(true, 'instant');
    triggerNewOrderAlert();
    if (!('Notification' in window) || !('serviceWorker' in navigator)) return;
    if (Notification.permission !== 'granted') {
      await syncPushSubscriptionForCurrentUser(true);
    }
    if (Notification.permission === 'granted') {
      try {
        const reg = await getActiveServiceWorkerRegistration(10000);
        await reg.showNotification('🔔 測試訂單通知', {
          body: '背景提示訊息設定正常（鎖機時會使用系統預設提示聲）',
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: 'taxi-test-notification',
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200],
          data: { url: '/driver.html?tab=open' }
        });
        updatePushStatusUI('測試通知已送出（如未彈出橫額，請檢查手機設定 → 通知 → 接單系統）', 'ok');
        showSuccessToast('測試通知已送出');
      } catch (e) {
        console.warn('[Test Notification Fail]', e);
        updatePushStatusUI(`測試通知失敗：${(e && e.message) || '請檢查通知設定'}`, 'err');
      }
    }
  } finally {
    setGlobalBusy('push_test', '');
    if (btn) {
      btn.disabled = false;
      if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
    }
  }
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
  const input = document.getElementById('driver-admin-pin-input');
  const submitBtn = document.getElementById('driver-admin-pin-submit-btn');
  const cancelBtn = document.querySelector('#driver-admin-pin-backdrop .pin-modal-actions .btn-secondary');
  const isUiLocked = Boolean(errEl && /已鎖定/.test(errEl.textContent || ''));
  if (errEl && !isUiLocked) errEl.textContent = '';
  setInlineLoadingHint('driver-admin-pin-loading-hint', submitBtn, '');
  if (!isVerifyingDriverAdminPin && !isUiLocked) {
    if (input) input.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = submitBtn.dataset.origHtml || '確認進入';
    }
  }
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
  const cancelBtn = document.querySelector('#driver-admin-pin-backdrop .pin-modal-actions .btn-secondary');
  const pinValue = input ? input.value : '';

  if (!String(pinValue || '').trim()) {
    if (errEl) errEl.textContent = '請輸入密碼';
    if (input) input.focus();
    return;
  }

  isVerifyingDriverAdminPin = true;
  if (errEl) errEl.textContent = '';
  if (submitBtn) {
    submitBtn.dataset.origHtml = submitBtn.dataset.origHtml || submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 驗證中…';
  }
  if (input) input.disabled = true;
  if (cancelBtn) cancelBtn.disabled = true;
  // 獨立提示元件，絕不寫入 #driver-admin-pin-error 以免觸發 driver.html 鎖定檢查
  setInlineLoadingHint('driver-admin-pin-loading-hint', submitBtn, '正在驗證管理密碼，請稍候…');
  setGlobalBusy('admin_pin', '正在驗證管理密碼…');

  let ok = false;
  let verifyThrew = false;
  try {
    ok = await verifyDriverAdminPin(pinValue);
  } catch (e) {
    verifyThrew = true;
  } finally {
    isVerifyingDriverAdminPin = false;
    setGlobalBusy('admin_pin', '');
  }

  if (ok) {
    if (submitBtn) {
      submitBtn.innerHTML = '<i class="fa-solid fa-check"></i> 驗證成功，進入中…';
    }
    setInlineLoadingHint('driver-admin-pin-loading-hint', submitBtn, '驗證成功，正在進入司機管理…');
    markDriverAdminUnlockedInSession(pinValue);
    setTimeout(() => {
      if (cancelBtn) cancelBtn.disabled = false;
      const isUiLocked = Boolean(errEl && /已鎖定/.test(errEl.textContent || ''));
      if (!isUiLocked) {
        if (input) input.disabled = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = submitBtn.dataset.origHtml || '確認進入';
        }
      }
      setInlineLoadingHint('driver-admin-pin-loading-hint', submitBtn, '');
    }, 3000);
    navigateToDriverAdmin();
  } else {
    setInlineLoadingHint('driver-admin-pin-loading-hint', submitBtn, '');
    if (cancelBtn) cancelBtn.disabled = false;
    if (errEl) {
      errEl.textContent = verifyThrew ? '連線失敗，請稍後再試' : '密碼錯誤，請重新輸入';
    }
    const isUiLocked = Boolean(errEl && /已鎖定/.test(errEl.textContent || ''));
    if (!isUiLocked) {
      if (input) input.disabled = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = submitBtn.dataset.origHtml || '確認進入';
      }
      if (input) {
        input.select();
        input.focus();
      }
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

function formatPhoneForLinks(rawPhone) {
  const raw = String(rawPhone || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .replace(/＋/g, '+')
    .trim();
  if (!raw) return { tel: '', wa: '' };

  const hasPlus = raw.charAt(0) === '+';
  let clean = raw.replace(/\D/g, '');
  if (!clean) return { tel: '', wa: '' };

  if (clean.startsWith('00')) clean = clean.slice(2);

  let intl = '';
  if (hasPlus) {
    intl = '+' + clean;
  } else if (clean.length === 8) {
    intl = '+852' + clean;
  } else if (clean.length === 11 && clean.startsWith('852')) {
    intl = '+' + clean;
  } else if (clean.length === 11 && clean.startsWith('853')) {
    intl = '+' + clean;
  } else if ((clean.length === 12 || clean.length === 13) && clean.startsWith('86')) {
    intl = '+' + clean;
  } else if (clean.length === 11 && clean.startsWith('1')) {
    intl = '+86' + clean;
  } else {
    intl = '+' + clean;
  }

  return {
    tel: intl,
    wa: intl.replace(/^\+/, '')
  };
}

function normalizePhoneTextForScanClient(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/＋/g, '+')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
}

function canonicalizeExtractedPhoneClient(rawMatch) {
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

function extractPhonesFromTextClient(text, excludePhones = []) {
  const rawStr = String(text || '');
  if (!rawStr) return [];

  const excludeCanonicals = new Set(['85268815441']);
  (Array.isArray(excludePhones) ? excludePhones : []).forEach(p => {
    const c = canonicalizeExtractedPhoneClient(normalizePhoneTextForScanClient(p));
    if (c && c.canonical) excludeCanonicals.add(c.canonical);
    const d = String(p || '').replace(/\D/g, '');
    if (d.length === 8) excludeCanonicals.add('852' + d);
    else if (d.length >= 8) excludeCanonicals.add(d);
  });

  let cleaned = rawStr.replace(/\n?[\[［](?:已指派司機|已指派|已接手跟進|已出貨|已成功聯絡|已聯絡|已完成|預約已完成|已改派|改派)[^\]］]*[\]］]/g, '');
  cleaned = normalizePhoneTextForScanClient(cleaned);

  const candidates = [];
  let seq = 0;
  const pushCandidate = (info, priority) => {
    if (!info || !info.canonical) return;
    if (excludeCanonicals.has(info.canonical)) return;
    const existing = candidates.find(c => c.canonical === info.canonical);
    if (existing) {
      if (priority > existing.priority) existing.priority = priority;
      return;
    }
    candidates.push(Object.assign({}, info, { priority, seq: seq++ }));
  };

  const linkRe = /(?:wa\.me\/|tel:)([+\d][\d \t\-().]{6,20}\d)/gi;
  let lm;
  while ((lm = linkRe.exec(cleaned)) !== null) {
    const rawNum = lm[1].trim();
    const isWaMe = /^wa\.me\//i.test(lm[0]);
    const info = canonicalizeExtractedPhoneClient(isWaMe && !rawNum.startsWith('+') ? '+' + rawNum : rawNum);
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

    const info = canonicalizeExtractedPhoneClient(rawToken);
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
  return candidates.slice(0, 4);
}

function getRecordContactPhones(record) {
  if (!record || typeof record !== 'object') return [];

  const result = [];
  const seenWa = new Set();
  const addPhone = (rawVal) => {
    const s = String(rawVal || '').trim();
    if (!s) return;
    const canonical = canonicalizeExtractedPhoneClient(normalizePhoneTextForScanClient(s));
    const links = canonical ? { tel: canonical.tel, wa: canonical.wa } : formatPhoneForLinks(s);
    if (!links.tel || !links.wa) return;
    if (links.wa === '85268815441' || seenWa.has(links.wa)) return;
    seenWa.add(links.wa);
    const display = canonical ? canonical.display : s;
    result.push({ raw: s, display, tel: links.tel, wa: links.wa });
  };

  const explicitPrimary = String(record.customerPhone ?? record.phone ?? '').trim();
  if (explicitPrimary) addPhone(explicitPrimary);

  if (Array.isArray(record.extractedPhones)) {
    record.extractedPhones.forEach(addPhone);
  }

  const isManual = Boolean(
    record.isManualCalendarBooking ||
    String(record.dropoff || '').trim() === '日曆手動單'
  );
  if (isManual || result.length === 0) {
    const driverPhoneToExclude = String(
      record.assignedDriverPhone || record.claimedBy?.phone || ''
    ).trim();
    const scanPool = [
      record.summary,
      record.manualDescription,
      record.description,
      record.remarks
    ].filter(Boolean).join('\n');
    const extracted = extractPhonesFromTextClient(scanPool, driverPhoneToExclude ? [driverPhoneToExclude] : []);
    extracted.forEach(item => addPhone(item.display));
  }

  return result.slice(0, 4);
}

function buildContactActionRowsHtml(record) {
  const phones = getRecordContactPhones(record);
  if (phones.length === 0) return '';
  if (phones.length === 1) {
    const p = phones[0];
    return `
        <div class="action-row">
          <a href="tel:${escapeDriverHtml(p.tel)}" class="btn-call">
            <i class="fa-solid fa-phone"></i> 致電
          </a>
          <a href="https://wa.me/${escapeDriverHtml(p.wa)}" target="_blank" class="btn-wa">
            <i class="fa-brands fa-whatsapp"></i> WhatsApp
          </a>
        </div>
      `;
  }
  return `
      <div style="display:flex; flex-direction:column; gap:8px;">
        ${phones.map(p => `
          <div class="action-row">
            <a href="tel:${escapeDriverHtml(p.tel)}" class="btn-call">
              <i class="fa-solid fa-phone"></i> 致電 ${escapeDriverHtml(p.display)}
            </a>
            <a href="https://wa.me/${escapeDriverHtml(p.wa)}" target="_blank" class="btn-wa">
              <i class="fa-brands fa-whatsapp"></i> WhatsApp
            </a>
          </div>
        `).join('')}
      </div>
    `;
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
    lastDriversFetchedAtMs = Date.now();
    if (!isTestAccountClient(currentUser)) {
      saveLocalDriversToStorage(cleanedBackendDrivers);
    }
    renderCurrentUserGreeting();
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
      if (/^已修改/.test(item.trim())) return;
      const m = item.match(/^(已指派|已改派|已接單|已接手跟進|已放出|已出貨|已成功聯絡|已聯絡|已完成|已取消)\s*[·：:]\s*(.+)$/);
      const label = m ? m[1] : '處理紀錄';
      const actorPart = m ? m[2].trim() : item.trim();
      pushLogEntry(label, actorPart, order.completedAt || order.completed_at || order.reassignedAt || order.reassigned_at || order.claimedAt || order.claimed_at || '');
    } else if (typeof item === 'object') {
      const rawText = String(item.text || item.note || '').trim();
      const kind = String(item.kind || '').trim().toLowerCase();
      if (kind === 'edit' || kind === 'edited' || /^已修改/.test(rawText)) return;
      const m = rawText.match(/^(已指派|已改派|已接單|已接手跟進|已放出|已出貨|已成功聯絡|已聯絡|已完成|已取消)\s*[·：:]\s*(.+)$/);
      const label = m
        ? m[1]
        : (kind === 'follow' ? '已接手跟進' :
           kind === 'assign' ? '已指派' :
           kind === 'claim' ? '已接單' :
           kind === 'release' ? '已放出' :
           kind === 'shipped' ? '已出貨' :
           kind === 'contacted' ? '已成功聯絡' :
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

  if (entries.length === 0 && !entries.some(e => e.label === '已指派' || e.label === '已改派' || e.label === '已接單' || e.label === '已接手跟進')) {
    const reassignedTime = formatAnyTimestamp(order.reassignedAt || order.reassigned_at || '');
    const reassignedActor = order.reassignedBy || order.reassigned_by || '';
    const reassignedTarget = order.reassignedTo || order.reassigned_to || '';
    const reassignedNote = String(order.reassignmentNote || order.reassignment_note || '').trim();
    const isNonAssignFallback = /^(?:已取消|已完成|已出貨|已放出|已修改)/.test(reassignedNote) ||
      /^(?:客人自行取消|日曆手動刪除|系統自動取消|系統自動完成|即時單轉預約單)/.test(String(reassignedActor).trim());
    if ((reassignedTime || reassignedActor) && !isNonAssignFallback) {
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

  const contactedTime = formatAnyTimestamp(order?.contactedAt || order?.contactedAtIso || order?.contacted_at || '');
  const contactedActor = String(order?.contactedByName || order?.contacted_by || '').trim();
  if (
    contactedActor !== '系統自動完成' &&
    (contactedTime || contactedActor) &&
    !entries.some(e => e.label === '已成功聯絡' || e.label === '已聯絡')
  ) {
    pushLogEntry('已成功聯絡', contactedActor, contactedTime);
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
    if (cancelledActor === '即時單轉預約單') {
      pushLogEntry('已轉預約單', '由即時單改預約單', cancelledTime || formatOrderPlacedTime(order));
    } else {
      pushLogEntry('已取消', cancelledActor, cancelledTime || formatOrderPlacedTime(order));
    }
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

function ensureWeeklyBookingsFilterBtn() {
  const allBtn = document.querySelector('#weekly-stats-section .weekly-filter-btn[data-wk="all"]');
  if (!allBtn || !allBtn.parentElement) return;
  const parent = allBtn.parentElement;

  parent.style.display = 'grid';
  parent.style.gridTemplateColumns = 'repeat(4, minmax(0, 1fr))';
  parent.style.gap = '6px';
  allBtn.style.gridColumn = '1 / -1';
  allBtn.style.width = '100%';

  if (!parent.querySelector('.weekly-filter-btn[data-wk="bookings"]')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'weekly-filter-btn' + (weeklyFilter === 'bookings' ? ' active' : '');
    btn.setAttribute('data-wk', 'bookings');
    btn.textContent = '預約單';
    btn.onclick = function() { setWeeklyFilter('bookings'); };
    allBtn.insertAdjacentElement('afterend', btn);
  }

  parent.querySelectorAll('.weekly-filter-btn').forEach(b => {
    b.style.minWidth = '0';
    b.style.width = '100%';
    b.style.whiteSpace = 'nowrap';
    b.style.paddingLeft = '4px';
    b.style.paddingRight = '4px';
  });
}

function matchesWeeklyOrderQuery(order, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return true;

  const qLower = query.toLowerCase();
  const qDigits = query.replace(/\D/g, '');

  const driverName = String(order?.claimedBy?.name || order?.assignedDriverName || '').trim();
  const driverLoginCode = String(order?.claimedBy?.loginCode || order?.assignedDriverLoginCode || '').trim();
  const driverPlate = String(order?.claimedBy?.plate || order?.assignedDriverPlate || '').trim();
  const driverPhoneRaw = order?.claimedBy?.phone || order?.assignedDriverPhone || '';
  const driverPhoneDigits = cleanHkPhoneDigits(driverPhoneRaw);

  const customerName = String(
    extractCustomerDisplayName(order) || order?.customerName || order?.customer_name || ''
  ).trim();
  const customerPhoneRaw = order?.customerPhone || order?.customer_phone || order?.phone || '';
  const customerPhoneDigits = cleanHkPhoneDigits(customerPhoneRaw);

  const auditEntries = getOrderAuditEntries(order);
  const auditActors = auditEntries.map(e => e.actor).join(' ');
  const stopoversStr = Array.isArray(order?.stopovers) ? order.stopovers.join(' ') : String(order?.stopovers || '');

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
    order?.summary,
    order?.manualDescription,
    order?.pickup,
    stopoversStr,
    order?.dropoff,
    order?.date,
    order?.time,
    order?.carType,
    order?.remarks,
    driverName,
    driverLoginCode,
    driverPlate,
    driverPhoneRaw,
    customerName,
    customerPhoneRaw,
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

function getBookingScheduledStartMs(bk) {
  if (!bk || typeof bk !== 'object') return null;
  if (bk.startIso) {
    const ms = Date.parse(String(bk.startIso));
    if (Number.isFinite(ms)) return ms;
  }
  const dateStr = String(bk.date || '').trim();
  const timeStr = String(bk.time || '').trim();
  if (dateStr && timeStr) {
    const normTime = timeStr.length === 5 ? `${timeStr}:00` : timeStr;
    const ms = Date.parse(`${dateStr}T${normTime}+08:00`);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function isBookingNotDueYet(bookingCode = '', eventId = '') {
  const targetCode = String(bookingCode || '').trim().toLowerCase();
  const targetEvent = String(eventId || '').trim().toLowerCase();
  if (!targetCode && !targetEvent) return false;
  const found = (Array.isArray(bookings) ? bookings : []).find(b => {
    const bCode = String(b?.bookingId || '').trim().toLowerCase();
    const bId = String(b?.id || '').trim().toLowerCase();
    return (targetEvent && bId === targetEvent) || (targetCode && (bCode === targetCode || bId === targetCode));
  });
  if (!found) return false;
  const startMs = getBookingScheduledStartMs(found);
  return startMs !== null && startMs > Date.now();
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
  const isNotDueBooking = activeManageTargetKind === 'booking'
    ? isBookingNotDueYet(activeManageBookingCode, activeManageEventId)
    : false;
  const blockComplete = isPendingOpen || isNotDueBooking;

  const completeBtn = document.querySelector('#manage-modal-backdrop .manage-choice-btn.complete');
  if (completeBtn) {
    completeBtn.classList.toggle('hidden', blockComplete);
    completeBtn.disabled = blockComplete;
  }

  const shippedBtn = document.getElementById('manage-shipped-btn');
  if (shippedBtn) {
    shippedBtn.classList.remove('hidden');
    shippedBtn.disabled = false;
  }

  const convertBtn = document.getElementById('manage-convert-booking-btn');
  if (convertBtn) {
    const showConvert = activeManageTargetKind === 'instant';
    convertBtn.classList.toggle('hidden', !showConvert);
    convertBtn.disabled = !showConvert;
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
  const isNotDueBooking = kind === 'booking'
    ? isBookingNotDueYet(bCode, eId)
    : false;
  closeManageModal();
  if (isPendingOpen) {
    alert('待接單狀態禁止直接完成，請先接單或派單。');
    return;
  }
  if (isNotDueBooking) {
    alert('未到預約時間，禁止提前按完成。');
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
  isRefreshingDispatchDrivers = true;
  updateClearSearchBtn();
  renderDispatchDriverOptions();
  backdrop.classList.remove('hidden');

  setTimeout(() => {
    if (searchInput) searchInput.focus();
  }, 50);

  try {
    await refreshOrders({ forceDrivers: true });
  } finally {
    isRefreshingDispatchDrivers = false;
    if (activeDispatchBookingId || activeDispatchEventId) {
      renderDispatchDriverOptions();
    }
  }
}

function closeDispatchModal() {
  activeDispatchBookingId = '';
  activeDispatchEventId = '';
  activeDispatchTargetKind = 'instant';
  activeDispatchMode = 'assign';
  isRefreshingDispatchDrivers = false;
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

function isActiveDispatchTargetTestOrder() {
  const bId = String(activeDispatchBookingId || '').trim().toLowerCase();
  const eId = String(activeDispatchEventId || '').trim().toLowerCase();
  if (activeDispatchTargetKind === 'booking') {
    const bk = (Array.isArray(bookings) ? bookings : []).find(item => {
      const iCode = String(item?.bookingId || '').trim().toLowerCase();
      const iId = String(item?.id || '').trim().toLowerCase();
      return (eId && iId === eId) || (bId && (iCode === bId || iId === bId));
    });
    return bk ? isTestOrderClient(bk) : isTestAccountClient(currentUser);
  }
  const ord = (Array.isArray(orders) ? orders : []).find(item => {
    const iCode = String(item?.bookingId || item?.booking_id || item?.id || '').trim().toLowerCase();
    return bId && iCode === bId;
  });
  return ord ? isTestOrderClient(ord) : isTestAccountClient(currentUser);
}

function renderDispatchDriverOptions() {
  updateClearSearchBtn();
  const listEl = document.getElementById('dispatch-driver-list');
  const searchInput = document.getElementById('dispatch-search-input');
  if (!listEl) return;

  const query = searchInput ? searchInput.value : '';
  const targetIsTest = isActiveDispatchTargetTestOrder();
  const filtered = availableDrivers.filter(d => {
    if (targetIsTest && serverAllowTestToProd) return matchesDriverQuery(d, query);
    return isTestAccountClient(d) === targetIsTest && matchesDriverQuery(d, query);
  });

  const syncingStripHtml = isRefreshingDispatchDrivers
    ? `<div class="dispatch-loading-strip"><i class="fa-solid fa-spinner fa-spin"></i><span>正在同步最新師傅名單…</span></div>`
    : '';

  if (filtered.length === 0) {
    if (isRefreshingDispatchDrivers && !query) {
      listEl.innerHTML = `<div class="orders-initial-loading" style="padding:26px 12px;">
        <i class="fa-solid fa-spinner fa-spin"></i>
        <span>正在載入師傅名單… 請稍候</span>
      </div>`;
      return;
    }
    const emptyText = query
      ? `找不到符合「${escapeDriverHtml(query)}」嘅師傅`
      : '暫時未有可用師傅，請先喺司機管理新增或啟用司機';
    listEl.innerHTML = `${syncingStripHtml}<div class="empty-state" style="padding:24px 12px;">
      ${emptyText}
    </div>`;
    return;
  }

  listEl.innerHTML = syncingStripHtml + filtered.map(driver => {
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
  ensureAdminSoundSettingsUI();
  syncAdminSoundSettingsVisibility();
  ensureAudioOutputModeUI();
  syncAudioOutputModeUI();
  ensureNativeAppUpdateUI();
  ensureChangePinUI();
  syncChangePinSettingsVisibility();
  const drawer = document.getElementById('settings-drawer');
  if (!drawer) return;
  drawer.classList.toggle('hidden');
}

/* ===== 司機／帳號自助修改 4 位數字登入密碼 ===== */
function ensureChangePinStyles() {
  if (document.getElementById('change-pin-inline-styles')) return;
  const style = document.createElement('style');
  style.id = 'change-pin-inline-styles';
  style.textContent = `
    #change-pin-settings-section {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid rgba(148, 163, 184, 0.25);
    }
    #change-pin-settings-section .change-pin-open-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 14px;
      border-radius: 10px;
      font-weight: 800;
      font-size: 0.95rem;
      cursor: pointer;
    }
    #change-pin-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 9999;
      background: rgba(0, 0, 0, 0.65);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      backdrop-filter: blur(2px);
    }
    #change-pin-modal-backdrop.hidden {
      display: none !important;
    }
    .change-pin-modal-card {
      width: 100%;
      max-width: 380px;
      background: #18181B;
      color: #FFFFFF;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 16px;
      padding: 18px;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.45);
    }
    html.light-theme .change-pin-modal-card,
    html[data-theme="light"] .change-pin-modal-card {
      background: #FFFFFF;
      color: #111827;
      border: 1px solid #E5E7EB;
    }
    .change-pin-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
    }
    .change-pin-modal-title {
      font-size: 1.08rem;
      font-weight: 900;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .change-pin-close-btn {
      background: transparent;
      border: none;
      color: inherit;
      font-size: 1.35rem;
      line-height: 1;
      padding: 4px 8px;
      cursor: pointer;
      opacity: 0.75;
    }
    .change-pin-account-hint {
      font-size: 0.86rem;
      opacity: 0.78;
      margin-bottom: 14px;
    }
    .change-pin-field {
      margin-bottom: 12px;
    }
    .change-pin-field label {
      display: block;
      font-size: 0.88rem;
      font-weight: 700;
      margin-bottom: 5px;
    }
    .change-pin-input-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .change-pin-field input {
      width: 100%;
      box-sizing: border-box;
      padding: 11px 42px;
      border-radius: 10px;
      border: 1px solid rgba(148, 163, 184, 0.45);
      background: #0F0F12;
      color: #FFFFFF;
      font-size: 1.15rem;
      letter-spacing: 0.35em;
      text-align: center;
      outline: none;
    }
    .change-pin-eye-btn {
      position: absolute;
      right: 6px;
      top: 50%;
      transform: translateY(-50%);
      width: 34px;
      height: 34px;
      border: none;
      background: transparent;
      color: #9CA3AF;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      border-radius: 8px;
      padding: 0;
      font-size: 1rem;
    }
    .change-pin-eye-btn:active {
      opacity: 0.7;
    }
    html.light-theme .change-pin-eye-btn,
    html[data-theme="light"] .change-pin-eye-btn {
      color: #4B5563;
    }
    html.light-theme .change-pin-field input,
    html[data-theme="light"] .change-pin-field input {
      background: #F9FAFB;
      color: #111827;
      border-color: #D1D5DB;
    }
    .change-pin-field input:focus {
      border-color: #FACC15;
      box-shadow: 0 0 0 2px rgba(250, 204, 21, 0.25);
    }
    #change-pin-error {
      min-height: 1.25em;
      font-size: 0.86rem;
      font-weight: 700;
      color: var(--red, #EF4444);
      margin-bottom: 12px;
      text-align: center;
    }
    .change-pin-actions {
      display: flex;
      gap: 10px;
    }
    .change-pin-actions button {
      flex: 1;
      padding: 11px 12px;
      border-radius: 10px;
      font-weight: 800;
      font-size: 0.95rem;
      cursor: pointer;
    }
    .change-pin-submit-btn {
      background: #FACC15;
      color: #111827;
      border: none;
    }
    .change-pin-submit-btn:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }
  `;
  document.head.appendChild(style);
}

function ensureChangePinUI() {
  ensureChangePinStyles();

  const drawer = document.getElementById('settings-drawer');
  if (drawer && !document.getElementById('change-pin-settings-section')) {
    const sec = document.createElement('div');
    sec.id = 'change-pin-settings-section';
    sec.className = 'hidden';
    sec.innerHTML = `
      <button type="button" id="open-change-pin-btn" class="btn-secondary change-pin-open-btn" onclick="openChangePinModal()">
        <i class="fa-solid fa-key"></i> 修改登入密碼
      </button>
    `;
    drawer.appendChild(sec);
  }

  if (!document.getElementById('change-pin-modal-backdrop') && document.body) {
    const backdrop = document.createElement('div');
    backdrop.id = 'change-pin-modal-backdrop';
    backdrop.className = 'hidden';
    backdrop.setAttribute('onclick', 'handleChangePinBackdropClick(event)');
    backdrop.innerHTML = `
      <div class="change-pin-modal-card" onclick="event.stopPropagation()">
        <div class="change-pin-modal-header">
          <div class="change-pin-modal-title">
            <i class="fa-solid fa-key" style="color:#FACC15;"></i> 修改登入密碼
          </div>
          <button type="button" class="change-pin-close-btn" onclick="closeChangePinModal()" aria-label="關閉">&times;</button>
        </div>
        <div id="change-pin-account-hint" class="change-pin-account-hint"></div>
        <div class="change-pin-field">
          <label for="change-pin-current">目前密碼（4 位數字）</label>
          <div class="change-pin-input-wrap">
            <input id="change-pin-current" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="••••" oninput="sanitizeFourDigitInput(this)" onkeydown="if(event.key==='Enter'){document.getElementById('change-pin-new')?.focus();}" />
            <button type="button" class="change-pin-eye-btn" tabindex="-1" aria-label="顯示密碼" onclick="toggleChangePinVisibility('change-pin-current', this)">
              <i class="fa-solid fa-eye"></i>
            </button>
          </div>
        </div>
        <div class="change-pin-field">
          <label for="change-pin-new">新密碼（4 位數字）</label>
          <div class="change-pin-input-wrap">
            <input id="change-pin-new" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="••••" oninput="sanitizeFourDigitInput(this)" onkeydown="if(event.key==='Enter'){document.getElementById('change-pin-confirm')?.focus();}" />
            <button type="button" class="change-pin-eye-btn" tabindex="-1" aria-label="顯示密碼" onclick="toggleChangePinVisibility('change-pin-new', this)">
              <i class="fa-solid fa-eye"></i>
            </button>
          </div>
        </div>
        <div class="change-pin-field">
          <label for="change-pin-confirm">確認新密碼（再輸入一次）</label>
          <div class="change-pin-input-wrap">
            <input id="change-pin-confirm" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="off" placeholder="••••" oninput="sanitizeFourDigitInput(this)" onkeydown="if(event.key==='Enter'){submitChangeOwnPin();}" />
            <button type="button" class="change-pin-eye-btn" tabindex="-1" aria-label="顯示密碼" onclick="toggleChangePinVisibility('change-pin-confirm', this)">
              <i class="fa-solid fa-eye"></i>
            </button>
          </div>
        </div>
        <div id="change-pin-error"></div>
        <div class="change-pin-actions">
          <button type="button" class="btn-secondary" onclick="closeChangePinModal()">取消</button>
          <button type="button" id="change-pin-submit-btn" class="change-pin-submit-btn" onclick="submitChangeOwnPin()">確認修改</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
  }
}

function syncChangePinSettingsVisibility() {
  ensureChangePinUI();
  const sec = document.getElementById('change-pin-settings-section');
  if (!sec) return;
  const isLoggedIn = Boolean(currentUser && currentUser.id);
  sec.classList.toggle('hidden', !isLoggedIn);
}

function toggleChangePinVisibility(inputId, btnEl) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const willShow = input.type === 'password';
  input.type = willShow ? 'text' : 'password';
  if (btnEl) {
    btnEl.setAttribute('aria-label', willShow ? '隱藏密碼' : '顯示密碼');
    const icon = btnEl.querySelector('i');
    if (icon) {
      icon.className = willShow ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
    }
  }
}

function resetChangePinVisibility() {
  ['change-pin-current', 'change-pin-new', 'change-pin-confirm'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.type = 'password';
  });
  document.querySelectorAll('#change-pin-modal-backdrop .change-pin-eye-btn').forEach(btn => {
    btn.setAttribute('aria-label', '顯示密碼');
    const icon = btn.querySelector('i');
    if (icon) icon.className = 'fa-solid fa-eye';
  });
}

function openChangePinModal() {
  if (!currentUser || !currentUser.id) return;
  ensureChangePinUI();
  resetChangePinVisibility();

  const drawer = document.getElementById('settings-drawer');
  if (drawer) drawer.classList.add('hidden');

  const backdrop = document.getElementById('change-pin-modal-backdrop');
  const hintEl = document.getElementById('change-pin-account-hint');
  const curInput = document.getElementById('change-pin-current');
  const newInput = document.getElementById('change-pin-new');
  const cfmInput = document.getElementById('change-pin-confirm');
  const errEl = document.getElementById('change-pin-error');

  if (hintEl) {
    const codeText = currentUser.loginCode ? `（${currentUser.loginCode}）` : '';
    hintEl.textContent = `帳號：${currentUser.name || '-'}${codeText}`;
  }
  if (curInput) curInput.value = '';
  if (newInput) newInput.value = '';
  if (cfmInput) cfmInput.value = '';
  if (errEl) errEl.textContent = '';

  if (backdrop) backdrop.classList.remove('hidden');
  setTimeout(() => {
    if (curInput) curInput.focus();
  }, 60);
}

function closeChangePinModal() {
  const backdrop = document.getElementById('change-pin-modal-backdrop');
  const curInput = document.getElementById('change-pin-current');
  const newInput = document.getElementById('change-pin-new');
  const cfmInput = document.getElementById('change-pin-confirm');
  const errEl = document.getElementById('change-pin-error');
  resetChangePinVisibility();
  if (curInput) curInput.value = '';
  if (newInput) newInput.value = '';
  if (cfmInput) cfmInput.value = '';
  if (errEl) errEl.textContent = '';
  if (backdrop) backdrop.classList.add('hidden');
}

function handleChangePinBackdropClick(event) {
  if (event.target && event.target.id === 'change-pin-modal-backdrop') {
    closeChangePinModal();
  }
}

async function submitChangeOwnPin() {
  if (isChangingOwnPin || !currentUser || !currentUser.id) return;
  const curInput = document.getElementById('change-pin-current');
  const newInput = document.getElementById('change-pin-new');
  const cfmInput = document.getElementById('change-pin-confirm');
  const errEl = document.getElementById('change-pin-error');
  const submitBtn = document.getElementById('change-pin-submit-btn');

  const currentPin = String(curInput?.value || '').replace(/\D/g, '').slice(0, 4);
  const newPin = String(newInput?.value || '').replace(/\D/g, '').slice(0, 4);
  const confirmPin = String(cfmInput?.value || '').replace(/\D/g, '').slice(0, 4);

  const setErr = (msg, focusEl) => {
    if (errEl) errEl.textContent = msg;
    if (focusEl) {
      focusEl.focus();
      if (typeof focusEl.select === 'function') focusEl.select();
    }
  };

  if (!/^\d{4}$/.test(currentPin)) {
    setErr('請輸入目前嘅 4 位數字密碼', curInput);
    return;
  }
  if (!/^\d{4}$/.test(newPin)) {
    setErr('請輸入 4 位數字新密碼（0-9）', newInput);
    return;
  }
  if (newPin !== confirmPin) {
    setErr('兩次輸入嘅新密碼不一致，請重新確認', cfmInput);
    return;
  }
  if (newPin === currentPin) {
    setErr('新密碼不可與目前密碼相同', newInput);
    return;
  }

  const cancelBtn = document.querySelector('#change-pin-modal-backdrop .change-pin-actions .btn-secondary');
  isChangingOwnPin = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 儲存修改中…';
  }
  if (cancelBtn) cancelBtn.disabled = true;
  if (curInput) curInput.disabled = true;
  if (newInput) newInput.disabled = true;
  if (cfmInput) cfmInput.disabled = true;
  if (errEl) errEl.textContent = '';
  setGlobalBusy('change_pin', '正在修改登入密碼…');

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'change_pin',
        userId: currentUser.id,
        currentPin,
        newPin
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      setErr(data.error || '修改密碼失敗，請重試', curInput);
      return;
    }

    const prevLoginHint = String(currentUser.loginCode || currentUser.phone || '').trim();

    // 同步更新本地快取內自己嘅密碼紀錄
    try {
      const updatedDrivers = (Array.isArray(availableDrivers) ? availableDrivers : []).map(d => {
        if (String(d.id || '') === String(currentUser.id || '')) {
          return Object.assign({}, d, { pin: newPin });
        }
        return d;
      });
      availableDrivers = updatedDrivers;
      saveLocalDriversToStorage(updatedDrivers);
    } catch (e) {}

    closeChangePinModal();
    logout();

    const loginPhoneInput = document.getElementById('login-phone');
    const loginPwInput = document.getElementById('login-password');
    if (loginPhoneInput && prevLoginHint) {
      loginPhoneInput.value = prevLoginHint;
    }
    if (loginPwInput) {
      loginPwInput.value = '';
    }

    alert('密碼已成功修改！為確保安全已自動登出，請使用新嘅 4 位數字密碼重新登入。');
    setTimeout(() => {
      if (loginPwInput) loginPwInput.focus();
    }, 60);
  } catch (e) {
    setErr('連線失敗，未能修改密碼，請稍後再試', null);
  } finally {
    isChangingOwnPin = false;
    setGlobalBusy('change_pin', '');
    if (cancelBtn) cancelBtn.disabled = false;
    if (curInput) curInput.disabled = false;
    if (newInput) newInput.disabled = false;
    if (cfmInput) cfmInput.disabled = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '確認修改';
    }
  }
}

window.openChangePinModal = openChangePinModal;
window.closeChangePinModal = closeChangePinModal;
window.handleChangePinBackdropClick = handleChangePinBackdropClick;
window.submitChangeOwnPin = submitChangeOwnPin;
window.toggleChangePinVisibility = toggleChangePinVisibility;

function updateFontScaleButtons(scale) {
  document.querySelectorAll('.font-size-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-scale') === scale);
  });
}

function ensureLargeFontLayoutStyles() {
  if (document.getElementById('large-font-overflow-fix-styles')) return;
  const style = document.createElement('style');
  style.id = 'large-font-overflow-fix-styles';
  style.textContent = `
    html, body {
      max-width: 100% !important;
      overflow-x: hidden !important;
      box-sizing: border-box;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }

    /* 防止長文字、地址、按鈕喺大字體（126% / 140%）爆格 */
    .order-card,
    .order-header,
    .order-header-top,
    .route-box,
    .info-list,
    .extra-details-box,
    .status-audit-box,
    .driver-track-box,
    .customer-box,
    .booking-time-box,
    .booking-modified-box {
      max-width: 100%;
      min-width: 0;
    }

    .dot-start,
    .dot-end,
    .dot-stop {
      white-space: nowrap;
      flex-shrink: 0;
    }

    .order-header-top {
      flex-wrap: wrap !important;
      gap: 6px 8px !important;
      align-items: center;
    }
    .order-header-left,
    .order-header-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      min-width: 0;
      max-width: 100%;
    }
    .order-header-sub,
    .order-time-meta,
    .route-row,
    .route-row > span,
    .info-row,
    .info-val,
    .extra-detail-item,
    .extra-detail-val,
    .status-audit-line,
    .booking-modified-list,
    .driver-track-box,
    .customer-box {
      overflow-wrap: anywhere;
      word-break: break-word;
      min-width: 0;
    }

    .status-audit-line {
      flex-wrap: wrap !important;
      gap: 2px 8px !important;
    }
    .status-audit-time {
      margin-left: auto;
      white-space: nowrap;
    }

    .booking-time-box {
      flex-wrap: wrap !important;
      gap: 4px 8px !important;
      background: linear-gradient(135deg, rgba(14, 165, 233, 0.24) 0%, rgba(2, 132, 199, 0.14) 100%) !important;
      border: 2px solid #38BDF8 !important;
      border-left: 5px solid #38BDF8 !important;
      box-shadow: 0 3px 10px rgba(14, 165, 233, 0.2) !important;
    }
    .booking-time-label {
      color: #7DD3FC !important;
      font-weight: 800 !important;
    }
    .booking-time-val {
      margin-left: auto;
      text-align: right;
      color: #FDE047 !important;
      font-weight: 900 !important;
    }
    html.light-theme .booking-time-box,
    html[data-theme="light"] .booking-time-box {
      background: linear-gradient(135deg, #E0F2FE 0%, #BAE6FD 100%) !important;
      border: 2px solid #0284C7 !important;
      border-left: 5px solid #0284C7 !important;
      box-shadow: 0 3px 10px rgba(2, 132, 199, 0.18) !important;
    }
    html.light-theme .booking-time-label,
    html[data-theme="light"] .booking-time-label {
      color: #0369A1 !important;
    }
    html.light-theme .booking-time-val,
    html[data-theme="light"] .booking-time-val {
      color: #0C4A6E !important;
    }

    .info-row {
      flex-wrap: wrap !important;
      gap: 4px 10px !important;
    }
    .info-row .info-val {
      margin-left: auto;
      text-align: right;
    }
    .info-row-split {
      flex-wrap: wrap !important;
      gap: 6px 12px !important;
    }
    .info-row-split .split-part {
      min-width: 0;
      flex: 1 1 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 2px 4px;
    }

    .extra-details-row {
      flex-wrap: wrap !important;
      gap: 6px !important;
    }
    .extra-detail-item {
      min-width: 0 !important;
      max-width: 100% !important;
      flex-wrap: wrap;
      gap: 2px 6px;
    }

    .booking-modified-header {
      flex-wrap: wrap !important;
      gap: 6px 8px !important;
    }

    .action-row {
      flex-wrap: wrap !important;
      gap: 8px !important;
    }
    .action-row > a,
    .action-row > button {
      min-width: 0;
      flex: 1 1 120px;
      white-space: normal;
      text-align: center;
    }

    /* 126% / 140% 大字體專用佈局防爆格 */
    html[data-font-scale="126%"] header,
    html[data-font-scale="140%"] header,
    html[data-font-scale="126%"] .top-bar,
    html[data-font-scale="140%"] .top-bar,
    html[data-font-scale="126%"] .app-header,
    html[data-font-scale="140%"] .app-header {
      flex-wrap: wrap !important;
      gap: 6px !important;
      height: auto !important;
      min-height: 0 !important;
      padding-top: 8px !important;
      padding-bottom: 8px !important;
    }

    html[data-font-scale="126%"] header button,
    html[data-font-scale="140%"] header button,
    html[data-font-scale="126%"] .top-bar button,
    html[data-font-scale="140%"] .top-bar button,
    html[data-font-scale="126%"] .app-header button,
    html[data-font-scale="140%"] .app-header button {
      font-size: 0.78rem !important;
      padding: 5px 8px !important;
      white-space: nowrap;
    }

    /* 4 個主分頁（即時單／預約單／進行中／已完成）喺大字體自動改為 2x2 格，唔會擠爆橫向 */
    html[data-font-scale="126%"] .tabs,
    html[data-font-scale="140%"] .tabs,
    html[data-font-scale="126%"] .tab-bar,
    html[data-font-scale="140%"] .tab-bar,
    html[data-font-scale="126%"] .nav-tabs,
    html[data-font-scale="140%"] .nav-tabs {
      display: grid !important;
      grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
      gap: 6px !important;
    }
    html[data-font-scale="126%"] #tab-open,
    html[data-font-scale="126%"] #tab-bookings,
    html[data-font-scale="126%"] #tab-claimed,
    html[data-font-scale="126%"] #tab-completed,
    html[data-font-scale="140%"] #tab-open,
    html[data-font-scale="140%"] #tab-bookings,
    html[data-font-scale="140%"] #tab-claimed,
    html[data-font-scale="140%"] #tab-completed {
      width: 100% !important;
      min-width: 0 !important;
      font-size: 0.86rem !important;
      padding: 8px 6px !important;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* 140% 最大字體時：雙欄欄位改為上下排，避免文字擠壓爆出卡片 */
    html[data-font-scale="140%"] .info-row-split {
      flex-direction: column !important;
      align-items: stretch !important;
    }
    html[data-font-scale="140%"] .info-row-split .split-part {
      justify-content: space-between;
    }
    html[data-font-scale="140%"] .extra-detail-item {
      flex: 1 1 100% !important;
      width: 100% !important;
    }
    html[data-font-scale="140%"] .btn-header-mini,
    html[data-font-scale="140%"] .status-pill,
    html[data-font-scale="140%"] .booking-modified-badge {
      font-size: 0.8rem !important;
      padding: 4px 8px !important;
    }

    /* 一週數據篩選列與統計卡大字體防爆格 */
    html[data-font-scale="126%"] #weekly-stats-section .weekly-filter-btn,
    html[data-font-scale="140%"] #weekly-stats-section .weekly-filter-btn {
      font-size: 0.84rem !important;
      padding: 7px 6px !important;
      min-width: 0;
    }
    html[data-font-scale="140%"] .admin-sound-row {
      flex-wrap: wrap;
    }
    html[data-font-scale="140%"] .admin-sound-label {
      flex: 1 1 100%;
    }

    @keyframes dueAlertPulseDark {
      0%, 100% {
        border-color: rgba(248, 113, 113, 0.82);
        background-color: rgba(239, 68, 68, 0.13);
        box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.32), 0 0 14px 1px rgba(239, 68, 68, 0.22), inset 0 0 12px rgba(248, 113, 113, 0.10);
      }
      50% {
        border-color: rgba(248, 113, 113, 0.35);
        background-color: rgba(239, 68, 68, 0.04);
        box-shadow: 0 0 0 0 rgba(248, 113, 113, 0.08), 0 0 4px 0 rgba(239, 68, 68, 0.06), inset 0 0 0 rgba(248, 113, 113, 0);
      }
    }
    @keyframes dueAlertPulseLight {
      0%, 100% {
        border-color: #F87171;
        background-color: #FEF2F2;
        box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.32), 0 0 12px 1px rgba(239, 68, 68, 0.16), inset 0 0 10px rgba(248, 113, 113, 0.10);
      }
      50% {
        border-color: #FCA5A5;
        background-color: #FFFFFF;
        box-shadow: 0 0 0 0 rgba(248, 113, 113, 0.08), 0 0 4px 0 rgba(239, 68, 68, 0.06), inset 0 0 0 rgba(248, 113, 113, 0);
      }
    }
    @keyframes dueBannerFlashRedDark {
      0%, 100% {
        background-color: rgba(220, 38, 38, 0.56);
        box-shadow: 0 0 8px rgba(248, 113, 113, 0.28);
      }
      50% {
        background-color: rgba(185, 28, 28, 0.34);
        box-shadow: 0 0 2px rgba(248, 113, 113, 0.10);
      }
    }
    @keyframes dueBannerFlashRedLight {
      0%, 100% {
        background-color: #FEE2E2;
        box-shadow: 0 0 8px rgba(248, 113, 113, 0.25);
      }
      50% {
        background-color: #FEF2F2;
        box-shadow: 0 0 2px rgba(248, 113, 113, 0.08);
      }
    }
    @keyframes dueBannerFlashAirportDark {
      0%, 100% {
        background-color: rgba(217, 119, 6, 0.56);
        box-shadow: 0 0 8px rgba(251, 191, 36, 0.28);
      }
      50% {
        background-color: rgba(180, 83, 9, 0.34);
        box-shadow: 0 0 2px rgba(251, 191, 36, 0.10);
      }
    }
    @keyframes dueBannerFlashAirportLight {
      0%, 100% {
        background-color: #FEF3C7;
        box-shadow: 0 0 8px rgba(251, 191, 36, 0.25);
      }
      50% {
        background-color: #FFFBEB;
        box-shadow: 0 0 2px rgba(251, 191, 36, 0.08);
      }
    }
    html body #orders-list .order-card.has-due-alert,
    html body .order-card.has-due-alert {
      position: relative;
      z-index: 2;
      border-width: 2.5px !important;
      border-style: solid !important;
      border-left-width: 6px !important;
      border-color: rgba(248, 113, 113, 0.82);
      animation: dueAlertPulseDark 1.8s ease-in-out infinite !important;
    }
    html.light-theme body #orders-list .order-card.has-due-alert,
    html.light-theme body .order-card.has-due-alert,
    html[data-theme="light"] body #orders-list .order-card.has-due-alert,
    html[data-theme="light"] body .order-card.has-due-alert {
      border-color: #F87171;
      animation: dueAlertPulseLight 1.8s ease-in-out infinite !important;
    }
    html body .due-alert-banner {
      background-color: rgba(220, 38, 38, 0.56);
      border: 1.5px solid rgba(252, 165, 165, 0.65);
      border-radius: 10px;
      padding: 10px 14px;
      margin-bottom: 10px;
      color: #FEF2F2;
      font-size: 0.96rem;
      font-weight: 800;
      letter-spacing: 0.02em;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      animation: dueBannerFlashRedDark 1.8s ease-in-out infinite;
    }
    html.light-theme body .due-alert-banner:not(.is-airport),
    html[data-theme="light"] body .due-alert-banner:not(.is-airport) {
      background-color: #FEE2E2;
      border: 1.5px solid #FCA5A5;
      color: #B91C1C;
      animation: dueBannerFlashRedLight 1.8s ease-in-out infinite;
    }
    html body .due-alert-banner.is-airport {
      background-color: rgba(217, 119, 6, 0.56);
      border: 1.5px solid rgba(252, 211, 77, 0.65);
      color: #FFFBEB;
      animation: dueBannerFlashAirportDark 1.8s ease-in-out infinite;
    }
    html.light-theme body .due-alert-banner.is-airport,
    html[data-theme="light"] body .due-alert-banner.is-airport {
      background-color: #FEF3C7;
      border: 1.5px solid #FCD34D;
      color: #B45309;
      animation: dueBannerFlashAirportLight 1.8s ease-in-out infinite;
    }
  `;
  document.head.appendChild(style);
}

function setDriverFontScale(scale) {
  ensureLargeFontLayoutStyles();
  const targetScale = VALID_FONT_SCALES.includes(scale) ? scale : '112%';
  document.documentElement.style.fontSize = targetScale;
  document.documentElement.setAttribute('data-font-scale', targetScale);
  try {
    localStorage.setItem(FONT_SCALE_KEY, targetScale);
  } catch (e) {}
  updateFontScaleButtons(targetScale);
}

const DEFAULT_ALERT_SOUND_CHOICE = 'system_voice';

function normalizeRingtoneChoice(raw, fallback = DEFAULT_ALERT_SOUND_CHOICE, allowNone = false) {
  const val = String(raw || '').trim();
  if (val === 'none' && allowNone) return 'none';
  if (val && VALID_RINGTONE_CHOICES.includes(val) && (allowNone || val !== 'none')) {
    return val;
  }
  if (val === 'urgent') return 'system_urgent';
  if (val === 'bell') return 'system_bell';
  if (val === 'voice') return 'system_voice';
  return fallback;
}

function getDefaultSingleRingtoneChoice() {
  try {
    return normalizeRingtoneChoice(localStorage.getItem(RINGTONE_CHOICE_KEY), DEFAULT_ALERT_SOUND_CHOICE, false);
  } catch (e) {
    return DEFAULT_ALERT_SOUND_CHOICE;
  }
}

function loadAdminCategorySoundSettings() {
  const defaults = {
    instant: DEFAULT_ALERT_SOUND_CHOICE,
    booking: DEFAULT_ALERT_SOUND_CHOICE,
    unshipped: DEFAULT_ALERT_SOUND_CHOICE,
    modified: DEFAULT_ALERT_SOUND_CHOICE
  };
  const saved = readUserScopedStorageJsonMap(ADMIN_CATEGORY_SOUNDS_KEY);
  return {
    instant: normalizeRingtoneChoice(saved.instant, defaults.instant, true),
    booking: normalizeRingtoneChoice(saved.booking, defaults.booking, true),
    unshipped: normalizeRingtoneChoice(saved.unshipped, defaults.unshipped, true),
    modified: normalizeRingtoneChoice(saved.modified, defaults.modified, true)
  };
}

function saveAdminCategorySoundSettings(nextSettings) {
  const current = loadAdminCategorySoundSettings();
  const merged = {
    instant: normalizeRingtoneChoice(nextSettings?.instant ?? current.instant, current.instant, true),
    booking: normalizeRingtoneChoice(nextSettings?.booking ?? current.booking, current.booking, true),
    unshipped: normalizeRingtoneChoice(nextSettings?.unshipped ?? current.unshipped, current.unshipped, true),
    modified: normalizeRingtoneChoice(nextSettings?.modified ?? current.modified, current.modified, true)
  };
  writeUserScopedStorageJsonMap(ADMIN_CATEGORY_SOUNDS_KEY, merged);
  return merged;
}

function getSoundChoiceForCategory(categoryKey) {
  if (categoryKey === 'cancelled') return 'system_voice';
  if (isCurrentUserAdmin()) {
    const map = loadAdminCategorySoundSettings();
    if (Object.prototype.hasOwnProperty.call(map, categoryKey)) {
      return map[categoryKey];
    }
    return map.instant;
  }
  if (categoryKey === 'modified') return 'system_voice';
  const selectEl = document.getElementById('ringtone-select');
  return normalizeRingtoneChoice(selectEl ? selectEl.value : getDefaultSingleRingtoneChoice(), DEFAULT_ALERT_SOUND_CHOICE, false);
}

function getRingtoneOptionList() {
  const legacySelect = document.getElementById('ringtone-select');
  if (legacySelect && legacySelect.options && legacySelect.options.length > 0) {
    const opts = [];
    const seen = new Set();
    Array.from(legacySelect.options).forEach(opt => {
      const val = normalizeRingtoneChoice(opt.value, '', false);
      if (!val || seen.has(val)) return;
      seen.add(val);
      opts.push({ value: val, label: String(opt.textContent || opt.label || val).trim() });
    });
    DEFAULT_RINGTONE_OPTIONS.forEach(def => {
      if (!seen.has(def.value)) {
        seen.add(def.value);
        opts.push(def);
      }
    });
    return opts;
  }
  return DEFAULT_RINGTONE_OPTIONS.slice();
}

function findLegacyRingtoneRowEl() {
  const sel = document.getElementById('ringtone-select');
  const drawer = document.getElementById('settings-drawer');
  if (!sel || !drawer) return null;

  let cur = sel.parentElement;
  let candidate = null;
  for (let depth = 0; depth < 3 && cur && cur !== drawer; depth += 1) {
    const hasOtherControls = Boolean(
      cur.querySelector('#enable-sound-btn, #theme-label, .font-size-btn, #push-status-text, #change-pin-settings-section, #admin-sound-settings-section')
    );
    if (!hasOtherControls) {
      candidate = cur;
    } else {
      break;
    }
    cur = cur.parentElement;
  }
  return candidate;
}

function ensureAdminSoundSettingsStyles() {
  if (document.getElementById('admin-sound-settings-styles')) return;
  const style = document.createElement('style');
  style.id = 'admin-sound-settings-styles';
  style.textContent = `
    #admin-sound-settings-section {
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid rgba(148, 163, 184, 0.25);
    }
    .admin-sound-section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
    }
    .admin-sound-section-title {
      font-size: 0.86rem;
      font-weight: 800;
      display: flex;
      align-items: center;
      gap: 6px;
      opacity: 0.92;
    }
    .admin-sound-reset-btn {
      font-size: 0.74rem;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.4);
      background: transparent;
      color: inherit;
      cursor: pointer;
      opacity: 0.85;
      white-space: nowrap;
    }
    .admin-sound-reset-btn:active {
      opacity: 0.6;
    }
    .admin-sound-grid {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .admin-sound-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .admin-sound-label {
      flex: 0 0 96px;
      font-size: 0.84rem;
      font-weight: 700;
      white-space: nowrap;
    }
    .admin-sound-select {
      flex: 1 1 auto;
      min-width: 0;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid rgba(148, 163, 184, 0.4);
      background: #111114;
      color: #FFFFFF;
      font-size: 0.84rem;
      font-weight: 600;
      outline: none;
    }
    html.light-theme .admin-sound-select,
    html[data-theme="light"] .admin-sound-select {
      background: #FFFFFF;
      color: #111827;
      border-color: #D1D5DB;
    }
    .admin-sound-preview-btn {
      flex: 0 0 auto;
      width: 34px;
      height: 34px;
      border-radius: 8px;
      border: 1px solid rgba(148, 163, 184, 0.4);
      background: rgba(250, 204, 21, 0.14);
      color: #FACC15;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      font-size: 0.82rem;
    }
    .admin-sound-preview-btn:active {
      transform: scale(0.95);
    }
    html.light-theme .admin-sound-preview-btn,
    html[data-theme="light"] .admin-sound-preview-btn {
      background: #FEF9C3;
      color: #854D0E;
      border-color: #FACC15;
    }
  `;
  document.head.appendChild(style);
}

function ensureAdminSoundSettingsUI() {
  ensureAdminSoundSettingsStyles();
  const drawer = document.getElementById('settings-drawer');
  if (!drawer || document.getElementById('admin-sound-settings-section')) return;

  const opts = getRingtoneOptionList();
  const optionsHtml = opts
    .map(opt => `<option value="${escapeDriverHtml(opt.value)}">${escapeDriverHtml(opt.label)}</option>`)
    .join('');

  const sec = document.createElement('div');
  sec.id = 'admin-sound-settings-section';
  sec.className = 'hidden';
  sec.innerHTML = `
    <div class="admin-sound-section-header">
      <div class="admin-sound-section-title">
        <i class="fa-solid fa-sliders"></i> 分類提示音效（管理員）
      </div>
      <button type="button" class="admin-sound-reset-btn" onclick="resetAdminCategorySoundsToVoice()">
        全部重設語音
      </button>
    </div>
    <div class="admin-sound-grid">
      ${ADMIN_SOUND_CATEGORIES.map(cat => `
        <div class="admin-sound-row">
          <label class="admin-sound-label" for="admin-sound-select-${cat.key}">${escapeDriverHtml(cat.label)}</label>
          <select id="admin-sound-select-${cat.key}" class="admin-sound-select" onchange="onAdminCategorySoundChange('${cat.key}')">
            ${optionsHtml}
          </select>
          <button type="button" class="admin-sound-preview-btn" title="試聽${escapeDriverHtml(cat.label)}音效" aria-label="試聽${escapeDriverHtml(cat.label)}音效" onclick="previewAdminCategorySound('${cat.key}')">
            <i class="fa-solid fa-play"></i>
          </button>
        </div>
      `).join('')}
    </div>
  `;

  const legacyRow = findLegacyRingtoneRowEl();
  const changePinSec = document.getElementById('change-pin-settings-section');
  if (legacyRow && legacyRow.parentNode) {
    legacyRow.parentNode.insertBefore(sec, legacyRow.nextSibling);
  } else if (changePinSec && changePinSec.parentNode === drawer) {
    drawer.insertBefore(sec, changePinSec);
  } else {
    drawer.appendChild(sec);
  }
}

function syncAdminSoundSettingsVisibility() {
  ensureAdminSoundSettingsUI();
  const sec = document.getElementById('admin-sound-settings-section');
  const isAdmin = isCurrentUserAdmin();

  if (sec) {
    sec.classList.toggle('hidden', !isAdmin);
  }

  const legacyRow = findLegacyRingtoneRowEl();
  const legacySelect = document.getElementById('ringtone-select');
  if (legacyRow) {
    legacyRow.classList.toggle('hidden', isAdmin);
  } else if (legacySelect) {
    legacySelect.classList.toggle('hidden', isAdmin);
    const legacyLabel = document.querySelector('label[for="ringtone-select"]');
    if (legacyLabel) legacyLabel.classList.toggle('hidden', isAdmin);
  }

  if (isAdmin) {
    const saved = loadAdminCategorySoundSettings();
    ADMIN_SOUND_CATEGORIES.forEach(cat => {
      const el = document.getElementById(`admin-sound-select-${cat.key}`);
      if (el) el.value = saved[cat.key];
    });
  }
  syncNativeAndroidSoundSettings();
}

function onAdminCategorySoundChange(categoryKey) {
  const el = document.getElementById(`admin-sound-select-${categoryKey}`);
  if (!el) return;
  const choice = normalizeRingtoneChoice(el.value, DEFAULT_ALERT_SOUND_CHOICE, true);
  saveAdminCategorySoundSettings({ [categoryKey]: choice });
  syncNativeAndroidSoundSettings();
  if (CLASSIC_RINGTONE_FILES[choice]) {
    unlockedAudioKeys.delete(choice);
  }
  unlockOrderAlertAudio();
  previewAdminCategorySound(categoryKey);
}

function previewAdminCategorySound(categoryKey) {
  const cat = ADMIN_SOUND_CATEGORIES.find(c => c.key === categoryKey) || ADMIN_SOUND_CATEGORIES[0];
  const choice = getSoundChoiceForCategory(cat.key);
  unlockOrderAlertAudio();
  clearPendingAlertQueue();
  playSingleAlertSound(choice, cat.previewType, { forcePreview: true, cancelExisting: true });
}

function resetAdminCategorySoundsToVoice() {
  saveAdminCategorySoundSettings({
    instant: DEFAULT_ALERT_SOUND_CHOICE,
    booking: DEFAULT_ALERT_SOUND_CHOICE,
    unshipped: DEFAULT_ALERT_SOUND_CHOICE,
    modified: DEFAULT_ALERT_SOUND_CHOICE
  });
  syncAdminSoundSettingsVisibility();
  unlockOrderAlertAudio();
  clearPendingAlertQueue();
  playSingleAlertSound(DEFAULT_ALERT_SOUND_CHOICE, 'instant', { forcePreview: true, cancelExisting: true });
}

window.onAdminCategorySoundChange = onAdminCategorySoundChange;
window.previewAdminCategorySound = previewAdminCategorySound;
window.resetAdminCategorySoundsToVoice = resetAdminCategorySoundsToVoice;

function initRingtoneSettings() {
  const selectEl = document.getElementById('ringtone-select');
  const savedChoice = getDefaultSingleRingtoneChoice();
  if (selectEl) {
    selectEl.value = savedChoice;
  }
  syncAdminSoundSettingsVisibility();
}

function onRingtoneSelectChange() {
  const selectEl = document.getElementById('ringtone-select');
  if (!selectEl) return;

  const choice = normalizeRingtoneChoice(selectEl.value, DEFAULT_ALERT_SOUND_CHOICE, false);
  try {
    localStorage.setItem(RINGTONE_CHOICE_KEY, choice);
  } catch (e) {}
  syncNativeAndroidSoundSettings();

  unlockedAudioKeys.delete(choice);
  audioFilesUnlocked = false;
  unlockOrderAlertAudio();
  playNewOrderChime(true, 'instant');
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
  syncNativeAndroidSoundSettings();
  updateSoundButtonState();
  if (soundEnabled) {
    unlockOrderAlertAudio();
    playNewOrderChime(true, 'instant');
  }
}

function getActiveClassicChoicesToUnlock() {
  const keys = new Set();
  if (isCurrentUserAdmin()) {
    const map = loadAdminCategorySoundSettings();
    Object.values(map).forEach(choice => {
      if (CLASSIC_RINGTONE_FILES[choice]) keys.add(choice);
    });
  } else {
    const selectEl = document.getElementById('ringtone-select');
    const choice = selectEl ? selectEl.value : getDefaultSingleRingtoneChoice();
    if (CLASSIC_RINGTONE_FILES[choice]) keys.add(choice);
  }
  return Array.from(keys);
}

function unlockOrderAlertAudio() {
  try {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) audioCtx = new AudioContextClass();
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    const classicKeys = getActiveClassicChoicesToUnlock();
    classicKeys.forEach(choice => {
      if (unlockedAudioKeys.has(choice)) return;
      const targetSrc = CLASSIC_RINGTONE_FILES[choice];
      if (!targetSrc) return;
      let el = preloadedRingtoneMap[choice];
      if (!el) {
        el = new Audio(targetSrc);
        el.preload = 'auto';
        preloadedRingtoneMap[choice] = el;
      }
      el.muted = true;
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          el.pause();
          el.currentTime = 0;
          el.muted = false;
          unlockedAudioKeys.add(choice);
          audioFilesUnlocked = true;
        }).catch(() => {
          el.muted = false;
        });
      }
    });
    if (classicKeys.length === 0) {
      audioFilesUnlocked = true;
    }
    if (!speechVoicesUnlocked && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.getVoices();
        if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
        }
        if (!window.speechSynthesis.speaking) {
          const silentUtter = new SpeechSynthesisUtterance('');
          silentUtter.lang = 'zh-HK';
          silentUtter.volume = 0;
          window.speechSynthesis.speak(silentUtter);
        }
        speechVoicesUnlocked = true;
      } catch (e) {}
    }
    if (pendingBlockedVoiceAlert && soundEnabled) {
      const replay = pendingBlockedVoiceAlert;
      pendingBlockedVoiceAlert = null;
      dismissPendingVoiceAlertBanner();
      speakCantoneseText(replay.text, { cancelExisting: true, rate: 1.02, allowBlockedBanner: false });
    }
    if (currentUser && 'Notification' in window && Notification.permission === 'default') {
      syncPushSubscriptionForCurrentUser(true);
    }
  } catch (e) {}
}

document.addEventListener('pointerdown', unlockOrderAlertAudio, { passive: true });
document.addEventListener('touchstart', unlockOrderAlertAudio, { passive: true });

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

function selectCantoneseSpeechVoice() {
  if (!('speechSynthesis' in window) || typeof window.speechSynthesis.getVoices !== 'function') {
    return null;
  }
  const voices = window.speechSynthesis.getVoices() || [];
  if (!voices.length) return null;
  return (
    voices.find(v => /^zh[-_]hk$/i.test(String(v.lang || '').trim())) ||
    voices.find(v => /^yue/i.test(String(v.lang || '').trim())) ||
    voices.find(v => /cantonese|粵語|廣東話|hong\s*kong|sin[- ]?ji/i.test(String(v.name || ''))) ||
    null
  );
}

function showPendingVoiceAlertBanner(text, targetTab = '') {
  try {
    if (!document.body) return;
    let banner = document.getElementById('pending-voice-alert-banner');
    if (!banner) {
      banner = document.createElement('button');
      banner.id = 'pending-voice-alert-banner';
      banner.type = 'button';
      banner.style.cssText = [
        'position:fixed', 'top:10px', 'left:50%', 'transform:translateX(-50%)',
        'z-index:9998', 'max-width:calc(100vw - 24px)', 'width:max-content',
        'background:#DC2626', 'color:#FFFFFF', 'border:2px solid #FACC15',
        'border-radius:12px', 'padding:10px 16px', 'font-weight:900',
        'font-size:0.9rem', 'box-shadow:0 10px 28px rgba(0,0,0,0.45)',
        'display:flex', 'align-items:center', 'gap:8px', 'cursor:pointer'
      ].join(';');
      banner.onclick = function() {
        const saved = pendingBlockedVoiceAlert;
        pendingBlockedVoiceAlert = null;
        dismissPendingVoiceAlertBanner();
        unlockOrderAlertAudio();
        if (saved && saved.text) {
          speakCantoneseText(saved.text, { cancelExisting: true, rate: 1.02, allowBlockedBanner: false });
        }
        if (saved && saved.targetTab && currentTab !== saved.targetTab) {
          switchTab(saved.targetTab);
        }
      };
      document.body.appendChild(banner);
    }
    banner.innerHTML = `<i class="fa-solid fa-bell" style="color:#FACC15;"></i><span>${escapeDriverHtml(text)}（點擊播報）</span>`;
    banner.style.display = 'flex';
  } catch (e) {}
}

function dismissPendingVoiceAlertBanner() {
  const banner = document.getElementById('pending-voice-alert-banner');
  if (banner) banner.style.display = 'none';
}

function speakCantoneseText(text, options = {}) {
  if (!text) return false;
  if (isNativeAndroidApp()) {
    try {
      if (options.forcePreview && typeof window.TaxiNative.previewCantonese === 'function') {
        window.TaxiNative.previewCantonese(String(text));
        return true;
      }
      if (typeof window.TaxiNative.speakCantonese === 'function') {
        window.TaxiNative.speakCantonese(String(text));
        return true;
      }
    } catch (e) {}
  }
  if (!('speechSynthesis' in window)) return false;
  try {
    const synth = window.speechSynthesis;
    const cleanText = String(text);
    const needCancel = options.cancelExisting !== false && (synth.speaking || synth.pending);

    const runSpeak = () => {
      try {
        if (synth.paused) synth.resume();
        const utter = new SpeechSynthesisUtterance(cleanText);
        utter.lang = 'zh-HK';
        utter.rate = typeof options.rate === 'number' ? options.rate : 1.02;
        utter.volume = 1;
        const hkVoice = selectCantoneseSpeechVoice();
        if (hkVoice) utter.voice = hkVoice;

        let started = false;
        let finished = false;
        activeSpeechUtterances.push(utter);
        if (activeSpeechUtterances.length > 8) {
          activeSpeechUtterances = activeSpeechUtterances.slice(-8);
        }

        const cleanup = () => {
          finished = true;
          activeSpeechUtterances = activeSpeechUtterances.filter(u => u !== utter);
        };

        const handleBlocked = (reason) => {
          if (started || finished) return;
          cleanup();
          // 若 Android/iOS 瀏覽器因未點擊螢幕封鎖自動語音，即刻補響提示音並顯示可點播橫額
          try {
            playSynthNotes([
              { freq: 1046.5, start: 0, dur: 0.1 },
              { freq: 1318.5, start: 0.12, dur: 0.1 },
              { freq: 1567.98, start: 0.24, dur: 0.18 }
            ], 'triangle');
          } catch (_) {}
          if (options.allowBlockedBanner !== false && document.visibilityState === 'visible') {
            pendingBlockedVoiceAlert = {
              text: cleanText,
              targetTab: options.targetTab || ''
            };
            showPendingVoiceAlertBanner(cleanText, options.targetTab || '');
          }
        };

        utter.onstart = () => {
          started = true;
          dismissPendingVoiceAlertBanner();
        };
        utter.onend = cleanup;
        utter.onerror = (ev) => {
          const errCode = String(ev?.error || '').toLowerCase();
          if (errCode === 'canceled' || errCode === 'interrupted') {
            cleanup();
            return;
          }
          handleBlocked(errCode || 'error');
        };

        synth.speak(utter);

        // Android Chrome 有時唔會觸發 onerror 而係靜默唔開聲，1200ms 內未 onstart 即補救
        setTimeout(() => {
          if (!started && !finished && !synth.speaking) {
            handleBlocked('timeout');
          }
        }, 1200);
      } catch (_) {}
    };

    if (needCancel) {
      synth.cancel();
      setTimeout(runSpeak, 65);
    } else {
      runSpeak();
    }
    return true;
  } catch (e) {
    return false;
  }
}

function getCantoneseVoiceTextForAlert(alertType) {
  const voiceMap = {
    instant: '有新即時訂單，請盡快接單',
    booking: '有新預約訂單，請盡快查看',
    both: '有新即時及預約訂單，請盡快查看',
    unshipped: '有未出貨預約訂單即將出發，請盡快出貨',
    reminder30: '有預約訂單將於三十分鐘內出發，請盡快跟進',
    reminder30_repeat: '有未出貨預約訂單即將出發，請盡快出貨',
    instant_reminder30: '有新即時訂單，同埋有未出貨預約訂單將於三十分鐘內出發，請盡快查看',
    booking_reminder30: '有新預約訂單，同埋有未出貨預約訂單將於三十分鐘內出發，請盡快查看',
    all: '有新即時及預約訂單，同埋有未出貨預約訂單將於三十分鐘內出發，請盡快查看',
    modified: '有訂單修改，請留意',
    driver_contact: '有預約訂單將於三十分鐘內出發，尚未聯絡客人，請盡快聯絡',
    airport_at_gate: '航班已埋閘，請準備接機',
    airport_landed: '航班已降落，請準備接機',
    airport_eta_fallback: '航班預計已抵港，請準備接機',
    driver_airport_at_gate: '航班已埋閘，請準備接機並聯絡客人',
    driver_airport_landed: '航班已降落，請準備接機並聯絡客人',
    driver_airport_eta_fallback: '航班預計已抵港，請準備接機並聯絡客人',
    assigned_instant: '收到專屬即時單，請及時聯絡',
    assigned_booking: '收到專屬預約單，請及時聯絡',
    order_cancelled: '訂單已取消'
  };
  return voiceMap[alertType] || voiceMap.instant;
}

function clearPendingAlertQueue() {
  activeAlertQueueTimers.forEach(t => clearTimeout(t));
  activeAlertQueueTimers = [];
}

function playSingleAlertSound(choice, voiceType = 'instant', options = {}) {
  const forcePreview = Boolean(options.forcePreview);
  const cancelExisting = options.cancelExisting !== false;
  if (!soundEnabled && !forcePreview) return { played: false, isVoice: false, delayMs: 0 };
  const resolvedChoice = normalizeRingtoneChoice(choice, DEFAULT_ALERT_SOUND_CHOICE, true);
  if (resolvedChoice === 'none') return { played: false, isVoice: false, delayMs: 0 };

  if (CLASSIC_RINGTONE_FILES[resolvedChoice]) {
    try {
      if (activeRingtoneAudio) {
        activeRingtoneAudio.pause();
        activeRingtoneAudio.currentTime = 0;
      }
      let audio = preloadedRingtoneMap[resolvedChoice];
      if (!audio) {
        audio = new Audio(CLASSIC_RINGTONE_FILES[resolvedChoice]);
        audio.preload = 'auto';
        preloadedRingtoneMap[resolvedChoice] = audio;
      }
      audio.muted = false;
      audio.currentTime = 0;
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
      return { played: true, isVoice: false, delayMs: 1200 };
    } catch (e) {}
  }

  if (resolvedChoice === 'system_voice') {
    const voiceText = getCantoneseVoiceTextForAlert(voiceType);
    if (speakCantoneseText(voiceText, {
      cancelExisting,
      rate: 1.02,
      targetTab: options.targetTab || '',
      allowBlockedBanner: !forcePreview,
      forcePreview
    })) {
      return { played: true, isVoice: true, delayMs: 1800 };
    }
  }

  try {
    if (resolvedChoice === 'system_urgent') {
      playSynthNotes([
        { freq: 1046.5, start: 0, dur: 0.1 },
        { freq: 1318.5, start: 0.12, dur: 0.1 },
        { freq: 1567.98, start: 0.24, dur: 0.16 },
        { freq: 1567.98, start: 0.44, dur: 0.18 }
      ], 'sawtooth');
      return { played: true, isVoice: false, delayMs: 900 };
    } else if (resolvedChoice === 'system_bell') {
      playSynthNotes([
        { freq: 1318.5, start: 0, dur: 0.28 },
        { freq: 987.77, start: 0.28, dur: 0.45 }
      ], 'sine');
      return { played: true, isVoice: false, delayMs: 950 };
    } else if (resolvedChoice === 'system_taxi') {
      playSynthNotes([
        { freq: 1975.53, start: 0, dur: 0.08 },
        { freq: 2637.02, start: 0.09, dur: 0.12 },
        { freq: 1975.53, start: 0.25, dur: 0.08 },
        { freq: 2637.02, start: 0.34, dur: 0.16 }
      ], 'square');
      return { played: true, isVoice: false, delayMs: 850 };
    } else if (resolvedChoice === 'system_melody') {
      playSynthNotes([
        { freq: 523.25, start: 0, dur: 0.14 },
        { freq: 659.25, start: 0.15, dur: 0.14 },
        { freq: 783.99, start: 0.30, dur: 0.16 },
        { freq: 1046.5, start: 0.48, dur: 0.28 }
      ], 'sine');
      return { played: true, isVoice: false, delayMs: 1000 };
    } else if (resolvedChoice === 'system_phone') {
      playSynthNotes([
        { freq: 932.33, start: 0, dur: 0.09 },
        { freq: 1174.66, start: 0.09, dur: 0.09 },
        { freq: 932.33, start: 0.18, dur: 0.09 },
        { freq: 1174.66, start: 0.27, dur: 0.09 },
        { freq: 932.33, start: 0.50, dur: 0.09 },
        { freq: 1174.66, start: 0.59, dur: 0.09 }
      ], 'triangle');
      return { played: true, isVoice: false, delayMs: 950 };
    } else {
      playSynthNotes([
        { freq: 880, start: 0, dur: 0.14 },
        { freq: 1174.66, start: 0.16, dur: 0.16 }
      ], 'triangle');
      return { played: true, isVoice: false, delayMs: 750 };
    }
  } catch (e) {
    return { played: false, isVoice: false, delayMs: 0 };
  }
}

function playAlertEventsQueue(events, forcePreview = false) {
  if (!soundEnabled && !forcePreview) return;
  const playable = (Array.isArray(events) ? events : [])
    .map(ev => ({
      category: ev.category || 'instant',
      voiceType: ev.voiceType || ev.category || 'instant',
      targetTab: ev.targetTab || '',
      choice: getSoundChoiceForCategory(ev.category || 'instant')
    }))
    .filter(ev => ev.choice && ev.choice !== 'none');

  if (playable.length === 0) return;

  clearPendingAlertQueue();
  let offsetMs = 0;
  let prevWasVoice = false;

  playable.forEach((ev, idx) => {
    const isVoice = ev.choice === 'system_voice';
    const invoke = (cancelExisting) => {
      playSingleAlertSound(ev.choice, ev.voiceType, {
        forcePreview,
        cancelExisting,
        targetTab: ev.targetTab
      });
    };
    if (idx === 0) {
      invoke(true);
      offsetMs += isVoice ? 2200 : 1200;
    } else if (isVoice && prevWasVoice) {
      const t = setTimeout(() => invoke(false), offsetMs);
      activeAlertQueueTimers.push(t);
      offsetMs += 2200;
    } else {
      const scheduledAt = offsetMs;
      const t = setTimeout(() => invoke(false), scheduledAt);
      activeAlertQueueTimers.push(t);
      offsetMs += isVoice ? 2200 : 1200;
    }
    prevWasVoice = isVoice;
  });
}

function playOrderModifiedVoiceAlert(options = {}) {
  const choice = getSoundChoiceForCategory('modified');
  playSingleAlertSound(choice, 'modified', options);
}

function playNewOrderChime(forcePreview = false, alertType = 'instant') {
  let category = 'instant';
  if (alertType === 'booking') category = 'booking';
  else if (alertType === 'reminder30' || alertType === 'reminder30_repeat' || alertType === 'unshipped') category = 'unshipped';
  else if (alertType === 'modified') category = 'modified';
  const choice = getSoundChoiceForCategory(category);
  playSingleAlertSound(choice, alertType, { forcePreview, cancelExisting: true });
}

function escapeDriverHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renameCompletedTabToRecords() {
  const tabEl = document.getElementById('tab-completed');
  if (!tabEl) return;
  const countEl = document.getElementById('count-completed');
  if (countEl) {
    countEl.classList.add('hidden');
    countEl.style.display = 'none';
  }
  Array.from(tabEl.childNodes).forEach(node => {
    if (node.nodeType === 3) {
      let val = String(node.nodeValue || '');
      val = val.replace(/已完成/g, '接單紀錄').replace(/[（()）]/g, '');
      node.nodeValue = val;
    } else if (node.nodeType === 1 && !node.id && /已完成/.test(node.textContent || '')) {
      node.textContent = node.textContent.replace(/已完成/g, '接單紀錄').replace(/[（()）]\s*\d*\s*[）)]?/g, '');
    }
  });
}

function normalizeDeleteKey(raw) {
  return String(raw || '').trim().replace(/^#/, '').toLowerCase();
}

function isOrderDeleting(order) {
  if (!order || deletingOrderKeys.size === 0) return false;
  const candidates = [order.bookingId, order.booking_id, order.id]
    .map(normalizeDeleteKey)
    .filter(Boolean);
  return candidates.some(k => deletingOrderKeys.has(`ord:${k}`));
}

function isBookingDeleting(bk) {
  if (!bk || deletingOrderKeys.size === 0) return false;
  const candidates = [bk.id, bk.bookingId, getBookingIdentityKey(bk)]
    .map(normalizeDeleteKey)
    .filter(Boolean);
  return candidates.some(k => deletingOrderKeys.has(`bk:${k}`));
}

function isSelfCancellingOrRecentlyCancelled(displayId, rawKey = '') {
  const nowMs = Date.now();
  recentlySelfCancelledMap.forEach((ts, k) => {
    if (nowMs - ts > SELF_CANCEL_SUPPRESS_MS) {
      recentlySelfCancelledMap.delete(k);
    }
  });
  const candidates = [displayId, rawKey].map(normalizeDeleteKey).filter(Boolean);
  for (const c of candidates) {
    if (deletingOrderKeys.has(`ord:${c}`) || deletingOrderKeys.has(`bk:${c}`)) return true;
    const ts = recentlySelfCancelledMap.get(c);
    if (ts && nowMs - ts <= SELF_CANCEL_SUPPRESS_MS) return true;
  }
  return false;
}

function beginOrderDeleting(kind, rawKeys, displayId, snapshots = {}) {
  const prefix = kind === 'booking' ? 'bk:' : 'ord:';
  const cleanKeys = Array.from(new Set((Array.isArray(rawKeys) ? rawKeys : [rawKeys]).map(normalizeDeleteKey).filter(Boolean)));
  const cleanDisplay = String(displayId || cleanKeys[0] || '').trim().replace(/^#/, '');
  if (!cleanKeys.length && !cleanDisplay) return '';
  const entryKey = `${prefix}${cleanKeys[0] || normalizeDeleteKey(cleanDisplay)}`;
  cleanKeys.forEach(k => deletingOrderKeys.add(`${prefix}${k}`));
  if (cleanDisplay) deletingOrderKeys.add(`${prefix}${normalizeDeleteKey(cleanDisplay)}`);
  deletingOrderEntries.set(entryKey, {
    kind,
    prefix,
    keys: cleanKeys,
    displayId: cleanDisplay,
    bookingSnapshot: snapshots.bookingSnapshot || null,
    orderSnapshot: snapshots.orderSnapshot || null
  });
  updateDeletingOrderToast();
  return entryKey;
}

function endOrderDeleting(entryKey, markRecentlyCancelled = false) {
  const entry = deletingOrderEntries.get(entryKey);
  if (entry) {
    entry.keys.forEach(k => deletingOrderKeys.delete(`${entry.prefix}${k}`));
    if (entry.displayId) deletingOrderKeys.delete(`${entry.prefix}${normalizeDeleteKey(entry.displayId)}`);
    if (markRecentlyCancelled) {
      const nowMs = Date.now();
      entry.keys.forEach(k => recentlySelfCancelledMap.set(k, nowMs));
      if (entry.displayId) recentlySelfCancelledMap.set(normalizeDeleteKey(entry.displayId), nowMs);
      knownInProgressMap.forEach((dispVal, mapKey) => {
        const cleanRaw = normalizeDeleteKey(mapKey.replace(/^(?:ord|bk):/, ''));
        const cleanDisp = normalizeDeleteKey(dispVal);
        if (
          entry.keys.includes(cleanRaw) ||
          entry.keys.includes(cleanDisp) ||
          (entry.displayId && (cleanDisp === normalizeDeleteKey(entry.displayId) || cleanRaw === normalizeDeleteKey(entry.displayId)))
        ) {
          knownInProgressMap.delete(mapKey);
        }
      });
    }
    deletingOrderEntries.delete(entryKey);
  }
  if (!markRecentlyCancelled) {
    updateDeletingOrderToast();
  }
}

function preserveDeletingItemsAfterFetch(fetchedOrders, fetchedBookings) {
  let nextOrders = Array.isArray(fetchedOrders) ? fetchedOrders.slice() : [];
  let nextBookings = Array.isArray(fetchedBookings) ? fetchedBookings.slice() : null;

  if (deletingOrderEntries.size === 0) {
    return { orders: nextOrders, bookings: nextBookings };
  }

  deletingOrderEntries.forEach(entry => {
    const keySet = new Set([...entry.keys, normalizeDeleteKey(entry.displayId)].filter(Boolean));
    if (entry.kind === 'instant' && entry.orderSnapshot) {
      const matchIdx = nextOrders.findIndex(o => {
        const cands = [o?.bookingId, o?.booking_id, o?.id].map(normalizeDeleteKey).filter(Boolean);
        return cands.some(c => keySet.has(c));
      });
      if (matchIdx !== -1 && isOrderCancelled(nextOrders[matchIdx])) {
        nextOrders[matchIdx] = entry.orderSnapshot;
      } else if (matchIdx === -1) {
        nextOrders = [entry.orderSnapshot, ...nextOrders];
      }
    } else if (entry.kind === 'booking' && entry.bookingSnapshot) {
      if (Array.isArray(nextBookings)) {
        const hasBk = nextBookings.some(bk => {
          const cands = [bk?.id, bk?.bookingId, getBookingIdentityKey(bk)].map(normalizeDeleteKey).filter(Boolean);
          return cands.some(c => keySet.has(c));
        });
        if (!hasBk) {
          nextBookings = [entry.bookingSnapshot, ...nextBookings];
        }
      }
      nextOrders = nextOrders.filter(o => {
        if (!isOrderCancelled(o)) return true;
        const cands = [o?.bookingId, o?.booking_id, o?.id].map(normalizeDeleteKey).filter(Boolean);
        return !cands.some(c => keySet.has(c));
      });
    }
  });

  return { orders: nextOrders, bookings: nextBookings };
}

function ensureCancelledAlertToastEl() {
  if (!document.body) return null;
  let toast = document.getElementById('cancelled-order-alert-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'cancelled-order-alert-toast';
    toast.style.cssText = [
      'position:fixed', 'top:16px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:10000', 'max-width:calc(100vw - 24px)', 'width:max-content',
      'background:#B91C1C', 'color:#FFFFFF', 'border:2px solid #FCA5A5',
      'border-radius:14px', 'padding:12px 18px', 'font-weight:900',
      'font-size:0.98rem', 'box-shadow:0 12px 32px rgba(0,0,0,0.5)',
      'display:flex', 'align-items:center', 'gap:10px', 'cursor:pointer'
    ].join(';');
    document.body.appendChild(toast);
  }
  return toast;
}

function ensureLoadingUiStyles() {
  if (document.getElementById('dispatch-loading-ui-styles')) return;
  const style = document.createElement('style');
  style.id = 'dispatch-loading-ui-styles';
  style.textContent = `
    .order-card.is-busy-processing { opacity: 0.78; transition: opacity 0.15s ease; }
    .status-pill.status-processing {
      background: rgba(59, 130, 246, 0.2);
      color: #93C5FD;
      border: 1px solid rgba(96, 165, 250, 0.55);
    }
    html.light-theme .status-pill.status-processing,
    html[data-theme="light"] .status-pill.status-processing {
      background: #DBEAFE;
      color: #1D4ED8;
      border-color: #93C5FD;
    }
    .order-busy-banner {
      background: rgba(30, 64, 175, 0.22);
      border-color: rgba(96, 165, 250, 0.72);
    }
    .order-busy-banner .booking-modified-title {
      color: #93C5FD;
    }
    html.light-theme .order-busy-banner,
    html[data-theme="light"] .order-busy-banner {
      background: #EFF6FF;
      border-color: #60A5FA;
    }
    html.light-theme .order-busy-banner .booking-modified-title,
    html[data-theme="light"] .order-busy-banner .booking-modified-title {
      color: #1D4ED8;
    }
    .orders-initial-loading {
      padding: 40px 16px;
      text-align: center;
      color: var(--text-muted);
      font-weight: 800;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .orders-initial-loading i {
      font-size: 1.8rem;
      color: var(--fare-color);
    }
    .inline-loading-hint {
      margin-top: 8px;
      min-height: 1.2em;
      font-size: 0.88rem;
      font-weight: 800;
      color: #60A5FA;
      text-align: center;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    html.light-theme .inline-loading-hint,
    html[data-theme="light"] .inline-loading-hint {
      color: #1D4ED8;
    }
    .inline-loading-hint.hidden { display: none !important; }
    .dispatch-loading-strip {
      padding: 8px 12px;
      margin-bottom: 8px;
      border-radius: 10px;
      background: rgba(59, 130, 246, 0.14);
      border: 1px solid rgba(96, 165, 250, 0.45);
      color: #93C5FD;
      font-size: 0.84rem;
      font-weight: 800;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    html.light-theme .dispatch-loading-strip,
    html[data-theme="light"] .dispatch-loading-strip {
      background: #EFF6FF;
      color: #1D4ED8;
      border-color: #93C5FD;
    }
  `;
  document.head.appendChild(style);
}

function setInlineLoadingHint(targetId, anchorEl, message) {
  ensureLoadingUiStyles();
  let el = document.getElementById(targetId);
  if (!message) {
    if (el) el.classList.add('hidden');
    return;
  }
  if (!el && anchorEl && anchorEl.parentNode) {
    el = document.createElement('div');
    el.id = targetId;
    el.className = 'inline-loading-hint';
    anchorEl.insertAdjacentElement('afterend', el);
  }
  if (el) {
    el.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span>${escapeDriverHtml(message)}</span>`;
    el.classList.remove('hidden');
  }
}

function getOrderBusyInfo(kind, ...rawCandidates) {
  if (orderBusyEntries.size === 0) return null;
  const prefix = kind === 'booking' ? 'bk:' : 'ord:';
  const normList = rawCandidates.map(normalizeDeleteKey).filter(Boolean);
  if (normList.length === 0) return null;
  for (const entry of orderBusyEntries.values()) {
    if (entry.prefix !== prefix) continue;
    const hit = normList.some(c =>
      entry.keys.includes(c) || (entry.displayId && normalizeDeleteKey(entry.displayId) === c)
    );
    if (hit) return entry;
  }
  return null;
}

function beginOrderBusy(kind, rawKeys, displayId, action, shortLabel, detailText) {
  const prefix = kind === 'booking' ? 'bk:' : 'ord:';
  const cleanKeys = Array.from(new Set((Array.isArray(rawKeys) ? rawKeys : [rawKeys]).map(normalizeDeleteKey).filter(Boolean)));
  const cleanDisplay = String(displayId || cleanKeys[0] || '').trim().replace(/^#/, '');
  if (!cleanKeys.length && !cleanDisplay) return '';
  if (cleanKeys.some(k => deletingOrderKeys.has(`${prefix}${k}`))) return '';
  if (cleanDisplay && deletingOrderKeys.has(`${prefix}${normalizeDeleteKey(cleanDisplay)}`)) return '';
  if (getOrderBusyInfo(kind, ...cleanKeys, cleanDisplay)) return '';
  const entryKey = `${prefix}${cleanKeys[0] || normalizeDeleteKey(cleanDisplay)}`;
  orderBusyEntries.set(entryKey, {
    kind,
    prefix,
    keys: cleanKeys,
    displayId: cleanDisplay,
    action: String(action || 'processing'),
    shortLabel: String(shortLabel || '處理中…'),
    detail: String(detailText || `訂單 #${cleanDisplay} 處理中…`)
  });
  renderTopStatusToast();
  return entryKey;
}

function endOrderBusy(entryKey) {
  if (!entryKey) return;
  if (orderBusyEntries.delete(entryKey)) {
    renderTopStatusToast();
  }
}

function setGlobalBusy(key, label) {
  if (!key) return;
  if (label) {
    globalBusyEntries.set(key, { label: String(label) });
  } else {
    globalBusyEntries.delete(key);
  }
  renderTopStatusToast();
}

function showSuccessToast(message, durationMs = 2400) {
  if (!message || !document.body) return;
  if (deletingOrderEntries.size > 0 || orderBusyEntries.size > 0 || globalBusyEntries.size > 0) return;
  ensureLoadingUiStyles();
  const toast = ensureCancelledAlertToastEl();
  if (!toast) return;
  if (cancelledOrderToastTimer) {
    clearTimeout(cancelledOrderToastTimer);
    cancelledOrderToastTimer = null;
  }
  if (successToastTimer) clearTimeout(successToastTimer);
  toast.dataset.mode = 'success';
  toast.style.background = '#065F46';
  toast.style.borderColor = '#34D399';
  toast.style.cursor = 'pointer';
  toast.onclick = function() {
    if (successToastTimer) { clearTimeout(successToastTimer); successToastTimer = null; }
    toast.dataset.mode = '';
    renderTopStatusToast();
  };
  toast.innerHTML = `<i class="fa-solid fa-circle-check" style="color:#6EE7B7; font-size:1.1rem;"></i><span>${escapeDriverHtml(message)}</span>`;
  toast.style.display = 'flex';
  successToastTimer = setTimeout(() => {
    successToastTimer = null;
    if (toast && toast.dataset.mode === 'success') {
      toast.dataset.mode = '';
      renderTopStatusToast();
    }
  }, durationMs);
}

function renderTopStatusToast() {
  ensureLoadingUiStyles();
  const hasAnyBusy = deletingOrderEntries.size > 0 || orderBusyEntries.size > 0 || globalBusyEntries.size > 0;
  const toast = document.getElementById('cancelled-order-alert-toast') || (hasAnyBusy ? ensureCancelledAlertToastEl() : null);
  if (!toast) return;

  if (hasAnyBusy && successToastTimer) {
    clearTimeout(successToastTimer);
    successToastTimer = null;
  }

  if (deletingOrderEntries.size > 0) {
    const deletingIds = Array.from(deletingOrderEntries.values())
      .map(e => e.displayId)
      .filter(Boolean);
    const label = deletingIds.length > 0
      ? `訂單 ${deletingIds.map(id => `#${id}`).join('、')} 刪除中…`
      : '訂單刪除中…';
    if (cancelledOrderToastTimer) {
      clearTimeout(cancelledOrderToastTimer);
      cancelledOrderToastTimer = null;
    }
    toast.dataset.mode = 'deleting';
    toast.style.background = '#92400E';
    toast.style.borderColor = '#FDE047';
    toast.style.cursor = 'default';
    toast.onclick = null;
    toast.innerHTML = `<i class="fa-solid fa-spinner fa-spin" style="color:#FDE047; font-size:1.1rem;"></i><span>${escapeDriverHtml(label)}</span>`;
    toast.style.display = 'flex';
    return;
  }

  if (orderBusyEntries.size > 0) {
    const list = Array.from(orderBusyEntries.values());
    const label = list.length === 1
      ? list[0].detail
      : `${list.length} 筆訂單處理中（${list.slice(0, 2).map(e => `#${e.displayId} ${e.shortLabel}`).join('、')}）`;
    if (cancelledOrderToastTimer) {
      clearTimeout(cancelledOrderToastTimer);
      cancelledOrderToastTimer = null;
    }
    toast.dataset.mode = 'busy';
    toast.style.background = '#1E3A8A';
    toast.style.borderColor = '#60A5FA';
    toast.style.cursor = 'default';
    toast.onclick = null;
    toast.innerHTML = `<i class="fa-solid fa-spinner fa-spin" style="color:#FDE047; font-size:1.1rem;"></i><span>${escapeDriverHtml(label)}</span>`;
    toast.style.display = 'flex';
    return;
  }

  if (globalBusyEntries.size > 0) {
    const list = Array.from(globalBusyEntries.values());
    const latest = list[list.length - 1];
    if (cancelledOrderToastTimer) {
      clearTimeout(cancelledOrderToastTimer);
      cancelledOrderToastTimer = null;
    }
    toast.dataset.mode = 'busy';
    toast.style.background = '#1E3A8A';
    toast.style.borderColor = '#60A5FA';
    toast.style.cursor = 'default';
    toast.onclick = null;
    toast.innerHTML = `<i class="fa-solid fa-spinner fa-spin" style="color:#FDE047; font-size:1.1rem;"></i><span>${escapeDriverHtml(latest.label)}</span>`;
    toast.style.display = 'flex';
    return;
  }

  if (toast.dataset.mode === 'cancelled' || toast.dataset.mode === 'success') return;
  toast.style.display = 'none';
  toast.dataset.mode = '';
}

function updateDeletingOrderToast() {
  renderTopStatusToast();
}

function showCancelledOrderAlertToast(bookingIds) {
  const ids = Array.isArray(bookingIds) ? bookingIds.filter(Boolean) : [];
  if (ids.length === 0 || !document.body) return;
  const msg = ids.map(id => `訂單#${id}已取消`).join('、');
  const toast = ensureCancelledAlertToastEl();
  if (!toast) return;

  toast.dataset.mode = 'cancelled';
  toast.style.background = '#B91C1C';
  toast.style.borderColor = '#FCA5A5';
  toast.style.cursor = 'pointer';
  toast.onclick = function() {
    toast.style.display = 'none';
    toast.dataset.mode = '';
    if (cancelledOrderToastTimer) {
      clearTimeout(cancelledOrderToastTimer);
      cancelledOrderToastTimer = null;
    }
    if (currentUser && currentTab !== 'completed') {
      switchTab('completed');
    }
  };
  toast.innerHTML = `<i class="fa-solid fa-circle-xmark" style="color:#FDE047; font-size:1.15rem;"></i><span>${escapeDriverHtml(msg)}</span>`;
  toast.style.display = 'flex';
  if (cancelledOrderToastTimer) clearTimeout(cancelledOrderToastTimer);
  cancelledOrderToastTimer = setTimeout(() => {
    if (toast && toast.dataset.mode === 'cancelled') {
      if (deletingOrderEntries.size > 0 || orderBusyEntries.size > 0 || globalBusyEntries.size > 0) {
        renderTopStatusToast();
      } else {
        toast.style.display = 'none';
        toast.dataset.mode = '';
      }
    }
    cancelledOrderToastTimer = null;
  }, 8500);
}

function notifySelfOrderCancelled(displayId) {
  const cleanId = String(displayId || '').trim().replace(/^#/, '');
  if (!cleanId) return;
  showCancelledOrderAlertToast([cleanId]);
  const suppressBackgroundWebAudioInNativeApk = isNativeAndroidApp() && document.visibilityState !== 'visible';
  if (!suppressBackgroundWebAudioInNativeApk) {
    playAlertEventsQueue([{ category: 'cancelled', voiceType: 'order_cancelled', targetTab: 'completed' }], false);
    triggerNewOrderAlert();
  }
}

function detectCancelledInProgressOrders(curOrders, curBookings, instantOnly = false) {
  const isAdmin = isCurrentUserAdmin();
  const nextMap = new Map();

  if (instantOnly) {
    knownInProgressMap.forEach((val, key) => {
      if (key.startsWith('bk:')) nextMap.set(key, val);
    });
  }

  (Array.isArray(curOrders) ? curOrders : []).forEach(o => {
    if (!o || !isInstantOrderActiveInProgress(o)) return;
    if (!isAdmin && !isOrderAssignedToCurrentUser(o)) return;
    const key = getOrderUniqueKey(o);
    if (key) {
      nextMap.set(`ord:${key}`, String(o.bookingId || o.booking_id || key).replace(/^#/, ''));
    }
  });

  if (!instantOnly) {
    (Array.isArray(curBookings) ? curBookings : []).forEach(bk => {
      if (!bk) return;
      const st = String(bk.dispatchStatus || '').toLowerCase();
      if (st === 'completed' || st === 'cancelled' || st === 'canceled') return;
      const inProg = isAdmin ? isBookingInProgress(bk) : isBookingAssignedToCurrentUser(bk);
      if (!inProg) return;
      const key = getBookingIdentityKey(bk);
      if (key) {
        nextMap.set(`bk:${key}`, String(bk.bookingId || key).replace(/^#/, ''));
      }
    });
  }

  if (!hasInitializedInProgressTracker) {
    if (!instantOnly) {
      knownInProgressMap = nextMap;
      hasInitializedInProgressTracker = true;
    }
    return [];
  }

  const cancelledIds = [];
  const ordersList = Array.isArray(curOrders) ? curOrders : [];
  const bookingsList = Array.isArray(curBookings) ? curBookings : [];

  knownInProgressMap.forEach((displayId, mapKey) => {
    if (instantOnly && mapKey.startsWith('bk:')) return;
    if (nextMap.has(mapKey)) return;

    const rawKey = mapKey.replace(/^(?:ord|bk):/, '');
    if (isSelfCancellingOrRecentlyCancelled(displayId, rawKey)) {
      return;
    }

    if (mapKey.startsWith('bk:')) {
      const matchedInBookings = bookingsList.find(bk => {
        const bKey = getBookingIdentityKey(bk);
        const bBid = String(bk?.bookingId || '').replace(/^#/, '');
        return bKey === rawKey || (displayId && bBid === displayId);
      });
      if (matchedInBookings) {
        const bkSt = String(matchedInBookings.dispatchStatus || matchedInBookings.status || '').trim().toLowerCase();
        if (bkSt === 'cancelled' || bkSt === 'canceled' || bkSt === 'cancelled_by_customer') {
          cancelledIds.push(displayId);
        }
        return;
      }
    }

    const matchedInOrders = ordersList.find(o => {
      const oKey = getOrderUniqueKey(o);
      const oBid = String(o?.bookingId || o?.booking_id || '').replace(/^#/, '');
      return oKey === rawKey || oBid === displayId;
    });

    if (matchedInOrders) {
      if (isOrderCancelled(matchedInOrders)) {
        const cancelBy = String(matchedInOrders.cancelledBy || matchedInOrders.cancelled_by || '').trim();
        if (cancelBy !== '即時單轉預約單') {
          cancelledIds.push(displayId);
        }
      }
    } else if (isAdmin && mapKey.startsWith('bk:') && !bookingsError) {
      cancelledIds.push(displayId);
    }
  });

  knownInProgressMap = nextMap;
  return Array.from(new Set(cancelledIds));
}

function triggerNewOrderAlert() {
  if (navigator.vibrate) {
    navigator.vibrate([200, 100, 200]);
  }
}

function handleNewOrderAlerts(allOrders) {
  const openList = (Array.isArray(allOrders) ? allOrders : []).filter(o => {
    if (!o || isOrderCancelled(o)) return false;
    const st = String(o.status || '').trim().toLowerCase();
    return st === 'open' || st === 'pending';
  });
  const currentIds = new Set(openList.map(getOpenOrderAlertKey).filter(Boolean));

  if (isFirstOrderLoad) {
    knownOrderIds = currentIds;
    isFirstOrderLoad = false;
    return 0;
  }

  const newlyArrived = openList.filter(o => {
    const oid = getOpenOrderAlertKey(o);
    return oid && !knownOrderIds.has(oid);
  });

  knownOrderIds = currentIds;
  return newlyArrived.length;
}

const BOOKING_REMINDER30_FIRST_REPEAT_MS = 10 * 60 * 1000;
const BOOKING_REMINDER30_REPEAT_MS = 5 * 60 * 1000;

function getBookingReminderRepeatIntervalMs(prevCount) {
  return Number(prevCount || 0) <= 1 ? BOOKING_REMINDER30_FIRST_REPEAT_MS : BOOKING_REMINDER30_REPEAT_MS;
}

function clearAdminUnshippedReminderLocal(...keys) {
  const remMap = readUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY);
  let dirty = false;
  keys.forEach(rawKey => {
    const k = String(rawKey || '').trim();
    if (k && Object.prototype.hasOwnProperty.call(remMap, k)) {
      delete remMap[k];
      dirty = true;
    }
  });
  if (dirty) writeUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY, remMap);
}

function checkUpcomingBookingReminders30(allBookings) {
  if (!isCurrentUserAdmin()) return { count: 0, hasRepeat: false, hasAirportAtGate: false, targetTab: '' };
  const list = Array.isArray(allBookings) ? allBookings : [];
  if (!list.length) return { count: 0, hasRepeat: false, hasAirportAtGate: false, targetTab: '' };
  const nowMs = Date.now();
  const isPageVisible = document.visibilityState === 'visible';
  const remMap = readUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY);
  let triggered = 0;
  let hasRepeat = false;
  let hasAirportAtGate = false;
  let airportAlertMode = '';
  let targetTab = '';
  let dirty = false;

  for (const bk of list) {
    if (!bk) continue;
    const key = getBookingIdentityKey(bk);
    if (!key) continue;

    if (!isBookingDueUnshippedForAdmin(bk, nowMs)) {
      const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
      const isShipped = st === 'shipped' || bk.shipped === true || Boolean(bk.shippedAt || bk.shipped_at || bk.shippedByName || bk.shipped_by);
      if (isBookingAssignedToExternalDriver(bk) || isShipped || st === 'completed' || st === 'cancelled' || st === 'canceled') {
        if (Object.prototype.hasOwnProperty.call(remMap, key)) {
          delete remMap[key];
          dirty = true;
        }
      }
      continue;
    }

    const prevEntry = remMap[key];
    const lastMs = typeof prevEntry === 'number'
      ? prevEntry
      : Number(prevEntry?.lastMs || 0);
    const prevCount = typeof prevEntry === 'number'
      ? 1
      : Number(prevEntry?.count || 0);
    let alertAtMs = typeof prevEntry === 'number'
      ? prevEntry
      : Number(prevEntry?.alertAtMs || prevEntry?.lastMs || 0);
    let seenAtMs = typeof prevEntry === 'number'
      ? 0
      : Number(prevEntry?.seenAtMs || 0);

    const bkBucket = isBookingInProgress(bk) ? 'claimed' : 'bookings';
    const repeatIntervalMs = getBookingReminderRepeatIntervalMs(prevCount);
    const isDueForBadge = !alertAtMs || (nowMs - alertAtMs >= repeatIntervalMs);
    const isDueForSound = isPageVisible && (!lastMs || (nowMs - lastMs >= repeatIntervalMs));

    if (isDueForBadge) {
      alertAtMs = nowMs;
      // 如果管理員目前正睇緊該分頁，就唔強行加返紅點；喺其他分頁（例如即時單）則亮起紅點
      if (currentTab === bkBucket && isPageVisible) {
        seenAtMs = nowMs;
      }
      dirty = true;
    }

    if (isDueForSound) {
      const nextCount = prevCount + 1;
      remMap[key] = {
        lastMs: nowMs,
        count: nextCount,
        alertAtMs: alertAtMs || nowMs,
        seenAtMs: (currentTab === bkBucket) ? nowMs : seenAtMs
      };
      dirty = true;
      triggered += 1;
      if (prevCount >= 1) hasRepeat = true;
      if (isAirportFlightBookingClient(bk)) {
        hasAirportAtGate = true;
        if (!airportAlertMode) airportAlertMode = getAirportFlightAlertModeClient(bk, nowMs) || 'at_gate';
      }
      if (!targetTab) targetTab = bkBucket;
    } else if (isDueForBadge) {
      remMap[key] = {
        lastMs,
        count: prevCount,
        alertAtMs,
        seenAtMs
      };
    }
  }

  Object.keys(remMap).forEach(k => {
    const entry = remMap[k];
    const ts = typeof entry === 'number' ? entry : Math.max(Number(entry?.lastMs || 0), Number(entry?.alertAtMs || 0));
    if (ts > 0 && nowMs - ts > SEVEN_DAYS_MS) {
      delete remMap[k];
      dirty = true;
    }
  });
  if (dirty) writeUserScopedStorageJsonMap(BOOKING_REMINDER30_STORAGE_KEY, remMap);
  return { count: triggered, hasRepeat, hasAirportAtGate, airportAlertMode, targetTab: targetTab || 'bookings' };
}

function checkDriverBookingContactReminders(allBookings) {
  if (!currentUser || isCurrentUserAdmin()) return { count: 0, hasRepeat: false, hasAirportAtGate: false, targetTab: '' };
  const list = Array.isArray(allBookings) ? allBookings : [];
  if (!list.length) return { count: 0, hasRepeat: false, hasAirportAtGate: false, targetTab: '' };
  const nowMs = Date.now();
  const isPageVisible = document.visibilityState === 'visible';
  const remMap = readUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY);
  let triggered = 0;
  let hasRepeat = false;
  let hasAirportAtGate = false;
  let airportAlertMode = '';
  let dirty = false;

  for (const bk of list) {
    if (!bk) continue;
    const key = getBookingIdentityKey(bk);
    if (!key) continue;

    if (!isBookingDueUncontactedForDriver(bk, nowMs)) {
      const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
      const isFinished = st === 'completed' || st === 'cancelled' || st === 'canceled' || bk.isCompleted === true || Boolean(bk.completedAtIso);
      if (!isBookingAssignedToCurrentUser(bk) || isFinished || isBookingDriverContacted(bk)) {
        if (Object.prototype.hasOwnProperty.call(remMap, key)) {
          delete remMap[key];
          dirty = true;
        }
      }
      continue;
    }

    const prevEntry = remMap[key];
    const lastMs = typeof prevEntry === 'number'
      ? prevEntry
      : Number(prevEntry?.lastMs || 0);
    const prevCount = typeof prevEntry === 'number'
      ? 1
      : Number(prevEntry?.count || 0);
    let alertAtMs = typeof prevEntry === 'number'
      ? prevEntry
      : Number(prevEntry?.alertAtMs || prevEntry?.lastMs || 0);
    let seenAtMs = typeof prevEntry === 'number'
      ? 0
      : Number(prevEntry?.seenAtMs || 0);

    const repeatIntervalMs = getBookingReminderRepeatIntervalMs(prevCount);
    const isDueForBadge = !alertAtMs || (nowMs - alertAtMs >= repeatIntervalMs);
    const isDueForSound = isPageVisible && (!lastMs || (nowMs - lastMs >= repeatIntervalMs));

    if (isDueForBadge) {
      alertAtMs = nowMs;
      if (currentTab === 'bookings' && isPageVisible) {
        seenAtMs = nowMs;
      }
      dirty = true;
    }

    if (isDueForSound) {
      const nextCount = prevCount + 1;
      remMap[key] = {
        lastMs: nowMs,
        count: nextCount,
        alertAtMs: alertAtMs || nowMs,
        seenAtMs: (currentTab === 'bookings') ? nowMs : seenAtMs
      };
      dirty = true;
      triggered += 1;
      if (prevCount >= 1) hasRepeat = true;
      if (isAirportFlightBookingClient(bk)) {
        hasAirportAtGate = true;
        if (!airportAlertMode) airportAlertMode = getAirportFlightAlertModeClient(bk, nowMs) || 'at_gate';
      }
    } else if (isDueForBadge) {
      remMap[key] = {
        lastMs,
        count: prevCount,
        alertAtMs,
        seenAtMs
      };
    }
  }

  Object.keys(remMap).forEach(k => {
    const entry = remMap[k];
    const ts = typeof entry === 'number' ? entry : Math.max(Number(entry?.lastMs || 0), Number(entry?.alertAtMs || 0));
    if (ts > 0 && nowMs - ts > SEVEN_DAYS_MS) {
      delete remMap[k];
      dirty = true;
    }
  });
  if (dirty) writeUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY, remMap);
  return { count: triggered, hasRepeat, hasAirportAtGate, airportAlertMode, targetTab: 'bookings' };
}

function clearDriverBookingContactReminderLocal(...keys) {
  const remMap = readUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY);
  let dirty = false;
  keys.forEach(rawKey => {
    const k = String(rawKey || '').trim();
    if (k && Object.prototype.hasOwnProperty.call(remMap, k)) {
      delete remMap[k];
      dirty = true;
    }
  });
  if (dirty) writeUserScopedStorageJsonMap(DRIVER_CONTACT_REM_STORAGE_KEY, remMap);
}

function handleNewBookingAlerts(allBookings) {
  if (bookingsError) return 0;
  const admin = isCurrentUserAdmin();
  const alertList = (Array.isArray(allBookings) ? allBookings : []).filter(bk => {
    if (!bk) return false;
    const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
    if (st === 'completed' || st === 'cancelled' || st === 'canceled') return false;
    return admin
      ? !isBookingInProgress(bk)
      : (isBookingRelevantToCurrentDriver(bk) && !isBookingDriverContacted(bk));
  });
  const currentIds = new Set(alertList.map(getBookingBucketAlertKey).filter(Boolean));

  if (isFirstBookingLoad) {
    knownBookingIds = currentIds;
    isFirstBookingLoad = false;
    return 0;
  }

  const newlyArrived = alertList.filter(bk => {
    const key = getBookingBucketAlertKey(bk);
    return key && !knownBookingIds.has(key);
  });

  knownBookingIds = currentIds;
  return newlyArrived.length;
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
  ensureLargeFontLayoutStyles();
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
  const phoneInput = document.getElementById('login-phone');
  const pwInput = document.getElementById('login-password');
  const submitBtn = document.getElementById('login-submit-btn');
  const errEl = document.getElementById('login-error-msg');
  isLoggingIn = true;
  setLoginError('');
  if (phoneInput) phoneInput.disabled = true;
  if (pwInput) pwInput.disabled = true;
  if (submitBtn) {
    submitBtn.dataset.origHtml = submitBtn.dataset.origHtml || submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 登入驗證中…';
  }
  // 獨立提示元件，絕不寫入 #login-error-msg 以免觸發 driver.html 鎖定檢查
  setInlineLoadingHint('login-loading-hint', submitBtn, '正在連線核對帳號，請稍候…');
  setGlobalBusy('login', '登入驗證中…');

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
    if (typeof data.allowTestToProd === 'boolean') serverAllowTestToProd = data.allowTestToProd;
    if (data.realtimeConfig && data.realtimeConfig.url && data.realtimeConfig.anonKey) {
      realtimeConfigCache = data.realtimeConfig;
    }
    syncAvailableDriversFromData(data);
    try {
      localStorage.setItem('taxi_pwa_user', JSON.stringify(currentUser));
      sessionStorage.setItem('taxi_pwa_user', JSON.stringify(currentUser));
    } catch (e) {}
    if (pwInput) pwInput.value = '';
    isFirstOrderLoad = true;
    knownOrderIds = new Set();
    isFirstBookingLoad = true;
    knownBookingIds = new Set();
    knownInProgressMap = new Map();
    hasInitializedInProgressTracker = false;
    setGlobalBusy('login', '');
    hasLoadedOrdersOnce = false;
    isInitialDashboardLoading = true;
    setGlobalBusy('initial_load', '已登入，正在載入訂單…');
    enterDashboard();
  } catch (e) {
    setLoginError('連線後端失敗，請檢查 Netlify Function 部署狀態');
  } finally {
    isLoggingIn = false;
    setGlobalBusy('login', '');
    setInlineLoadingHint('login-loading-hint', submitBtn, '');
    const isUiLocked = Boolean(errEl && /已鎖定/.test(errEl.textContent || ''));
    if (phoneInput && !isUiLocked) phoneInput.disabled = false;
    if (pwInput && !isUiLocked) pwInput.disabled = false;
    if (submitBtn && !isUiLocked) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = submitBtn.dataset.origHtml || '登入系統';
    }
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
  closeChangePinModal();
  syncAdminSoundSettingsVisibility();
  syncChangePinSettingsVisibility();
  setLoginError('');
  const pwInput = document.getElementById('login-password');
  if (pwInput) pwInput.value = '';
  isFirstOrderLoad = true;
  knownOrderIds = new Set();
  isFirstBookingLoad = true;
  knownBookingIds = new Set();
  knownInProgressMap = new Map();
  hasInitializedInProgressTracker = false;
  deletingOrderKeys.clear();
  deletingOrderEntries.clear();
  orderBusyEntries.clear();
  globalBusyEntries.clear();
  hasLoadedOrdersOnce = false;
  isInitialDashboardLoading = false;
  isRefreshingDispatchDrivers = false;
  if (successToastTimer) {
    clearTimeout(successToastTimer);
    successToastTimer = null;
  }
  recentlySelfCancelledMap.clear();
  renderTopStatusToast();
  const loginErrReset = document.getElementById('login-error-msg');
  const isLoginLocked = Boolean(loginErrReset && /已鎖定/.test(loginErrReset.textContent || ''));
  if (!isLoginLocked) {
    const lp = document.getElementById('login-phone');
    const lw = document.getElementById('login-password');
    const lb = document.getElementById('login-submit-btn');
    if (lp) lp.disabled = false;
    if (lw) lw.disabled = false;
    if (lb) {
      lb.disabled = false;
      lb.innerHTML = lb.dataset.origHtml || '登入系統';
    }
  }
  setInlineLoadingHint('login-loading-hint', document.getElementById('login-submit-btn'), '');
  clearAllBadgeElements();
  try {
    localStorage.removeItem('taxi_pwa_user');
    sessionStorage.removeItem('taxi_pwa_user');
  } catch (e) {}
  disconnectSupabaseRealtime();
  if (pollTimer) clearInterval(pollTimer);
  document.getElementById('login-section').classList.remove('hidden');
  document.getElementById('dashboard-section').classList.add('hidden');
  document.getElementById('logout-btn').classList.add('hidden');
  document.getElementById('header-role-badge').classList.add('hidden');
}

function getCurrentUserCarText() {
  const direct = String(currentUser?.car || currentUser?.carType || currentUser?.car_type || '').trim();
  if (direct) return direct;
  const myId = String(currentUser?.id || '').trim().toLowerCase();
  const myCode = String(currentUser?.loginCode || '').trim().toLowerCase();
  const matched = (Array.isArray(availableDrivers) ? availableDrivers : []).find(d =>
    (myId && String(d.id || '').trim().toLowerCase() === myId) ||
    (myCode && String(d.loginCode || '').trim().toLowerCase() === myCode)
  );
  return matched ? String(matched.carType || '').trim() : '';
}

function renderCurrentUserGreeting() {
  if (!currentUser) return;
  const nameEl = document.getElementById('current-user-name');
  const plateEl = document.getElementById('current-user-plate');
  if (nameEl) nameEl.innerText = currentUser.name || '-';
  if (plateEl) {
    const plate = String(currentUser.plate || '').trim();
    const car = getCurrentUserCarText();
    const parts = [];
    if (plate) parts.push(`(${plate})`);
    if (car) parts.push(car);
    plateEl.innerText = parts.join(' ');
  }
}

const ORDERS_CACHE_PREFIX = 'taxi_dispatch_cache_v1_';

function saveOrdersCacheForCurrentUser() {
  if (!currentUser || !currentUser.id) return;
  try {
    const payload = {
      savedAt: Date.now(),
      orders: Array.isArray(orders) ? orders.slice(0, 80) : [],
      bookings: Array.isArray(bookings) ? bookings.slice(0, 80) : []
    };
    localStorage.setItem(ORDERS_CACHE_PREFIX + String(currentUser.id), JSON.stringify(payload));
  } catch (e) {}
}

function hydrateOrdersCacheForCurrentUser() {
  if (!currentUser || !currentUser.id) return false;
  try {
    const raw = localStorage.getItem(ORDERS_CACHE_PREFIX + String(currentUser.id));
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.savedAt || (Date.now() - Number(parsed.savedAt)) > 6 * 60 * 60 * 1000) {
      return false;
    }
    if (Array.isArray(parsed.orders)) orders = parsed.orders;
    if (Array.isArray(parsed.bookings)) bookings = parsed.bookings;
    return (orders.length > 0 || bookings.length > 0);
  } catch (e) {
    return false;
  }
}

function enterDashboard() {
  if (!currentUser) return;
  document.getElementById('login-section').classList.add('hidden');
  document.getElementById('dashboard-section').classList.remove('hidden');
  document.getElementById('logout-btn').classList.remove('hidden');

  const badge = document.getElementById('header-role-badge');
  badge.classList.add('hidden');

  const weeklyTopBtn = document.getElementById('weekly-top-btn');
  const internalOrderTopBtn = document.getElementById('internal-order-top-btn');
  const bookingsTabBtn = document.getElementById('tab-bookings');
  if (isCurrentUserAdmin()) {
    weeklyTopBtn.classList.remove('hidden');
    if (internalOrderTopBtn) internalOrderTopBtn.classList.remove('hidden');
    if (bookingsTabBtn) bookingsTabBtn.classList.remove('hidden');
  } else {
    weeklyTopBtn.classList.add('hidden');
    if (internalOrderTopBtn) internalOrderTopBtn.classList.add('hidden');
    if (bookingsTabBtn) bookingsTabBtn.classList.add('hidden');
    if (currentTab === 'weekly' || currentTab === 'bookings' || currentTab === 'internal_order') currentTab = 'claimed';
  }
  renameCompletedTabToRecords();
  syncDriverAdminButtonVisibility();
  syncAdminSoundSettingsVisibility();
  syncChangePinSettingsVisibility();

  renderCurrentUserGreeting();

  if (!initialTabApplied) {
    initialTabApplied = true;
    const urlTab = new URLSearchParams(location.search).get('tab');
    if (urlTab === 'bookings' || urlTab === 'open' || urlTab === 'claimed' || urlTab === 'completed') {
      currentTab = urlTab;
    }
  }
  const hydratedFromCache = !hasLoadedOrdersOnce && hydrateOrdersCacheForCurrentUser();
  if (!hasLoadedOrdersOnce && !hydratedFromCache) {
    isInitialDashboardLoading = true;
    setGlobalBusy('initial_load', '正在載入訂單資料…');
  }
  switchTab(currentTab);
  updateAdminStatusBadges();
  syncPushSubscriptionForCurrentUser(false);
  if (isNativeAndroidApp() && !hasAutoCheckedAppUpdate) {
    hasAutoCheckedAppUpdate = true;
    ensureNativeAppUpdateUI();
    setTimeout(() => checkNativeAppUpdate(false), 2500);
  }
  // 兩段式秒開：先極速拉即時單（約 0.3 秒），同時背景拉完整預約單及司機名單
  refreshInstantOrdersOnly();
  refreshOrders();
  resetOrderPollTimer();
  ensureSupabaseRealtimeConnected(realtimeConfigCache);
}

function switchTab(tab) {
  const adminOk = isCurrentUserAdmin();
  if (!adminOk && (tab === 'weekly' || tab === 'bookings' || tab === 'internal_order')) {
    tab = 'claimed';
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
  const ioTopBtn = document.getElementById('internal-order-top-btn');
  if (ioTopBtn) ioTopBtn.classList.toggle('active', tab === 'internal_order');
  document.getElementById('weekly-stats-section').classList.toggle('hidden', tab !== 'weekly');
  const ioSection = document.getElementById('internal-order-section');
  if (ioSection) ioSection.classList.toggle('hidden', tab !== 'internal_order');
  const ordersListEl = document.getElementById('orders-list');
  if (ordersListEl) ordersListEl.classList.toggle('hidden', tab === 'internal_order');
  if (tab === 'internal_order') {
    initInternalOrderFormDefaults();
  }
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
    ensureWeeklyBookingsFilterBtn();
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

async function refreshInstantOrdersOnly() {
  if (!currentUser || isRefreshingInstantOnly) return;
  isRefreshingInstantOnly = true;
  try {
    const url = `${DISPATCH_API_URL}?userId=${encodeURIComponent(currentUser.id)}&scope=instant&includeDrivers=0&_t=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store' });
    const data = await res.json();
    if (res.ok && data.success && Array.isArray(data.orders)) {
      const wasFirstOrders = isFirstOrderLoad;
      lastNewlyModifiedOrdersCount = 0;
      const incomingKeys = new Set(data.orders.map(o => getOrderUniqueKey(o)).filter(Boolean));
      const preservedCalendarOrders = (Array.isArray(orders) ? orders : []).filter(o =>
        o && (o.isBookingOrder || o.orderType === 'booking') && !incomingKeys.has(getOrderUniqueKey(o))
      );
      const mergedList = [...data.orders, ...preservedCalendarOrders].sort((a, b) => {
        const aMs = Date.parse(a.eventAtIso || a.createdAtIso || '') || 0;
        const bMs = Date.parse(b.eventAtIso || b.createdAtIso || '') || 0;
        return bMs - aMs;
      });
      const preservedInstant = preserveDeletingItemsAfterFetch(mergedList, null);
      orders = processInstantOrdersModifications(preservedInstant.orders);
      const newInstantCount = handleNewOrderAlerts(orders);
      const liveModifiedCount = !wasFirstOrders ? lastNewlyModifiedOrdersCount : 0;
      const cancelledInProgIds = !wasFirstOrders ? detectCancelledInProgressOrders(orders, bookings, true) : [];
      const alertEvents = [];
      if (cancelledInProgIds.length > 0) {
        showCancelledOrderAlertToast(cancelledInProgIds);
        alertEvents.push({ category: 'cancelled', voiceType: 'order_cancelled', targetTab: 'completed' });
      }
      if (newInstantCount > 0) {
        alertEvents.push({ category: 'instant', voiceType: 'instant' });
      }
      if (liveModifiedCount > 0) {
        alertEvents.push({ category: 'modified', voiceType: 'modified' });
      }
      const suppressBackgroundWebAudioInNativeApk = isNativeAndroidApp() && document.visibilityState !== 'visible';
      if (alertEvents.length > 0 && !suppressBackgroundWebAudioInNativeApk) {
        playAlertEventsQueue(alertEvents, false);
        triggerNewOrderAlert();
      }
      if (isInitialDashboardLoading) {
        isInitialDashboardLoading = false;
        setGlobalBusy('initial_load', '');
      }
      saveOrdersCacheForCurrentUser();
      renderOrders();
    }
  } catch (e) {
    console.warn('輕量刷新即時單失敗', e);
  } finally {
    isRefreshingInstantOnly = false;
    if (pendingInstantRealtimeRefresh && currentUser) {
      pendingInstantRealtimeRefresh = false;
      setTimeout(refreshInstantOrdersOnly, 80);
    }
  }
}

async function refreshOrders(options = {}) {
  if (!currentUser || isRefreshingOrders) return;
  isRefreshingOrders = true;
  try {
    const needDrivers = Boolean(
      options.forceDrivers ||
      !Array.isArray(availableDrivers) ||
      availableDrivers.length === 0 ||
      (Date.now() - lastDriversFetchedAtMs) >= DRIVERS_REFRESH_TTL_MS
    );
    const url = `${DISPATCH_API_URL}?userId=${encodeURIComponent(currentUser.id)}${needDrivers ? '' : '&includeDrivers=0'}&_t=${Date.now()}`;
    const res = await fetch(url, { cache: 'no-store' });
    const data = await res.json();
    if (res.ok && data.success) {
      if (typeof data.allowTestToProd === 'boolean') serverAllowTestToProd = data.allowTestToProd;
      if (data.realtimeConfig && data.realtimeConfig.url && data.realtimeConfig.anonKey) {
        ensureSupabaseRealtimeConnected(data.realtimeConfig);
      }
      syncAvailableDriversFromData(data);
      const wasFirstOrders = isFirstOrderLoad;
      const wasFirstBookings = isFirstBookingLoad;
      let newInstantCount = 0;
      let newBookingCount = 0;
      lastNewlyModifiedOrdersCount = 0;
      lastNewlyModifiedBookingsCount = 0;
      const rawIncomingOrders = Array.isArray(data.orders) ? data.orders : null;
      const rawIncomingBookings = Array.isArray(data.bookings)
        ? data.bookings.map(mergeBookingWithLocalMeta)
        : null;
      const preservedBoth = preserveDeletingItemsAfterFetch(
        rawIncomingOrders || orders,
        rawIncomingBookings
      );
      if (rawIncomingOrders) {
        orders = processInstantOrdersModifications(preservedBoth.orders);
        newInstantCount = handleNewOrderAlerts(orders);
      }
      if (rawIncomingBookings) {
        bookings = processBookingsCustomerModifications(preservedBoth.bookings || []);
        bookingsError = String(data.bookingsError || '');
        newBookingCount = handleNewBookingAlerts(bookings);
      } else {
        bookings = [];
        bookingsError = String(data.bookingsError || '');
      }
      const liveModifiedCount =
        (!wasFirstOrders ? lastNewlyModifiedOrdersCount : 0) +
        (!wasFirstBookings ? lastNewlyModifiedBookingsCount : 0);
      let newlyAssignedInstant = 0;
      let newlyAssignedBooking = 0;
      if (!isCurrentUserAdmin() && (!wasFirstOrders || !wasFirstBookings)) {
        const seenAssignedMap = readUserScopedStorageJsonMap('taxi_driver_seen_assigned_v1');
        let assignedDirty = false;
        (Array.isArray(orders) ? orders : []).forEach(o => {
          if (!o || !isInstantOrderActiveInProgress(o) || !isOrderAssignedToCurrentUser(o)) return;
          const stamp = `${getOrderUniqueKey(o)}@${String(o.claimedAtIso || o.claimedAt || '').trim()}`;
          if (stamp && !seenAssignedMap[stamp]) {
            seenAssignedMap[stamp] = Date.now();
            assignedDirty = true;
            if (!wasFirstOrders) newlyAssignedInstant += 1;
          }
        });
        (Array.isArray(bookings) ? bookings : []).forEach(bk => {
          if (!bk || !isBookingInProgress(bk) || !isBookingAssignedToCurrentUser(bk)) return;
          const stamp = `${getBookingIdentityKey(bk)}@${String(bk.assignedAtIso || bk.claimedAt || '').trim()}`;
          if (stamp && !seenAssignedMap[stamp]) {
            seenAssignedMap[stamp] = Date.now();
            assignedDirty = true;
            if (!wasFirstBookings) newlyAssignedBooking += 1;
          }
        });
        if (assignedDirty) writeUserScopedStorageJsonMap('taxi_driver_seen_assigned_v1', seenAssignedMap);
      }
      const upcomingRemInfo = checkUpcomingBookingReminders30(bookings);
      const upcomingRemCount = upcomingRemInfo.count || 0;
      const driverContactRemInfo = checkDriverBookingContactReminders(bookings);
      const driverContactRemCount = driverContactRemInfo.count || 0;
      const alertEvents = [];
      if (newlyAssignedInstant > 0) {
        alertEvents.push({ category: 'instant', voiceType: 'assigned_instant', targetTab: 'claimed' });
      } else if (newInstantCount > 0) {
        alertEvents.push({ category: 'instant', voiceType: 'instant' });
      }
      if (newlyAssignedBooking > 0) {
        alertEvents.push({ category: 'booking', voiceType: 'assigned_booking', targetTab: 'claimed' });
      } else if (newBookingCount > 0) {
        alertEvents.push({ category: 'booking', voiceType: 'booking' });
      }
      if (upcomingRemCount > 0) {
        const admAirVoice = upcomingRemInfo.airportAlertMode === 'landed'
          ? 'airport_landed'
          : (upcomingRemInfo.airportAlertMode === 'eta_fallback' ? 'airport_eta_fallback' : 'airport_at_gate');
        alertEvents.push({
          category: 'unshipped',
          voiceType: upcomingRemInfo.hasAirportAtGate
            ? admAirVoice
            : (upcomingRemInfo.hasRepeat ? 'reminder30_repeat' : 'reminder30'),
          targetTab: upcomingRemInfo.targetTab || 'bookings'
        });
      }
      if (driverContactRemCount > 0) {
        const drvAirVoice = driverContactRemInfo.airportAlertMode === 'landed'
          ? 'driver_airport_landed'
          : (driverContactRemInfo.airportAlertMode === 'eta_fallback' ? 'driver_airport_eta_fallback' : 'driver_airport_at_gate');
        alertEvents.push({
          category: 'driver_contact',
          voiceType: driverContactRemInfo.hasAirportAtGate ? drvAirVoice : 'driver_contact',
          targetTab: 'bookings'
        });
      }
      const cancelledInProgIds = detectCancelledInProgressOrders(orders, bookings, false);
      if (cancelledInProgIds.length > 0) {
        showCancelledOrderAlertToast(cancelledInProgIds);
        alertEvents.push({ category: 'cancelled', voiceType: 'order_cancelled', targetTab: 'completed' });
      }
      if (liveModifiedCount > 0) {
        alertEvents.push({ category: 'modified', voiceType: 'modified' });
      }
      if ((newlyAssignedInstant > 0 || newlyAssignedBooking > 0) && currentTab !== 'claimed') {
        switchTab('claimed');
      }
      const suppressBackgroundWebAudioInNativeApk = isNativeAndroidApp() && document.visibilityState !== 'visible';
      if (alertEvents.length > 0 && !suppressBackgroundWebAudioInNativeApk) {
        playAlertEventsQueue(alertEvents, false);
        triggerNewOrderAlert();
      }
      if (isInitialDashboardLoading) {
        isInitialDashboardLoading = false;
        setGlobalBusy('initial_load', '');
      }
      saveOrdersCacheForCurrentUser();
      renderOrders();
    }
  } catch (e) {
    console.error('讀取訂單失敗', e);
  } finally {
    const wasInitialLoad = isInitialDashboardLoading;
    isRefreshingOrders = false;
    if (wasInitialLoad || !hasLoadedOrdersOnce) {
      isInitialDashboardLoading = false;
      hasLoadedOrdersOnce = true;
      setGlobalBusy('initial_load', '');
      if (wasInitialLoad && currentUser) {
        renderOrders();
      }
    }
    if (pendingRealtimeRefresh && currentUser) {
      pendingRealtimeRefresh = false;
      setTimeout(refreshOrders, 80);
    } else if (pendingInstantRealtimeRefresh && currentUser) {
      pendingInstantRealtimeRefresh = false;
      setTimeout(refreshInstantOrdersOnly, 80);
    }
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
    /^(?:staff|worker|employee|dispatcher|admin|admin_order|工作人員|職員|落單員|客服|管理員)$/i.test(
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
    record.adminName,
    record.admin_name,
    record.placedByName,
    record.placed_by_name,
    record.bookedBy,
    record.booked_by,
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
        .replace(/^(?:由[：:\s-]+|(?:管理員|工作人員|職員|落單員|落單)[：:\s-]+)/i, '')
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

  const textFallback = [getOrderRawMessage(record), record.remarks, record.remark, record.note]
    .filter(Boolean)
    .join('\n');
  const match = textFallback.match(/(?:內部代落單|代落單|落單管理員|管理員落單)[：:\s]*([^\n\s，,。；;]+)/i);
  if (match && match[1]) {
    return match[1].trim();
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
    if (record?.isManualCalendarBooking) {
      const calCreator = String(record.calendarCreatorName || staffName || '').trim();
      subParts.push(calCreator ? `📅 日曆由 ${escapeDriverHtml(calCreator)} 新增` : '📅 日曆手動單');
    } else {
      subParts.push(staffName ? `由 ${escapeDriverHtml(staffName)} 落單` : '網站自助落單');
    }
    if (placedTimeStr) {
      subParts.push(escapeDriverHtml(placedTimeStr));
    }
  } else if (placedTimeStr) {
    subParts.push(`落單 ${escapeDriverHtml(placedTimeStr)}`);
  }

  let editLineHtml = '';
  if (isAdmin) {
    const rawHistory = Array.isArray(record?.editHistory)
      ? record.editHistory
      : (Array.isArray(record?.edit_history) ? record.edit_history : []);

    const historyItems = rawHistory.length > 0
      ? rawHistory
      : (() => {
          const editedBy = String(record?.lastEditedBy || record?.last_edited_by || '').trim();
          const editedAtRaw = record?.lastEditedAt || record?.last_edited_at || record?.lastEditedAtIso || '';
          return (editedBy || editedAtRaw) ? [{ by: editedBy, at: editedAtRaw }] : [];
        })();

    if (historyItems.length > 0) {
      editLineHtml = historyItems.map(item => {
        const editedBy = String(item?.by || '').trim();
        const editedAtRaw = item?.atDisplay || item?.at || '';
        const editedTimeStr = editedAtRaw ? formatAnyTimestamp(editedAtRaw) : '';
        if (!editedBy && !editedTimeStr) return '';
        const editPrefix = (!editedBy || editedBy === '自助修改')
          ? '自助修改'
          : `由 <strong>${escapeDriverHtml(editedBy)}</strong> 修改`;
        const editText = editedTimeStr ? `${editPrefix} ${escapeDriverHtml(editedTimeStr)}` : editPrefix;
        return `<div class="order-header-sub"><span class="order-time-meta">${editText}</span></div>`;
      }).filter(Boolean).join('');
    }
  }

  const placedLineHtml = subParts.length > 0
    ? `<div class="order-header-sub"><span class="order-time-meta">${subParts.join(' ')}</span></div>`
    : '';

  const subHtml = placedLineHtml + editLineHtml;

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
  const original = String(raw || '').trim();
  if (/^(?:行經)?隧道費\s*\$?\d*/i.test(original)) return '';
  let s = original
    .replace(/^(?:行經|經|隧道|行經隧道|途經隧道)[：:\s-]*/i, '')
    .replace(/^[（(]+|[）)]+$/g, '')
    .trim();
  if (!s) return '';
  if (/^(?:隧道費|行經隧道費|費\s*\$?\d+|無|沒有|冇|none|nil|na|n\/a)$/i.test(s)) return '';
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

  if (order.isFixedFare === true || order.isFixedFare === 'true' || /一口價|fixed\s*fare/i.test(fullText)) return '一口價';
  if (/八五\s*折|85\s*折|15%\s*discount|\b0\.85\b/i.test(fullText)) return '85折';
  if (/九\s*折|9\s*折|10%\s*discount|\b0\.9\b/i.test(fullText)) return '9折';
  if (/最低消費|最低|minimum\s*(?:charge|fare)/i.test(fullText)) return '最低消費';
  const plusMatch = fullText.match(/正價\s*\+\s*\$?\s*(\d+)/i);
  if (plusMatch && plusMatch[1]) return `正價+$${plusMatch[1]}`;
  if (/正價|standard\s*metered\s*fare/i.test(fullText)) return '正價';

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
    .replace(/^\[預約單[^\]]*\]\s*/i, '')
    .replace(/\s*\[(?:航班|埋閘)\s+[^\]]*\]/g, '')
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
  if (val === undefined || val === null || val === false) return true;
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
  const displayName = extractCustomerDisplayName(order);
  const contactPhones = getRecordContactPhones(order);
  const fallbackClean = cleanHkPhoneDigits(order.customerPhone ?? order.phone);
  const fallbackRaw = String(order.customerPhone ?? order.phone ?? '').trim();
  const phoneDisplays = contactPhones.length > 0
    ? contactPhones.map(p => p.display)
    : (fallbackClean ? [fallbackRaw || fallbackClean] : []);

  if (!displayName && phoneDisplays.length === 0) return '';

  const namePart = displayName ? escapeDriverHtml(displayName) : '';
  const phonePart = phoneDisplays.length > 0
    ? `<span class="customer-phone">${escapeDriverHtml(phoneDisplays.join(' / '))}</span>`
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
    .replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/u, '')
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
    .replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/u, '')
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

  const isBookingCard = Boolean(
    order.isBookingOrder ||
    order.orderType === 'booking' ||
    order.isManualCalendarBooking ||
    /^\[預約單\b/.test(String(order.remarks || '').trim())
  );

  const preLuggagesVal = order.luggages ?? order.luggageCount ?? order.luggage_count ?? order.luggage ?? '';
  const prePetRaw = order.hasPet ?? order.has_pet ?? order.pet;
  const preWheelchairRaw = order.hasWheelchair ?? order.has_wheelchair ?? order.wheelchair;
  const rawMessage = getOrderRawMessage(order);
  const rawMsgLinesForSpecial = rawMessage ? rawMessage.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
  const hasRealSpecialInMsg = rawMsgLinesForSpecial.some(line => {
    const kv = line.match(/^([^\u0000-\u001F:：]{1,28})[：:]\s*(.+)$/);
    if (!kv) return false;
    const ck = normalizeCanonicalFieldKey(kv[1].trim());
    const cv = kv[2].trim();
    if (ck === 'luggages') return !isMeaninglessValue(cv);
    if (ck === 'pet' || ck === 'wheelchair') {
      return cv === '✅' || (!isMeaninglessValue(cv) && !/^(?:false|0|否|no)$/i.test(cv));
    }
    return false;
  });
  const preHasSpecialFromObj = (
    !isMeaninglessValue(preLuggagesVal) ||
    prePetRaw === true || String(prePetRaw ?? '').trim() === '✅' ||
    (!isMeaninglessValue(prePetRaw) && !/^(?:false|0|否|no)$/i.test(String(prePetRaw ?? '').trim())) ||
    preWheelchairRaw === true || String(preWheelchairRaw ?? '').trim() === '✅' ||
    (!isMeaninglessValue(preWheelchairRaw) && !/^(?:false|0|否|no)$/i.test(String(preWheelchairRaw ?? '').trim())) ||
    hasRealSpecialInMsg
  );
  const isSinglePaxValue = (val) => {
    const s = String(val ?? '').trim();
    if (!s) return false;
    return /^(?:1(?:\s*(?:人|位|pax|person))?|一人|一位)$/i.test(s);
  };

  if (rawMessage) {
    const lines = rawMessage.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (/^(?:📍\s*(?:起點|Pickup)|🏁\s*(?:終點|Dropoff)|🛑\s*(?:中途站|Stop)?|中途站\s*\d*\s*[：:]|🚘\s*(?:預約車款|Vehicle)|💰\s*(?:一口價|Fixed Fare|預計車費總額|Estimated Total|收費模式：最低消費|Pricing: Minimum charge)|🔒\s*(?:如需修改或取消訂單|To modify or cancel)|💎\s*(?:收費模式|Pricing|八五折優惠|九折優惠|15%\s*Discount|10%\s*Discount)|📝\s*(?:備注|備註|Remarks)|👤\s*(?:聯絡人|Contact)|📞\s*(?:電話|Phone))/i.test(line)) {
        continue;
      }

      const kvMatch = line.match(/^([^\u0000-\u001F:：]{1,28})[：:]\s*(.+)$/);
      if (kvMatch) {
        const rawKey = kvMatch[1].trim();
        const rawVal = kvMatch[2].trim();
        const plainKey = rawKey.replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/u, '').trim();
        const canonicalKey = normalizeCanonicalFieldKey(rawKey);
        if (isBookingCard && (canonicalKey === 'date' || canonicalKey === 'time' || canonicalKey === 'flight')) {
          continue;
        }
        if (canonicalKey === 'passengers' && isSinglePaxValue(rawVal) && !preHasSpecialFromObj) {
          continue;
        }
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
  const hasPetOption = hasPetRaw === true || String(hasPetRaw ?? '').trim() === '✅' ||
    (!isMeaninglessValue(hasPetRaw) && !/^(?:false|0|否|no)$/i.test(String(hasPetRaw ?? '').trim()));
  const hasWheelchairOption = hasWheelchairRaw === true || String(hasWheelchairRaw ?? '').trim() === '✅' ||
    (!isMeaninglessValue(hasWheelchairRaw) && !/^(?:false|0|否|no)$/i.test(String(hasWheelchairRaw ?? '').trim()));
  const hasSpecialCargoOrOption = hasLuggageOption || hasPetOption || hasWheelchairOption;

  const paxDigits = String(passengersVal ?? '').replace(/[^0-9.]/g, '').trim();
  const paxNum = paxDigits !== '' ? Number(paxDigits) : NaN;
  const isDefaultSinglePassenger =
    paxNum === 1 ||
    /^(?:1(?:\s*(?:人|位|pax))?|一人|一位)$/i.test(String(passengersVal ?? '').trim());

  if (!isBookingCard) {
    addItem('📅 日期', dateVal);
    addItem(flightVal ? '⏰ 降落時間' : '⏰ 時間', timeVal);
    addItem('✈️ 航班編號', flightVal);
  }
  if (!isDefaultSinglePassenger || hasSpecialCargoOrOption) {
    addItem('👥 人數', passengersVal);
  }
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

/* ===== 預約單卡片渲染 ===== */
function extractAdminAssignerName(record) {
  if (!record || typeof record !== 'object') return '';

  const directCandidates = [
    record.assignedByAdminName,
    record.assigned_by_admin_name,
    record.assignedByName,
    record.assigned_by_name,
    record.dispatchedBy,
    record.dispatched_by,
    record.reassignedBy,
    record.reassigned_by
  ];

  for (const val of directCandidates) {
    if (typeof val === 'string' && val.trim()) {
      const cleaned = val.trim().replace(/^(?:已指派|已改派|派單)[：:\s-]*/i, '').trim();
      if (cleaned && !/^(?:admin|system|null|undefined)$/i.test(cleaned)) {
        return cleaned;
      }
    } else if (val && typeof val === 'object') {
      const n = String(val.name || val.displayName || val.display_name || val.username || '').trim();
      if (n && !/^(?:admin|system|null|undefined)$/i.test(n)) {
        return n;
      }
    }
  }

  const logs = Array.isArray(record.reassignmentLogs)
    ? record.reassignmentLogs
    : (Array.isArray(record.reassignment_logs) ? record.reassignment_logs : []);

  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const item = logs[i];
    if (!item) continue;
    if (typeof item === 'string') {
      const m = item.match(/^(?:已指派|已改派)\s*[·：:]\s*([^\s→（(]+)/);
      if (m && m[1]) return m[1].trim();
    } else if (typeof item === 'object') {
      const kind = String(item.kind || '').trim().toLowerCase();
      if (item.by && (kind === 'assign' || kind === 'reassign' || /已指派|已改派/.test(String(item.text || item.note || '')))) {
        return String(item.by).trim();
      }
      const rawText = String(item.text || item.note || '').trim();
      const m = rawText.match(/^(?:已指派|已改派)\s*[·：:]\s*([^\s→（(]+)/);
      if (m && m[1]) return m[1].trim();
    }
  }

  return '';
}

function isAssignedByAdminRecord(record) {
  if (!record || typeof record !== 'object') return false;
  if (
    record.assignedByAdmin === true ||
    record.assigned_by_admin === true ||
    record.dispatchedByAdmin === true ||
    record.dispatched_by_admin === true ||
    String(record.assignSource || record.assign_source || record.dispatchType || record.dispatch_type || '').trim().toLowerCase() === 'admin'
  ) {
    return true;
  }

  const logs = Array.isArray(record.reassignmentLogs)
    ? record.reassignmentLogs
    : (Array.isArray(record.reassignment_logs) ? record.reassignment_logs : []);

  return logs.some(item => {
    if (!item) return false;
    if (typeof item === 'string') return /^(?:已指派|已改派)/.test(item.trim());
    if (typeof item === 'object') {
      const kind = String(item.kind || '').trim().toLowerCase();
      return kind === 'assign' || kind === 'reassign' || /^(?:已指派|已改派)/.test(String(item.text || item.note || '').trim());
    }
    return false;
  });
}

function buildDriverTrackSectionHtml(record, kind, driverName, driverPlate, driverPhone, extraContactHtml) {
  const isAdmin = isCurrentUserAdmin();
  const driverPhoneLinks = formatPhoneForLinks(driverPhone);

  if (isAdmin) {
    if (!driverName && !extraContactHtml) return '';
    return `
      <div class="driver-track-box">
        ${driverName
          ? `<div style="font-weight:900;">
               <i class="fa-solid fa-id-badge"></i> ${escapeDriverHtml(driverName)}${driverPlate ? `（${escapeDriverHtml(driverPlate)}）` : ''}·
               ${driverPhoneLinks.tel
                 ? `<a href="tel:${escapeDriverHtml(driverPhoneLinks.tel)}" style="color:inherit; font-weight:900; text-decoration:underline;">${escapeDriverHtml(driverPhone)}</a>`
                 : '<span>無電話</span>'}
             </div>`
          : ''}
        ${extraContactHtml || ''}
      </div>
    `;
  }

  const assignedByAdmin = isAssignedByAdminRecord(record);
  const assignerName = extractAdminAssignerName(record);
  if (!assignedByAdmin && !assignerName) return '';

  const assignerText = assignerName
    ? `此單由管理員「${escapeDriverHtml(assignerName)}」指派`
    : '此單由管理員指派';

  return `
    <div class="driver-track-box">
      <div style="font-weight:900;">
        <i class="fa-solid fa-user-shield"></i> ${assignerText}
      </div>
    </div>
  `;
}

/* ===== 複製訂單資料（供管理員一鍵貼上 WhatsApp） ===== */
function stripManualCalendarTagsForCopy(text) {
  return String(text || '')
    .replace(/\n?[\[［](?:已指派司機|已指派|已接手跟進|已出貨|已聯絡|已完成|預約已完成)[^\]］]*[\]］]/g, '')
    .replace(/\[網站預約\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatCopyOrderText(record) {
  if (!record || typeof record !== 'object') return '';

  const isManual = Boolean(
    record.isManualCalendarBooking ||
    String(record.dropoff || '').trim() === '日曆手動單'
  );

  if (isManual) {
    const title = String(record.summary || record.pickup || '').trim();
    const desc = stripManualCalendarTagsForCopy(record.manualDescription || record.customerMessage || '');
    const schedFromRemMatch = String(record.remarks || '').match(/^\[預約單\s+([^\]]+)\]/);
    const schedStr = normalize24HourTimeStr(
      [record.date, record.time].filter(Boolean).join(' ') ||
      String(record.startDisplay || '').trim() ||
      (schedFromRemMatch && schedFromRemMatch[1] ? schedFromRemMatch[1].trim() : '')
    );
    const parts = [];
    if (title) parts.push(title);
    if (schedStr && !title.includes(schedStr) && !desc.includes(schedStr)) {
      parts.push(`📅 ${schedStr}`);
    }
    if (desc) parts.push(desc);
    return parts.join('\n').trim();
  }

  const copyArrivedInfo = isAirportFlightBookingClient(record) ? getAirportFlightArrivedInfoClient(record) : { mode: '', shortLabel: '' };
  const rawCustomerMsg = String(record.customerMessage || record.customer_message || '').trim();
  if (rawCustomerMsg && rawCustomerMsg.includes('📍') && rawCustomerMsg.includes('🏁')) {
    let cleanedCopy = normalize24HourTimeStr(
      rawCustomerMsg
        .replace(/\n*🔴+$/g, '')
        .replace(/\n*🔸+$/g, '')
        .replace(/\n*\[網站預約\].*$/gm, '')
        .trim()
    );
    if (copyArrivedInfo.shortLabel && !/已抵港|已降落|已埋閘/.test(cleanedCopy)) {
      cleanedCopy = cleanedCopy.replace(
        /^((?:✈️\s*)?(?:航班編號|航班|Flight)[：:]\s*[^\n]+)$/im,
        `$1（${copyArrivedInfo.shortLabel}）`
      );
    }
    const copyLines = cleanedCopy.split(/\r?\n/);
    const hasRealSpecialCopy = copyLines.some(line => {
      const kv = line.trim().match(/^([^\u0000-\u001F:：]{1,28})[：:]\s*(.+)$/);
      if (!kv) return false;
      const ck = normalizeCanonicalFieldKey(kv[1].trim());
      const cv = kv[2].trim();
      if (ck === 'luggages') return !isMeaninglessValue(cv);
      if (ck === 'pet' || ck === 'wheelchair') {
        return cv === '✅' || (!isMeaninglessValue(cv) && !/^(?:false|0|否|no)$/i.test(cv));
      }
      return false;
    });
    if (!hasRealSpecialCopy) {
      cleanedCopy = copyLines
        .filter(line => !/^(?:👥\s*)?(?:人數|Passengers?|Pax)[：:]\s*(?:1(?:\s*(?:人|位|pax|person))?|一人|一位)\s*$/i.test(line.trim()))
        .join('\n')
        .trim();
    }
    return cleanedCopy;
  }

  const lines = [];
  const pickup = String(record.pickup || record.summary || '').trim();
  const rawDropoff = String(record.dropoff || '').trim();
  const tunnel = extractTunnel(record);
  const dropoffLine = (rawDropoff && tunnel && !/[\(（][^\)）]*[\)）]\s*$/.test(rawDropoff))
    ? `${rawDropoff} （${tunnel}）`
    : rawDropoff;

  if (pickup) lines.push(`📍 起點：${pickup}`);

  const stops = extractStops(record);
  stops.forEach((st, idx) => {
    const stopLabel = stops.length > 1 ? `中途站${idx + 1}` : '中途站';
    lines.push(`🛑 ${stopLabel}：${st}`);
  });

  if (dropoffLine) lines.push(`🏁 終點：${dropoffLine}`);

  const isBooking = Boolean(
    record.isBookingOrder ||
    record.orderType === 'booking' ||
    /^\[預約單\b/.test(String(record.remarks || '').trim())
  );

  let dateStr = String(record.date || record.bookingDate || record.booking_date || '').trim();
  let timeStr = normalize24HourTimeStr(String(record.time || record.pickupTime || record.pickup_time || '').trim());
  if ((!dateStr || !timeStr) && isBooking) {
    const schedMatch = String(record.remarks || '').match(/^\[預約單\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\]/);
    if (schedMatch) {
      if (!dateStr) dateStr = schedMatch[1];
      if (!timeStr) timeStr = normalize24HourTimeStr(schedMatch[2]);
    }
  }
  const flightVal = String(record.flightNo ?? record.flight_no ?? '').trim();

  if (isBooking && dateStr) lines.push(`📅 日期：${dateStr}`);
  if (isBooking && timeStr) lines.push(`${flightVal ? '⏰ 降落時間' : '⏰ 時間'}：${timeStr}`);
  if (flightVal) lines.push(`✈️ 航班編號：${flightVal}${copyArrivedInfo.shortLabel ? `（${copyArrivedInfo.shortLabel}）` : ''}`);

  const paxVal = String(record.passengers ?? record.passengerCount ?? '').trim();
  const lugVal = String(record.luggages ?? record.luggageCount ?? '').trim();
  const hasLug = !isMeaninglessValue(lugVal);
  const hasPet = record.hasPet === true || record.has_pet === true || String(record.hasPet ?? '').trim() === '✅';
  const hasWheelchair = record.hasWheelchair === true || record.has_wheelchair === true || String(record.hasWheelchair ?? '').trim() === '✅';
  const hasSpecialCargo = hasLug || hasPet || hasWheelchair;
  const isDefaultSinglePax = /^(?:1(?:\s*(?:人|位|pax|person))?|一人|一位)$/i.test(paxVal);

  if (!isMeaninglessValue(paxVal) && (!isDefaultSinglePax || hasSpecialCargo)) {
    lines.push(`👥 人數：${paxVal}`);
  }
  if (hasLug) lines.push(`🧳 行李件數：${lugVal}`);
  if (hasPet) lines.push('🐶 寵物：✅');
  if (hasWheelchair) lines.push('♿️ 輪椅放置尾箱：✅');

  const contactName = extractCustomerDisplayName(record);
  if (contactName) lines.push(`👤 聯絡人：${contactName}`);

  const phoneRaw = cleanHkPhoneDigits(record.customerPhone ?? record.phone) || String(record.customerPhone ?? record.phone ?? '').trim();
  if (phoneRaw) lines.push(`📞 電話：${phoneRaw}`);

  const carType = String(record.carType || record.car_type || '').trim();
  if (carType) lines.push(`🚘 預約車款：${carType}`);

  const paymentsVal = String(record.payments ?? record.paymentMethod ?? record.payment_method ?? '').trim();
  if (paymentsVal) lines.push(`💳 付款方式：${paymentsVal}`);

  const rawFareMode = String(record.fareMode || record.fare_mode || extractFareMode(record) || '').trim();
  const fareRaw = record.estimatedFare ?? record.estimated_fare;
  const fareNum = Number(String(fareRaw ?? '').replace(/[^\d.]/g, ''));

  if (record.isFixedFare === true || record.isFixedFare === 'true' || /一口價/i.test(rawFareMode)) {
    lines.push(fareNum > 0 ? `💰 一口價：HK$${fareNum}` : '💰 收費模式：一口價');
  } else if (/最低消費|最低/i.test(rawFareMode)) {
    lines.push(fareNum > 0 ? `💰 收費模式：最低消費 HK$${fareNum}` : '💎 收費模式：最低消費');
  } else {
    let modeDisplay = rawFareMode || '💯 正價按錶收費';
    if (/^(?:正價|正價按錶收費)$/i.test(modeDisplay)) modeDisplay = '💯 正價按錶收費';
    else if (/^(?:85折|八五折)$/i.test(modeDisplay)) modeDisplay = '八五折優惠';
    else if (/^(?:9折|九折)$/i.test(modeDisplay)) modeDisplay = '九折優惠';
    lines.push(`💎 收費模式：${modeDisplay}`);
    if (!/正價\s*\+/i.test(rawFareMode) && Number.isFinite(fareNum) && fareNum > 0) {
      lines.push(`💰 預計車費總額：HK$${fareNum}`);
    }
  }

  const remarks = extractRemarks(record);
  if (remarks) lines.push(`📝 備注：${remarks}`);

  const isWechat = record.isWechatCustomer === true || record.is_wechat_customer === true;
  if (isWechat) lines.push('💚 備注：微訊客戶');

  return lines.join('\n').trim();
}

function findRecordForCopy(kind, primaryKey, fallbackId = '') {
  const key = String(primaryKey || '').trim().toLowerCase();
  const fb = String(fallbackId || '').trim().toLowerCase();
  if (kind === 'booking') {
    const foundBk = (Array.isArray(bookings) ? bookings : []).find(b => {
      const bId = String(b?.id || '').trim().toLowerCase();
      const bCode = String(b?.bookingId || '').trim().toLowerCase();
      return (key && (bId === key || bCode === key)) || (fb && (bId === fb || bCode === fb));
    });
    if (foundBk) return foundBk;
  }
  const foundOrd = (Array.isArray(orders) ? orders : []).find(o => {
    const oId = String(o?.id || '').trim().toLowerCase();
    const oCode = String(o?.bookingId || o?.booking_id || '').trim().toLowerCase();
    return (key && (oCode === key || oId === key)) || (fb && (oCode === fb || oId === fb));
  });
  return foundOrd || null;
}

async function writeTextToClipboardSafe(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch (e) {
    return false;
  }
}

async function copyOrderDetails(kind, primaryKey, fallbackId = '', btnEl = null) {
  const record = findRecordForCopy(kind, primaryKey, fallbackId);
  if (!record) {
    alert('搵唔到該筆訂單資料');
    return;
  }
  const textToCopy = formatCopyOrderText(record);
  if (!textToCopy) {
    alert('此訂單未有可複製嘅內容');
    return;
  }
  const copied = await writeTextToClipboardSafe(textToCopy);
  if (!copied) {
    alert('複製失敗，請重試');
    return;
  }
  if (btnEl) {
    const origHtml = btnEl.dataset.origHtml || btnEl.innerHTML;
    btnEl.dataset.origHtml = origHtml;
    btnEl.innerHTML = '<i class="fa-solid fa-check"></i> 已複製';
    btnEl.disabled = true;
    setTimeout(() => {
      if (btnEl) {
        btnEl.innerHTML = btnEl.dataset.origHtml || '<i class="fa-regular fa-copy"></i> 複製';
        btnEl.disabled = false;
      }
    }, 1600);
  }
}
window.copyOrderDetails = copyOrderDetails;

function extractBookingFlightNo(record) {
  if (!record || typeof record !== 'object') return '';
  const direct = String(
    record.flightNo ?? record.flight_no ?? record.flightNumber ?? record.flight_number ?? ''
  ).trim();
  if (direct && !isMeaninglessValue(direct)) {
    return direct.toUpperCase();
  }
  const rawMsg = getOrderRawMessage(record);
  if (rawMsg) {
    const m = rawMsg.match(/(?:✈️\s*)?(?:航班編號|航班|Flight)[：:]\s*([A-Za-z0-9\s-]+)/i);
    if (m && m[1]) {
      const cleaned = m[1].trim().replace(/\s+/g, '').toUpperCase();
      if (cleaned && !isMeaninglessValue(cleaned)) return cleaned;
    }
  }
  return '';
}

function extractFlightAtGateDisplay(record) {
  if (!record || typeof record !== 'object') return '';
  const directTime = String(record.flightAtGateTime || record.flight_at_gate_time || '').trim();
  const statusStr = String(record.flightLastStatus || record.flight_last_status || '').trim();
  const atIso = String(record.flightAtGateAt || record.flight_at_gate_at || '').trim();

  if (directTime) {
    const m = statusStr.match(/\((\d{2}\/\d{2})\/\d{4}\)/);
    if (m && m[1]) return `${m[1]} ${normalize24HourTimeStr(directTime)}`;
    return normalize24HourTimeStr(directTime);
  }
  if (/^(?:At gate|Landed)\b/i.test(statusStr)) {
    const tm = statusStr.match(/(\d{1,2}:\d{2})/);
    const dm = statusStr.match(/\((\d{2}\/\d{2})\/\d{4}\)/);
    if (tm) {
      const hhmm = normalize24HourTimeStr(tm[1].padStart(5, '0'));
      return dm && dm[1] ? `${dm[1]} ${hhmm}` : hhmm;
    }
  }
  if (atIso) {
    return formatAnyTimestamp(atIso);
  }
  return '';
}

function buildLiveFlightStatusRowHtml(record, atGateTime) {
  const live = record && typeof record.flightLive === 'object' ? record.flightLive : null;
  if (live && live.label) {
    const st = String(live.state || '').toLowerCase();
    const arrivedInfo = isAirportFlightBookingClient(record) ? getAirportFlightArrivedInfoClient(record) : { mode: '', shortLabel: '' };
    let displayLabel = live.label;
    let valColor = '#0369a1';
    let badgeBg = 'rgba(2,132,199,0.12)';
    let iconCls = 'fa-tower-broadcast';

    if (st === 'at_gate') {
      valColor = '#15803d';
      badgeBg = 'rgba(22,163,74,0.14)';
      iconCls = 'fa-door-open';
      if (arrivedInfo.shortLabel) displayLabel = arrivedInfo.shortLabel;
    } else if (st === 'landed') {
      valColor = '#0f766e';
      badgeBg = 'rgba(13,148,136,0.14)';
      iconCls = 'fa-plane-arrival';
      if (arrivedInfo.shortLabel) displayLabel = arrivedInfo.shortLabel;
    } else if (arrivedInfo.mode === 'eta_fallback' && arrivedInfo.shortLabel) {
      valColor = '#b45309';
      badgeBg = 'rgba(217,119,6,0.14)';
      iconCls = 'fa-plane-arrival';
      displayLabel = arrivedInfo.shortLabel;
    } else if (st === 'approaching') {
      valColor = '#0369a1';
      badgeBg = 'rgba(2,132,199,0.14)';
      iconCls = 'fa-plane-arrival';
    } else if (st === 'delayed' || st === 'cancelled' || st === 'diverted') {
      valColor = '#dc2626';
      badgeBg = 'rgba(220,38,38,0.12)';
      iconCls = 'fa-triangle-exclamation';
    } else if (st === 'est') {
      valColor = '#b45309';
      badgeBg = 'rgba(217,119,6,0.14)';
      iconCls = 'fa-clock';
    } else if (st === 'not_found') {
      valColor = '#b45309';
      badgeBg = 'rgba(217,119,6,0.12)';
      iconCls = 'fa-circle-exclamation';
    } else if (st === 'pending_window' || st === 'unavailable') {
      valColor = '#64748b';
      badgeBg = 'rgba(100,116,139,0.12)';
      iconCls = 'fa-clock';
    }

    return `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding-top:6px; border-top:1px solid rgba(2,132,199,0.22);">
          <span class="booking-time-label" style="color:${valColor};"><i class="fa-solid ${iconCls}"></i> 實時航班資訊</span>
          <span class="booking-time-label" style="color:${valColor}; background:${badgeBg}; padding:2px 10px; border-radius:999px; margin-left:auto; text-align:right;">${escapeDriverHtml(displayLabel)}</span>
        </div>
      `;
  }

  if (atGateTime) {
    const statusStr = String(record?.flightLastStatus || record?.flight_last_status || '').trim();
    const isLandedOnly = /^Landed\b/i.test(statusStr) && !/^At gate\b/i.test(statusStr);
    const labelText = isLandedOnly ? '實際降落時間' : '埋閘時間';
    const iconCls = isLandedOnly ? 'fa-plane-arrival' : 'fa-door-open';
    const colorCss = isLandedOnly ? '#0f766e' : 'var(--green)';
    return `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; padding-top:6px; border-top:1px solid rgba(2,132,199,0.22);">
          <span class="booking-time-label" style="color:${colorCss};"><i class="fa-solid ${iconCls}"></i> ${labelText}</span>
          <span class="booking-time-val" style="color:${colorCss};">${escapeDriverHtml(atGateTime)}</span>
        </div>
      `;
  }
  return '';
}

function buildBaggageInfoRowHtml(record) {
  if (!record || typeof record !== 'object') return '';
  const live = record.flightLive && typeof record.flightLive === 'object' ? record.flightLive : null;
  const rawBelt = String(
    (live && live.baggage) ||
    record.flightBaggageBelt ||
    record.flight_baggage_belt ||
    ''
  ).trim();
  const validBelt = (rawBelt && !/^(?:-|—|–|n\/a|na|none|nil|null|無|沒有|冇)$/i.test(rawBelt)) ? rawBelt : '';
  const rawBaggageAt = String(record.flightBaggageAt || record.flight_baggage_at || '').trim();
  const formattedBaggageAt = rawBaggageAt ? formatAnyTimestamp(rawBaggageAt) : '';

  if (!validBelt && !formattedBaggageAt) return '';

  const parts = [];
  if (validBelt) parts.push(`${validBelt} 號帶`);
  if (formattedBaggageAt) parts.push(formattedBaggageAt);
  const displayVal = parts.join(' · ');

  return `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; padding-top:6px; border-top:1px solid rgba(2,132,199,0.22);">
          <span class="booking-time-label" style="color:#d97706;"><i class="fa-solid fa-suitcase-rolling"></i> 行李帶時間</span>
          <span class="booking-time-val" style="color:#d97706;">${escapeDriverHtml(displayVal)}</span>
        </div>
      `;
}

function buildBookingTimeBoxHtml(record, timeVal) {
  const cleanTime = String(timeVal || '').trim() || '-';
  const flightNo = extractBookingFlightNo(record);
  const atGateTime = flightNo ? extractFlightAtGateDisplay(record) : '';
  if (flightNo) {
    const liveStatusRowHtml = buildLiveFlightStatusRowHtml(record, atGateTime);
    const baggageRowHtml = buildBaggageInfoRowHtml(record);
    return `
      <div class="booking-time-box" style="flex-direction:column; align-items:stretch; gap:6px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <span class="booking-time-label"><i class="fa-regular fa-clock"></i> 降落時間</span>
          <span class="booking-time-val">${escapeDriverHtml(cleanTime)}</span>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; padding-top:6px; border-top:1px solid rgba(2,132,199,0.22);">
          <span class="booking-time-label"><i class="fa-solid fa-plane"></i> 航班編號</span>
          <span class="booking-time-val">${escapeDriverHtml(flightNo)}</span>
        </div>
        ${liveStatusRowHtml}
        ${baggageRowHtml}
      </div>
    `;
  }
  return `
      <div class="booking-time-box">
        <span class="booking-time-label"><i class="fa-regular fa-clock"></i> 預約時間</span>
        <span class="booking-time-val">${escapeDriverHtml(cleanTime)}</span>
      </div>
  `;
}

function buildBookingCardHtml(bk) {
  if (!bk) return '';
  const isAdmin = isCurrentUserAdmin();
  const bookingKey = getBookingIdentityKey(bk);
  const bookingCode = String(bk.bookingId || bk.id || '');
  const eventId = String(bk.id || '');
  const status = String(bk.dispatchStatus || 'pending').toLowerCase();
  const cleanPhone = cleanHkPhoneDigits(bk.customerPhone || bk.phone);
  const assignedName = String(bk.assignedDriverName || bk.claimedBy?.name || '').trim();
  const assignedPlate = String(bk.assignedDriverPlate || bk.claimedBy?.plate || '').trim();
  const assignedPhone = String(bk.assignedDriverPhone || bk.claimedBy?.phone || '').trim();
  const contactedByName = String(bk.contactedByName || bk.contacted_by || '').trim();
  const contactedAt = formatAnyTimestamp(bk.contactedAt || bk.contacted_at || '');
  const shippedByName = String(bk.shippedByName || bk.shipped_by || '').trim();
  const shippedAt = formatAnyTimestamp(bk.shippedAt || bk.shipped_at || '');
  const isAssignedToMe = isBookingAssignedToCurrentUser(bk);
  const inProgress = isBookingInProgress(bk);
  const hasModifiedUnread = Boolean(bk.modifiedUnread);
  const hasNewBookingUnread = Boolean(bk.newBookingUnread && !hasModifiedUnread);
  const modSummaryList = Array.isArray(bk.modifiedSummary) ? bk.modifiedSummary : [];

  const isDeleting = isBookingDeleting(bk);
  const bkBusyInfo = isDeleting ? null : getOrderBusyInfo('booking', bk.id, bk.bookingId, bookingKey);
  const isBkBusy = Boolean(bkBusyInfo);
  const isCardLocked = isDeleting || isBkBusy;
  const isCompleted = status === 'completed' || bk.isCompleted === true || Boolean(bk.completedAtIso);
  const isShipped = status === 'shipped' || Boolean(shippedByName || shippedAt);
  const isContacted = isBookingDriverContacted(bk);
  const isClaimed = !isCompleted && (inProgress || Boolean(assignedName) || isContacted || isShipped);
  const visualStatus = isCompleted ? 'completed' : (isClaimed ? 'claimed' : 'open');
  const canViewCustomerInfo = Boolean(isClaimed && (isAssignedToMe || isAdmin));

  let statusHtml = `<span class="status-pill status-open">待接單</span>`;
  if (isDeleting) {
    statusHtml = `<span class="status-pill status-cancelled"><i class="fa-solid fa-spinner fa-spin"></i> 訂單刪除中…</span>`;
  } else if (bkBusyInfo) {
    statusHtml = `<span class="status-pill status-processing"><i class="fa-solid fa-spinner fa-spin"></i> ${escapeDriverHtml(bkBusyInfo.shortLabel)}</span>`;
  } else if (isCompleted) {
    statusHtml = `<span class="status-pill status-completed">已完成</span>`;
  } else if (!isAdmin && isClaimed && isAssignedToMe && !isContacted) {
    statusHtml = `<span class="status-pill status-cancelled">未聯絡</span>`;
  } else if (isContacted) {
    statusHtml = `<span class="status-pill status-claimed">已成功聯絡</span>`;
  } else if (isShipped) {
    statusHtml = `<span class="status-pill status-claimed">已出貨</span>`;
  } else if (isClaimed) {
    statusHtml = `<span class="status-pill status-claimed">進行中</span>`;
  }

  const { idHtml: bkIdHtml, subHtml: bkSubHtml } = buildOrderHeaderMetaHtml(bk, bookingCode || '預約');

  const headerActionsHtml = [];
  if (isAdmin) {
    if (!isCompleted) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-manage" ${isCardLocked ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="openManageModal('${escapeDriverHtml(bookingKey || bookingCode)}', 'booking', '${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}')"`} title="管理">
           <i class="fa-solid fa-wrench"></i> 管理
         </button>`
      );
    }
    headerActionsHtml.push(
      `<button type="button" class="btn-secondary btn-header-mini" ${isCardLocked ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="copyOrderDetails('booking', '${escapeDriverHtml(eventId || bookingCode)}', '${escapeDriverHtml(bookingCode)}', this)"`} title="複製訂單資料">
         <i class="fa-regular fa-copy"></i> 複製
       </button>`
    );
  } else if (!isCompleted && !isDeleting && isClaimed && isAssignedToMe && !isContacted) {
    headerActionsHtml.push(
      `<button type="button" class="btn-header-mini btn-header-manage" ${isBkBusy ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'contacted')"`} title="已成功聯絡">
         <i class="fa-solid ${isBkBusy ? 'fa-spinner fa-spin' : 'fa-phone-volume'}"></i> ${isBkBusy ? escapeDriverHtml(bkBusyInfo.shortLabel) : '已成功聯絡'}
       </button>`
    );
  }

  const modByName = String(bk.modifiedBy || '').trim();
  const isStaffMod = Boolean(modByName && modByName !== '自助修改');
  const modBadgeLabel = isStaffMod ? `由 ${modByName} 修改` : '客人已修改';
  const modTitleLabel = isStaffMod ? `訂單已修改 · 由 ${modByName} 修改` : '客人已修改預約內容';

  const isReleasedPin = Boolean(bk.releasedPinUnread);
  const isJustClaimedPin = Boolean(!isCompleted && isClaimed && getBookingJustClaimedPinMs(bk) > 0);
  const testOrderBadgeHtml = isTestOrderClient(bk)
    ? `<span class="booking-modified-badge" style="background:rgba(168,85,247,0.18); color:#A855F7; border-color:rgba(168,85,247,0.55); font-weight:900;">🧪 測試</span>`
    : '';
  const modifiedBadgeHtml = hasModifiedUnread
    ? `<span class="booking-modified-badge"><i class="fa-solid fa-pen-to-square"></i> ${escapeDriverHtml(modBadgeLabel)}</span>`
    : (hasNewBookingUnread
        ? (isReleasedPin
            ? `<span class="booking-modified-badge" style="background:rgba(245,158,11,0.18); color:#D97706; border-color:rgba(245,158,11,0.5);"><i class="fa-solid fa-rotate-left"></i> 剛放出</span>`
            : `<span class="booking-modified-badge" style="background:rgba(16,185,129,0.16); color:#059669; border-color:rgba(16,185,129,0.45);"><i class="fa-solid fa-sparkles"></i> 新預約</span>`)
        : (isJustClaimedPin
            ? `<span class="booking-modified-badge" style="background:rgba(59,130,246,0.16); color:#2563EB; border-color:rgba(59,130,246,0.45);"><i class="fa-solid fa-thumbtack"></i> 剛接單</span>`
            : ''));

  const modifiedBoxHtml = hasModifiedUnread
    ? `<div class="booking-modified-box">
         <div class="booking-modified-header">
           <span class="booking-modified-title">
             <i class="fa-solid fa-pen-to-square"></i> ${escapeDriverHtml(modTitleLabel)}${bk.modifiedTimeText ? `（${escapeDriverHtml(bk.modifiedTimeText)}）` : ''}
           </span>
           <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeBookingModified('${escapeDriverHtml(bookingKey)}')">
             已知悉
           </button>
         </div>
         <div class="booking-modified-list">
           ${modSummaryList.map(line => `<div>· ${escapeDriverHtml(line)}</div>`).join('')}
         </div>
       </div>`
    : (hasNewBookingUnread
        ? (isReleasedPin
            ? `<div class="booking-modified-box" style="background:rgba(245,158,11,0.12); border-color:rgba(245,158,11,0.5);">
                 <div class="booking-modified-header" style="margin-bottom:0;">
                   <span class="booking-modified-title" style="color:#D97706;">
                     <i class="fa-solid fa-rotate-left"></i> 剛放出預約訂單（已暫時置頂）
                   </span>
                   <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeNewBooking('${escapeDriverHtml(bookingKey)}')">
                     已知悉
                   </button>
                 </div>
               </div>`
            : `<div class="booking-modified-box" style="background:rgba(16,185,129,0.10); border-color:rgba(16,185,129,0.45);">
                 <div class="booking-modified-header" style="margin-bottom:0;">
                   <span class="booking-modified-title" style="color:#059669;">
                     <i class="fa-solid fa-bell"></i> 新預約訂單（已暫時置頂）
                   </span>
                   <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeNewBooking('${escapeDriverHtml(bookingKey)}')">
                     已知悉
                   </button>
                 </div>
               </div>`)
        : (isJustClaimedPin
            ? `<div class="booking-modified-box" style="background:rgba(59,130,246,0.12); border-color:rgba(59,130,246,0.45);">
                 <div class="booking-modified-header" style="margin-bottom:0;">
                   <span class="booking-modified-title" style="color:#2563EB;">
                     <i class="fa-solid fa-thumbtack"></i> 剛接預約單（已暫時置頂，方便聯絡客人）
                   </span>
                   <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeJustClaimedBooking('${escapeDriverHtml(bookingKey)}', '${escapeDriverHtml(bookingCode)}')">
                     已知悉
                   </button>
                 </div>
               </div>`
            : ''));

  const contactedLine = (isContacted && (contactedByName || contactedAt))
    ? `<div style="margin-top:4px; font-weight:800;">
         <i class="fa-solid fa-phone-volume"></i> 已成功聯絡${contactedByName ? `：${escapeDriverHtml(contactedByName)}` : ''}${contactedAt ? `（${escapeDriverHtml(contactedAt)}）` : ''}
       </div>`
    : '';

  const shippedLine = (shippedByName || shippedAt)
    ? `<div style="margin-top:4px; font-weight:800;">
         <i class="fa-solid fa-truck-fast"></i> 已出貨${shippedByName ? `：${escapeDriverHtml(shippedByName)}` : ''}${shippedAt ? `（${escapeDriverHtml(shippedAt)}）` : ''}
       </div>`
    : '';

  const isAdminClaimedBooking = Boolean(
    bk.claimedByAdmin === true ||
    bk.claimedByAdmin === 'true' ||
    (
      isClaimed &&
      bk.claimedByAdmin !== false &&
      bk.claimedByAdmin !== 'false' &&
      assignedName &&
      availableDrivers.some(d =>
        String(d.role || '').toLowerCase() === 'admin' &&
        (String(d.id || '') === String(bk.assignedDriverId || '') || String(d.name || '') === assignedName)
      )
    )
  );

  let bookingAuditHtml = '';
  let driverTrackSection = '';

  const bkServerAuditEntries = isAdmin ? getOrderAuditEntries(bk) : [];

  if (isAdminClaimedBooking) {
    const followActor = String(bk.followedByName || assignedName || '管理員').trim();
    const followTime = formatAnyTimestamp(bk.followedAt || bk.followedAtIso || bk.claimedAt || bk.assignedAtIso || '');
    let auditRows = bkServerAuditEntries.length > 0 ? bkServerAuditEntries : [];
    if (auditRows.length === 0) {
      auditRows.push({ label: '已接手跟進', actor: followActor, time: followTime });
      if (contactedByName || contactedAt) {
        auditRows.push({ label: '已聯絡', actor: contactedByName || followActor, time: contactedAt });
      }
      if (shippedByName || shippedAt) {
        auditRows.push({ label: '已出貨', actor: shippedByName || followActor, time: shippedAt });
      }
    }
    if (isAdmin && auditRows.length > 0) {
      bookingAuditHtml = `<div class="status-audit-box">
        ${auditRows.map(e => `
          <div class="status-audit-line">
            <span><strong>${escapeDriverHtml(e.label)}</strong>${e.actor ? ` · <span class="status-audit-actor">${escapeDriverHtml(e.actor)}</span>` : ''}</span>
            ${e.time ? `<span class="status-audit-time">${escapeDriverHtml(e.time)}</span>` : ''}
          </div>
        `).join('')}
      </div>`;
    }
  } else {
    if (isAdmin && bkServerAuditEntries.length > 0) {
      bookingAuditHtml = `<div class="status-audit-box">
        ${bkServerAuditEntries.map(e => `
          <div class="status-audit-line">
            <span><strong>${escapeDriverHtml(e.label)}</strong>${e.actor ? ` · <span class="status-audit-actor">${escapeDriverHtml(e.actor)}</span>` : ''}</span>
            ${e.time ? `<span class="status-audit-time">${escapeDriverHtml(e.time)}</span>` : ''}
          </div>
        `).join('')}
      </div>`;
    }
    driverTrackSection = buildDriverTrackSectionHtml(
      bk,
      'booking',
      assignedName,
      assignedPlate,
      assignedPhone,
      (isAdmin && bkServerAuditEntries.length > 0) ? '' : `${contactedLine}${shippedLine}`
    );
  }

  const scheduledTimeStr = normalize24HourTimeStr(
    [bk.date, bk.time].filter(Boolean).join(' ') || bk.startDisplay || '-'
  );

  const pickupText = bk.pickup || bk.summary || '（請查看日曆行程詳情）';
  const dropoffDisplay = formatDropoffDisplay(Object.assign({}, bk, { dropoff: bk.dropoff || '-' }));
  const stops = extractStops(Object.assign({}, bk, { stopovers: bk.stopovers }));
  const stopsHtml = stops.map((st, idx) =>
    `<div class="route-row"><span class="dot-stop">途${idx + 1}</span><span>${escapeDriverHtml(st)}</span></div>`
  ).join('');

  const fareMode = extractFareMode(bk);
  const fareDisplay = /正價\s*\+/i.test(fareMode) ? '-' : formatEstimatedFareDisplay(bk.estimatedFare ?? bk.estimated_fare);
  const remarks = extractRemarks(bk);
  const remarksRowHtml = remarks
    ? `<div class="info-row">
         <span class="info-label">備註</span>
         <span class="info-val">${escapeDriverHtml(remarks)}</span>
       </div>`
    : '';

  const extraDetailsSection = buildExtraDetailsSection(bk);
  const customerSection = buildCustomerInfoBoxHtml(bk, canViewCustomerInfo);

  let actionsHtml = '';
  if (isDeleting) {
    actionsHtml = '';
  } else if (bkBusyInfo && bkBusyInfo.action === 'claim') {
    actionsHtml = `
      <div class="action-row">
        <button type="button" class="btn-accept" disabled style="opacity:0.75; cursor:not-allowed;">
          <i class="fa-solid fa-spinner fa-spin"></i> 接單中…
        </button>
      </div>
    `;
  } else if (!isCompleted && !isClaimed) {
    const carEligibility = evaluateDriverCarEligibility(currentUser, bk);
    if (carEligibility.allowed) {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-accept" ${isBkBusy ? 'disabled style="opacity:0.65; cursor:not-allowed;"' : `onclick="claimBookingOrder('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}')"`}>
            <i class="fa-solid ${isBkBusy ? 'fa-spinner fa-spin' : 'fa-bolt'}"></i> ${isBkBusy ? escapeDriverHtml(bkBusyInfo.shortLabel) : '立即接單'}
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
    if (canViewCustomerInfo) {
      actionsHtml = buildContactActionRowsHtml(bk);
    }
  }

  const dueAlertInfo = (!isCompleted) ? getBookingDueAlertInfo(bk) : null;
  const dueAlertBannerHtml = dueAlertInfo
    ? `<div class="due-alert-banner ${dueAlertInfo.isAirport ? 'is-airport' : ''}">
         <span><i class="fa-solid fa-bell fa-shake"></i> ${escapeDriverHtml(dueAlertInfo.bannerText)}</span>
       </div>`
    : '';

  const deletingBannerHtml = isDeleting
    ? `<div class="booking-modified-box" style="background:rgba(239,68,68,0.14); border-color:rgba(239,68,68,0.7);">
         <div class="booking-modified-header" style="margin-bottom:0;">
           <span class="booking-modified-title">
             <i class="fa-solid fa-spinner fa-spin"></i> 訂單刪除中… 請稍候
           </span>
         </div>
       </div>`
    : (bkBusyInfo
        ? `<div class="booking-modified-box order-busy-banner">
             <div class="booking-modified-header" style="margin-bottom:0;">
               <span class="booking-modified-title">
                 <i class="fa-solid fa-spinner fa-spin"></i> ${escapeDriverHtml(bkBusyInfo.detail)} 請稍候
               </span>
             </div>
           </div>`
        : '');

  return `
    <div class="order-card ${escapeDriverHtml(visualStatus)} ${(hasModifiedUnread || hasNewBookingUnread || isJustClaimedPin) ? 'has-modified-unread' : ''} ${dueAlertInfo ? 'has-due-alert' : ''} ${isCardLocked ? 'is-busy-processing' : ''}" ${isDeleting ? 'style="opacity:0.78;"' : ''}>
      <div class="order-header">
        <div class="order-header-top">
          <div class="order-header-left">
            ${bkIdHtml}
            ${headerActionsHtml.join('')}
          </div>
          <div class="order-header-right">
            ${testOrderBadgeHtml}
            ${modifiedBadgeHtml}
            ${statusHtml}
          </div>
        </div>
        ${bkSubHtml}
      </div>

      ${deletingBannerHtml}
      ${dueAlertBannerHtml}
      ${modifiedBoxHtml}
      ${bookingAuditHtml}
      ${driverTrackSection}

      ${buildBookingTimeBoxHtml(bk, scheduledTimeStr)}

      ${(bk.isManualCalendarBooking && !bk.pickup && !bk.dropoff)
        ? `<div class="route-box">
             <div class="route-row" style="font-weight:800; align-items:flex-start;">
               <span style="white-space:pre-wrap; word-break:break-word;">${escapeDriverHtml(bk.summary || '（無標題日曆預約）')}</span>
             </div>
             ${bk.manualDescription
               ? `<div class="route-row" style="align-items:flex-start; opacity:0.9;">
                    <span style="white-space:pre-wrap; word-break:break-word;">${escapeDriverHtml(bk.manualDescription)}</span>
                  </div>`
               : ''}
           </div>`
        : `<div class="route-box">
             <div class="route-row"><span class="dot-start">起</span><span>${escapeDriverHtml(pickupText)}</span>${renderPickupGpsMapBtn(bk, pickupText)}</div>
             ${stopsHtml}
             <div class="route-row"><span class="dot-end">終</span><span>${escapeDriverHtml(dropoffDisplay)}</span></div>
           </div>

           <div class="info-list">
             <div class="info-row">
               <span class="info-label">車型</span>
               <span class="info-val">${escapeDriverHtml(bk.carType || '-')}</span>
             </div>
             <div class="info-row-split">
               <div class="split-part">
                 <span class="info-label">收費模式：</span>
                 <span class="info-val">${escapeDriverHtml(fareMode)}</span>
               </div>
               <div class="split-part">
                 <span class="info-label">預計車費：</span>
                 <span class="fare-highlight">${escapeDriverHtml(fareDisplay)}</span>
               </div>
             </div>
             ${remarksRowHtml}
           </div>`}

      ${extraDetailsSection}
      ${customerSection}
      ${actionsHtml}
    </div>
  `;
}

/* ===== 渲染訂單與一週數據 ===== */
function renderOrders() {
  const isAdmin = isCurrentUserAdmin();
  syncDriverAdminButtonVisibility();
  updateWeeklyClearSearchBtn();

  const openOrders = orders
    .filter(o => o.status === 'open' && !isOrderCancelled(o))
    .sort((a, b) => compareUnreadModifiedFirst(a, b, compareOrdersNewestPlaced));

  const activeInstantOrders = (isAdmin
    ? orders.filter(o => isInstantOrderActiveInProgress(o))
    : orders.filter(o => isInstantOrderActiveInProgress(o) && isOrderAssignedToCurrentUser(o))
  ).sort((a, b) => compareUnreadModifiedFirst(a, b, compareOrdersNewestPlaced));

  const bookingsTabList = (isAdmin
    ? (Array.isArray(bookings) ? bookings : []).filter(b => {
        const st = String(b.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled' && !isBookingInProgress(b);
      })
    : (Array.isArray(bookings) ? bookings : []).filter(b => isBookingRelevantToCurrentDriver(b) && !isBookingDriverContacted(b))
  ).sort((a, b) => compareUnreadModifiedFirst(a, b, compareBookingsSoonestStart));

  const activeBookingOrders = (isAdmin
    ? (Array.isArray(bookings) ? bookings : []).filter(b => {
        const st = String(b.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled' && isBookingInProgress(b);
      })
    : (Array.isArray(bookings) ? bookings : []).filter(b => {
        const st = String(b.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled' && isBookingAssignedToCurrentUser(b);
      })
  ).sort((a, b) => compareUnreadModifiedFirst(a, b, compareBookingsSoonestStart));

  const completedRecentOrders = orders
    .filter(o => (o.status === 'completed' || isOrderCancelled(o)) && isWithinDays(o, 3))
    .filter(o => isAdmin || isOrderAssignedToCurrentUser(o))
    .sort((a, b) => getOrderReferenceMs(b) - getOrderReferenceMs(a))
    .slice(0, isAdmin ? 20 : 3);

  const weeklyAllOrders = isAdmin
    ? orders
        .filter(o => isWithinDays(o, 7))
        .filter(o => {
          if (isOrderCancelled(o)) return true;
          return isInstantOrderActiveInProgress(o) || o.status === 'completed';
        })
        .sort((a, b) => getOrderReferenceMs(b) - getOrderReferenceMs(a))
    : [];

  document.getElementById('count-open').innerText = openOrders.length;
  const countBookingsEl = document.getElementById('count-bookings');
  if (countBookingsEl) {
    countBookingsEl.innerText = bookingsTabList.length;
  }
  document.getElementById('count-active').innerText = activeInstantOrders.length + activeBookingOrders.length;
  document.getElementById('count-completed').innerText = completedRecentOrders.length;
  document.getElementById('count-claimed').innerText = completedRecentOrders.length;

  const weeklySearchInput = document.getElementById('weekly-search-input');
  const weeklyQuery = currentTab === 'weekly' && weeklySearchInput ? weeklySearchInput.value : '';

  if (isAdmin) {
    const wkClaimed = weeklyAllOrders.filter(o => isInstantOrderActiveInProgress(o));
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

  updateAdminStatusBadges();

  if (currentTab === 'internal_order') return;

  const container = document.getElementById('orders-list');

  if (isInitialDashboardLoading && orders.length === 0 && (!Array.isArray(bookings) || bookings.length === 0)) {
    ensureLoadingUiStyles();
    container.innerHTML = `<div class="orders-initial-loading">
      <i class="fa-solid fa-spinner fa-spin"></i>
      <span>正在載入即時單及預約單… 請稍候</span>
    </div>`;
    return;
  }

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
    if (activeInstantOrders.length === 0 && activeBookingOrders.length === 0) {
      container.innerHTML = `<div class="empty-state">
        <i class="fa-solid fa-inbox" style="margin-bottom:10px; display:block;"></i>
        暫時未有進行中訂單
      </div>`;
      return;
    }
    const unreadModifiedItems = [
      ...activeBookingOrders.filter(bk => Boolean(bk.modifiedUnread)).map(item => ({ kind: 'booking', item })),
      ...activeInstantOrders.filter(ord => Boolean(ord.modifiedUnread)).map(item => ({ kind: 'instant', item }))
    ].sort((a, b) => getBookingModifiedTimeMs(b.item) - getBookingModifiedTimeMs(a.item));

    const normalActiveInstants = activeInstantOrders.filter(ord => !ord.modifiedUnread);
    const normalActiveBookings = activeBookingOrders.filter(bk => !bk.modifiedUnread);

    const isBookingShippedFlag = (bk) => {
      if (!bk || typeof bk !== 'object') return false;
      const st = String(bk.dispatchStatus || bk.status || '').trim().toLowerCase();
      return st === 'shipped' || bk.shipped === true || Boolean(String(bk.shippedAt || bk.shipped_at || bk.shippedByName || bk.shipped_by || '').trim());
    };
    const getEntryDepartureMs = (entry) => {
      if (entry.kind === 'booking') {
        const startMs = getBookingScheduledStartMs(entry.item);
        return startMs !== null ? startMs : Number.MAX_SAFE_INTEGER;
      }
      const placedMs = getOrderPlacedMs(entry.item);
      return placedMs > 0 ? placedMs : Number.MAX_SAFE_INTEGER;
    };
    const compareByDepartureAsc = (a, b) => {
      const diff = getEntryDepartureMs(a) - getEntryDepartureMs(b);
      if (diff !== 0) return diff;
      const aPlaced = a.kind === 'booking' ? getBookingPlacedTimeMs(a.item) : getOrderPlacedMs(a.item);
      const bPlaced = b.kind === 'booking' ? getBookingPlacedTimeMs(b.item) : getOrderPlacedMs(b.item);
      return aPlaced - bPlaced;
    };

    const dueAlertBookings = normalActiveBookings.filter(bk => Boolean(getBookingDueAlertInfo(bk)));
    const nonDueActiveBookings = normalActiveBookings.filter(bk => !getBookingDueAlertInfo(bk));

    const justClaimedPinnedBookings = nonDueActiveBookings
      .filter(bk => getBookingJustClaimedPinMs(bk) > 0)
      .sort((a, b) => getBookingJustClaimedPinMs(b) - getBookingJustClaimedPinMs(a));
    const otherActiveBookings = nonDueActiveBookings.filter(bk => getBookingJustClaimedPinMs(bk) === 0);

    const normalEntries = [
      ...normalActiveInstants.map(item => ({ kind: 'instant', item })),
      ...otherActiveBookings.map(item => ({ kind: 'booking', item }))
    ];
    const unshippedEntries = normalEntries
      .filter(entry => entry.kind === 'booking' ? !isBookingShippedFlag(entry.item) : !isInstantOrderShipped(entry.item))
      .sort(compareByDepartureAsc);
    const shippedEntries = normalEntries
      .filter(entry => entry.kind === 'booking' ? isBookingShippedFlag(entry.item) : isInstantOrderShipped(entry.item))
      .sort(compareByDepartureAsc);

    const renderClaimedEntry = (entry) => entry.kind === 'booking' ? buildBookingCardHtml(entry.item) : buildOrderCardHtml(entry.item, isAdmin);

    const dueAlertBookingsHtml = dueAlertBookings.map(bk => buildBookingCardHtml(bk)).join('');
    const unreadModifiedHtml = unreadModifiedItems.map(renderClaimedEntry).join('');
    const justClaimedPinnedHtml = justClaimedPinnedBookings.map(bk => buildBookingCardHtml(bk)).join('');
    const unshippedCardsHtml = unshippedEntries.map(renderClaimedEntry).join('');
    const shippedCardsHtml = shippedEntries.map(renderClaimedEntry).join('');
    container.innerHTML = dueAlertBookingsHtml + unreadModifiedHtml + justClaimedPinnedHtml + unshippedCardsHtml + shippedCardsHtml;
    return;
  }

  let listToRender = [];
  if (currentTab === 'open') {
    listToRender = openOrders;
  } else if (currentTab === 'completed') {
    listToRender = completedRecentOrders;
  } else if (currentTab === 'weekly' && isAdmin) {
    ensureWeeklyBookingsFilterBtn();
    const liveBookingsForWeekly = (Array.isArray(bookings) ? bookings : [])
      .filter(b => {
        const st = String(b?.dispatchStatus || '').toLowerCase();
        return st !== 'completed' && st !== 'cancelled' && st !== 'canceled';
      })
      .map(b => Object.assign({}, b, { _isLiveBooking: true }));

    const mergeUniqueByBookingKey = (primaryList, secondaryList) => {
      const seen = new Set();
      const out = [];
      [...primaryList, ...secondaryList].forEach(item => {
        const k = String(item?.bookingId || item?.booking_id || item?.id || '').trim().toLowerCase();
        if (k && seen.has(k)) return;
        if (k) seen.add(k);
        out.push(item);
      });
      return out;
    };

    if (weeklyFilter === 'bookings') {
      const archivedBookings = weeklyAllOrders.filter(o => Boolean(o.isBookingOrder || o.orderType === 'booking'));
      listToRender = mergeUniqueByBookingKey(
        liveBookingsForWeekly.slice().sort(compareBookingsSoonestStart),
        archivedBookings
      );
    } else if (weeklyFilter === 'claimed') {
      const activeLiveBookings = liveBookingsForWeekly.filter(bk => isBookingInProgress(bk));
      listToRender = mergeUniqueByBookingKey(
        weeklyAllOrders.filter(o => isInstantOrderActiveInProgress(o)),
        activeLiveBookings
      );
    } else if (weeklyFilter === 'completed') {
      listToRender = weeklyAllOrders.filter(o => !isOrderCancelled(o) && o.status === 'completed');
    } else if (weeklyFilter === 'cancelled') {
      listToRender = weeklyAllOrders.filter(o => isOrderCancelled(o));
    } else {
      listToRender = mergeUniqueByBookingKey(
        liveBookingsForWeekly.slice().sort(compareBookingsSoonestStart),
        weeklyAllOrders
      );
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

  container.innerHTML = listToRender.map(item =>
    item && item._isLiveBooking ? buildBookingCardHtml(item) : buildOrderCardHtml(item, isAdmin)
  ).join('');
}

function buildOrderCardHtml(order, isAdmin) {
  const isDeleting = isOrderDeleting(order);
  const ordBusyInfo = isDeleting ? null : getOrderBusyInfo('instant', order.bookingId, order.booking_id, order.id);
  const isOrdBusy = Boolean(ordBusyInfo);
  const isCardLocked = isDeleting || isOrdBusy;
  const isCancelled = isOrderCancelled(order);
  const isShipped = isInstantOrderShipped(order);
  const isActiveInProg = isInstantOrderActiveInProgress(order);
  const visualStatus = isCancelled ? 'cancelled' : (order.status === 'completed' ? 'completed' : (isActiveInProg ? 'claimed' : (order.status || 'open')));
  const isMine = isOrderAssignedToCurrentUser(order);
  const cleanCustomerPhone = cleanHkPhoneDigits(order.customerPhone);
  const canViewCustomerInfo = Boolean(
    isAdmin
      ? (visualStatus !== 'open')
      : (visualStatus !== 'open' && visualStatus !== 'completed' && !isCancelled && isMine)
  );
  const stops = extractStops(order);
  const dropoffDisplay = formatDropoffDisplay(order);
  const fareMode = extractFareMode(order);
  const fareDisplay = /正價\s*\+/i.test(fareMode) ? '-' : formatEstimatedFareDisplay(order.estimatedFare ?? order.estimated_fare);
  const remarks = extractRemarks(order);

  let statusHtml = '';
  if (isDeleting) {
    statusHtml = `<span class="status-pill status-cancelled"><i class="fa-solid fa-spinner fa-spin"></i> 訂單刪除中…</span>`;
  } else if (ordBusyInfo) {
    statusHtml = `<span class="status-pill status-processing"><i class="fa-solid fa-spinner fa-spin"></i> ${escapeDriverHtml(ordBusyInfo.shortLabel)}</span>`;
  } else if (isCancelled) {
    const isConverted = String(order?.cancelledBy || order?.cancelled_by || '').trim() === '即時單轉預約單';
    statusHtml = isConverted
      ? `<span class="status-pill status-booking">已轉預約單</span>`
      : `<span class="status-pill status-cancelled">已取消</span>`;
  } else if (order.status === 'completed') {
    statusHtml = `<span class="status-pill status-completed">已完成</span>`;
  } else if (isShipped) {
    statusHtml = `<span class="status-pill status-claimed">已出貨</span>`;
  } else if (order.status === 'open') {
    statusHtml = `<span class="status-pill status-open">待接單</span>`;
  } else {
    statusHtml = `<span class="status-pill status-claimed">進行中</span>`;
  }

  const { idHtml: ordIdHtml, subHtml: ordSubHtml } = buildOrderHeaderMetaHtml(order);

  const headerActionsHtml = [];
  if (isAdmin) {
    if (!isCancelled && (order.status === 'open' || isActiveInProg)) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-manage" ${isCardLocked ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="openManageModal('${escapeDriverHtml(order.bookingId)}', 'instant', '${escapeDriverHtml(order.bookingId)}', '')"`} title="管理">
           <i class="fa-solid fa-wrench"></i> 管理
         </button>`
      );
    }
    headerActionsHtml.push(
      `<button type="button" class="btn-secondary btn-header-mini" ${isCardLocked ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="copyOrderDetails('order', '${escapeDriverHtml(order.bookingId || order.id)}', '${escapeDriverHtml(order.id || '')}', this)"`} title="複製訂單資料">
         <i class="fa-regular fa-copy"></i> 複製
       </button>`
    );
  } else if (!isCancelled && !isDeleting && isActiveInProg && isMine) {
    const isInstContacted = Boolean(order.contacted || order.contactedAt || order.contactedByName);
    if (!isInstContacted) {
      headerActionsHtml.push(
        `<button type="button" class="btn-header-mini btn-header-manage" ${isOrdBusy ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="markInstantOrderContacted('${escapeDriverHtml(order.bookingId)}')"`} title="已成功聯絡">
           <i class="fa-solid fa-phone-volume"></i> 已成功聯絡
         </button>`
      );
    }
    headerActionsHtml.push(
      `<button type="button" class="btn-secondary btn-header-mini" ${isOrdBusy ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : `onclick="completeOrder('${escapeDriverHtml(order.bookingId)}')"`} title="完成">${isOrdBusy && ordBusyInfo.action === 'complete' ? '<i class="fa-solid fa-spinner fa-spin"></i> 完成中…' : '完成'}</button>`
    );
  }

  const auditEntries = isAdmin ? getOrderAuditEntries(order) : [];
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

  const stopsHtml = stops.map((st, idx) =>
    `<div class="route-row"><span class="dot-stop">途${idx + 1}</span><span>${escapeDriverHtml(st)}</span></div>`
  ).join('');

  const remarksRowHtml = remarks
    ? `<div class="info-row">
         <span class="info-label">備註</span>
         <span class="info-val">${escapeDriverHtml(remarks)}</span>
       </div>`
    : '';

  const customerSection = buildCustomerInfoBoxHtml(order, canViewCustomerInfo);

  function isOrderOnlyAdminSelfFollow(ord) {
    if (!ord) return false;
    if (ord.claimedByAdmin === true || ord.claimedByAdmin === 'true') return true;
    const claimedId = String(ord.claimedBy?.id || '').trim();
    const claimedName = String(ord.claimedBy?.name || '').trim();
    if (!claimedId && !claimedName) return false;
    const logs = Array.isArray(ord.reassignmentLogs)
      ? ord.reassignmentLogs
      : (Array.isArray(ord.reassignment_logs) ? ord.reassignment_logs : []);
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      const item = logs[i];
      if (!item) continue;
      const txt = typeof item === 'string' ? item.trim() : String(item.text || item.note || '').trim();
      const k = typeof item === 'object' ? String(item.kind || '').trim().toLowerCase() : '';
      if (k === 'assign' || k === 'reassign' || /^(?:已指派|已改派)/.test(txt)) {
        return false;
      }
      if (k === 'follow' || /^已接手跟進/.test(txt) || /（配對中）/.test(txt)) {
        return true;
      }
      if (k === 'claim' || /^已接單/.test(txt)) {
        if (/（司機接單）/.test(txt)) return false;
        const isAdminProf = availableDrivers.some(d =>
          String(d.role || '').toLowerCase() === 'admin' &&
          ((claimedId && String(d.id || '') === claimedId) || (claimedName && String(d.name || '') === claimedName))
        );
        return isAdminProf;
      }
    }
    if (ord.isBookingOrder || ord.orderType === 'booking') {
      const isAdminProf = availableDrivers.some(d =>
        String(d.role || '').toLowerCase() === 'admin' &&
        ((claimedId && String(d.id || '') === claimedId) || (claimedName && String(d.name || '') === claimedName))
      );
      if (isAdminProf) return true;
    }
    return false;
  }

  let driverTrackSection = '';
  if (order.status !== 'open' && order.claimedBy && !isOrderOnlyAdminSelfFollow(order)) {
    driverTrackSection = buildDriverTrackSectionHtml(
      order,
      'instant',
      order.claimedBy.name,
      order.claimedBy.plate || '無車牌',
      order.claimedBy.phone,
      ''
    );
  }

  const extraDetailsSection = buildExtraDetailsSection(order);

  let actionsHtml = '';
  if (isDeleting) {
    actionsHtml = '';
  } else if (ordBusyInfo && ordBusyInfo.action === 'claim') {
    actionsHtml = `
      <div class="action-row">
        <button type="button" class="btn-accept" disabled style="opacity:0.75; cursor:not-allowed;">
          <i class="fa-solid fa-spinner fa-spin"></i> 接單中…
        </button>
      </div>
    `;
  } else if (!isCancelled && order.status === 'open') {
    const carEligibility = evaluateDriverCarEligibility(currentUser, order);
    if (carEligibility.allowed) {
      actionsHtml = `
        <div class="action-row">
          <button type="button" class="btn-accept" ${isOrdBusy ? 'disabled style="opacity:0.65; cursor:not-allowed;"' : `onclick="claimOrder('${escapeDriverHtml(order.bookingId)}')"`}>
            <i class="fa-solid ${isOrdBusy ? 'fa-spinner fa-spin' : 'fa-bolt'}"></i> ${isOrdBusy ? escapeDriverHtml(ordBusyInfo.shortLabel) : '立即接單'}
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
  } else if (!isCancelled && isActiveInProg) {
    if (canViewCustomerInfo) {
      actionsHtml = buildContactActionRowsHtml(order);
    }
  }

  const isManualCalOrder = Boolean(
    order.isManualCalendarBooking ||
    String(order.dropoff || '').trim() === '日曆手動單'
  );
  const isBookingCardOrder = Boolean(
    order.isBookingOrder ||
    order.orderType === 'booking' ||
    isManualCalOrder
  );
  const schedFromRemMatch = String(order.remarks || '').match(/^\[預約單\s+([^\]]+)\]/);
  const bookingTimeVal = normalize24HourTimeStr(
    [order.date, order.time].filter(Boolean).join(' ') ||
    order.startDisplay ||
    (schedFromRemMatch && schedFromRemMatch[1] ? schedFromRemMatch[1].trim() : '')
  );
  const bookingTimeBoxHtml = (isBookingCardOrder && bookingTimeVal)
    ? buildBookingTimeBoxHtml(order, bookingTimeVal)
    : '';
  const stripContactForDriverDone = (txt) => String(txt || '')
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:👤\s*(?:聯絡人|Contact)|📞\s*(?:電話|Phone)|聯絡人[：:]|電話[：:])/i.test(line))
    .join('\n')
    .replace(/(?:\+?852[\s-]?)?[456789]\d{3}[\s-]?\d{4}/g, '[已隱藏]')
    .trim();
  const rawManualTitle = String(order.summary || order.pickup || '（無標題日曆預約）').trim();
  const rawManualDesc = String(order.manualDescription || order.customerMessage || '').trim();
  const manualTitleText = (!isAdmin && visualStatus === 'completed') ? stripContactForDriverDone(rawManualTitle) : rawManualTitle;
  const manualDescText = (!isAdmin && visualStatus === 'completed') ? stripContactForDriverDone(rawManualDesc) : rawManualDesc;

  const orderKey = getOrderUniqueKey(order);
  const hasOrderModifiedUnread = Boolean(isAdmin && order.modifiedUnread && !isCancelled && order.status !== 'completed');
  const orderModSummaryList = Array.isArray(order.modifiedSummary) ? order.modifiedSummary : [];
  const orderModByName = String(order.modifiedBy || '').trim();
  const isOrderStaffMod = Boolean(orderModByName && orderModByName !== '自助修改');
  const orderModBadgeLabel = isOrderStaffMod ? `由 ${orderModByName} 修改` : '客人已修改';
  const orderModTitleLabel = isOrderStaffMod ? `訂單已修改 · 由 ${orderModByName} 修改` : '客人已修改訂單內容';

  const orderTestBadgeHtml = isTestOrderClient(order)
    ? `<span class="booking-modified-badge" style="background:rgba(168,85,247,0.18); color:#A855F7; border-color:rgba(168,85,247,0.55); font-weight:900;">🧪 測試</span>`
    : '';
  const orderModifiedBadgeHtml = hasOrderModifiedUnread
    ? `<span class="booking-modified-badge"><i class="fa-solid fa-pen-to-square"></i> ${escapeDriverHtml(orderModBadgeLabel)}</span>`
    : '';

  const orderModifiedBoxHtml = hasOrderModifiedUnread
    ? `<div class="booking-modified-box">
         <div class="booking-modified-header">
           <span class="booking-modified-title">
             <i class="fa-solid fa-pen-to-square"></i> ${escapeDriverHtml(orderModTitleLabel)}${order.modifiedTimeText ? `（${escapeDriverHtml(order.modifiedTimeText)}）` : ''}
           </span>
           <button type="button" class="btn-secondary" style="padding:3px 9px;" onclick="acknowledgeInstantOrderModified('${escapeDriverHtml(orderKey)}')">
             已知悉
           </button>
         </div>
         <div class="booking-modified-list">
           ${orderModSummaryList.map(line => `<div>· ${escapeDriverHtml(line)}</div>`).join('')}
         </div>
       </div>`
    : '';

  const orderDeletingBannerHtml = isDeleting
    ? `<div class="booking-modified-box" style="background:rgba(239,68,68,0.14); border-color:rgba(239,68,68,0.7);">
         <div class="booking-modified-header" style="margin-bottom:0;">
           <span class="booking-modified-title">
             <i class="fa-solid fa-spinner fa-spin"></i> 訂單刪除中… 請稍候
           </span>
         </div>
       </div>`
    : (ordBusyInfo
        ? `<div class="booking-modified-box order-busy-banner">
             <div class="booking-modified-header" style="margin-bottom:0;">
               <span class="booking-modified-title">
                 <i class="fa-solid fa-spinner fa-spin"></i> ${escapeDriverHtml(ordBusyInfo.detail)} 請稍候
               </span>
             </div>
           </div>`
        : '');

  return `
    <div class="order-card ${escapeDriverHtml(visualStatus)} ${hasOrderModifiedUnread ? 'has-modified-unread' : ''} ${isCardLocked ? 'is-busy-processing' : ''}" ${isDeleting ? 'style="opacity:0.78;"' : ''}>
      <div class="order-header">
        <div class="order-header-top">
          <div class="order-header-left">
            ${ordIdHtml}
            ${headerActionsHtml.join('')}
          </div>
          <div class="order-header-right">
            ${orderTestBadgeHtml}
            ${orderModifiedBadgeHtml}
            ${statusHtml}
          </div>
        </div>
        ${ordSubHtml}
      </div>

      ${orderDeletingBannerHtml}
      ${orderModifiedBoxHtml}
      ${auditSectionHtml}
      ${driverTrackSection}
      ${bookingTimeBoxHtml}

      ${isManualCalOrder
        ? `<div class="route-box">
             <div class="route-row" style="font-weight:800; align-items:flex-start;">
               <span style="white-space:pre-wrap; word-break:break-word;">${escapeDriverHtml(manualTitleText)}</span>
             </div>
             ${manualDescText
               ? `<div class="route-row" style="align-items:flex-start; opacity:0.9;">
                    <span style="white-space:pre-wrap; word-break:break-word;">${escapeDriverHtml(manualDescText)}</span>
                  </div>`
               : ''}
           </div>`
        : `<div class="route-box">
             <div class="route-row"><span class="dot-start">起</span><span>${escapeDriverHtml(order.pickup)}</span>${renderPickupGpsMapBtn(order, order.pickup)}</div>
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
                 <span class="fare-highlight">${escapeDriverHtml(fareDisplay)}</span>
               </div>
             </div>
             ${remarksRowHtml}
           </div>

           ${extraDetailsSection}`}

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

  const cleanClaimId = String(bookingId || '').trim().replace(/^#/, '');
  const busyKey = beginOrderBusy('instant', [cleanClaimId, targetOrder?.id], cleanClaimId, 'claim', '接單中…', `訂單 #${cleanClaimId} 接單處理中…`);
  if (!busyKey) return;

  const prevOrdersSnapshot = orders.slice();
  const prevTab = currentTab;
  const nowIso = new Date().toISOString();
  orders = orders.map(o => {
    if (String(o.bookingId || o.booking_id) !== String(bookingId)) return o;
    return Object.assign({}, o, {
      status: isCurrentUserAdmin() ? 'matching' : 'matched',
      statusBucket: 'claimed',
      claimedBy: {
        id: currentUser.id,
        name: currentUser.name || '',
        phone: currentUser.phone || '',
        plate: currentUser.plate || ''
      },
      claimedAt: formatNowHkShort(),
      claimedAtIso: nowIso
    });
  });
  recordLocalOrderAudit(bookingId, 'claimed', currentUser.name);
  switchTab('claimed');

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
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      endOrderBusy(busyKey);
      orders = prevOrdersSnapshot;
      switchTab(prevTab);
      alert(data.error || '接單失敗，訂單可能已被接走');
      await refreshInstantOrdersOnly();
      return;
    }
    if (data.order) {
      orders = orders.map(o => String(o.bookingId || o.booking_id) === String(bookingId) ? data.order : o);
    }
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`訂單 #${cleanClaimId} 已接單`);
    refreshInstantOrdersOnly();
  } catch (e) {
    endOrderBusy(busyKey);
    orders = prevOrdersSnapshot;
    switchTab(prevTab);
    renderOrders();
    alert('接單請求失敗，請稍後再試');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function claimBookingOrder(bookingId, eventId) {
  if (!currentUser) return;
  const targetCode = String(currentUser.loginCode || currentUser.id || '').trim();
  const actorPhone = getCurrentActorPhone();
  const patch = {
    dispatchStatus: 'assigned',
    claimedByAdmin: isCurrentUserAdmin(),
    followedByName: currentUser.name || '',
    followedAt: formatNowHkShort(),
    assignedDriverId: currentUser.id,
    assignedDriverLoginCode: targetCode,
    assignedDriverName: currentUser.name,
    assignedDriverPlate: currentUser.plate || '',
    assignedDriverPhone: currentUser.phone || '',
    assignedAtIso: new Date().toISOString()
  };
  const displayBkId = String(bookingId || eventId || '').trim().replace(/^#/, '');
  const busyKey = beginOrderBusy('booking', [eventId, bookingId], displayBkId, 'claim', '接單中…', `預約單 #${displayBkId} 接單處理中…`);
  if (!busyKey) return;

  const prevBookingsSnapshot = bookings.slice();
  const prevTab = currentTab;
  updateLocalBookingMeta(eventId, patch);
  updateLocalBookingMeta(bookingId, patch);
  acknowledgeNewBooking(eventId || bookingId, true);
  markBookingJustClaimedPin(bookingId, eventId);
  bookings = bookings.map(bk => {
    const match = (eventId && String(bk.id || '') === String(eventId)) || (bookingId && String(bk.bookingId || '') === String(bookingId));
    return match ? Object.assign({}, bk, patch, { newBookingUnread: false, releasedPinUnread: false }) : bk;
  });
  if (isCurrentUserAdmin()) {
    switchTab('claimed');
  } else {
    renderOrders();
  }

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'update_booking',
        subAction: 'claim',
        driverId: currentUser.id,
        adminId: currentUser.id,
        actorPhone: actorPhone,
        bookingId,
        eventId,
        targetDriverLoginCode: targetCode
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      endOrderBusy(busyKey);
      removeLocalBookingMeta(eventId, bookingId);
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
      bookings = prevBookingsSnapshot;
      switchTab(prevTab);
      alert(data.error || '預約單接單失敗');
      await refreshOrders();
      return;
    }
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`預約單 #${displayBkId} 已接手跟進`);
    refreshOrders();
  } catch (e) {
    endOrderBusy(busyKey);
    removeLocalBookingMeta(eventId, bookingId);
    acknowledgeJustClaimedBooking(eventId, bookingId, true);
    bookings = prevBookingsSnapshot;
    switchTab(prevTab);
    renderOrders();
    alert('預約單接單請求失敗，請稍後再試');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function adminAssignOrder(bookingId, targetDriverLoginCode, mode = 'assign') {
  if (!isCurrentUserAdmin()) return;
  const driver = findDriverByCode(targetDriverLoginCode);
  const driverLabel = driver?.name || targetDriverLoginCode;
  const apiAction = mode === 'reassign' ? 'reassign' : 'assign';
  const actionLabel = mode === 'reassign' ? '改派' : '派單';
  const adminPhone = getCurrentActorPhone();
  const cleanBid = String(bookingId || '').trim().replace(/^#/, '');
  const busyKey = beginOrderBusy(
    'instant',
    [cleanBid],
    cleanBid,
    apiAction,
    `${actionLabel}中…`,
    `訂單 #${cleanBid} 正在${actionLabel}給 ${driverLabel}…`
  );
  if (!busyKey) return;
  renderOrders();

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: apiAction,
        adminId: currentUser.id,
        adminName: currentUser.name || '',
        adminPhone: adminPhone,
        dispatcherPhone: adminPhone,
        bookingId,
        targetDriverLoginCode
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      endOrderBusy(busyKey);
      renderOrders();
      alert(data.error || '指派失敗');
      return;
    }
    recordLocalOrderAudit(bookingId, 'claimed', driverLabel);
    await refreshOrders();
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`訂單 #${cleanBid} 已${actionLabel}給 ${driverLabel}`);
  } catch (e) {
    endOrderBusy(busyKey);
    renderOrders();
    alert('指派請求失敗');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function adminUpdateBooking(bookingId, eventId, subAction, targetDriverLoginCode = '') {
  if (!currentUser) return;
  if (subAction === 'release' && !confirm(`確定要放出預約單 #${bookingId || eventId} 嗎？`)) return;
  if (subAction === 'contacted' && !confirm(`確定已成功聯絡預約單 #${bookingId || eventId} 嘅客人嗎？`)) return;
  if (subAction === 'shipped' && !confirm(`確定要將預約單 #${bookingId || eventId} 標記為已出貨嗎？`)) return;
  if (subAction === 'cancel' && !confirm('確定要取消嗎？')) return;

  const targetDriver = targetDriverLoginCode ? findDriverByCode(targetDriverLoginCode) : null;
  const actorPhone = getCurrentActorPhone();
  const actorName = String(currentUser.name || '').trim();

  const isCancelAction = subAction === 'cancel';
  const targetBid = String(bookingId || '').trim().replace(/^#/, '');
  const targetEid = String(eventId || '').trim();
  const matchedBkBefore = isCancelAction
    ? bookings.find(bk => {
        const bId = String(bk?.bookingId || '').trim().replace(/^#/, '');
        const eId = String(bk?.id || '').trim();
        return (targetEid && eId === targetEid) || (targetBid && (bId === targetBid || eId === targetBid));
      })
    : null;
  const displayBkCode = String(matchedBkBefore?.bookingId || targetBid || targetEid).trim().replace(/^#/, '');
  const cancelDisplayId = displayBkCode;
  let deletingEntryKey = '';
  let busyEntryKey = '';
  let successToastMsg = '';

  if (isCancelAction) {
    if (
      (targetEid && deletingOrderKeys.has(`bk:${normalizeDeleteKey(targetEid)}`)) ||
      (targetBid && deletingOrderKeys.has(`bk:${normalizeDeleteKey(targetBid)}`))
    ) {
      return;
    }
    deletingEntryKey = beginOrderDeleting('booking', [targetEid, targetBid], cancelDisplayId, {
      bookingSnapshot: matchedBkBefore || null
    });
    renderOrders();
  } else {
    const targetDriverLabel = targetDriver?.name || targetDriverLoginCode || '';
    const subActionCopyMap = {
      assign: { short: '派單中…', detail: `預約單 #${displayBkCode} 正在派單給 ${targetDriverLabel}…`, ok: `預約單 #${displayBkCode} 已派單給 ${targetDriverLabel}` },
      reassign: { short: '改派中…', detail: `預約單 #${displayBkCode} 正在改派給 ${targetDriverLabel}…`, ok: `預約單 #${displayBkCode} 已改派給 ${targetDriverLabel}` },
      release: { short: '放出中…', detail: `預約單 #${displayBkCode} 放出處理中…`, ok: `預約單 #${displayBkCode} 已放出` },
      contacted: { short: '更新中…', detail: `預約單 #${displayBkCode} 標記已聯絡中…`, ok: `預約單 #${displayBkCode} 已標記成功聯絡` },
      shipped: { short: '出貨中…', detail: `預約單 #${displayBkCode} 標記已出貨中…`, ok: `預約單 #${displayBkCode} 已標記出貨` },
      complete: { short: '完成中…', detail: `預約單 #${displayBkCode} 標記已完成中…`, ok: `預約單 #${displayBkCode} 已完成` },
      claim: { short: '接單中…', detail: `預約單 #${displayBkCode} 接單處理中…`, ok: `預約單 #${displayBkCode} 已接手跟進` }
    };
    const copy = subActionCopyMap[subAction] || { short: '處理中…', detail: `預約單 #${displayBkCode} 處理中…`, ok: `預約單 #${displayBkCode} 已更新` };
    successToastMsg = copy.ok;
    busyEntryKey = beginOrderBusy('booking', [targetEid, targetBid], displayBkCode, subAction, copy.short, copy.detail);
    if (!busyEntryKey) return;
    renderOrders();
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
        actorPhone: actorPhone,
        adminPhone: actorPhone,
        shippedByName: actorName,
        shippedByPhone: actorPhone,
        bookingId,
        eventId,
        targetDriverLoginCode
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      if (isCancelAction && deletingEntryKey) {
        endOrderDeleting(deletingEntryKey, false);
      }
      if (busyEntryKey) {
        endOrderBusy(busyEntryKey);
      }
      renderOrders();
      alert(data.error || '更新預約單失敗');
      await refreshOrders();
      return;
    }

    if (subAction === 'assign' || subAction === 'reassign') {
      const patch = {
        dispatchStatus: 'assigned',
        claimedByAdmin: false,
        assignedDriverId: targetDriver?.id || '',
        assignedDriverLoginCode: targetDriver?.loginCode || targetDriverLoginCode,
        assignedDriverName: targetDriver?.name || targetDriverLoginCode,
        assignedDriverPlate: targetDriver?.plate || '',
        assignedDriverPhone: targetDriver?.phone || '',
        assignedAtIso: new Date().toISOString()
      };
      updateLocalBookingMeta(eventId, patch);
      updateLocalBookingMeta(bookingId, patch);
      clearAdminUnshippedReminderLocal(eventId, bookingId);
    } else if (subAction === 'release') {
      knownInProgressMap.forEach((dispVal, mapKey) => {
        if (!mapKey.startsWith('bk:')) return;
        const cleanRaw = normalizeDeleteKey(mapKey.replace(/^bk:/, ''));
        const cleanDisp = normalizeDeleteKey(dispVal);
        if (
          (targetEid && (cleanRaw === normalizeDeleteKey(targetEid) || cleanDisp === normalizeDeleteKey(targetEid))) ||
          (targetBid && (cleanRaw === normalizeDeleteKey(targetBid) || cleanDisp === normalizeDeleteKey(targetBid)))
        ) {
          knownInProgressMap.delete(mapKey);
        }
      });
      removeLocalBookingMeta(eventId, bookingId);
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
      clearSeenBadgeKeyForBucket('bookings', eventId);
      clearSeenBadgeKeyForBucket('bookings', bookingId);
    } else if (subAction === 'cancel') {
      if (deletingEntryKey) {
        endOrderDeleting(deletingEntryKey, true);
      }
      bookings = bookings.filter(bk => {
        const bId = String(bk?.bookingId || '').trim().replace(/^#/, '');
        const eId = String(bk?.id || '').trim();
        return !((targetEid && eId === targetEid) || (targetBid && (bId === targetBid || eId === targetBid)));
      });
      if (matchedBkBefore) {
        const nowIso = new Date().toISOString();
        const cancelledEntry = Object.assign({}, matchedBkBefore, {
          isBookingOrder: true,
          orderType: 'booking',
          status: 'cancelled',
          dispatchStatus: 'cancelled',
          statusBucket: 'cancelled',
          cancelledAt: formatNowHkShort(),
          cancelledAtIso: nowIso,
          cancelledBy: actorName || '同事',
          eventAtIso: nowIso
        });
        const existingIdx = orders.findIndex(o => String(o?.bookingId || o?.booking_id || '').replace(/^#/, '') === cancelDisplayId);
        if (existingIdx !== -1) {
          orders[existingIdx] = cancelledEntry;
        } else {
          orders = [cancelledEntry, ...orders];
        }
      }
      removeLocalBookingMeta(eventId, bookingId);
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
      clearAdminUnshippedReminderLocal(eventId, bookingId);
      clearDriverBookingContactReminderLocal(eventId, bookingId);
      renderOrders();
      notifySelfOrderCancelled(cancelDisplayId);
    } else if (subAction === 'contacted') {
      const nowContactIso = data.booking?.contactedAtIso || new Date().toISOString();
      const patch = {
        dispatchStatus: 'contacted',
        contacted: true,
        contactedByName: data.booking?.contactedByName || actorName,
        contactedAt: data.booking?.contactedAt || formatNowHkShort(),
        contactedAtIso: nowContactIso
      };
      updateLocalBookingMeta(eventId, patch);
      updateLocalBookingMeta(bookingId, patch);
      clearDriverBookingContactReminderLocal(eventId, bookingId);
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
      if (!isCurrentUserAdmin()) {
        switchTab('claimed');
      }
    } else if (subAction === 'shipped') {
      const patch = {
        dispatchStatus: 'shipped',
        shippedByName: data.booking?.shippedByName || actorName,
        shippedByPhone: data.booking?.shippedByPhone || actorPhone,
        shippedAt: data.booking?.shippedAt || formatNowHkShort()
      };
      updateLocalBookingMeta(eventId, patch);
      updateLocalBookingMeta(bookingId, patch);
      clearAdminUnshippedReminderLocal(eventId, bookingId);
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
      dismissPendingVoiceAlertBanner();
    } else if (subAction === 'complete') {
      acknowledgeJustClaimedBooking(eventId, bookingId, true);
    }

    if (isCancelAction) {
      refreshOrders();
    } else {
      await refreshOrders();
      if (busyEntryKey) {
        endOrderBusy(busyEntryKey);
        busyEntryKey = '';
      }
      renderOrders();
      if (successToastMsg) showSuccessToast(successToastMsg);
    }
  } catch (e) {
    if (isCancelAction && deletingEntryKey) {
      endOrderDeleting(deletingEntryKey, false);
    }
    if (busyEntryKey) {
      endOrderBusy(busyEntryKey);
      busyEntryKey = '';
    }
    renderOrders();
    alert('更新預約單請求失敗');
  } finally {
    if (busyEntryKey) {
      endOrderBusy(busyEntryKey);
    }
  }
}

async function shippedOrder(bookingId) {
  if (!isCurrentUserAdmin()) return;
  const targetId = String(bookingId || '').trim();
  if (!targetId) return;
  if (!confirm(`確定要將訂單 #${targetId} 標記為已出貨嗎？`)) return;

  const actorName = String(currentUser.name || currentUser.loginCode || currentUser.id || '管理員').trim();
  const actorPhone = getCurrentActorPhone();

  const busyKey = beginOrderBusy('instant', [targetId], targetId, 'shipped', '出貨中…', `訂單 #${targetId} 標記已出貨中…`);
  if (!busyKey) return;

  const prevOrdersSnapshot = orders.slice();
  setInstantOrderShippedLocal(targetId, actorName, actorPhone);
  recordLocalOrderAudit(targetId, 'shipped', actorName);
  orders = orders.map(o => {
    if (String(o.bookingId || o.booking_id) !== targetId) return o;
    return Object.assign({}, o, {
      status: 'shipped',
      shippedAt: formatNowHkShort(),
      shippedBy: actorName
    });
  });
  switchTab('claimed');

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'shipped',
        status: 'shipped',
        adminId: currentUser.id,
        shippedBy: actorName,
        shippedByName: actorName,
        shippedByPhone: actorPhone,
        dispatcherPhone: actorPhone,
        adminPhone: actorPhone,
        bookingId: targetId
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      endOrderBusy(busyKey);
      clearInstantOrderShippedLocal(targetId);
      orders = prevOrdersSnapshot;
      renderOrders();
      alert(data.error || '標記已出貨失敗，請重試。');
      return;
    }
    if (data.order) {
      orders = orders.map(o => String(o.bookingId || o.booking_id) === targetId ? data.order : o);
    }
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`訂單 #${targetId} 已標記出貨`);
    refreshInstantOrdersOnly();
  } catch (e) {
    endOrderBusy(busyKey);
    clearInstantOrderShippedLocal(targetId);
    orders = prevOrdersSnapshot;
    renderOrders();
    alert('網絡錯誤，未能標記已出貨，請稍後再試');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function releaseOrder(bookingId) {
  if (!isCurrentUserAdmin()) return;
  if (!confirm('確定要放出訂單並重新放回待接即時單嗎？')) return;
  const displayRelId = String(bookingId || '').trim().replace(/^#/, '');
  const busyKey = beginOrderBusy('instant', [displayRelId], displayRelId, 'release', '放出中…', `訂單 #${displayRelId} 放出處理中…`);
  if (!busyKey) return;
  renderOrders();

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
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      endOrderBusy(busyKey);
      renderOrders();
      alert(data.error || '放出訂單失敗');
      return;
    }
    const cleanRelBid = normalizeDeleteKey(bookingId);
    knownInProgressMap.forEach((dispVal, mapKey) => {
      if (!mapKey.startsWith('ord:')) return;
      const cleanRaw = normalizeDeleteKey(mapKey.replace(/^ord:/, ''));
      const cleanDisp = normalizeDeleteKey(dispVal);
      if (cleanRelBid && (cleanRaw === cleanRelBid || cleanDisp === cleanRelBid)) {
        knownInProgressMap.delete(mapKey);
      }
    });
    clearInstantOrderShippedLocal(bookingId);
    clearSeenBadgeKeyForBucket('open', bookingId);
    await refreshOrders();
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`訂單 #${displayRelId} 已放出`);
  } catch (e) {
    endOrderBusy(busyKey);
    renderOrders();
    alert('放出訂單請求失敗');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function markInstantOrderContacted(bookingId) {
  if (!currentUser || !bookingId) return;
  if (!confirm(`確定已成功聯絡訂單 #${bookingId} 嘅客人嗎？`)) return;
  const actorName = String(currentUser.name || currentUser.loginCode || '司機').trim();
  recordLocalOrderAudit(bookingId, 'contacted', actorName);
  orders = orders.map(o => {
    if (String(o.bookingId || o.booking_id) !== String(bookingId)) return o;
    return Object.assign({}, o, {
      contacted: true,
      contactedByName: actorName,
      contactedAt: formatNowHkShort()
    });
  });
  renderOrders();
}
window.markInstantOrderContacted = markInstantOrderContacted;

async function completeOrder(bookingId, options = {}) {
  if (!currentUser) return;
  if (isInstantOrderOpenStatus(bookingId)) {
    alert('待接單狀態禁止直接完成，請先接單或派單。');
    return;
  }

  const actorName = String(currentUser.name || currentUser.loginCode || currentUser.id || '系統').trim();
  const adminActor = isCurrentUserAdmin();
  const payload = {
    action: 'complete',
    bookingId,
    completedBy: actorName,
    completedByName: actorName
  };
  if (adminActor) {
    payload.adminId = currentUser.id;
    payload.completedByAdmin = true;
    payload.completedByAdminName = actorName;
  } else {
    payload.driverId = currentUser.id;
  }

  const targetStr = String(bookingId || '').trim();
  const displayCompId = targetStr.replace(/^#/, '');
  const busyKey = beginOrderBusy('instant', [displayCompId], displayCompId, 'complete', '完成中…', `訂單 #${displayCompId} 標記已完成中…`);
  if (!busyKey) return;

  const prevOrdersSnapshot = orders.slice();
  orders = orders.map(o => {
    if (![o?.bookingId, o?.booking_id, o?.id].some(v => String(v || '').trim() === targetStr)) return o;
    return Object.assign({}, o, {
      status: 'completed',
      completedAt: formatNowHkShort(),
      completedBy: actorName
    });
  });
  renderOrders();

  try {
    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      endOrderBusy(busyKey);
      orders = prevOrdersSnapshot;
      renderOrders();
      alert(data.error || '更新失敗');
      return;
    }
    const matchedOrder = prevOrdersSnapshot.find(o => {
      return targetStr && [o?.bookingId, o?.booking_id, o?.id].some(v => String(v || '').trim() === targetStr);
    });
    const keysToRecord = Array.from(new Set([
      targetStr,
      String(matchedOrder?.bookingId || '').trim(),
      String(matchedOrder?.booking_id || '').trim(),
      String(matchedOrder?.id || '').trim()
    ].filter(Boolean)));
    keysToRecord.forEach(k => {
      clearInstantOrderShippedLocal(k);
      recordLocalOrderAudit(k, 'completed', actorName, '', {
        byAdmin: Boolean(adminActor || options?.fromAdminManage)
      });
    });
    endOrderBusy(busyKey);
    renderOrders();
    showSuccessToast(`訂單 #${displayCompId} 已完成`);
    refreshInstantOrdersOnly();
  } catch (e) {
    endOrderBusy(busyKey);
    orders = prevOrdersSnapshot;
    renderOrders();
    alert('更新請求失敗');
  } finally {
    endOrderBusy(busyKey);
  }
}

async function cancelOrder(bookingId) {
  if (!isCurrentUserAdmin()) return;
  const targetBid = String(bookingId || '').trim().replace(/^#/, '');
  if (!targetBid) return;
  if (deletingOrderKeys.has(`ord:${normalizeDeleteKey(targetBid)}`)) return;
  if (!confirm('確定要取消嗎？')) return;

  const matchedOrderBefore = orders.find(o => {
    const cands = [o?.bookingId, o?.booking_id, o?.id].map(normalizeDeleteKey).filter(Boolean);
    return cands.includes(normalizeDeleteKey(targetBid));
  });
  const deletingEntryKey = beginOrderDeleting(
    'instant',
    [targetBid, matchedOrderBefore?.id],
    targetBid,
    { orderSnapshot: matchedOrderBefore || null }
  );
  renderOrders();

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
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      endOrderDeleting(deletingEntryKey, false);
      renderOrders();
      alert(data.error || '取消訂單失敗');
      return;
    }

    endOrderDeleting(deletingEntryKey, true);
    const nowIso = new Date().toISOString();
    orders = orders.map(o => {
      const cands = [o?.bookingId, o?.booking_id, o?.id].map(normalizeDeleteKey).filter(Boolean);
      if (!cands.includes(normalizeDeleteKey(targetBid))) return o;
      return Object.assign({}, o, {
        status: 'cancelled',
        cancelledAt: formatNowHkShort(),
        cancelledAtIso: nowIso,
        cancelledBy: currentUser.name
      });
    });
    clearInstantOrderShippedLocal(bookingId);
    recordLocalOrderAudit(bookingId, 'cancelled', currentUser.name);
    renderOrders();
    notifySelfOrderCancelled(targetBid);
    refreshInstantOrdersOnly();
  } catch (e) {
    endOrderDeleting(deletingEntryKey, false);
    renderOrders();
    alert('取消訂單請求失敗');
  }
}

document.addEventListener('keydown', function(event) {
  if (event.key === 'Escape') {
    const changePinBackdrop = document.getElementById('change-pin-modal-backdrop');
    if (changePinBackdrop && !changePinBackdrop.classList.contains('hidden')) {
      closeChangePinModal();
      return;
    }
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

window.addEventListener('pageshow', function() {
  isVerifyingDriverAdminPin = false;
  const pinErrEl = document.getElementById('driver-admin-pin-error');
  const pinLocked = Boolean(pinErrEl && /已鎖定/.test(pinErrEl.textContent || ''));
  if (!pinLocked) {
    const pinInp = document.getElementById('driver-admin-pin-input');
    const pinBtn = document.getElementById('driver-admin-pin-submit-btn');
    const pinCancelBtn = document.querySelector('#driver-admin-pin-backdrop .pin-modal-actions .btn-secondary');
    if (pinInp) pinInp.disabled = false;
    if (pinCancelBtn) pinCancelBtn.disabled = false;
    if (pinBtn) {
      pinBtn.disabled = false;
      pinBtn.innerHTML = pinBtn.dataset.origHtml || '確認進入';
    }
    setInlineLoadingHint('driver-admin-pin-loading-hint', pinBtn, '');
  }
  if (currentUser) {
    refreshOrders();
  }
});

window.addEventListener('storage', function(event) {
  if (event.key === DRIVERS_STORAGE_KEY) {
    syncAvailableDriversFromData({});
  }
});

document.addEventListener('DOMContentLoaded', function() {
  ensureLoadingUiStyles();
  renameCompletedTabToRecords();
  syncDriverAdminButtonVisibility();
  syncAdminSoundSettingsVisibility();
  ensureAudioOutputModeUI();
  syncAudioOutputModeUI();
  syncChangePinSettingsVisibility();
});

registerAppServiceWorker();
loadState();
if (currentUser) {
  enterDashboard();
} else {
  setDriverAdminButtonHidden(true);
}


/* ===== 管理員內部落單 Tab 邏輯 ===== */
let internalOrderType = 'instant';
let isSubmittingInternalOrder = false;

function initInternalOrderFormDefaults() {
  const dateEl = document.getElementById('io-date');
  const timeEl = document.getElementById('io-time');
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const todayStr = `${yyyy}-${mm}-${dd}`;
  if (dateEl && !dateEl.value) {
    dateEl.min = todayStr;
    dateEl.value = todayStr;
  }
  if (timeEl && !timeEl.value) {
    const later = new Date(now.getTime() + 30 * 60 * 1000);
    timeEl.value = `${String(later.getHours()).padStart(2, '0')}:${String(later.getMinutes()).padStart(2, '0')}`;
  }
  onInternalFareModeChange();
  onInternalCarChange();
  updateInternalTunnelSummary();
  updateInternalMoreSummary();
  updateInternalFlightFieldVisibility();
}

function setInternalOrderType(type) {
  internalOrderType = type === 'booking' ? 'booking' : 'instant';
  const instBtn = document.getElementById('io-type-instant');
  const bkBtn = document.getElementById('io-type-booking');
  const dtWrap = document.getElementById('io-booking-datetime-wrap');
  if (instBtn) instBtn.classList.toggle('active', internalOrderType === 'instant');
  if (bkBtn) bkBtn.classList.toggle('active', internalOrderType === 'booking');
  if (dtWrap) dtWrap.classList.toggle('hidden', internalOrderType !== 'booking');
  if (internalOrderType === 'booking') initInternalOrderFormDefaults();
  updateInternalFlightFieldVisibility();
}

function onInternalFareModeChange() {
  const selected = document.querySelector('input[name="io_fare_mode"]:checked');
  const mode = selected ? selected.value : '85折';
  const surBox = document.getElementById('io-surcharge-box');
  const fixBox = document.getElementById('io-fixed-fare-box');
  const surInp = document.getElementById('io-surcharge-input');
  const fixInp = document.getElementById('io-fixed-fare-input');
  if (surBox) surBox.classList.toggle('hidden', mode !== '正價加錢');
  if (fixBox) fixBox.classList.toggle('hidden', mode !== '一口價');
  if (mode === '正價加錢' && surInp) setTimeout(() => surInp.focus(), 50);
  if (mode === '一口價' && fixInp) setTimeout(() => fixInp.focus(), 50);
  updateInternalMoreSummary();
}

function onInternalCarChange() {
  const selected = document.querySelector('input[name="io_car_type"]:checked');
  const car = selected ? selected.value : '豐田混能的士';
  const upgBox = document.getElementById('io-car-upgrade-box');
  const yesLbl = document.getElementById('io-upg-yes-label');
  const noLbl = document.getElementById('io-upg-no-label');
  const hasUpg = (car === '豐田混能的士' || car === 'MAXUS MIFA 7');
  if (upgBox) upgBox.classList.toggle('hidden', !hasUpg);
  if (car === '豐田混能的士') {
    if (yesLbl) yesLbl.textContent = '接受混能以上任何車款';
    if (noLbl) noLbl.textContent = '只接受豐田混能的士';
  } else if (car === 'MAXUS MIFA 7') {
    if (yesLbl) yesLbl.textContent = '接受任何五/六人車款';
    if (noLbl) noLbl.textContent = '只接受 MAXUS MIFA 7';
  }
  updateInternalMoreSummary();
}

function resetInternalOrderForm() {
  stopInternalRouteVoiceInput();
  setInternalRouteHelper('');
  stopInternalPhoneVoiceInput();
  setInternalPhoneHelper('');
  const form = document.getElementById('internal-order-form');
  if (form) form.reset();
  const prevEl = document.getElementById('io-route-preview');
  if (prevEl) { prevEl.innerHTML = ''; prevEl.classList.add('hidden'); }
  const tunnelWrap = document.getElementById('io-tunnel-wrap');
  const tunnelChev = document.getElementById('io-tunnel-chevron');
  if (tunnelWrap) tunnelWrap.classList.add('hidden');
  if (tunnelChev) tunnelChev.className = 'fa-solid fa-chevron-down';
  const moreWrap = document.getElementById('io-more-wrap');
  const moreChev = document.getElementById('io-more-chevron');
  if (moreWrap) moreWrap.classList.add('hidden');
  if (moreChev) moreChev.className = 'fa-solid fa-chevron-down';
  setInternalOrderType('instant');
  const errEl = document.getElementById('io-error-msg');
  if (errEl) errEl.textContent = '';
  initInternalOrderFormDefaults();
}

async function submitInternalOrder(event) {
  if (event) event.preventDefault();
  if (isSubmittingInternalOrder || !currentUser || !isCurrentUserAdmin()) return;

  const errEl = document.getElementById('io-error-msg');
  const setErr = (msg) => { if (errEl) errEl.textContent = msg || ''; };
  setErr('');

  const routeLineRaw = String(document.getElementById('io-route-line')?.value || '').trim();
  const parsedRoute = parseInternalRouteLine(routeLineRaw);
  const pickup = parsedRoute.pickup;
  const dropoff = parsedRoute.dropoff;
  const stopoverRaw = parsedRoute.stopovers.join('、');
  const checkedTunnels = Array.from(document.querySelectorAll('input[name="io_tunnel"]:checked'))
    .map(el => String(el.value || '').trim())
    .filter(Boolean);
  const tunnelRaw = checkedTunnels.join('+');
  const date = String(document.getElementById('io-date')?.value || '').trim();
  const time = String(document.getElementById('io-time')?.value || '').trim();
  const flightNo = String(document.getElementById('io-flight')?.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const phone = String(document.getElementById('io-phone')?.value || '').trim();
  const isWechat = false;
  const phoneDigits = phone.replace(/\D/g, '');

  if (!pickup || !dropoff) { setErr('請輸入有效行程（例：由中環去機場 或 旺角經九龍塘去屯門）'); return; }
  if (phoneDigits.length < 8) {
    setErr('聯絡電話不可少於 8 位數字');
    return;
  }
  if (internalOrderType === 'booking') {
    if (!date || !time) { setErr('預約訂單必須填寫用車日期及時間'); return; }
    const normTime = time.length === 5 ? `${time}:00` : time;
    const bookingMs = Date.parse(`${date}T${normTime}+08:00`);
    if (!Number.isFinite(bookingMs) || bookingMs < Date.now() + 15 * 60 * 1000) {
      setErr('預約時間必須為 15 分鐘後（15 分鐘內請改用「即時訂單」）');
      return;
    }
  }

  const fareModeRadio = document.querySelector('input[name="io_fare_mode"]:checked');
  const fareModeChoice = fareModeRadio ? fareModeRadio.value : '85折';
  let surchargeAmt = 0;
  let fixedFareAmt = 0;
  let feeModeLabel = '八五折優惠';
  let selectedFareModeVal = 'discount';
  let isFixedFareFlag = false;

  if (fareModeChoice === '85折') {
    feeModeLabel = '八五折優惠';
    selectedFareModeVal = 'discount';
  } else if (fareModeChoice === '9折') {
    feeModeLabel = '九折優惠';
    selectedFareModeVal = 'discount';
  } else if (fareModeChoice === '正價') {
    feeModeLabel = '正價按錶收費';
    selectedFareModeVal = 'normal';
  } else if (fareModeChoice === '正價加錢') {
    surchargeAmt = parseInt(String(document.getElementById('io-surcharge-input')?.value || '').replace(/\D/g, ''), 10) || 0;
    if (surchargeAmt <= 0) { setErr('請輸入正價加錢銀碼（例如 50）'); return; }
    feeModeLabel = `正價+$${surchargeAmt}`;
    selectedFareModeVal = 'normal';
  } else if (fareModeChoice === '一口價') {
    fixedFareAmt = parseInt(String(document.getElementById('io-fixed-fare-input')?.value || '').replace(/\D/g, ''), 10) || 0;
    if (fixedFareAmt < 100) { setErr('一口價銀碼不可低於 HK$100'); return; }
    feeModeLabel = '一口價';
    selectedFareModeVal = 'normal';
    isFixedFareFlag = true;
  }

  const carRadio = document.querySelector('input[name="io_car_type"]:checked');
  const selectedCarName = carRadio ? carRadio.value : '豐田混能的士';
  const upgRadio = document.querySelector('input[name="io_car_upgrade"]:checked');
  const allowUpgrade = !upgRadio || upgRadio.value === 'upgrade';
  let carDisplayText = selectedCarName;
  if (selectedCarName === '豐田混能的士') {
    carDisplayText = allowUpgrade ? '接受混能以上任何車款' : '‼️只接受豐田混能的士‼️';
  } else if (selectedCarName === 'MAXUS MIFA 7') {
    carDisplayText = allowUpgrade ? '接受任何五/六人車款' : '‼️只接受MIFA 7‼️';
  }

  const passengers = String(document.getElementById('io-passengers')?.value || '1 人');
  const luggages = String(document.getElementById('io-luggages')?.value || '0 件');
  const hasPet = Boolean(document.getElementById('io-has-pet')?.checked);
  const hasWheelchair = Boolean(document.getElementById('io-has-wheelchair')?.checked);
  const title = String(document.getElementById('io-contact-title')?.value || '');
  const surname = String(document.getElementById('io-contact-surname')?.value || '').trim();
  const remarks = String(document.getElementById('io-remarks')?.value || '').trim();

  const payChecked = Array.from(document.querySelectorAll('input[name="io_payment"]:checked')).map(el => el.value);
  let paymentStr = payChecked.join(' / ');
  if (paymentStr === '現金') paymentStr = '';

  const stopoversArr = stopoverRaw
    ? stopoverRaw.split(/[、,，\/]|➔|→/).map(s => s.trim()).filter(Boolean)
    : [];
  const stopoverTexts = stopoversArr.map((s, i) => `中途站${i + 1}: ${s}`);
  const tunnelText = tunnelRaw ? ` （${tunnelRaw.replace(/\s*[+＋]\s*/g, '+')}）` : '';
  const tunnelNoteForDb = tunnelRaw ? tunnelRaw.replace(/\s*[+＋]\s*/g, ' + ') : '無';

  const hidePaxLine = (passengers === '1 人' && luggages === '0 件' && !hasPet && !hasWheelchair);
  const timeLabel = flightNo ? '降落時間' : '時間';
  const contactDisplay = `${surname}${title}`.trim();

  const msgLines = [`📍 起點：${pickup}`];
  stopoverTexts.forEach(s => msgLines.push(`🛑 ${s}`));
  msgLines.push(`🏁 終點：${dropoff}${tunnelText}`);
  if (flightNo) msgLines.push(`✈️ 航班編號：${flightNo}`);
  if (internalOrderType === 'booking') {
    msgLines.push(`📅 日期：${date}`);
    msgLines.push(`⏰ ${timeLabel}：${time}`);
  }
  if (!hidePaxLine) msgLines.push(`👥 人數：${passengers}`);
  if (luggages !== '0 件') msgLines.push(`🧳 行李件數：${luggages}`);
  if (hasPet) msgLines.push('🐶 寵物：✅');
  if (hasWheelchair) msgLines.push('♿️ 輪椅放置尾箱：✅');
  if (contactDisplay) msgLines.push(`👤 聯絡人：${contactDisplay}`);
  msgLines.push(`📞 電話：${phone}`);
  msgLines.push(`🚘 預約車款：${carDisplayText}`);
  if (paymentStr) msgLines.push(`💳 付款方式：${paymentStr}`);

  if (isFixedFareFlag) {
    msgLines.push(`💰 一口價：HK$${fixedFareAmt}`);
    msgLines.push('🔒 如需修改或取消訂單，請直接聯絡客服');
  } else {
    msgLines.push(`💎 收費模式：${feeModeLabel}`);
  }
  if (remarks) msgLines.push(`📝 備注：${remarks}`);
  if (isWechat) msgLines.push('💚 備注：微訊客戶');
  const customerMessage = msgLines.join('\n');

  const dcLines = [];
  if (internalOrderType === 'instant') { dcLines.push('⚡ 即時訂單 ⚡'); dcLines.push(''); }
  if (stopoversArr.length > 0) {
    const stopsText = stopoversArr.length === 1
      ? stopoversArr[0]
      : stopoversArr.map((s, i) => `${i + 1}.${s}`).join(' ');
    dcLines.push(`🛑有中途站 （經 ${stopsText}）`);
  }
  dcLines.push(`🚕 ${pickup} → ${dropoff}${tunnelText}`);
  if (flightNo) dcLines.push(`✈️ 航班：${flightNo}`);
  if (internalOrderType === 'booking') {
    const dObj = new Date(date);
    const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
    dcLines.push(`📅 ${date}（${weekdays[dObj.getDay()] || ''}）⏰ ${timeLabel} ${time}`);
  }
  if (!hidePaxLine) {
    let paxLine = `👥 ${passengers}`;
    if (luggages !== '0 件') paxLine += ` | 🧳 ${luggages}`;
    if (hasPet) paxLine += ' | 🐶';
    if (hasWheelchair) paxLine += ' | ♿';
    dcLines.push(paxLine);
  }
  const pLinks = formatPhoneForLinks(phone);
  const phoneDcToken = `📞 **[${phone}](tel:${pLinks.tel || phone})** | [WhatsApp](<https://wa.me/${pLinks.wa || phoneDigits}>)`;
  dcLines.push(contactDisplay ? `👤 ${contactDisplay} | ${phoneDcToken}` : phoneDcToken);
  dcLines.push(`🚘 ${carDisplayText}`);
  if (paymentStr) dcLines.push(`💳 ${paymentStr}`);
  if (isFixedFareFlag) {
    dcLines.push(`💰 **一口價：HK$${fixedFareAmt}**`);
  } else if (fareModeChoice === '正價加錢') {
    dcLines.push(`💎 💯正價+$${surchargeAmt}`);
  } else if (fareModeChoice === '正價') {
    dcLines.push('💎 💯正價');
  } else {
    dcLines.push(`💎 ${fareModeChoice}`);
  }
  if (remarks) dcLines.push(`📝 備注：${remarks}`);
  if (isWechat) dcLines.push('💚 備注：微訊客戶');
  dcLines.push('');
  dcLines.push('🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴');
  const fullMessage = dcLines.join('\n');

  const payload = {
    pickup,
    stopover: stopoverTexts.join(' / '),
    stopoverTexts,
    dropoff,
    date: internalOrderType === 'booking' ? date : '',
    time: internalOrderType === 'booking' ? time : '',
    timeFormatted: internalOrderType === 'booking' ? time : '即時用車（15分鐘內）',
    passengers,
    luggages,
    hasPet,
    hasWheelchair,
    remarks,
    surname,
    title,
    phone,
    paymentMethod: paymentStr,
    carType: carDisplayText,
    totalFare: isFixedFareFlag ? fixedFareAmt : 0,
    flightNo,
    upgradeOption: carDisplayText,
    feeMode: feeModeLabel,
    isFixedFare: isFixedFareFlag,
    fixedFareAmount: isFixedFareFlag ? fixedFareAmt : 0,
    isMinimumCharge: false,
    minimumChargeTotal: 0,
    surcharge: surchargeAmt,
    tunnelFee: 0,
    tunnelNote: tunnelNoteForDb,
    fullMessage,
    customerMessage,
    orderType: internalOrderType,
    isWechatCustomer: isWechat,
    currentBaseFare: 0,
    currentTunnelFee: 0,
    selectedFareMode: selectedFareModeVal,
    selectedCarName,
    isStaffOrder: true,
    isInternalBooking: true,
    staffUserId: currentUser.id,
    staffName: currentUser.name || '管理員'
  };

  const submitBtn = document.getElementById('io-submit-btn');
  isSubmittingInternalOrder = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 正在送出訂單…';
  }
  setGlobalBusy('internal_order', '正在送出內部落單…');

  try {
    const res = await fetch('/.netlify/functions/booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      setErr(data.error || '送出失敗，請重試');
      return;
    }
    const newId = data.bookingId || '';
    const targetTab = internalOrderType === 'booking' ? 'bookings' : 'open';
    resetInternalOrderForm();
    switchTab(targetTab);
    showSuccessToast(`內部落單成功！單號 #${newId}`);
    refreshOrders();
  } catch (e) {
    setErr('網絡錯誤，未能送出內部落單，請重試');
  } finally {
    isSubmittingInternalOrder = false;
    setGlobalBusy('internal_order', '');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> 確認送出';
    }
  }
}

window.setInternalOrderType = setInternalOrderType;
window.onInternalFareModeChange = onInternalFareModeChange;
window.onInternalCarChange = onInternalCarChange;
window.resetInternalOrderForm = resetInternalOrderForm;
window.submitInternalOrder = submitInternalOrder;


/* ===== 內部落單：電話語音輸入 ＋ 通訊錄選擇 ===== */
let _ioPhoneRecognition = null;
let _ioPhoneNoSpeechTimer = null;
let _ioPhoneAutoStopTimer = null;

function setInternalPhoneHelper(msg, isError = false) {
  const el = document.getElementById('io-phone-helper');
  if (!el) return;
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.style.color = isError ? 'var(--red)' : 'var(--fare-color)';
  el.classList.remove('hidden');
}

function resetInternalPhoneVoiceUI() {
  const btn = document.getElementById('io-phone-voice-btn');
  const icon = document.getElementById('io-phone-mic-icon');
  const text = document.getElementById('io-phone-mic-text');
  if (btn) btn.classList.remove('is-listening');
  if (icon) icon.className = 'fa-solid fa-microphone';
  if (text) text.textContent = '語音輸入電話';
}

function stopInternalPhoneVoiceInput() {
  if (_ioPhoneNoSpeechTimer) {
    clearTimeout(_ioPhoneNoSpeechTimer);
    _ioPhoneNoSpeechTimer = null;
  }
  if (_ioPhoneAutoStopTimer) {
    clearTimeout(_ioPhoneAutoStopTimer);
    _ioPhoneAutoStopTimer = null;
  }
  if (_ioPhoneRecognition) {
    try { _ioPhoneRecognition.onstart = null; } catch (e) {}
    try { _ioPhoneRecognition.onresult = null; } catch (e) {}
    try { _ioPhoneRecognition.onerror = null; } catch (e) {}
    try { _ioPhoneRecognition.onend = null; } catch (e) {}
    try { _ioPhoneRecognition.stop(); } catch (e) {}
    try { _ioPhoneRecognition.abort(); } catch (e) {}
    _ioPhoneRecognition = null;
  }
  resetInternalPhoneVoiceUI();
}

function parseSpokenPhoneDigits(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return '';
  const charMap = {
    '零': '0', '〇': '0', '洞': '0',
    '一': '1', '壹': '1', '么': '1', '幺': '1',
    '二': '2', '貳': '2', '两': '2', '兩': '2',
    '三': '3', '叁': '3',
    '四': '4', '肆': '4',
    '五': '5', '伍': '5',
    '六': '6', '陸': '6',
    '七': '7', '柒': '7',
    '八': '8', '捌': '8',
    '九': '9', '玖': '9',
    '加': '+', '＋': '+'
  };
  s = s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  s = s.replace(/plus/gi, '+');
  let mapped = '';
  for (const ch of s) {
    mapped += Object.prototype.hasOwnProperty.call(charMap, ch) ? charMap[ch] : ch;
  }
  const hasPlus = /^\s*\+/.test(mapped);
  let digits = mapped.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return hasPlus ? `+${digits}` : digits;
}

function startInternalPhoneVoiceInput() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    setInternalPhoneHelper('此瀏覽器暫不支援語音輸入，請直接輸入或用通訊錄選擇。', true);
    return;
  }
  if (_ioPhoneRecognition) {
    stopInternalPhoneVoiceInput();
    setInternalPhoneHelper('');
    return;
  }

  const btn = document.getElementById('io-phone-voice-btn');
  const icon = document.getElementById('io-phone-mic-icon');
  const text = document.getElementById('io-phone-mic-text');
  const phoneInp = document.getElementById('io-phone');

  const rec = new SpeechRecognition();
  _ioPhoneRecognition = rec;
  rec.lang = 'zh-HK';
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  if (btn) btn.classList.add('is-listening');
  if (icon) icon.className = 'fa-solid fa-spinner fa-spin';
  if (text) text.textContent = '請講電話號碼…';
  setInternalPhoneHelper('🎤 請直接讀出電話號碼（例如：9123 4567）');

  let latestTranscript = '';

  _ioPhoneNoSpeechTimer = setTimeout(() => {
    if (_ioPhoneRecognition === rec && !latestTranscript) {
      stopInternalPhoneVoiceInput();
      setInternalPhoneHelper('未偵測到語音，請再試一次。', true);
    }
  }, 8000);

  rec.onresult = function(event) {
    if (_ioPhoneRecognition !== rec) return;
    if (_ioPhoneNoSpeechTimer) { clearTimeout(_ioPhoneNoSpeechTimer); _ioPhoneNoSpeechTimer = null; }
    let t = '';
    let hasFinal = false;
    for (let i = 0; i < event.results.length; i++) {
      t += event.results[i][0].transcript;
      if (event.results[i].isFinal) hasFinal = true;
    }
    latestTranscript = t.trim();
    const parsed = parseSpokenPhoneDigits(latestTranscript);
    const digitCount = parsed ? parsed.replace(/\D/g, '').length : 0;

    if (parsed && phoneInp) {
      phoneInp.value = parsed;
      setInternalPhoneHelper(`已辨識：${parsed}`);
    } else if (latestTranscript) {
      setInternalPhoneHelper(`聽到：「${latestTranscript}」`);
    }

    if (hasFinal && digitCount >= 8) {
      if (_ioPhoneAutoStopTimer) { clearTimeout(_ioPhoneAutoStopTimer); _ioPhoneAutoStopTimer = null; }
      stopInternalPhoneVoiceInput();
      setInternalPhoneHelper(`✅ 已填入電話：${parsed}`);
      return;
    }

    if (digitCount >= 8) {
      if (_ioPhoneAutoStopTimer) clearTimeout(_ioPhoneAutoStopTimer);
      _ioPhoneAutoStopTimer = setTimeout(() => {
        if (_ioPhoneRecognition === rec) {
          stopInternalPhoneVoiceInput();
          setInternalPhoneHelper(`✅ 已填入電話：${parsed}`);
        }
      }, 1100);
    }
  };

  rec.onerror = function(event) {
    if (_ioPhoneRecognition !== rec) return;
    stopInternalPhoneVoiceInput();
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      setInternalPhoneHelper('麥克風權限被拒絕，請到瀏覽器設定允許權限。', true);
    } else if (event.error === 'no-speech') {
      setInternalPhoneHelper('未偵測到語音，請再試一次。', true);
    } else if (event.error !== 'aborted') {
      setInternalPhoneHelper('語音辨識失敗，請再試一次或手動輸入。', true);
    }
  };

  rec.onend = function() {
    if (_ioPhoneRecognition === rec) {
      _ioPhoneRecognition = null;
    }
    if (_ioPhoneNoSpeechTimer) { clearTimeout(_ioPhoneNoSpeechTimer); _ioPhoneNoSpeechTimer = null; }
    resetInternalPhoneVoiceUI();
    if (latestTranscript) {
      const parsed = parseSpokenPhoneDigits(latestTranscript);
      if (parsed && phoneInp) {
        phoneInp.value = parsed;
        setInternalPhoneHelper(`✅ 已填入電話：${parsed}`);
      } else {
        setInternalPhoneHelper('未能從語音辨識出有效電話號碼，請再試。', true);
      }
    }
  };

  try {
    rec.start();
  } catch (e) {
    stopInternalPhoneVoiceInput();
    setInternalPhoneHelper('無法啟動語音輸入，請稍後再試。', true);
  }
}

function applyPickedCallLogToInternalForm(rawPhone, rawName) {
  const phoneInp = document.getElementById('io-phone');
  const surnameInp = document.getElementById('io-contact-surname');
  const cleanedPhone = parseSpokenPhoneDigits(rawPhone || '') || String(rawPhone || '').replace(/[^\d+]/g, '');
  if (cleanedPhone && phoneInp) {
    phoneInp.value = cleanedPhone;
  }
  if (rawName && surnameInp && !surnameInp.value.trim()) {
    surnameInp.value = String(rawName).trim().slice(0, 12);
  }
  if (cleanedPhone) {
    setInternalPhoneHelper(`✅ 已從最近通話記錄填入：${cleanedPhone}${rawName ? `（${rawName}）` : ''}`);
  } else {
    setInternalPhoneHelper('該通話記錄未有有效電話號碼。', true);
  }
}

window.onNativeCallLogPicked = function(phone, name) {
  applyPickedCallLogToInternalForm(phone, name);
};

async function pickInternalPhoneFromCallLog() {
  stopInternalPhoneVoiceInput();

  if (isNativeAndroidApp() && typeof window.TaxiNative.pickRecentCallLog === 'function') {
    try {
      window.TaxiNative.pickRecentCallLog();
      return;
    } catch (e) {
      setInternalPhoneHelper('開啟最近通話記錄失敗，請確認已允許通話記錄權限。', true);
      return;
    }
  }

  if (isNativeAndroidApp()) {
    setInternalPhoneHelper('請更新 Android App 至支援「最近通話記錄」嘅版本，或先用「語音輸入電話」。', true);
    return;
  }

  setInternalPhoneHelper('網頁瀏覽器（Chrome / Safari）基於系統私隱限制未能讀取最近通話記錄，請使用 Android App 或改用「語音輸入電話」。', true);
}

window.startInternalPhoneVoiceInput = startInternalPhoneVoiceInput;
window.pickInternalPhoneFromCallLog = pickInternalPhoneFromCallLog;


/* ===== 內部落單：一行過路線自動拆分 ＋ 語音輸入路線 ＋ 展開/收合其他資料 ===== */
let _ioRouteRecognition = null;
let _ioRouteNoSpeechTimer = null;
let _ioRouteSilenceTimer = null;

function parseInternalRouteLine(rawText) {
  let s = String(rawText || '').trim();
  if (!s) return { pickup: '', stopovers: [], dropoff: '' };

  s = s
    .replace(/[，,]/g, '、')
    .replace(/\s*(?:->|-->|=>|→|➔|至)\s*/g, '去')
    .replace(/\s+/g, ' ')
    .trim();

  // 移除開頭「由 / 從 / 喺 / 在 / 想由 / 我想由」
  s = s.replace(/^(?:我想|想)?(?:由|從|喺|在)\s*/, '').trim();

  // 用最後一個「去 / 到 / 返 / 往」拆出終點
  const destMatch = s.match(/^(.*)(?:去|到|返去|返|往)\s*([^去到返往]+)$/);
  let beforeDest = '';
  let dropoff = '';
  if (destMatch) {
    beforeDest = destMatch[1].trim();
    dropoff = destMatch[2].trim();
  } else {
    return { pickup: s, stopovers: [], dropoff: '' };
  }

  // 拆出起點同中途站（「經 / 途經 / 經過 / 再經」）
  let pickup = beforeDest;
  let stopovers = [];
  const viaMatch = beforeDest.match(/^(.*?)(?:再經|途經|經過|經)\s*(.+)$/);
  if (viaMatch && viaMatch[1].trim() && viaMatch[2].trim()) {
    pickup = viaMatch[1].trim().replace(/[、\s]+$/, '');
    const rawStops = viaMatch[2].trim();
    stopovers = rawStops
      .split(/(?:再經|途經|經過|經|同埋|以及|及|、|\s+同\s+)/)
      .map(x => x.trim().replace(/^[、\s]+|[、\s]+$/g, ''))
      .filter(Boolean);
  }

  return { pickup, stopovers, dropoff };
}

let _ioRoutePreviewTimer = null;
let _ioRouteLastPreviewHtml = '';

function renderInternalRoutePreviewNow() {
  const inp = document.getElementById('io-route-line');
  const prevEl = document.getElementById('io-route-preview');
  if (!inp || !prevEl) return;
  const raw = String(inp.value || '').trim();
  if (!raw) {
    if (_ioRouteLastPreviewHtml !== '') {
      prevEl.innerHTML = '';
      _ioRouteLastPreviewHtml = '';
    }
    prevEl.classList.add('hidden');
    updateInternalFlightFieldVisibility();
    return;
  }
  const parsed = parseInternalRouteLine(raw);
  const rows = [];
  if (parsed.pickup) {
    rows.push(`<div class="route-row" style="margin-bottom:0;"><span class="dot-start">起</span><span>${escapeDriverHtml(parsed.pickup)}</span></div>`);
  }
  parsed.stopovers.forEach((st, idx) => {
    rows.push(`<div class="route-row" style="margin-bottom:0;"><span class="dot-stop">途${idx + 1}</span><span>${escapeDriverHtml(st)}</span></div>`);
  });
  if (parsed.dropoff) {
    rows.push(`<div class="route-row" style="margin-bottom:0;"><span class="dot-end">終</span><span>${escapeDriverHtml(parsed.dropoff)}</span></div>`);
  } else {
    rows.push(`<div style="color:var(--text-muted); font-size:0.84rem;">未偵測到終點，請加上「去…」或「到…」（例：由中環去機場）</div>`);
  }
  const nextHtml = rows.join('');
  if (nextHtml !== _ioRouteLastPreviewHtml) {
    prevEl.innerHTML = nextHtml;
    _ioRouteLastPreviewHtml = nextHtml;
  }
  prevEl.classList.remove('hidden');
  updateInternalFlightFieldVisibility(parsed);
}

function onInternalRouteLineInput(immediate = false) {
  if (window._ioRouteComposing) return;
  if (_ioRoutePreviewTimer) {
    clearTimeout(_ioRoutePreviewTimer);
    _ioRoutePreviewTimer = null;
  }
  if (immediate) {
    renderInternalRoutePreviewNow();
  } else {
    _ioRoutePreviewTimer = setTimeout(() => {
      _ioRoutePreviewTimer = null;
      if (!window._ioRouteComposing) {
        renderInternalRoutePreviewNow();
      }
    }, 180);
  }
}

function setInternalRouteHelper(msg, isError = false) {
  const el = document.getElementById('io-route-helper');
  if (!el) return;
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.style.color = isError ? 'var(--red)' : 'var(--fare-color)';
  el.classList.remove('hidden');
}

function resetInternalRouteVoiceUI() {
  const btn = document.getElementById('io-route-voice-btn');
  const icon = document.getElementById('io-route-mic-icon');
  const text = document.getElementById('io-route-mic-text');
  if (btn) btn.classList.remove('is-listening');
  if (icon) icon.className = 'fa-solid fa-microphone';
  if (text) text.textContent = '語音輸入路線（由…經…去…）';
}

function stopInternalRouteVoiceInput() {
  if (_ioRouteNoSpeechTimer) {
    clearTimeout(_ioRouteNoSpeechTimer);
    _ioRouteNoSpeechTimer = null;
  }
  if (_ioRouteSilenceTimer) {
    clearTimeout(_ioRouteSilenceTimer);
    _ioRouteSilenceTimer = null;
  }
  if (_ioRouteRecognition) {
    try { _ioRouteRecognition.onstart = null; } catch (e) {}
    try { _ioRouteRecognition.onresult = null; } catch (e) {}
    try { _ioRouteRecognition.onerror = null; } catch (e) {}
    try { _ioRouteRecognition.onend = null; } catch (e) {}
    try { _ioRouteRecognition.abort(); } catch (e) {}
    _ioRouteRecognition = null;
  }
  resetInternalRouteVoiceUI();
}

function startInternalRouteVoiceInput() {
  stopInternalPhoneVoiceInput();
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    setInternalRouteHelper('此瀏覽器暫不支援語音輸入，請直接打字輸入路線。', true);
    return;
  }
  if (_ioRouteRecognition) {
    stopInternalRouteVoiceInput();
    setInternalRouteHelper('');
    return;
  }

  const btn = document.getElementById('io-route-voice-btn');
  const icon = document.getElementById('io-route-mic-icon');
  const text = document.getElementById('io-route-mic-text');
  const routeInp = document.getElementById('io-route-line');

  const rec = new SpeechRecognition();
  _ioRouteRecognition = rec;
  rec.lang = 'zh-HK';
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  if (btn) btn.classList.add('is-listening');
  if (icon) icon.className = 'fa-solid fa-spinner fa-spin';
  if (text) text.textContent = '請講行程路線…';
  setInternalRouteHelper('🎤 請直接講出路線（例如：由旺角經九龍塘去機場）');

  let latestTranscript = '';

  _ioRouteNoSpeechTimer = setTimeout(() => {
    if (_ioRouteRecognition === rec && !latestTranscript) {
      stopInternalRouteVoiceInput();
      setInternalRouteHelper('未偵測到語音，請再試一次。', true);
    }
  }, 8000);

  function finishRouteVoiceGracefully() {
    if (_ioRouteRecognition !== rec) return;
    if (_ioRouteSilenceTimer) { clearTimeout(_ioRouteSilenceTimer); _ioRouteSilenceTimer = null; }
    try { rec.stop(); } catch (e) {}
    setTimeout(() => {
      if (_ioRouteRecognition === rec) {
        stopInternalRouteVoiceInput();
        if (latestTranscript && routeInp) {
          routeInp.value = latestTranscript;
          onInternalRouteLineInput();
          setInternalRouteHelper(`✅ 已辨識路線：${latestTranscript}`);
        }
      }
    }, 500);
  }

  rec.onresult = function(event) {
    if (_ioRouteRecognition !== rec) return;
    if (_ioRouteNoSpeechTimer) { clearTimeout(_ioRouteNoSpeechTimer); _ioRouteNoSpeechTimer = null; }
    if (_ioRouteSilenceTimer) { clearTimeout(_ioRouteSilenceTimer); _ioRouteSilenceTimer = null; }
    let t = '';
    let hasFinal = false;
    for (let i = 0; i < event.results.length; i++) {
      t += event.results[i][0].transcript;
      if (event.results[i].isFinal) hasFinal = true;
    }
    latestTranscript = t.trim().replace(/[。？！.?!]+$/, '');
    if (latestTranscript && routeInp) {
      routeInp.value = latestTranscript;
      onInternalRouteLineInput();
      setInternalRouteHelper(`聽到：「${latestTranscript}」`);
    }
    _ioRouteSilenceTimer = setTimeout(finishRouteVoiceGracefully, hasFinal ? 500 : 1600);
  };

  rec.onerror = function(event) {
    if (_ioRouteRecognition !== rec) return;
    stopInternalRouteVoiceInput();
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      setInternalRouteHelper('麥克風權限被拒絕，請到瀏覽器設定允許權限。', true);
    } else if (event.error === 'no-speech') {
      setInternalRouteHelper('未偵測到語音，請再試一次。', true);
    } else if (event.error !== 'aborted') {
      setInternalRouteHelper('語音辨識失敗，請再試一次或手動輸入。', true);
    }
  };

  rec.onend = function() {
    if (_ioRouteRecognition === rec) {
      _ioRouteRecognition = null;
    }
    if (_ioRouteNoSpeechTimer) { clearTimeout(_ioRouteNoSpeechTimer); _ioRouteNoSpeechTimer = null; }
    if (_ioRouteSilenceTimer) { clearTimeout(_ioRouteSilenceTimer); _ioRouteSilenceTimer = null; }
    resetInternalRouteVoiceUI();
    if (latestTranscript && routeInp && document.activeElement !== routeInp) {
      if (routeInp.value !== latestTranscript) {
        routeInp.value = latestTranscript;
      }
      onInternalRouteLineInput(true);
      setInternalRouteHelper(`✅ 已辨識路線：${latestTranscript}`);
    }
  };

  try {
    rec.start();
  } catch (e) {
    stopInternalRouteVoiceInput();
    setInternalRouteHelper('無法啟動語音輸入，請稍後再試。', true);
  }
}

function toggleInternalMoreOptions() {
  const wrap = document.getElementById('io-more-wrap');
  const chev = document.getElementById('io-more-chevron');
  if (!wrap) return;
  const willOpen = wrap.classList.contains('hidden');
  wrap.classList.toggle('hidden', !willOpen);
  if (chev) chev.className = willOpen ? 'fa-solid fa-chevron-up' : 'fa-solid fa-chevron-down';
  updateInternalMoreSummary();
}

function updateInternalMoreSummary() {
  const el = document.getElementById('io-more-summary-text');
  const wrap = document.getElementById('io-more-wrap');
  if (!el) return;

  const fareRadio = document.querySelector('input[name="io_fare_mode"]:checked');
  let fareText = fareRadio ? fareRadio.value : '85折';
  if (fareText === '正價加錢') {
    const sur = String(document.getElementById('io-surcharge-input')?.value || '').trim();
    fareText = sur ? `正價+$${sur}` : '正價加錢';
  } else if (fareText === '一口價') {
    const fix = String(document.getElementById('io-fixed-fare-input')?.value || '').trim();
    fareText = fix ? `一口價$${fix}` : '一口價';
  }

  const carRadio = document.querySelector('input[name="io_car_type"]:checked');
  const carVal = carRadio ? carRadio.value : '豐田混能的士';
  const upgRadio = document.querySelector('input[name="io_car_upgrade"]:checked');
  const allowUpg = !upgRadio || upgRadio.value === 'upgrade';
  let carText = carVal;
  if (carVal === '豐田混能的士') {
    carText = allowUpg ? '混能以上' : '只接受豐田混能';
  } else if (carVal === 'MAXUS MIFA 7') {
    carText = allowUpg ? '任何五/六人車款' : '只接受 MIFA 7';
  }

  const isDefaultFare = (fareText === '85折');
  const fareDisplay = isDefaultFare ? '預設85折' : fareText;
  const isOpen = wrap && !wrap.classList.contains('hidden');
  const actionLabel = isOpen ? '收合選項' : '更多選項';
  el.innerHTML = `<i class="fa-solid fa-sliders"></i> ${actionLabel}（${escapeDriverHtml(fareDisplay)} · ${escapeDriverHtml(carText)}）`;
}

window.onInternalRouteLineInput = onInternalRouteLineInput;
window.startInternalRouteVoiceInput = startInternalRouteVoiceInput;
window.stopInternalRouteVoiceInput = stopInternalRouteVoiceInput;
window.toggleInternalMoreOptions = toggleInternalMoreOptions;
window.updateInternalMoreSummary = updateInternalMoreSummary;


function toggleInternalTunnelOptions() {
  const wrap = document.getElementById('io-tunnel-wrap');
  const chev = document.getElementById('io-tunnel-chevron');
  if (!wrap) return;
  const willOpen = wrap.classList.contains('hidden');
  wrap.classList.toggle('hidden', !willOpen);
  if (chev) chev.className = willOpen ? 'fa-solid fa-chevron-up' : 'fa-solid fa-chevron-down';
  updateInternalTunnelSummary();
}

function updateInternalTunnelSummary() {
  const el = document.getElementById('io-tunnel-summary-text');
  const wrap = document.getElementById('io-tunnel-wrap');
  if (!el) return;
  const checked = Array.from(document.querySelectorAll('input[name="io_tunnel"]:checked'))
    .map(cb => String(cb.value || '').trim())
    .filter(Boolean);
  const isOpen = wrap && !wrap.classList.contains('hidden');
  const actionLabel = isOpen ? '收合途經隧道' : '展開途經隧道';
  if (checked.length > 0) {
    el.innerHTML = `<i class="fa-solid fa-road"></i> ${actionLabel}（已選：${escapeDriverHtml(checked.join('+'))}）`;
  } else {
    el.innerHTML = `<i class="fa-solid fa-road"></i> ${actionLabel}（選填，可多選）`;
  }
}

window.toggleInternalTunnelOptions = toggleInternalTunnelOptions;
window.updateInternalTunnelSummary = updateInternalTunnelSummary;


function updateInternalFlightFieldVisibility(parsedRouteOpt) {
  const flightGroup = document.getElementById('io-flight-group');
  const timeLabel = document.getElementById('io-time-label');
  const flightInp = document.getElementById('io-flight');
  const routeRaw = String(document.getElementById('io-route-line')?.value || '').trim();
  const parsed = parsedRouteOpt || parseInternalRouteLine(routeRaw);
  const pickupText = String(parsed?.pickup || '').trim();
  const isAirportPickup = Boolean(
    internalOrderType === 'booking' &&
    pickupText &&
    /機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(pickupText)
  );

  if (flightGroup) {
    flightGroup.classList.toggle('hidden', !isAirportPickup);
  }
  if (timeLabel) {
    timeLabel.textContent = isAirportPickup ? '降落時間 *' : '用車時間 *';
  }
  if (!isAirportPickup) {
    if (flightInp) flightInp.value = '';
    const msgEl = document.getElementById('io-flight-lookup-msg');
    if (msgEl) {
      msgEl.classList.add('hidden');
      msgEl.textContent = '';
    }
  }
}

function showInternalFlightMsg(msg, tone = 'warn') {
  const msgEl = document.getElementById('io-flight-lookup-msg');
  if (!msgEl) return;
  if (!msg) {
    msgEl.classList.add('hidden');
    msgEl.textContent = '';
    return;
  }
  msgEl.textContent = msg;
  msgEl.style.color = tone === 'ok' ? 'var(--green)' : (tone === 'err' ? 'var(--red)' : 'var(--fare-color)');
  msgEl.classList.remove('hidden');
}

function closeInternalFlightSelectModal() {
  const backdrop = document.getElementById('io-flight-select-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function handleInternalFlightSelectBackdropClick(event) {
  if (event.target && event.target.id === 'io-flight-select-backdrop') {
    closeInternalFlightSelectModal();
  }
}

let _activeFlightSelectTarget = 'internal';

function applyInternalFlightSelection(dateStr, timeHHMM) {
  if (_activeFlightSelectTarget === 'convert') {
    const dateEl = document.getElementById('cb-date');
    const timeEl = document.getElementById('cb-time');
    if (dateEl && dateStr) dateEl.value = dateStr;
    if (timeEl && timeHHMM) timeEl.value = timeHHMM;
    closeInternalFlightSelectModal();
    showConvertFlightMsg(`已自動填入降落時間：${dateStr} ${timeHHMM}`, 'ok');
    _activeFlightSelectTarget = 'internal';
    return;
  }
  const dateEl = document.getElementById('io-date');
  const timeEl = document.getElementById('io-time');
  if (dateEl && dateStr) dateEl.value = dateStr;
  if (timeEl && timeHHMM) timeEl.value = timeHHMM;
  closeInternalFlightSelectModal();
  showInternalFlightMsg(`已自動填入降落時間：${dateStr} ${timeHHMM}`, 'ok');
}

async function lookupInternalFlightArrival() {
  _activeFlightSelectTarget = 'internal';
  const flightInp = document.getElementById('io-flight');
  const btn = document.getElementById('io-flight-lookup-btn');
  const flightNo = String(flightInp?.value || '').trim().toUpperCase();

  showInternalFlightMsg('');
  if (!flightNo) {
    showInternalFlightMsg('請先輸入航班編號（例：CX250）', 'warn');
    if (flightInp) flightInp.focus();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 查詢中';
  }

  try {
    const res = await fetch('/.netlify/functions/get-flight-arrival', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flightNo })
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) { throw new Error('INVALID_RESPONSE'); }

    if (data.success && Array.isArray(data.flights) && data.flights.length > 0) {
      const listEl = document.getElementById('io-flight-options-list');
      const backdrop = document.getElementById('io-flight-select-backdrop');
      if (listEl && backdrop) {
        listEl.innerHTML = '';
        data.flights.forEach((f) => {
          const itemBtn = document.createElement('button');
          itemBtn.type = 'button';
          itemBtn.className = 'dispatch-driver-item';
          itemBtn.onclick = () => applyInternalFlightSelection(f.date, f.timeHHMM);
          let statusText = f.status || '';
          if (statusText === 'Scheduled') statusText = '預計按時';
          else if (statusText === 'Arrived') statusText = '已抵港';
          else if (statusText === 'Delayed') statusText = '延誤';
          itemBtn.innerHTML = `
            <div>
              <div class="dispatch-driver-name">${escapeDriverHtml(f.date || '')}</div>
              <div class="dispatch-driver-meta">${escapeDriverHtml(statusText)}</div>
            </div>
            <span class="dispatch-phone-tag" style="font-size:1.15rem;">${escapeDriverHtml(f.timeHHMM || '')}</span>
          `;
          listEl.appendChild(itemBtn);
        });
        backdrop.classList.remove('hidden');
      }
      showInternalFlightMsg(`搵到 ${data.flights.length} 個抵港班次，請選擇日期及時間`, 'ok');
    } else {
      showInternalFlightMsg(data.error || '暫時查唔到此航班抵港資料，請手動輸入時間', 'warn');
    }
  } catch (e) {
    showInternalFlightMsg('查詢航班失敗，請稍後再試或手動輸入時間', 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i> 查詢';
    }
  }
}

window.updateInternalFlightFieldVisibility = updateInternalFlightFieldVisibility;
window.lookupInternalFlightArrival = lookupInternalFlightArrival;
window.closeInternalFlightSelectModal = closeInternalFlightSelectModal;
window.handleInternalFlightSelectBackdropClick = handleInternalFlightSelectBackdropClick;
window.applyInternalFlightSelection = applyInternalFlightSelection;


/* ===== 管理選單：直接修改收費模式（一口價／正價加錢／85折／9折／正價） ===== */
let activeFareEditTarget = null;
let isSubmittingFareEdit = false;

function manageTriggerEditFare() {
  const target = {
    id: activeManageBookingId,
    kind: activeManageTargetKind,
    bookingCode: activeManageBookingCode,
    eventId: activeManageEventId
  };
  closeManageModal();
  openFareEditModal(target);
}

function openFareEditModal(target) {
  if (!isCurrentUserAdmin() || !target) return;
  activeFareEditTarget = target;
  const backdrop = document.getElementById('fare-edit-modal-backdrop');
  const idEl = document.getElementById('fare-edit-order-id');
  const errEl = document.getElementById('fe-error-msg');
  const surInp = document.getElementById('fe-surcharge-input');
  const fixInp = document.getElementById('fe-fixed-fare-input');
  if (!backdrop) return;

  const displayCode = target.bookingCode || target.eventId || target.id || '';
  if (idEl) idEl.textContent = displayCode ? `#${displayCode}` : '';
  if (errEl) errEl.textContent = '';
  if (surInp) surInp.value = '';
  if (fixInp) fixInp.value = '';

  const fixedRadio = document.querySelector('input[name="fe_fare_mode"][value="一口價"]');
  if (fixedRadio) fixedRadio.checked = true;
  onFareEditModeChange();

  backdrop.classList.remove('hidden');
  setTimeout(() => {
    if (fixInp) fixInp.focus();
  }, 60);
}

function closeFareEditModal() {
  activeFareEditTarget = null;
  const backdrop = document.getElementById('fare-edit-modal-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
}

function handleFareEditBackdropClick(event) {
  if (event.target && event.target.id === 'fare-edit-modal-backdrop') {
    closeFareEditModal();
  }
}

function onFareEditModeChange() {
  const selected = document.querySelector('input[name="fe_fare_mode"]:checked');
  const mode = selected ? selected.value : '一口價';
  const surBox = document.getElementById('fe-surcharge-box');
  const fixBox = document.getElementById('fe-fixed-fare-box');
  const surInp = document.getElementById('fe-surcharge-input');
  const fixInp = document.getElementById('fe-fixed-fare-input');
  if (surBox) surBox.classList.toggle('hidden', mode !== '正價加錢');
  if (fixBox) fixBox.classList.toggle('hidden', mode !== '一口價');
  if (mode === '正價加錢' && surInp) setTimeout(() => surInp.focus(), 50);
  if (mode === '一口價' && fixInp) setTimeout(() => fixInp.focus(), 50);
}

async function submitFareEdit() {
  if (isSubmittingFareEdit || !activeFareEditTarget || !isCurrentUserAdmin()) return;
  const errEl = document.getElementById('fe-error-msg');
  const submitBtn = document.getElementById('fe-submit-btn');
  const setErr = (m) => { if (errEl) errEl.textContent = m || ''; };
  setErr('');

  const modeRaw = document.querySelector('input[name="fe_fare_mode"]:checked')?.value || '一口價';
  let fareMode = modeRaw;
  let isFixedFare = false;
  let estimatedFare = '';

  if (modeRaw === '正價加錢') {
    const sur = Number(document.getElementById('fe-surcharge-input')?.value || 0);
    if (!sur || sur <= 0) { setErr('請輸入正價加錢銀碼'); return; }
    fareMode = `正價+$${sur}`;
  } else if (modeRaw === '一口價') {
    const fix = Number(document.getElementById('fe-fixed-fare-input')?.value || 0);
    if (!fix || fix < 100) { setErr('一口價銀碼最少為 HK$100'); return; }
    fareMode = '一口價';
    isFixedFare = true;
    estimatedFare = String(Math.round(fix));
  }

  const target = activeFareEditTarget;
  isSubmittingFareEdit = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 儲存中…';
  }
  setGlobalBusy('update_fare', '正在修改收費模式…');

  try {
    const payload = target.kind === 'booking'
      ? {
          action: 'update_booking',
          subAction: 'update_fare',
          adminId: currentUser.id,
          bookingId: target.bookingCode || target.id,
          eventId: target.eventId,
          fareMode,
          isFixedFare,
          estimatedFare
        }
      : {
          action: 'update_fare',
          adminId: currentUser.id,
          bookingId: target.bookingCode || target.id,
          fareMode,
          isFixedFare,
          estimatedFare
        };

    const res = await fetch(DISPATCH_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      setErr(data.error || '修改收費失敗，請重試');
      return;
    }
    closeFareEditModal();
    showSuccessToast(`已更新為：${isFixedFare ? `一口價 HK$${estimatedFare}` : fareMode}`);
    await refreshOrders();
  } catch (e) {
    setErr('連線失敗，請稍後再試');
  } finally {
    isSubmittingFareEdit = false;
    setGlobalBusy('update_fare', '');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '確認修改';
    }
  }
}

window.manageTriggerEditFare = manageTriggerEditFare;
window.openFareEditModal = openFareEditModal;
window.closeFareEditModal = closeFareEditModal;
window.handleFareEditBackdropClick = handleFareEditBackdropClick;
window.onFareEditModeChange = onFareEditModeChange;
window.submitFareEdit = submitFareEdit;


/* ===== 即時單轉為預約單 ===== */
let activeConvertOrderId = '';
let isSubmittingConvertToBooking = false;

function showConvertFlightMsg(msg, tone = 'info') {
  const el = document.getElementById('cb-flight-lookup-msg');
  if (!el) return;
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = msg;
  el.style.color = tone === 'err' ? 'var(--red)' : (tone === 'ok' ? 'var(--green)' : 'var(--fare-color)');
  el.classList.remove('hidden');
}

function manageTriggerConvertToBooking() {
  const id = activeManageBookingCode || activeManageBookingId;
  const kind = activeManageTargetKind;
  closeManageModal();
  if (kind !== 'instant' || !id) return;
  openConvertBookingModal(id);
}

function openConvertBookingModal(bookingId) {
  if (!isCurrentUserAdmin()) return;
  const targetStr = String(bookingId || '').trim().replace(/^#/, '');
  const ord = (Array.isArray(orders) ? orders : []).find(o => {
    const oCode = String(o?.bookingId || o?.booking_id || o?.id || '').trim().replace(/^#/, '');
    return targetStr && oCode === targetStr;
  });
  if (!ord) {
    alert('搵唔到該筆即時訂單');
    return;
  }

  activeConvertOrderId = targetStr;
  const backdrop = document.getElementById('convert-booking-modal-backdrop');
  const idEl = document.getElementById('cb-target-order-id');
  const routeEl = document.getElementById('cb-route-summary');
  const flightGroup = document.getElementById('cb-flight-group');
  const flightInp = document.getElementById('cb-flight');
  const dateEl = document.getElementById('cb-date');
  const timeEl = document.getElementById('cb-time');
  const timeLabelEl = document.getElementById('cb-time-label');
  const errEl = document.getElementById('cb-error-msg');

  if (idEl) idEl.textContent = `#${targetStr}`;
  if (routeEl) {
    const dropDisp = formatDropoffDisplay(ord);
    routeEl.textContent = `🚕 ${ord.pickup || '-'} → ${dropDisp || '-'}`;
  }
  if (errEl) errEl.textContent = '';
  showConvertFlightMsg('');

  const isAirportPickup = /機場|机场|客運大樓|airport|hkia|\bT1\b/i.test(String(ord.pickup || ''));
  if (flightGroup) flightGroup.classList.toggle('hidden', !isAirportPickup);
  if (flightInp) flightInp.value = String(ord.flightNo || ord.flight_no || '').trim().toUpperCase();
  if (timeLabelEl) timeLabelEl.textContent = isAirportPickup ? '降落時間 *' : '用車時間 *';

  const defaultDt = new Date(Date.now() + 30 * 60 * 1000);
  const hkParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(defaultDt);
  const pMap = {};
  hkParts.forEach(p => { pMap[p.type] = p.value; });
  const hh = pMap.hour === '24' ? '00' : pMap.hour;
  if (dateEl) dateEl.value = `${pMap.year}-${pMap.month}-${pMap.day}`;
  if (timeEl) timeEl.value = `${hh}:${pMap.minute}`;

  if (backdrop) backdrop.classList.remove('hidden');
}

function closeConvertBookingModal() {
  activeConvertOrderId = '';
  const backdrop = document.getElementById('convert-booking-modal-backdrop');
  if (backdrop) backdrop.classList.add('hidden');
  const errEl = document.getElementById('cb-error-msg');
  if (errEl) errEl.textContent = '';
  showConvertFlightMsg('');
}

function handleConvertBookingBackdropClick(event) {
  if (event.target && event.target.id === 'convert-booking-modal-backdrop') {
    closeConvertBookingModal();
  }
}

async function lookupConvertFlightArrival() {
  _activeFlightSelectTarget = 'convert';
  const flightInp = document.getElementById('cb-flight');
  const btn = document.getElementById('cb-flight-lookup-btn');
  const flightNo = String(flightInp?.value || '').trim().toUpperCase();

  showConvertFlightMsg('');
  if (!flightNo) {
    showConvertFlightMsg('請先輸入航班編號（例：CX250）', 'warn');
    if (flightInp) flightInp.focus();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 查詢中';
  }

  try {
    const res = await fetch('/.netlify/functions/get-flight-arrival', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flightNo })
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e) { throw new Error('INVALID_RESPONSE'); }

    if (data.success && Array.isArray(data.flights) && data.flights.length > 0) {
      const listEl = document.getElementById('io-flight-options-list');
      const backdrop = document.getElementById('io-flight-select-backdrop');
      if (listEl && backdrop) {
        listEl.innerHTML = '';
        data.flights.forEach((f) => {
          const itemBtn = document.createElement('button');
          itemBtn.type = 'button';
          itemBtn.className = 'dispatch-driver-item';
          itemBtn.onclick = () => applyInternalFlightSelection(f.date, f.timeHHMM);
          let statusText = f.status || '';
          if (statusText === 'Scheduled') statusText = '預計按時';
          else if (statusText === 'Arrived') statusText = '已抵港';
          else if (statusText === 'Delayed') statusText = '延誤';
          itemBtn.innerHTML = `
            <div>
              <div class="dispatch-driver-name">${escapeDriverHtml(f.date || '')}</div>
              <div class="dispatch-driver-meta">${escapeDriverHtml(statusText || '抵港航班')}</div>
            </div>
            <span class="dispatch-phone-tag" style="font-size:1.05rem;">${escapeDriverHtml(f.timeHHMM || '')}</span>
          `;
          listEl.appendChild(itemBtn);
        });
        backdrop.classList.remove('hidden');
      } else {
        const first = data.flights[0];
        applyInternalFlightSelection(first.date, first.timeHHMM);
      }
    } else {
      showConvertFlightMsg(data.message || '查無抵港航班資料，請手動選擇日期及時間。', 'warn');
    }
  } catch (e) {
    showConvertFlightMsg('查詢航班失敗，請手動選擇日期及時間。', 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i> 查詢';
    }
  }
}

async function submitConvertToBooking() {
  if (isSubmittingConvertToBooking || !currentUser || !isCurrentUserAdmin()) return;
  const targetStr = String(activeConvertOrderId || '').trim().replace(/^#/, '');
  const errEl = document.getElementById('cb-error-msg');
  const setErr = (msg) => { if (errEl) errEl.textContent = msg || ''; };
  setErr('');

  const ord = (Array.isArray(orders) ? orders : []).find(o => {
    const oCode = String(o?.bookingId || o?.booking_id || o?.id || '').trim().replace(/^#/, '');
    return targetStr && oCode === targetStr;
  });
  if (!ord) {
    setErr('搵唔到該筆即時訂單，請刷新後再試');
    return;
  }

  const date = String(document.getElementById('cb-date')?.value || '').trim();
  const time = String(document.getElementById('cb-time')?.value || '').trim();
  const flightNo = String(document.getElementById('cb-flight')?.value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (!date || !time) {
    setErr('請填寫用車日期及時間');
    return;
  }
  const normTime = time.length === 5 ? `${time}:00` : time;
  const bookingMs = Date.parse(`${date}T${normTime}+08:00`);
  if (!Number.isFinite(bookingMs) || bookingMs < Date.now() + 15 * 60 * 1000) {
    setErr('預約時間必須為 15 分鐘後');
    return;
  }

  const pickup = String(ord.pickup || '').trim();
  const dropoff = String(ord.dropoff || '').trim();
  const stopsArr = extractStops(ord);
  const stopoverTexts = stopsArr.map((s, i) => `中途站${i + 1}: ${s}`);
  const tunnel = extractTunnel(ord);
  const tunnelText = tunnel ? ` （${tunnel}）` : '';
  const tunnelNoteForDb = tunnel || '無';
  const passengers = String(ord.passengers && ord.passengers !== '-' ? ord.passengers : '1 人').trim();
  const luggages = String(ord.luggages && ord.luggages !== '-' ? ord.luggages : '0 件').trim();
  const hasPet = Boolean(ord.hasPet === true || ord.has_pet === true);
  const hasWheelchair = Boolean(ord.hasWheelchair === true || ord.has_wheelchair === true);
  const isWechat = Boolean(ord.isWechatCustomer === true || ord.is_wechat_customer === true);
  const phone = cleanHkPhoneDigits(ord.customerPhone || ord.phone) || String(ord.customerPhone || ord.phone || '').trim();
  const contactDisplay = extractCustomerDisplayName(ord);
  const carDisplayText = String(ord.carType || ord.car_type || '接受混能以上任何車款').trim();
  const paymentStr = String(ord.payments || ord.paymentMethod || ord.payment_method || '').trim();
  const remarks = extractRemarks(ord);

  const fareModeRaw = extractFareMode(ord);
  const isFixedFareFlag = Boolean(ord.isFixedFare === true || /一口價/i.test(fareModeRaw));
  const estFareNum = Number(String(ord.estimatedFare ?? ord.estimated_fare ?? '').replace(/[^\d.]/g, '')) || 0;
  const fixedFareAmt = isFixedFareFlag ? estFareNum : 0;
  const surchargeMatch = fareModeRaw.match(/正價\+\$?(\d+)/);
  const surchargeAmt = surchargeMatch ? (parseInt(surchargeMatch[1], 10) || 0) : 0;

  let feeModeLabel = fareModeRaw || '正價按錶收費';
  let selectedFareModeVal = 'normal';
  if (fareModeRaw === '85折') { feeModeLabel = '八五折優惠'; selectedFareModeVal = 'discount'; }
  else if (fareModeRaw === '9折') { feeModeLabel = '九折優惠'; selectedFareModeVal = 'discount'; }
  else if (fareModeRaw === '正價') { feeModeLabel = '正價按錶收費'; selectedFareModeVal = 'normal'; }
  else if (isFixedFareFlag) { feeModeLabel = '一口價'; selectedFareModeVal = 'normal'; }

  const hidePaxLine = (/^(?:1(?:\s*(?:人|位|pax|person))?|一人|一位)$/i.test(passengers) && isMeaninglessValue(luggages) && !hasPet && !hasWheelchair);
  const timeLabel = flightNo ? '降落時間' : '時間';

  const msgLines = [`📍 起點：${pickup}`];
  stopoverTexts.forEach(s => msgLines.push(`🛑 ${s}`));
  msgLines.push(`🏁 終點：${dropoff}${tunnelText}`);
  if (flightNo) msgLines.push(`✈️ 航班編號：${flightNo}`);
  msgLines.push(`📅 日期：${date}`);
  msgLines.push(`⏰ ${timeLabel}：${time}`);
  if (!hidePaxLine) msgLines.push(`👥 人數：${passengers}`);
  if (!isMeaninglessValue(luggages)) msgLines.push(`🧳 行李件數：${luggages}`);
  if (hasPet) msgLines.push('🐶 寵物：✅');
  if (hasWheelchair) msgLines.push('♿️ 輪椅放置尾箱：✅');
  if (contactDisplay) msgLines.push(`👤 聯絡人：${contactDisplay}`);
  if (phone) msgLines.push(`📞 電話：${phone}`);
  msgLines.push(`🚘 預約車款：${carDisplayText}`);
  if (paymentStr && !['現金', 'Cash'].includes(paymentStr)) msgLines.push(`💳 付款方式：${paymentStr}`);
  if (isFixedFareFlag && fixedFareAmt > 0) {
    msgLines.push(`💰 一口價：HK$${fixedFareAmt}`);
    msgLines.push('🔒 如需修改或取消訂單，請直接聯絡客服');
  } else {
    msgLines.push(`💎 收費模式：${feeModeLabel}`);
  }
  if (remarks) msgLines.push(`📝 備注：${remarks}`);
  if (isWechat) msgLines.push('💚 備注：微訊客戶');
  const customerMessage = msgLines.join('\n');

  const dcLines = [];
  if (stopsArr.length > 0) {
    const stopsText = stopsArr.length === 1 ? stopsArr[0] : stopsArr.map((s, i) => `${i + 1}.${s}`).join(' ');
    dcLines.push(`🛑有中途站 （經 ${stopsText}）`);
  }
  dcLines.push(`🚕 ${pickup} → ${dropoff}${tunnelText}`);
  if (flightNo) dcLines.push(`✈️ 航班：${flightNo}`);
  const dObj = new Date(date);
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  dcLines.push(`📅 ${date}（${weekdays[dObj.getDay()] || ''}）⏰ ${timeLabel} ${time}`);
  if (!hidePaxLine) {
    let paxLine = `👥 ${passengers}`;
    if (!isMeaninglessValue(luggages)) paxLine += ` | 🧳 ${luggages}`;
    if (hasPet) paxLine += ' | 🐶';
    if (hasWheelchair) paxLine += ' | ♿';
    dcLines.push(paxLine);
  }
  const pLinks = formatPhoneForLinks(phone);
  const phoneDcToken = `📞 **[${phone}](tel:${pLinks.tel || phone})** | [WhatsApp](<https://wa.me/${pLinks.wa || phone.replace(/\D/g, '')}>)`;
  dcLines.push(contactDisplay ? `👤 ${contactDisplay} | ${phoneDcToken}` : phoneDcToken);
  dcLines.push(`🚘 ${carDisplayText}`);
  if (paymentStr && !['現金', 'Cash'].includes(paymentStr)) dcLines.push(`💳 ${paymentStr}`);
  if (isFixedFareFlag && fixedFareAmt > 0) {
    dcLines.push(`💰 **一口價：HK$${fixedFareAmt}**`);
  } else if (surchargeAmt > 0) {
    dcLines.push(`💎 💯正價+$${surchargeAmt}`);
  } else if (fareModeRaw === '正價') {
    dcLines.push('💎 💯正價');
  } else {
    dcLines.push(`💎 ${fareModeRaw || feeModeLabel}`);
  }
  if (remarks) dcLines.push(`📝 備注：${remarks}`);
  if (isWechat) dcLines.push('💚 備注：微訊客戶');
  dcLines.push('');
  dcLines.push('🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴🔴');
  const fullMessage = dcLines.join('\n');

  const payload = {
    pickup,
    stopover: stopoverTexts.join(' / '),
    stopoverTexts,
    dropoff,
    date,
    time,
    timeFormatted: time,
    passengers,
    luggages,
    hasPet,
    hasWheelchair,
    remarks,
    surname: contactDisplay,
    title: '',
    phone,
    paymentMethod: paymentStr,
    carType: carDisplayText,
    totalFare: isFixedFareFlag ? fixedFareAmt : estFareNum,
    flightNo,
    upgradeOption: carDisplayText,
    feeMode: feeModeLabel,
    isFixedFare: isFixedFareFlag,
    fixedFareAmount: fixedFareAmt,
    isMinimumCharge: false,
    minimumChargeTotal: 0,
    surcharge: surchargeAmt,
    tunnelFee: 0,
    tunnelNote: tunnelNoteForDb,
    fullMessage,
    customerMessage,
    orderType: 'booking',
    isWechatCustomer: isWechat,
    currentBaseFare: 0,
    currentTunnelFee: 0,
    selectedFareMode: selectedFareModeVal,
    selectedCarName: carDisplayText,
    isStaffOrder: true,
    isInternalBooking: true,
    isConvertedFromInstant: true,
    staffUserId: currentUser.id,
    staffName: currentUser.name || '管理員'
  };

  const submitBtn = document.getElementById('cb-submit-btn');
  isSubmittingConvertToBooking = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 轉換中…';
  }
  setGlobalBusy('convert_booking', `正在將即時單 #${targetStr} 轉為預約單…`);

  try {
    const res = await fetch('/.netlify/functions/booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      setErr(data.error || '建立預約單失敗，請稍後再試');
      return;
    }

    // 預約單建立成功後，自動取消原本張即時單（標註為「即時單轉預約單」）
    const newBookingId = String(data.bookingId || '').trim();
    try {
      await fetch(DISPATCH_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cancel',
          adminId: currentUser.id,
          cancelledBy: '即時單轉預約單',
          cancelOperator: '即時單轉預約單',
          bookingId: targetStr
        })
      });
    } catch (cancelErr) {
      console.warn('轉預約後取消原即時單失敗', cancelErr);
    }

    const nowIso = new Date().toISOString();
    recordLocalOrderAudit(targetStr, 'cancelled', '即時單轉預約單', newBookingId ? `預約單 #${newBookingId}` : '');
    orders = orders.map(o => {
      const oCode = String(o?.bookingId || o?.booking_id || o?.id || '').trim().replace(/^#/, '');
      if (oCode !== targetStr) return o;
      return Object.assign({}, o, {
        status: 'cancelled',
        cancelledAt: formatNowHkShort(),
        cancelledAtIso: nowIso,
        cancelledBy: '即時單轉預約單'
      });
    });

    closeConvertBookingModal();
    await refreshOrders();
    switchTab('bookings');
    showSuccessToast(newBookingId ? `已轉為預約單 #${newBookingId}` : '已成功轉為預約單');
  } catch (e) {
    setErr('網絡連線失敗，請稍後再試');
  } finally {
    isSubmittingConvertToBooking = false;
    setGlobalBusy('convert_booking', '');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '確認轉為預約單';
    }
  }
}

window.manageTriggerConvertToBooking = manageTriggerConvertToBooking;
window.openConvertBookingModal = openConvertBookingModal;
window.closeConvertBookingModal = closeConvertBookingModal;
window.handleConvertBookingBackdropClick = handleConvertBookingBackdropClick;
window.lookupConvertFlightArrival = lookupConvertFlightArrival;
window.submitConvertToBooking = submitConvertToBooking;


function renderPickupGpsMapBtn(item, fallbackLabel) {
  if (!item || !item.pickupIsGps) return '';
  const lat = Number(item.pickupLat);
  const lng = Number(item.pickupLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  const labelEnc = encodeURIComponent(String(fallbackLabel || item.pickup || '乘客定位位置'));
  return `<button type="button" onclick="event.stopPropagation(); window.openPickupGpsMapModal(${lat.toFixed(6)}, ${lng.toFixed(6)}, decodeURIComponent('${labelEnc}'))" style="margin-left:6px; padding:3px 10px; border-radius:9999px; background:#FFF200; border:1.5px solid #000000; color:#000000; font-size:13px; font-weight:900; line-height:1.3; cursor:pointer; white-space:nowrap; flex-shrink:0; box-shadow:0 1px 4px rgba(0,0,0,0.25);">📍 地圖</button>`;
}

window.openPickupGpsMapModal = function(lat, lng, label) {
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return;
  const latStr = latNum.toFixed(6);
  const lngStr = lngNum.toFixed(6);
  const embedUrl = `https://maps.google.com/maps?q=${latStr},${lngStr}&hl=zh-HK&z=17&output=embed`;
  const openUrl = `https://www.google.com/maps/search/?api=1&query=${latStr},${lngStr}`;

  let modal = document.getElementById('pickup-gps-map-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'pickup-gps-map-modal';
    modal.style.cssText = 'position:fixed; inset:0; z-index:99999; background:rgba(0,0,0,0.82); display:flex; align-items:center; justify-content:center; padding:14px;';
    modal.addEventListener('click', function(e) {
      if (e.target === modal) modal.style.display = 'none';
    });
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
    <div style="background:#161616; border:2px solid #FFF200; border-radius:16px; width:100%; max-width:440px; overflow:hidden; box-shadow:0 20px 50px rgba(0,0,0,0.6); color:#fff;">
      <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 14px; border-bottom:1px solid #2b2b2b;">
        <div style="font-weight:800; font-size:16px; color:#FFF200;">📍 乘客定位實際位置</div>
        <button type="button" onclick="document.getElementById('pickup-gps-map-modal').style.display='none'" style="background:transparent; border:none; color:#9CA3AF; font-size:22px; line-height:1; cursor:pointer; padding:2px 6px;">✕</button>
      </div>
      <div style="padding:10px 14px; font-size:13px; color:#E5E7EB; line-height:1.5; border-bottom:1px solid #262626;">
        <div style="font-weight:700; color:#FFFFFF;">${escapeDriverHtml(label || '乘客定位位置')}</div>
        <div style="color:#9CA3AF; margin-top:2px;">座標：${latStr}, ${lngStr}</div>
      </div>
      <div style="width:100%; height:300px; background:#0B0B0B;">
        <iframe src="${embedUrl}" style="width:100%; height:100%; border:0;" loading="lazy" referrerpolicy="no-referrer-when-downgrade" allowfullscreen></iframe>
      </div>
      <div style="display:flex; gap:8px; padding:12px 14px;">
        <a href="${openUrl}" target="_blank" rel="noopener noreferrer" style="flex:1; text-align:center; background:#FFF200; color:#000; font-weight:800; font-size:14px; padding:10px 12px; border-radius:10px; text-decoration:none;">🗺️ 用 Google Maps 打開</a>
        <button type="button" onclick="document.getElementById('pickup-gps-map-modal').style.display='none'" style="padding:10px 16px; border-radius:10px; background:#2B2B2B; color:#fff; border:1px solid #444; font-weight:700; font-size:14px; cursor:pointer;">關閉</button>
      </div>
    </div>
  `;
  modal.style.display = 'flex';
};
