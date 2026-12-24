// 비차단 Kakao Maps SDK 로더(타임아웃·재시도·중복 방지 - AC38), mappablePlaces 공통 좌표 검증(0/1/다수 범위 - AC37), 시·군·구/지점명 주소 매칭(AC05), 지연 상세 오버레이 생성
import {
  CLUSTER_MIN_LEVEL,
  DEFAULT_CENTER,
  DEFAULT_LEVEL,
  DEFAULT_MARKER_COLOR,
  KAKAO_SDK_TIMEOUT_MS,
  KAKAO_SDK_URL,
  MY_POS_LEVEL,
  REGION_COLORS,
  SINGLE_PLACE_LEVEL,
  SOUTH_KOREA_VIEW_BOUNDS,
  SOUTH_KOREA_MASK_HOLE
} from '../config.js';
import { getPlaceCoords, isMappablePlace, isValidCoordinate } from '../data/normalize.js';

// 식당이 많을 때(전국·권역) 마커 1만여 개를 한꺼번에 만들면 지도 SDK가 수 초간 화면을 멈추게 한다.
// 그래서 이 수보다 많으면, 넓게 볼 때는 '개수 말풍선'만 보이고 가까이 볼 때는 화면 안 식당만 마커로 만든다.
const MARKER_DIRECT_LIMIT = 1000;
// 이 레벨 이하(더 가까이)에서만 화면 안 식당을 마커로 그린다
const DETAIL_MARKER_LEVEL = 8;
// 개수 말풍선 한 칸의 화면 크기(px)
const BUBBLE_CELL_PX = 64;

/**
 * 전달된 장소 배열에서 위치가 검증되었고 위도·경도가 유효 범위 내 유한 숫자인 항목만 추출한다(Section 9, AC37).
 * null, undefined, '', 0, NaN, status='unverified'는 모두 제외된다.
 */
export function filterMappablePlaces(places = []) {
  if (!Array.isArray(places)) return [];
  return places.filter(p => isMappablePlace(p));
}

/**
 * 표시할 식당 목록의 유효 좌표 개수(0개 / 1개 / 다수)에 따른 지도 범위 조정 계획을 계산한다(Section 9, AC37).
 * - 유효 좌표 0개: 빈 LatLngBounds를 만들지 않고 선택 지역의 기본 중심·레벨을 유지한다.
 * - 유효 좌표 1개: 단일 장소 확대 레벨(SINGLE_PLACE_LEVEL)과 해당 좌표를 사용한다.
 * - 유효 좌표 2개 이상: 유효 좌표들로만 구성된 bounds 범위를 사용한다.
 */
export function computeFitBoundsPlan(places = [], regionMeta = null) {
  const mappable = filterMappablePlaces(places);
  const fallbackCenter = regionMeta?.center && isValidCoordinate(regionMeta.center.lat, regionMeta.center.lng)
    ? { lat: regionMeta.center.lat, lng: regionMeta.center.lng, level: regionMeta.center.zoomLevel || DEFAULT_LEVEL }
    : { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng, level: DEFAULT_LEVEL };

  if (mappable.length === 0) {
    return {
      mode: 'region_default',
      validCount: 0,
      center: { lat: fallbackCenter.lat, lng: fallbackCenter.lng },
      level: fallbackCenter.level,
      coordinates: []
    };
  }

  const coords = mappable.map(p => getPlaceCoords(p)).filter(Boolean);
  if (coords.length === 1) {
    return {
      mode: 'single',
      validCount: 1,
      center: { lat: coords[0].lat, lng: coords[0].lng },
      level: SINGLE_PLACE_LEVEL,
      coordinates: coords
    };
  }

  return {
    mode: 'bounds',
    validCount: coords.length,
    center: null,
    level: null,
    coordinates: coords
  };
}

/**
 * 카카오맵 길찾기 URL 생성 (mappablePlaces 검사를 동일하게 적용 - Section 9, AC37)
 */
export function buildKakaoRouteUrl(place) {
  const coords = getPlaceCoords(place);
  const name = String(place?.name || '').trim();
  const regionName = String(place?.city || place?.regionCode || '').trim();
  if (coords) {
    return `https://map.kakao.com/link/to/${encodeURIComponent(name)},${coords.lat},${coords.lng}`;
  }
  const query = [regionName, name, place?.branchName].filter(Boolean).join(' ');
  return `https://map.kakao.com/link/search/${encodeURIComponent(query)}`;
}

const normalizeCompact = s => String(s || '').replace(/\s+/g, '').toLowerCase();

/**
 * 시·군·구, 광역시 구, 특별자치도, 지점명, 외부 장소 ID를 모두 고려한 장소 검색 결과 대조(Section 2, AC05)
 * 기존 `city + '시'` 하드코딩 가정을 제거한다.
 */
export function matchKakaoSearchResult(place, candidates = [], regionMeta = null) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  // 1) 외부 카카오 장소 ID가 이미 등록되어 있으면 ID 일치 최우선
  const knownKakaoId = place?.mapLinks?.kakaoPlaceId;
  if (knownKakaoId) {
    const exactIdHit = candidates.find(d => String(d.id) === String(knownKakaoId));
    if (exactIdHit && isValidCoordinate(Number(exactIdHit.y), Number(exactIdHit.x))) {
      return {
        lat: Number(exactIdHit.y),
        lng: Number(exactIdHit.x),
        link: String(exactIdHit.place_url || '').replace(/^http:/, 'https:'),
        phone: exactIdHit.phone || null,
        address: exactIdHit.road_address_name || exactIdHit.address_name || null,
        matchedBy: 'kakao_place_id'
      };
    }
  }

  // 2) 시·군·구·특별자치 지역 별칭 토큰 구성 (city + '시' 가정 제거!)
  const regionTokens = new Set();
  if (regionMeta) {
    if (regionMeta.name) regionTokens.add(regionMeta.name);
    if (regionMeta.shortName) regionTokens.add(regionMeta.shortName);
    if (regionMeta.sidoName) regionTokens.add(regionMeta.sidoName);
    for (const alias of regionMeta.aliases || []) {
      regionTokens.add(alias);
    }
  }
  if (place?.city) regionTokens.add(place.city);

  const validCategoryCandidates = candidates.filter(d => {
    const addr = `${d.address_name || ''} ${d.road_address_name || ''}`;
    const regionMatched = regionTokens.size === 0 || Array.from(regionTokens).some(tok => addr.includes(tok));
    const catMatched = !d.category_group_code || d.category_group_code === 'FD6' || d.category_group_code === 'CE7';
    return regionMatched && catMatched;
  });

  const wantName = normalizeCompact(place?.name);
  const wantBranch = normalizeCompact(place?.branchName);

  // 지점명이 있는 경우 이름+지점명 일치 우선
  let hit = validCategoryCandidates.find(d => {
    const got = normalizeCompact(d.place_name);
    if (got === wantName) return true;
    if (wantBranch && got.includes(wantName) && got.includes(wantBranch)) return true;
    return false;
  });

  if (!hit && wantName.length > 2) {
    hit = validCategoryCandidates.find(d => {
      const got = normalizeCompact(d.place_name);
      if (wantBranch && !got.includes(wantBranch)) return false;
      return got.includes(wantName) || wantName.includes(got);
    });
  }

  if (!hit) return null;
  const lat = Number(hit.y);
  const lng = Number(hit.x);
  if (!isValidCoordinate(lat, lng)) return null;

  return {
    lat,
    lng,
    link: String(hit.place_url || '').replace(/^http:/, 'https:'),
    phone: hit.phone || null,
    address: hit.road_address_name || hit.address_name || null,
    matchedBy: 'region_and_name'
  };
}

/**
 * 지도 컨트롤러 (비차단 SDK 로드, 타임아웃·재시도, 중복 지도/리스너 방지, 지연 오버레이 생성)
 */
export class MapController {
  constructor(options = {}) {
    this.container = options.container || null;
    this.onSelectPlace = options.onSelectPlace || (() => {});
    this.onCloseOverlay = options.onCloseOverlay || (() => {});
    this.onUserMapMove = options.onUserMapMove || (() => {});
    this.createOverlayDom = options.createOverlayDom || (() => document.createElement('div'));
    this.sdkUrl = options.sdkUrl || KAKAO_SDK_URL;
    this.sdkTimeoutMs = options.sdkTimeoutMs || KAKAO_SDK_TIMEOUT_MS;

    this.map = null;
    this.clusterer = null;
    this.entries = new Map(); // stringId -> { place, marker, overlay, content }
    this.allMappable = []; // 지금 표시해야 할 식당 전체 (좌표 확인된 곳)
    this.shownMarkerKey = '';
    this.bubbleOverlays = [];
    this.viewRenderTimer = null;
    this.programmaticMoveUntil = 0;
    this.currentOverlay = null;
    this.referenceOverlay = null;
    this.markerImageCache = new Map();

    this.sdkState = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
    this.sdkPromise = null;
    this.mapClickListenerBound = false;
  }

  getBoundsRect() {
    if (!this.isReady() || !this.map.getBounds) return null;
    const bounds = this.map.getBounds();
    if (!bounds) return null;
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    if (!sw || !ne) return null;
    const swLat = sw.getLat();
    const swLng = sw.getLng();
    const neLat = ne.getLat();
    const neLng = ne.getLng();
    return {
      swLat,
      swLng,
      neLat,
      neLng,
      centerLat: (swLat + neLat) / 2,
      centerLng: (swLng + neLng) / 2
    };
  }

  markProgrammaticMove(ms = 650) {
    this.programmaticMoveUntil = Date.now() + ms;
  }

  isReady() {
    return Boolean(this.map && globalThis.kakao?.maps?.LatLng);
  }

  /**
   * 비차단 Kakao SDK 로더(타임아웃·재시도 지원, 중복 스크립트 및 중복 초기화 방지 - AC38)
   */
  loadSdk({ forceRetry = false } = {}) {
    if (globalThis.kakao?.maps?.LatLng) {
      this.sdkState = 'ready';
      return Promise.resolve({ ready: true });
    }

    if (this.sdkPromise && !forceRetry) {
      return this.sdkPromise;
    }

    this.sdkState = 'loading';
    this.sdkPromise = new Promise((resolve) => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!result.ready) {
          this.sdkState = 'error';
          this.sdkPromise = null;
        } else {
          this.sdkState = 'ready';
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({ ready: false, reason: 'TIMEOUT', message: '지도 SDK 응답 시간이 초과되었습니다.' });
      }, this.sdkTimeoutMs);

      const activateKakaoMaps = () => {
        if (globalThis.kakao?.maps?.LatLng) {
          finish({ ready: true });
          return;
        }
        if (globalThis.kakao?.maps?.load) {
          try {
            globalThis.kakao.maps.load(() => {
              finish({ ready: Boolean(globalThis.kakao?.maps?.LatLng) });
            });
          } catch (err) {
            finish({ ready: false, reason: 'LOAD_EXCEPTION', error: err });
          }
          return;
        }
        finish({ ready: false, reason: 'KAKAO_UNDEFINED' });
      };

      if (globalThis.kakao?.maps) {
        activateKakaoMaps();
        return;
      }

      if (typeof document === 'undefined') {
        finish({ ready: false, reason: 'NO_DOCUMENT' });
        return;
      }

      const existingScript = document.querySelector('script[data-ysk-kakao-sdk]');
      if (existingScript && forceRetry) {
        existingScript.remove();
      } else if (existingScript && !forceRetry) {
        existingScript.addEventListener('load', activateKakaoMaps, { once: true });
        existingScript.addEventListener('error', () => finish({ ready: false, reason: 'SCRIPT_ERROR' }), { once: true });
        return;
      }

      const script = document.createElement('script');
      script.type = 'text/javascript';
      script.async = true;
      script.dataset.yskKakaoSdk = '1';
      script.src = this.sdkUrl;
      script.addEventListener('load', activateKakaoMaps, { once: true });
      script.addEventListener('error', () => finish({ ready: false, reason: 'SCRIPT_ERROR' }), { once: true });
      document.head.appendChild(script);
    });

    return this.sdkPromise;
  }

  /**
   * 지도 인스턴스를 단 한 번만 생성하고, 재시도 시에도 중복 생성하지 않는다(AC38).
   */
  async initMap(container = this.container) {
    this.container = container;
    if (!this.container) return { ready: false, reason: 'NO_CONTAINER' };

    if (this.map && globalThis.kakao?.maps?.LatLng) {
      return { ready: true, map: this.map, reused: true };
    }

    const sdkRes = await this.loadSdk();
    if (!sdkRes.ready) {
      return sdkRes;
    }

    try {
      const errBox = this.container.querySelector('.map-error');
      if (errBox) errBox.remove();

      if (!this.map) {
        this.map = new kakao.maps.Map(this.container, {
          center: new kakao.maps.LatLng(DEFAULT_CENTER.lat, DEFAULT_CENTER.lng),
          level: DEFAULT_LEVEL
        });
      }

      if (!this.clusterer && kakao.maps.MarkerClusterer) {
        try {
          this.clusterer = new kakao.maps.MarkerClusterer({
            map: this.map,
            averageCenter: true,
            minLevel: CLUSTER_MIN_LEVEL
          });
        } catch {
          this.clusterer = null;
        }
      }

      if (!this.viewLimitBound) {
        this.installSouthKoreaViewLimit();
        this.viewLimitBound = true;
      }

      if (!this.viewListenerBound) {
        // 지도를 옮기거나 확대·축소한 뒤 화면 안 식당을 다시 그린다 (식당이 많을 때만 실제로 다시 그림)
        kakao.maps.event.addListener(this.map, 'idle', () => this.scheduleViewRender());
        const notifyUserMove = () => {
          if (Date.now() < this.programmaticMoveUntil) return;
          const rect = this.getBoundsRect();
          if (rect) this.onUserMapMove(rect);
        };
        kakao.maps.event.addListener(this.map, 'dragend', notifyUserMove);
        kakao.maps.event.addListener(this.map, 'zoom_changed', notifyUserMove);
        this.viewListenerBound = true;
      }

      if (!this.mapClickListenerBound) {
        kakao.maps.event.addListener(this.map, 'click', () => {
          this.closeOverlay();
          this.onCloseOverlay();
        });
        this.mapClickListenerBound = true;
      }

      return { ready: true, map: this.map, reused: false };
    } catch (err) {
      this.sdkState = 'error';
      return { ready: false, reason: 'MAP_INIT_EXCEPTION', error: err };
    }
  }

  getMarkerImage(regionOrCity) {
    const color = REGION_COLORS[regionOrCity] || DEFAULT_MARKER_COLOR;
    if (!this.markerImageCache.has(color)) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="42" viewBox="0 0 30 42"><path d="M15 1C7.3 1 1 7.2 1 14.9 1 25.3 15 41 15 41s14-15.7 14-26.1C29 7.2 22.7 1 15 1z" fill="${color}" stroke="white" stroke-width="2"/><circle cx="15" cy="15" r="5.5" fill="white"/></svg>`;
      const img = new kakao.maps.MarkerImage(
        'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
        new kakao.maps.Size(30, 42),
        { offset: new kakao.maps.Point(15, 42) }
      );
      this.markerImageCache.set(color, img);
    }
    return this.markerImageCache.get(color);
  }

  /**
   * 현재 표시 대상 장소의 마커를 동기화한다.
   * - mappablePlaces 검증을 통과한 장소만 마커를 생성하며, 상세 오버레이 DOM은 선택 시 지연 생성한다(Section 9).
   */
  syncMarkers(places = []) {
    if (!this.isReady()) return { markerCount: 0 };

    const mappable = filterMappablePlaces(places);
    // 식당이 수천 곳이라 지도 표시를 다시 그리는 데 시간이 걸리므로, 보여 줄 식당이 그대로면 건너뛴다
    const markerKey = mappable.map(p => String(p.id)).join('|');
    if (markerKey === this.lastMarkerKey) return { markerCount: this.lastMarkerCount, skipped: true };

    this.allMappable = mappable;
    this.lastMarkerKey = markerKey;
    this.lastMarkerCount = mappable.length;
    this.renderView();
    return { markerCount: mappable.length };
  }

  scheduleViewRender() {
    if (this.allMappable.length <= MARKER_DIRECT_LIMIT) return;
    clearTimeout(this.viewRenderTimer);
    this.viewRenderTimer = setTimeout(() => this.renderView(), 120);
  }

  /** 식당 수와 지도 확대 수준에 맞춰 마커 또는 개수 말풍선을 그린다 */
  renderView() {
    if (!this.isReady()) return;
    const all = this.allMappable;
    if (all.length <= MARKER_DIRECT_LIMIT) {
      this.clearBubbles();
      this.showMarkers(all);
      return;
    }
    const bounds = this.map.getBounds?.();
    const level = this.map.getLevel();
    if (bounds && level <= DETAIL_MARKER_LEVEL) {
      const sw = bounds.getSouthWest();
      const ne = bounds.getNorthEast();
      // 화면보다 조금 넓게 잡아 지도를 살짝 옮겨도 마커가 바로 보이게 한다
      const padLat = (ne.getLat() - sw.getLat()) * 0.2;
      const padLng = (ne.getLng() - sw.getLng()) * 0.2;
      const inView = all.filter(p => {
        const c = getPlaceCoords(p);
        return c && c.lat >= sw.getLat() - padLat && c.lat <= ne.getLat() + padLat && c.lng >= sw.getLng() - padLng && c.lng <= ne.getLng() + padLng;
      });
      if (inView.length <= MARKER_DIRECT_LIMIT * 2) {
        this.clearBubbles();
        this.showMarkers(inView);
        return;
      }
    }
    this.showMarkers([]);
    this.showBubbles(all, bounds);
  }

  /** 주어진 식당만 마커로 보여 준다 (이미 만든 마커는 다시 쓴다) */
  showMarkers(list) {
    const key = list.map(p => String(p.id)).join('|');
    if (key === this.shownMarkerKey) return;
    this.shownMarkerKey = key;

    if (this.clusterer) {
      this.clusterer.clear();
    } else {
      for (const entry of this.entries.values()) entry.marker.setMap(null);
    }

    const activeMarkers = [];
    for (const place of list) {
      const strId = String(place.id);
      const coords = getPlaceCoords(place);
      if (!coords) continue;

      let entry = this.entries.get(strId);
      if (!entry) {
        const position = new kakao.maps.LatLng(coords.lat, coords.lng);
        const marker = new kakao.maps.Marker({
          position,
          title: place.name,
          image: this.getMarkerImage(place.regionCode || place.city)
        });
        kakao.maps.event.addListener(marker, 'click', () => {
          this.onSelectPlace(strId, false);
        });
        entry = { place, marker, overlay: null, content: null, position };
        this.entries.set(strId, entry);
      } else {
        entry.place = place;
      }
      activeMarkers.push(entry.marker);
    }

    if (this.clusterer) {
      // 다 넣은 뒤 한 번만 다시 그린다
      this.clusterer.addMarkers(activeMarkers, true);
      this.clusterer.redraw();
    } else {
      activeMarkers.forEach(m => m.setMap(this.map));
    }
  }

  clearBubbles() {
    for (const ov of this.bubbleOverlays) ov.setMap(null);
    this.bubbleOverlays = [];
  }

  /** 넓게 볼 때: 화면을 칸으로 나눠 칸마다 식당 수 말풍선을 하나씩 그린다 (누르면 그 칸으로 확대) */
  showBubbles(all, bounds) {
    this.clearBubbles();
    if (!bounds) return;
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    const widthPx = this.container?.clientWidth || 400;
    const cell = Math.max((ne.getLng() - sw.getLng()) / Math.max(1, widthPx / BUBBLE_CELL_PX), 0.002);
    // 화면(과 그 둘레 한 칸) 안의 식당만 센다 (화면 밖 말풍선은 만들지 않는다)
    const minLat = sw.getLat() - cell;
    const maxLat = ne.getLat() + cell;
    const minLng = sw.getLng() - cell;
    const maxLng = ne.getLng() + cell;
    const cells = new Map();
    for (const p of all) {
      const c = getPlaceCoords(p);
      if (!c || c.lat < minLat || c.lat > maxLat || c.lng < minLng || c.lng > maxLng) continue;
      const key = `${Math.floor(c.lat / cell)}:${Math.floor(c.lng / cell)}`;
      let g = cells.get(key);
      if (!g) {
        g = { n: 0, lat: 0, lng: 0, s: 90, w: 180, nn: -90, e: -180, pts: [] };
        cells.set(key, g);
      }
      g.pts.push(c);
      g.n += 1;
      g.lat += c.lat;
      g.lng += c.lng;
      g.s = Math.min(g.s, c.lat);
      g.nn = Math.max(g.nn, c.lat);
      g.w = Math.min(g.w, c.lng);
      g.e = Math.max(g.e, c.lng);
    }
    // 평균 위치가 바다 위에 찍히지 않도록, 평균에 가장 가까운 실제 식당 위치에 말풍선을 놓는다
    const groups = [...cells.values()].map(g => {
      const avgLat = g.lat / g.n;
      const avgLng = g.lng / g.n;
      let anchor = g.pts[0];
      let best = Infinity;
      for (const pt of g.pts) {
        const d = (pt.lat - avgLat) ** 2 + (pt.lng - avgLng) ** 2;
        if (d < best) {
          best = d;
          anchor = pt;
        }
      }
      return { ...g, anchor };
    }).sort((a, b) => b.n - a.n);
    // 서로 너무 가까운 말풍선은 큰 쪽으로 합친다 (겹쳐 보이지 않게)
    const kept = [];
    const minDist = cell * 0.9;
    for (const g of groups) {
      const near = kept.find(k => Math.abs(k.anchor.lat - g.anchor.lat) < minDist && Math.abs(k.anchor.lng - g.anchor.lng) < minDist);
      if (near) {
        near.n += g.n;
        near.s = Math.min(near.s, g.s);
        near.nn = Math.max(near.nn, g.nn);
        near.w = Math.min(near.w, g.w);
        near.e = Math.max(near.e, g.e);
      } else {
        kept.push(g);
      }
    }
    for (const g of kept) {
      const anchor = g.anchor;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'map-bubble';
      const size = g.n >= 1000 ? 'xl' : g.n >= 200 ? 'lg' : g.n >= 30 ? 'md' : 'sm';
      el.classList.add(`map-bubble-${size}`);
      el.textContent = g.n.toLocaleString();
      el.setAttribute('aria-label', `식당 ${g.n}곳, 눌러서 확대`);
      el.addEventListener('click', ev => {
        ev.stopPropagation();
        const b = new kakao.maps.LatLngBounds(new kakao.maps.LatLng(g.s, g.w), new kakao.maps.LatLng(g.nn, g.e));
        if (g.nn - g.s < 0.005 && g.e - g.w < 0.005) {
          this.map.setLevel(Math.min(this.map.getLevel() - 3, DETAIL_MARKER_LEVEL), { anchor: new kakao.maps.LatLng(anchor.lat, anchor.lng) });
        } else {
          this.map.setBounds(b, 40, 40, 40, 40);
        }
      });
      const ov = new kakao.maps.CustomOverlay({
        content: el,
        position: new kakao.maps.LatLng(anchor.lat, anchor.lng),
        clickable: true,
        zIndex: 2
      });
      ov.setMap(this.map);
      this.bubbleOverlays.push(ov);
    }
  }

  /**
   * 유효 좌표 개수(0개 / 1개 / 다수)에 맞춰 안전하게 지도 범위를 조정한다(AC37).
   */
  fitToPlaces(places = [], regionMeta = null) {
    if (!this.isReady()) return { applied: false };
    this.markProgrammaticMove(750);
    const plan = computeFitBoundsPlan(places, regionMeta);

    if (plan.mode === 'region_default' || plan.mode === 'single') {
      this.map.setLevel(plan.level);
      this.map.setCenter(new kakao.maps.LatLng(plan.center.lat, plan.center.lng));
      return { applied: true, mode: plan.mode, validCount: plan.validCount };
    }

    const bounds = new kakao.maps.LatLngBounds();
    for (const c of plan.coordinates) {
      bounds.extend(new kakao.maps.LatLng(c.lat, c.lng));
    }
    // 휴대폰에서 지도가 작게 보일 때는 여백도 줄여야 범위가 제대로 맞춰진다
    const h = this.container?.clientHeight || 0;
    if (h > 0 && h < 320) {
      const pad = Math.max(8, Math.round(h * 0.1));
      this.map.setBounds(bounds, pad + 8, 16, pad, 16);
    } else {
      this.map.setBounds(bounds, 60, 40, 40, 40);
    }
    return { applied: true, mode: 'bounds', validCount: plan.validCount };
  }

  /**
   * 선택된 식당(문자열 영구 ID)의 오버레이를 지연 생성하여 지도에 표시한다(AC35, AC37).
   */
  focusPlaceById(placeId, placeObj = null, smooth = true) {
    const strId = String(placeId || '');
    if (!this.isReady()) return { focused: false, reason: 'MAP_NOT_READY' };

    let entry = this.entries.get(strId);
    if (!entry && placeObj && isMappablePlace(placeObj)) {
      const coords = getPlaceCoords(placeObj);
      if (coords) {
        const position = new kakao.maps.LatLng(coords.lat, coords.lng);
        const marker = new kakao.maps.Marker({
          position,
          title: placeObj.name,
          image: this.getMarkerImage(placeObj.regionCode || placeObj.city)
        });
        kakao.maps.event.addListener(marker, 'click', () => {
          this.onSelectPlace(strId, false);
        });
        entry = { place: placeObj, marker, overlay: null, content: null, position };
        this.entries.set(strId, entry);
        if (this.clusterer?.addMarker) {
          this.clusterer.addMarker(marker);
        } else {
          marker.setMap(this.map);
        }
      }
    }

    if (!entry || !isMappablePlace(entry.place)) {
      this.closeOverlay();
      return { focused: false, reason: 'PLACE_NOT_MAPPABLE' };
    }

    if (this.currentOverlay) {
      this.currentOverlay.setMap(null);
      this.currentOverlay = null;
    }

    // 선택 시 상세 오버레이 DOM 지연 생성
    entry.content = this.createOverlayDom(entry.place, () => this.closeOverlay());
    entry.overlay = new kakao.maps.CustomOverlay({
      content: entry.content,
      position: entry.position,
      clickable: true,
      zIndex: 3
    });

    entry.overlay.setMap(this.map);
    this.currentOverlay = entry.overlay;
    this.markProgrammaticMove(750);

    if (this.map.getLevel() > SINGLE_PLACE_LEVEL) {
      this.map.setLevel(SINGLE_PLACE_LEVEL);
    }
    const target = this.centerForOverlay(entry);
    if (smooth && this.map.panTo) {
      this.map.panTo(target);
    } else {
      this.map.setCenter(target);
    }

    return { focused: true, id: strId };
  }

  /** 말풍선이 지도 위쪽에서 잘리지 않도록, 필요한 만큼 핀을 화면 아래로 내린 중심점 */
  centerForOverlay(entry) {
    const mapH = this.map.getNode?.().clientHeight || 0;
    const need = (entry.content?.offsetHeight || 0) + 40 + 12; // 말풍선 + 핀 높이 + 여백
    const shift = Math.min(need - mapH / 2, mapH / 2 - 16);
    if (!mapH || shift <= 0) return entry.position;
    const proj = this.map.getProjection();
    const pt = proj.containerPointFromCoords(entry.position);
    return proj.coordsFromContainerPoint(new kakao.maps.Point(pt.x, pt.y - shift));
  }

  closeOverlay() {
    if (this.currentOverlay) {
      this.currentOverlay.setMap(null);
      this.currentOverlay = null;
    }
  }

  /**
   * 기준점(현재 위치 / 체험처 / 경기장 / 숙소) 마커 표시(FR04)
   */
  setReferencePointMarker(refPoint) {
    if (!this.isReady()) return;
    if (this.referenceOverlay) {
      this.referenceOverlay.setMap(null);
      this.referenceOverlay = null;
    }
    if (!refPoint || !isValidCoordinate(refPoint.lat, refPoint.lng)) return;

    const pos = new kakao.maps.LatLng(refPoint.lat, refPoint.lng);
    const dot = document.createElement('div');
    dot.className = 'my-pos';
    dot.title = refPoint.label || '기준점';
    this.referenceOverlay = new kakao.maps.CustomOverlay({
      content: dot,
      position: pos,
      zIndex: 2
    });
    this.referenceOverlay.setMap(this.map);
  }

  relayout() {
    if (this.isReady() && this.map.relayout) {
      this.map.relayout();
      this.applySouthKoreaViewLimit();
    }
  }

  /**
   * 남한만 보이도록 지도 축소 한계와 이동 범위를 건다.
   * - 축소: 지금 지도 크기에서 남한 전체가 한 화면에 들어오는 단계까지만 허용 (그 이상 축소하면 중국·일본·북한이 넓게 보임)
   * - 이동: 화면 중심이 남한 범위를 벗어나지 않게 되돌림 (남한보다 화면이 넓은 방향은 남한 가운데에 고정)
   */
  installSouthKoreaViewLimit() {
    const clamp = () => this.clampCenterToSouthKorea();
    kakao.maps.event.addListener(this.map, 'dragend', clamp);
    kakao.maps.event.addListener(this.map, 'zoom_changed', clamp);
    kakao.maps.event.addListener(this.map, 'idle', clamp);
    this.applySouthKoreaViewLimit();

    // 남한 바깥 땅을 흐리게 덮는다 (큰 사각형에 남한 모양 구멍). 식당 표시·지도 클릭은 그대로 동작한다
    if (kakao.maps.Polygon) {
      try {
        const outer = [[50, 110], [50, 150], [25, 150], [25, 110]].map(([lat, lng]) => new kakao.maps.LatLng(lat, lng));
        const hole = SOUTH_KOREA_MASK_HOLE.map(([lat, lng]) => new kakao.maps.LatLng(lat, lng));
        this.outsideMask = new kakao.maps.Polygon({
          map: this.map,
          path: [outer, hole],
          strokeWeight: 0,
          fillColor: '#eef2f6',
          fillOpacity: 0.88,
          zIndex: 0
        });
      } catch {
        this.outsideMask = null;
      }
    }
  }

  applySouthKoreaViewLimit() {
    if (!this.map || typeof this.map.getBounds !== 'function') return;
    const view = this.map.getBounds();
    if (!view) return;
    const B = SOUTH_KOREA_VIEW_BOUNDS;
    const latSpan = view.getNorthEast().getLat() - view.getSouthWest().getLat();
    const lngSpan = view.getNorthEast().getLng() - view.getSouthWest().getLng();
    if (!(latSpan > 0) || !(lngSpan > 0)) return; // 지도가 아직 화면에 펼쳐지지 않음
    // 한 단계 축소할 때마다 보이는 범위가 2배가 되므로, 남한 전체가 처음으로 다 들어오는 단계를 계산한다
    const level = this.map.getLevel();
    const need = Math.max((B.ne.lat - B.sw.lat) / latSpan, (B.ne.lng - B.sw.lng) / lngSpan);
    const maxLevel = Math.max(6, Math.min(14, level + Math.ceil(Math.log2(need) - 0.05)));
    if (typeof this.map.setMaxLevel === 'function') this.map.setMaxLevel(maxLevel);
    if (level > maxLevel) this.map.setLevel(maxLevel);
    this.clampCenterToSouthKorea();
  }

  clampCenterToSouthKorea() {
    if (!this.map || this.clampingView) return;
    const view = this.map.getBounds();
    if (!view) return;
    const B = SOUTH_KOREA_VIEW_BOUNDS;
    const sw = view.getSouthWest(), ne = view.getNorthEast();
    const halfLat = (ne.getLat() - sw.getLat()) / 2, halfLng = (ne.getLng() - sw.getLng()) / 2;
    const c = this.map.getCenter();
    // 화면이 남한보다 좁은 방향: 화면 가장자리가 남한 밖으로 나가지 않게 / 넓은 방향: 남한 가운데에 맞춤
    const fitAxis = (v, half, lo, hi) => (hi - lo <= half * 2 ? (lo + hi) / 2 : Math.min(Math.max(v, lo + half), hi - half));
    const lat = fitAxis(c.getLat(), halfLat, B.sw.lat, B.ne.lat);
    const lng = fitAxis(c.getLng(), halfLng, B.sw.lng, B.ne.lng);
    if (Math.abs(lat - c.getLat()) > 1e-6 || Math.abs(lng - c.getLng()) > 1e-6) {
      this.clampingView = true;
      this.map.setCenter(new kakao.maps.LatLng(lat, lng));
      this.clampingView = false;
    }
  }
}
