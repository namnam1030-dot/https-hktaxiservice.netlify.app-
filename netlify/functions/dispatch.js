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
    if (!adminId) return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    const rows = await sbRequest(`profiles?id=eq.${encodeURIComponent(String(adminId).trim())}&limit=1`);
    const adminUser = Array.isArray(rows) ? rows[0] : null;
    if (!adminUser || adminUser.role !== 'admin' || !adminUser.is_active) {
      return { ok: false, status: 403, error: '只有管理員可以執行此操作' };
    }
    return { ok: true, adminUser };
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
      status: row.is_active === false ? 'off' : (row.driver_status || 'active'),
      note: row.note || '',
      isActive: row.is_active !== false,
      isApproved: row.is_approved !== false
    };
  }

  async function fetchDriversList() {
    const rows = await sbRequest('profiles?role=eq.driver&order=display_name.asc&limit=200');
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
    // 1. 讀取訂單列表及司機名單（GET）
    if (event.httpMethod === 'GET') {
      const params = event.queryStringParameters || {};
      const userId = params.userId;

      if (!userId) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: '缺少 userId' })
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

    // 2. 處理操作（POST：登入 / 密碼驗證 / 搶單 / 完成 / 指派 / 釋放 / 司機管理）
    if (event.httpMethod === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const action = body.action;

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

      // 登入驗證
      if (action === 'login') {
        const loginInput = String(body.loginCode || '').trim();
        if (!loginInput) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '請輸入登入編號或電話' })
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

        const drivers = await fetchDriversList().catch(() => []);

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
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

      // 司機資料管理（新增 / 更新 / 刪除）
      if (action === 'create_driver' || action === 'update_driver' || action === 'delete_driver') {
        const providedPin = String(body.pin || body.adminPin || '').trim();
        const hasValidPin = Boolean(providedPin) && providedPin === driverAdminPin;

        if (body.adminId) {
          const auth = await verifyAdminUser(body.adminId);
          if (!auth.ok && !hasValidPin) {
            return {
              statusCode: auth.status,
              headers,
              body: JSON.stringify({ success: false, error: auth.error })
            };
          }
        } else if (providedPin && !hasValidPin) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ success: false, error: '管理密碼錯誤，無權執行司機管理' })
          };
        }

        const d = body.driver || {};
        const loginCode = String(d.loginCode || d.login_code || d.id || '').trim();
        const name = String(d.name || d.display_name || '').trim();
        const phone = String(d.phone || '').replace(/[^\d]/g, '').replace(/^852(?=\d{8}$)/, '');
        const plate = String(d.plate || d.plate_no || '').trim().toUpperCase();
        const carType = String(d.carType || d.car_type || '混能').trim();
        const status = ['active', 'busy', 'off'].includes(d.status) ? d.status : 'active';
        const note = String(d.note || '').trim();

        if (action === 'delete_driver') {
          const targetId = String(d.id || '').trim();
          if (!targetId && !loginCode) {
            return {
              statusCode: 400,
              headers,
              body: JSON.stringify({ success: false, error: '缺少目標司機 ID 或登入編號' })
            };
          }

          if (targetId) {
            await sbRequest(`profiles?id=eq.${encodeURIComponent(targetId)}&role=eq.driver`, {
              method: 'DELETE'
            });
          } else {
            await sbRequest(`profiles?login_code=ilike.${encodeURIComponent(loginCode)}&role=eq.driver`, {
              method: 'DELETE'
            });
          }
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

        try {
          if (action === 'create_driver') {
            const insertPayload = {
              login_code: loginCode,
              display_name: name,
              phone,
              plate_no: plate,
              car_type: carType,
              driver_status: status,
              note,
              role: 'driver',
              is_active: status !== 'off',
              is_approved: true
            };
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

          const filterQuery = d.id
            ? `id=eq.${encodeURIComponent(String(d.id).trim())}`
            : `login_code=ilike.${encodeURIComponent(loginCode)}`;

          const updatePayload = {
            login_code: loginCode,
            display_name: name,
            phone,
            plate_no: plate,
            car_type: carType,
            driver_status: status,
            note,
            is_active: status !== 'off',
            is_approved: true
          };

          const updated = await sbRequest(`profiles?${filterQuery}&role=eq.driver`, {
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
        if (!bookingId || !driverId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少訂單或司機資料' })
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
        const actorId = body.driverId || body.adminId;
        const { bookingId } = body;
        if (!actorId || !bookingId) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: '缺少操作人或訂單參數' })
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

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            success: true,
            order: formatOrderForRole(updated?.[0] || null, 'admin')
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
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ success: false, error: err.message || '伺服器錯誤' })
    };
  }
};
