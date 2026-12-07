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
let activeDispatchTargetKind = 'instant'; // 'instant' | 'booking'
let activeDispatchMode = 'assign';
let activeManageBookingId = '';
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

function cleanHkPhoneDigits(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 8 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return digits;
}

function escapeDriverHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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