const { google } = require('googleapis');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'
};

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID_INSTANT = process.env.TELEGRAM_CHAT_ID_INSTANT;
const DISCORD_WEBHOOK_INSTANT = process.env.DISCORD_WEBHOOK_INSTANT;
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const SKIP_EXTERNAL_NOTIFY = process.env.SKIP_EXTERNAL_NOTIFY === 'true';

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8'
    },
    body: JSON.stringify(payload)
  };
}

function normalizePhoneDigits(val) {
  const digits = String(val ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 8 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return digits;
}

function extractLast4FromInput(rawInput) {
  const digits = normalizePhoneDigits(rawInput);
  if (!digits || digits.length < 4) return '';
  return digits.slice(-4);
}

function normalizeBookingId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^#/, '');
}

function isOrderAlreadyClaimed(row) {
  if (!row || typeof row !== 'object') return false;
  const st = String(row.status || '').trim().toLowerCase();
  if (st === 'claimed' || st === 'in_progress' || st === 'ongoing' || st === 'assigned') {
    return true;
  }
  if (row.claimed_by_profile_id || row.claimed_by_name) {
    return true;
  }
  return false;
}

function isOrderCancelledRow(row) {
  if (!row || typeof row !== 'object') return false;
  const st = String(row.status || '').trim().toLowerCase();
  return st === 'cancelled' || st === 'canceled' || st === 'cancelled_by_customer';
}

function isOrderCompletedRow(row) {
  if (!row || typeof row !== 'object') return false;
  const st = String(row.status || '').trim().toLowerCase();
  return st === 'completed' || st === 'done' || st === 'finished';
}

function formatTimeHK(isoStr) {
  if (!isoStr) return null;
  try {
    return new Date(isoStr).toLocaleString('zh-HK', {
      timeZone: 'Asia/Hong_Kong',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  } catch {
    return isoStr;
  }
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

function getOptionalCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    return null;
  }
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT),
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
}

async function deleteCalendarEventForOrder(orderRow) {
  const calendar = getOptionalCalendarClient();
  if (!calendar) return false;

  const calendarId = process.env.GOOGLE_CALENDAR_ID;
  const directEventId = String(
    orderRow?.calendar_event_id || orderRow?.google_event_id || orderRow?.event_id || ''
  ).trim();
  const bookingId = normalizeBookingId(orderRow?.booking_id || '');

  try {
    if (directEventId) {
      try {
        await calendar.events.delete({ calendarId, eventId: directEventId });
        return true;
      } catch (e) {
        if (e && (e.code === 404 || e.code === 410 || e.status === 404 || e.status === 410)) {
          return true;
        }
        throw e;
      }
    }

    if (bookingId && /^\d{4}$/.test(bookingId)) {
      const listRes = await calendar.events.list({
        calendarId,
        privateExtendedProperty: ['bookingId=' + bookingId],
        maxResults: 5
      });
      const items = listRes.data.items || [];
      for (const ev of items) {
        if (!ev.id) continue;
        try {
          await calendar.events.delete({ calendarId, eventId: ev.id });
        } catch (e) {
          if (!(e && (e.code === 404 || e.code === 410 || e.status === 404 || e.status === 410))) {
            console.warn('[Calendar Sync] 刪除即時單事件失敗：', e?.message || e);
          }
        }
      }
      return items.length > 0;
    }
  } catch (e) {
    console.warn('[Calendar Sync] 清理即時單日曆事件出錯：', e?.message || e);
  }
  return false;
}

function convertToTelegramHtml(text) {
  if (!text) return '';
  let result = String(text);

  result = result.replace(/```(\w*)\n?([\s\S]*?)```/g, function (_, _lang, code) {
    return String(code).trim();
  });

  result = result.replace(/`([^`]+)`/g, '<code>$1</code>');

  result = result.replace(/\*\*\[([^\]]+)\]\(<([^>]+)>\)\*\*/g, function (_, label, url) {
    return '<a href="' + url + '"><b>' + label + '</b></a>';
  });
  result = result.replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, function (_, label, url) {
    return '<a href="' + url + '"><b>' + label + '</b></a>';
  });

  result = result.replace(/\[([^\]]+)\]\(<([^>]+)>\)/g, function (_, label, url) {
    return '<a href="' + url + '">' + label + '</a>';
  });
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, label, url) {
    return '<a href="' + url + '">' + label + '</a>';
  });

  result = result.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');

  const placeholders = [];
  result = result.replace(/<a href="[^"]+">[\s\S]*?<\/a>|<b>[^<]+<\/b>|<code>[^<]+<\/code>/g, function (m) {
    placeholders.push(m);
    return '\u0000' + (placeholders.length - 1) + '\u0000';
  });

  result = result.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  result = result.replace(/\u0000(\d+)\u0000/g, function (_, idx) {
    return placeholders[parseInt(idx, 10)];
  });

  return result;
}

function formatUpdatedOrderGroupMessage(orderRow) {
  const bookingId = normalizeBookingId(orderRow?.booking_id || '');
  const nowStr = new Date().toLocaleString('zh-HK', {
    timeZone: 'Asia/Hong_Kong',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });

  const existingMsg = String(orderRow?.customer_message || '').trim();
  if (existingMsg) {
    const cleaned = existingMsg
      .replace(/^🔄\s*\*\*【訂單已修改】\*\*[^\n]*\n*/m, '')
      .trim();
    const header = `🔄 **【訂單已修改】** _(${nowStr})_\n🆔 \`${bookingId}\`\n\n`;
    if (cleaned.includes(`#${bookingId}`) || cleaned.includes(`\`${bookingId}\``)) {
      return `🔄 **【訂單已修改】** _(${nowStr})_\n\n${cleaned}`;
    }
    return header + cleaned;
  }

  const stops = Array.isArray(orderRow?.stopovers)
    ? orderRow.stopovers.filter(Boolean).join('、')
    : String(orderRow?.stopovers || '').trim();
  const fare = Number(orderRow?.estimated_fare) || 0;
  const fareMode = String(orderRow?.fare_mode || orderRow?.discount_mode || '').trim();
  const remarks = String(orderRow?.remarks || '').trim();
  const phone = String(orderRow?.customer_phone || '').trim();
  const contactName = String(orderRow?.customer_name || '客人').trim();

  const lines = [
    `🔄 **【訂單已修改】** _(${nowStr})_`,
    `⚡ 即時訂單 ⚡`,
    `🆔 \`${bookingId}\``,
    `📍 起點：${orderRow?.pickup || '-'}`,
    ...(stops ? [`🛑 中途站：${stops}`] : []),
    `🏁 終點：${orderRow?.dropoff || '-'}`,
    `🚘 車款：${orderRow?.car_type || '-'}`,
    ...(fareMode ? [`💎 收費模式：${fareMode}`] : []),
    `💰 預計車費總額：HK$ ${fare}`,
    `👥 人數：${orderRow?.passengers || '-'} · 🧳 行李：${orderRow?.luggages || '-'}`,
    ...(remarks ? [`📝 備注：${remarks}`] : []),
    `👤 聯絡人：${contactName}`,
    ...(phone ? [`📞 電話：${phone}`] : [])
  ];
  return lines.join('\n');
}

async function sendTelegramInstantText(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID_INSTANT) {
    return { success: false, messageId: null };
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const htmlMessage = convertToTelegramHtml(message);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID_INSTANT,
        text: htmlMessage,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok) {
      return { success: true, messageId: data.result?.message_id || null };
    }
    console.warn('[TG Sync] sendMessage 失敗：', data?.description || res.status);
    return { success: false, messageId: null };
  } catch (e) {
    console.warn('[TG Sync] sendMessage 拋錯：', e?.message || e);
    return { success: false, messageId: null };
  }
}

async function deleteTelegramInstantMessage(messageId, chatIdOverride = '') {
  const targetChatId = String(chatIdOverride || TELEGRAM_CHAT_ID_INSTANT || '').trim();
  if (!messageId || !TELEGRAM_BOT_TOKEN || !targetChatId) return false;
  const parsedId = parseInt(String(messageId).trim(), 10);
  if (!Number.isFinite(parsedId)) return false;

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: targetChatId,
        message_id: parsedId
      })
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok) {
      return true;
    }
    console.warn('[TG Sync] deleteMessage 失敗：', data?.description || res.status);
    return false;
  } catch (e) {
    console.warn('[TG Sync] deleteMessage 拋錯：', e?.message || e);
    return false;
  }
}

async function sendDiscordInstantText(content) {
  if (!DISCORD_WEBHOOK_INSTANT) return null;
  const baseUrl = String(DISCORD_WEBHOOK_INSTANT).replace(/\?.*$/, '');
  const waitUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}wait=true`;

  try {
    const res = await fetch(waitUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: String(content || '').slice(0, 2000),
        flags: 4
      })
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      return json?.id || null;
    }
    console.warn('[DC Sync] 發送新訊息失敗：', res.status);
    return null;
  } catch (e) {
    console.warn('[DC Sync] 發送新訊息拋錯：', e?.message || e);
    return null;
  }
}

async function deleteDiscordInstantMessage(messageId, channelId = '') {
  if (!messageId) return false;
  const cleanMsgId = String(messageId).trim();

  if (DISCORD_BOT_TOKEN && channelId) {
    const botUrl = `https://discord.com/api/v10/channels/${encodeURIComponent(String(channelId).trim())}/messages/${encodeURIComponent(cleanMsgId)}`;
    try {
      const res = await fetch(botUrl, {
        method: 'DELETE',
        headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` }
      });
      if (res.ok || res.status === 404) return true;
    } catch (e) {
      console.warn('[DC Sync] Bot 刪除訊息拋錯：', e?.message || e);
    }
  }

  if (!DISCORD_WEBHOOK_INSTANT) return false;
  const wh = parseDiscordWebhook(DISCORD_WEBHOOK_INSTANT);
  if (!wh) return false;

  const deleteUrl = `https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(cleanMsgId)}`;
  try {
    const res = await fetch(deleteUrl, { method: 'DELETE' });
    if (res.ok || res.status === 404) {
      return true;
    }
    console.warn('[DC Sync] 刪除訊息失敗：', res.status);
    return false;
  } catch (e) {
    console.warn('[DC Sync] 刪除訊息拋錯：', e?.message || e);
    return false;
  }
}

async function syncInstantOrderGroupOnCancel(existingRow, sbRequest) {
  if (!existingRow) return;

  const tgMsgId = existingRow.telegram_message_id || existingRow.tg_message_id || '';
  const tgChatId = existingRow.telegram_chat_id || existingRow.tg_chat_id || '';
  const dcMsgId = existingRow.discord_message_id || existingRow.dc_message_id || '';
  const dcChannelId = existingRow.discord_channel_id || existingRow.dc_channel_id || '';
  const bookingId = normalizeBookingId(existingRow.booking_id || '');

  console.log('[Instant Cancel Sync] 準備刪除外部訊息及日曆：', {
    bookingId,
    tgMsgId: tgMsgId || '(無)',
    dcMsgId: dcMsgId || '(無)'
  });

  const tasks = [deleteCalendarEventForOrder(existingRow)];
  if (!SKIP_EXTERNAL_NOTIFY) {
    if (tgMsgId) tasks.push(deleteTelegramInstantMessage(tgMsgId, tgChatId));
    if (dcMsgId) tasks.push(deleteDiscordInstantMessage(dcMsgId, dcChannelId));
  }
  await Promise.allSettled(tasks);

  if (bookingId && sbRequest) {
    await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        telegram_message_id: null,
        discord_message_id: null
      })
    }).catch(() => {});
  }
}

async function syncInstantOrderGroupOnUpdate(existingRow, updatedRow, sbRequest) {
  if (SKIP_EXTERNAL_NOTIFY || !updatedRow) return;

  const bookingId = normalizeBookingId(updatedRow.booking_id || existingRow?.booking_id || '');
  const oldTgMsgId = existingRow?.telegram_message_id || updatedRow?.telegram_message_id || '';
  const oldDcMsgId = existingRow?.discord_message_id || updatedRow?.discord_message_id || '';
  const formattedMsg = formatUpdatedOrderGroupMessage(updatedRow);

  const [tgSendRes, dcNewId] = await Promise.all([
    sendTelegramInstantText(formattedMsg),
    sendDiscordInstantText(formattedMsg)
  ]);

  const cleanupTasks = [];
  if (tgSendRes.success && oldTgMsgId) {
    cleanupTasks.push(deleteTelegramInstantMessage(oldTgMsgId, existingRow?.telegram_chat_id || ''));
  }
  if (dcNewId && oldDcMsgId && String(dcNewId) !== String(oldDcMsgId)) {
    cleanupTasks.push(deleteDiscordInstantMessage(oldDcMsgId, existingRow?.discord_channel_id || ''));
  }
  if (cleanupTasks.length > 0) {
    await Promise.allSettled(cleanupTasks);
  }

  const nextIdsPatch = {};
  if (tgSendRes.messageId) nextIdsPatch.telegram_message_id = String(tgSendRes.messageId);
  if (dcNewId) nextIdsPatch.discord_message_id = String(dcNewId);

  if (bookingId && sbRequest && Object.keys(nextIdsPatch).length > 0) {
    await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}`, {
      method: 'PATCH',
      body: JSON.stringify(nextIdsPatch)
    }).catch(() => {});
  }
}

function formatPassengerOrderResponse(row, { includeSensitive = false } = {}) {
  if (!row) return null;
  const isClaimed = isOrderAlreadyClaimed(row);
  const isCancelled = isOrderCancelledRow(row);
  const isCompleted = isOrderCompletedRow(row);

  let effectiveStatus = 'open';
  if (isCancelled) {
    effectiveStatus = 'cancelled';
  } else if (isCompleted) {
    effectiveStatus = 'completed';
  } else if (isClaimed) {
    effectiveStatus = 'claimed';
  }

  const claimedBy = isClaimed
    ? {
        id: row.claimed_by_profile_id || null,
        name: row.claimed_by_name || '已指派司機',
        phone: row.claimed_by_phone || '',
        plate: row.claimed_by_plate || ''
      }
    : null;

  const base = {
    bookingId: row.booking_id,
    status: effectiveStatus,
    rawStatus: row.status || 'open',
    isClaimed,
    isCancelled,
    isCompleted,
    canPassengerModify: !isClaimed && !isCancelled && !isCompleted,
    canPassengerCancel: !isClaimed && !isCancelled && !isCompleted,
    createdAt: formatTimeHK(row.created_at) || '剛剛',
    createdAtIso: row.created_at || null,
    claimedAt: row.claimed_at ? formatTimeHK(row.claimed_at) : null,
    claimedAtIso: row.claimed_at || null,
    completedAt: row.completed_at ? formatTimeHK(row.completed_at) : null,
    cancelledAt: row.cancelled_at ? formatTimeHK(row.cancelled_at) : null,
    cancelledBy: row.cancelled_by || null,
    pickup: row.pickup || '',
    dropoff: row.dropoff || '',
    stopovers: Array.isArray(row.stopovers) ? row.stopovers : [],
    carType: row.car_type || '',
    fareMode: row.fare_mode || row.discount_mode || '',
    estimatedFare: Number(row.estimated_fare) || 0,
    baseFare: Number(row.base_fare) || 0,
    tunnelFee: Number(row.tunnel_fee) || 0,
    tunnelNote: row.tunnel_note || '無',
    passengers: row.passengers || '',
    luggages: row.luggages || '',
    remarks: row.remarks || '',
    customerName: row.customer_name || '客人',
    claimedBy
  };

  if (includeSensitive) {
    base.customerPhone = row.customer_phone || '';
    base.customerMessage = row.customer_message || '';
  }

  return base;
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS_HEADERS, body: '' };
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('[PASSENGER ORDER] 缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
    return jsonResponse(500, {
      success: false,
      error: '伺服器尚未設定資料庫連線'
    });
  }

  const cleanUrl = SUPABASE_URL.replace(/\/+$/, '');
  const dbHeaders = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  async function sbRequest(path, options = {}) {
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
      const msg = typeof data === 'string' ? data : (data?.message || `資料庫請求失敗 (${res.status})`);
      const err = new Error(msg);
      err.code = data?.code || '';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function patchOrderSafe(filterQuery, fullPatch, fallbackPatch) {
    try {
      return await sbRequest(`instant_orders?${filterQuery}`, {
        method: 'PATCH',
        body: JSON.stringify(fullPatch)
      });
    } catch (err) {
      const msg = String(err?.message || '');
      if (fallbackPatch && /column|does not exist|schema cache/i.test(msg)) {
        return await sbRequest(`instant_orders?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify(fallbackPatch)
        });
      }
      throw err;
    }
  }

  async function fetchOrderByBookingId(bookingId) {
    const cleanId = normalizeBookingId(bookingId);
    if (!cleanId) return null;
    const rows = await sbRequest(
      `instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&limit=1`
    );
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  function verifyPhoneOrLast4(row, inputVal) {
    const rawStr = String(inputVal ?? '').trim();
    const extractedLast4 = extractLast4FromInput(rawStr);
    if (!/^\d{4}$/.test(extractedLast4)) {
      return { ok: false, error: '請輸入有效嘅電話或最後 4 位數字' };
    }
    const storedDigits = normalizePhoneDigits(row?.customer_phone);
    if (!storedDigits || storedDigits.length < 4) {
      return { ok: false, error: '此訂單未有登記完整電話號碼，未能驗證' };
    }
    const storedLast4 = storedDigits.slice(-4);
    if (storedLast4 !== extractedLast4) {
      return { ok: false, error: '電話號碼或最後 4 位數字唔啱，請重新輸入' };
    }
    return { ok: true };
  }

  try {
    if (event.httpMethod === 'GET') {
      const params = event.queryStringParameters || {};
      const bookingId = normalizeBookingId(params.bookingId || params.booking_id || '');
      const phoneInput = String(params.phoneLast4 || params.last4 || params.phone || '').trim();

      if (!bookingId) {
        return jsonResponse(400, { success: false, error: '缺少訂單編號' });
      }

      const row = await fetchOrderByBookingId(bookingId);
      if (!row) {
        return jsonResponse(404, { success: false, error: '搵唔到該即時訂單' });
      }

      const hasValidPhoneOrLast4 = /^\d{4}$/.test(extractLast4FromInput(phoneInput));
      if (hasValidPhoneOrLast4) {
        const check = verifyPhoneOrLast4(row, phoneInput);
        if (!check.ok) {
          return jsonResponse(403, { success: false, error: check.error });
        }
      }

      return jsonResponse(200, {
        success: true,
        order: formatPassengerOrderResponse(row, { includeSensitive: hasValidPhoneOrLast4 })
      });
    }

    if (event.httpMethod === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const action = String(body.action || '').trim().toLowerCase();
      const bookingId = normalizeBookingId(body.bookingId || body.booking_id || '');
      const phoneInput = String(body.phoneLast4 ?? body.last4 ?? body.phone ?? '').trim();

      if (!bookingId) {
        return jsonResponse(400, { success: false, error: '缺少訂單編號' });
      }

      const existingRow = await fetchOrderByBookingId(bookingId);
      if (!existingRow) {
        return jsonResponse(404, { success: false, error: '搵唔到該即時訂單' });
      }

      if (action === 'status' || action === 'get') {
        const hasValidPhoneOrLast4 = /^\d{4}$/.test(extractLast4FromInput(phoneInput));
        if (hasValidPhoneOrLast4) {
          const check = verifyPhoneOrLast4(existingRow, phoneInput);
          if (!check.ok) {
            return jsonResponse(403, { success: false, error: check.error });
          }
        }
        return jsonResponse(200, {
          success: true,
          order: formatPassengerOrderResponse(existingRow, { includeSensitive: hasValidPhoneOrLast4 })
        });
      }

      const phoneCheck = verifyPhoneOrLast4(existingRow, phoneInput);
      if (!phoneCheck.ok) {
        return jsonResponse(403, { success: false, error: phoneCheck.error });
      }

      if (action === 'cancel') {
        if (isOrderCancelledRow(existingRow)) {
          await syncInstantOrderGroupOnCancel(existingRow, sbRequest);
          return jsonResponse(200, {
            success: true,
            alreadyCancelled: true,
            message: '此訂單已經取消',
            order: formatPassengerOrderResponse(existingRow, { includeSensitive: true })
          });
        }

        if (isOrderAlreadyClaimed(existingRow)) {
          return jsonResponse(409, {
            success: false,
            code: 'ALREADY_CLAIMED',
            error: '司機已經接咗呢張單，未能直接取消；如需協助請聯絡客服或司機。',
            order: formatPassengerOrderResponse(existingRow, { includeSensitive: false })
          });
        }

        if (isOrderCompletedRow(existingRow)) {
          return jsonResponse(409, {
            success: false,
            code: 'ALREADY_COMPLETED',
            error: '此行程已完成，未能取消',
            order: formatPassengerOrderResponse(existingRow, { includeSensitive: false })
          });
        }

        const nowIso = new Date().toISOString();
        const fullCancelPatch = {
          status: 'cancelled',
          cancelled_at: nowIso,
          cancelled_by: '客人自行取消',
          cancel_source: 'customer',
          cancelled_by_customer: true,
          updated_at: nowIso
        };
        const fallbackCancelPatch = {
          status: 'cancelled',
          cancelled_at: nowIso,
          cancelled_by: '客人自行取消'
        };

        const updatedRows = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
          fullCancelPatch,
          fallbackCancelPatch
        );

        if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
          const latestRow = await fetchOrderByBookingId(bookingId);
          if (latestRow && isOrderAlreadyClaimed(latestRow)) {
            return jsonResponse(409, {
              success: false,
              code: 'ALREADY_CLAIMED',
              error: '剛巧有司機接咗呢張單，未能取消；請直接聯絡接單司機。',
              order: formatPassengerOrderResponse(latestRow, { includeSensitive: false })
            });
          }
          return jsonResponse(409, {
            success: false,
            error: '訂單狀態已變更，未能取消，請重新整理查看'
          });
        }

        const cancelledRow = {
          ...existingRow,
          ...updatedRows[0],
          status: 'cancelled',
          cancelled_at: updatedRows[0].cancelled_at || nowIso,
          cancelled_by: updatedRows[0].cancelled_by || '客人自行取消'
        };

        await syncInstantOrderGroupOnCancel(existingRow, sbRequest);

        return jsonResponse(200, {
          success: true,
          message: '已成功取消即時訂單',
          order: formatPassengerOrderResponse(cancelledRow, { includeSensitive: true })
        });
      }

      if (action === 'update') {
        if (isOrderCancelledRow(existingRow)) {
          return jsonResponse(409, {
            success: false,
            code: 'ORDER_CANCELLED',
            error: '此訂單已取消，未能修改'
          });
        }

        if (isOrderAlreadyClaimed(existingRow)) {
          return jsonResponse(409, {
            success: false,
            code: 'ALREADY_CLAIMED',
            error: '司機已經接咗呢張單，未能修改；如需更改行程請直接聯絡司機。',
            order: formatPassengerOrderResponse(existingRow, { includeSensitive: false })
          });
        }

        if (isOrderCompletedRow(existingRow)) {
          return jsonResponse(409, {
            success: false,
            code: 'ALREADY_COMPLETED',
            error: '此行程已完成，未能修改'
          });
        }

        const patchInput = body.updates && typeof body.updates === 'object' ? body.updates : body;
        const nowIso = new Date().toISOString();
        const fullUpdatePatch = {
          updated_at: nowIso
        };
        const fallbackUpdatePatch = {};

        function assignField(colName, val) {
          fullUpdatePatch[colName] = val;
          fallbackUpdatePatch[colName] = val;
        }

        if (patchInput.pickup !== undefined) {
          const v = String(patchInput.pickup || '').trim();
          if (!v) return jsonResponse(400, { success: false, error: '起點唔可以為空' });
          assignField('pickup', v);
        }

        if (patchInput.dropoff !== undefined) {
          const v = String(patchInput.dropoff || '').trim();
          if (!v) return jsonResponse(400, { success: false, error: '終點唔可以為空' });
          assignField('dropoff', v);
        }

        if (patchInput.stopovers !== undefined) {
          const stopsArr = Array.isArray(patchInput.stopovers)
            ? patchInput.stopovers.map(s => String(s || '').trim()).filter(Boolean)
            : String(patchInput.stopovers || '')
                .split(/\s*(?:\n|\||→|->|、|；|;)\s*/)
                .map(s => s.trim())
                .filter(Boolean);
          assignField('stopovers', stopsArr);
        }

        if (patchInput.carType !== undefined || patchInput.car_type !== undefined) {
          const v = String(patchInput.carType ?? patchInput.car_type ?? '').trim();
          if (v) assignField('car_type', v);
        }

        if (patchInput.fareMode !== undefined || patchInput.fare_mode !== undefined) {
          const v = String(patchInput.fareMode ?? patchInput.fare_mode ?? '').trim();
          assignField('fare_mode', v);
          fullUpdatePatch.discount_mode = v;
        }

        if (patchInput.estimatedFare !== undefined || patchInput.estimated_fare !== undefined) {
          const num = Number(patchInput.estimatedFare ?? patchInput.estimated_fare);
          if (!Number.isNaN(num) && num >= 0) {
            assignField('estimated_fare', num);
          }
        }

        if (patchInput.baseFare !== undefined || patchInput.base_fare !== undefined) {
          const num = Number(patchInput.baseFare ?? patchInput.base_fare);
          if (!Number.isNaN(num) && num >= 0) {
            fullUpdatePatch.base_fare = num;
          }
        }

        if (patchInput.tunnelFee !== undefined || patchInput.tunnel_fee !== undefined) {
          const num = Number(patchInput.tunnelFee ?? patchInput.tunnel_fee);
          if (!Number.isNaN(num) && num >= 0) {
            fullUpdatePatch.tunnel_fee = num;
          }
        }

        if (patchInput.tunnelNote !== undefined || patchInput.tunnel_note !== undefined) {
          fullUpdatePatch.tunnel_note = String(patchInput.tunnelNote ?? patchInput.tunnel_note ?? '').trim();
        }

        if (patchInput.passengers !== undefined) {
          assignField('passengers', String(patchInput.passengers || '').trim());
        }

        if (patchInput.luggages !== undefined) {
          assignField('luggages', String(patchInput.luggages || '').trim());
        }

        if (patchInput.remarks !== undefined) {
          assignField('remarks', String(patchInput.remarks || '').trim());
        }

        if (patchInput.customerName !== undefined || patchInput.customer_name !== undefined) {
          const v = String(patchInput.customerName ?? patchInput.customer_name ?? '').trim();
          if (v) assignField('customer_name', v);
        }

        if (patchInput.customerMessage !== undefined || patchInput.customer_message !== undefined) {
          fullUpdatePatch.customer_message = String(patchInput.customerMessage ?? patchInput.customer_message ?? '').trim();
        }

        const updatedRows = await patchOrderSafe(
          `booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
          fullUpdatePatch,
          fallbackUpdatePatch
        );

        if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
          const latestRow = await fetchOrderByBookingId(bookingId);
          if (latestRow && isOrderAlreadyClaimed(latestRow)) {
            return jsonResponse(409, {
              success: false,
              code: 'ALREADY_CLAIMED',
              error: '剛巧有司機接咗呢張單，未能修改；請直接聯絡接單司機。',
              order: formatPassengerOrderResponse(latestRow, { includeSensitive: false })
            });
          }
          return jsonResponse(409, {
            success: false,
            error: '訂單狀態已變更，未能修改，請重新整理查看'
          });
        }

        const mergedRow = {
          ...existingRow,
          ...updatedRows[0]
        };

        await syncInstantOrderGroupOnUpdate(existingRow, mergedRow, sbRequest);

        return jsonResponse(200, {
          success: true,
          message: '已成功更新即時訂單',
          order: formatPassengerOrderResponse(mergedRow, { includeSensitive: true })
        });
      }

      return jsonResponse(400, {
        success: false,
        error: '不支援嘅操作（只支援 status、update、cancel）'
      });
    }

    return jsonResponse(405, { success: false, error: '只支援 GET 或 POST' });
  } catch (err) {
    console.error('[PASSENGER ORDER ERROR]', {
      message: err?.message || String(err),
      stack: err?.stack || ''
    });
    return jsonResponse(500, {
      success: false,
      error: err?.message || '伺服器處理請求時出錯'
    });
  }
};