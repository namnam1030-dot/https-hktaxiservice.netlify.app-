/* =========================================================
   HKTaxi688 共用路線規劃與車費計算引擎 (route-engine.js)
   index.html 與 booking.html（修改路線彈窗）共用此唯一核心：
   日後修改隧道、跳錶費率、口岸規則、分區過濾、中途站分段或折扣規則，
   只需修改本檔即可全站同步生效。
   ========================================================= */
(function (global) {
    'use strict';

    var TUEN_MUN_ROAD_POINT = { lat: 22.365444, lng: 114.050028 };
    var NORTH_NTW_WAYPOINT = { lat: 22.482000, lng: 114.060000 };
    var UNIVERSITY_STATION_LAT = 22.4135;

    var NTW_KEYWORDS = [
        '屯門', '屯门', '元朗', '天水圍', '天水围',
        '洪水橋', '洪水桥', '深井', '青龍頭', '青龙头',
        '流浮山', '龍鼓灘', '龙鼓滩', '掃管笏', '扫管笏',
        '小欖', '小榄', '大欖涌', '大榄涌'
    ];

    var LANTAU_KEYWORDS = [
        '東涌', '东涌', '大嶼山', '大屿山',
        '機場', '机场', '香港國際機場', '香港国际机场', '赤鱲角', '赤腊角',
        '迪士尼', '昂坪', '大澳', '梅窩', '梅窝',
        '長洲', '长洲', '坪洲', '南丫島', '南丫岛', '喜靈洲', '喜灵洲',
        '汲水門', '汲水门', '青馬', '青马',
        '逸東', '逸东', '富東', '富东', '迎東', '迎东',
        '映灣園', '映湾园', '東堤灣畔', '东堤湾畔', '藍天海岸', '蓝天海岸',
        '愉景灣', '愉景湾'
    ];

    var LANTAU_BOUNDS = {
        minLat: 22.15, maxLat: 22.37,
        minLng: 113.75, maxLng: 114.10
    };

    var HARBOUR_TUNNEL_NAMES = ['紅隧', '東隧', '西隧'];

    var HKI_KEYWORDS = [
        '跑馬地', '銅鑼灣', '铜锣湾', '中環', '中环', '灣仔', '湾仔', '北角',
        '鰂魚涌', '鲗鱼涌', '太古', '西灣河', '西湾河', '筲箕灣', '筲箕湾', '柴灣', '柴湾',
        '香港仔', '薄扶林', '山頂', '山顶', '金鐘', '金钟', '堅尼地城', '坚尼地城',
        '西營盤', '西营盘', '上環', '上环', '康怡', '小西灣', '小西湾',
        '赤柱', '淺水灣', '浅水湾', '南區', '南区', '數碼港', '数码港',
        '石澳', '大潭', '陽明山莊', '阳明山庄', '天后', '炮台山',
        '西半山', '東半山', '东半山', '半山', '寶馬山', '宝马山',
        '深水灣', '深水湾', '石排灣', '石排湾', '鴨脷洲', '鸭脷洲',
        '利東', '利东', '海怡', '置富', '碧瑤灣', '碧瑶湾',
        '域多利道', '摩星嶺', '摩星岭', '大坑', '渣甸山', '畢拉山', '毕拉山',
        '藍塘道', '蓝塘道', '山道', '西邊街', '西边街'
    ];

    var ZONE_KEYWORDS = {
        HKI: ['跑馬地','跑马地','铜锣湾','銅鑼灣','中環','中环','灣仔','湾仔','北角','鰂魚涌','鲗鱼涌','太古','西灣河','西湾河','筲箕灣','筲箕湾','柴灣','柴湾','金鐘','金钟','堅尼地城','坚尼地城','西營盤','西营盘','上環','上环','山頂','山顶','半山','天后','炮台山','大坑','渣甸山','薄扶林','香港仔','鴨脷洲','鸭脷洲','赤柱','淺水灣','浅水湾','數碼港','数码港','石澳','大潭'],
        HKI_N: ['跑馬地','跑马地','铜锣湾','銅鑼灣','中環','中环','灣仔','湾仔','北角','鰂魚涌','鲗鱼涌','太古','西灣河','西湾河','筲箕灣','筲箕湾','金鐘','金钟','天后','炮台山','大坑','西半山','東半山','东半山','半山'],
        HKI_S: ['香港仔','薄扶林','鴨脷洲','鸭脷洲','赤柱','淺水灣','浅水湾','南區','南区','數碼港','数码港','影灣園','影湾园','石澳','大潭','深水灣','深水湾','石排灣','石排湾','海怡','利東','利东','置富','碧瑤灣','碧瑶湾','西營盤','西营盘','堅尼地城','坚尼地城','上環','上环'],
        KLN: ['佐敦','尖沙咀','旺角','油麻地','深水埗','九龍塘','九龙塘','九龍城','九龙城','黃大仙','黄大仙','觀塘','观塘','九龍灣','九龙湾','鑽石山','钻石山','牛池灣','牛池湾','土瓜灣','土瓜湾','何文田','紅磡','红磡','啟德','启德','長沙灣','长沙湾','荔枝角','美孚','石硤尾','石硖尾','大角咀','奧運','奥运','南昌','柯士甸','油塘','藍田','蓝田','秀茂坪','慈雲山','慈云山','樂富','乐富','橫頭磡','横头磡','啟業','启业','新蒲崗','新蒲岗','彩虹','九龙站'],
        NTE: ['沙田','大圍','大围','馬鞍山','马鞍山','大埔','上水','粉嶺','粉岭','火炭','小瀝源','小沥源','沙田圍','沙田围','科學園','科学园','太和','大埔墟','大埔中心','大尾篤','新翠','新翠邨','隆亨','隆亨邨','顯徑','显径','顯徑邨','显径邨','美林','美林邨','美田','美田邨','車公廟','车公庙','田心','大圍站','大围站'],
        NTE_S: [
            '西貢', '西贡', '將軍澳', '将军澳',
            '調景嶺', '调景岭', '坑口', '寶琳', '宝琳',
            '康城', '日出康城', '清水灣', '清水湾',
            '蠔涌', '蚝涌', '白沙灣', '白沙湾',
            '大網仔', '大网仔'
        ],
        NTW: ['屯門','屯门','元朗','天水圍','天水围','荃灣','荃湾','葵涌','葵芳','青衣','汀九','深井','青龍頭','青龙头','錦田','锦田','洪水橋','洪水桥','流浮山','掃管笏','扫管笏','小欖','小榄','大欖涌','大榄涌'],
        NTW_S: ['荃灣','荃湾','葵涌','葵芳','青衣','汀九','深井','青龍頭','青龙头','美孚','荔枝角','長沙灣','长沙湾'],
        NTW_N: ['元朗','天水圍','天水围','錦田','锦田','洪水橋','洪水桥','流浮山','屯門','屯门'],
        LANTAU: ['東涌','东涌','機場','机场','赤鱲角','赤腊角','迪士尼','大嶼山','大屿山','昂坪','大澳','梅窩','梅窝','映灣園','映湾园','愉景灣','愉景湾','逸東','逸东','富東','富东','迎東','迎东'],
        SZ: ['深圳灣','深圳湾','皇崗','皇岗','落馬洲','落马洲','蓮塘','莲塘','香園圍','香园围','羅湖','罗湖','文錦渡','文锦渡']
    };

    var TUNNEL_ZONE_RULES = {
        '紅隧':  { sides: [['HKI'], ['KLN','NTE','NTE_S','NTW','LANTAU','SZ']] },
        '東隧':  { sides: [['HKI'], ['KLN','NTE','NTE_S','NTW','LANTAU','SZ']] },
        '西隧':  { sides: [['HKI'], ['KLN','NTE','NTE_S','NTW','LANTAU','SZ']] },
        '獅隧':  { sides: [['KLN','NTE_S'], ['NTE']] },
        '大老山': { sides: [['KLN','NTE_S'], ['NTE']] },
        '尖山':  { sides: [['KLN','NTE_S','NTW','HKI','LANTAU','SZ'], ['NTE']] },
        '城隧':  { sides: [['NTW_S','LANTAU','SZ'], ['NTE','NTE_S']] },
        '大欖':  { sides: [['HKI','KLN','NTE','NTE_S','NTW_S'], ['NTW_N','SZ']] },
        '香港仔': { sides: [['HKI_N', 'KLN', 'NTE', 'NTE_S', 'NTW', 'LANTAU', 'SZ'], ['HKI_S']] }
    };

    // ⭐ 中九龍繞道（劃一 HK$8）採用雙向配對點位（同一方向兩點按路線先後次序通過才算途經）
    var TUNNEL_DATABASE = [
        { name: "紅隧 (連回程)", nameEn: "Cross-Harbour Tunnel (Round Trip)", shortName: "紅隧", shortNameEn: "Cross-Harbour", fee: 50, discountFee: 25, lat: 22.2896118, lng: 114.1823943, radius: 300, entryA: { lat: 22.286083, lng: 114.182917 }, entryB: { lat: 22.298722, lng: 114.180889 } },
        { name: "東隧 (連回程)", nameEn: "Eastern Harbour Crossing (Round Trip)", shortName: "東隧", shortNameEn: "Eastern Harbour", fee: 50, discountFee: 25, lat: 22.294889, lng: 114.22223, radius: 300, entryA: { lat: 22.290806, lng: 114.214278 }, entryB: { lat: 22.298417, lng: 114.229306 } },
        { name: "西隧 (連回程)", nameEn: "Western Harbour Crossing (Round Trip)", shortName: "西隧", shortNameEn: "Western Harbour", fee: 50, discountFee: 25, lat: 22.2940599, lng: 114.150204, radius: 300, entryA: { lat: 22.290528, lng: 114.146694 }, entryB: { lat: 22.298694, lng: 114.154528 } },
        {
            name: "中九龍繞道",
            nameEn: "Central Kowloon Bypass",
            shortName: "中九龍",
            shortNameEn: "Central Kowloon",
            fee: 8,
            discountFee: 8,
            lat: 22.318000,
            lng: 114.185500,
            radius: 150,
            entryA: { lat: 22.318722, lng: 114.196694 },
            entryB: { lat: 22.310889, lng: 114.164472 },
            directionalPairs: [
                {
                    label: "方向一",
                    start: { lat: 22.318722, lng: 114.196694 },
                    end:   { lat: 22.310889, lng: 114.164472 },
                    radius: 150
                },
                {
                    label: "方向二",
                    start: { lat: 22.311194, lng: 114.164500 },
                    end:   { lat: 22.318694, lng: 114.196000 },
                    radius: 150
                }
            ]
        },
        { name: "香港仔隧道", nameEn: "Aberdeen Tunnel", shortName: "香港仔", shortNameEn: "Aberdeen", fee: 8, discountFee: 8, lat: 22.2614503, lng: 114.1799975, radius: 300, entryA: { lat: 22.255417, lng: 114.179806 }, entryB: { lat: 22.265306, lng: 114.180667 } },
        { name: "大老山隧道", nameEn: "Tate's Cairn Tunnel", shortName: "大老山", shortNameEn: "Tate's Cairn", fee: 20, discountFee: 20, lat: 22.368694, lng: 114.212944, radius: 500, entryA: { lat: 22.342139, lng: 114.204556 }, entryB: { lat: 22.375722, lng: 114.213500 } },
        { name: "獅子山隧道", nameEn: "Lion Rock Tunnel", shortName: "獅隧", shortNameEn: "Lion Rock", fee: 8, discountFee: 8, lat: 22.3527046, lng: 114.1764997, radius: 300, entryA: { lat: 22.346278, lng: 114.180917 }, entryB: { lat: 22.356778, lng: 114.173333 } },
        { name: "尖山隧道", nameEn: "Eagle's Nest Tunnel", shortName: "尖山", shortNameEn: "Eagle's Nest", fee: 8, discountFee: 8, lat: 22.3523498, lng: 114.159581, radius: 200, entryA: { lat: 22.347028, lng: 114.148139 }, entryB: { lat: 22.357083, lng: 114.162389 } },
        { name: "城門隧道", nameEn: "Shing Mun Tunnels", shortName: "城隧", shortNameEn: "Shing Mun", fee: 8, discountFee: 8, lat: 22.3764988, lng: 114.1487468, radius: 300, entryA: { lat: 22.381028, lng: 114.139167 }, entryB: { lat: 22.380222, lng: 114.164917 } },
        { name: "屯赤隧道", nameEn: "Tuen Mun-Chek Lap Kok Tunnel", shortName: "屯赤", shortNameEn: "TM-CLKL", fee: 0, discountFee: 0, lat: 22.3545000, lng: 113.9500000, radius: 800, entryA: { lat: 22.356278, lng: 113.953500 }, entryB: { lat: 22.324056, lng: 113.961000 } },
        { name: "大欖隧道", nameEn: "Tai Lam Tunnel", shortName: "大欖", shortNameEn: "Tai Lam", fee: 28, discountFee: 28, lat: 22.3953506, lng: 114.0615077, radius: 500, entryA: { lat: 22.375583, lng: 114.066611 }, entryB: { lat: 22.406667, lng: 114.059889 } }
    ];

    // 共用 Google 服務實例與地點快取
    var _geocoder = null;
    var _placesService = null;
    var _directionsService = null;
    var _locationCache = new Map();

    function getGeocoder() {
        if (!_geocoder && global.google && google.maps && google.maps.Geocoder) {
            _geocoder = new google.maps.Geocoder();
        }
        return _geocoder;
    }

    function getPlacesService() {
        if (!_placesService && global.google && google.maps && google.maps.places && google.maps.places.PlacesService) {
            _placesService = new google.maps.places.PlacesService(document.createElement('div'));
        }
        return _placesService;
    }

    function getDirectionsService() {
        if (!_directionsService && global.google && google.maps && google.maps.DirectionsService) {
            _directionsService = new google.maps.DirectionsService();
        }
        return _directionsService;
    }

    function clearLocationCache() {
        _locationCache.clear();
    }

    function replaceEnPortToZh(str) {
        if (!str) return str;
        return String(str)
            .replace(/shenzhen\s*bay/ig, '深圳灣')
            .replace(/huanggang/ig, '皇崗')
            .replace(/heung\s*yuen\s*wai/ig, '香園圍');
    }

    function isPickupTenPercentDiscount(pickupText) {
        var p = String(pickupText || '');
        return (
            p.indexOf('深圳灣') >= 0 || p.indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(p) ||
            p.indexOf('皇崗') >= 0 || p.indexOf('皇岗') >= 0 || /huanggang/i.test(p)
        );
    }

    function getDiscountRate(pickupText) {
        return isPickupTenPercentDiscount(pickupText) ? 0.9 : 0.85;
    }

    function getRouteFlags(pickupText, dropoffText, stopoverTexts) {
        var p = String(pickupText || '');
        var d = String(dropoffText || '');
        var stops = Array.isArray(stopoverTexts) ? stopoverTexts : [];
        var hasSZB = function (s) {
            var str = String(s || '');
            return str.indexOf('深圳灣') >= 0 || str.indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(str);
        };
        var hasHGB = function (s) {
            var str = String(s || '');
            return str.indexOf('皇崗') >= 0 || str.indexOf('皇岗') >= 0 || /huanggang/i.test(str);
        };
        var isShenzhenBayRoute = hasSZB(p) || hasSZB(d) || stops.some(hasSZB);
        var isHuanggangRoute = hasHGB(p) || hasHGB(d) || stops.some(hasHGB);
        var bonusKm = (isShenzhenBayRoute ? 2.8 : 0) + (isHuanggangRoute ? 1 : 0);
        return {
            isShenzhenBayRoute: isShenzhenBayRoute,
            isHuanggangRoute: isHuanggangRoute,
            isPickupSZB: isPickupTenPercentDiscount(p),
            bonusKm: bonusKm
        };
    }

    function calculateTaxiBaseFare(km) {
        if (km <= 0) return 0;
        if (km <= 2) return 29;
        var fare = 29;
        var remainingKm = km - 2;
        if (remainingKm <= 7) {
            fare += Math.ceil((remainingKm * 1000) / 200) * 2.1;
        } else {
            fare += 35 * 2.1;
            var tier2Km = remainingKm - 7;
            fare += Math.ceil((tier2Km * 1000) / 200) * 1.4;
        }
        return Math.round(fare);
    }

    function calculateFareBreakdown(opts) {
        var baseFare = Number(opts && opts.baseFare) || 0;
        var normalTunnelFee = Number(opts && opts.normalTunnelFee) || 0;
        var discountTunnelFee = Number(opts && opts.discountTunnelFee) || 0;
        var carName = (opts && opts.carName) || '';
        var surcharge = Number(opts && opts.surcharge) || 0;
        var isPickupSZB = Boolean(opts && opts.isPickupSZB);

        var rate = isPickupSZB ? 0.9 : 0.85;
        var isHybrid = (carName === '豐田混能的士' || !carName);
        var normalFare = 0;
        var normalIsMinCharge = false;

        if (baseFare > 0) {
            if (isHybrid) {
                normalIsMinCharge = (baseFare <= 100);
                normalFare = Math.max(baseFare, 100) + normalTunnelFee;
            } else if (carName === 'MAXUS MIFA 7') {
                normalIsMinCharge = (baseFare <= 80);
                var adj = Math.max(baseFare, 80);
                var plus = adj + 50;
                normalFare = (plus >= 250 ? plus - 50 : plus) + normalTunnelFee;
            } else {
                normalIsMinCharge = (baseFare <= 80);
                normalFare = Math.max(baseFare, 80) + surcharge + normalTunnelFee;
            }
        }

        var discountedBase = Math.round(baseFare * rate);
        var discountEligible = isHybrid && baseFare > 0 && discountedBase > 100;
        var effDiscountTunnelFee = discountTunnelFee;
        if (effDiscountTunnelFee <= 0 && normalTunnelFee > 0) {
            var harborCount = Math.floor(normalTunnelFee / 50);
            effDiscountTunnelFee = harborCount * 25 + (normalTunnelFee % 50);
        }
        var discountFare = discountEligible ? (discountedBase + effDiscountTunnelFee) : 0;

        return {
            isHybrid: isHybrid,
            rate: rate,
            normalFare: normalFare,
            normalIsMinCharge: normalIsMinCharge,
            discountEligible: discountEligible,
            discountFare: discountFare,
            discountTunnelFee: effDiscountTunnelFee
        };
    }

    function normalizeLocation(loc, isPickup) {
        if (!loc) return '';
        var trimmed = String(loc).trim();
        if (/二號客運大樓|二号客运大楼|機場t2|机场t2|terminal\s*2/i.test(trimmed)) {
            return new google.maps.LatLng(22.316333, 113.937611);
        }
        if (/一號客運大樓|一号客运大楼|機場t1|机场t1|terminal\s*1|hkia/i.test(trimmed)) {
            return new google.maps.LatLng(22.315500, 113.936361);
        }
        var cleaned = trimmed.replace(/[\s\-\(\)（）,，。\.、]/g, '');
        var airportPickupKeywords = [
            '機場', '机场', '香港國際機場', '香港国际机场', '赤鱲角機場', '赤鱲角机场', '赤腊角机场',
            '機場1號停車場', '机场1号停车场', '機場一號停車場', '机场一号停车场',
            '機場2號停車場', '机场2号停车场', '機場二號停車場', '机场二号停车场'
        ];
        if (isPickup && airportPickupKeywords.indexOf(cleaned) >= 0) {
            return new google.maps.LatLng(22.313625, 113.936071);
        }
        var airportDropoffKeywords = ['機場', '机场', '香港國際機場', '香港国际机场', '赤鱲角機場', '赤鱲角机场', '赤腊角机场'];
        if (!isPickup && airportDropoffKeywords.indexOf(cleaned) >= 0) {
            return new google.maps.LatLng(22.315500, 113.936361);
        }
        if (trimmed.indexOf('迪士尼') >= 0) return '迪士尼樂園度假區的士站';
        if (/香園圍|香园围|蓮塘|莲塘/.test(trimmed)) {
            return new google.maps.LatLng(22.551972, 114.153694);
        }
        if (/皇崗|皇岗/.test(trimmed)) {
            return isPickup
                ? new google.maps.LatLng(22.518139, 114.070583)
                : new google.maps.LatLng(22.518611, 114.070361);
        }
        if (/深圳灣|深圳湾|shenzhen\s*bay/i.test(trimmed)) {
            return new google.maps.LatLng(22.475889, 113.955944);
        }
        if (trimmed.indexOf('愉景灣') >= 0) return '愉景灣的士站';
        if (trimmed.indexOf('落馬洲') >= 0) return '落馬洲支線出入境管制站';
        return trimmed;
    }

    function tunnelNameToShort(fullName) {
        return String(fullName || '').replace(/\s*\(連回程\)/, '');
    }

    function getTunnelEntryPoint(tunnel, originLatLng) {
        if (!tunnel) return null;
        if (!originLatLng || !tunnel.entryA || !tunnel.entryB) {
            return new google.maps.LatLng(tunnel.lat, tunnel.lng);
        }
        try {
            var ptA = new google.maps.LatLng(tunnel.entryA.lat, tunnel.entryA.lng);
            var ptB = new google.maps.LatLng(tunnel.entryB.lat, tunnel.entryB.lng);
            var dA = google.maps.geometry.spherical.computeDistanceBetween(originLatLng, ptA);
            var dB = google.maps.geometry.spherical.computeDistanceBetween(originLatLng, ptB);
            return dA <= dB ? ptA : ptB;
        } catch (e) {
            return new google.maps.LatLng(tunnel.lat, tunnel.lng);
        }
    }

    function isLocationInNTW(locationText, latLng) {
        if (locationText) {
            var text = String(locationText);
            for (var i = 0; i < NTW_KEYWORDS.length; i++) {
                if (text.indexOf(NTW_KEYWORDS[i]) >= 0) return true;
            }
        }
        if (latLng && typeof latLng.lat === 'function' && typeof latLng.lng === 'function') {
            try {
                var lat = latLng.lat();
                var lng = latLng.lng();
                // 涵蓋屯門、元朗、天水圍、洪水橋、流浮山、龍鼓灘、小欖、深井、青龍頭等新界西區域
                if (lat >= 22.355 && lat <= 22.52 && lng >= 113.90 && lng <= 114.09) {
                    return true;
                }
            } catch (e) {}
        }
        return false;
    }

    function isLocationInLantau(locationText, latLng) {
        if (locationText) {
            var text = String(locationText);
            for (var i = 0; i < LANTAU_KEYWORDS.length; i++) {
                if (text.indexOf(LANTAU_KEYWORDS[i]) >= 0) return true;
            }
        }
        if (latLng && typeof latLng.lat === 'function' && typeof latLng.lng === 'function') {
            try {
                var lat = latLng.lat();
                var lng = latLng.lng();
                if (lat >= LANTAU_BOUNDS.minLat && lat <= LANTAU_BOUNDS.maxLat &&
                    lng >= LANTAU_BOUNDS.minLng && lng <= LANTAU_BOUNDS.maxLng) {
                    return true;
                }
            } catch (e) {}
        }
        return false;
    }

    function isHKIsland(locationText, latLng) {
        if (locationText) {
            var text = String(locationText);
            for (var i = 0; i < HKI_KEYWORDS.length; i++) {
                if (text.indexOf(HKI_KEYWORDS[i]) >= 0) return true;
            }
        }
        if (latLng && typeof latLng.lat === 'function' && typeof latLng.lng === 'function') {
            try {
                var lat = latLng.lat();
                var lng = latLng.lng();
                if (lat >= 22.19 && lat <= 22.30 && lng >= 114.10 && lng <= 114.30) return true;
            } catch (e) {}
        }
        return false;
    }

    function getLocationZone(locationText, latLng) {
        var zones = [];
        if (locationText) {
            var text = String(locationText);
            for (var zone in ZONE_KEYWORDS) {
                var kws = ZONE_KEYWORDS[zone];
                for (var i = 0; i < kws.length; i++) {
                    if (text.indexOf(kws[i]) >= 0) { zones.push(zone); break; }
                }
            }
        }
        if (zones.length > 0) {
            if ((zones.indexOf('HKI_N') >= 0 || zones.indexOf('HKI_S') >= 0) && zones.indexOf('HKI') < 0) {
                zones.push('HKI');
            }
            return zones;
        }

        if (latLng && typeof latLng.lat === 'function') {
            var lat = latLng.lat();
            var lng = latLng.lng();
            if (lat > 22.45 && lng < 114.10) return ['SZ'];
            if (lat >= 22.15 && lat <= 22.38 && lng >= 113.75 && lng <= 114.10) return ['LANTAU'];
            if (lat >= 22.19 && lat <= 22.30 && lng >= 114.10 && lng <= 114.30) {
                return lat < 22.265 ? ['HKI', 'HKI_S'] : ['HKI', 'HKI_N'];
            }
            if (lat >= 22.25 && lat <= 22.45 && lng >= 114.20 && lng <= 114.45) return ['NTE_S'];
            if (lat > 22.295 && lat <= 22.36 && lng > 114.14 && lng < 114.25) return ['KLN'];
            if (lat > 22.33 && lat <= 22.55 && lng > 114.14 && lng < 114.45) return ['NTE'];
            if (lat > 22.33 && lat <= 22.55 && lng > 113.90 && lng <= 114.15) return ['NTW'];
        }
        return zones;
    }

    function isTunnelRelevantForSegment(tunnelName, startText, endText, startLatLng, endLatLng) {
        var rule = TUNNEL_ZONE_RULES[tunnelName];
        if (!rule) return true;
        var startZones = getLocationZone(startText, startLatLng);
        var endZones = getLocationZone(endText, endLatLng);
        if (startZones.length === 0 || endZones.length === 0) return true;

        var sideA = rule.sides[0];
        var sideB = rule.sides[1];
        var startInA = sideA.some(function (z) { return startZones.indexOf(z) >= 0; });
        var startInB = sideB.some(function (z) { return startZones.indexOf(z) >= 0; });
        var endInA = sideA.some(function (z) { return endZones.indexOf(z) >= 0; });
        var endInB = sideB.some(function (z) { return endZones.indexOf(z) >= 0; });
        return (startInA && endInB) || (startInB && endInA);
    }

    function getTuenMunRoadAvoidancePoint(params) {
        var pickupVal = (params && params.pickup) || '';
        var dropoffVal = (params && params.dropoff) || '';
        var stopoverTexts = (params && Array.isArray(params.stopovers)) ? params.stopovers : [];
        var forcedTunnels = (params && Array.isArray(params.forcedTunnels)) ? params.forcedTunnels : [];
        var pLatLng = (params && params.originLatLng && typeof params.originLatLng.lat === 'function') ? params.originLatLng : null;
        var dLatLng = (params && params.destLatLng && typeof params.destLatLng.lat === 'function') ? params.destLatLng : null;

        var pickupStr = String(pickupVal);
        var dropoffStr = String(dropoffVal);

        var isFromSZ = pickupStr.indexOf('深圳灣') >= 0 || pickupStr.indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(pickupStr);
        var isToSZ = dropoffStr.indexOf('深圳灣') >= 0 || dropoffStr.indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(dropoffStr);
        var stopoverHasSZ = stopoverTexts.some(function (s) {
            return String(s).indexOf('深圳灣') >= 0 || String(s).indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(String(s));
        });

        var isPickupLantauOrTungChung = isLocationInLantau(pickupStr, pLatLng) || /逸東|东涌|yat\s*tung|tung\s*chung/i.test(pickupStr);
        var isDropoffLantauOrTungChung = isLocationInLantau(dropoffStr, dLatLng) || /逸東|东涌|yat\s*tung|tung\s*chung/i.test(dropoffStr);
        var stopoverHasLantauOrTungChung = stopoverTexts.some(function (s) {
            return isLocationInLantau(s, null) || /逸東|东涌|yat\s*tung|tung\s*chung/i.test(String(s));
        });

        // 雙向豁免：深圳灣 ↔ 逸東／東涌路線唔插屯門公路避開點
        if ((isFromSZ && (isDropoffLantauOrTungChung || stopoverHasLantauOrTungChung)) ||
            (isToSZ && (isPickupLantauOrTungChung || stopoverHasLantauOrTungChung))) {
            return null;
        }

        // 由深圳灣出發且未手動指定「屯門公路」時，直接交由 Google 規劃最快路線
        if (isFromSZ && forcedTunnels.indexOf('屯門公路') < 0) {
            return null;
        }

        if (forcedTunnels.indexOf('屯門公路') >= 0) {
            var startZones = getLocationZone(pickupVal, pLatLng);
            var endZones = getLocationZone(dropoffVal, dLatLng);
            var isStartEast = startZones.indexOf('NTE') >= 0 || startZones.indexOf('NTE_S') >= 0 || startZones.indexOf('KLN') >= 0;
            var isEndEast = endZones.indexOf('NTE') >= 0 || endZones.indexOf('NTE_S') >= 0 || endZones.indexOf('KLN') >= 0;
            if (isStartEast && isEndEast && !isFromSZ && !isToSZ) return null;
            return TUEN_MUN_ROAD_POINT;
        }

        if (forcedTunnels.indexOf('大欖') >= 0 || forcedTunnels.indexOf('屯赤') >= 0) return null;
        if (!isFromSZ && !isToSZ && !stopoverHasSZ) return null;
        if (forcedTunnels.indexOf('城隧') >= 0) return TUEN_MUN_ROAD_POINT;

        var isFromHG = pickupStr.indexOf('皇崗') >= 0 || pickupStr.indexOf('皇岗') >= 0;
        if (isFromHG && (isToSZ || isFromSZ)) return null;

        // 新界西（屯門、元朗、天水圍、洪水橋、深井等）及大嶼山／機場直接由 Google 規劃，絕不插入新田或屯門公路繞路點
        if (isLocationInNTW(pickupVal, pLatLng)) return null;
        if (isLocationInNTW(dropoffVal, dLatLng)) return null;
        for (var i = 0; i < stopoverTexts.length; i++) {
            if (isLocationInNTW(stopoverTexts[i], null)) return null;
        }

        if (isLocationInLantau(pickupVal, pLatLng)) return null;
        if (isLocationInLantau(dropoffVal, dLatLng)) return null;
        for (var j = 0; j < stopoverTexts.length; j++) {
            if (isLocationInLantau(stopoverTexts[j], null)) return null;
        }

        var NORTH_BOUNDARY_LAT = 22.404194;
        var pLat = pLatLng ? pLatLng.lat() : 0;
        var dLat = dLatLng ? dLatLng.lat() : 0;

        if ((isToSZ && pLat > UNIVERSITY_STATION_LAT) || (isFromSZ && dLat > UNIVERSITY_STATION_LAT)) return null;
        if ((isToSZ && pLat > NORTH_BOUNDARY_LAT) || (isFromSZ && dLat > NORTH_BOUNDARY_LAT)) return NORTH_NTW_WAYPOINT;

        return TUEN_MUN_ROAD_POINT;
    }

    function resolveTunnelWaypoint(tunnelName, startText, endText, startLatLng, destLatLng, originLatLngForEntry) {
        var tunnel = TUNNEL_DATABASE.find(function (t) { return t.shortName === tunnelName; });
        if (!tunnel) return null;
        var rule = TUNNEL_ZONE_RULES[tunnelName];
        var entryRef = originLatLngForEntry || startLatLng || null;
        if (!rule) return getTunnelEntryPoint(tunnel, entryRef);
        if (!isTunnelRelevantForSegment(tunnelName, startText, endText, startLatLng, destLatLng)) return null;
        return getTunnelEntryPoint(tunnel, entryRef);
    }

    function collectTunnelWaypoints(params) {
        var pickupText = (params && params.pickupText) || '';
        var dropoffText = (params && params.dropoffText) || '';
        var originLatLng = (params && params.originLatLng) || null;
        var destLatLng = (params && params.destLatLng) || null;
        var entryRef = (params && params.originLatLngForEntry) || originLatLng;
        var forcedTunnels = (params && Array.isArray(params.forcedTunnels)) ? params.forcedTunnels : [];

        var harbourPt = null;
        var nonHarbourPt = null;

        forcedTunnels.forEach(function (tunnelName) {
            if (tunnelName === '屯門公路') return;
            var isHarbour = HARBOUR_TUNNEL_NAMES.indexOf(tunnelName) >= 0;
            var pt = resolveTunnelWaypoint(tunnelName, pickupText, dropoffText, originLatLng, destLatLng, entryRef);
            if (!pt) return;
            if (isHarbour) {
                if (!harbourPt) harbourPt = pt;
            } else {
                if (!nonHarbourPt) nonHarbourPt = pt;
            }
        });

        var result = [];
        if (isHKIsland(pickupText, originLatLng)) {
            if (harbourPt) result.push(harbourPt);
            if (nonHarbourPt) result.push(nonHarbourPt);
        } else {
            if (nonHarbourPt) result.push(nonHarbourPt);
            if (harbourPt) result.push(harbourPt);
        }
        return result;
    }

    function buildViaWaypoints(params) {
        var tunnelPts = collectTunnelWaypoints({
            pickupText: params.startText,
            dropoffText: params.endText,
            originLatLng: params.startLatLng,
            destLatLng: params.endLatLng,
            originLatLngForEntry: params.originLatLngForEntry || params.startLatLng,
            forcedTunnels: params.forcedTunnels
        });
        var tmRoadPt = getTuenMunRoadAvoidancePoint({
            pickup: params.startText,
            dropoff: params.endText,
            stopovers: params.stopoverTexts || [],
            originLatLng: params.startLatLng,
            destLatLng: params.endLatLng,
            forcedTunnels: params.forcedTunnels
        });
        var tmLatLng = tmRoadPt ? new google.maps.LatLng(tmRoadPt.lat, tmRoadPt.lng) : null;

        var wps = [];
        var startStr = String(params.startText || '');
        var isFromSZ = startStr.indexOf('深圳灣') >= 0 || startStr.indexOf('深圳湾') >= 0 || /shenzhen\s*bay/i.test(startStr);
        if (isFromSZ) {
            if (tmLatLng) wps.push({ location: tmLatLng, stopover: false });
            tunnelPts.forEach(function (pt) { wps.push({ location: pt, stopover: false }); });
        } else {
            tunnelPts.forEach(function (pt) { wps.push({ location: pt, stopover: false }); });
            if (tmLatLng) wps.push({ location: tmLatLng, stopover: false });
        }
        return wps;
    }

    function hasPassedOrderedPair(pathPoints, pair, lats, lngs) {
        var radius = pair.radius || 150;
        var degMargin = (radius / 90000) + 0.002;
        if (!pair._startLatLng) pair._startLatLng = new google.maps.LatLng(pair.start.lat, pair.start.lng);
        if (!pair._endLatLng) pair._endLatLng = new google.maps.LatLng(pair.end.lat, pair.end.lng);

        var sLat = pair.start.lat, sLng = pair.start.lng;
        var eLat = pair.end.lat, eLng = pair.end.lng;

        var firstStartIdx = -1;
        for (var i = 0; i < pathPoints.length; i++) {
            var pLat = lats ? lats[i] : pathPoints[i].lat();
            var pLng = lngs ? lngs[i] : pathPoints[i].lng();
            if (Math.abs(pLat - sLat) > degMargin || Math.abs(pLng - sLng) > degMargin) continue;
            if (google.maps.geometry.spherical.computeDistanceBetween(pathPoints[i], pair._startLatLng) <= radius) {
                firstStartIdx = i;
                break;
            }
        }
        if (firstStartIdx < 0) return false;

        for (var j = firstStartIdx + 1; j < pathPoints.length; j++) {
            var pLat2 = lats ? lats[j] : pathPoints[j].lat();
            var pLng2 = lngs ? lngs[j] : pathPoints[j].lng();
            if (Math.abs(pLat2 - eLat) > degMargin || Math.abs(pLng2 - eLng) > degMargin) continue;
            if (google.maps.geometry.spherical.computeDistanceBetween(pathPoints[j], pair._endLatLng) <= radius) {
                return true;
            }
        }
        return false;
    }

    function checkTunnelsForRoute(route, isDiscount) {
        var matchedTunnels = [];
        var normalTunnelFee = 0;
        var discountTunnelFee = 0;
        var harbourCrossingCount = 0;
        if (!global.google || !google.maps.geometry || !route) {
            return {
                matchedTunnels: matchedTunnels,
                totalTunnelFee: 0,
                normalTunnelFee: 0,
                discountTunnelFee: 0,
                harbourCrossingCount: 0
            };
        }

        // 逐段 (每個 leg) 獨立偵測隧道，避免中途站來回經過同一條隧道時被去重漏計
        var legPointSets = [];
        if (route.legs && route.legs.length > 0) {
            route.legs.forEach(function (leg) {
                var pts = [];
                if (leg.start_location) pts.push(leg.start_location);
                if (leg.steps) {
                    leg.steps.forEach(function (step) {
                        if (step.path) {
                            for (var k = 0; k < step.path.length; k++) pts.push(step.path[k]);
                        }
                    });
                }
                if (leg.end_location) pts.push(leg.end_location);
                if (pts.length > 0) legPointSets.push(pts);
            });
        }
        if (legPointSets.length === 0 && route.overview_path && route.overview_path.length > 0) {
            legPointSets.push(route.overview_path);
        }

        var tunnelCounts = new Map();
        legPointSets.forEach(function (pts) {
            var len = pts.length;
            var lats = new Float64Array(len);
            var lngs = new Float64Array(len);
            for (var i = 0; i < len; i++) {
                lats[i] = pts[i].lat();
                lngs[i] = pts[i].lng();
            }

            TUNNEL_DATABASE.forEach(function (tunnel) {
                var triggered = false;
                if (Array.isArray(tunnel.directionalPairs) && tunnel.directionalPairs.length > 0) {
                    triggered = tunnel.directionalPairs.some(function (pair) {
                        return hasPassedOrderedPair(pts, pair, lats, lngs);
                    });
                } else {
                    if (!tunnel._latLng) tunnel._latLng = new google.maps.LatLng(tunnel.lat, tunnel.lng);
                    var tLat = tunnel.lat;
                    var tLng = tunnel.lng;
                    var degMargin = (tunnel.radius / 90000) + 0.002;
                    for (var i = 0; i < len; i++) {
                        if (Math.abs(lats[i] - tLat) > degMargin || Math.abs(lngs[i] - tLng) > degMargin) continue;
                        if (google.maps.geometry.spherical.computeDistanceBetween(pts[i], tunnel._latLng) <= tunnel.radius) {
                            triggered = true;
                            break;
                        }
                    }
                }
                if (triggered) {
                    tunnelCounts.set(tunnel.shortName, (tunnelCounts.get(tunnel.shortName) || 0) + 1);
                }
            });
        });

        TUNNEL_DATABASE.forEach(function (tunnel) {
            var count = tunnelCounts.get(tunnel.shortName) || 0;
            if (count > 0) {
                matchedTunnels.push(Object.assign({}, tunnel, { count: count }));
                var isHarbour = HARBOUR_TUNNEL_NAMES.indexOf(tunnel.shortName) >= 0;
                if (isHarbour) {
                    harbourCrossingCount += count;
                } else {
                    normalTunnelFee += tunnel.fee * count;
                    discountTunnelFee += (tunnel.discountFee !== undefined ? tunnel.discountFee : tunnel.fee) * count;
                }
            }
        });

        // 過海隧道：正價每來回 $50（Math.ceil(N/2)*50），八五折／九折每次單程 $25
        if (harbourCrossingCount > 0) {
            normalTunnelFee += Math.ceil(harbourCrossingCount / 2) * 50;
            discountTunnelFee += harbourCrossingCount * 25;
        }

        var totalTunnelFee = isDiscount ? discountTunnelFee : normalTunnelFee;
        return {
            matchedTunnels: matchedTunnels,
            totalTunnelFee: totalTunnelFee,
            normalTunnelFee: normalTunnelFee,
            discountTunnelFee: discountTunnelFee,
            harbourCrossingCount: harbourCrossingCount
        };
    }

    function geocodePlaceIdToLatLng(placeId) {
        return new Promise(function (resolve) {
            var geocoder = getGeocoder();
            if (!placeId || !geocoder) return resolve(null);
            geocoder.geocode({ placeId: placeId }, function (results, status) {
                if (status === 'OK' && results && results[0] && results[0].geometry) {
                    resolve(results[0].geometry.location);
                } else {
                    resolve(null);
                }
            });
        });
    }

    function geocodeAddressToLatLng(address) {
        var trimmed = String(address || '').trim();
        var cacheKey = 'addr:' + trimmed;
        if (_locationCache.size > 120) _locationCache.clear();
        if (_locationCache.has(cacheKey)) {
            return _locationCache.get(cacheKey);
        }
        var promise = new Promise(function (resolve) {
            if (!global.google || !trimmed) return resolve(trimmed);
            var service = getPlacesService();
            var geocoder = getGeocoder();
            var fallbackGeocode = function () {
                if (!geocoder) return resolve(trimmed);
                geocoder.geocode(
                    { address: trimmed, region: 'HK', language: 'zh-HK', componentRestrictions: { country: 'HK' } },
                    function (gResults, gStatus) {
                        if (gStatus === 'OK' && gResults && gResults[0] && gResults[0].geometry) {
                            resolve(gResults[0].geometry.location);
                        } else {
                            resolve(trimmed);
                        }
                    }
                );
            };
            if (service) {
                service.textSearch({
                    query: trimmed,
                    location: new google.maps.LatLng(22.3193, 114.1694),
                    radius: 50000,
                    componentRestrictions: { country: 'HK' }
                }, function (results, status) {
                    if (status === google.maps.places.PlacesServiceStatus.OK && results && results[0] && results[0].geometry) {
                        resolve(results[0].geometry.location);
                    } else {
                        fallbackGeocode();
                    }
                });
            } else {
                fallbackGeocode();
            }
        });
        _locationCache.set(cacheKey, promise);
        return promise;
    }

    function resolvePointLocation(textVal, isPickup, placeId, latVal, lngVal) {
        var norm = normalizeLocation(textVal, isPickup);
        if (typeof norm !== 'string') return Promise.resolve(norm);

        if (latVal != null && lngVal != null && !isNaN(parseFloat(latVal)) && !isNaN(parseFloat(lngVal))) {
            return Promise.resolve(new google.maps.LatLng(parseFloat(latVal), parseFloat(lngVal)));
        }

        if (placeId) {
            if (!isPickup) {
                return Promise.resolve({ placeId: placeId });
            }
            var pidKey = 'pid:' + placeId;
            if (!_locationCache.has(pidKey)) {
                _locationCache.set(pidKey, geocodePlaceIdToLatLng(placeId));
            }
            return _locationCache.get(pidKey).then(function (pidLoc) {
                if (pidLoc) return pidLoc;
                return geocodeAddressToLatLng(textVal);
            });
        }

        return geocodeAddressToLatLng(textVal);
    }

    function processRoutes(routes, lang) {
        var isEn = (lang === 'en');
        if (!routes || routes.length === 0) return [];
        if (routes.length === 1) {
            routes[0].customLabel = routes[0].customLabel || (isEn ? 'Best Route' : '最佳路線');
            return [routes[0]];
        }
        var routeMetrics = routes.map(function (r, idx) {
            var dur = 0, dist = 0;
            (r.legs || []).forEach(function (leg) {
                dur += leg.duration.value;
                dist += leg.distance.value;
            });
            return { index: idx, route: r, dur: dur, dist: dist };
        });
        var fastest = routeMetrics.slice().sort(function (a, b) { return a.dur - b.dur; })[0];
        var shortest = routeMetrics.slice().sort(function (a, b) { return a.dist - b.dist; })[0];
        if (fastest.index === shortest.index) {
            fastest.route.customLabel = isEn ? '⚡ Fastest & Shortest' : '⚡ 最快及最短路線';
            var others = routeMetrics.filter(function (m) { return m.index !== fastest.index; });
            if (others.length > 0) {
                var alt = others.slice().sort(function (a, b) { return a.dur - b.dur; })[0];
                alt.route.customLabel = isEn ? '📏 Alternative Route' : '📏 替代路線';
                return [fastest.route, alt.route];
            }
            return [fastest.route];
        }
        fastest.route.customLabel = isEn ? '⚡ Fastest Route' : '⚡ 最快路線';
        shortest.route.customLabel = isEn ? '📏 Shortest Route' : '📏 最短路線';
        return [fastest.route, shortest.route];
    }

    function cartesianProduct(arrays) {
        if (arrays.length === 0) return [];
        if (arrays.length === 1) return arrays[0].map(function (x) { return [x]; });
        var result = [];
        var rest = cartesianProduct(arrays.slice(1));
        arrays[0].forEach(function (x) {
            rest.forEach(function (r) { result.push([x].concat(r)); });
        });
        return result;
    }

    function mergeSegmentsFromRoutes(routesArr, lang) {
        var first = routesArr[0];
        var merged = {};
        for (var key in first) {
            if (Object.prototype.hasOwnProperty.call(first, key)) {
                merged[key] = first[key];
            }
        }
        var allLegs = [];
        var overviewPath = [];
        var bounds = null;
        routesArr.forEach(function (rt) {
            if (rt.legs) rt.legs.forEach(function (leg) { allLegs.push(leg); });
            if (rt.overview_path) rt.overview_path.forEach(function (p) { overviewPath.push(p); });
            if (rt.bounds) {
                if (!bounds) bounds = rt.bounds;
                else { try { bounds = bounds.union(rt.bounds); } catch (e) {} }
            }
        });
        merged.legs = allLegs;
        merged.overview_path = overviewPath;
        if (bounds) merged.bounds = bounds;
        merged.summary = (lang === 'en') ? 'Segmented Route' : '分段路線';
        return merged;
    }

    function runDirectionsRequest(req, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var ds = getDirectionsService();
            if (!ds) return reject(new Error('MAPS_NOT_READY'));
            var settled = false;
            var timer = null;
            if (timeoutMs && timeoutMs > 0) {
                timer = setTimeout(function () {
                    if (settled) return;
                    settled = true;
                    var err = new Error('ROUTE_TIMEOUT');
                    err.code = 'TIMEOUT';
                    reject(err);
                }, timeoutMs);
            }
            ds.route(req, function (result, status) {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (status === google.maps.DirectionsStatus.OK && result && result.routes && result.routes.length > 0) {
                    resolve(result);
                } else {
                    var err = new Error('ROUTE_FAILED:' + status);
                    err.code = 'ROUTE_FAILED';
                    err.status = status;
                    reject(err);
                }
            });
        });
    }

    /**
     * 統一入口：規劃單段或含中途站分段路線
     * options: {
     *   pickup: { text, placeId, lat, lng },
     *   dropoff: { text, placeId, lat, lng },
     *   stopovers: [{ text, placeId, lat, lng }, ...],
     *   forcedTunnels: string[],
     *   fallbackOriginLatLng?: google.maps.LatLng,
     *   fallbackDestLatLng?: google.maps.LatLng,
     *   lang: 'zh' | 'en',
     *   timeoutMs?: number
     * }
     */
    function planRoutes(options) {
        var lang = (options && options.lang) || 'zh';
        var isEn = (lang === 'en');
        var forcedTunnels = (options && Array.isArray(options.forcedTunnels)) ? options.forcedTunnels : [];
        var pickupObj = (options && options.pickup) || { text: '' };
        var dropoffObj = (options && options.dropoff) || { text: '' };
        var stopObjs = (options && Array.isArray(options.stopovers)) ? options.stopovers : [];

        var pickupText = replaceEnPortToZh(String(pickupObj.text || '').trim());
        var dropoffText = replaceEnPortToZh(String(dropoffObj.text || '').trim());
        var stopTexts = stopObjs.map(function (s) { return replaceEnPortToZh(String(s.text || '').trim()); });
        var flags = getRouteFlags(pickupText, dropoffText, stopTexts);

        var allPoints = [
            { text: pickupText, isPickup: true, placeId: pickupObj.placeId || '', lat: pickupObj.lat, lng: pickupObj.lng }
        ].concat(
            stopObjs.map(function (s, i) {
                return { text: stopTexts[i], isPickup: false, placeId: s.placeId || '', lat: s.lat, lng: s.lng };
            })
        ).concat([
            { text: dropoffText, isPickup: false, placeId: dropoffObj.placeId || '', lat: dropoffObj.lat, lng: dropoffObj.lng }
        ]);

        return Promise.all(allPoints.map(function (pt) {
            return resolvePointLocation(pt.text, pt.isPickup, pt.placeId, pt.lat, pt.lng);
        })).then(function (resolvedLocations) {
            var originLoc = resolvedLocations[0];
            var destLoc = resolvedLocations[resolvedLocations.length - 1];
            var originLatLng = (originLoc && typeof originLoc.lat === 'function')
                ? originLoc
                : (options && options.fallbackOriginLatLng) || null;
            var destLatLng = (destLoc && typeof destLoc.lat === 'function')
                ? destLoc
                : (options && options.fallbackDestLatLng) || null;

            var buildReturnPayload = function (rawRoutes) {
                var processed = processRoutes(rawRoutes, lang);
                var finalOrigin = originLatLng;
                var finalDest = destLatLng;
                if (processed.length > 0 && processed[0].legs && processed[0].legs.length > 0) {
                    var legs = processed[0].legs;
                    if (!finalOrigin && legs[0].start_location) finalOrigin = legs[0].start_location;
                    if (!finalDest && legs[legs.length - 1].end_location) finalDest = legs[legs.length - 1].end_location;
                }
                return {
                    result: { routes: processed },
                    routes: processed,
                    originLatLng: finalOrigin,
                    destLatLng: finalDest,
                    pickup: pickupText,
                    dropoff: dropoffText,
                    stopovers: stopTexts,
                    isShenzhenBayRoute: flags.isShenzhenBayRoute,
                    isHuanggangRoute: flags.isHuanggangRoute,
                    isPickupSZB: flags.isPickupSZB,
                    bonusKm: flags.bonusKm
                };
            };

            // 無中途站：單次 Directions 請求
            if (stopObjs.length === 0) {
                var viaWps = buildViaWaypoints({
                    startText: pickupText,
                    endText: dropoffText,
                    startLatLng: originLatLng,
                    endLatLng: destLatLng,
                    originLatLngForEntry: originLatLng,
                    stopoverTexts: [],
                    forcedTunnels: forcedTunnels
                });
                var singleReq = {
                    origin: originLoc,
                    destination: destLoc,
                    waypoints: viaWps,
                    travelMode: google.maps.TravelMode.DRIVING,
                    provideRouteAlternatives: viaWps.length === 0,
                    optimizeWaypoints: false
                };
                return runDirectionsRequest(singleReq, (options && options.timeoutMs) || 15000)
                    .then(function (res) { return buildReturnPayload(res.routes); });
            }

            // 有中途站：逐段規劃並組合成最快／最短方案（失敗時自動退回單次請求）
            var segments = [];
            for (var i = 0; i < allPoints.length - 1; i++) {
                var segOrigin = resolvedLocations[i];
                var segDest = resolvedLocations[i + 1];
                var segStartLL = (segOrigin && typeof segOrigin.lat === 'function') ? segOrigin : (i === 0 ? originLatLng : null);
                var segEndLL = (segDest && typeof segDest.lat === 'function') ? segDest : (i === allPoints.length - 2 ? destLatLng : null);
                var segVia = buildViaWaypoints({
                    startText: allPoints[i].text,
                    endText: allPoints[i + 1].text,
                    startLatLng: segStartLL,
                    endLatLng: segEndLL,
                    originLatLngForEntry: segStartLL || originLatLng,
                    stopoverTexts: [],
                    forcedTunnels: forcedTunnels
                });
                segments.push({
                    origin: segOrigin,
                    destination: segDest,
                    waypoints: segVia
                });
            }

            var fallbackSingle = function () {
                var stopWps = resolvedLocations.slice(1, -1).map(function (loc) {
                    return { location: loc, stopover: true };
                });
                return runDirectionsRequest({
                    origin: originLoc,
                    destination: destLoc,
                    waypoints: stopWps,
                    travelMode: google.maps.TravelMode.DRIVING,
                    provideRouteAlternatives: false,
                    optimizeWaypoints: false
                }, 15000).then(function (res) { return buildReturnPayload(res.routes); });
            };

            var segTimeout = (options && options.timeoutMs) || 20000;
            return Promise.all(segments.map(function (seg) {
                return runDirectionsRequest({
                    origin: seg.origin,
                    destination: seg.destination,
                    waypoints: seg.waypoints,
                    travelMode: google.maps.TravelMode.DRIVING,
                    provideRouteAlternatives: seg.waypoints.length === 0,
                    optimizeWaypoints: false
                }, segTimeout).then(
                    function (res) { return { ok: true, result: res }; },
                    function (err) { return { ok: false, error: err }; }
                );
            })).then(function (segResults) {
                var timedOut = segResults.some(function (r) { return !r.ok && r.error && r.error.code === 'TIMEOUT'; });
                if (timedOut) {
                    var tErr = new Error('ROUTE_TIMEOUT');
                    tErr.code = 'TIMEOUT';
                    throw tErr;
                }
                if (segResults.some(function (r) { return !r.ok; })) {
                    return fallbackSingle();
                }

                try {
                    var perSegRoutes = segResults.map(function (r) { return r.result.routes.slice(0, 2); });
                    var combos = cartesianProduct(perSegRoutes);
                    var scored = combos.map(function (routesArr) {
                        var dist = 0, dur = 0;
                        routesArr.forEach(function (rt) {
                            (rt.legs || []).forEach(function (leg) {
                                dist += leg.distance.value;
                                dur += leg.duration.value;
                            });
                        });
                        return { routes: routesArr, dist: dist, dur: dur };
                    });

                    var seen = new Set();
                    var unique = [];
                    scored.forEach(function (s) {
                        var key = Math.round(s.dist / 200) + '_' + Math.round(s.dur / 60);
                        if (!seen.has(key)) { seen.add(key); unique.push(s); }
                    });

                    var byTime = unique.slice().sort(function (a, b) { return a.dur - b.dur; });
                    var byDist = unique.slice().sort(function (a, b) { return a.dist - b.dist; });

                    var picked = [];
                    if (byTime[0]) picked.push({ combo: byTime[0], label: isEn ? '⚡ Fastest Route' : '⚡ 最快路線' });
                    if (byDist[0] && byDist[0] !== byTime[0]) {
                        picked.push({ combo: byDist[0], label: isEn ? '📏 Shortest Route' : '📏 最短路線' });
                    } else if (byTime[1]) {
                        picked.push({ combo: byTime[1], label: isEn ? '📏 Alternative Route' : '📏 替代路線' });
                    }
                    if (picked.length === 1) {
                        picked[0].label = isEn ? 'Best Route' : '最佳路線';
                    }

                    var mergedRoutes = picked.map(function (p) {
                        var merged = mergeSegmentsFromRoutes(p.combo.routes, lang);
                        merged.customLabel = p.label;
                        return merged;
                    });
                    return buildReturnPayload(mergedRoutes);
                } catch (err) {
                    return fallbackSingle();
                }
            });
        });
    }

    function computeRouteMetrics(route, context) {
        var pickup = (context && context.pickup) || '';
        var dropoff = (context && context.dropoff) || '';
        var stopovers = (context && context.stopovers) || [];
        var flags = getRouteFlags(pickup, dropoff, stopovers);

        var totalMeters = 0;
        var totalSeconds = 0;
        ((route && route.legs) || []).forEach(function (leg) {
            totalMeters += leg.distance.value;
            totalSeconds += leg.duration.value;
        });

        var km = (totalMeters / 1000) + flags.bonusKm;
        var mins = Math.round(totalSeconds / 60);
        var baseFare = calculateTaxiBaseFare(km);
        var tunnelResult = checkTunnelsForRoute(route, false);
        var detectedTunnels = tunnelResult.matchedTunnels.map(function (t) {
            return (t.count && t.count > 1) ? (t.shortName + '×' + t.count) : t.shortName;
        });

        return {
            km: km,
            mins: mins,
            baseFare: baseFare,
            tunnelResult: tunnelResult,
            detectedTunnels: detectedTunnels,
            normalTunnelFee: tunnelResult.normalTunnelFee,
            discountTunnelFee: tunnelResult.discountTunnelFee,
            isPickupSZB: flags.isPickupSZB,
            isShenzhenBayRoute: flags.isShenzhenBayRoute,
            isHuanggangRoute: flags.isHuanggangRoute
        };
    }

    global.HKTaxiRouteEngine = {
        TUEN_MUN_ROAD_POINT: TUEN_MUN_ROAD_POINT,
        NORTH_NTW_WAYPOINT: NORTH_NTW_WAYPOINT,
        UNIVERSITY_STATION_LAT: UNIVERSITY_STATION_LAT,
        HARBOUR_TUNNEL_NAMES: HARBOUR_TUNNEL_NAMES,
        TUNNEL_DATABASE: TUNNEL_DATABASE,
        TUNNEL_ZONE_RULES: TUNNEL_ZONE_RULES,
        HKI_KEYWORDS: HKI_KEYWORDS,
        ZONE_KEYWORDS: ZONE_KEYWORDS,
        NTW_KEYWORDS: NTW_KEYWORDS,
        LANTAU_KEYWORDS: LANTAU_KEYWORDS,
        LANTAU_BOUNDS: LANTAU_BOUNDS,
        clearLocationCache: clearLocationCache,
        replaceEnPortToZh: replaceEnPortToZh,
        isPickupTenPercentDiscount: isPickupTenPercentDiscount,
        getDiscountRate: getDiscountRate,
        getRouteFlags: getRouteFlags,
        calculateTaxiBaseFare: calculateTaxiBaseFare,
        calculateFareBreakdown: calculateFareBreakdown,
        normalizeLocation: normalizeLocation,
        tunnelNameToShort: tunnelNameToShort,
        getTunnelEntryPoint: getTunnelEntryPoint,
        isLocationInNTW: isLocationInNTW,
        isLocationInLantau: isLocationInLantau,
        isHKIsland: isHKIsland,
        getLocationZone: getLocationZone,
        isTunnelRelevantForSegment: isTunnelRelevantForSegment,
        getTuenMunRoadAvoidancePoint: getTuenMunRoadAvoidancePoint,
        collectTunnelWaypoints: collectTunnelWaypoints,
        buildViaWaypoints: buildViaWaypoints,
        checkTunnelsForRoute: checkTunnelsForRoute,
        resolvePointLocation: resolvePointLocation,
        geocodeAddressToLatLng: geocodeAddressToLatLng,
        processRoutes: processRoutes,
        planRoutes: planRoutes,
        computeRouteMetrics: computeRouteMetrics
    };
})(window);
