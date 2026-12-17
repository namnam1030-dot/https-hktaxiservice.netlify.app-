import webpush from 'web-push';
import { google } from 'googleapis';

export const config = {
  schedule: '*/5 * * * *'
};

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

function getCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT || !process.env.GOOGLE_CALENDAR_ID) {
    throw new Error('未設定 GOOGLE_SERVICE_ACCOUNT 或 GOOGLE_CALENDAR_ID');
  }
  const credentials = parseServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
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

function formatStartDisplayHK(startRaw, priv = {}) {
  const dateStr = String(priv.date || '').trim();
  const timeStr = String(priv.time || '').trim();
  if (dateStr && timeStr) return `${dateStr} ${timeStr}`;
  if (!startRaw) return '';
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
    const hh = map.hour === '24' ? '00' : map.hour;
    return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}`;
  } catch {
    return String(startRaw);
  }
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).trim().match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

async function cleanupBookingExternalMessages(meta = {}) {
  if (process.env.SKIP_EXTERNAL_NOTIFY === 'true' || !meta) return;

  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = process.env.TELEGRAM_CHAT_ID_BOOKING;
  const tgMsgId = meta.telegram_message_id || '';

  const dcMsgId = meta.discord_message_id || '';
  const dcWebhook = String(process.env.DISCORD_WEBHOOK_BOOKING || '').trim();

  const tasks = [];

  if (tgMsgId && tgToken && tgChatId) {
    const parsedId = parseInt(String(tgMsgId).trim(), 10);
    if (Number.isFinite(parsedId)) {
      tasks.push(
        fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: String(tgChatId), message_id: parsedId })
        }).catch(() => {})
      );
    }
  }

  if (dcMsgId) {
    const wh = parseDiscordWebhook(dcWebhook);
    if (wh) {
      tasks.push(
        fetch(
          `https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(String(dcMsgId).trim())}`,
          { method: 'DELETE' }
        ).catch(() => {})
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

async function sbRequest(path, options = {}) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
  }
  const cleanUrl = supabaseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanUrl}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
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
    throw new Error(typeof data === 'string' ? data : (data?.message || `Supabase error (${res.status})`));
  }
  return data;
}

async function archiveManualDeletedBooking(syncRow, nowIso) {
  const cleanId = String(syncRow.booking_id || '').trim().replace(/^#/, '');
  if (!cleanId) return;

  try {
    const existing = await sbRequest(
      `instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}&select=id,booking_id&limit=1`
    ).catch(() => []);

    if (Array.isArray(existing) && existing.length > 0) {
      await sbRequest(`instant_orders?booking_id=eq.${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'cancelled',
          cancelled_by: '日曆手動刪除',
          cancelled_at: nowIso
        })
      });
      return;
    }

    const schedTag = [syncRow.date, syncRow.time].filter(Boolean).join(' ');
    const baseRemarks = String(syncRow.remarks || '').trim();
    const remarksWithTag = schedTag
      ? (baseRemarks ? `[預約單 ${schedTag}] ${baseRemarks}` : `[預約單 ${schedTag}]`)
      : (baseRemarks || '[預約單]');

    await sbRequest('instant_orders', {
      method: 'POST',
      body: JSON.stringify({
        booking_id: cleanId,
        status: 'cancelled',
        pickup: String(syncRow.pickup || '').trim(),
        dropoff: String(syncRow.dropoff || '').trim(),
        stopovers: Array.isArray(syncRow.stopovers) ? syncRow.stopovers : [],
        car_type: String(syncRow.car_type || '的士').trim(),
        fare_mode: String(syncRow.fare_mode || '正價').trim(),
        discount_mode: String(syncRow.fare_mode || '正價').trim(),
        customer_message: String(syncRow.customer_message || '').trim(),
        estimated_fare: Number(syncRow.estimated_fare) || 0,
        tunnel_note: String(syncRow.tunnel_note || '無').trim(),
        passengers: String(syncRow.passengers || '1 人').trim(),
        luggages: String(syncRow.luggages || '0 件').trim(),
        remarks: remarksWithTag,
        customer_name: String(syncRow.customer_name || '客人').trim(),
        customer_phone: String(syncRow.customer_phone || '').trim(),
        is_staff_order: Boolean(syncRow.is_staff_order),
        staff_name: syncRow.is_staff_order ? String(syncRow.staff_name || '管理員').trim() : null,
        cancelled_by: '日曆手動刪除',
        cancelled_at: nowIso
      })
    });
  } catch (e) {
    console.warn('[REMINDER-30M] 歸檔日曆手動刪除預約單失敗：', cleanId, e?.message || e);
  }
}

async function syncManuallyDeletedCalendarBookings(calendar, calendarItems, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  let activeSyncRows = [];
  try {
    const fetched = await sbRequest(
      'booking_calendar_sync?status=eq.active&order=created_at.desc&limit=150'
    );
    activeSyncRows = Array.isArray(fetched) ? fetched : [];
  } catch {
    return 0;
  }

  const fourteenDaysAgoIso = new Date(nowMs - 14 * 24 * 60 * 60 * 1000).toISOString();
  sbRequest(`booking_calendar_sync?created_at=lt.${encodeURIComponent(fourteenDaysAgoIso)}`, {
    method: 'DELETE'
  }).catch(() => {});

  if (activeSyncRows.length === 0) return 0;

  const calMap = new Map(
    (Array.isArray(calendarItems) ? calendarItems : [])
      .filter((ev) => ev && ev.id && ev.status !== 'cancelled')
      .map((ev) => [String(ev.id).trim(), ev])
  );

  let syncedCount = 0;

  for (const syncRow of activeSyncRows) {
    const evId = String(syncRow.calendar_event_id || '').trim();
    const bkId = String(syncRow.booking_id || '').trim().replace(/^#/, '');
    if (!evId || !bkId) continue;

    const existingEv = calMap.get(evId);
    if (existingEv) {
      const priv = (existingEv.extendedProperties && existingEv.extendedProperties.private) || {};
      const ds = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (ds === 'completed' || ds === 'contacted' || Boolean(priv.contactedAt || priv.completedAt)) {
        await sbRequest(`booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'completed', updated_at: nowIso })
        }).catch(() => {});
      }
      continue;
    }

    const createdMs = syncRow.created_at ? Date.parse(syncRow.created_at) : 0;
    if (Number.isFinite(createdMs) && createdMs > 0 && nowMs - createdMs < 15000) {
      continue;
    }

    let confirmedDeleted = false;
    try {
      const evRes = await calendar.events.get({
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        eventId: evId
      });
      const evData = evRes?.data;
      if (!evData || evData.status === 'cancelled') {
        confirmedDeleted = true;
      } else {
        continue;
      }
    } catch (getErr) {
      const code = Number(getErr?.code || getErr?.status || getErr?.response?.status || 0);
      if (code === 404 || code === 410) {
        confirmedDeleted = true;
      } else {
        continue;
      }
    }

    if (!confirmedDeleted) continue;

    let claimed = [];
    try {
      claimed = await sbRequest(
        `booking_calendar_sync?calendar_event_id=eq.${encodeURIComponent(evId)}&status=eq.active`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: 'cancelled', updated_at: nowIso })
        }
      );
    } catch {
      continue;
    }

    if (!Array.isArray(claimed) || claimed.length === 0) continue;

    await archiveManualDeletedBooking(syncRow, nowIso);
    await cleanupBookingExternalMessages(syncRow);
    syncedCount += 1;
    console.log('[REMINDER-30M] 已自動同步日曆手動刪除：', { bookingId: bkId, eventId: evId });
  }

  return syncedCount;
}

export default async function handler() {
  const nowMs = Date.now();
  const hasVapid = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  if (hasVapid) {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
  }

  try {
    const calendar = getCalendarClient();
    const timeMin = new Date(getTodayStartHkIso()).toISOString();
    const timeMax = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();

    const listRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 150
    });

    const items = Array.isArray(listRes.data?.items) ? listRes.data.items : [];

    // 1. 檢查並同步日曆手動刪除嘅預約單（歸檔至已取消 + 刪除 TG / Discord 訊息）
    const manualDeletedSynced = await syncManuallyDeletedCalendarBookings(calendar, items, nowMs).catch(() => 0);

    // 2. 檢查 30 分鐘內出發嘅預約單，只推播給所有活躍管理員
    const dueBookings = items.filter((ev) => {
      if (!ev || ev.status === 'cancelled') return false;
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      const desc = String(ev.description || '');
      const isBookingEvent =
        priv.orderType === 'booking' ||
        Boolean(priv.bookingId) ||
        desc.includes('[網站預約]') ||
        String(ev.summary || '').startsWith('🚕');
      if (!isBookingEvent) return false;

      if (priv.reminder30Sent === 'true') return false;

      const st = String(priv.dispatchStatus || '').trim().toLowerCase();
      if (
        st === 'completed' ||
        st === 'contacted' ||
        st === 'cancelled' ||
        st === 'canceled' ||
        st === 'cancelled_by_customer' ||
        Boolean(priv.contactedAt || priv.completedAt)
      ) {
        return false;
      }

      const startMs = parseBookingStartMs(ev, priv);
      if (startMs === null) return false;
      const diffMs = startMs - nowMs;
      return diffMs > 0 && diffMs <= 30 * 60 * 1000;
    });

    let totalSent = 0;
    let totalFailed = 0;
    const expiredEndpoints = new Set();

    if (hasVapid && dueBookings.length > 0) {
      const [activeProfiles, allSubs] = await Promise.all([
        sbRequest('profiles?select=id,role,is_active,is_approved&limit=200').catch(() => []),
        sbRequest('push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500').catch(() => [])
      ]);

      const profilesList = Array.isArray(activeProfiles) ? activeProfiles : [];
      const subsList = Array.isArray(allSubs) ? allSubs : [];

      for (const ev of dueBookings) {
        const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
        const bookingId = String(priv.bookingId || ev.id || '').trim();
        const pickup = String(priv.pickup || '未填起點').trim();
        const dropoff = String(priv.dropoff || '未填終點').trim();
        const fareVal = priv.estimatedFare || priv.totalFare || '';
        const fareText = fareVal && Number(fareVal) > 0 ? ` · 預計 $${fareVal}` : '';
        const schedTime = formatStartDisplayHK(ev.start?.dateTime || ev.start?.date || '', priv);

        try {
          await calendar.events.patch({
            calendarId: process.env.GOOGLE_CALENDAR_ID,
            eventId: ev.id,
            resource: {
              extendedProperties: {
                private: {
                  ...priv,
                  reminder30Sent: 'true'
                }
              }
            },
            sendUpdates: 'none'
          });
        } catch (patchErr) {
          console.warn('[REMINDER-30M] 標記 reminder30Sent 失敗：', bookingId, patchErr?.message || patchErr);
        }

        const eligibleUserIds = new Set(
          profilesList
            .filter((p) => p && p.is_active !== false && String(p.role || '').toLowerCase() === 'admin')
            .map((p) => String(p.id))
        );

        const targetSubs = subsList.filter((s) => eligibleUserIds.has(String(s.user_id)));
        if (targetSubs.length === 0) continue;

        const payload = JSON.stringify({
          title: `⏰ 預約單30分鐘內出發 #${bookingId}`,
          body: `${schedTime ? `${schedTime}｜` : ''}${pickup} → ${dropoff}${fareText}`,
          icon: '/icon192.jpeg',
          badge: '/icon.jpeg',
          tag: `reminder30-${bookingId}`,
          renotify: true,
          requireInteraction: true,
          silent: false,
          vibrate: [200, 100, 200, 100, 300],
          orderType: 'booking',
          bookingId,
          tab: 'bookings',
          url: '/driver.html?tab=bookings'
        });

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
                {
                  TTL: 1800,
                  headers: { Urgency: 'high' }
                }
              );
              totalSent += 1;
            } catch (err) {
              totalFailed += 1;
              if (err && (err.statusCode === 404 || err.statusCode === 410)) {
                expiredEndpoints.add(row.endpoint);
              }
            }
          })
        );
      }

      if (expiredEndpoints.size > 0) {
        await Promise.all(
          [...expiredEndpoints].map((ep) =>
            sbRequest(`push_subscriptions?endpoint=eq.${encodeURIComponent(ep)}`, {
              method: 'DELETE'
            }).catch(() => {})
          )
        );
      }
    }

    console.log('[REMINDER-30M] 完成', {
      checkedEvents: items.length,
      manualDeletedSynced,
      remindedBookings: dueBookings.length,
      totalSent,
      totalFailed,
      expiredCleaned: expiredEndpoints.size
    });

    return new Response(
      JSON.stringify({
        ok: true,
        manualDeletedSynced,
        remindedBookings: dueBookings.length,
        totalSent,
        totalFailed
      }),
      { status: 200 }
    );
  } catch (err) {
    console.error('[REMINDER-30M] 執行失敗：', err?.message || err);
    return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }), { status: 500 });
  }
}
