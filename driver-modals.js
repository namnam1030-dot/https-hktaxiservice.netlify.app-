function toggleSettingsDrawer() {
  const drawer = document.getElementById('settings-drawer');
  if (!drawer) return;
  drawer.classList.toggle('hidden');
}

function sanitizeFourDigitInput(inputEl) {
  if (!inputEl) return;
  const cleaned = String(inputEl.value || '').replace(/\D/g, '').slice(0, 4);
  if (inputEl.value !== cleaned) {
    inputEl.value = cleaned;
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

function openManageModal(bookingId) {
  if (!isCurrentUserAdmin()) return;
  activeManageBookingId = String(bookingId || '');
  const backdrop = document.getElementById('manage-modal-backdrop');
  const idEl = document.getElementById('manage-target-order-id');
  if (!backdrop) return;
  if (idEl) idEl.textContent = activeManageBookingId ? `#${activeManageBookingId}` : '';
  backdrop.classList.remove('hidden');
}

function closeManageModal() {
  activeManageBookingId = '';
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
  closeManageModal();
  if (id) await completeOrder(id);
}

async function manageTriggerRelease() {
  const id = activeManageBookingId;
  closeManageModal();
  if (id) await releaseOrder(id);
}

async function manageTriggerReassign() {
  const id = activeManageBookingId;
  closeManageModal();
  if (id) await openDispatchModal(id, 'reassign', 'instant', '');
}

async function manageTriggerCancel() {
  const id = activeManageBookingId;
  closeManageModal();
  if (id) await cancelOrder(id);
}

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