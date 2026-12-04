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

  function formatSafeOrder(row) {
    const isClaimed = row.status === 'claimed' || row.status === 'completed';
    const rawDriverPhone = isClaimed && row.claimed_by_phone
      ? normalizeDigits(row.claimed_by_phone)
      : '';

    return {
      bookingId: row.booking_id,
      status: row.status,
      pickup: row.pickup || '',
      dropoff: row.dropoff || '',
      carType: row.car_type || '',
      estimatedFare: row.estimated_fare,
      tunnelNote: row.tunnel_note || '無',
      passengers: row.passengers || '',
      luggages: row.luggages || '',
      remarks: row.remarks || '',
      customerName: row.customer_name || '客人',
      canEdit: row.status === 'open',
      driverPhone: rawDriverPhone,
      driverName: isClaimed ? (row.claimed_by_name || '') : '',
      driverPlate: isClaimed ? (row.claimed_by_plate || '') : ''
    };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const { action, bookingId, phone, updates } = body;

    const cleanBookingId = String(bookingId || '').trim().replace(/^#/, '');
    const inputDigits = normalizeDigits(phone);

    if (!cleanBookingId || inputDigits.length < 4) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ success: false, error: '請輸入有效嘅訂單編號及落單電話（或最後 4 位）' })
      };
    }

    const rows = await sbRequest(
      `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
    );
    const order = Array.isArray(rows) ? rows[0] : null;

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
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(order) })
      };
    }

    // 2. 修改訂單（僅限 open 狀態，加 status=eq.open 防撞單）
    if (action === 'update') {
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
        patchData.remarks = String(updates.remarks).trim();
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

      const updated = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.open`,
        {
          method: 'PATCH',
          body: JSON.stringify(patchData)
        }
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

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(updated[0]) })
      };
    }

    // 3. 取消訂單（僅限 open 狀態）
    if (action === 'cancel') {
      if (order.status !== 'open') {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            success: false,
            error: '訂單已有同事跟進中或已結束，如需取消請直接聯絡相關同事',
            order: formatSafeOrder(order)
          })
        };
      }

      const cancelled = await sbRequest(
        `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&status=eq.open`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: 'cancelled' })
        }
      );

      if (!Array.isArray(cancelled) || cancelled.length === 0) {
        const latestRows = await sbRequest(
          `instant_orders?booking_id=eq.${encodeURIComponent(cleanBookingId)}&limit=1`
        );
        const latestOrder = Array.isArray(latestRows) && latestRows[0] ? formatSafeOrder(latestRows[0]) : null;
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

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, order: formatSafeOrder(cancelled[0]) })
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
