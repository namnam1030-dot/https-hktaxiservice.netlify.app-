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

  const TEST_REMARK_MARKER_RE = /(?:^|[^a-zA-Z])test(?=$|[^a-zA-Z])|【測試】|\[測試\]|測試/i;
  const TEST_TAG_ONLY_RE = /【測試】|\[測試\]/i;

  function isTestSiteRuntime(ev = null) {
    if (String(process.env.IS_TEST_SITE || '').trim().toLowerCase() === 'true') return true;
    if (String(process.env.SITE_MODE || '').trim().toLowerCase() === 'test') return true;
    const hostHint = String(
      (ev && ev.headers && (ev.headers['x-forwarded-host'] || ev.headers.host || ev.headers.Host)) || ''
    );
    const envStr = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.SITE_NAME, hostHint].join(' ');
    return /hktaxiservice-test/i.test(envStr);
  }

  function isAllowTestToProdEnabled() {
    const v = String(process.env.ALLOW_TEST_TO_PROD || '').trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }

  function isTestOrderRow(row) {
    if (!row || typeof row !== 'object') return false;
    if (row.remarks && TEST_REMARK_MARKER_RE.test(String(row.remarks))) return true;
    if (row.pickup && TEST_TAG_ONLY_RE.test(String(row.pickup))) return true;
    const msg = String(row.customer_message || '');
    if (TEST_TAG_ONLY_RE.test(msg)) return true;
    const m = msg.match(/(?:📝\s*)?(?:備注|備註|Remarks?)[：:]\s*([^\n]+)/i);
    if (m && m[1] && TEST_REMARK_MARKER_RE.test(m[1])) return true;
    return false;
  }

  const IS_TEST_SITE = isTestSiteRuntime(event);
  const ALLOW_TEST_TO_PROD = isAllowTestToProdEnabled();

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

  function isEnvFlagTrue(val) {
    const s = String(val || '').trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  }

  async function cleanupExternalMessagesOnCancel(row = {}) {
    const skipAll = isEnvFlagTrue(process.env.SKIP_EXTERNAL_NOTIFY);
    const skipDiscord = skipAll || isEnvFlagTrue(process.env.SKIP_DISCORD_NOTIFY);
    const skipTelegram = skipAll || isEnvFlagTrue(process.env.SKIP_TELEGRAM_NOTIFY);
    if ((skipDiscord && skipTelegram) || !row) return;

    const rowIsTest = isTestOrderRow(row);
    const isBookingRow = /^\[預約單\b/.test(String(row.remarks || '').trim());
    let tgToken = '';
    let tgChatId = '';
    let dcBotToken = '';
    let dcWebhook = '';

    if (rowIsTest) {
      if (IS_TEST_SITE) {
        tgToken = process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
        tgChatId = isBookingRow
          ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || process.env.TELEGRAM_CHAT_ID_BOOKING || '')
          : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || process.env.TELEGRAM_CHAT_ID_INSTANT || '');
        dcBotToken = process.env.TEST_DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '';
        dcWebhook = isBookingRow
          ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || process.env.DISCORD_WEBHOOK_BOOKING || '')
          : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || process.env.DISCORD_WEBHOOK_INSTANT || '');
      } else if (ALLOW_TEST_TO_PROD) {
        tgToken = process.env.TELEGRAM_BOT_TOKEN || '';
        tgChatId = isBookingRow ? (process.env.TELEGRAM_CHAT_ID_BOOKING || '') : (process.env.TELEGRAM_CHAT_ID_INSTANT || '');
        dcBotToken = process.env.DISCORD_BOT_TOKEN || '';
        dcWebhook = isBookingRow ? (process.env.DISCORD_WEBHOOK_BOOKING || '') : (process.env.DISCORD_WEBHOOK_INSTANT || '');
      } else {
        tgToken = process.env.TEST_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
        tgChatId = isBookingRow ? (process.env.TEST_TELEGRAM_CHAT_ID_BOOKING || '') : (process.env.TEST_TELEGRAM_CHAT_ID_INSTANT || '');
        dcBotToken = process.env.TEST_DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || '';
        dcWebhook = isBookingRow ? (process.env.TEST_DISCORD_WEBHOOK_BOOKING || '') : (process.env.TEST_DISCORD_WEBHOOK_INSTANT || '');
      }
    } else if (!IS_TEST_SITE) {
      tgToken = process.env.TELEGRAM_BOT_TOKEN || '';
      tgChatId = isBookingRow ? (process.env.TELEGRAM_CHAT_ID_BOOKING || '') : (process.env.TELEGRAM_CHAT_ID_INSTANT || '');
      dcBotToken = process.env.DISCORD_BOT_TOKEN || '';
      dcWebhook = isBookingRow ? (process.env.DISCORD_WEBHOOK_BOOKING || '') : (process.env.DISCORD_WEBHOOK_INSTANT || '');
    }

    const rowTgChat = row.telegram_chat_id || row.tg_chat_id || '';
    if (rowTgChat && !(rowIsTest && !IS_TEST_SITE && !ALLOW_TEST_TO_PROD)) {
      tgChatId = rowTgChat;
    }

    const tasks = [];
    const tgMsgIdRaw = row.telegram_message_id || row.tg_message_id || '';
    const parsedTgMsgId = parseInt(String(tgMsgIdRaw).trim(), 10);

    if (!skipTelegram && tgToken && tgChatId && Number.isFinite(parsedTgMsgId)) {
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
    const dcChannelId = String(row.discord_channel_id || row.dc_channel_id || '').trim();

    if (!skipDiscord && dcMsgId) {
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

  const profileRoleCache = new Map();

  function isUuidStr(val) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      String(val || '').trim()
    );
  }

  async function resolveClaimedProfileRole(row) {
    if (!row || typeof row !== 'object') return '';
    const pid = String(row.claimed_by_profile_id || '').trim();
    if (!pid || !isUuidStr(pid)) return '';
    const cached = profileRoleCache.get(pid);
    if (cached && (Date.now() - cached.ts) < 5 * 60 * 1000) {
      return cached.role;
    }
    try {
      const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(pid)}&select=role&limit=1`);
      const role = Array.isArray(rows) && rows[0] ? String(rows[0].role || '').trim().toLowerCase() : '';
      profileRoleCache.set(pid, { role, ts: Date.now() });
      return role;
    } catch {
      return '';
    }
  }

  function isAdminFollowFromLogs(row) {
    const logs = Array.isArray(row?.reassignment_logs) ? row.reassignment_logs : [];
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      const item = logs[i];
      if (!item) continue;
      const k = typeof item === 'object' ? String(item.kind || '').trim().toLowerCase() : '';
      const txt = typeof item === 'string' ? item.trim() : String(item.text || item.note || '').trim();
      if (k === 'assign' || k === 'reassign' || /^(?:已指派|已改派)/.test(txt)) return false;
      if (k === 'follow' || /^已接手跟進/.test(txt)) return true;
      if (k === 'claim' || /^已接單/.test(txt)) {
        if (/司機接單/.test(txt)) return false;
        if (/配對中/.test(txt)) return true;
      }
    }
    return false;
  }

  function isOrderShipped(row) {
    if (!row || typeof row !== 'object') return false;
    const s = String(row.status || '').trim().toLowerCase();
    if (s === 'shipped') return true;
    return Boolean(row.shipped_at);
  }

  function isDriverAssignedOrMatchedRow(row, claimedRole = '') {
    if (!row || typeof row !== 'object') return false;
    const s = String(row.status || '').trim().toLowerCase();
    if (s === 'open' || s === 'pending' || s === 'cancelled' || s === 'canceled' || s === 'cancelled_by_customer') {
      return false;
    }
    if (s === 'matched' || s === 'driver_matched' || s === 'paired' || Boolean(row.matched_at)) {
      return true;
    }
    if (claimedRole === 'driver') {
      return true;
    }
    if (claimedRole === 'admin') {
      return false;
    }
    if (s === 'matching' || isAdminFollowFromLogs(row)) {
      return false;
    }
    if (s === 'claimed' && Boolean(row.claimed_by_profile_id || row.claimed_by_name)) {
      return true;
    }
    return false;
  }

  function isUnshippedMatchingRow(row, claimedRole = '') {
    if (!row || typeof row !== 'object') return false;
    if (isOrderShipped(row) || isDriverAssignedOrMatchedRow(row, claimedRole)) return false;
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

  function formatSafeOrder(row, claimedRole = '') {
    const shipped = isOrderShipped(row);
    const statusLower = String(row.status || '').trim().toLowerCase();
    const isDriverAssigned = isDriverAssignedOrMatchedRow(row, claimedRole);
    const isAdminFollowOnly = isUnshippedMatchingRow(row, claimedRole);
    const isMatching = isAdminFollowOnly;
    const isMatched = Boolean(
      !isMatching &&
      (
        shipped ||
        isDriverAssigned ||
        statusLower === 'completed'
      )
    );
    const showDriverInfo = Boolean(
      !isMatching &&
      (
        isMatched ||
        statusLower === 'completed'
      )
    );
    const rawDriverPhone = showDriverInfo && row.claimed_by_phone
      ? normalizeDigits(row.claimed_by_phone)
      : '';
    const isCancelled = statusLower === 'cancelled' || statusLower === 'canceled' || statusLower === 'cancelled_by_customer';
    const activeStartAt = getActiveStartTimestampIso(row);
    const canCancel = Boolean(
      !isCancelled &&
      statusLower !== 'completed' &&
      (statusLower === 'open' || statusLower === 'pending' || isAdminFollowOnly)
    );

    return {
      bookingId: row.booking_id,
      status: isAdminFollowOnly ? 'matching' : row.status,
      matchStatus: isMatched ? 'matched' : 'unmatched',
      isMatched,
      isAdminFollowOnly,
      canCancel,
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
      driverName: showDriverInfo ? (row.claimed_by_name || '') : '',
      driverPlate: showDriverInfo ? (row.claimed_by_plate || '') : '',
      activeStartAt: activeStartAt,
      matchedAt: row.matched_at || (isMatched ? row.claimed_at : null) || null,
      shippedAt: row.shipped_at || null,
      shippedBy: row.shipped_by || null,
      shippedByPhone: row.shipped_by_phone || null,
      reassignmentLogs: row.reassignment_logs || null,
      assignedByAdmin: Boolean(row.assigned_by_admin),
      claimedByRole: isDriverAssigned
        ? 'driver'
        : (isAdminFollowOnly ? 'admin' : (row.assigned_by_admin ? 'admin' : ((row.claimed_by_profile_id || row.claimed_by_name) ? 'driver' : null))),
      cancelledAt: row.cancelled_at || null,
      cancelledBy: isCancelled ? (row.cancelled_by || '客人自行取消') : null
    };
  }

  const OPEN_TIMEOUT_CANCEL_REASON = '系統自動取消（5分鐘未接單）';
  const MATCHING_TIMEOUT_CANCEL_REASON = '系統自動取消（8分鐘未出貨）';
  const OPEN_TIMEOUT_MS = 5 * 60 * 1000;
  const MATCHING_TIMEOUT_MS = 8 * 60 * 1000;
  const CLAIMED_TIMEOUT_MS = 30 * 60 * 1000;

  async function applyOrderTimeoutsIfNeeded(row, claimedRole = '') {
    if (!row || !row.booking_id) return row;
    const rowIsTest = isTestOrderRow(row);
    if (IS_TEST_SITE && !rowIsTest) return row;
    if (!IS_TEST_SITE && rowIsTest && !ALLOW_TEST_TO_PROD) return row;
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

    if (isUnshippedMatchingRow(row, claimedRole)) {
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
      const statusClaimedRole = rawStatusOrder ? await resolveClaimedProfileRole(rawStatusOrder) : '';
      const statusOrder = rawStatusOrder ? await applyOrderTimeoutsIfNeeded(rawStatusOrder, statusClaimedRole) : null;

      if (!statusOrder) {
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({ success: false, error: '搵唔到呢張訂單編號' })
        };
      }

      const safeOrder = formatSafeOrder(statusOrder, statusClaimedRole);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          status: safeOrder.status,
          isMatched: safeOrder.isMatched,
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
    const orderClaimedRole = rawOrder ? await resolveClaimedProfileRole(rawOrder) : '';
    const order = rawOrder ? await applyOrderTimeoutsIfNeeded(rawOrder, orderClaimedRole) : null;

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
      const safeOrder = formatSafeOrder(order, orderClaimedRole);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          status: safeOrder.status,
          isMatched: safeOrder.isMatched,
          matchStatus: safeOrder.matchStatus,
          passengerStatusText: safeOrder.passengerStatusText,
          order: safeOrder
        })
      };
    }

    // 2. 修改訂單（僅限 open 狀態，加 status=eq.open 防撞單）
    if (action === 'update') {
      if (IS_TEST_SITE && !isTestOrderRow(order)) {
        return {
          statusCode: 403,
          headers,
          body: JSON.stringify({
            success: false,
            error: '測試網站不可修改正式訂單，請使用正式網站操作',
            order: formatSafeOrder(order)
          })
        };
      }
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
        let nextRem = String(updates.remarks).trim();
        if ((IS_TEST_SITE || isTestOrderRow(order)) && !TEST_REMARK_MARKER_RE.test(nextRem)) {
          nextRem = nextRem ? '【測試】' + nextRem : '【測試】';
        }
        patchData.remarks = nextRem;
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

      const poEditorName = (body.isStaffOrder && body.staffName)
        ? String(body.staffName).trim()
        : '自助修改';
      const poEditedAtIso = new Date().toISOString();
      let prevPoHistory = [];
      if (Array.isArray(order.edit_history) && order.edit_history.length > 0) {
        prevPoHistory = order.edit_history;
      } else if (order.last_edited_by || order.last_edited_at) {
        prevPoHistory = [{ by: order.last_edited_by || '自助修改', at: order.last_edited_at || null }];
      }
      const nextPoHistory = [...prevPoHistory, { by: poEditorName, at: poEditedAtIso }].slice(-20);

      const fullPatchData = {
        ...patchData,
        last_edited_by: poEditorName,
        last_edited_at: poEditedAtIso,
        edit_history: nextPoHistory
      };

      const updated = await patchOrderSafe(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.open`,
        fullPatchData,
        patchData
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

      try {
        const proto =
          (event && event.headers && (event.headers['x-forwarded-proto'] || event.headers['X-Forwarded-Proto'])) ||
          'https';
        const host =
          (event && event.headers && (event.headers['x-forwarded-host'] || event.headers['host'] || event.headers['Host'])) ||
          '';
        if (host) {
          const diffItems = [];
          if (patchData.pickup && patchData.pickup !== String(order.pickup || '').trim()) diffItems.push(`起點改為${patchData.pickup}`);
          if (patchData.dropoff && patchData.dropoff !== String(order.dropoff || '').trim()) diffItems.push(`終點改為${patchData.dropoff}`);
          if (patchData.car_type && patchData.car_type !== String(order.car_type || '').trim()) diffItems.push(`車款改為${patchData.car_type}`);
          if (patchData.remarks !== undefined && patchData.remarks !== String(order.remarks || '').trim()) diffItems.push('備註已更新');
          const updatedRow = updated[0];
          const updatedIsTest = isTestOrderRow(updatedRow) || isTestOrderRow(order);
          await fetch(`${proto}://${host}/.netlify/functions/dispatch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'notify_new_order',
              orderType: 'instant',
              isTestOrder: updatedIsTest,
              isModified: true,
              modifiedSummary: diffItems.slice(0, 2).join('、'),
              bookingId: cleanBookingId,
              order: {
                ...updatedRow,
                orderType: 'instant',
                isBookingOrder: false,
                isTestOrder: updatedIsTest,
                isModified: true
              }
            })
          });
        }
      } catch (pushErr) {
        console.warn('[Passenger Update Push Notify Warn]', pushErr?.message || pushErr);
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(updated[0]) })
      };
    }

    // 3. 客人自行取消訂單（open 或未出貨配對中狀態均可取消）
    if (action === 'cancel') {
      if (IS_TEST_SITE && !isTestOrderRow(order)) {
        return {
          statusCode: 403,
          headers,
          body: JSON.stringify({
            success: false,
            error: '測試網站不可取消正式訂單，請使用正式網站操作',
            order: formatSafeOrder(order)
          })
        };
      }
      const currentRawStatus = String(order.status || '').trim();
      const wasAdminFollowCancel = isUnshippedMatchingRow(order, orderClaimedRole);
      const canPassengerCancel = currentRawStatus === 'open' || currentRawStatus === 'pending' || wasAdminFollowCancel;
      if (!canPassengerCancel) {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '訂單已指派司機、已出貨或已結束，如需取消請直接聯絡客服',
            order: formatSafeOrder(order, orderClaimedRole)
          })
        };
      }

      const nowIso = new Date().toISOString();
      const cancelled = await patchOrderSafe(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.${encodeURIComponent(currentRawStatus)}`,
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
        const latestRaw = Array.isArray(latestRows) && latestRows[0] ? latestRows[0] : null;
        const latestRole = latestRaw ? await resolveClaimedProfileRole(latestRaw) : '';
        const latestOrder = latestRaw ? formatSafeOrder(latestRaw, latestRole) : null;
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

      if (wasAdminFollowCancel) {
        try {
          const proto =
            (event && event.headers && (event.headers['x-forwarded-proto'] || event.headers['X-Forwarded-Proto'])) ||
            'https';
          const host =
            (event && event.headers && (event.headers['x-forwarded-host'] || event.headers['host'] || event.headers['Host'])) ||
            '';
          if (host) {
            const cancelledIsTest = isTestOrderRow(cancelledRow) || isTestOrderRow(order);
            await fetch(`${proto}://${host}/.netlify/functions/dispatch`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'notify_new_order',
                orderType: 'instant',
                isTestOrder: cancelledIsTest,
                bookingId: cleanBookingId,
                order: {
                  ...cancelledRow,
                  orderType: 'instant',
                  isBookingOrder: false,
                  isTestOrder: cancelledIsTest,
                  isCancelledNotice: true
                }
              })
            });
          }
        } catch (pushErr) {
          console.warn('[Passenger Cancel Push Notify Warn]', pushErr?.message || pushErr);
        }
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(cancelledRow, orderClaimedRole) })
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
