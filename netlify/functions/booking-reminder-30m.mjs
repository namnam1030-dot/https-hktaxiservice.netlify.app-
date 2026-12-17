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

export default async function handler() {
  const nowMs = Date.now();
  const hasVapid = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  if (!hasVapid) {
    console.warn('[REMINDER-30M] 缺少 VAPID_PUBLIC_KEY 或 VAPID_PRIVATE_KEY，已跳過');
    return new Response(JSON.stringify({ ok: false, skipped: 'missing_vapid' }), { status: 200 });
  }

  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );

  try {
    const calendar = getCalendarClient();
    const timeMin = new Date(nowMs).toISOString();
    const timeMax = new Date(nowMs + 35 * 60 * 1000).toISOString();

    const listRes = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      timeMin,
      timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 50
    });

    const items = Array.isArray(listRes.data?.items) ? listRes.data.items : [];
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

    if (dueBookings.length === 0) {
      console.log('[REMINDER-30M] 目前未有 30 分鐘內出發嘅預約單');
      return new Response(JSON.stringify({ ok: true, checked: items.length, reminded: 0 }), { status: 200 });
    }

    const [activeProfiles, allSubs] = await Promise.all([
      sbRequest('profiles?select=id,role,is_active,is_approved&limit=200').catch(() => []),
      sbRequest('push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500').catch(() => [])
    ]);

    const profilesList = Array.isArray(activeProfiles) ? activeProfiles : [];
    const subsList = Array.isArray(allSubs) ? allSubs : [];
    const expiredEndpoints = new Set();
    let totalSent = 0;
    let totalFailed = 0;

    for (const ev of dueBookings) {
      const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
      const bookingId = String(priv.bookingId || ev.id || '').trim();
      const pickup = String(priv.pickup || '未填起點').trim();
      const dropoff = String(priv.dropoff || '未填終點').trim();
      const fareVal = priv.estimatedFare || priv.totalFare || '';
      const fareText = fareVal && Number(fareVal) > 0 ? ` · 預計 $${fareVal}` : '';
      const schedTime = formatStartDisplayHK(ev.start?.dateTime || ev.start?.date || '', priv);

      // 先標記已發送，避免與 dispatch.js 輪詢或下一次排程重複推送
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

      // 預約單 30 分鐘前出發提醒只推播給所有活躍管理員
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

    console.log('[REMINDER-30M] 完成', {
      remindedBookings: dueBookings.length,
      totalSent,
      totalFailed,
      expiredCleaned: expiredEndpoints.size
    });

    return new Response(
      JSON.stringify({ ok: true, remindedBookings: dueBookings.length, totalSent, totalFailed }),
      { status: 200 }
    );
  } catch (err) {
    console.error('[REMINDER-30M] 執行失敗：', err?.message || err);
    return new Response(JSON.stringify({ ok: false, error: err?.message || String(err) }), { status: 500 });
  }
}
