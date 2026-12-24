// 앱 초기화(1회 실행 보장), 단일 라우터·popstate 연결, 모드·지역·단체 조건·비교·내 행사·제보·운영 도구 UI 통합, 대기 서비스 워커 협업(AC41)
import {
  APP_BASE,
  APP_MODES,
  APP_VERSION,
  EVENT_PRESETS,
  MAX_COMPARE_COUNT,
  PAGE_SIZE,
  REGION_COLORS,
  NEARBY_GROUP_PREFIX,
  REGION_GROUPS,
  registerNearbyRegionGroup,
  resolveAppUrl
} from './config.js';
import {
  csvToPlaces,
  isMappablePlace,
  isValidCoordinate,
  validateBackupEnvelope,
  validateRegionDataset
} from './data/normalize.js';
import { DatasetRepository } from './data/repository.js';
import { calculateDinersSummary } from './domain/budget.js';
import { addDaysToKoreaDateStr, buildPlannedMealWindow, formatHoursSummary, getKoreaDateTimeParts, getOpenStatus } from './domain/hours.js';
import { evaluateMealPlanCost } from './domain/budget.js';
import {
  copyMealPlanToDate,
  evaluateMealPlanStatus,
  evaluateMealWaves,
  generateRestaurantInquiryText
} from './domain/schedule.js';
import {
  buildSearchSuggestions,
  filterAndClassifyRestaurants,
  warmRestaurantEvaluations,
  getCategoriesForMode,
  matchVenueFromQuery,
  isSuitableForMode
} from './domain/search.js';
import {
  PersonalStorageManager,
  buildShareEnvelope,
  detectPublicDataChangesAgainstSnapshot,
  loadAndMigrateUiState,
  migrateLegacyGeoCache,
  saveUiState
} from './storage.js';
import { MapController } from './ui/map.js';
import {
  computePaginatedSlice,
  createConfirmedFacilityBadges,
  createGroupMatchBadge,
  createKidFriendlyBadge,
  createMapOverlayDom,
  createOpenStatusBadge,
  createPlaceActionButtons,
  getRegionColor,
  renderCandidateComparisonContent,
  renderPlaceDetailContent
} from './ui/list.js';
import {
  addCandidateToMealPlan,
  buildTeacherPrintViewDom,
  createNewPersonalEvent,
  recordCandidateQuote,
  recordMealConfirmation,
  updateMealPlanBasics,
  selectMealPlanCandidate,
  verifyOfflineReadiness
} from './ui/event.js';
import {
  buildMessengerVoteText,
  buildOfficialDocDraftText,
  buildPublicQrSvg,
  buildPublicShareUrl,
  buildVerifiedReportDraft,
  buildRestaurantReportIssueUrl,
  buildCandidateCsv,
  buildCandidateExportRows,
  buildCandidateInquiryText,
  parseRouteFromUrl
} from './ui/share.js';

let appInitialized = false;

// 식사 버튼(아침·점심·저녁)이 넣는 시간
const MEAL_TIMES = { breakfast: ['07:00', '09:00'], lunch: ['11:30', '13:30'], dinner: ['17:30', '19:30'] };

export class YskFoodApp {
  constructor() {
    this.repository = new DatasetRepository({ appBase: APP_BASE });
    this.storageManager = new PersonalStorageManager();

    this.state = {
      mode: 'general', // 'general' | 'school' | 'athlete'
      presetId: '',
      regionCode: 'nationwide',
      category: 'all',
      query: '',
      favOnly: false,
      openOnly: false,
      includeNeedsCheck: true,
      sortBy: 'default',
      selectedId: null, // 항상 문자열 영구 ID 또는 null
      compareIds: [],   // 최대 3개 문자열 영구 ID
      visibleLimit: PAGE_SIZE,
      referencePoint: null, // { lat, lng, label, type }
      mapBounds: null,      // { swLat, swLng, neLat, neLng } 현재 지도 영역 내 재검색(#6)
      groupCriteria: {
        studentCount: '',
        staffCount: '',
        otherCount: '',
        budgetPerPersonKRW: '',
        busCount: '',
        busParkingRequired: false,
        seatingPolicy: 'simultaneous_required',
        visitDate: '',
        startTime: '',
        endTime: '',
        endNextDay: false,
        privateRoomRequired: false,
        earlyBreakfastRequired: false,
        lunchboxRequired: false,
        groupSeatRequired: false,
        parkingRequired: false,
        reservationRequired: false
      },
      hasUnsavedEventEdits: false
    };

    this.uiState = loadAndMigrateUiState(null).state;
    this.favoriteIds = new Set(this.uiState.favoriteIds || []);

    this.currentRestaurants = [];
    this.currentVenues = [];
    this.currentVisitRecords = [];
    this.currentSources = [];
    this.lastFilterResult = null;
    this.personalEvents = [];
    this.activeEventId = null;

    this.panelMode = 'half';
    this.mobileQuery = window.matchMedia('(max-width: 767px)');
    this.searchDebounceTimer = null;
    this.lastFocusedElement = null;
    this.waitingServiceWorker = null;
    this.userDismissedHome = false;
    this.loadingProgress = null;
    this.pendingMapBounds = null;
    this.compareCache = new Map();
    this.recentQueries = this.loadRecentQueries();
    this.modalHistoryActive = false; // 뒤로가기로 닫을 수 있는 창 이력이 있는지
    this.ignoreNextPop = false;      // 창을 직접 닫아 생긴 popstate는 건너뛴다
    this.routing = false;            // 주소를 해석하는 중에는 주소를 다시 쓰지 않는다
    this.criteriaRestored = false;
    this.lastSavedCriteria = '';

    this.mapController = new MapController({
      onSelectPlace: (placeId, fromList) => this.selectPlace(placeId, fromList),
      onCloseOverlay: () => this.clearSelection(),
      onUserMapMove: rect => this.handleUserMapMove(rect),
      createOverlayDom: (place, onClose) =>
        createMapOverlayDom(place, onClose, this.getPlaceActionHandlers(), {
          favoriteIds: this.favoriteIds,
          compareIds: this.state.compareIds,
          compact: Boolean(this.mobileQuery?.matches)
        })
    });
  }

  // ---- 단체 조건 저장·주소 반영 ----

  /** 이 기기에 저장해 둔 단체 조건을 한 번만 되살린다 (학교·선수단 모드에서만) */
  restoreGroupCriteria() {
    if (this.criteriaRestored || this.state.mode === 'general') return;
    this.criteriaRestored = true;
    try {
      const saved = JSON.parse(localStorage.getItem('ysk-group-criteria') || 'null');
      if (!saved || typeof saved !== 'object') return;
      const gc = this.state.groupCriteria;
      for (const key of Object.keys(gc)) {
        if (typeof saved[key] === typeof gc[key]) gc[key] = saved[key];
      }
      // 지난 방문일은 되살리지 않는다
      const today = getKoreaDateTimeParts(new Date())?.dateStr || '';
      if (gc.visitDate && gc.visitDate < today) Object.assign(gc, { visitDate: '', startTime: '', endTime: '' });
      this.syncGroupCriteriaInputs();
    } catch {
      // 저장소를 쓸 수 없으면 빈 조건으로 시작
    }
  }

  saveGroupCriteria() {
    if (this.state.mode === 'general' || !this.criteriaRestored) return;
    const json = JSON.stringify(this.state.groupCriteria);
    if (json === this.lastSavedCriteria) return;
    this.lastSavedCriteria = json;
    try {
      localStorage.setItem('ysk-group-criteria', json);
    } catch {
      // 저장소 제한 시 이번 방문 동안만 유지
    }
  }

  /** 조건 값을 입력 칸과 식사·필요 버튼에 맞춘다 */
  syncGroupCriteriaInputs() {
    const gc = this.state.groupCriteria;
    const fields = {
      'gc-students': gc.studentCount, 'gc-staff': gc.staffCount, 'gc-budget': gc.budgetPerPersonKRW, 'gc-buses': gc.busCount,
      'gc-visit-date': gc.visitDate, 'gc-start-time': gc.startTime, 'gc-end-time': gc.endTime
    };
    for (const [id, value] of Object.entries(fields)) {
      const input = document.getElementById(id);
      if (input) {
        input.value = value || '';
        input.dispatchEvent(new Event('ysk-sync'));
      }
    }
    document.querySelectorAll('.gc-chip[data-meal]').forEach(chip => {
      const [start, end] = MEAL_TIMES[chip.dataset.meal] || [];
      chip.setAttribute('aria-pressed', String(Boolean(gc.startTime) && gc.startTime === start && gc.endTime === end));
    });
    document.querySelectorAll('.gc-chip[data-need]').forEach(chip => chip.setAttribute('aria-pressed', String(Boolean(gc[chip.dataset.need]))));
  }

  /** 지금 지역·모드·검색어·종류를 담은 지도 주소 (새로고침하거나 복사해 보내도 같은 화면이 열리게) */
  buildMapUrl() {
    const res = buildPublicShareUrl({
      mode: this.state.mode,
      q: this.state.query,
      category: this.state.category,
      open: this.state.openOnly
    });
    if (!res.valid) return null;
    const url = new URL(res.url);
    url.searchParams.set('region', this.state.regionCode || 'nationwide');
    return url.href;
  }

  syncUrlFromState() {
    const homeEl = document.getElementById('home');
    if (this.routing || this.modalHistoryActive || (homeEl && !homeEl.hidden)) return;
    if (this.state.selectedId && history.state?.yskView === 'detail') return;
    const url = this.buildMapUrl();
    if (!url || url === window.location.href) return;
    try {
      history.replaceState({ yskView: 'map' }, '', url);
    } catch {
      // 짧은 시간에 너무 자주 바꾸면 막는 브라우저가 있다 (다음 변경 때 다시 반영)
    }
  }

  loadRecentQueries() {
    try {
      const raw = localStorage.getItem('ysk-recent-searches');
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(s => typeof s === 'string' && s.trim()).slice(0, 5) : [];
    } catch {
      return [];
    }
  }

  saveRecentQuery(q) {
    const clean = String(q || '').trim();
    if (clean.length < 2) return;
    this.recentQueries = [clean, ...this.recentQueries.filter(item => item !== clean)].slice(0, 5);
    try {
      localStorage.setItem('ysk-recent-searches', JSON.stringify(this.recentQueries));
    } catch {
      // 저장소 제한 시 무시
    }
  }

  handleUserMapMove(rect) {
    this.pendingMapBounds = rect;
    const btn = document.getElementById('map-search-bounds-btn');
    if (btn && this.currentRestaurants.length > 0) {
      btn.hidden = false;
    }
  }

  clearMapBoundsFilter() {
    this.state.mapBounds = null;
    this.pendingMapBounds = null;
    const btn = document.getElementById('map-search-bounds-btn');
    if (btn) btn.hidden = true;
  }

  async init() {
    if (appInitialized) return;
    appInitialized = true;

    this.bindStaticDomEvents();
    this.setupMinuteOpenBadgeRefresh();
    this.registerServiceWorkerWithVersionGuard();

    // 1) 개인 행사 로드 (지도 SDK와 완전 독립)
    try {
      this.personalEvents = await this.storageManager.listEvents();
      if (this.personalEvents.length > 0) {
        this.activeEventId = this.personalEvents[0].id;
      }
      this.updatePersonalEventHeaderBadge();
    } catch {
      this.personalEvents = [];
    }

    // 2) 공용 코어 색인 로드 및 구형 즐겨찾기·위치 캐시 1회 이전
    const coreRes = await this.repository.loadCoreBundle();
    if (coreRes.bundle?.legacyAliases) {
      const migRes = loadAndMigrateUiState(coreRes.bundle.legacyAliases);
      this.uiState = migRes.state;
      this.favoriteIds = new Set(this.uiState.favoriteIds || []);
      migrateLegacyGeoCache(coreRes.bundle.legacyAliases);
    }

    this.renderRegionSelector();
    this.renderLegend();

    // 3) 초기 URL 라우팅 해석 및 지역 데이터 로드 (지도 SDK 완료를 기다리지 않고 목록 먼저 표시!)
    await this.applyRouteFromLocation({ isInitialLoad: true, fromPopstate: false });

    // 4) 비동기 지도 SDK 초기화 (지연되거나 실패해도 목록·검색·행사 기능은 계속 동작 - AC06, AC38)
    this.initMapAsync();
  }

  async initMapAsync(forceRetry = false) {
    const mapContainer = document.getElementById('map');
    if (!mapContainer) return;

    if (forceRetry) {
      this.mapController.loadSdk({ forceRetry: true });
    }

    const res = await this.mapController.initMap(mapContainer);
    if (!res.ready) {
      this.renderMapErrorState(mapContainer);
      return;
    }

    const locateBtn = document.getElementById('locate-btn');
    const legendEl = document.getElementById('legend');
    if (locateBtn) locateBtn.hidden = false;
    if (legendEl) legendEl.hidden = false;

    if (this.lastFilterResult) {
      this.mapController.syncMarkers(this.lastFilterResult.combinedList);
      const regMeta = this.repository.getRegionMeta(this.state.regionCode);
      this.mapController.fitToPlaces(this.lastFilterResult.combinedList, regMeta);
      if (this.state.selectedId) {
        const selectedPlace = this.currentRestaurants.find(p => String(p.id) === String(this.state.selectedId));
        this.mapController.focusPlaceById(this.state.selectedId, selectedPlace, false);
      }
    }
  }

  renderMapErrorState(container) {
    const locateBtn = document.getElementById('locate-btn');
    const legendEl = document.getElementById('legend');
    if (locateBtn) locateBtn.hidden = true;
    if (legendEl) legendEl.hidden = true;

    container.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'map-error';
    box.setAttribute('role', 'alert');

    const title = document.createElement('strong');
    title.textContent = '지도를 불러오지 못했어요 😢';
    const desc = document.createElement('span');
    desc.textContent = '인터넷 연결이나 도메인 설정을 확인해 주세요. 지도가 없어도 왼쪽 목록 검색·전화·즐겨찾기·후보 비교·내 행사 관리는 모두 정상 이용할 수 있어요.';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.textContent = '지도 다시 시도';
    retryBtn.addEventListener('click', () => this.initMapAsync(true));

    box.append(title, desc, retryBtn);
    container.appendChild(box);
  }

  getPlaceActionHandlers() {
    return {
      onToggleFavorite: place => this.toggleFavorite(place),
      onToggleCompare: place => this.toggleCompareCandidate(place),
      onAddToEvent: place => this.handleAddPlaceToActiveEvent(place),
      onOpenDetailModal: place => this.openPlaceDetailModal(place),
      onSharePlace: place => this.shareSinglePlace(place)
    };
  }

  /**
   * URL 라우터 적용 (초기 진입 & popstate 공통 호출 - Section 9, AC36)
   */
  async applyRouteFromLocation(options = {}) {
    const token = (this.routeToken = (this.routeToken || 0) + 1);
    this.routing = true;
    try {
      await this.applyRoute(options);
    } finally {
      if (token === this.routeToken) this.routing = false;
    }
  }

  async applyRoute({ isInitialLoad = false, fromPopstate = false } = {}) {
    const route = parseRouteFromUrl(window.location.href);
    const homeEl = document.getElementById('home');
    if (fromPopstate && route.showHome) {
      this.userDismissedHome = false;
    }

    // 필터 복원
    if (route.filters) {
      this.state.mode = route.filters.mode || 'general';
      this.state.regionCode = route.filters.region || 'nationwide';
      this.state.category = route.filters.category || 'all';
      this.state.query = route.filters.q || '';
      this.state.favOnly = Boolean(route.filters.fav);
      this.state.openOnly = Boolean(route.filters.open);
      this.syncFilterControlsFromState();
      this.restoreGroupCriteria();
    }

    // 1) 모호한 링크(restaurantId와 restaurantIds가 동시에 있는 경우 - FR01)
    if (route.status === 'ambiguous_link') {
      if (homeEl) homeEl.hidden = true;
      const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
      if (loadRes?.stale) return;
      this.applyFilters(false);
      this.showBannerAlert(route.message, 'warn');
      return;
    }

    // 2) 단일 식당 영구 ID 링크 (?restaurantId=...)
    if (route.view === 'detail' && route.restaurantId) {
      if (homeEl) homeEl.hidden = true;
      const res = await this.repository.resolveRestaurantById(route.restaurantId);

      if (res.status === 'found' && res.restaurant) {
        if (this.state.regionCode !== 'all' && this.state.regionCode !== 'nationwide' && this.state.regionCode !== res.regionCode) {
          this.state.regionCode = res.regionCode;
        }
        const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
        if (loadRes?.stale) return;
        this.applyFilters(false);
        this.selectPlace(res.restaurant.id, true, { skipHistoryPush: true });

        if (isInitialLoad || route.ignoredLegacyPlace) {
          const cleanShare = buildPublicShareUrl({
            restaurantId: res.restaurant.id,
            region: this.state.regionCode,
            mode: this.state.mode
          });
          if (cleanShare.valid) {
            // 공유 링크로 바로 열었을 때도 뒤로가기가 사이트를 나가지 않고 상세 창부터 닫게 지도 이력을 먼저 둔다
            const mapUrl = this.buildMapUrl();
            if (!history.state?.modalEntry && mapUrl) {
              history.replaceState({ yskView: 'map' }, '', mapUrl);
              history.pushState({ yskView: 'detail', restaurantId: res.restaurant.id, modalEntry: true }, '', cleanShare.url);
            } else {
              history.replaceState({ yskView: 'detail', restaurantId: res.restaurant.id, modalEntry: true }, '', cleanShare.url);
            }
          }
        }
        // 뒤로·앞으로 가기로 온 경우에는 상세 창을 열었던 이력일 때만 창을 연다
        if (!fromPopstate || history.state?.modalEntry) this.openPlaceDetailModal(res.restaurant, { historyReady: Boolean(history.state?.modalEntry) });
        return;
      }

      // ID 미등록 / 공개자료 제거 / 색인 실패 / 지역 실패 / 오프라인 미저장 구분 표시(FR01, AC40)
      const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
      if (loadRes?.stale) return;
      this.applyFilters(false);
      this.showBannerAlert(res.message || `식당(${route.restaurantId})을 열 수 없습니다 (${res.status}).`, 'warn');
      return;
    }

    // 3) 공개 후보 비교 링크 (?restaurantIds=ID1&restaurantIds=ID2...)
    if (route.view === 'compare' && Array.isArray(route.restaurantIds)) {
      if (homeEl) homeEl.hidden = true;
      const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
      if (loadRes?.stale) return;
      const resolvedList = await this.repository.resolveMultipleRestaurantsByIds(route.restaurantIds);
      const foundPlaces = resolvedList.filter(r => r.status === 'found' && r.restaurant).map(r => r.restaurant);
      this.state.compareIds = foundPlaces.map(p => String(p.id));
      this.updateCompareBarUi();
      this.applyFilters(false);

      if (route.exceededMaxCount) {
        this.showToast(`후보 비교는 최대 ${MAX_COMPARE_COUNT}곳까지 지원하여 앞의 3곳만 표시합니다.`);
      }
      this.openCandidateCompareModal(foundPlaces);
      return;
    }

    // 4) 구형 ?place=식당이름 링크 호환 및 정규화(Section 8.6, AC02)
    if (route.view === 'legacy_place' && route.legacyPlaceName) {
      if (homeEl) homeEl.hidden = true;
      const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
      if (loadRes?.stale) return;
      // 이름이 같은 식당이 여럿일 때 후보 설명(주소·지역)을 검색 색인에서 가져오므로 먼저 받아 둔다
      await this.repository.ensureIndexes().catch(() => {});
      const aliasRes = this.repository.resolveLegacyPlaceName(route.legacyPlaceName);

      if (aliasRes.status === 'resolved' && aliasRes.restaurantId) {
        const cleanUrl = buildPublicShareUrl({ restaurantId: aliasRes.restaurantId });
        if (cleanUrl.valid && !fromPopstate) {
          history.replaceState({ yskView: 'detail', restaurantId: aliasRes.restaurantId }, '', cleanUrl.url);
        }
        const restRes = await this.repository.resolveRestaurantById(aliasRes.restaurantId);
        this.applyFilters(false);
        if (restRes.status === 'found' && restRes.restaurant) {
          this.selectPlace(restRes.restaurant.id, true, { skipHistoryPush: true });
        }
        return;
      }

      if (aliasRes.status === 'ambiguous') {
        this.applyFilters(false);
        this.openAmbiguousLegacyPlaceModal(route.legacyPlaceName, aliasRes.candidates);
        return;
      }

      this.applyFilters(false);
      this.showBannerAlert(`구형 공유 링크('${route.legacyPlaceName}')와 일치하는 식당을 찾지 못했어요.`, 'warn');
      return;
    }

    // 5) 홈 화면 또는 일반 지도 화면
    // 기본 조건의 지도 주소는 홈 주소와 같으므로, 앞으로·뒤로 가기에서는 기록된 화면(yskView)을 따른다
    const historyWantsMap = fromPopstate && history.state?.yskView === 'map';
    if (route.showHome && !this.userDismissedHome && !historyWantsMap) {
      // 홈은 권역 요약(regions.json)만으로 그린다. 식당 자료는 지도를 열 때 고른 지역만 받는다(첫 화면 속도).
      this.renderHomeStats();
      if (homeEl) {
        homeEl.hidden = false;
        homeEl.scrollTop = 0;
      }
      if (isInitialLoad && !fromPopstate) {
        history.replaceState({ yskView: 'home' }, '', window.location.href);
      }
    } else {
      if (homeEl) homeEl.hidden = true;
      if (fromPopstate) this.clearSelection();
      const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
      if (loadRes?.stale) return;
      this.applyFilters(true);
      if (isInitialLoad && !fromPopstate) {
        history.replaceState({ yskView: 'map' }, '', window.location.href);
      }
      if (route.isCheckMode) {
        this.showCoordinateCheckReport();
      }
    }
  }

  /**
   * 선택 지역 데이터 로드 및 상태 반영(AC07, AC08, AC39)
   */
  async loadSelectedRegionData(regionCode) {
    if (this.currentRestaurants.length === 0) {
      this.renderLoadingSkeleton();
    }
    // 전국·권역처럼 파일이 많으면 일부가 도착했을 때 지도·목록을 먼저 그리고, 다 받으면 다시 그린다
    const res = await this.repository.selectRegion(regionCode, {
      onPartial: partial => {
        this.loadingProgress = `${partial.loadedRegionCount}/${partial.totalRegionCount}`;
        this.currentRestaurants = partial.restaurants;
        this.currentVenues = partial.venues;
        this.currentVisitRecords = partial.visitRecords;
        this.currentSources = partial.sources;
        this.applyFilters(true);
      }
    });
    this.loadingProgress = null;
    if (res.stale) return res; // 경합으로 폐기된 이전 요청 무시(AC07)

    this.currentRestaurants = res.restaurants || [];
    this.currentVenues = res.venues || [];
    this.currentVisitRecords = res.visitRecords || [];
    this.currentSources = res.sources || [];

    this.renderCategoryButtons();
    this.renderSubregionBar();
    this.renderReferencePointSelector();
    this.renderLegend();
    this.renderRegionDatasetStatusBanner(res);

    const openFilterBtn = document.getElementById('open-filter');
    if (openFilterBtn) {
      openFilterBtn.hidden = false;
    }

    return res;
  }

  renderLoadingSkeleton() {
    const ul = document.getElementById('place-list');
    const countEl = document.getElementById('panel-count');
    if (countEl) countEl.textContent = '맛집 자료 불러오는 중…';
    if (!ul) return;
    ul.innerHTML = '';
    for (let i = 0; i < 4; i++) {
      const li = document.createElement('li');
      li.className = 'skeleton-card';
      li.setAttribute('aria-hidden', 'true');
      li.innerHTML = `
        <div class="sk-line sk-title"></div>
        <div class="sk-line sk-meta"></div>
        <div class="sk-line sk-menu"></div>
        <div class="sk-pills"><span></span><span></span><span></span></div>
      `;
      ul.appendChild(li);
    }
  }

  renderRegionDatasetStatusBanner(regionRes) {
    const banner = document.getElementById('dataset-status-banner');
    if (!banner) return;

    const regMeta = this.repository.getRegionMeta(this.state.regionCode);
    const totalCount = this.currentRestaurants.length;
    const unverifiedCoordCount = this.currentRestaurants.filter(p => !isMappablePlace(p)).length;
    const groupVerifiedCount = this.currentRestaurants.filter(p => p.groupProfile?.availability === 'yes').length;

    const nearbyBar = document.getElementById('nearby-region-bar');
    if (nearbyBar) nearbyBar.hidden = true;
    if (regionRes.status === 'region_error' || regionRes.status === 'offline_unsaved') {
      banner.hidden = false;
      banner.className = 'status-banner error';
      banner.textContent = `⚠️ ${regionRes.errorMessage}`;
      return;
    }

    if (regionRes.usingFallbackBundle) {
      banner.hidden = false;
      banner.className = 'status-banner warn';
      banner.textContent = `ℹ️ 최신 자료 묶음이 불완전하여 이전 정상 버전(${regionRes.datasetVersion}, 확인일: ${String(regionRes.generatedAt || '').slice(0, 10)})을 표시합니다.`;
      return;
    }

    banner.hidden = false;
    banner.className = 'status-banner info';
    const regTitle = regMeta ? `${regMeta.sidoName || ''} ${regMeta.name}`.trim() : '전국 전체';
    // 학교·선수단 모드는 그 모드에 맞는 식당 수를 보여 준다 (목록 수와 맞게)
    const mode = this.state.mode;
    const suitable = mode === 'general' ? this.currentRestaurants : this.currentRestaurants.filter(p => isSuitableForMode(p, mode));
    const suitableGroup = mode === 'general' ? groupVerifiedCount : suitable.filter(p => p.groupProfile?.availability === 'yes').length;
    const modeLabel = { school: '학교 단체식사 맞춤 ', athlete: '선수단 식사 맞춤 ' }[mode] || '맛집 ';
    const excludedText = mode !== 'general' && totalCount > suitable.length ? ` (술집·카페 등 ${totalCount - suitable.length}곳 제외)` : '';
    // 자료 확인일: 지금 보이는 식당의 단체정보 확인일 중 가장 최근 날짜
    let latestChecked = '';
    for (const p of this.currentRestaurants) {
      const c = p.groupProfile?.checkedAt;
      if (c && c > latestChecked) latestChecked = c;
    }
    // 사용자에게 필요한 것만: 지역 · 맞춤 식당 수 · 단체석 수 · 자료 확인일 (좌표 미확인은 있을 때만)
    banner.textContent = `📍 ${regTitle} · ${modeLabel}${suitable.length.toLocaleString()}곳${excludedText} · 단체석 ${suitableGroup.toLocaleString()}곳${unverifiedCoordCount > 0 ? ` · 지도 위치 미확인 ${unverifiedCoordCount}곳` : ''}${latestChecked ? ` · ${latestChecked} 확인` : ''}`;
    this.appendNearbyRegionButton(banner);
  }

  /** '주변 함께 보기'(시·군·구 하나) 또는 '○○만 보기'(주변 묶음) 버튼의 목적지와 문구. 없으면 null */
  getNearbyToggle() {
    const code = this.state.regionCode;
    const group = REGION_GROUPS[code];
    if (group?.dynamic) {
      const base = this.repository.getRegionMeta(group.baseRegionCode);
      return { targetCode: group.baseRegionCode, label: `↩ ${base?.shortName || base?.name || '처음 지역'}만 보기` };
    }
    if (group || !code || code === 'all') return null;
    const nearbyCode = registerNearbyRegionGroup(code, this.repository.getRegionsList());
    if (!nearbyCode) return null;
    return { targetCode: nearbyCode, label: `🧭 주변 함께 보기 (${REGION_GROUPS[nearbyCode].neighborNames.join('·')})` };
  }

  async switchToNearbyToggle(targetCode) {
    this.clearMapBoundsFilter?.();
    this.state.regionCode = targetCode;
    this.state.visibleLimit = PAGE_SIZE;
    this.syncFilterControlsFromState();
    const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
    if (loadRes?.stale) return;
    this.applyFilters(true);
  }

  /**
   * 시·군·구 하나를 볼 때 '주변 시·군 함께 보기', 주변 묶음을 볼 때 '○○만 보기' 버튼.
   * 하위 지역 칩 줄이 보이면 그 줄 맨 앞에 넣고(renderSubregionBar), 아니면 자료 안내 아래 줄에 둔다.
   */
  appendNearbyRegionButton(banner) {
    let bar = document.getElementById('nearby-region-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'nearby-region-bar';
      bar.className = 'status-banner info nearby-bar';
      banner.insertAdjacentElement('afterend', bar);
    }
    bar.innerHTML = '';
    bar.hidden = true;
    const group = REGION_GROUPS[this.state.regionCode];
    if (group?.dynamic) {
      // 공유 링크로 바로 연 경우 지역 목록에 이 묶음을 넣어 선택 상태를 맞춘다
      const sel = document.getElementById('region-select');
      if (sel && sel.value !== this.state.regionCode) this.syncFilterControlsFromState();
    }
    const subBar = document.getElementById('subregion-bar');
    if (subBar && !subBar.hidden && subBar.querySelector('.nearby-chip')) return;
    const toggle = this.getNearbyToggle();
    if (!toggle) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link sub nearby-region-btn';
    btn.textContent = toggle.label;
    btn.addEventListener('click', () => this.switchToNearbyToggle(toggle.targetCode));
    bar.appendChild(btn);
    bar.hidden = false;
  }

  showBannerAlert(message, level = 'warn') {
    const banner = document.getElementById('dataset-status-banner');
    if (!banner) {
      this.showToast(message);
      return;
    }
    banner.hidden = false;
    banner.className = `status-banner ${level}`;
    banner.textContent = message;
  }

  /** 지금 화면 조건으로 목록 판정에 넘길 값 (modeOverride: 미리 계산할 다른 모드) */
  buildFilterState(modeOverride = null) {
    const gc = this.state.groupCriteria;
    let mealWindow = null;
    if (gc.visitDate && gc.startTime && gc.endTime) {
      const mw = buildPlannedMealWindow({
        date: gc.visitDate,
        startTime: gc.startTime,
        endTime: gc.endTime,
        endNextDay: gc.endNextDay
      });
      if (mw.valid) mealWindow = mw;
    }

    return {
        mode: modeOverride || this.state.mode,
        regionCode: this.state.regionCode,
        city: 'all',
        category: this.state.category,
        query: this.state.query,
        favOnly: this.state.favOnly,
        openOnly: this.state.openOnly,
        favoriteIds: this.favoriteIds,
        referencePoint: this.state.referencePoint,
        mapBounds: this.state.mapBounds,
        venues: this.currentVenues,
        sortBy: this.state.sortBy,
        includeNeedsCheck: this.state.includeNeedsCheck,
        groupCriteria: {
          ...gc,
          mealWindow
        }
      };
  }

  /**
   * 다른 이용 모드(일반·학교·선수단)의 판정 결과를 한가한 시간에 조금씩 미리 계산해 둔다.
   * (처음 모드를 바꿀 때도 바로 바뀌도록. 화면을 멈추지 않게 쉬는 시간마다 300곳씩)
   */
  scheduleEvaluationWarmup() {
    this.warmupToken = (this.warmupToken || 0) + 1;
    const token = this.warmupToken;
    const places = this.currentRestaurants;
    const visitRecords = this.currentVisitRecords;
    const modes = ['general', 'school', 'athlete'].filter(m => m !== this.state.mode);
    const idle = globalThis.requestIdleCallback || (cb => setTimeout(() => cb({ timeRemaining: () => 8 }), 50));
    let modeIndex = 0;
    let next = 0;
    const step = deadline => {
      if (token !== this.warmupToken || modeIndex >= modes.length) return;
      const filterState = this.buildFilterState(modes[modeIndex]);
      while (deadline.timeRemaining() > 4 && modeIndex < modes.length) {
        next = warmRestaurantEvaluations(places, filterState, visitRecords, next, 300);
        if (next >= places.length) {
          modeIndex += 1;
          next = 0;
          break;
        }
      }
      if (modeIndex < modes.length) idle(step, { timeout: 2000 });
    };
    idle(step, { timeout: 2000 });
  }

  /**
   * 필터·단체 조건 적용 및 목록·지도 갱신
   */
  applyFilters(fitMap = false) {
    const result = filterAndClassifyRestaurants(
      this.currentRestaurants,
      this.buildFilterState(),
      this.currentVisitRecords
    );

    this.lastFilterResult = result;
    // 첫 판정이 끝난 뒤 다른 모드도 미리 계산해 둔다 (자료가 다 도착한 뒤에만)
    if (!this.loadingProgress) this.scheduleEvaluationWarmup();

    if (this.mapController.isReady()) {
      const activeRef = result.effectiveReferencePoint || this.state.referencePoint;
      this.mapController.setReferencePointMarker(activeRef || null);
      this.mapController.syncMarkers(result.combinedList);
      if (fitMap) {
        const regMeta = this.repository.getRegionMeta(this.state.regionCode);
        this.mapController.fitToPlaces(result.combinedList, regMeta);
      }
    }

    const visibleIdSet = new Set(result.combinedList.map(p => String(p.id)));
    if (this.state.selectedId && !visibleIdSet.has(String(this.state.selectedId))) {
      this.clearSelection();
    }

    this.renderActiveFilterChips(result);
    this.renderPlaceList(result);
    this.updateCompareTrayUi();
    this.saveGroupCriteria();
    this.syncUrlFromState();
  }

  /**
   * 현재 적용 중인 필터·단체 조건을 한눈에 보여주고 원클릭 해제할 수 있는 칩 바(#8)
   */
  renderActiveFilterChips(filterResult) {
    const bar = document.getElementById('active-filters-bar');
    if (!bar) return;
    bar.innerHTML = '';

    const chips = [];
    const gc = this.state.groupCriteria;

    if (this.state.mapBounds) {
      chips.push({
        label: '🗺️ 현재 지도 영역',
        onRemove: () => {
          this.clearMapBoundsFilter();
          this.applyFilters(false);
        }
      });
    }
    if (this.state.query && this.state.query.trim()) {
      chips.push({
        label: `🔍 "${this.state.query.trim()}"`,
        onRemove: () => {
          this.state.query = '';
          this.syncFilterControlsFromState();
          this.applyFilters(true);
        }
      });
    }
    if (this.state.category && this.state.category !== 'all') {
      chips.push({
        label: `🍽️ ${this.state.category}`,
        onRemove: () => {
          this.state.category = 'all';
          this.renderCategoryButtons();
          this.applyFilters(true);
        }
      });
    }
    if (this.state.openOnly) {
      chips.push({
        label: '🕒 지금 영업 중',
        onRemove: () => {
          this.state.openOnly = false;
          this.syncFilterControlsFromState();
          this.applyFilters(true);
        }
      });
    }
    if (this.state.favOnly) {
      chips.push({
        label: '⭐ 즐겨찾기만',
        onRemove: () => {
          this.state.favOnly = false;
          this.syncFilterControlsFromState();
          this.applyFilters(true);
        }
      });
    }
    if (this.state.referencePoint) {
      chips.push({
        label: `📍 ${this.state.referencePoint.label} 기준`,
        onRemove: () => {
          this.state.referencePoint = null;
          const refSel = document.getElementById('ref-point-select');
          if (refSel) refSel.value = '';
          this.mapController.setReferencePointMarker(null);
          this.applyFilters(false);
        }
      });
    }
    if (this.state.mode !== 'general') {
      if (gc.studentCount) {
        chips.push({
          label: `👥 ${gc.studentCount}명`,
          onRemove: () => {
            gc.studentCount = '';
            const inp = document.getElementById('gc-students');
            if (inp) inp.value = '';
            this.applyFilters(false);
          }
        });
      }
      if (gc.budgetPerPersonKRW) {
        chips.push({
          label: `💰 1인 ${Number(gc.budgetPerPersonKRW).toLocaleString()}원 이하`,
          onRemove: () => {
            gc.budgetPerPersonKRW = '';
            const inp = document.getElementById('gc-budget');
            if (inp) inp.value = '';
            this.applyFilters(false);
          }
        });
      }
      if (gc.startTime && gc.endTime) {
        chips.push({
          label: `⏰ ${gc.startTime}~${gc.endTime}`,
          onRemove: () => {
            gc.startTime = '';
            gc.endTime = '';
            gc.visitDate = '';
            document.querySelectorAll('.gc-chip[data-meal]').forEach(c => c.setAttribute('aria-pressed', 'false'));
            this.applyFilters(false);
          }
        });
      }
      const needLabels = {
        groupSeatRequired: '단체석',
        parkingRequired: '주차',
        lunchboxRequired: '포장',
        reservationRequired: '예약'
      };
      for (const [k, label] of Object.entries(needLabels)) {
        if (gc[k]) {
          chips.push({
            label: `✓ ${label}`,
            onRemove: () => {
              gc[k] = false;
              this.syncFilterControlsFromState();
              this.applyFilters(false);
            }
          });
        }
      }
    }

    if (chips.length === 0) {
      bar.hidden = true;
      return;
    }

    for (const c of chips) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'active-filter-chip';
      btn.innerHTML = '';
      const txt = document.createElement('span');
      txt.textContent = c.label;
      const x = document.createElement('span');
      x.className = 'chip-x';
      x.setAttribute('aria-hidden', 'true');
      x.textContent = '×';
      btn.append(txt, x);
      btn.setAttribute('aria-label', `${c.label} 조건 해제`);
      btn.addEventListener('click', c.onRemove);
      bar.appendChild(btn);
    }

    if (chips.length >= 2) {
      const clearAll = document.createElement('button');
      clearAll.type = 'button';
      clearAll.className = 'active-filter-clear';
      clearAll.textContent = '전체 해제';
      clearAll.addEventListener('click', () => this.resetAllActiveFilters());
      bar.appendChild(clearAll);
    }

    bar.hidden = false;
  }

  resetAllActiveFilters() {
    this.state.category = 'all';
    this.state.query = '';
    this.state.favOnly = false;
    this.state.openOnly = false;
    this.state.referencePoint = null;
    this.state.sortBy = 'default';
    this.clearMapBoundsFilter();
    Object.assign(this.state.groupCriteria, {
      studentCount: '',
      staffCount: '',
      otherCount: '',
      budgetPerPersonKRW: '',
      busCount: '',
      busParkingRequired: false,
      visitDate: '',
      startTime: '',
      endTime: '',
      endNextDay: false,
      privateRoomRequired: false,
      earlyBreakfastRequired: false,
      lunchboxRequired: false,
      groupSeatRequired: false,
      parkingRequired: false,
      reservationRequired: false
    });
    document.querySelectorAll('.gc-chip').forEach(chip => chip.setAttribute('aria-pressed', 'false'));
    ['gc-students', 'gc-staff', 'gc-budget', 'gc-buses', 'gc-visit-date', 'gc-start-time', 'gc-end-time'].forEach(id => {
      const inp = document.getElementById(id);
      if (inp) inp.value = '';
    });
    const refSel = document.getElementById('ref-point-select');
    if (refSel) refSel.value = '';
    this.mapController.setReferencePointMarker(null);
    this.syncFilterControlsFromState();
    this.renderCategoryButtons();
    this.applyFilters(true);
  }

  /**
   * 50개 단위 목록 렌더링 + 조건 충족 / 추가 확인 필요 구분 표시(FR03, Section 9, AC30, AC35)
   */
  renderPlaceList(filterResult) {
    const countEl = document.getElementById('panel-count');
    const sortNoteEl = document.getElementById('sort-note');
    const ul = document.getElementById('place-list');
    if (!ul) return;

    const { combinedList, counts, hasGroupCriteria, effectiveReferencePoint } = filterResult;
    const activeRefPoint = effectiveReferencePoint || this.state.referencePoint;
    const pageSlice = computePaginatedSlice(combinedList, this.state.visibleLimit);

    if (countEl) {
      countEl.textContent = hasGroupCriteria
        ? `후보 ${counts.totalMatched.toLocaleString()}곳 (충족 ${counts.confirmedMet} · 확인필요 ${counts.needsCheck})`
        : `맛집 ${counts.totalMatched.toLocaleString()}곳`;
      // 몇 곳까지 보이는지는 목록 끝 '더 보기'에서 안내한다
      countEl.title = `${pageSlice.shownCount}곳 표시 중`;
      if (this.loadingProgress) countEl.textContent += ' · 나머지 지역 불러오는 중…';
    }
    if (sortNoteEl) {
      sortNoteEl.textContent = activeRefPoint
        ? `${activeRefPoint.label} 기준 직선거리 순`
        : '';
    }

    ul.innerHTML = '';

    // 단체 조건 설정 시 요약 안내 바 표시
    if (hasGroupCriteria) {
      const summaryLi = document.createElement('li');
      summaryLi.className = 'group-filter-summary';
      summaryLi.textContent = `단체 조건 판정: 확인된 조건 충족 ${counts.confirmedMet}곳 · 추가 확인 필요 ${counts.needsCheck}곳 · 필수 불충족 제외 ${counts.excludedUnmet}곳 (일반 조건 비교이며 날짜별 예약 가능 여부는 별도 확인)`;
      ul.appendChild(summaryLi);
    }

    if (combinedList.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.className = 'empty smart-empty';
      const msg = document.createElement('p');
      msg.className = 'empty-msg';
      if (this.currentRestaurants.length === 0) {
        const regMeta = this.repository.getRegionMeta(this.state.regionCode);
        msg.textContent = `${regMeta?.name || '선택한 지역'}에는 아직 등록된 식당이 없습니다 (0곳). 다른 지역을 선택하거나 [기록·제보]에서 식당을 제보해 주세요.`;
      } else if (this.state.favOnly && this.favoriteIds.size === 0) {
        msg.textContent = '아직 저장한 맛집이 없어요. 식당의 ☆ 버튼을 눌러 마음에 드는 곳을 저장해 보세요.';
      } else {
        msg.textContent = `조건에 맞는 식당이 없습니다.${counts.excludedUnmet > 0 ? ` (필수 조건 불충족으로 ${counts.excludedUnmet}곳 제외됨)` : ''}`;
      }
      emptyLi.appendChild(msg);

      // 원클릭 복구 제안 버튼 (#10)
      const actions = document.createElement('div');
      actions.className = 'empty-recovery-actions';
      const addRecovery = (label, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'link sub';
        b.textContent = label;
        b.addEventListener('click', fn);
        actions.appendChild(b);
      };

      // 검색어·종류 필터 때문에 0건이면 그것부터 풀 수 있게 (지역을 넓혀도 같은 검색어로는 또 0건일 수 있다)
      const curQuery = String(this.state.query || '').trim();
      if (curQuery) {
        addRecovery(`🔍 검색어 '${curQuery.length > 12 ? `${curQuery.slice(0, 12)}…` : curQuery}' 지우기`, () => {
          this.state.query = '';
          const searchInput = document.getElementById('search');
          if (searchInput) searchInput.value = '';
          this.state.visibleLimit = PAGE_SIZE;
          this.applyFilters(false);
        });
      }
      if (this.state.category && this.state.category !== 'all') {
        addRecovery('🍽️ 식사 종류 필터 풀기', () => {
          this.state.category = 'all';
          this.syncFilterControlsFromState();
          this.renderCategoryButtons?.();
          this.applyFilters(false);
        });
      }
      if (this.state.mapBounds) {
        addRecovery('🗺️ 지도 영역 제한 풀기', () => {
          this.clearMapBoundsFilter();
          this.applyFilters(false);
        });
      }
      if (this.state.openOnly) {
        addRecovery('🕒 영업 중 필터 끄기', () => {
          this.state.openOnly = false;
          this.syncFilterControlsFromState();
          this.applyFilters(true);
        });
      }
      const curBudget = Number(this.state.groupCriteria.budgetPerPersonKRW);
      if (this.state.mode !== 'general' && Number.isFinite(curBudget) && curBudget > 0) {
        const raised = curBudget + 2000;
        addRecovery(`💰 1인 예산 ${raised.toLocaleString()}원으로 넓히기`, () => {
          this.state.groupCriteria.budgetPerPersonKRW = String(raised);
          const inp = document.getElementById('gc-budget');
          if (inp) inp.value = String(raised);
          this.applyFilters(false);
        });
      }
      if (!REGION_GROUPS[this.state.regionCode] && this.state.regionCode && this.state.regionCode !== 'all') {
        const nearbyCode = registerNearbyRegionGroup(this.state.regionCode, this.repository.getRegionsList());
        if (nearbyCode) {
          addRecovery(curQuery ? `🧭 주변 시·군에서 '${curQuery.length > 12 ? `${curQuery.slice(0, 12)}…` : curQuery}' 찾기` : '🧭 주변 시·군까지 넓혀 보기', async () => {
            this.clearMapBoundsFilter();
            this.state.regionCode = nearbyCode;
            this.state.visibleLimit = PAGE_SIZE;
            this.syncFilterControlsFromState();
            const loadRes = await this.loadSelectedRegionData(nearbyCode);
            if (loadRes?.stale) return;
            this.applyFilters(true);
          });
        }
      }
      if (this.currentRestaurants.length > 0 && !(this.state.favOnly && this.favoriteIds.size === 0)) {
        addRecovery('🔄 모든 조건 초기화', () => this.resetAllActiveFilters());
      }

      if (actions.childElementCount > 0) {
        emptyLi.appendChild(actions);
      }
      ul.appendChild(emptyLi);
      return;
    }

    const handlers = this.getPlaceActionHandlers();
    let lastGroupSection = null;

    for (const place of pageSlice.visibleItems) {
      const strId = String(place.id);

      // 단체 조건 검색 시 '확인된 조건 충족'과 '추가 확인 필요' 섹션 머리글 분리(FR03)
      if (hasGroupCriteria && place.groupMatch?.status !== lastGroupSection) {
        lastGroupSection = place.groupMatch?.status;
        const secHead = document.createElement('li');
        secHead.className = 'list-section-divider';
        secHead.textContent = lastGroupSection === 'met'
          ? `✅ 확인된 조건 충족 (${counts.confirmedMet}곳)`
          : `🔍 추가 확인 필요 — 미확인 항목 식당 문의 (${counts.needsCheck}곳)`;
        ul.appendChild(secHead);
      }

      const li = document.createElement('li');
      li.dataset.id = strId; // 문자열 영구 ID 저장
      if (strId === String(this.state.selectedId)) {
        li.classList.add('selected');
      }

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'place-main';

      if (activeRefPoint) {
        const distSpan = document.createElement('span');
        distSpan.className = 'place-dist';
        distSpan.textContent = place.straightDistanceLabel || '거리 미확인';
        mainBtn.appendChild(distSpan);
      }

      const nameRow = document.createElement('div');
      nameRow.className = 'place-name';
      nameRow.style.setProperty('--c', getRegionColor(place.regionCode || place.city));
      nameRow.textContent = place.name;
      mainBtn.appendChild(nameRow);

      const coordTag = isMappablePlace(place) ? '' : ' · 📍좌표 미확인';
      const metaRow = document.createElement('div');
      metaRow.className = 'place-meta';
      metaRow.textContent = `${place.city || place.regionCode} · ${place.category || '기타'} · 💰 ${place.price || '가격 미확인'}${coordTag}`;
      mainBtn.appendChild(metaRow);

      const hSummary = formatHoursSummary(place);
      if (hSummary) {
        const hoursRow = document.createElement('div');
        hoursRow.className = 'place-hours';
        hoursRow.textContent = hSummary;
        const openBadge = createOpenStatusBadge(place);
        if (openBadge) hoursRow.appendChild(openBadge);
        mainBtn.appendChild(hoursRow);
      }

      if (place.menu) {
        const menuRow = document.createElement('div');
        menuRow.className = 'place-menu';
        menuRow.textContent = `추천: ${place.menu}`;
        mainBtn.appendChild(menuRow);
      }

      // 확인된 강점 배지만 컬러로 표시하고, 무정보('단체 조건 미설정', '이용 사례 미등록') 배지는 카드에서 숨긴다(#3)
      const badgeNodes = [];
      if (hasGroupCriteria && place.groupMatch && place.groupMatch.status !== 'unset') {
        badgeNodes.push(createGroupMatchBadge(place.groupMatch));
      }
      for (const fb of createConfirmedFacilityBadges(place, { maxCount: 3 })) {
        badgeNodes.push(fb);
      }
      if (this.state.mode !== 'general' || hasGroupCriteria) {
        const kidBadge = createKidFriendlyBadge(place);
        if (kidBadge) badgeNodes.push(kidBadge);
      }
      if (place.visitSummary?.hasRepeatVisitBadge) {
        const vBadge = document.createElement('span');
        vBadge.className = 'badge visit-repeat';
        vBadge.textContent = place.visitSummary.badgeLabel;
        badgeNodes.push(vBadge);
      }
      if (badgeNodes.length > 0) {
        const groupRow = document.createElement('div');
        groupRow.className = 'place-group-badges';
        groupRow.append(...badgeNodes);
        mainBtn.appendChild(groupRow);
      }

      // 휴대폰: 카드를 누르면 지도에서 고르고 상세를 바로 연다 (지도가 작아 상세가 더 쓸모 있다)
      const isPhone = this.mobileQuery?.matches;
      if (isPhone) mainBtn.setAttribute('aria-label', `${place.name} 상세 보기`);
      mainBtn.addEventListener('click', () => {
        const phone = Boolean(this.mobileQuery?.matches);
        const pushed = this.selectPlace(strId, true, { modalEntry: phone });
        if (phone) this.openPlaceDetailModal(place, { historyReady: pushed });
      });
      li.append(
        mainBtn,
        createPlaceActionButtons(place, { ...handlers, compact: true, hideInfo: isPhone }, {
          favoriteIds: this.favoriteIds,
          compareIds: this.state.compareIds
        })
      );
      ul.appendChild(li);
    }

    // 50개 단위 더 보기 버튼(Section 9, AC30)
    if (pageSlice.hasMore) {
      const moreLi = document.createElement('li');
      moreLi.className = 'more-item-wrap';
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'more-btn';
      moreBtn.textContent = `결과 더 보기 (${pageSlice.shownCount} / ${pageSlice.totalCount}곳 표시 중 · +${Math.min(PAGE_SIZE, pageSlice.remainingCount)}곳)`;
      moreBtn.addEventListener('click', () => {
        this.state.visibleLimit = pageSlice.nextLimit;
        this.renderPlaceList(this.lastFilterResult);
      });
      moreLi.appendChild(moreBtn);
      ul.appendChild(moreLi);
    }

    const noteLi = document.createElement('li');
    noteLi.className = 'hours-note';
    noteLi.textContent = '🕒 등록된 영업시간·단체 수용 조건은 일반 참고 자료입니다. 행사 방문 전 반드시 식당에 전화·문의하여 해당 날짜 예약 가능 여부를 확인하세요.';
    ul.appendChild(noteLi);
  }

  /**
   * 문자열 영구 ID 기반 식당 선택(Section 8.7, AC35)
   * Number(li.dataset.id) 변환을 절대 사용하지 않고 문자열로만 비교한다.
   */
  selectPlace(placeId, fromList = false, options = {}) {
    const strId = String(placeId || '');
    this.state.selectedId = strId;

    document.querySelectorAll('.place-list li[data-id]').forEach(li => {
      li.classList.toggle('selected', String(li.dataset.id) === strId);
    });

    const selectedPlace = this.currentRestaurants.find(p => String(p.id) === strId) || null;
    const listItem = document.querySelector(`.place-list li[data-id="${CSS.escape(strId)}"]`);
    if (listItem && !fromList) {
      listItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (listItem && fromList) {
      listItem.scrollIntoView({ block: 'nearest' });
    }

    if (selectedPlace && isMappablePlace(selectedPlace) && this.mapController.isReady()) {
      // 휴대폰: 목록 위주(tall·list)로 보다가 식당을 고르면 지도가 보이도록 반반으로 펼친다
      if (this.mobileQuery.matches && ((this.panelMode === 'list') || (this.panelMode === 'tall') || (!fromList && this.panelMode === 'map'))) {
        this.setPanelMode('half');
      }
      this.mapController.focusPlaceById(strId, selectedPlace, !fromList);
    } else {
      this.mapController.closeOverlay();
    }

    if (!options.skipHistoryPush) {
      const shareRes = buildPublicShareUrl({
        restaurantId: strId,
        region: this.state.regionCode,
        mode: this.state.mode
      });
      if (shareRes.valid) {
        history.pushState({ yskView: 'detail', restaurantId: strId, ...(options.modalEntry ? { modalEntry: true } : {}) }, '', shareRes.url);
        return true;
      }
    }
    return false;
  }

  clearSelection() {
    this.state.selectedId = null;
    this.mapController.closeOverlay();
    document.querySelectorAll('.place-list li.selected').forEach(li => li.classList.remove('selected'));
  }

  /**
   * 즐겨찾기 토글 (문자열 영구 ID를 ysk-food-ui-v2에 저장 - AC02, AC35, AC43)
   */
  toggleFavorite(place) {
    const strId = String(place.id);
    const isNowFav = !this.favoriteIds.has(strId);
    if (isNowFav) {
      this.favoriteIds.add(strId);
    } else {
      this.favoriteIds.delete(strId);
    }

    this.uiState.favoriteIds = [...this.favoriteIds];
    const saveRes = saveUiState(this.uiState);
    if (!saveRes.persisted) {
      this.showToast('브라우저 저장소 제한으로 이번 방문 동안만 즐겨찾기가 유지됩니다.');
    } else {
      this.showToast(isNowFav ? '즐겨찾기에 추가했어요.' : '즐겨찾기에서 뺐어요.');
    }

    this.applyFilters(false);
  }

  /**
   * 후보 비교함 토글 (최대 3곳 - FR03, FR08)
   */
  toggleCompareCandidate(place) {
    const strId = String(place.id);
    const idx = this.state.compareIds.indexOf(strId);
    if (idx >= 0) {
      this.state.compareIds.splice(idx, 1);
      this.showToast(`'${place.name}' 식당을 비교함에서 뺐어요.`);
    } else {
      if (this.state.compareIds.length >= MAX_COMPARE_COUNT) {
        this.showToast(`후보 비교는 최대 ${MAX_COMPARE_COUNT}곳까지 담을 수 있어요.`);
        return;
      }
      this.state.compareIds.push(strId);
      this.compareCache.set(strId, place);
      this.showToast(`'${place.name}' 식당을 비교함에 담았어요 (${this.state.compareIds.length}/${MAX_COMPARE_COUNT}).`);
    }
    this.updateCompareBarUi();
    this.applyFilters(false);
  }

  updateCompareBarUi() {
    const btn = document.getElementById('open-compare-btn');
    if (btn) {
      const count = this.state.compareIds.length;
      btn.textContent = `⚖️ 후보 비교 (${count}/${MAX_COMPARE_COUNT})`;
      btn.classList.toggle('active', count > 0);
    }
    this.updateCompareTrayUi();
  }

  /**
   * 비교 후보 하단 플로팅 독(#9: PC·모바일 공통, 1곳 이상 담기면 하단에 노출)
   */
  updateCompareTrayUi() {
    const tray = document.getElementById('compare-tray');
    if (!tray) return;
    const ids = this.state.compareIds || [];
    if (ids.length === 0) {
      tray.hidden = true;
      tray.innerHTML = '';
      document.body.classList.remove('has-compare-tray');
      return;
    }

    tray.innerHTML = '';
    const inner = document.createElement('div');
    inner.className = 'compare-tray-inner';

    const pills = document.createElement('div');
    pills.className = 'compare-tray-pills';

    for (const id of ids) {
      const strId = String(id);
      const place =
        this.currentRestaurants.find(p => String(p.id) === strId) ||
        this.compareCache.get(strId) ||
        null;
      if (place) this.compareCache.set(strId, place);

      const pill = document.createElement('span');
      pill.className = 'compare-tray-pill';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'tray-pill-name';
      nameSpan.textContent = place ? place.name : strId;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'tray-pill-rm';
      rm.setAttribute('aria-label', `${place ? place.name : strId} 비교함에서 제외`);
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        this.state.compareIds = this.state.compareIds.filter(cid => String(cid) !== strId);
        this.updateCompareBarUi();
        this.applyFilters(false);
      });
      pill.append(nameSpan, rm);
      pills.appendChild(pill);
    }

    const actions = document.createElement('div');
    actions.className = 'compare-tray-actions';

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'tray-clear-btn';
    clearBtn.textContent = '비우기';
    clearBtn.addEventListener('click', () => {
      this.state.compareIds = [];
      this.updateCompareBarUi();
      this.applyFilters(false);
    });

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'tray-open-btn';
    openBtn.textContent = `⚖️ 비교표 보기 (${ids.length}/${MAX_COMPARE_COUNT})`;
    openBtn.addEventListener('click', () => this.openCandidateCompareModal());

    actions.append(clearBtn, openBtn);
    inner.append(pills, actions);
    tray.appendChild(inner);
    tray.hidden = false;
    document.body.classList.add('has-compare-tray');
  }

  updatePersonalEventHeaderBadge() {
    const btn = document.getElementById('open-events-btn');
    if (!btn) return;
    btn.textContent = `📅 내 행사 (${this.personalEvents.length})`;
  }

  /**
   * 식당을 내 행사(PersonalEvent)의 끼니 후보로 담기(FR09)
   */
  /** 새 행사의 기본값: 단체 조건에 적은 방문일·시간·인원·예산·버스. 적지 않은 값은 임의로 채우지 않는다 */
  eventDefaultsFromCriteria() {
    const gc = this.state.groupCriteria;
    const num = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
    const today = getKoreaDateTimeParts(new Date())?.dateStr;
    const budget = num(gc.budgetPerPersonKRW) || null;
    return {
      startDate: gc.visitDate && gc.visitDate >= today ? gc.visitDate : today,
      mealTime: gc.startTime && gc.endTime ? { startTime: gc.startTime, endTime: gc.endTime } : null,
      studentCount: num(gc.studentCount),
      staffCount: num(gc.staffCount),
      studentBudgetKRW: budget,
      staffBudgetKRW: budget,
      busCount: num(gc.busCount) || null
    };
  }

  /** 행사 저장 후 메모리 목록도 저장본으로 바꾼다. 실패하면 이유를 알린다 */
  async persistEvent(event) {
    const res = await this.storageManager.saveEvent(event, event.revision);
    if (res.saved && res.event) {
      const idx = this.personalEvents.findIndex(e => e.id === event.id);
      if (idx >= 0) this.personalEvents[idx] = res.event;
      return true;
    }
    this.showToast(res.message || '저장하지 못했어요. 입력한 내용을 확인해 주세요.');
    return false;
  }

  /** 끼니의 날짜·시간·인원·버스를 고치는 칸 */
  buildMealEditForm(activeEvent, mp) {
    const needsInput = calculateDinersSummary(mp.diners).totalDiners === 0;
    const details = document.createElement('details');
    details.className = 'meal-edit';
    details.open = needsInput;
    const summary = document.createElement('summary');
    summary.textContent = '✏️ 날짜·시간·인원 고치기';
    const form = document.createElement('form');
    form.className = 'form-grid';
    const addField = (label, name, type, value, attrs = {}) => {
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const input = document.createElement('input');
      Object.assign(input, { type, name, value: value ?? '' });
      for (const [k, v] of Object.entries(attrs)) input.setAttribute(k, v);
      wrap.appendChild(input);
      form.appendChild(wrap);
      return input;
    };
    const dateInput = addField('날짜', 'date', 'date', mp.date, { required: '' });
    const startInput = addField('시작', 'start', 'time', (mp.plannedStart || '').slice(11, 16), { required: '' });
    const endInput = addField('끝', 'end', 'time', (mp.plannedEnd || '').slice(11, 16), { required: '' });
    const countInputs = (mp.diners || []).map(d => [d.groupId, addField(`${d.label} (명)`, `count-${d.groupId}`, 'number', d.count || '', { min: '0', max: '5000', inputmode: 'numeric', placeholder: '명' })]);
    const busInput = addField('버스 (대)', 'bus', 'number', mp.busCount ?? '', { min: '0', max: '100', inputmode: 'numeric', placeholder: '대' });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'link';
    saveBtn.textContent = '저장';
    const error = document.createElement('p');
    error.className = 'form-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    form.append(saveBtn, error);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const res = updateMealPlanBasics(activeEvent, mp.id, {
        date: dateInput.value,
        startTime: startInput.value,
        endTime: endInput.value,
        counts: Object.fromEntries(countInputs.map(([id, input]) => [id, input.value])),
        busCount: busInput.value
      });
      if (!res.valid) {
        error.textContent = res.message;
        error.hidden = false;
        return;
      }
      if (await this.persistEvent(res.event)) {
        await this.openPersonalEventsModal();
        this.showToast('날짜·시간·인원을 고쳤어요.');
      }
    });
    details.append(summary, form);
    return details;
  }

  async handleAddPlaceToActiveEvent(place) {
    if (this.personalEvents.length === 0) {
      const defaultEv = createNewPersonalEvent({
        ...this.eventDefaultsFromCriteria(),
        title: `${place.city || '현장'} 단체식사 계획`,
        eventType: this.state.presetId || (this.state.mode === 'athlete' ? 'school_sports_club' : 'field_trip')
      });
      const saveRes = await this.storageManager.saveEvent(defaultEv, 0);
      if (saveRes.saved && saveRes.event) {
        this.personalEvents.push(saveRes.event);
        this.activeEventId = saveRes.event.id;
      } else {
        this.personalEvents.push(defaultEv);
        this.activeEventId = defaultEv.id;
      }
    }

    const activeEvent = this.personalEvents.find(e => e.id === this.activeEventId) || this.personalEvents[0];
    if (!activeEvent || !activeEvent.mealPlans?.length) return;

    const targetMeal = activeEvent.mealPlans[0];
    addCandidateToMealPlan(targetMeal, place, {
      datasetVersion: this.repository.activeDatasetVersion || '2026.10.1',
      sources: this.currentSources,
      selectAsPrimary: !targetMeal.selectedCandidateId
    });

    const saveRes = await this.storageManager.saveEvent(activeEvent, activeEvent.revision);
    if (saveRes.saved && saveRes.event) {
      const idx = this.personalEvents.findIndex(e => e.id === activeEvent.id);
      if (idx >= 0) this.personalEvents[idx] = saveRes.event;
      this.showToast(`'${place.name}' 식당을 [${activeEvent.title}] 후보에 저장했어요.`);
    } else if (saveRes.isTemporaryOnly) {
      this.showToast(saveRes.message);
    } else {
      this.showToast(`행사에 담았으나 저장 확인 필요: ${saveRes.message || ''}`);
    }
    this.updatePersonalEventHeaderBadge();
  }

  /**
   * 단일 식당 공유 링크 복사 / 공유 창 열기 (?restaurantId=<영구ID> 사용 - FR01)
   */
  async shareSinglePlace(place) {
    const shareRes = buildPublicShareUrl({
      restaurantId: String(place.id),
      region: place.regionCode || this.state.regionCode
    });
    if (!shareRes.valid) {
      this.showToast(shareRes.message);
      return;
    }
    const url = shareRes.url;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `${place.name} - 전국 맛집 지도`,
          text: `${place.city || ''} ${place.name} (${place.menu || '맛집'})`,
          url
        });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      this.showToast('식당 고유 ID 공유 링크를 복사했어요.');
    } catch {
      prompt('아래 링크를 복사해 공유하세요.', url);
    }
  }

  // ==========================================================================
  // 모달 공통 관리 (초점 이동·Escape 닫기·초점 복원 - Section 10, AC28)
  // ==========================================================================

  openModal(titleText, bodyNode, footerNodes = [], { historyReady = false } = {}) {
    // 창에서 다른 창으로 넘어갈 때는 뒤로가기 이력을 그대로 이어 쓴다
    this.closeModal({ keepHistory: true });
    if (!this.modalHistoryActive) {
      if (!historyReady) history.pushState({ ...(history.state || {}), modalEntry: true }, '', window.location.href);
      this.modalHistoryActive = true;
    }
    this.lastFocusedElement = document.activeElement;

    const backdrop = document.createElement('div');
    backdrop.className = 'ysk-modal-backdrop';
    backdrop.id = 'ysk-active-modal';

    const dialog = document.createElement('div');
    dialog.className = 'ysk-modal-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'ysk-modal-title');

    const head = document.createElement('div');
    head.className = 'ysk-modal-head';
    const h2 = document.createElement('h2');
    h2.id = 'ysk-modal-title';
    h2.textContent = titleText;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ysk-modal-close';
    closeBtn.setAttribute('aria-label', '모달 닫기');
    closeBtn.textContent = '✕ 닫기';
    closeBtn.addEventListener('click', e => {
      e.stopPropagation();
      this.closeModal();
    });
    head.append(h2, closeBtn);

    const content = document.createElement('div');
    content.className = 'ysk-modal-content';
    content.appendChild(bodyNode);

    dialog.append(head, content);

    if (footerNodes.length > 0) {
      const foot = document.createElement('div');
      foot.className = 'ysk-modal-foot';
      footerNodes.forEach(n => foot.appendChild(n));
      dialog.appendChild(foot);
    }

    backdrop.appendChild(dialog);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) this.closeModal();
    });

    this.modalKeyHandler = e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        this.closeModal();
      } else if (e.key === 'Tab') {
        // Tab은 열린 창 안에서만 돈다
        const items = [...dialog.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
          .filter(node => !node.disabled && node.getClientRects().length > 0);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        const inside = dialog.contains(document.activeElement);
        if (!inside || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault();
          (e.shiftKey && inside ? last : first).focus();
        }
      }
    };
    document.addEventListener('keydown', this.modalKeyHandler, true);
    document.body.appendChild(backdrop);
    this.positionToast();
    closeBtn.focus();
  }

  closeModal({ keepHistory = false } = {}) {
    const existing = document.getElementById('ysk-active-modal');
    if (existing) existing.remove();
    if (!keepHistory && this.modalHistoryActive) {
      // 닫기 버튼·Esc로 닫으면 창을 열 때 넣은 이력도 함께 뺀다
      this.modalHistoryActive = false;
      this.ignoreNextPop = true;
      history.back();
    }
    if (this.modalKeyHandler) {
      document.removeEventListener('keydown', this.modalKeyHandler, true);
      this.modalKeyHandler = null;
    }
    if (this.lastFocusedElement && typeof this.lastFocusedElement.focus === 'function' && document.contains(this.lastFocusedElement)) {
      this.lastFocusedElement.focus();
    }
  }

  openPlaceDetailModal(place, modalOptions = {}) {
    const body = renderPlaceDetailContent(place, this.currentSources, {
      ...this.getPlaceActionHandlers(),
      actionState: {
        favoriteIds: this.favoriteIds,
        compareIds: this.state.compareIds
      },
      onCopyAddress: async targetPlace => {
        if (!targetPlace?.address) return;
        try {
          await navigator.clipboard.writeText(targetPlace.address);
          this.showToast(`주소를 복사했어요: ${targetPlace.address}`);
        } catch {
          prompt('식당 주소:', targetPlace.address);
        }
      }
    });

    const copyDocBtn = document.createElement('button');
    copyDocBtn.type = 'button';
    copyDocBtn.className = 'link sub';
    copyDocBtn.textContent = '📄 기안·품의 문구 복사';
    copyDocBtn.addEventListener('click', async () => {
      const docText = buildOfficialDocDraftText(place, {
        criteria: this.lastFilterResult?.criteria || {},
        mode: this.state.mode
      });
      try {
        await navigator.clipboard.writeText(docText);
        this.showToast('에듀파인 품의·기안문용 식당 내역을 복사했어요!');
      } catch {
        prompt('에듀파인 품의·기안문용 문구:', docText);
      }
    });

    const qrBtn = document.createElement('button');
    qrBtn.type = 'button';
    qrBtn.className = 'link sub';
    qrBtn.textContent = '📱 이 식당 공개 QR 보기';
    qrBtn.addEventListener('click', () => {
      const shareRes = buildPublicShareUrl({
        restaurantId: place.id,
        region: place.regionCode || this.state.regionCode,
        mode: this.state.mode
      });
      if (shareRes.valid) {
        this.openPublicQrModal(shareRes.url, `${place.name} (${place.city || place.regionCode})`);
      }
    });

    const addEventBtn = document.createElement('button');
    addEventBtn.type = 'button';
    addEventBtn.className = 'link';
    addEventBtn.textContent = '📋 내 행사에 후보로 담기';
    addEventBtn.addEventListener('click', () => {
      this.handleAddPlaceToActiveEvent(place);
    });

    const reportBtn = document.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'link sub';
    reportBtn.textContent = '🚩 정보 오류·폐업 제보';
    reportBtn.addEventListener('click', () => this.openReportDraftModal(place));

    // 주 버튼은 '내 행사에 담기' 하나, 나머지는 더보기 메뉴로
    this.openModal(`${place.name} — 단체·상세 정보`, body, [this.buildMoreMenu('⋯ 더보기', [copyDocBtn, qrBtn, reportBtn]), addEventBtn], modalOptions);
  }

  async openCandidateCompareModal(placesOverride = null) {
    let places = placesOverride;
    if (!places) {
      const resolved = await this.repository.resolveMultipleRestaurantsByIds(this.state.compareIds);
      places = resolved.filter(r => r.status === 'found' && r.restaurant).map(r => r.restaurant);
    }

    const body = renderCandidateComparisonContent(
      places,
      this.lastFilterResult?.criteria || {},
      {
        onRemoveCompare: id => {
          this.state.compareIds = this.state.compareIds.filter(cid => cid !== String(id));
          this.updateCompareBarUi();
          this.applyFilters(false);
          this.openCandidateCompareModal();
        },
        onAddToEvent: place => this.handleAddPlaceToActiveEvent(place)
      }
    );

    const voteTextBtn = document.createElement('button');
    voteTextBtn.type = 'button';
    voteTextBtn.className = 'link';
    voteTextBtn.textContent = '🗳️ 메신저 투표 문구 복사';
    voteTextBtn.addEventListener('click', async () => {
      if (!places || places.length === 0) {
        this.showToast(' 먼저 식당을 비교함에 담아 주세요.');
        return;
      }
      const shareRes = buildPublicShareUrl({
        restaurantIds: this.state.compareIds,
        region: this.state.regionCode,
        mode: this.state.mode
      });
      const voteText = buildMessengerVoteText(places, {
        mode: this.state.mode,
        region: this.state.regionCode,
        criteria: this.lastFilterResult?.criteria || {},
        shareUrl: shareRes.valid ? shareRes.url : APP_BASE
      });
      try {
        await navigator.clipboard.writeText(voteText);
        this.showToast('쿨메신저·단톡방 투표용 문구와 비교 링크를 복사했어요!');
      } catch {
        prompt('메신저 투표용 문구:', voteText);
      }
    });

    const shareCompareBtn = document.createElement('button');
    shareCompareBtn.type = 'button';
    shareCompareBtn.className = 'link sub';
    shareCompareBtn.textContent = '🔗 비교 후보 링크 복사';
    shareCompareBtn.addEventListener('click', async () => {
      const shareRes = buildPublicShareUrl({ restaurantIds: this.state.compareIds });
      if (!shareRes.valid) {
        this.downloadJsonFile('ysk-food-public-candidates.json', JSON.stringify(shareRes.fallbackCandidateExport, null, 2));
        this.showToast(shareRes.message);
        return;
      }
      try {
        await navigator.clipboard.writeText(shareRes.url);
        this.showToast('비교 후보 공개 링크를 복사했어요.');
      } catch {
        prompt('비교 후보 공개 링크:', shareRes.url);
      }
    });

    const qrCompareBtn = document.createElement('button');
    qrCompareBtn.type = 'button';
    qrCompareBtn.className = 'link sub';
    qrCompareBtn.textContent = '📱 비교 후보 QR 보기';
    qrCompareBtn.addEventListener('click', () => {
      const shareRes = buildPublicShareUrl({
        restaurantIds: this.state.compareIds,
        region: this.state.regionCode,
        mode: this.state.mode
      });
      if (shareRes.valid) {
        this.openPublicQrModal(shareRes.url, `후보 식당 ${this.state.compareIds.length}곳 비교`);
      }
    });

    const hasPlaces = () => {
      if (places && places.length) return true;
      this.showToast('먼저 식당을 비교함에 담아 주세요.');
      return false;
    };
    const criteria = this.lastFilterResult?.criteria || {};

    const inquiryAllBtn = document.createElement('button');
    inquiryAllBtn.type = 'button';
    inquiryAllBtn.className = 'link';
    inquiryAllBtn.textContent = '📞 후보 전체 문의 문구 복사';
    inquiryAllBtn.addEventListener('click', async () => {
      if (!hasPlaces()) return;
      const text = buildCandidateInquiryText(places, criteria);
      try {
        await navigator.clipboard.writeText(text);
        this.showToast(`후보 ${places.length}곳의 전화번호와 단체식사 문의 문구를 복사했어요.`);
      } catch {
        prompt('후보 전체 문의 문구:', text);
      }
    });

    const csvBtn = document.createElement('button');
    csvBtn.type = 'button';
    csvBtn.className = 'link sub';
    csvBtn.textContent = '📊 엑셀(CSV)로 저장';
    csvBtn.addEventListener('click', () => {
      if (!hasPlaces()) return;
      const today = getKoreaDateTimeParts(new Date())?.dateStr || 'today';
      this.downloadTextFile(`식당후보비교-${today}.csv`, buildCandidateCsv(places), 'text/csv;charset=utf-8');
      this.showToast('비교 후보를 엑셀에서 열 수 있는 CSV 파일로 저장했어요.');
    });

    const printCompareBtn = document.createElement('button');
    printCompareBtn.type = 'button';
    printCompareBtn.className = 'link sub';
    printCompareBtn.textContent = '🖨️ 비교표 인쇄 / PDF 저장';
    printCompareBtn.addEventListener('click', () => {
      if (!hasPlaces()) return;
      this.printCandidateComparison(places, criteria);
    });

    // 주 버튼은 '문의 문구 복사' 하나, 나머지는 내보내기·공유 메뉴로
    inquiryAllBtn.className = 'link';
    this.openModal('⚖️ 후보 식당 비교 (최대 3곳)', body, [
      this.buildMoreMenu('📤 내보내기·공유', [voteTextBtn, csvBtn, printCompareBtn, shareCompareBtn, qrCompareBtn]),
      inquiryAllBtn
    ]);
  }

  /**
   * 화면 폭에 맞춰 이용 모드·행사 종류·기준점 선택 위치를 바꾼다.
   * PC: 모드 버튼 → 머리줄, 행사 종류·기준점 → 검색 줄 / 휴대폰: 원래 자리(설정 창)
   */
  arrangeDesktopControls() {
    const tabs = document.querySelector('.mode-tabs');
    const selectors = document.querySelector('.mode-Selectors');
    const modeBar = document.querySelector('.mode-bar');
    const header = document.querySelector('header');
    const searchBox = document.querySelector('.search-box');
    if (!tabs || !selectors || !modeBar || !header || !searchBox) return;
    if (!this.modeControlsHome) this.modeControlsHome = { tabsNext: tabs.nextSibling, guide: document.getElementById('preset-guide-note') };
    const desktop = !this.mobileQuery.matches;
    document.documentElement.classList.toggle('desk-compact', desktop);
    if (desktop) {
      if (tabs.parentElement !== header) header.insertBefore(tabs, header.querySelector('.head-menu-btn'));
      if (selectors.parentElement !== searchBox) searchBox.appendChild(selectors);
    } else {
      if (tabs.parentElement !== modeBar) modeBar.insertBefore(tabs, modeBar.firstChild);
      if (selectors.parentElement !== modeBar) modeBar.insertBefore(selectors, this.modeControlsHome.guide || null);
    }
  }

  /** 창 아래 버튼 여러 개를 하나로 묶는 펼침 메뉴 (위로 열림) */
  buildMoreMenu(label, buttons = []) {
    const menu = document.createElement('details');
    menu.className = 'modal-more-menu';
    const summary = document.createElement('summary');
    summary.className = 'link sub';
    summary.textContent = label;
    menu.appendChild(summary);
    const list = document.createElement('div');
    list.className = 'modal-more-list';
    for (const btn of buttons.filter(Boolean)) {
      btn.classList.remove('link');
      btn.classList.add('modal-more-item');
      btn.addEventListener('click', () => { menu.open = false; });
      list.appendChild(btn);
    }
    menu.appendChild(list);
    return menu;
  }

  /** 비교 후보를 한 장짜리 표로 인쇄 (항목이 행, 식당이 열) */
  printCandidateComparison(places, criteria = {}) {
    const rows = buildCandidateExportRows(places);
    const sheet = document.createElement('div');
    sheet.className = 'teacher-print-sheet';
    const h2 = document.createElement('h2');
    h2.textContent = '단체 식사 후보 식당 비교표';
    sheet.appendChild(h2);
    const meta = document.createElement('p');
    meta.className = 'teacher-print-meta';
    const mw = criteria.mealWindow;
    meta.textContent = [
      `출력일 ${getKoreaDateTimeParts(new Date())?.dateStr || ''}`,
      criteria.totalHeadcount ? `인원 ${criteria.totalHeadcount}명` : null,
      criteria.budgetPerPersonKRW ? `1인 예산 ${criteria.budgetPerPersonKRW.toLocaleString('ko-KR')}원` : null,
      mw ? `방문 ${mw.date} ${mw.startTime}~${mw.endTime}` : null,
      criteria.busCount ? `버스 ${criteria.busCount}대` : null
    ].filter(Boolean).join(' · ');
    sheet.appendChild(meta);
    const table = document.createElement('table');
    table.className = 'teacher-print-table';
    const headRow = table.createTHead().insertRow();
    for (const t of ['항목', ...rows.map(r => r.이름)]) {
      const th = document.createElement('th');
      th.textContent = t;
      headRow.appendChild(th);
    }
    const tbody = table.createTBody();
    for (const key of Object.keys(rows[0]).filter(k => k !== '이름')) {
      const tr = tbody.insertRow();
      tr.className = 'teacher-print-row';
      const th = document.createElement('th');
      th.textContent = key;
      tr.appendChild(th);
      for (const r of rows) tr.insertCell().textContent = r[key];
    }
    sheet.appendChild(table);
    const foot = document.createElement('p');
    foot.className = 'teacher-print-footer';
    foot.textContent = "'미확인' 항목은 방문 전 식당에 전화로 확인해 주세요. 자료: 전국 맛집 지도 (카카오맵 장소 정보 기준)";
    sheet.appendChild(foot);

    let printRoot = document.getElementById('teacher-print-root');
    if (!printRoot) {
      printRoot = document.createElement('section');
      printRoot.id = 'teacher-print-root';
      printRoot.className = 'print-only-section';
      document.body.appendChild(printRoot);
    }
    printRoot.innerHTML = '';
    printRoot.appendChild(sheet);
    window.print();
  }

  openAmbiguousLegacyPlaceModal(placeName, candidates = []) {
    const wrap = document.createElement('div');
    const p = document.createElement('p');
    p.textContent = `'${placeName}' 이름과 일치하는 식당 후보가 ${candidates.length}곳 있습니다. 지점·지역을 확인해 선택해 주세요.`;
    wrap.appendChild(p);

    const ul = document.createElement('ul');
    ul.className = 'detail-menu-list';
    for (const c of candidates) {
      const li = document.createElement('li');
      li.className = 'detail-menu-item';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.textContent = `${c.name} (${c.regionName || c.regionCode}) — ${c.address || c.id}`;
      btn.addEventListener('click', async () => {
        this.closeModal({ keepHistory: true });
        const urlRes = buildPublicShareUrl({ restaurantId: c.id });
        if (urlRes.valid) {
          history.replaceState({ yskView: 'detail', restaurantId: c.id, modalEntry: true }, '', urlRes.url);
        }
        await this.applyRouteFromLocation({ isInitialLoad: false, fromPopstate: true });
      });
      li.appendChild(btn);
      ul.appendChild(li);
    }
    wrap.appendChild(ul);
    this.openModal('공유 식당 지점 선택', wrap);
  }

  /**
   * 교무실 PC에서 보던 지역·모드·비교후보·선택식당을 휴대폰으로 바로 이어보는 QR 생성(#10)
   */
  buildCurrentStateQrTarget() {
    const homeEl = document.getElementById('home');
    const isHomeVisible = homeEl && !homeEl.hidden;

    if (isHomeVisible && this.state.compareIds.length === 0 && !this.state.selectedId) {
      return { url: APP_BASE, label: '전국 맛집 지도' };
    }

    const payload = {
      region: this.state.regionCode,
      mode: this.state.mode,
      q: this.state.query,
      category: this.state.category,
      fav: this.state.favOnly,
      open: this.state.openOnly
    };

    let labelParts = [];
    if (this.state.compareIds.length > 0) {
      payload.restaurantIds = this.state.compareIds;
      labelParts.push(`후보 비교 ${this.state.compareIds.length}곳`);
    } else if (this.state.selectedId) {
      payload.restaurantId = this.state.selectedId;
      const selPlace = this.currentRestaurants.find(p => String(p.id) === String(this.state.selectedId));
      labelParts.push(selPlace ? selPlace.name : '선택 식당');
    } else {
      const regMeta = this.repository.getRegionMeta(this.state.regionCode);
      const regName = regMeta ? regMeta.name : (REGION_GROUPS[this.state.regionCode]?.label || '전국 전체');
      labelParts.push(regName);
      if (this.state.mode === 'school') labelParts.push('학교 단체식사');
      else if (this.state.mode === 'athlete') labelParts.push('선수단 식사');
      if (this.state.query) labelParts.push(`'${this.state.query}'`);
    }

    const shareRes = buildPublicShareUrl(payload);
    if (!shareRes.valid || shareRes.url === APP_BASE) {
      return { url: APP_BASE, label: '전국 맛집 지도' };
    }
    return {
      url: shareRes.url,
      label: `📲 휴대폰 이어보기 (${labelParts.join(' · ')})`
    };
  }

  openPublicQrModal(url = APP_BASE, label = '전국 맛집 지도') {
    const box = document.createElement('div');
    box.style.textAlign = 'center';
    const nameP = document.createElement('p');
    nameP.style.fontWeight = '700';
    nameP.textContent = label;
    const svgWrap = document.createElement('div');
    svgWrap.innerHTML = buildPublicQrSvg(url, label);
    const urlP = document.createElement('p');
    urlP.style.wordBreak = 'break-all';
    urlP.style.fontFamily = 'monospace';
    urlP.textContent = url;
    const hint = document.createElement('p');
    hint.className = 'detail-sub-note';
    hint.textContent = url === APP_BASE
      ? '휴대폰 카메라로 스캔하면 전국 맛집 지도 첫 화면이 열립니다.'
      : '교무실 PC에서 고른 후보 식당·지역·모드 설정이 휴대폰에 그대로 이어서 열립니다. (개인 메모 미포함)';
    box.append(nameP, svgWrap, urlP, hint);

    const footerBtns = [];
    if (url !== APP_BASE) {
      const switchHomeBtn = document.createElement('button');
      switchHomeBtn.type = 'button';
      switchHomeBtn.className = 'link sub';
      switchHomeBtn.textContent = '🏠 기본 앱 첫 화면 QR 보기';
      switchHomeBtn.addEventListener('click', () => this.openPublicQrModal(APP_BASE, '전국 맛집 지도'));
      footerBtns.push(switchHomeBtn);
    }
    this.openModal('📱 카메라로 찍어서 들어와요', box, footerBtns);
  }

  /**
   * 내 행사(PersonalEvent) 관리·견적·확인·인솔 인쇄·백업·공유 사본·오프라인 준비 모달(FR07, FR08, FR09)
   */
  async openPersonalEventsModal() {
    this.personalEvents = await this.storageManager.listEvents();
    const wrap = document.createElement('div');
    wrap.className = 'event-manager-wrap';

    // 상단 액션 바: 새 행사 만들기, 백업 내보내기, 백업/공유 파일 가져오기, 오프라인 준비
    const topBar = document.createElement('div');
    topBar.className = 'event-top-actions';

    const newEvBtn = document.createElement('button');
    newEvBtn.type = 'button';
    newEvBtn.className = 'link';
    newEvBtn.textContent = '➕ 새 행사 계획 만들기';
    newEvBtn.addEventListener('click', async () => {
      const ev = createNewPersonalEvent({
        ...this.eventDefaultsFromCriteria(),
        title: `단체식사 계획 (${this.personalEvents.length + 1})`,
        eventType: this.state.presetId || (this.state.mode === 'athlete' ? 'training_camp' : 'field_trip')
      });
      const res = await this.storageManager.saveEvent(ev, 0);
      if (res.saved && res.event) {
        this.personalEvents.push(res.event);
        this.activeEventId = res.event.id;
      } else {
        this.personalEvents.push(ev);
        this.activeEventId = ev.id;
      }
      this.updatePersonalEventHeaderBadge();
      this.openPersonalEventsModal();
    });

    const backupBtn = document.createElement('button');
    backupBtn.type = 'button';
    backupBtn.className = 'link sub';
    backupBtn.textContent = '💾 전체 백업(JSON) 내보내기';
    backupBtn.addEventListener('click', async () => {
      const { serializedJson } = await this.storageManager.exportBackupEnvelope(this.uiState);
      this.downloadJsonFile(`ysk-food-backup-${new Date().toISOString().slice(0, 10)}.json`, serializedJson);
      this.showToast('복구용 전체 백업 JSON 파일을 내려받았어요.');
    });

    const importLabel = document.createElement('label');
    importLabel.className = 'link sub';
    importLabel.style.cursor = 'pointer';
    importLabel.textContent = '📂 백업·공유 사본 가져오기';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.hidden = true;
    fileInput.addEventListener('change', async e => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const res = await this.storageManager.importEnvelope(text, { duplicatePolicy: 'separate_copy' });
      if (!res.imported) {
        alert(`가져오기 실패: ${(res.errors || [res.message]).join('\n')}`);
        return;
      }
      this.showToast(res.message || '가져오기를 완료했어요.');
      this.personalEvents = await this.storageManager.listEvents();
      this.updatePersonalEventHeaderBadge();
      this.openPersonalEventsModal();
    });
    importLabel.appendChild(fileInput);

    const offlineBtn = document.createElement('button');
    offlineBtn.type = 'button';
    offlineBtn.className = 'link sub';
    offlineBtn.textContent = '📶 오프라인 열람 준비 확인';
    offlineBtn.addEventListener('click', async () => {
      const activeEv = this.personalEvents.find(e => e.id === this.activeEventId) || null;
      const offRes = await verifyOfflineReadiness({
        storageManager: this.storageManager,
        eventToSave: activeEv
      });
      alert(`${offRes.message}\n\n${offRes.limitationsNotice || ''}`);
    });

    topBar.append(newEvBtn);
    const manageMenu = extra => this.buildMoreMenu('⋯ 백업·공유', [...extra, backupBtn, importLabel, offlineBtn]);

    const syncNote = document.createElement('p');
    syncNote.className = 'detail-sub-note';
    syncNote.textContent = 'ℹ️ 행사 계획은 이 기기의 브라우저에만 저장됩니다. 다른 기기로 옮기려면 [⋯ 백업·공유]에서 파일로 내보내세요.';

    if (this.personalEvents.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = '아직 만든 행사 계획이 없습니다. [➕ 새 행사 계획 만들기]를 누르거나 식당 목록에서 [📋 행사에 담기]를 눌러 시작해 보세요.';
      wrap.append(empty, topBar, syncNote);
      this.openModal('📅 내 행사 식사 일정·견적 관리', wrap, [manageMenu([])]);
      return;
    }

    const activeEvent = this.personalEvents.find(e => e.id === this.activeEventId) || this.personalEvents[0];
    this.activeEventId = activeEvent.id;

    // 행사 선택 탭
    const evSelectRow = document.createElement('div');
    evSelectRow.className = 'event-tabs';
    for (const ev of this.personalEvents) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `filter-btn${ev.id === activeEvent.id ? ' active' : ''}`;
      b.textContent = ev.title;
      b.addEventListener('click', () => {
        this.activeEventId = ev.id;
        this.openPersonalEventsModal();
      });
      evSelectRow.appendChild(b);
    }
    newEvBtn.className = 'link sub';
    newEvBtn.textContent = '➕ 새 행사';
    evSelectRow.appendChild(newEvBtn);
    wrap.appendChild(evSelectRow);
    const todayStr = getKoreaDateTimeParts(new Date())?.dateStr || '';

    // 현재 행사의 끼니 목록 및 상태 표시
    for (const mp of activeEvent.mealPlans || []) {
      const card = document.createElement('div');
      card.className = 'meal-plan-card';

      const statusEval = evaluateMealPlanStatus(mp);
      const costEval = evaluateMealPlanCost(mp);
      const selectedCand = (mp.candidateRecords || []).find(c => c.id === mp.selectedCandidateId);

      // 공용 데이터 변경 여부 대조(AC20)
      let publicDiffBanner = null;
      if (selectedCand?.restaurantSnapshot) {
        const currentPub = this.currentRestaurants.find(r => r.id === selectedCand.restaurantId);
        const diffCheck = detectPublicDataChangesAgainstSnapshot(
          selectedCand.restaurantSnapshot,
          currentPub ? { status: 'found', restaurant: currentPub } : { status: 'not_in_region' }
        );
        if (diffCheck.hasDiff) {
          publicDiffBanner = document.createElement('div');
          publicDiffBanner.className = 'detail-notice';
          publicDiffBanner.textContent = `⚠️ ${diffCheck.message} (${diffCheck.diffs.join(' / ')})`;
        }
      }

      const head = document.createElement('div');
      head.className = 'meal-card-head';
      const slotLabel = String(mp.label || '').replace(mp.date, '').trim() || { breakfast: '조식', lunch: '중식', dinner: '석식' }[mp.mealSlot] || '';
      head.textContent = `${mp.date} ${slotLabel} ${(mp.plannedStart || '').slice(11, 16)}~${(mp.plannedEnd || '').slice(11, 16)}`;
      const statusBadge = document.createElement('span');
      statusBadge.className = 'badge fresh-info';
      statusBadge.textContent = statusEval.statusLabel;
      head.appendChild(statusBadge);
      if (mp.date < todayStr) {
        const pastBadge = document.createElement('span');
        pastBadge.className = 'badge stale-warn';
        pastBadge.textContent = '지난 날짜';
        head.appendChild(pastBadge);
      }
      card.appendChild(head);
      const diners = calculateDinersSummary(mp.diners);
      const factRow = document.createElement('p');
      factRow.className = 'meal-facts';
      factRow.textContent = diners.totalDiners > 0
        ? `총 ${diners.totalDiners.toLocaleString()}명 (${mp.diners.filter(d => d.count > 0).map(d => `${d.label} ${d.count}`).join(', ')})${mp.busCount ? ` · 버스 ${mp.busCount}대` : ''} · ${costEval.displayLabel}`
        : '인원을 적으면 예상 식비를 계산해요.';
      card.appendChild(factRow);
      if (publicDiffBanner) card.appendChild(publicDiffBanner);

      const candInfo = document.createElement('p');
      candInfo.className = 'detail-sub';
      candInfo.textContent = mp.providerType === 'lodging'
        ? `제공 방식: 숙소 제공 식사 (${mp.lodgingSnapshot?.name || '숙소'})`
        : selectedCand
          ? `선택 식당: ${selectedCand.restaurantSnapshot?.name || selectedCand.restaurantId} (후보 총 ${(mp.candidateRecords || []).length}곳)`
          : '아직 선택된 식당 후보가 없습니다. 지도·목록에서 식당을 담아 주세요.';
      card.appendChild(candInfo);

      const actionRow = document.createElement('div');
      actionRow.className = 'place-links';

      // 문의 문구 복사(FR07)
      const copyInqBtn = document.createElement('button');
      copyInqBtn.type = 'button';
      copyInqBtn.className = 'link sub';
      copyInqBtn.textContent = '📋 식당 문의 문구 복사';
      copyInqBtn.addEventListener('click', async () => {
        const text = generateRestaurantInquiryText({
          eventTitle: activeEvent.title,
          date: mp.date,
          startTime: (mp.plannedStart || '').slice(11, 16),
          endTime: (mp.plannedEnd || '').slice(11, 16),
          diners: mp.diners,
          orderLines: selectedCand?.orderDraft?.orderLines || [],
          busCount: mp.busCount
        });
        try {
          await navigator.clipboard.writeText(text);
          this.showToast('식당 문의 문구를 복사했어요.');
        } catch {
          prompt('식당 문의 문구:', text);
        }
      });

      // 예약 확정 기록 버튼
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'link sub';
      confirmBtn.textContent = '✅ 예약 확정 기록';
      confirmBtn.addEventListener('click', async () => {
        const recRes = recordMealConfirmation(mp, { kind: 'reservation', quoteId: null, method: 'phone' });
        if (!recRes.recorded) {
          alert(recRes.message);
          return;
        }
        const saveRes = await this.storageManager.saveEvent(activeEvent, activeEvent.revision);
        if (saveRes.saved && saveRes.event) {
          const idx = this.personalEvents.findIndex(e => e.id === activeEvent.id);
          if (idx >= 0) this.personalEvents[idx] = saveRes.event;
        }
        this.openPersonalEventsModal();
      });

      // 다음 날짜로 끼니 복사(FR07)
      const copyDayBtn = document.createElement('button');
      copyDayBtn.type = 'button';
      copyDayBtn.className = 'link sub';
      copyDayBtn.textContent = '📆 다음 날로 식단·인원 복사';
      copyDayBtn.addEventListener('click', async () => {
        const nextDate = addDaysToKoreaDateStr(mp.date, 1) || mp.date;
        const copiedMeal = copyMealPlanToDate(mp, nextDate);
        activeEvent.mealPlans.push(copiedMeal);
        if (!activeEvent.dates.includes(nextDate)) activeEvent.dates.push(nextDate);
        const saveRes = await this.storageManager.saveEvent(activeEvent, activeEvent.revision);
        if (saveRes.saved && saveRes.event) {
          const idx = this.personalEvents.findIndex(e => e.id === activeEvent.id);
          if (idx >= 0) this.personalEvents[idx] = saveRes.event;
        }
        this.showToast(`${nextDate} 날짜로 식단·인원을 복사했어요 (예약 확인 상태는 미확인으로 분리됨).`);
        this.openPersonalEventsModal();
      });

      actionRow.append(copyInqBtn, confirmBtn, copyDayBtn);
      card.append(this.buildMealEditForm(activeEvent, mp), actionRow);
      wrap.appendChild(card);
    }

    // 하단 버튼: 공유용 사본 내보내기(내부 메모 기본 제외 미리보기 - AC23, AC55), 인솔용 인쇄 화면(AC28)
    const shareCopyBtn = document.createElement('button');
    shareCopyBtn.type = 'button';
    shareCopyBtn.className = 'link sub';
    shareCopyBtn.textContent = '📤 공유용 사본 내보내기 (내부 메모 제외)';
    shareCopyBtn.addEventListener('click', () => {
      const shareBuild = buildShareEnvelope(activeEvent, {
        includeSchedule: true,
        includeCandidates: true,
        includeOrderAndAmounts: true,
        includePublicContacts: true,
        includeQuoteHistory: false,
        includeConfirmationHistory: true,
        includeInternalMemos: false
      });
      if (!shareBuild.valid) {
        alert(shareBuild.errors.join('\n'));
        return;
      }
      this.downloadJsonFile(`ysk-food-share-${activeEvent.id}.json`, shareBuild.serializedJson);
      this.showToast('내부 메모를 제외한 공유용 사본 JSON을 내보냈어요.');
    });

    const printBtn = document.createElement('button');
    printBtn.type = 'button';
    printBtn.className = 'link';
    printBtn.textContent = '🖨️ 일정표 인쇄 / PDF';
    printBtn.addEventListener('click', () => {
      this.triggerTeacherPrintView(activeEvent);
    });

    wrap.appendChild(syncNote);
    this.openModal('📅 내 행사 식사 일정·견적 관리', wrap, [manageMenu([shareCopyBtn]), printBtn]);
  }

  triggerTeacherPrintView(personalEvent) {
    let printRoot = document.getElementById('teacher-print-root');
    if (!printRoot) {
      printRoot = document.createElement('section');
      printRoot.id = 'teacher-print-root';
      printRoot.className = 'print-only-section';
      document.body.appendChild(printRoot);
    }
    printRoot.innerHTML = '';
    printRoot.appendChild(buildTeacherPrintViewDom(personalEvent));
    window.print();
  }

  /**
   * 이용 기록 · 식당 제보 초안 작성 및 내보내기 모달(FR05, FR10, AC19, AC32)
   */
  openReportDraftModal(place = null) {
    const today = getKoreaDateTimeParts(new Date())?.dateStr || '';
    const form = document.createElement('form');
    form.className = 'report-draft-form';
    form.innerHTML = `
      <p class="detail-sub-note">⚠️ 제보는 GitHub 이슈 양식으로 보내며 누구나 볼 수 있게 공개됩니다(GitHub 계정 필요). 운영자가 확인한 뒤 지도에 반영합니다. 학생 이름·얼굴·연락처·개별 건강정보는 절대 입력하지 마세요.</p>
      <div class="form-row">
        <label>식당 이름 <input type="text" name="restaurantName" required placeholder="예: 이순신수제버거"></label>
      </div>
      <div class="form-row">
        <label>제보 내용 <textarea name="correctionNote" rows="3" placeholder="폐업·영업시간·전화번호·위치 오류 등을 확인한 날짜·방법과 함께 적어 주세요. 예: 11/8 전화 확인 결과 화요일 정기 휴무"></textarea></label>
      </div>
      <div class="form-row">
        <label>단체 좌석 수 (아는 경우) <input type="text" name="seats" placeholder="예: 80석, 룸 2개(각 20명)"></label>
      </div>
      <details class="report-visit"><summary>🍽️ 단체 이용 후기도 남기기 (선택)</summary>
      <div class="form-row">
        <label>방문일 <input type="date" name="visitDate" value="${today}"></label>
        <label>끼니 구분
          <select name="mealSlot">
            <option value="breakfast">조식</option>
            <option value="lunch" selected>중식</option>
            <option value="dinner">석식</option>
          </select>
        </label>
      </div>
      <div class="form-row">
        <label>단체 인원(명) <input type="number" name="groupSize" min="1" step="1" placeholder="예: 85"></label>
        <label>당시 1인 단가(원) <input type="number" name="unitPriceKRW" min="0" step="100" placeholder="예: 10000"></label>
      </div>
      <div class="form-row">
        <label>주문 메뉴 및 배식·버스 이용 메모 <input type="text" name="menuSummary" placeholder="예: 돈가스 정식, 버스 2대 하차 후 도보 3분"></label>
      </div>
      <div class="form-row check">
        <label><input type="checkbox" name="publicConsent" checked> 운영자 검토 후 익명 단체 이용 기록으로 공개하는 것에 동의합니다 (학교명은 기본 비공개)</label>
      </div>
      </details>
      <div class="form-row">
        <label>참고 링크 (선택, http/https만) <input type="url" name="evidenceUrl" placeholder="https://place.map.kakao.com/..."></label>
      </div>
      <div id="report-draft-status" class="detail-notice" hidden></div>
    `;

    if (place) {
      form.elements.restaurantName.value = place.name || '';
    }
    const restaurantId = place?.id || this.state.selectedId || null;
    const readForm = () => {
      const fd = new FormData(form);
      return Object.fromEntries([...fd.entries()].map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
    };

    const issueBtn = document.createElement('button');
    issueBtn.type = 'button';
    issueBtn.className = 'link';
    issueBtn.textContent = '🚩 GitHub로 제보 보내기';
    issueBtn.addEventListener('click', async () => {
      const f = readForm();
      const statusBox = form.querySelector('#report-draft-status');
      statusBox.hidden = false;
      if (!f.restaurantName) {
        statusBox.textContent = '❌ 식당 이름을 적어 주세요.';
        return;
      }
      const mealLabel = { breakfast: '조식', lunch: '중식', dinner: '석식' }[f.mealSlot] || '';
      const visitLine = f.groupSize || f.unitPriceKRW || f.menuSummary
        ? `[단체 이용 후기] ${f.visitDate || ''} ${mealLabel} · ${f.groupSize ? `${f.groupSize}명` : '인원 미입력'} · ${f.unitPriceKRW ? `1인 ${Number(f.unitPriceKRW).toLocaleString('ko-KR')}원` : '단가 미입력'}${f.menuSummary ? ` · ${f.menuSummary}` : ''}`
        : '';
      const res = buildRestaurantReportIssueUrl({
        restaurantId,
        restaurantName: f.restaurantName,
        regionName: place?.city || '',
        seats: f.seats,
        details: [f.correctionNote, visitLine].filter(Boolean).join('\n\n'),
        evidenceUrl: f.evidenceUrl
      });
      if (!res.valid) {
        statusBox.textContent = `❌ ${res.message}`;
        return;
      }
      await this.storageManager.saveDraft({ type: 'place_correction', payload: { restaurantId, ...f, createdAt: new Date().toISOString() } });
      const win = window.open(res.url, '_blank');
      if (win) win.opener = null;
      statusBox.textContent = win
        ? '✅ GitHub 제보 양식을 새 창에 열었습니다. 내용을 확인하고 [Submit new issue]를 눌러야 전달됩니다.'
        : `✅ 새 창이 막혔습니다. 이 주소를 열어 주세요: ${res.url}`;
    });

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'link sub';
    exportBtn.textContent = '📥 이용 기록 JSON 파일로 저장';
    exportBtn.addEventListener('click', async () => {
      const fd = new FormData(form);
      const draftRes = buildVerifiedReportDraft({
        type: 'visit_record',
        restaurantId: restaurantId || 'unlinked-place',
        restaurantName: fd.get('restaurantName'),
        visitDate: fd.get('visitDate'),
        mealSlot: fd.get('mealSlot'),
        groupSize: fd.get('groupSize'),
        unitPriceKRW: fd.get('unitPriceKRW'),
        menuSummary: fd.get('menuSummary'),
        evidenceUrl: fd.get('evidenceUrl'),
        publicConsent: fd.get('publicConsent') === 'on'
      });

      const statusBox = form.querySelector('#report-draft-status');
      statusBox.hidden = false;
      if (!draftRes.valid) {
        statusBox.textContent = `❌ 입력 오류: ${draftRes.errors.join(' / ')}`;
        return;
      }

      await this.storageManager.saveDraft({
        type: 'visit_record',
        payload: draftRes.publicPreview
      });
      statusBox.textContent = `✅ ${draftRes.statusLabel}`;
      this.downloadJsonFile(`ysk-food-report-draft-${Date.now()}.json`, draftRes.serializedJson);
    });

    this.openModal('✍️ 식당 정보 제보 · 단체 이용 기록', form, [issueBtn, exportBtn]);
  }

  /**
   * 운영자용 데이터 검증·변환·비교 로컬 도구 모달(FR10, Section 4)
   */
  openOperatorDataToolModal() {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <p class="detail-sub-note">🛠️ 운영자 로컬 검증 도구입니다. 구형·신규 CSV 또는 지역 JSON을 검증하고 기존 자료와의 변경점을 비교합니다. 오류 행이 있으면 정상 배포 자료를 덮어쓰지 않고 원인을 안내합니다. (공개 페이지에서 저장소 쓰기 권한을 수행하지 않습니다.)</p>
      <textarea id="op-tool-input" rows="7" style="width:100%;box-sizing:border-box;font-family:monospace;font-size:12px" placeholder="CSV 내용(id,name,city,category,menu,lat,lng,link) 또는 지역 JSON을 붙여넣으세요."></textarea>
      <div id="op-tool-result" class="detail-notice" style="margin-top:10px;white-space:pre-wrap">검증할 데이터를 입력한 뒤 [검증 실행]을 눌러 주세요.</div>
    `;

    const validateBtn = document.createElement('button');
    validateBtn.type = 'button';
    validateBtn.className = 'link';
    validateBtn.textContent = '🔍 데이터 스키마·영구 ID 검증 실행';
    validateBtn.addEventListener('click', () => {
      const raw = wrap.querySelector('#op-tool-input').value.trim();
      const out = wrap.querySelector('#op-tool-result');
      if (!raw) {
        out.textContent = '데이터가 비어 있습니다.';
        return;
      }
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw);
          const vRes = validateRegionDataset(parsed);
          out.textContent = vRes.valid
            ? `✅ 지역 JSON 스키마 검증 통과! (지역: ${parsed.regionCode}, 식당: ${parsed.restaurants.length}곳)`
            : `❌ 스키마 검증 실패 (${vRes.errors.length}건):\n• ${vRes.errors.join('\n• ')}`;
        } catch (err) {
          out.textContent = `❌ JSON 파싱 오류: ${err.message}`;
        }
      } else {
        const bundle = this.repository.getActiveBundle();
        const csvRes = csvToPlaces(raw, {
          legacyAliases: bundle?.legacyAliases || null,
          regions: this.repository.getRegionsList()
        });
        out.textContent = csvRes.valid
          ? `✅ CSV 변환·검증 통과! (정상 식당 ${csvRes.places.length}곳)`
          : `⚠️ CSV 검증 오류 ${csvRes.errors.length}건 (정상 행 ${csvRes.places.length}곳 — 오류 해결 전 배포 중단):\n• ${csvRes.errors.map(e => e.message).join('\n• ')}`;
      }
    });

    this.openModal('🛠️ 데이터 관리 · 스키마 검증 도구', wrap, [validateBtn]);
  }

  downloadTextFile(filename, content, type = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  downloadJsonFile(filename, content) {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  showCoordinateCheckReport() {
    const missing = this.currentRestaurants
      .filter(p => !isMappablePlace(p))
      .map(p => `${p.city || p.regionCode} ${p.name} (${p.id})`);
    this.showBannerAlert(
      `[점검 모드] 현재 선택 지역 내 좌표 미확인 식당: ${missing.length}곳 (목록에는 정상 보존되며 지도 마커에서만 제외됨)`,
      'info'
    );
  }

  // ==========================================================================
  // 정적 DOM 이벤트 및 필터/홈/모바일 뷰 전환 연결
  // ==========================================================================

  renderRegionSelector() {
    const selectEl = document.getElementById('region-select');
    if (!selectEl) return;
    const regions = this.repository.getRegionsList();
    selectEl.innerHTML = '';

    const totalAllCount = regions.reduce((sum, r) => sum + (r.stats?.totalRestaurants ?? 0), 0);

    const natOpt = document.createElement('option');
    natOpt.value = 'nationwide';
    natOpt.textContent = `🌏 전국 전체 (초등·교사·선수단 추천 포함 ${totalAllCount}곳)`;
    selectEl.appendChild(natOpt);

    const groupOptGroup = document.createElement('optgroup');
    groupOptGroup.label = '권역별 묶음 보기';
    for (const [groupKey, groupDef] of Object.entries(REGION_GROUPS)) {
      if (groupKey === 'nationwide' || groupDef.dynamic) continue;
      const gCount = (groupDef.regionCodes || []).reduce((s, rc) => {
        const found = regions.find(r => r.regionCode === rc);
        return s + (found?.stats?.totalRestaurants ?? 0);
      }, 0);
      const opt = document.createElement('option');
      opt.value = groupKey;
      opt.textContent = `${groupDef.label} (${gCount}곳)`;
      groupOptGroup.appendChild(opt);
    }
    selectEl.appendChild(groupOptGroup);

    const indivBySido = new Map();
    const sidoGroupLabel = sido => {
      const s = String(sido || '').trim();
      if (s.includes('서울')) return '서울특별시';
      if (s.includes('경기')) return '경기도';
      if (s.includes('인천')) return '인천광역시';
      if (s.includes('강원')) return '강원특별자치도';
      if (s.includes('대전') || s.includes('세종') || s.includes('충청')) return '대전·세종·충청';
      if (s.includes('대구') || s.includes('경상북')) return '대구·경북';
      if (s.includes('부산') || s.includes('울산') || s.includes('경상남')) return '부산·울산·경남';
      if (s.includes('전북') || s.includes('광주') || s.includes('전라남')) return '전북·광주·전남';
      if (s.includes('제주')) return '제주특별자치도';
      return '기타 지역';
    };
    const sidoOrder = ['서울특별시', '경기도', '인천광역시', '강원특별자치도', '대전·세종·충청', '대구·경북', '부산·울산·경남', '전북·광주·전남', '제주특별자치도', '기타 지역'];
    for (const reg of regions) {
      const grp = sidoGroupLabel(reg.sidoName);
      if (!indivBySido.has(grp)) indivBySido.set(grp, []);
      indivBySido.get(grp).push(reg);
    }
    for (const grpLabel of sidoOrder) {
      const list = indivBySido.get(grpLabel);
      if (!list || list.length === 0) continue;
      const optGroup = document.createElement('optgroup');
      optGroup.label = `${grpLabel} (${list.length}개 지역)`;
      for (const reg of list) {
        const opt = document.createElement('option');
        opt.value = reg.regionCode;
        const count = reg.stats?.totalRestaurants ?? 0;
        opt.textContent = `${reg.name} (${count.toLocaleString()}곳)`;
        optGroup.appendChild(opt);
      }
      selectEl.appendChild(optGroup);
    }

    // '주변 함께 보기' 묶음 선택이 있으면 그 항목도 넣어 값을 맞춘다
    this.syncFilterControlsFromState();
  }

  /**
   * 권역 선택 시 하위 시·군·구 1탭 칩 바 렌더링(#5)
   */
  renderSubregionBar() {
    const bar = document.getElementById('subregion-bar');
    if (!bar) return;

    const code = this.state.regionCode;
    const regions = this.repository.getRegionsList();
    if (!regions.length || !code || code === 'nationwide') {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    // 현재 선택 코드가 속한 대표 권역 찾기
    const primaryGroups = ['seoul-metro', 'gb-all', 'pk-all', 'gw-all', 'cc-all', 'honam-west', 'all'];
    let parentGroupKey = null;
    if (primaryGroups.includes(code)) {
      parentGroupKey = code;
    } else if (REGION_GROUPS[code]?.dynamic && REGION_GROUPS[code]?.baseRegionCode) {
      const baseCode = REGION_GROUPS[code].baseRegionCode;
      parentGroupKey = primaryGroups.find(gk => (REGION_GROUPS[gk]?.regionCodes || []).includes(baseCode)) || null;
    } else {
      parentGroupKey = primaryGroups.find(gk => (REGION_GROUPS[gk]?.regionCodes || []).includes(code)) || null;
    }

    if (!parentGroupKey) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    const groupDef = REGION_GROUPS[parentGroupKey];
    const memberCodes = groupDef?.regionCodes || [];
    const memberRegs = memberCodes
      .map(rc => regions.find(r => r.regionCode === rc))
      .filter(r => r && (r.stats?.totalRestaurants ?? 0) > 0)
      .sort((a, b) => (b.stats?.totalRestaurants ?? 0) - (a.stats?.totalRestaurants ?? 0));

    if (memberRegs.length <= 1) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }

    bar.innerHTML = '';

    const makeChip = (targetCode, label, active) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `subregion-chip${active ? ' active' : ''}`;
      btn.setAttribute('aria-pressed', String(active));
      btn.textContent = label;
      btn.addEventListener('click', async () => {
        if (this.state.regionCode === targetCode) return;
        this.clearMapBoundsFilter();
        this.state.regionCode = targetCode;
        this.state.visibleLimit = PAGE_SIZE;
        this.syncFilterControlsFromState();
        const loadRes = await this.loadSelectedRegionData(targetCode);
        if (loadRes?.stale) return;
        this.applyFilters(true);
      });
      return btn;
    };

    const groupTotal = memberRegs.reduce((s, r) => s + (r.stats?.totalRestaurants ?? 0), 0);
    bar.appendChild(makeChip(parentGroupKey, `${groupDef.shortLabel || groupDef.label} 전체 (${groupTotal.toLocaleString()})`, code === parentGroupKey));

    // 같은 권역 내 shortName이 겹치는 지역(예: 인천 중구·송도 vs 인천 기타)은 정식 명칭으로 구분 표시
    const shortNameFreq = new Map();
    for (const reg of memberRegs) {
      const sn = reg.shortName || reg.name;
      shortNameFreq.set(sn, (shortNameFreq.get(sn) || 0) + 1);
    }

    for (const reg of memberRegs) {
      const baseShort = reg.shortName || reg.name;
      const chipName = (shortNameFreq.get(baseShort) || 0) > 1 ? reg.name : baseShort;
      const cnt = reg.stats?.totalRestaurants ?? 0;
      bar.appendChild(makeChip(reg.regionCode, `${chipName} ${cnt}`, code === reg.regionCode));
    }

    // '주변 함께 보기'(또는 '○○만 보기')는 따로 줄을 만들지 않고 이 줄 맨 앞에 둔다
    const toggle = this.getNearbyToggle();
    if (toggle) {
      const nb = document.createElement('button');
      nb.type = 'button';
      nb.className = 'subregion-chip nearby-chip nearby-region-btn';
      nb.textContent = toggle.label;
      nb.addEventListener('click', () => this.switchToNearbyToggle(toggle.targetCode));
      bar.insertBefore(nb, bar.firstChild);
    }
    const nearbyRow = document.getElementById('nearby-region-bar');
    if (nearbyRow) nearbyRow.hidden = Boolean(toggle);

    bar.hidden = false;
  }

  renderReferencePointSelector() {
    const selectEl = document.getElementById('ref-point-select');
    if (!selectEl) return;
    selectEl.innerHTML = '<option value="">📍 기준점 없음 (추천·적합도순)</option>';
    for (const v of this.currentVenues) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `📍 [${v.typeLabel || '시설'}] ${v.name}`;
      selectEl.appendChild(opt);
    }
  }

  renderCategoryButtons() {
    const group = document.getElementById('category-group');
    if (!group) return;
    const categories = getCategoriesForMode(this.currentRestaurants, this.state.mode);

    // 만약 이전에 선택한 카테고리(예: 포차·술집, 카페·디저트)가 현재 모드(학교 단체식사·선수단 식사)에서 제외된 경우 'all'로 자동 복귀
    if (this.state.category !== 'all' && !categories.includes(this.state.category)) {
      this.state.category = 'all';
    }

    group.innerHTML = '';
    ['all', ...categories].forEach(cat => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = cat === this.state.category;
      btn.className = `filter-btn category${isActive ? ' active' : ''}`;
      btn.dataset.category = cat;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.textContent = cat === 'all' ? '전체 식사종류' : cat;
      btn.addEventListener('click', () => {
        this.state.category = cat;
        this.state.visibleLimit = PAGE_SIZE;
        this.renderCategoryButtons();
        this.applyFilters(true);
      });
      group.appendChild(btn);
    });
  }

  renderLegend() {
    const legend = document.getElementById('legend');
    if (!legend) return;
    legend.innerHTML = '';

    let entries = [];
    if (this.state.regionCode === 'nationwide') {
      entries = [
        ['서울·수도권', REGION_COLORS['seoul-jongno']],
        ['강원', REGION_COLORS['gw-gangneung']],
        ['대전·충청', REGION_COLORS['daejeon-yuseong']],
        ['대구·경북', REGION_COLORS['gb-gyeongju']],
        ['부산·울산·경남', REGION_COLORS['busan-haeundae']],
        ['전북·광주·전남', REGION_COLORS['jb-jeonju']],
        ['제주', REGION_COLORS['jj-jeju']]
      ];
    } else if (this.state.regionCode === 'all') {
      entries = [
        ['여수', REGION_COLORS['여수']],
        ['순천', REGION_COLORS['순천']],
        ['광양', REGION_COLORS['광양']]
      ];
    } else {
      const cities = [...new Set(this.currentRestaurants.map(p => p.city || p.regionCode).filter(Boolean))].slice(0, 6);
      entries = cities.map(c => [c, getRegionColor(c)]);
    }

    for (const [label, color] of entries) {
      const span = document.createElement('span');
      span.style.setProperty('--c', color);
      span.textContent = label;
      legend.appendChild(span);
    }
  }

  renderHomeStats() {
    const regions = this.repository.getRegionsList();
    const byRegionCode = {};
    for (const reg of regions) {
      byRegionCode[reg.regionCode] = reg.stats?.totalRestaurants ?? 0;
    }

    const byCity = {};
    this.currentRestaurants.forEach(p => {
      const key = p.city || p.regionCode;
      byCity[key] = (byCity[key] || 0) + 1;
    });

    document.querySelectorAll('[data-count-city]').forEach(t => {
      const city = t.dataset.countCity;
      const count = byCity[city] || 0;
      t.textContent = `${city} · ${count}곳`;
    });

    // 홈 권역 타일: 권역 묶음 / 개별 지역 맛집 수
    document.querySelectorAll('[data-count-region]').forEach(t => {
      t.textContent = String(byRegionCode[t.dataset.countRegion] ?? 0);
    });
    const groupTotals = {};
    document.querySelectorAll('[data-count-group]').forEach(t => {
      // 권역 묶음이 아니면(예: 제주) 그 지역 하나로 센다
      const codes = REGION_GROUPS[t.dataset.countGroup]?.regionCodes || [t.dataset.countGroup];
      const total = codes.reduce((sum, rc) => sum + (byRegionCode[rc] ?? 0), 0);
      groupTotals[t.dataset.countGroup] = total;
      t.textContent = total.toLocaleString();
    });
    // 권역 막대 길이: 가장 많은 권역을 100%로
    const maxGroup = Math.max(1, ...Object.values(groupTotals));
    document.querySelectorAll('[data-bar-group]').forEach(bar => {
      const total = groupTotals[bar.dataset.barGroup] ?? 0;
      bar.style.width = `${Math.max(3, Math.round((total / maxGroup) * 100))}%`;
    });

    const totalAllCount = regions.reduce((sum, r) => sum + (r.stats?.totalRestaurants ?? 0), 0);
    const elemVerifiedCount = regions.reduce((sum, r) => sum + (r.stats?.groupVerifiedCount ?? 0), 0);

    const totalEl = document.getElementById('home-total');
    if (totalEl) totalEl.textContent = `${totalAllCount.toLocaleString()}곳`;
    const groupChipText = document.getElementById('home-group-text');
    if (groupChipText && elemVerifiedCount > 0) groupChipText.textContent = `단체석 ${elemVerifiedCount.toLocaleString()}곳`;

    const leadEl = document.getElementById('home-lead');
    if (leadEl) {
      // 단체 수용이 실제로 확인된 식당이 있을 때만 그 수를 적는다
      const groupText = elemVerifiedCount > 0 ? ` · 단체석 있음 ${elemVerifiedCount}곳` : '';
      leadEl.textContent = `전국 초등학교 현장체험학습·수학여행·선수단 식사 준비를 한 곳에서. (전국 ${regions.length}개 지역 총 ${totalAllCount}곳 · 카카오맵 영업 확인${groupText})`;
    }

    // 식당 자료를 아직 받지 않은 첫 화면에서는 수 없이 버튼만 보여 준다
    const liveBtn = document.getElementById('home-live');
    const liveText = document.getElementById('home-live-text');
    if (this.currentRestaurants.length) {
      const openCount = this.currentRestaurants.filter(p => getOpenStatus(p) === true).length;
      if (liveText) liveText.textContent = `지금 영업 중 ${openCount}곳`;
      if (liveBtn) liveBtn.hidden = openCount === 0;
    } else {
      if (liveText) liveText.textContent = '지금 영업 중인 곳';
      if (liveBtn) liveBtn.hidden = false;
    }

    const catsBox = document.getElementById('home-cats');
    if (catsBox) {
      catsBox.innerHTML = '';
      const HOME_CATS = [
        ['양식·일식', '🍛', '돈가스·카레'],
        ['고기', '🥩', '불고기·떡갈비'],
        ['백반·한식', '🍚', '백반·비빔밥'],
        ['국밥·탕', '🍲', '갈비탕·설렁탕'],
        ['면', '🍜', '칼국수·만두'],
        ['한정식', '🍱', '단체 반상'],
        ['닭요리', '🍗', '삼계탕·닭갈비'],
        ['분식·중식', '🥟', '짜장·탕수육']
      ];
      HOME_CATS.forEach(([cat, icon, label]) => {
        const n = this.currentRestaurants.filter(p => p.category === cat).length;
        if (!n) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'home-cat';
        const iconB = document.createElement('b');
        iconB.setAttribute('aria-hidden', 'true');
        iconB.textContent = icon;
        const labelText = document.createTextNode(label);
        const countSpan = document.createElement('span');
        countSpan.textContent = `${n}곳`;
        btn.append(iconB, labelText, countSpan);
        btn.addEventListener('click', () => this.openMapFromHome({ category: cat }));
        catsBox.appendChild(btn);
      });
    }
  }

  async openMapFromHome(options = {}) {
    // 홈 이력을 지도 주소로 덮지 않고 지도 이력을 새로 넣는다 (뒤로가기로 홈에 돌아오게)
    const token = (this.routeToken = (this.routeToken || 0) + 1);
    this.routing = true;
    history.pushState({ yskView: 'map' }, '', window.location.href);
    try {
      await this.openMapWithOptions(options);
    } finally {
      if (token === this.routeToken) {
        this.routing = false;
        this.syncUrlFromState();
      }
    }
  }

  async openMapWithOptions({ regionCode, city, category, query, openOnly, mode, presetId, needs } = {}) {
    this.userDismissedHome = true;
    const homeEl = document.getElementById('home');
    if (homeEl) homeEl.hidden = true;

    const cityMap = {
      '서울': 'seoul-metro',
      '수원': 'gyeonggi-suwon',
      '인천': 'incheon-junggu',
      '강릉': 'gw-all',
      '춘천': 'gw-chuncheon',
      '대전': 'cc-all',
      '공주': 'cn-gongju',
      '경주': 'gb-all',
      '대구': 'daegu-junggu',
      '부산': 'pk-all',
      '통영': 'gn-tongyeong',
      '전주': 'honam-west',
      '광주': 'gj-donggu',
      '목포': 'jn-mokpo',
      '고흥': 'jn-goheung',
      '제주': 'jj-jeju',
      '여수': 'jn-yeosu',
      '순천': 'jn-suncheon',
      '광양': 'jn-gwangyang'
    };
    if (mode) this.state.mode = mode;
    if (presetId) {
      this.applyPresetSettings(presetId);
    } else {
      this.applyPresetSettings('');
    }
    // 홈에서 단체석 같은 빠른 조건을 고르면 저장해 둔 조건 대신 그것만 쓴다
    if (needs?.length) this.criteriaRestored = true;
    else this.restoreGroupCriteria();
    // 홈 빠른 조건(예: 단체석)은 이전 선택과 겹치지 않게 초기화 후 설정 칩도 함께 켠다
    ['groupSeatRequired', 'busParkingRequired', 'reservationRequired', 'parkingRequired', 'lunchboxRequired'].forEach(k => {
      this.state.groupCriteria[k] = false;
    });
    (needs || []).forEach(need => {
      this.state.groupCriteria[need] = true;
    });

    const allVenues = this.repository.getAllLoadedVenues();
    const matchedVenue = query ? matchVenueFromQuery(query, allVenues.length ? allVenues : this.currentVenues) : null;
    const nextRegion = regionCode || (city && cityMap[city]) || matchedVenue?.venue?.regionCode || (query ? 'nationwide' : this.state.regionCode) || 'nationwide';
    this.clearMapBoundsFilter();
    this.state.regionCode = nextRegion;
    this.state.category = category || 'all';
    this.state.query = query || '';
    if (query) this.saveRecentQuery(query);
    this.state.openOnly = Boolean(openOnly);
    this.state.favOnly = false;
    this.state.visibleLimit = PAGE_SIZE;

    this.syncFilterControlsFromState();
    const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
    if (loadRes?.stale) return;
    this.applyFilters(true);

    this.mapController.relayout();
  }

  applyPresetSettings(presetId) {
    const guideEl = document.getElementById('preset-guide-note');
    if (!presetId) {
      this.state.presetId = '';
      if (guideEl) {
        guideEl.hidden = true;
        guideEl.textContent = '';
      }
      return;
    }
    const preset = EVENT_PRESETS[presetId];
    if (!preset) return;
    this.state.presetId = presetId;
    this.state.mode = preset.mode;
    // 사용자가 이미 입력한 인원·예산은 덮어쓰지 않고 좌석 기본 정책만 안내에 맞게 설정(FR02)
    this.state.groupCriteria.seatingPolicy = preset.seatingPolicy;
    if (guideEl) {
      guideEl.hidden = false;
      guideEl.textContent = `💡 [${preset.label}] ${preset.guideText}`;
    }
  }

  syncFilterControlsFromState() {
    const searchInput = document.getElementById('search');
    if (searchInput) searchInput.value = this.state.query;

    const regionSelect = document.getElementById('region-select');
    if (regionSelect) {
      // '주변 함께 보기' 묶음은 목록에 없으면 그때 넣는다
      const nearbyGroup = REGION_GROUPS[this.state.regionCode];
      if (nearbyGroup?.dynamic && ![...regionSelect.options].some(o => o.value === this.state.regionCode)) {
        const opt = document.createElement('option');
        opt.value = this.state.regionCode;
        opt.textContent = `🧭 ${nearbyGroup.label}`;
        regionSelect.insertBefore(opt, regionSelect.children[1] || null);
      }
      regionSelect.value = this.state.regionCode;
    }

    const presetSelect = document.getElementById('event-preset-select');
    if (presetSelect) presetSelect.value = this.state.presetId || '';

    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) sortSelect.value = this.state.sortBy || 'default';

    document.querySelectorAll('.filter-btn[data-region]').forEach(btn => {
      const btnReg = btn.dataset.region;
      const active =
        btnReg === this.state.regionCode ||
        (btnReg !== 'nationwide' && Array.isArray(REGION_GROUPS[btnReg]?.regionCodes) && REGION_GROUPS[btnReg].regionCodes.includes(this.state.regionCode));
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    this.renderSubregionBar();

    document.querySelectorAll('.mode-tab[data-mode]').forEach(btn => {
      const active = btn.dataset.mode === this.state.mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    document.querySelectorAll('.gc-chip[data-need]').forEach(chip => {
      const active = Boolean(this.state.groupCriteria[chip.dataset.need]);
      chip.setAttribute('aria-pressed', String(active));
    });

    const groupBar = document.getElementById('group-criteria-bar');
    if (groupBar) {
      groupBar.hidden = this.state.mode === 'general';
    }

    const favBtn = document.getElementById('fav-filter');
    if (favBtn) {
      favBtn.classList.toggle('active', this.state.favOnly);
      favBtn.setAttribute('aria-pressed', String(this.state.favOnly));
    }

    const openBtn = document.getElementById('open-filter');
    if (openBtn) {
      openBtn.classList.toggle('active', this.state.openOnly);
      openBtn.setAttribute('aria-pressed', String(this.state.openOnly));
    }
  }

  setPanelMode(mode) {
    if (this.panelMode === mode) return;
    this.panelMode = mode;
    const panel = document.getElementById('panel');
    if (panel) {
      panel.classList.toggle('mode-map', mode === 'map');
      panel.classList.toggle('mode-list', mode === 'list');
      panel.classList.toggle('mode-tall', mode === 'tall');
    }
    // 'tall'(목록 위주)은 반반 버튼이 눌린 것으로 보여 준다
    const pressedMode = mode === 'tall' ? 'half' : mode;
    document.querySelectorAll('.view-switch button').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === pressedMode));
    });
  }

  /**
   * 휴대폰 목록 패널을 바텀시트처럼 위아래로 끌어 크기를 바꾼다.
   * 손을 떼면 가장 가까운 단계(지도 / 반반 / 목록 위주 / 목록)로 맞춘다.
   */
  bindPanelSheetDrag(panelEl) {
    const head = panelEl?.querySelector('.panel-head');
    const mainEl = panelEl?.parentElement;
    if (!head || !mainEl) return;

    let drag = null;
    head.addEventListener('pointerdown', e => {
      if (!this.mobileQuery.matches || e.button > 0 || e.target.closest('button, a, select, input')) return;
      drag = { pointerId: e.pointerId, startY: e.clientY, startHeight: panelEl.getBoundingClientRect().height, moved: false };
      head.setPointerCapture?.(e.pointerId);
    });
    head.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const dy = drag.startY - e.clientY;
      if (!drag.moved && Math.abs(dy) < 6) return;
      drag.moved = true;
      const maxHeight = mainEl.getBoundingClientRect().height;
      const height = Math.min(maxHeight, Math.max(head.offsetHeight, drag.startHeight + dy));
      panelEl.classList.add('dragging');
      panelEl.style.height = `${height}px`;
    });
    const endDrag = e => {
      if (!drag || e.pointerId !== drag.pointerId) return;
      const moved = drag.moved;
      drag = null;
      if (!moved) return;
      const ratio = panelEl.getBoundingClientRect().height / mainEl.getBoundingClientRect().height;
      const target = ratio < 0.3 ? 'map' : ratio < 0.7 ? 'half' : ratio < 0.9 ? 'tall' : 'list';
      panelEl.classList.remove('dragging');
      panelEl.style.height = '';
      this.setPanelMode(target);
      // 같은 높이로 돌아오면 transitionend가 없을 수 있어 한 번 더 맞춘다
      setTimeout(() => this.mapController.relayout(), 300);
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
  }

  bindStaticDomEvents() {
    // 1) 검색 입력 (짧은 디바운스 적용 - Section 9, 타 지역 체험처·박물관 검색 시 자동 지역 전환 #7)
    const searchInput = document.getElementById('search');
    if (searchInput) {
      searchInput.addEventListener('input', e => {
        this.state.query = e.target.value;
        this.state.visibleLimit = PAGE_SIZE;
        if (this.state.mapBounds) this.clearMapBoundsFilter();
        clearTimeout(this.searchDebounceTimer);
        this.searchDebounceTimer = setTimeout(async () => {
          const allVenues = this.repository.getAllLoadedVenues();
          const matched = matchVenueFromQuery(this.state.query, allVenues.length ? allVenues : this.currentVenues);
          if (matched?.venue?.regionCode && this.state.regionCode !== 'nationwide') {
            const groupCodes = REGION_GROUPS[this.state.regionCode]?.regionCodes || [this.state.regionCode];
            if (!groupCodes.includes(matched.venue.regionCode)) {
              this.state.regionCode = matched.venue.regionCode;
              this.syncFilterControlsFromState();
              const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
              if (loadRes?.stale) return;
            }
          }
          this.applyFilters(true);
        }, 220);
      });
    }

    // 2) 이용 모드 전환 (일반 맛집 / 학교 단체식사 / 선수단 식사 - 모드 전환 시 부적합 카테고리 자동 정리 및 맞춤 추천 - FR01)
    document.querySelectorAll('.mode-tab[data-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.state.mode = btn.dataset.mode;
        this.restoreGroupCriteria();
        if (this.state.presetId && EVENT_PRESETS[this.state.presetId]?.mode !== this.state.mode) {
          this.applyPresetSettings('');
        }
        this.state.visibleLimit = PAGE_SIZE;
        this.syncFilterControlsFromState();
        this.renderCategoryButtons();
        this.renderRegionDatasetStatusBanner({ status: 'ok' });
        this.applyFilters(false);
      });
    });

    // 3) 행사 프리셋 선택(FR02)
    const presetSelect = document.getElementById('event-preset-select');
    if (presetSelect) {
      presetSelect.addEventListener('change', e => {
        this.applyPresetSettings(e.target.value);
        this.state.visibleLimit = PAGE_SIZE;
        this.syncFilterControlsFromState();
        this.renderCategoryButtons();
        this.renderRegionDatasetStatusBanner({ status: 'ok' });
        this.applyFilters(false);
      });
    }

    // 4) 전국 지역 드롭다운 및 빠른 지역 버튼(FR01)
    const regionSelect = document.getElementById('region-select');
    if (regionSelect) {
      regionSelect.addEventListener('change', async e => {
        this.clearMapBoundsFilter();
        this.state.regionCode = e.target.value;
        this.state.visibleLimit = PAGE_SIZE;
        this.syncFilterControlsFromState();
        const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
        if (loadRes?.stale) return;
        this.applyFilters(true);
      });
    }

    document.querySelectorAll('.filter-btn[data-region]').forEach(btn => {
      btn.addEventListener('click', async () => {
        this.clearMapBoundsFilter();
        this.state.regionCode = btn.dataset.region;
        this.state.visibleLimit = PAGE_SIZE;
        this.syncFilterControlsFromState();
        const loadRes = await this.loadSelectedRegionData(this.state.regionCode);
        if (loadRes?.stale) return;
        this.applyFilters(true);
      });
    });

    // 4-1) 목록 정렬 선택기(#8)
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', e => {
        const nextSort = e.target.value || 'default';
        this.state.sortBy = nextSort;
        this.state.visibleLimit = PAGE_SIZE;
        if (nextSort === 'distance' && !this.state.referencePoint) {
          const rect = this.mapController.getBoundsRect();
          if (rect) {
            this.state.referencePoint = {
              lat: rect.centerLat,
              lng: rect.centerLng,
              label: '현재 지도 중심',
              type: 'map_center'
            };
          } else {
            this.showToast('기준점이나 [📍 내 주변]을 먼저 선택하면 거리순으로 정렬돼요.');
          }
        }
        this.applyFilters(false);
      });
    }

    // 4-2) 지도 이동 후 '이 지도 영역에서 다시 찾기' 버튼(#6)
    const mapBoundsBtn = document.getElementById('map-search-bounds-btn');
    if (mapBoundsBtn) {
      mapBoundsBtn.addEventListener('click', () => {
        const rect = this.pendingMapBounds || this.mapController.getBoundsRect();
        if (!rect) return;
        this.state.mapBounds = rect;
        this.state.visibleLimit = PAGE_SIZE;
        mapBoundsBtn.hidden = true;
        this.applyFilters(false);
        this.showToast('현재 지도 화면 안의 식당만 추려 보여드려요.');
      });
    }

    // 4-3) 홈·메인 검색창 자동완성 및 최근 검색 연결(#7)
    this.bindSearchAutocomplete('home-search-input', 'home-search-suggest', { isHome: true });
    this.bindSearchAutocomplete('search', 'search-suggest', { isHome: false });

    // 5) 단체 조건 입력 바 이벤트 연결(FR03)
    const bindCriteriaInput = (id, key, isCheckbox = false) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener(isCheckbox ? 'change' : 'input', () => {
        this.state.groupCriteria[key] = isCheckbox ? el.checked : el.value;
        this.state.visibleLimit = PAGE_SIZE;
        this.applyFilters(false);
      });
    };
    bindCriteriaInput('gc-students', 'studentCount');
    bindCriteriaInput('gc-staff', 'staffCount');
    bindCriteriaInput('gc-budget', 'budgetPerPersonKRW');
    bindCriteriaInput('gc-buses', 'busCount');
    bindCriteriaInput('gc-seating-policy', 'seatingPolicy');
    bindCriteriaInput('gc-visit-date', 'visitDate');
    bindCriteriaInput('gc-start-time', 'startTime');
    bindCriteriaInput('gc-end-time', 'endTime');
    bindCriteriaInput('gc-bus-parking', 'busParkingRequired', true);
    bindCriteriaInput('gc-early-breakfast', 'earlyBreakfastRequired', true);
    bindCriteriaInput('gc-lunchbox', 'lunchboxRequired', true);

    // 식사 시간(아침·점심·저녁)과 필요 조건(단체석·주차·포장·예약)은 누르는 버튼으로 고른다
    const todayText = () => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const mealChips = [...document.querySelectorAll('.gc-chip[data-meal]')];
    mealChips.forEach(chip => {
      chip.addEventListener('click', () => {
        const on = chip.getAttribute('aria-pressed') !== 'true';
        mealChips.forEach(c => c.setAttribute('aria-pressed', String(c === chip && on)));
        const gc = this.state.groupCriteria;
        const dateInput = document.getElementById('gc-visit-date');
        if (on) {
          [gc.startTime, gc.endTime] = MEAL_TIMES[chip.dataset.meal];
          // 방문일을 이미 골랐으면 그 날짜, 아니면 오늘
          gc.visitDate = dateInput?.value || gc.visitDate || todayText();
        } else {
          gc.startTime = '';
          gc.endTime = '';
          if (!dateInput?.value) gc.visitDate = '';
        }
        // 펼친 칸의 날짜·시간도 함께 맞춘다
        const setVal = (id, v) => { const inp = document.getElementById(id); if (inp) inp.value = v || ''; };
        setVal('gc-visit-date', gc.visitDate);
        setVal('gc-start-time', gc.startTime);
        setVal('gc-end-time', gc.endTime);
        this.state.visibleLimit = PAGE_SIZE;
        this.applyFilters(false);
      });
    });
    // 시작·끝 시간을 직접 고치면 아침·점심·저녁 버튼 선택을 푼다
    ['gc-start-time', 'gc-end-time'].forEach(id => {
      document.getElementById(id)?.addEventListener('input', () => {
        mealChips.forEach(c => c.setAttribute('aria-pressed', 'false'));
      });
    });
    document.querySelectorAll('.gc-chip[data-need]').forEach(chip => {
      chip.addEventListener('click', () => {
        const on = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', String(on));
        this.state.groupCriteria[chip.dataset.need] = on;
        this.state.visibleLimit = PAGE_SIZE;
        this.applyFilters(false);
      });
    });

    const resetCriteriaBtn = document.getElementById('gc-reset-btn');
    if (resetCriteriaBtn) {
      resetCriteriaBtn.addEventListener('click', () => {
        Object.assign(this.state.groupCriteria, {
          studentCount: '',
          staffCount: '',
          otherCount: '',
          budgetPerPersonKRW: '',
          busCount: '',
          busParkingRequired: false,
          seatingPolicy: 'simultaneous_required',
          visitDate: '',
          startTime: '',
          endTime: '',
          endNextDay: false,
          privateRoomRequired: false,
          earlyBreakfastRequired: false,
          lunchboxRequired: false,
          groupSeatRequired: false,
          parkingRequired: false,
          reservationRequired: false
        });
        document.querySelectorAll('.gc-chip').forEach(chip => chip.setAttribute('aria-pressed', 'false'));
        ['gc-students', 'gc-staff', 'gc-budget', 'gc-buses', 'gc-visit-date', 'gc-start-time', 'gc-end-time'].forEach(id => {
          const input = document.getElementById(id);
          if (input) input.value = '';
        });
        ['gc-bus-parking', 'gc-early-breakfast', 'gc-lunchbox'].forEach(id => {
          const chk = document.getElementById(id);
          if (chk) chk.checked = false;
        });
        this.applyFilters(false);
      });
    }

    // 6) 기준점(체험처·경기장·숙소) 선택(FR04)
    const refSelect = document.getElementById('ref-point-select');
    if (refSelect) {
      refSelect.addEventListener('change', e => {
        const venueId = e.target.value;
        if (!venueId) {
          this.state.referencePoint = null;
          this.mapController.setReferencePointMarker(null);
          this.applyFilters(false);
          return;
        }
        const venue = this.currentVenues.find(v => v.id === venueId);
        if (venue && venue.location && isValidCoordinate(venue.location.lat, venue.location.lng)) {
          this.state.referencePoint = {
            lat: venue.location.lat,
            lng: venue.location.lng,
            label: venue.name,
            type: venue.type
          };
          this.mapController.setReferencePointMarker(this.state.referencePoint);
          this.applyFilters(false);
          this.showToast(`'${venue.name}' 기준 직선거리 순으로 정렬했어요.`);
        }
      });
    }

    // 7) 즐겨찾기 / 영업 중 토글
    [['fav-filter', 'favOnly'], ['open-filter', 'openOnly']].forEach(([id, key]) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      btn.addEventListener('click', () => {
        this.state[key] = !this.state[key];
        btn.classList.toggle('active', this.state[key]);
        btn.setAttribute('aria-pressed', String(this.state[key]));
        this.applyFilters(true);
      });
    });

    // 8) 모바일 보기 전환(지도 / 반반 / 목록)
    document.querySelectorAll('.view-switch button').forEach(btn => {
      btn.addEventListener('click', () => this.setPanelMode(btn.dataset.mode));
    });
    const panelEl = document.getElementById('panel');
    if (panelEl) {
      panelEl.addEventListener('transitionend', e => {
        if (e.propertyName === 'height') this.mapController.relayout();
      });
    }
    window.addEventListener('resize', () => this.mapController.relayout());
    this.bindPanelSheetDrag(panelEl);

    // PC: 이용 모드 버튼은 주황 머리줄 가운데로, 행사 종류·기준점은 검색 줄로 옮겨 위쪽 줄을 하나 줄인다
    this.arrangeDesktopControls();
    this.mobileQuery.addEventListener?.('change', () => {
      this.arrangeDesktopControls();
      this.mapController.relayout();
    });

    // 휴대폰은 목록 위주로 연다 (지도는 위쪽에 작게, 식당을 고르면 반반으로 펼침)
    // 첫 크기는 애니메이션 없이 정해야 지도가 처음부터 그 크기에 맞춰 범위를 잡는다
    if (this.mobileQuery.matches && this.panelMode === 'half' && panelEl) {
      panelEl.classList.add('dragging');
      this.setPanelMode('tall');
      void panelEl.offsetHeight;
      panelEl.classList.remove('dragging');
    }

    // 9) 내 주변 위치 버튼
    const locateBtn = document.getElementById('locate-btn');
    if (locateBtn) {
      locateBtn.addEventListener('click', () => this.locateCurrentPosition(locateBtn));
    }

    // 10) 상단·하단 기능 모달 버튼 연결 (중복 리스너 없음)
    document.getElementById('open-compare-btn')?.addEventListener('click', () => this.openCandidateCompareModal());
    document.getElementById('open-events-btn')?.addEventListener('click', () => this.openPersonalEventsModal());
    document.getElementById('open-report-btn')?.addEventListener('click', () => this.openReportDraftModal());
    document.getElementById('open-op-tool-btn')?.addEventListener('click', () => this.openOperatorDataToolModal());

    document.addEventListener('click', e => {
      const qrBtn = e.target.closest?.('[data-qr]');
      if (qrBtn) {
        e.preventDefault();
        const target = this.buildCurrentStateQrTarget();
        this.openPublicQrModal(target.url, target.label);
      }
    });

    // 11) 첫 화면(홈) 상호작용 및 popstate 단일 라우터 연결(AC36)
    document.querySelectorAll('[data-home-open]').forEach(b => {
      b.addEventListener('click', () => this.openMapFromHome({ mode: b.dataset.homeMode || undefined, presetId: b.dataset.homePreset || undefined }));
    });
    document.getElementById('home-live')?.addEventListener('click', () => this.openMapFromHome({ openOnly: true }));
    document.querySelectorAll('[data-home-need]').forEach(b => {
      b.addEventListener('click', () => this.openMapFromHome({ mode: 'school', needs: [b.dataset.homeNeed] }));
    });
    document.querySelectorAll('[data-home-query]').forEach(b => {
      b.addEventListener('click', () => this.openMapFromHome({ query: b.dataset.homeQuery }));
    });
    document.querySelectorAll('.city-pin').forEach(pin => {
      const go = () => this.openMapFromHome(pin.dataset.region ? { regionCode: pin.dataset.region } : { city: pin.dataset.city });
      pin.addEventListener('click', go);
      pin.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      });
    });
    document.getElementById('home-search')?.addEventListener('submit', e => {
      e.preventDefault();
      const q = document.getElementById('home-search-input')?.value.trim() || '';
      this.openMapFromHome({ query: q });
    });

    document.querySelector('header h1')?.addEventListener('click', () => {
      const homeEl = document.getElementById('home');
      if (homeEl) {
        this.userDismissedHome = false;
        this.renderHomeStats();
        homeEl.hidden = false;
        homeEl.scrollTop = 0;
        history.pushState({ yskView: 'home' }, '', APP_BASE);
      }
    });

    // 뒤로·앞으로 가기(popstate) 시 새 이력을 추가하지 않고 동일 라우터로 상태 복원(Section 9, AC36)
    window.addEventListener('popstate', () => {
      if (this.ignoreNextPop) {
        this.ignoreNextPop = false;
        this.syncUrlFromState();
        return;
      }
      // 창이 열려 있으면 뒤로가기는 창만 닫는다 (지도·목록 조건은 그대로)
      if (this.modalHistoryActive) {
        this.modalHistoryActive = false;
        this.closeModal({ keepHistory: true });
        this.syncUrlFromState();
        return;
      }
      this.applyRouteFromLocation({ isInitialLoad: false, fromPopstate: true });
    });
  }

  /**
   * 검색창 자동완성(체험처·시군구·인기 메뉴·최근 검색) 바인딩(#7)
   */
  bindSearchAutocomplete(inputId, suggestId, { isHome = false } = {}) {
    const input = document.getElementById(inputId);
    const box = document.getElementById(suggestId);
    if (!input || !box) return;

    let activeIdx = -1;
    let currentItems = [];

    const closeBox = () => {
      box.hidden = true;
      activeIdx = -1;
    };

    const pickItem = async item => {
      closeBox();
      if (!item) return;
      if (item.kind === 'region') {
        if (isHome) {
          this.openMapFromHome({ regionCode: item.regionCode });
        } else {
          this.clearMapBoundsFilter();
          this.state.regionCode = item.regionCode;
          this.state.query = '';
          this.state.visibleLimit = PAGE_SIZE;
          this.syncFilterControlsFromState();
          const loadRes = await this.loadSelectedRegionData(item.regionCode);
          if (loadRes?.stale) return;
          this.applyFilters(true);
        }
        return;
      }

      const nextQuery = item.value || item.label;
      this.saveRecentQuery(nextQuery);
      if (isHome) {
        input.value = nextQuery;
        this.openMapFromHome({ query: nextQuery, regionCode: item.regionCode || undefined });
      } else {
        this.clearMapBoundsFilter();
        this.state.query = nextQuery;
        this.state.visibleLimit = PAGE_SIZE;
        if (item.regionCode && this.state.regionCode !== 'nationwide') {
          const groupCodes = REGION_GROUPS[this.state.regionCode]?.regionCodes || [this.state.regionCode];
          if (!groupCodes.includes(item.regionCode)) {
            this.state.regionCode = item.regionCode;
            this.syncFilterControlsFromState();
            const loadRes = await this.loadSelectedRegionData(item.regionCode);
            if (loadRes?.stale) return;
          }
        }
        this.syncFilterControlsFromState();
        this.applyFilters(true);
      }
    };

    const renderSuggestions = () => {
      const allVenues = this.repository.getAllLoadedVenues();
      currentItems = buildSearchSuggestions(input.value, {
        venues: allVenues.length ? allVenues : this.currentVenues,
        regions: this.repository.getRegionsList(),
        recentQueries: this.recentQueries
      });
      box.innerHTML = '';
      activeIdx = -1;
      if (currentItems.length === 0) {
        box.hidden = true;
        return;
      }

      currentItems.forEach((item, idx) => {
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'suggest-item';
        opt.setAttribute('role', 'option');
        opt.setAttribute('aria-selected', 'false');
        const ic = document.createElement('span');
        ic.className = 'suggest-ic';
        ic.setAttribute('aria-hidden', 'true');
        ic.textContent = item.icon || '🔍';
        const tx = document.createElement('span');
        tx.className = 'suggest-tx';
        const strong = document.createElement('strong');
        strong.textContent = item.label;
        const sub = document.createElement('small');
        sub.textContent = item.sub || '';
        tx.append(strong, sub);
        opt.append(ic, tx);
        opt.addEventListener('pointerdown', e => {
          e.preventDefault(); // blur보다 먼저 선택되도록 처리
          pickItem(item);
        });
        opt.dataset.idx = String(idx);
        box.appendChild(opt);
      });
      box.hidden = false;
    };

    input.addEventListener('focus', renderSuggestions);
    input.addEventListener('input', renderSuggestions);
    input.addEventListener('blur', () => setTimeout(closeBox, 160));
    input.addEventListener('keydown', e => {
      if (box.hidden || currentItems.length === 0) {
        if (e.key === 'Enter' && !isHome && input.value.trim()) {
          this.saveRecentQuery(input.value.trim());
        }
        return;
      }
      const opts = [...box.querySelectorAll('.suggest-item')];
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentItems.length;
        opts.forEach((o, i) => {
          o.classList.toggle('active', i === activeIdx);
          o.setAttribute('aria-selected', String(i === activeIdx));
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
        opts.forEach((o, i) => {
          o.classList.toggle('active', i === activeIdx);
          o.setAttribute('aria-selected', String(i === activeIdx));
        });
      } else if (e.key === 'Enter' && activeIdx >= 0) {
        e.preventDefault();
        pickItem(currentItems[activeIdx]);
      } else if (e.key === 'Escape') {
        closeBox();
      }
    });
  }

  locateCurrentPosition(btn) {
    if (!navigator.geolocation) {
      this.showToast('이 브라우저는 위치 기능을 지원하지 않아요. 지역·시설 기준점 선택을 이용해 주세요.');
      return;
    }
    btn.disabled = true;
    btn.textContent = '📍 찾는 중…';
    navigator.geolocation.getCurrentPosition(
      pos => {
        btn.disabled = false;
        btn.textContent = '📍 내 주변';
        this.state.referencePoint = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          label: '내 현재 위치',
          type: 'my_pos'
        };
        this.mapController.setReferencePointMarker(this.state.referencePoint);
        this.applyFilters(false);
        this.showToast('내 현재 위치 기준 직선거리 순으로 정렬했어요.');
      },
      err => {
        btn.disabled = false;
        btn.textContent = '📍 내 주변';
        this.showToast(
          err.code === err.PERMISSION_DENIED
            ? '위치 권한이 거부되었어요. 상단에서 지역이나 행사 시설(체험처·경기장·숙소) 기준점을 선택해 검색할 수 있어요.'
            : '현재 위치를 찾지 못했어요.'
        );
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  }

  setupMinuteOpenBadgeRefresh() {
    // 분 단위 및 화면 복귀 시 현재 영업 배지 갱신(PRD 6절)
    setInterval(() => {
      if (!document.hidden && this.lastFilterResult) {
        this.applyFilters(false);
      }
    }, 60000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.lastFilterResult) {
        this.applyFilters(false);
      }
    });
  }

  /**
   * 서비스 워커 등록 및 열린 편집 탭 버전 보존·대기 워커 승인 협업(Section 9, AC41)
   */
  registerServiceWorkerWithVersionGuard() {
    if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;

    const swUrl = resolveAppUrl('sw.js', APP_BASE);
    navigator.serviceWorker
      .register(swUrl)
      .then(reg => {
        const notifyVersionStatus = worker => {
          worker?.postMessage({
            type: 'YSK_CLIENT_STATUS',
            appVersion: APP_VERSION,
            hasUnsavedEdits: Boolean(this.state.hasUnsavedEventEdits)
          });
        };

        if (reg.active) notifyVersionStatus(reg.active);
        if (reg.waiting) this.promptServiceWorkerUpdate(reg.waiting);

        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              this.promptServiceWorkerUpdate(installing);
            }
          });
        });
      })
      .catch(() => {
        // 오프라인/서비스워커 미지원 시 무시
      });

    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data?.type === 'YSK_QUERY_CLIENT_VERSION') {
        event.source?.postMessage({
          type: 'YSK_CLIENT_STATUS',
          appVersion: APP_VERSION,
          hasUnsavedEdits: Boolean(this.state.hasUnsavedEventEdits)
        });
      }
    });
  }

  promptServiceWorkerUpdate(waitingWorker) {
    this.waitingServiceWorker = waitingWorker;
    const banner = document.getElementById('sw-update-banner');
    if (!banner) return;
    banner.hidden = false;
    const applyBtn = banner.querySelector('[data-sw-apply]');
    if (applyBtn) {
      applyBtn.onclick = () => {
        if (this.state.hasUnsavedEventEdits) {
          this.showToast('편집 중인 행사 내용을 먼저 저장한 뒤 새 버전을 적용해 주세요.');
          return;
        }
        waitingWorker.postMessage({ type: 'YSK_APPROVE_ACTIVATE', appVersion: APP_VERSION });
        banner.hidden = true;
      };
    }
  }

  /** 창이 열려 있으면 알림이 아래쪽 버튼을 가리지 않게 버튼 줄 위에 띄운다 */
  positionToast() {
    const toast = document.getElementById('toast');
    if (!toast) return;
    const foot = document.querySelector('#ysk-active-modal .ysk-modal-foot');
    toast.style.bottom = foot ? `${Math.round(window.innerHeight - foot.getBoundingClientRect().top + 12)}px` : '';
  }

  showToast(message) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    this.positionToast();
    toast.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
  }
}

// DOM 준비 상태를 확인해 단 한 번만 초기화 실행(Section 9)
if (typeof document !== 'undefined') {
  const start = () => {
    const app = new YskFoodApp();
    window.__yskFoodApp = app;
    app.init();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
