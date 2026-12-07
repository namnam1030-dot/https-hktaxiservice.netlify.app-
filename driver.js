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

document.addEventListener('pointerdown', unlockOrderAlertAudio, { once: true });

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