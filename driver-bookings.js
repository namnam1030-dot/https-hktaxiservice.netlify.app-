function getBookingIdentityKey(bk) {
  if (!bk || typeof bk !== 'object') return '';
  return String(bk.id || bk.bookingId || '').trim();
}

function updateLocalBookingMeta(bookingKey, patch, replaceMode = false) {
  if (!bookingKey) return;
  const map = readStorageJsonMap(BOOKING_META_STORAGE_KEY);
  const k = String(bookingKey);
  if (replaceMode) {
    map[k] = Object.assign({}, patch);
  } else {
    map[k] = Object.assign({}, map[k] || {}, patch);
  }
  writeStorageJsonMap(BOOKING_META_STORAGE_KEY, map);
}

function mergeBookingWithLocalMeta(bk) {
  if (!bk || typeof bk !== 'object') return bk;
  const map = readStorageJsonMap(BOOKING_META_STORAGE_KEY);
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
  const fields = {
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
  };
  return Object.assign({}, fields, {
    signature: JSON.stringify(fields)
  });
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

  let statusBadge = `<span class="status-pill status-booking">待派車</span>`;
  if (status === 'contacted' || contactedByName || contactedAt) {
    statusBadge = `<span class="status-pill status-claimed">已聯絡</span>`;
  } else if (status === 'completed') {
    statusBadge = `<span class="status-pill status-completed">已完成</span>`;
  } else if (status === 'assigned' || status === 'claimed' || assignedName) {
    statusBadge = `<span class="status-pill status-claimed">已指派</span>`;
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

  const placedTimeStr = formatOrderPlacedTime(bk);
  const scheduledTimeStr = normalize24HourTimeStr(
    [bk.date, bk.time].filter(Boolean).join(' ') || bk.startDisplay || '-'
  );
  const actionButtons = [];

  if (status !== 'completed') {
    if (!assignedName && !inProgress) {
      actionButtons.push(
        `<button type="button" class="btn-header-mini btn-header-manage" onclick="claimBookingOrder('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}')">
          <i class="fa-solid fa-bolt"></i> 接單
        </button>`
      );
    }
    if (isAdmin) {
      actionButtons.push(
        `<button type="button" class="btn-header-mini btn-header-dispatch" onclick="openDispatchModal('${escapeDriverHtml(bookingCode)}', '${assignedName ? 'reassign' : 'assign'}', 'booking', '${escapeDriverHtml(eventId)}')">
          <i class="fa-solid fa-paper-plane"></i> ${assignedName ? '改派司機' : '派單'}
        </button>`
      );
      if (inProgress) {
        actionButtons.push(
          `<button type="button" class="btn-secondary btn-header-mini" onclick="adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'release')">
            放出
          </button>`
        );
      }
    }
    if (isAdmin || isAssignedToMe || inProgress) {
      actionButtons.push(
        `<button type="button" class="btn-secondary btn-header-mini" onclick="adminUpdateBooking('${escapeDriverHtml(bookingCode)}', '${escapeDriverHtml(eventId)}', 'contacted')">
          已聯絡
        </button>`
      );
    }
  }

  const contactedLine = (contactedByName || contactedAt)
    ? `<div style="margin-top:4px; font-weight:800;">
         <i class="fa-solid fa-phone-volume"></i> 已聯絡${contactedByName ? `：${escapeDriverHtml(contactedByName)}` : ''}${contactedAt ? `（${escapeDriverHtml(contactedAt)}）` : ''}
       </div>`
    : '';

  const assignedBox = (assignedName || contactedByName || contactedAt)
    ? `<div class="driver-track-box">
         ${assignedName
           ? `<div style="font-weight:900;">
                <i class="fa-solid fa-id-badge"></i> 跟進：${escapeDriverHtml(assignedName)}${assignedPlate ? `（${escapeDriverHtml(assignedPlate)}）` : ''}${assignedPhoneDigits ? ` · <a href="tel:+852${escapeDriverHtml(assignedPhoneDigits)}" style="color:inherit; text-decoration:underline;">${escapeDriverHtml(assignedPhone)}</a>` : ''}
              </div>`
           : ''}
         ${contactedLine}
       </div>`
    : '';

  const pickupText = bk.pickup || bk.summary || '（請查看日曆行程詳情）';
  const dropoffText = bk.dropoff || '-';
  const canViewCustomer = isAdmin || isAssignedToMe;
  const contactHtml = (canViewCustomer && (cleanPhone || bk.remarks))
    ? `<div class="customer-box">
         <div style="font-weight:800;">
           <i class="fa-solid fa-calendar-check"></i> 預約聯絡${cleanPhone ? `： <span class="customer-phone">${escapeDriverHtml(bk.phone)}</span>` : ''}
         </div>
         ${bk.remarks ? `<div style="color:var(--text-muted); margin-top:4px; white-space:pre-line;">${escapeDriverHtml(bk.remarks)}</div>` : ''}
       </div>`
    : '';

  const contactActions = (canViewCustomer && cleanPhone)
    ? `<div class="action-row">
         <a href="tel:+852${escapeDriverHtml(cleanPhone)}" class="btn-call">
           <i class="fa-solid fa-phone"></i> 致電客人
         </a>
         <a href="https://wa.me/852${escapeDriverHtml(cleanPhone)}" target="_blank" class="btn-wa">
           <i class="fa-brands fa-whatsapp"></i> WhatsApp
         </a>
       </div>`
    : '';

  return `
    <div class="order-card booking-card ${hasModifiedUnread ? 'has-modified-unread' : ''}">
      <div class="order-header">
        <div class="order-header-left">
          <span class="order-id">#${escapeDriverHtml(bookingCode || '預約')}</span>
          ${placedTimeStr ? `<span class="order-time-meta">· 落單 ${escapeDriverHtml(placedTimeStr)}</span>` : ''}
        </div>
        <div class="order-header-right">
          ${modifiedBadgeHtml}
          ${statusBadge}
        </div>
      </div>

      ${modifiedBoxHtml}
      ${assignedBox}

      <div class="booking-time-box">
        <span class="booking-time-label"><i class="fa-regular fa-clock"></i> 預約時間</span>
        <span class="booking-time-val">${escapeDriverHtml(scheduledTimeStr)}</span>
      </div>

      <div class="route-box">
        <div class="route-row"><span class="dot-start">起</span><span>${escapeDriverHtml(pickupText)}</span></div>
        ${bk.stopovers ? `<div class="route-row"><span class="dot-stop">途</span><span>${escapeDriverHtml(bk.stopovers)}</span></div>` : ''}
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
            <span class="info-val">${escapeDriverHtml(bk.fareMode || '-')}</span>
          </div>
          <div class="split-part">
            <span class="info-label">預計車費：</span>
            <span class="fare-highlight">${bk.estimatedFare ? `HK$ ${escapeDriverHtml(bk.estimatedFare)}` : '-'}</span>
          </div>
        </div>
      </div>

      ${contactHtml}
      ${actionButtons.length > 0 ? `<div class="action-row" style="margin-bottom:8px;">${actionButtons.join('')}</div>` : ''}
      ${contactActions}
    </div>
  `;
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