const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function ok(body) {
  return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(body) };
}
function err(code, message) {
  return { statusCode: code, headers: CORS_HEADERS, body: JSON.stringify({ success: false, error: message }) };
}

const HKG_IATA = 'HKG';

// 獲取香港時區嘅日期字串 (YYYY-MM-DD)
function getHKDateStr(offsetDays = 0) {
  const targetMs = Date.now() + (Number(offsetDays) || 0) * 24 * 60 * 60 * 1000;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(targetMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function normalizeFlightNo(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

// 將 ISO 時間轉成 HH:MM (香港時間)
function formatToHHMM(isoString) {
  try {
    const dt = new Date(isoString);
    if (isNaN(dt.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Hong_Kong',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).formatToParts(dt);
    const hh = parts.find(function(p) { return p.type === 'hour'; });
    const mm = parts.find(function(p) { return p.type === 'minute'; });
    if (hh && mm) return (hh.value === '24' ? '00' : hh.value) + ':' + mm.value;
    return null;
  } catch (e) {
    return null;
  }
}

// 查詢香港機場管理局（HKIA）免費公開抵港航班資料
async function fetchHkiaFlightForDate(flightNo, dateStr) {
  const url = `https://www.hongkongairport.com/flightinfo-rest/rest/flights/past?date=${encodeURIComponent(dateStr)}&lang=en&cargo=false&arrival=true&_t=${Date.now()}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache, no-store, max-age=0',
        Pragma: 'no-cache',
        'User-Agent': 'HKTaxiDispatch/1.0'
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;

    const data = await res.json();
    if (!Array.isArray(data)) return null;
    const dayObj = data.find((d) => d && d.date === dateStr) || (data[0] && !data[0].date ? data[0] : null);
    const list = Array.isArray(dayObj?.list) ? dayObj.list : [];

    const matched = list.find((item) => {
      const flightsArr = Array.isArray(item?.flight) ? item.flight : [];
      return flightsArr.some((f) => normalizeFlightNo(f?.no) === flightNo);
    });
    if (!matched) return null;

    const rawStatus = String(matched.status || '').trim();
    const timeMatch = rawStatus.match(/(\d{1,2}):(\d{2})/);
    const schedTime = String(matched.time || '').trim();
    let bestHHMM = '';

    if (timeMatch) {
      bestHHMM = String(timeMatch[1]).padStart(2, '0') + ':' + String(timeMatch[2]).padStart(2, '0');
    } else if (/^\d{1,2}:\d{2}$/.test(schedTime)) {
      const [h, m] = schedTime.split(':');
      bestHHMM = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
    }
    if (!bestHHMM) return null;

    // 轉換為 booking.html 認識嘅狀態字樣
    let normalizedStatus = 'Scheduled';
    if (/^(?:At gate|Landed)\b/i.test(rawStatus)) {
      normalizedStatus = 'Arrived';
    } else if (/^Delayed\b/i.test(rawStatus)) {
      normalizedStatus = 'Delayed';
    } else if (/^Cancelled\b/i.test(rawStatus)) {
      normalizedStatus = 'Cancelled';
    } else if (rawStatus && /^Est\s+at\b/i.test(rawStatus) && schedTime && bestHHMM !== schedTime) {
      normalizedStatus = 'Delayed';
    }

    return {
      date: dateStr,
      timeHHMM: bestHHMM,
      status: normalizedStatus,
      source: 'hkia'
    };
  } catch (e) {
    console.warn('[FlightArrival HKIA WARN]', dateStr, e?.message || e);
    return null;
  }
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
    const flightNo = normalizeFlightNo(body.flightNo);
    const date = String(body.date || '').trim();

    if (!flightNo) return err(400, '請輸入航班編號');

    const rapidApiKey = process.env.RAPIDAPI_KEY;
    const rapidApiHost = process.env.RAPIDAPI_AERODATABOX_HOST || 'aerodatabox.p.rapidapi.com';

    const todayStr = getHKDateStr(0);
    const tomorrowStr = getHKDateStr(1);
    const hkiaEligibleDates = new Set([todayStr, tomorrowStr]);

    // 決定要查邊幾日
    const datesToQuery = [];
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      datesToQuery.push(date);
    } else {
      // 如果冇指定日期，只查今日起共 4 日（今日 + 未來 3 日：頭 2 日優先查免費機管局，後 2 日用 RapidAPI）
      for (let i = 0; i <= 3; i++) {
        datesToQuery.push(getHKDateStr(i));
      }
    }

    // RapidAPI 單次查詢函數
    async function fetchRapidApiForDate(d) {
      if (!rapidApiKey) return null;
      const url = 'https://' + rapidApiHost + '/flights/number/' + encodeURIComponent(flightNo) + '/' + encodeURIComponent(d);
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'X-RapidAPI-Key': rapidApiKey,
            'X-RapidAPI-Host': rapidApiHost
          }
        });

        if (!response.ok) return null;

        const responseText = await response.text();
        if (!responseText || responseText.trim() === '') return null;

        let data;
        try { data = JSON.parse(responseText); } catch (e) { return null; }

        const flights = Array.isArray(data) ? data : [data];
        const arrivalsToHKG = flights.filter(function(f) {
          return f && f.arrival && f.arrival.airport && f.arrival.airport.iata === HKG_IATA;
        });

        if (arrivalsToHKG.length === 0) {
          if (flights.length > 0 && flights[0] && flights[0].arrival) {
            arrivalsToHKG.push(flights[0]);
          } else {
            return null;
          }
        }

        const flight = arrivalsToHKG[0];
        const arrival = flight.arrival || {};

        function pickLocalTime(timeObj) {
          if (!timeObj) return null;
          if (timeObj.local) return timeObj.local;
          if (timeObj.utc) return timeObj.utc;
          return null;
        }

        const scheduled = pickLocalTime(arrival.scheduledTime);
        const estimated = pickLocalTime(arrival.estimatedTime);
        const actual = pickLocalTime(arrival.actualTime);
        const bestTime = actual || estimated || scheduled;

        if (!bestTime) return null;

        const hhmm = formatToHHMM(bestTime);
        if (!hhmm) return null;

        return {
          date: d,
          timeHHMM: hhmm,
          status: flight.status || 'Scheduled',
          source: 'rapidapi'
        };
      } catch (e) {
        return null;
      }
    }

    // 混合查詢：今日／聽日優先查免費機管局（搵唔到先自動退回 RapidAPI），其餘日子直接查 RapidAPI
    async function fetchHybridForDate(d) {
      if (hkiaEligibleDates.has(d)) {
        const hkiaRes = await fetchHkiaFlightForDate(flightNo, d);
        if (hkiaRes) return hkiaRes;
      }
      return await fetchRapidApiForDate(d);
    }

    const results = await Promise.all(datesToQuery.map((d) => fetchHybridForDate(d)));
    const validFlights = results.filter((r) => r !== null);

    if (validFlights.length === 0) {
      if (!rapidApiKey) {
        return err(404, '搵唔到今日或聽日嘅航班資料，請手動輸入時間。');
      }
      return err(404, '搵唔到呢個航班嘅近期資料，請檢查航班編號。');
    }

    return ok({
      success: true,
      flightNo: flightNo,
      flights: validFlights
    });

  } catch (error) {
    console.error('[FlightArrival] 伺服器出錯：', error);
    return err(500, '伺服器暫時未能處理請求');
  }
};
