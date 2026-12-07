const { google } = require('googleapis');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function ok(body) {
  return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(body) };
}
function err(code, message, extra) {
  const payload = Object.assign({ success: false, error: message }, extra || {});
  return { statusCode: code, headers: CORS_HEADERS, body: JSON.stringify(payload) };
}

function getCalendarClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT) throw new Error('缺少 GOOGLE_SERVICE_ACCOUNT 環境變數');
  if (!process.env.GOOGLE_CALENDAR_ID) throw new Error('缺少 GOOGLE_CALENDAR_ID 環境變數');
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT),
    scopes: ['https://www.googleapis.com/auth/calendar']
  });
  return google.calendar({ version: 'v3', auth });
}

function parseDiscordWebhook(url) {
  if (!url) return null;
  const m = String(url).match(/\/webhooks\/(\d+)\/([^\/?#]+)/);
  return m ? { id: m[1], token: m[2] } : null;
}

async function deleteExternalBookingMessages(ext) {
  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChatId = ext.telegramChatId || ext.tgChatId || process.env.TELEGRAM_CHAT_ID_INSTANT;
  const tgMsgId = ext.telegramMessageId || ext.tgMessageId || '';

  const dcBotToken = process.env.DISCORD_BOT_TOKEN;
  const dcChannelId = ext.discordChannelId || ext.dcChannelId || '';
  const dcMsgId = ext.discordMessageId || ext.dcMessageId || '';
  const dcWebhook = process.env.DISCORD_WEBHOOK_INSTANT || '';

  const tasks = [];

  if (tgToken && tgChatId && tgMsgId) {
    const parsedId = parseInt(String(tgMsgId).trim(), 10);
    if (Number.isFinite(parsedId)) {
      tasks.push(
        fetch(`https://api.telegram.org/bot${tgToken}/deleteMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: String(tgChatId), message_id: parsedId })
        }).catch(function (e) { console.warn('[Lookup Cancel] 刪 TG 失敗：', e?.message || e); })
      );
    }
  }

  if (dcMsgId) {
    const cleanDcMsgId = String(dcMsgId).trim();
    if (dcBotToken && dcChannelId) {
      tasks.push(
        fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(String(dcChannelId).trim())}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bot ${dcBotToken}` }
        }).catch(function (e) { console.warn('[Lookup Cancel] 刪 DC Bot 訊息失敗：', e?.message || e); })
      );
    } else if (dcWebhook) {
      const wh = parseDiscordWebhook(dcWebhook);
      if (wh) {
        tasks.push(
          fetch(`https://discord.com/api/webhooks/${wh.id}/${wh.token}/messages/${encodeURIComponent(cleanDcMsgId)}`, {
            method: 'DELETE'
          }).catch(function (e) { console.warn('[Lookup Cancel] 刪 DC Webhook 訊息失敗：', e?.message || e); })
        );
      }
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

function extractPhoneFromDescription(description) {
  if (!description) return '';
  const m = description.match(/📞\s*電話[：:]\s*([+\d\s\-()]+)/);
  if (!m) return '';
  return String(m[1]).replace(/\D/g, '');
}

function cleanPhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  if (digits.length > 8 && digits.startsWith('852')) {
    return digits.slice(3);
  }
  return digits;
}

function isPhoneMatched(storedPhoneRaw, inputPhoneRaw) {
  const stored = cleanPhone(storedPhoneRaw);
  const input = cleanPhone(inputPhoneRaw);
  if (!stored || !input) return false;
  if (input.length === 4 && /^\d{4}$/.test(input)) {
    return stored.length >= 4 && stored.slice(-4) === input;
  }
  return stored === input || (stored.length >= 4 && input.length >= 4 && stored.slice(-4) === input.slice(-4));
}

function extractStopoversFromDescription(description) {
  if (!description) return '';

  const m = description.match(/🛑\s*中途站[：:]\s*([^\n]+)/);
  if (m) return m[1].trim();

  const routeMatch = description.match(/（經\s*([^）]+)）/);
  if (routeMatch) return routeMatch[1].trim();

  return '';
}

function calcTotalFareFromExt(ext) {
  const baseFare = parseInt(ext.baseFare || '0', 10) || 0;
  const tunnelFee = parseInt(ext.tunnelFee || '0', 10) || 0;
  const surcharge = parseInt(ext.surcharge || '0', 10) || 0;
  const carName = ext.selectedCarName || '';
  const fareMode = ext.selectedFareMode || 'normal';
  const pickup = ext.pickup || '';

  if (baseFare <= 0) return 0;

  const isSZ = pickup.indexOf('深圳灣') >= 0 || pickup.indexOf('深圳湾') >= 0 ||
               pickup.indexOf('皇崗') >= 0 || pickup.indexOf('皇岗') >= 0;
  const rate = isSZ ? 0.9 : 0.85;

  if (carName === '豐田混能的士') {
    if (fareMode === 'discount') {
      const discountedBase = Math.max(Math.round(baseFare * rate), 100);
      let discountTunnelFee = 0;
      if (tunnelFee > 0) {
        const harborCount = Math.floor(tunnelFee / 50);
        discountTunnelFee = harborCount * 25 + (tunnelFee % 50);
      }
      return discountedBase + discountTunnelFee;
    }
    return Math.max(baseFare, 100) + tunnelFee;
  }

  if (carName === 'MAXUS MIFA 7') {
    const adjustedBase = Math.max(baseFare, 80);
    const basePlusSurcharge = adjustedBase + 50;
    if (basePlusSurcharge >= 250) return basePlusSurcharge - 50 + tunnelFee;
    return basePlusSurcharge + tunnelFee;
  }

  return Math.max(baseFare, 80) + surcharge + tunnelFee;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return err(405, 'Method Not Allowed');
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const action = String(body.action || 'lookup').trim().toLowerCase();
    const inputBookingId = String(body.bookingId || '').trim().replace(/^#/, '');
    const inputPhone = String(body.phone || '').replace(/\D/g, '');
    const inputAccessKey = String(body.accessKey || '').trim();

    if (!inputBookingId || !/^\d{4}$/.test(inputBookingId)) {
      return err(400, '請輸入 4 位數字預約編號');
    }

    const internalKey = process.env.INTERNAL_ACCESS_KEY || '';
    const isInternalAccess = Boolean(inputAccessKey && internalKey && inputAccessKey === internalKey);

    if (!isInternalAccess && !inputPhone) {
      return err(400, '請輸入電話號碼或最後 4 位數字');
    }

    console.log('[Lookup] 查詢 bookingId:', inputBookingId, '，action:', action, '，內部訪問:', isInternalAccess ? '是' : '否');

    const calendar = getCalendarClient();

    const res = await calendar.events.list({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      privateExtendedProperty: ['bookingId=' + inputBookingId],
      maxResults: 1
    });

    const items = res.data.items || [];
    if (items.length === 0) {
      console.log('[Lookup] 搵唔到 bookingId');
      return err(404, '搵唔到呢個預約編號');
    }

    const ev = items[0];
    const ext = (ev.extendedProperties && ev.extendedProperties.private) || {};

    if (!isInternalAccess) {
      let phoneMatch = false;
      let matchSource = '';

      if (ext.phone && isPhoneMatched(ext.phone, inputPhone)) {
        phoneMatch = true;
        matchSource = 'extendedProperties';
      }

      if (!phoneMatch) {
        const descPhone = extractPhoneFromDescription(ev.description);
        if (descPhone && isPhoneMatched(descPhone, inputPhone)) {
          phoneMatch = true;
          matchSource = 'description';
        }
      }

      if (!phoneMatch) {
        console.log('[Lookup] 電話唔匹配');
        return err(403, '預約編號或電話唔正確');
      }

      console.log('[Lookup] 成功，匹配方式：', matchSource);
    } else {
      console.log('[Lookup] 內部訪問，跳過電話驗證');
    }

    // ===== 取消預約單（一併刪除日曆事件、TG 及 DC 訊息）=====
    if (action === 'cancel') {
      await deleteExternalBookingMessages(ext);

      try {
        await calendar.events.delete({
          calendarId: process.env.GOOGLE_CALENDAR_ID,
          eventId: ev.id
        });
      } catch (delErr) {
        if (!(delErr && (delErr.code === 404 || delErr.code === 410 || delErr.status === 404 || delErr.status === 410))) {
          throw delErr;
        }
      }

      console.log('[Lookup] 已刪除預約單日曆事件及外部訊息:', inputBookingId);
      return ok({
        success: true,
        deleted: true,
        bookingId: inputBookingId,
        status: 'cancelled',
        message: '已成功取消並刪除預約訂單及相關訊息'
      });
    }

    // ===== 組裝返回資料 =====
    let orderData = {};

    if (ext.pickup || ext.dropoff || ext.date) {
      let stopovers = ext.stopovers || '';
      if (!stopovers) {
        stopovers = extractStopoversFromDescription(ev.description);
      }

      orderData = {
        pickup: ext.pickup || '',
        dropoff: ext.dropoff || '',
        stopovers: stopovers,
        date: ext.date || '',
        time: ext.time || '',
        flightNo: ext.flightNo || '',
        passengers: ext.passengers || '',
        luggages: ext.luggages || '',
        hasPet: ext.hasPet === 'true',
        hasWheelchair: ext.hasWheelchair === 'true',
        remarks: ext.remarks || '',
        payments: ext.payments || '',
        contactTitle: ext.contactTitle || '',
        contactSurname: ext.contactSurname || '',
        phone: ext.phone || '',
        isWechatCustomer: ext.isWechatCustomer === 'true',
        carDisplayText: ext.carDisplayText || '',
        feeMode: ext.feeMode || '',
        baseFare: parseInt(ext.baseFare || '0', 10) || 0,
        tunnelFee: parseInt(ext.tunnelFee || '0', 10) || 0,
        surcharge: parseInt(ext.surcharge || '0', 10) || 0,
        selectedFareMode: ext.selectedFareMode || 'normal',
        selectedCarName: ext.selectedCarName || '',
        totalFare: calcTotalFareFromExt(ext),
        status: ext.status || 'pending'
      };
    } else {
      const desc = ev.description || '';
      const summaryMatch = (ev.summary || '').match(/🚕\s*(.+?)\s*→\s*(.+?)\s*-\s*/);
      const pickupFromSummary = summaryMatch ? summaryMatch[1].trim() : '';
      const dropoffFromSummary = summaryMatch ? summaryMatch[2].trim() : '';

      const pickupMatch = desc.match(/📍\s*起點[：:]\s*(.+)/);
      const dropoffMatch = desc.match(/🏁\s*終點[：:]\s*(.+)/);
      const passengersMatch = desc.match(/👥\s*人數[：:]\s*(.+)/);
      const paymentMatch = desc.match(/💳\s*付款方式[：:]\s*(.+)/);
      const surnameMatch = desc.match(/👤\s*聯絡人[：:]\s*(.+)/);
      const stopoversFromDesc = extractStopoversFromDescription(desc);

      orderData = {
        pickup: pickupMatch ? pickupMatch[1].trim() : pickupFromSummary,
        dropoff: dropoffMatch ? dropoffMatch[1].trim() : dropoffFromSummary,
        stopovers: stopoversFromDesc,
        date: '',
        time: '',
        flightNo: '',
        passengers: passengersMatch ? passengersMatch[1].trim() : '',
        luggages: '',
        hasPet: false,
        hasWheelchair: false,
        remarks: '',
        payments: paymentMatch ? paymentMatch[1].trim() : '',
        contactTitle: '',
        contactSurname: surnameMatch ? surnameMatch[1].trim() : '',
        phone: inputPhone,
        isWechatCustomer: false,
        carDisplayText: '',
        feeMode: '',
        baseFare: 0,
        tunnelFee: 0,
        surcharge: 0,
        selectedFareMode: 'normal',
        selectedCarName: '',
        totalFare: 0,
        status: ext.status || 'pending',
        isLegacy: true
      };
    }

    return ok({
      success: true,
      bookingId: inputBookingId,
      orderData: orderData,
      isInternalAccess: isInternalAccess
    });

  } catch (error) {
    console.error('[Lookup] 出錯：', error);
    return err(500, error.message);
  }
};
