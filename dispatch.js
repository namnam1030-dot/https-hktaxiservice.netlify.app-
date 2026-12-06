const webpush = require('web-push');

const hasVapidPublic = Boolean(process.env.VAPID_PUBLIC_KEY);
const hasVapidPrivate = Boolean(process.env.VAPID_PRIVATE_KEY);

if (hasVapidPublic && hasVapidPrivate) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  console.log('[PUSH INIT] VAPID 已設定', {
    subject: process.env.VAPID_SUBJECT || 'mailto:hktaxi688@gmail.com',
    publicKeyLen: String(process.env.VAPID_PUBLIC_KEY).length
  });
} else {
  console.warn('[PUSH INIT] 缺少 VAPID 環境變數', {
    hasVapidPublic,
    hasVapidPrivate
  });
}

exports.handler = async function (event) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const driverAdminPin = String(process.env.DRIVER_ADMIN_PIN || '852852').trim();

  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[CONFIG ERROR] 缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        success: false,
        error: '缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 環境變數'
      })
    };
  }

  const dbHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  async function sbRequest(path, options = {}) {
    const cleanUrl = supabaseUrl.replace(/\/+$/, '');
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
      const msg = typeof data === 'string' ? data : (data?.message || `Supabase 請求失敗 (${res.status})`);
      const err = new Error(msg);
      err.code = data?.code || '';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function isUuid(val) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      String(val || '').trim()
    );
  }

  function normalizeDigits(val) {
    return String(val ?? '').replace(/\D/g, '');
  }

  function extractFourDigitPin(record) {
    if (!record || typeof record !== 'object') return '';
    const candidates = [
      record.login_pin,
      record.loginPin,
      record.pin,
      record.passcode,
      record.password
    ];
    for (const c of candidates) {
      if (c === undefined || c === null || String(c).trim() === '') continue;
      const digits = normalizeDigits(c);
      if (/^\d{4}$/.test(digits)) {
        return digits;
      }
    }
    return '';
  }

  function buildProfileFilter(idVal, loginCodeVal) {
    const cleanId = String(idVal || '').trim();
    const cleanCode = String(loginCodeVal || '').trim();
    if (isUuid(cleanId)) {
      return `id=eq.${encodeURIComponent(cleanId)}`;
    }
    if (cleanCode) {
      return `login_code=ilike.${encodeURIComponent(cleanCode)}`;
    }
    return '';
  }

  function formatFriendlyDbError(err, fallbackMsg) {
    const raw = String(err?.message || '');
    if (err?.code === '23505' || /duplicate key|unique constraint/i.test(raw)) {
      if (/phone/i.test(raw)) return '此電話號碼已登記，請使用其他號碼';
      if (/login_code/i.test(raw)) return '此登入編號已存在，請更改編號';
      return '資料重覆，請檢查登入編號或電話';
    }
    return raw || fallbackMsg || '伺服器錯誤';
  }

  async function verifyAdminUser(adminId) {
    if (!adminId || !isUuid(adminId)) {
      return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    }
    const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(String(adminId).trim())}&limit=1`);
    const adminUser = Array.isArray(rows) ? rows[0] : null;
    if (!adminUser || adminUser.role !== 'admin' || !adminUser.is_active) {
      return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    }
    return { ok: true, adminUser };
  }

  async function authorizeAdminAction(body) {
    const providedPin = String(body?.pin || body?.adminPin || '').trim();
    if (providedPin && providedPin === driverAdminPin) {
      return { ok: true };
    }
    if (body?.adminId) {
      return await verifyAdminUser(body.adminId);
    }
    return {
      ok: false,
      status: 403,
      error: '請先輸入正確嘅管理密碼或以管理員身份驗證'
    };
  }

  async function handleSavePushSubscription(body) {
    const userId = String(body.userId || '').trim();
    const sub = body.subscription || {};
    const endpoint = String(sub.endpoint || '').trim();
    const p256dh = String(sub.keys?.p256dh || '').trim();
    const auth = String(sub.keys?.auth || '').trim();

    console.log('[PUSH SUB] 收到 save_push_subscription 請求', {
      userId,
      hasEndpoint: Boolean(endpoint),
      endpointPreview: endpoint ? `${endpoint.slice(0, 45)}...` : '',
      hasP256dh: Boolean(p256dh),
      hasAuth: Boolean(auth)
    });

    if (!userId || !endpoint || !p256dh || !auth) {
      console.warn('[PUSH SUB] 缺少必要欄位，拒絕寫入', {
        userId: Boolean(userId),
        endpoint: Boolean(endpoint),
        p256dh: Boolean(p256dh),
        auth: Boolean(auth)
      });
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '缺少必要嘅推送訂閱資料' })
      };
    }

    try {
      const savedRows = await sbRequest('push_subscriptions?on_conflict=endpoint', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify([
          {
            user_id: userId,
            endpoint,
            p256dh,
            auth,
            updated_at: new Date().toISOString()
          }
        ])
      });

      console.log('[PUSH SUB] 成功寫入／更新 push_subscriptions', {
        userId,
        rowCount: Array.isArray(savedRows) ? savedRows.length : 0,
        savedId: Array.isArray(savedRows) && savedRows[0] ? savedRows[0].id : null
      });

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true })
      };
    } catch (err) {
      console.error('[PUSH SUB ERROR] 寫入 push_subscriptions 失敗', {
        userId,
        message: err.message,
        code: err.code || '',
        status: err.status || ''
      });
      throw err;
    }
  }

  async function broadcastNewOrderPush(order) {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !order) {
      console.warn('[PUSH BROADCAST] 略過推播：缺少 VAPID 金鑰或 order 資料', {
        hasPublicKey: Boolean(process.env.VAPID_PUBLIC_KEY),
        hasPrivateKey: Boolean(process.env.VAPID_PRIVATE_KEY),
        hasOrder: Boolean(order)
      });
      return { sentCount: 0, failedCount: 0, skipped: 'missing_config' };
    }

    const bookingId = order.bookingId || order.booking_id || '新訂單';
    console.log('[PUSH BROADCAST] 開始準備發送新單推播', { bookingId });

    const activeProfiles = await sbRequest(
      'profiles?select=id,role,is_active,is_approved&limit=200'
    ).catch((err) => {
      console.error('[PUSH BROADCAST] 讀取 profiles 失敗', err.message);
      return [];
    });

    const eligibleUserIds = new Set(
      (Array.isArray(activeProfiles) ? activeProfiles : [])
        .filter((p) => p.is_active !== false && (p.role === 'admin' || p.is_approved !== false))
        .map((p) => String(p.id))
    );

    console.log('[PUSH BROADCAST] 合資格接收用戶數', { count: eligibleUserIds.size });
    if (eligibleUserIds.size === 0) {
      return { sentCount: 0, failedCount: 0, skipped: 'no_eligible_users' };
    }

    const subs = await sbRequest(
      'push_subscriptions?select=id,user_id,endpoint,p256dh,auth&limit=500'
    ).catch((err) => {
      console.error('[PUSH BROADCAST] 讀取 push_subscriptions 失敗', err.message);
      return [];
    });

    const targetSubs = (Array.isArray(subs) ? subs : []).filter((s) =>
      eligibleUserIds.has(String(s.user_id))
    );

    console.log('[PUSH BROADCAST] 命中訂閱數', {
      totalSubs: Array.isArray(subs) ? subs.length : 0,
      targetSubs: targetSubs.length
    });
    if (targetSubs.length === 0) {
      return { sentCount: 0, failedCount: 0, skipped: 'no_subscriptions' };
    }

    const pickup = order.pickup || '未填起點';
    const dropoff = order.dropoff || '未填終點';
    const fareVal = order.estimatedFare ?? order.estimated_fare;
    const fareText = fareVal ? ` · 預計 $${fareVal}` : '';
    const ts = Date.now();

    const payload = JSON.stringify({
      title: `🚨 新即時單 #${bookingId}`,
      body: `${pickup} → ${dropoff}${fareText}`,
      icon: '/icon192.jpeg',
      tag: `order-${bookingId}-${ts}`,
      renotify: true,
      url: '/driver.html'
    });

    const expiredEndpoints = [];
    let sentCount = 0;
    let failedCount = 0;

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
              TTL: 180,
              urgency: 'high'
            }
          );
          sentCount += 1;
          console.log('[PUSH SEND OK]', {
            bookingId,
            subId: row.id,
            userId: row.user_id,
            endpointPreview: `${String(row.endpoint).slice(0, 40)}...`
          });
        } catch (err) {
          failedCount += 1;
          console.error('[PUSH SEND FAIL]', {
            bookingId,
            subId: row.id,
            userId: row.user_id,
            statusCode: err?.statusCode || '',
            message: err?.message || String(err),
            body: err?.body || ''
          });
          if (err && (err.statusCode === 404 || err.statusCode === 410)) {
            expiredEndpoints.push(row.endpoint);
          }
        }
      })
    );

    console.log('[PUSH BROADCAST DONE]', {
      bookingId,
      sentCount,
      failedCount,
      expiredCount: expiredEndpoints.length
    });

    if (expiredEndpoints.length > 0) {
      const uniqueExpired = [...new Set(expiredEndpoints)];
      await Promise.all(
        uniqueExpired.map((ep) =>
          sbRequest(`push_subscriptions?endpoint=eq.${encodeURIComponent(ep)}`, {
            method: 'DELETE'
          }).catch((err) => {
            console.error('[PUSH CLEANUP FAIL] 刪除失效訂閱失敗', err.message);
          })
        )
      );
    }

    return { sentCount, failedCount, expiredCount: expiredEndpoints.length };
  }

  function formatTimeHK(isoStr) {
    if (!isoStr) return null;
    try {
      return new Date(isoStr).toLocaleTimeString('zh-HK', {
        timeZone: 'Asia/Hong_Kong',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
    } catch {
      return isoStr;
    }
  }

  function mapProfileToDriver(row) {
    if (!row) return null;
    return {
      id: row.id,
      loginCode: row.login_code || row.id,
      name: row.display_name || row.login_code || '未命名司機',
      phone: row.phone || '',
      plate: row.plate_no || '',
      carType: row.car_type || '混能',
      role: row.role || 'driver',
      note: row.note || '',
      pin: extractFourDigitPin(row),
      loginPin: extractFourDigitPin(row),
      isActive: row.is_active !== false,
      isApproved: row.is_approved !== false
    };
  }

  async function fetchDriversList() {
    const rows = await sbRequest('profiles?order=display_name.asc&limit=200');
    return (Array.isArray(rows) ? rows : []).map(mapProfileToDriver).filter(Boolean);
  }

  function resolveFareModeFromRow(row) {
    if (!row || typeof row !== 'object') return '';
    const candidates = [
      row.fare_mode,
      row.discount_mode,
      row.discount_rate,
      row.pricing_mode,
      row.selected_fare_mode
    ];
    for (const val of candidates) {
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
    const combined = [
      row.customer_message,
      row.summary_text,
      row.order_summary,
      row.raw_message,
      row.full_message,
      row.remarks,
      row.tunnel_note,
      row.car_type
    ]
      .filter(Boolean)
      .join(' ');
    if (/八五\s*折|85\s*折|\b0\.85\b/i.test(combined)) return '85折';
    if (/九\s*折|9\s*折|\b0\.9\b/i.test(combined)) return '9折';
    if (/最低消費|最低/i.test(combined)) return '最低消費';
    if (/正價/i.test(combined)) return '正價';
    return '';
  }

  function formatOrderForRole(row, role) {
    if (!row) return null;
    const isAdmin = role === 'admin';
    const claimedBy = row.claimed_by_profile_id
      ? {
          id: row.claimed_by_profile_id,
          name: row.claimed_by_name || '已指派司機',
          phone: row.claimed_by_phone || '',
          plate: row.claimed_by_plate || ''
        }
      : null;

    const timeLabel = claimedBy
      ? (formatTimeHK(row.claimed_at) || '') + (row.assigned_by_admin ? ' (管理員指派)' : '')
      : null;

    const fareMode = resolveFareModeFromRow(row);
    const customerMessage =
      row.customer_message ||
      row.summary_text ||
      row.order_summary ||
      row.raw_message ||
      row.full_message ||
      '';

    return {
      id: row.id,
      bookingId: row.booking_id,
      status: row.status,
      createdAt: formatTimeHK(row.created_at) || '剛剛',
      pickup: row.pickup,
      dropoff: row.dropoff,
      stopovers: row.stopovers || [],
      carType: row.car_type,
      fareMode,
      discountMode: fareMode,
      selectedFareMode: fareMode,
      customerMessage,
      estimatedFare: row.estimated_fare,
      tunnelNote: row.tunnel_note || '無',
      passengers: row.passengers || '-',
      luggages: row.luggages || '-',
      remarks: row.remarks || '',
      customerName: row.customer_name || '客人',
      customerPhone: isAdmin || row.status !== 'open' ? row.customer_phone : null,
      claimedBy,
      claimedAt: timeLabel
    };
  }

  try {
    // 1. 讀取訂單列表及帳號名單（GET）
    if (event.httpMethod === 'GET') {
      const params = event.queryStringParameters || {};
      const userId = String(params.userId || '').trim();

      if (!userId || !isUuid(userId)) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少或無效嘅 userId' })
        };
      }

      const profiles = await sbRequest(`profiles?id=eq.${encodeURIComponent(userId)}&limit=1`);
      const profile = Array.isArray(profiles) ? profiles[0] : null;
      if (!profile || !profile.is_active) {
        return {
          statusCode: 401,
          headers,
          body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
        };
      }

      const [rows, drivers] = await Promise.all([
        sbRequest('instant_orders?order=created_at.desc&limit=100'),
        fetchDriversList().catch(() => [])
      ]);
      const list = Array.isArray(rows) ? rows : [];

      let filteredRows = list;
      if (profile.role !== 'admin') {
        filteredRows = list.filter((r) => {
          if (r.status === 'open') return true;
          return r.claimed_by_profile_id === profile.id;
        });
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          success: true,
          drivers,
          orders: filteredRows.map((r) => formatOrderForRole(r, profile.role))
        })
      };
    }

    // 2. 處理操作（POST）
    if (event.httpMethod === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const action = body.action;

      console.log('[POST ACTION]', { action, userId: body.userId || body.driverId || body.adminId || null });

      // 儲存背景推送訂閱
      if (action === 'save_push_subscription') {
        return await handleSavePushSubscription(body);
      }

      // 外部落單後觸發新即時單推播廣播
      if (action === 'notify_new_order') {
        const cleanBookingId = String(
          body.order?.bookingId || body.order?.booking_id || body.bookingId || ''
        )
          .trim()
          .replace(/^#/, '');

        let orderObj = body.order || null;
        if (!orderObj && cleanBookingId) {
          const foundRows = await sbRequest(
            `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
          ).catch(() => []);
          orderObj = Array.isArray(foundRows) && foundRows[0] ? foundRows[0] : null;
        }

        console.log('[NOTIFY NEW ORDER] 收到觸發請求', {
          hasOrder: Boolean(orderObj),
          bookingId: cleanBookingId,
          topLevelKeys: Object.keys(body || {})
        });

        if (!orderObj) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少 order 物件或找不到對應訂單' })
          };
        }

        const pushStats = await broadcastNewOrderPush(orderObj);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true, push: pushStats })
        };
      }

      // 司機管理密碼驗證
      if (action === 'verifyDriverAdminPin') {
        const inputPin = String(body.pin || '').trim();
        const valid = Boolean(inputPin) && inputPin === driverAdminPin;
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: valid,
            valid,
            ...(valid ? {} : { error: '密碼錯誤' })
          })
        };
      }

      // 登入驗證（每位司機／管理員獨立 4 位數字密碼）
      if (action === 'login') {
        const loginInput = String(body.loginCode || '').trim();
        const inputPin = normalizeDigits(body.pin ?? body.password ?? '').slice(0, 4);

        if (!loginInput) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入登入編號或電話' })
          };
        }

        if (!/^\d{4}$/.test(inputPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入 4 位數字密碼（0-9）' })
          };
        }

        const digits = loginInput.replace(/[^\d]/g, '');
        const candidates = [loginInput];
        if (digits) {
          candidates.push(digits);
          if (digits.length === 8) candidates.push(`+852${digits}`, `852${digits}`);
          if (digits.length === 11 && digits.startsWith('852')) {
            candidates.push(digits.slice(3), `+${digits}`);
          }
        }
        const uniqueCandidates = [...new Set(candidates)];
        const orFilter = uniqueCandidates
          .map((c) => `login_code.ilike.${encodeURIComponent(c)},phone.eq.${encodeURIComponent(c)}`)
          .join(',');

        const matches = await sbRequest(
          `profiles?or=(${orFilter})&limit=1`
        );
        const user = Array.isArray(matches) ? matches[0] : null;

        if (!user) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到呢個司機或管理員帳號' })
          };
        }
        if (!user.is_active) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號已停用' })
          };
        }
        if (user.role === 'driver' && !user.is_approved) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '司機帳號尚未獲管理員批準' })
          };
        }

        const storedPin = extractFourDigitPin(user);
        if (!/^\d{4}$/.test(storedPin)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '此帳號尚未設定 4 位數字密碼，請聯絡管理員' })
          };
        }

        if (inputPin !== storedPin) {
          return {
            statusCode: 401,
            headers,
            body: JSON.stringify({ success: false, error: '登入編號、電話或 4 位數字密碼錯誤' })
          };
        }

        const drivers = await fetchDriversList().catch(() => []);

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            pinVerified: true,
            drivers,
            user: {
              id: user.id,
              loginCode: user.login_code,
              name: user.display_name,
              phone: user.phone,
              role: user.role,
              plate: user.plate_no || '',
              car: user.car_type || ''
            }
          })
        };
      }

      // 指派或撤銷管理員身份（set_role）
      if (action === 'set_role') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const targetId = String(body.targetId || body.userId || '').trim();
        const targetCode = String(body.targetLoginCode || body.loginCode || '').trim();
        const nextRole = body.role === 'admin' ? 'admin' : 'driver';
        const filterQuery = buildProfileFilter(targetId, targetCode);

        if (!filterQuery) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標帳號 ID 或登入編號' })
          };
        }

        const updated = await sbRequest(`profiles?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify({
            role: nextRole,
            is_approved: true
          })
        });

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標帳號' })
          };
        }

        const drivers = await fetchDriversList().catch(() => []);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            user: mapProfileToDriver(updated[0]),
            drivers
          })
        };
      }

      // 收放帳號權限（set_permission：啟用/停用、批準/收回接單權限）
      if (action === 'set_permission') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const targetId = String(body.targetId || body.userId || '').trim();
        const targetCode = String(body.targetLoginCode || body.loginCode || '').trim();
        const filterQuery = buildProfileFilter(targetId, targetCode);

        if (!filterQuery) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標帳號 ID 或登入編號' })
          };
        }

        const patchPayload = {};
        if (typeof body.isActive === 'boolean') patchPayload.is_active = body.isActive;
        if (typeof body.is_active === 'boolean') patchPayload.is_active = body.is_active;
        if (typeof body.isApproved === 'boolean') patchPayload.is_approved = body.isApproved;
        if (typeof body.is_approved === 'boolean') patchPayload.is_approved = body.is_approved;

        if (Object.keys(patchPayload).length === 0) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少要更新嘅權限狀態' })
          };
        }

        const updated = await sbRequest(`profiles?${filterQuery}`, {
          method: 'PATCH',
          body: JSON.stringify(patchPayload)
        });

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標帳號' })
          };
        }

        const drivers = await fetchDriversList().catch(() => []);
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            user: mapProfileToDriver(updated[0]),
            drivers
          })
        };
      }

      // 司機資料管理（新增 / 更新 / 刪除）
      if (action === 'create_driver' || action === 'update_driver' || action === 'delete_driver') {
        const auth = await authorizeAdminAction(body);
        if (!auth.ok) {
          return {
            statusCode: auth.status,
            headers,
            body: JSON.stringify({ success: false, error: auth.error })
          };
        }

        const d = body.driver || {};
        const loginCode = String(d.loginCode || d.login_code || '').trim();
        const name = String(d.name || d.display_name || '').trim();
        const phone = String(d.phone || '').replace(/[^\d]/g, '').replace(/^852(?=\d{8}$)/, '');
        const plate = String(d.plate || d.plate_no || '').trim().toUpperCase();
        const carType = String(d.carType || d.car_type || '混能').trim();
        const note = String(d.note || '').trim();
        const hasPinInput = [d.loginPin, d.login_pin, d.pin, d.password].some(
          (v) => v !== undefined && v !== null && String(v).trim() !== ''
        );
        const normalizedPin = normalizeDigits(d.loginPin ?? d.login_pin ?? d.pin ?? d.password ?? '').slice(0, 4);
        const isActive = typeof d.isActive === 'boolean'
          ? d.isActive
          : (typeof d.is_active === 'boolean' ? d.is_active : true);
        const isApproved = typeof d.isApproved === 'boolean'
          ? d.isApproved
          : (typeof d.is_approved === 'boolean' ? d.is_approved : true);

        if (action === 'delete_driver') {
          const filterQuery = buildProfileFilter(d.id, loginCode);
          if (!filterQuery) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少目標司機 ID 或登入編號' })
            };
          }

          await sbRequest(`profiles?${filterQuery}`, {
            method: 'DELETE'
          });
          const drivers = await fetchDriversList().catch(() => []);
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({ success: true, drivers })
          };
        }

        if (!name || !loginCode) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少司機姓名或登入編號' })
          };
        }

        if (hasPinInput && !/^\d{4}$/.test(normalizedPin)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '登入密碼必須為 4 位數字（0-9）' })
          };
        }

        try {
          if (action === 'create_driver') {
            const insertPayload = {
              login_code: loginCode,
              display_name: name,
              phone,
              plate_no: plate,
              car_type: carType,
              note,
              role: d.role === 'admin' ? 'admin' : 'driver',
              is_active: isActive,
              is_approved: isApproved
            };
            if (/^\d{4}$/.test(normalizedPin)) {
              insertPayload.login_pin = normalizedPin;
            }
            if (isUuid(d.id)) {
              insertPayload.id = String(d.id).trim();
            }

            const created = await sbRequest('profiles', {
              method: 'POST',
              body: JSON.stringify(insertPayload)
            });
            const drivers = await fetchDriversList().catch(() => []);
            return {
              statusCode: 200,
              headers,
              body: JSON.stringify({
                success: true,
                driver: mapProfileToDriver(Array.isArray(created) ? created[0] : created),
                drivers
              })
            };
          }

          const filterQuery = buildProfileFilter(d.id, loginCode);
          if (!filterQuery) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少要更新嘅司機 ID 或登入編號' })
            };
          }

          const updatePayload = {
            login_code: loginCode,
            display_name: name,
            phone,
            plate_no: plate,
            car_type: carType,
            note,
            role: d.role === 'admin' ? 'admin' : 'driver',
            is_active: isActive,
            is_approved: isApproved
          };
          if (/^\d{4}$/.test(normalizedPin)) {
            updatePayload.login_pin = normalizedPin;
          }

          const updated = await sbRequest(`profiles?${filterQuery}`, {
            method: 'PATCH',
            body: JSON.stringify(updatePayload)
          });
          const drivers = await fetchDriversList().catch(() => []);
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify({
              success: true,
              driver: mapProfileToDriver(Array.isArray(updated) ? updated[0] : updated),
              drivers
            })
          };
        } catch (dbErr) {
          return {
            statusCode: dbErr.code === '23505' ? 409 : 400,
            headers,
            body: JSON.stringify({
              success: false,
              error: formatFriendlyDbError(dbErr, '儲存司機資料失敗')
            })
          };
        }
      }

      // 司機搶單（原子條件更新防撞單）
      if (action === 'claim') {
        const { bookingId, driverId } = body;
        if (!bookingId || !driverId || !isUuid(driverId)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少或無效嘅訂單或司機資料' })
          };
        }

        const driverRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(driverId)}&limit=1`);
        const driver = Array.isArray(driverRows) ? driverRows[0] : null;
        if (!driver || !driver.is_active || !driver.is_approved) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '司機帳號未獲批準接單' })
          };
        }

        const updated = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'claimed',
              claimed_by_profile_id: driver.id,
              claimed_by_name: driver.display_name,
              claimed_by_phone: driver.phone,
              claimed_by_plate: driver.plate_no || '',
              assigned_by_admin: false,
              claimed_at: new Date().toISOString()
            })
          }
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({ success: false, error: '手慢一步！訂單已被接走或已取消' })
          };
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(updated[0], 'driver')
          })
        };
      }

      // 完成行程（接單司機或管理員均可執行）
      if (action === 'complete') {
        const actorId = String(body.driverId || body.adminId || '').trim();
        const { bookingId } = body;
        if (!actorId || !bookingId || !isUuid(actorId)) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少或無效嘅操作人或訂單參數' })
          };
        }

        const actorRows = await sbRequest(`profiles?id=eq.${encodeURIComponent(actorId)}&limit=1`);
        const actor = Array.isArray(actorRows) ? actorRows[0] : null;
        if (!actor || !actor.is_active) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '帳號無效或已停用' })
          };
        }

        const orderRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&limit=1`
        );
        const targetOrder = Array.isArray(orderRows) ? orderRows[0] : null;
        if (!targetOrder) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到該訂單' })
          };
        }

        if (actor.role !== 'admin' && targetOrder.claimed_by_profile_id !== actor.id) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '只有接單司機或管理員可以完成此行程' })
          };
        }

        const updated = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'completed',
              completed_at: new Date().toISOString()
            })
          }
        );

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(updated?.[0] || null, actor.role)
          })
        };
      }

      // 管理員指派、釋放
      const { adminId, bookingId, targetDriverLoginCode } = body;
      if (!adminId || !bookingId) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少管理員或訂單參數' })
        };
      }

      const adminAuth = await verifyAdminUser(adminId);
      if (!adminAuth.ok) {
        return {
          statusCode: adminAuth.status,
          headers,
          body: JSON.stringify({ success: false, error: adminAuth.error })
        };
      }

      if (action === 'assign') {
        if (!targetDriverLoginCode) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少目標司機編號' })
          };
        }

        const dRows = await sbRequest(
          `profiles?login_code=ilike.${encodeURIComponent(String(targetDriverLoginCode).trim())}&limit=1`
        );
        const dUser = Array.isArray(dRows) ? dRows[0] : null;
        if (!dUser) {
          return {
            statusCode: 404,
            headers,
            body: JSON.stringify({ success: false, error: '搵唔到目標司機' })
          };
        }
        if (!dUser.is_active || (dUser.role === 'driver' && !dUser.is_approved)) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '目標司機帳號未啟用或未批準' })
          };
        }

        const updated = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}&status=eq.open`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'claimed',
              claimed_by_profile_id: dUser.id,
              claimed_by_name: dUser.display_name,
              claimed_by_phone: dUser.phone,
              claimed_by_plate: dUser.plate_no || '',
              assigned_by_admin: true,
              claimed_at: new Date().toISOString()
            })
          }
        );

        if (!Array.isArray(updated) || updated.length === 0) {
          return {
            statusCode: 409,
            headers,
            body: JSON.stringify({ success: false, error: '訂單已被接走、已完成或已取消，未能指派' })
          };
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(updated[0], 'admin')
          })
        };
      }

      if (action === 'release') {
        const updated = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(bookingId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'open',
              claimed_by_profile_id: null,
              claimed_by_name: null,
              claimed_by_phone: null,
              claimed_by_plate: null,
              assigned_by_admin: false,
              claimed_at: null
            })
          }
        );

        const releasedOrder = Array.isArray(updated) ? updated[0] : null;
        if (releasedOrder) {
          await broadcastNewOrderPush(releasedOrder).catch(() => {});
        }

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(releasedOrder || null, 'admin')
          })
        };
      }

      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '不支援嘅操作' })
      };
    }

    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ success: false, error: '只支援 GET 或 POST' })
    };
  } catch (err) {
    console.error('[DISPATCH FATAL ERROR]', {
      message: err?.message || String(err),
      stack: err?.stack || ''
    });
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: err.message || '伺服器錯誤' })
    };
  }
};