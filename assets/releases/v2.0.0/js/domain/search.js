// 전국·지역 필터, 단체 조건 4단계 판정(조건 미설정/충족/확인 필요/불충족), 이용 기록 집계(AC19, AC56), 메뉴·공식 지정 판정(AC17, AC18), 기준점 직선거리 정렬(FR04)
import { REGION_GROUPS, STALE_DAYS_THRESHOLD } from '../config.js';
import { getPlaceCoords, isMappablePlace, parseSafeNonNegativeInt } from '../data/normalize.js';
import { evaluateMealWindowHours, getOpenStatus, getKoreaDateTimeParts } from './hours.js';

/**
 * 두 좌표 사이 직선거리(km) 계산 (기존 Haversine 공식 유지)
 */
export function distanceKm(a, b) {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) {
    return null;
  }
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function formatStraightDistance(km) {
  if (km === null || km === undefined || !Number.isFinite(km)) {
    return '거리 미확인';
  }
  const val = km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(1)}km`;
  return `직선거리 ${val}`;
}

/**
 * 확인일로부터 180일 경과 여부 판정(FR10)
 * 180일 경과는 이용 불가(unmet) 판정이 아니라 안내 표시이다.
 */
export function evaluateDataFreshness(checkedAtStr, referenceDateStr = null) {
  if (!checkedAtStr || typeof checkedAtStr !== 'string') {
    return {
      status: 'unverified',
      label: '확인일 미등록',
      isStale: false,
      daysElapsed: null
    };
  }
  const refStr = (referenceDateStr || getKoreaDateTimeParts(new Date())?.dateStr || '2026-10-19').slice(0, 10);
  const chkStr = checkedAtStr.slice(0, 10);
  const [ry, rm, rd] = refStr.split('-').map(Number);
  const [cy, cm, cd] = chkStr.split('-').map(Number);
  const refMs = Date.UTC(ry, rm - 1, rd);
  const chkMs = Date.UTC(cy, cm - 1, cd);
  if (Number.isNaN(refMs) || Number.isNaN(chkMs)) {
    return { status: 'unverified', label: '확인일 형식 미상', isStale: false, daysElapsed: null };
  }
  const daysElapsed = Math.floor((refMs - chkMs) / (24 * 60 * 60 * 1000));
  if (daysElapsed >= STALE_DAYS_THRESHOLD) {
    return {
      status: 'stale',
      label: `확인 후 180일 경과 (${chkStr} 확인)`,
      shortLabel: '확인 후 180일 경과',
      isStale: true,
      daysElapsed
    };
  }
  return {
    status: 'fresh',
    label: `${chkStr} 확인`,
    shortLabel: `${chkStr} 확인`,
    isStale: false,
    daysElapsed
  };
}

/**
 * 사용자 검색 조건 정규화 (빈값은 0으로 바꾸지 않고 null로 유지 - PRD 6절, AC50)
 */
export function normalizeGroupSearchCriteria(raw = {}) {
  const normInt = val => {
    const r = parseSafeNonNegativeInt(val);
    return r.valid && r.value !== null && r.value > 0 ? r.value : null;
  };

  const studentCount = normInt(raw.studentCount);
  const staffCount = normInt(raw.staffCount);
  const otherCount = normInt(raw.otherCount);
  const explicitTotal = normInt(raw.totalHeadcount);

  const sumParts = (studentCount || 0) + (staffCount || 0) + (otherCount || 0);
  const totalHeadcount = explicitTotal !== null ? explicitTotal : (sumParts > 0 ? sumParts : null);

  const budgetPerPersonKRW = normInt(raw.budgetPerPersonKRW);
  const studentBudgetKRW = normInt(raw.studentBudgetKRW) ?? budgetPerPersonKRW;
  const staffBudgetKRW = normInt(raw.staffBudgetKRW) ?? budgetPerPersonKRW;
  const busCount = normInt(raw.busCount);

  const seatingPolicy = raw.seatingPolicy === 'waves_allowed' ? 'waves_allowed' : 'simultaneous_required';
  const busParkingRequired = Boolean(raw.busParkingRequired);
  const privateRoomRequired = Boolean(raw.privateRoomRequired);
  const earlyBreakfastRequired = Boolean(raw.earlyBreakfastRequired);
  const lunchboxRequired = Boolean(raw.lunchboxRequired);
  // 카카오맵 편의시설 정보로 확인 가능한 조건 (단체석·주차·예약)
  const groupSeatRequired = Boolean(raw.groupSeatRequired);
  const parkingRequired = Boolean(raw.parkingRequired);
  const reservationRequired = Boolean(raw.reservationRequired);
  const mealWindow = raw.mealWindow && raw.mealWindow.valid ? raw.mealWindow : null;

  const hasAnyCriterion = Boolean(
    totalHeadcount !== null ||
    studentBudgetKRW !== null ||
    staffBudgetKRW !== null ||
    busCount !== null ||
    mealWindow !== null ||
    privateRoomRequired ||
    earlyBreakfastRequired ||
    lunchboxRequired ||
    groupSeatRequired ||
    parkingRequired ||
    reservationRequired
  );

  return {
    hasAnyCriterion,
    studentCount,
    staffCount,
    otherCount,
    totalHeadcount,
    budgetPerPersonKRW,
    studentBudgetKRW,
    staffBudgetKRW,
    busCount,
    busParkingRequired,
    seatingPolicy,
    privateRoomRequired,
    earlyBreakfastRequired,
    lunchboxRequired,
    groupSeatRequired,
    parkingRequired,
    reservationRequired,
    mealWindow
  };
}

/**
 * 단일 식당에 대한 단체 조건 일치 판정(FR03, PRD 6절, AC09, AC10, AC50)
 * 반환 상태:
 * - 'unset' (조건 미설정: 인원·예산·시간·버스 등 필수 조건을 하나도 입력하지 않은 경우)
 * - 'met' (확인된 조건 충족: 입력한 모든 필수 조건이 확인된 값으로 충족된 경우)
 * - 'needs_check' (추가 확인 필요: 불충족은 없으나 필수 조건 중 미확인 항목이 있는 경우)
 * - 'unmet' (조건 불충족: 입력한 필수 조건 중 확인된 불충족이 하나라도 있는 경우)
 */
export function evaluateRestaurantGroupMatch(restaurant, rawCriteria = {}, options = {}) {
  const criteria = rawCriteria.hasAnyCriterion !== undefined
    ? rawCriteria
    : normalizeGroupSearchCriteria(rawCriteria);

  const gp = restaurant?.groupProfile || {};
  const freshness = evaluateDataFreshness(gp.checkedAt, options.referenceDateStr);

  // 조건 미설정(AC50): 빈 조건 목록을 모두 충족했다는 이유로 단체 조건 충족 배지를 붙이지 않는다
  if (!criteria.hasAnyCriterion) {
    return {
      status: 'unset',
      statusLabel: '조건 미설정',
      badgeText: null,
      items: [],
      unverifiedReasons: [],
      unmetReasons: [],
      freshness,
      reservationDisclaimer: '일반 수용 정보이며 특정 날짜의 예약 확정 여부가 아닙니다.'
    };
  }

  const items = [];
  const unverifiedReasons = [];
  const unmetReasons = [];

  const recordItem = (key, label, status, detail) => {
    items.push({ key, label, status, detail });
    if (status === 'needs_check') unverifiedReasons.push(`${label}: ${detail}`);
    if (status === 'unmet') unmetReasons.push(`${label}: ${detail}`);
  };

  // 1) 인원 및 좌석 방식(동시 식사 필수 vs 교대 식사 허용 - AC09)
  if (criteria.totalHeadcount !== null) {
    const total = criteria.totalHeadcount;
    const simCap = gp.simultaneousCapacity ?? null;
    const wavesInfo = gp.mealWaves || { availability: 'unknown' };

    if (gp.availability === 'no') {
      recordItem('capacity', '단체 수용', 'unmet', '단체 식사 미수용 식당');
    } else if (simCap === null && gp.availability === 'yes' && (gp.seatTypes || []).includes('단체석')) {
      // 좌석 수는 모르지만 카카오맵에 단체석이 있다고 나온 식당은 인원 조건을 충족으로 본다 (인원은 전화 확인)
      recordItem('capacity', '단체석', 'met', `단체석 있음 · ${total}명 수용은 전화 확인`);
    } else if (criteria.seatingPolicy === 'simultaneous_required') {
      if (simCap === null) {
        recordItem('capacity', '동시 식사 인원', 'needs_check', `요청 ${total}명 · 동시 수용 인원 미확인`);
      } else if (total <= simCap) {
        recordItem('capacity', '동시 식사 인원', 'met', `요청 ${total}명 ≤ 동시 수용 ${simCap}명`);
      } else {
        recordItem('capacity', '동시 식사 인원', 'unmet', `요청 ${total}명 > 동시 수용 ${simCap}명 (동시 식사 필수 불충족)`);
      }
    } else {
      // 교대 식사 허용(waves_allowed)
      if (simCap !== null && total <= simCap) {
        recordItem('capacity', '수용 인원', 'met', `동시 수용 ${simCap}명 이내 (${total}명)`);
      } else if (wavesInfo.availability === 'no') {
        recordItem('capacity', '교대 식사', 'unmet', `동시 수용(${simCap ?? '미상'}명) 초과 및 교대 식사 불가`);
      } else if (wavesInfo.availability === 'unknown' || simCap === null) {
        recordItem('capacity', '교대 식사', 'needs_check', `요청 ${total}명 · 교대 식사 가능 여부 및 회차 조건 미확인`);
      } else {
        const maxWaves = wavesInfo.maxWaves ?? null;
        if (maxWaves !== null && total > simCap * maxWaves) {
          recordItem('capacity', '교대 식사', 'unmet', `최대 ${maxWaves}회차 수용 한도(${simCap * maxWaves}명) 초과`);
        } else if (criteria.mealWindow) {
          const wavesNeeded = Math.ceil(total / simCap);
          const minMeal = wavesInfo.minMealMinutes ?? null;
          const turnaround = wavesInfo.turnaroundMinutes ?? null;
          if (minMeal === null || turnaround === null) {
            recordItem('capacity', '교대 식사 시간', 'needs_check', `${wavesNeeded}회차 예상 · 회차당 식사/전환 시간 미확인`);
          } else {
            const reqMin = wavesNeeded * minMeal + Math.max(0, wavesNeeded - 1) * turnaround;
            if (reqMin <= criteria.mealWindow.durationMinutes) {
              recordItem('capacity', '교대 식사', 'met', `${wavesNeeded}회차 운영 가능 (소요 ${reqMin}분 ≤ 확보 ${criteria.mealWindow.durationMinutes}분)`);
            } else {
              recordItem('capacity', '교대 식사', 'unmet', `${wavesNeeded}회차 소요 ${reqMin}분 > 확보 ${criteria.mealWindow.durationMinutes}분`);
            }
          }
        } else {
          recordItem('capacity', '교대 식사', 'met', `교대 식사 가능 (동시 ${simCap}명 기준 분할)`);
        }
      }
    }
  }

  // 2) 대형버스 진입·주차·승하차 조건
  if (criteria.busCount !== null) {
    const parking = gp.parking || { busEntry: 'unknown', busParkingSpaces: null, dropoff: 'unknown' };
    if (parking.busEntry === 'no' && parking.dropoff === 'no') {
      recordItem('bus', '버스 이용', 'unmet', '대형버스 진입 및 승하차 불가');
    } else if (criteria.busParkingRequired) {
      if (parking.busEntry === 'no' || (parking.busParkingSpaces !== null && parking.busParkingSpaces < criteria.busCount)) {
        recordItem('bus', '버스 주차', 'unmet', `버스 ${criteria.busCount}대 주차 불가 (가능 대수: ${parking.busParkingSpaces ?? 0}대)`);
      } else if (parking.busEntry === 'unknown' || parking.busParkingSpaces === null) {
        recordItem('bus', '버스 주차', 'needs_check', `버스 ${criteria.busCount}대 진입·주차 가능 대수 미확인`);
      } else {
        recordItem('bus', '버스 주차', 'met', `버스 ${parking.busParkingSpaces}대 주차 가능 (요청 ${criteria.busCount}대)`);
      }
    } else {
      if (parking.busEntry === 'yes' && parking.busParkingSpaces !== null && parking.busParkingSpaces >= criteria.busCount) {
        recordItem('bus', '버스 조건', 'met', `버스 진입 및 ${parking.busParkingSpaces}대 주차 가능`);
      } else if (parking.dropoff === 'yes') {
        recordItem('bus', '버스 조건', 'met', `버스 승하차 가능 (${parking.dropoffLocation || '승하차 위치 안내 있음'})`);
      } else {
        recordItem('bus', '버스 조건', 'needs_check', `버스 ${criteria.busCount}대 진입·주차·승하차 가능 여부 미확인`);
      }
    }
  }

  // 3) 1인 예산 및 메뉴 단가 비교 (PRD 6절: 가격 기준·학생/인솔자 대상별 예산·추가 필수 비용 확인)
  if (criteria.studentBudgetKRW !== null || criteria.staffBudgetKRW !== null) {
    const menus = Array.isArray(restaurant?.menus) ? restaurant.menus : [];
    const pricedMenus = menus.filter(m => m.priceKRW !== null && m.priceKRW !== undefined);

    if (pricedMenus.length === 0) {
      recordItem('budget', '1인 예산', 'needs_check', '등록된 메뉴 단가 미확인');
    } else {
      const perPersonMenus = pricedMenus.filter(m => m.priceBasis === 'per_person');
      if (perPersonMenus.length === 0) {
        // 테이블/세트 기준 메뉴는 1인 가격으로 임의 환산하지 않는다
        recordItem('budget', '1인 예산', 'needs_check', '1인 기준 단가 미확인 (세트·테이블 기준 메뉴만 존재)');
      } else {
        const studentLimit = criteria.studentBudgetKRW ?? criteria.staffBudgetKRW;
        const staffLimit = criteria.staffBudgetKRW ?? criteria.studentBudgetKRW;
        const matchingStudentMenus = perPersonMenus.filter(m => m.priceKRW <= studentLimit);
        const matchingStaffMenus = perPersonMenus.filter(m => m.priceKRW <= staffLimit);

        if (matchingStudentMenus.length === 0) {
          recordItem('budget', '1인 예산', 'unmet', `확인된 1인 메뉴 최저가(${Math.min(...perPersonMenus.map(m => m.priceKRW)).toLocaleString()}원)가 예산(${studentLimit.toLocaleString()}원) 초과`);
        } else if ((criteria.staffCount || 0) > 0 && criteria.staffBudgetKRW === null && criteria.budgetPerPersonKRW === null) {
          recordItem('budget', '1인 예산', 'needs_check', '학생 단가만 확인되었으며 인솔자 식사 예산·단가 확인 필요');
        } else if ((criteria.staffCount || 0) > 0 && matchingStaffMenus.length === 0) {
          recordItem('budget', '1인 예산', 'unmet', `인솔자 1인 예산(${staffLimit.toLocaleString()}원) 이내 메뉴 없음`);
        } else if (criteria.privateRoomRequired && gp.room?.roomFeeKRW === null) {
          recordItem('budget', '1인 예산', 'needs_check', '메뉴 단가는 예산 이내이나 별도 공간 추가 비용 미확인');
        } else {
          recordItem('budget', '1인 예산', 'met', `1인 메뉴 단가 충족 (${matchingStudentMenus[0].name} ${matchingStudentMenus[0].priceKRW.toLocaleString()}원)`);
        }
      }
    }
  }

  // 4) 방문 날짜·식사 시간 구간
  if (criteria.mealWindow) {
    const hoursEval = evaluateMealWindowHours(restaurant, criteria.mealWindow, options);
    recordItem('hours', '식사 시간', hoursEval.status, hoursEval.message);
  }

  // 5) 추가 선택 조건(별도 공간, 조식, 도시락)
  if (criteria.privateRoomRequired) {
    const pr = gp.room?.privateRoom || 'unknown';
    if (pr === 'yes') recordItem('privateRoom', '별도 공간', 'met', '단체 별도 공간(룸·단독홀) 보유');
    else if (pr === 'no') recordItem('privateRoom', '별도 공간', 'unmet', '별도 공간 없음');
    else recordItem('privateRoom', '별도 공간', 'needs_check', '별도 공간 유무 미확인');
  }

  if (criteria.earlyBreakfastRequired) {
    const eb = gp.earlyBreakfast?.availability || 'unknown';
    if (eb === 'yes') recordItem('earlyBreakfast', '단체 조식', 'met', `조식 가능 (${gp.earlyBreakfast?.earliestTime || '사전 예약'})`);
    else if (eb === 'no') recordItem('earlyBreakfast', '단체 조식', 'unmet', '이른 조식 제공 불가');
    else recordItem('earlyBreakfast', '단체 조식', 'needs_check', '단체 예약 시 조식 가능 여부 미확인');
  }

  if (criteria.lunchboxRequired) {
    const lb = gp.lunchbox?.availability || 'unknown';
    if (lb === 'yes') recordItem('lunchbox', '단체 도시락·포장', 'met', `도시락·포장 가능 (${gp.lunchbox?.pickupMethod || '사전 주문'})`);
    else if (lb === 'no') recordItem('lunchbox', '단체 도시락·포장', 'unmet', '단체 도시락·포장 불가');
    else recordItem('lunchbox', '단체 도시락·포장', 'needs_check', '단체 도시락 주문 가능 여부 미확인');
  }

  // 6) 카카오맵 편의시설 정보 기반 조건 (정보가 없으면 '확인 필요'로 두고 목록에서 빼지 않는다)
  if (criteria.groupSeatRequired) {
    if (gp.availability === 'yes') recordItem('groupSeat', '단체석', 'met', '단체석 있음 (인원은 전화 확인)');
    else if (gp.availability === 'no') recordItem('groupSeat', '단체석', 'unmet', '단체 식사 미수용');
    else recordItem('groupSeat', '단체석', 'needs_check', '단체석 정보 없음');
  }
  if (criteria.parkingRequired) {
    if (gp.parking?.busEntry === 'yes' || gp.parking?.walkingNotes) recordItem('parking', '주차', 'met', gp.parking?.walkingNotes || '주차 가능');
    else recordItem('parking', '주차', 'needs_check', '주차 정보 없음');
  }
  if (criteria.reservationRequired) {
    if (gp.preOrder?.leadTimeNote) recordItem('reservation', '예약', 'met', gp.preOrder.leadTimeNote);
    else recordItem('reservation', '예약', 'needs_check', '예약 가능 여부 정보 없음');
  }

  let overallStatus = 'met';
  if (unmetReasons.length > 0) {
    overallStatus = 'unmet';
  } else if (unverifiedReasons.length > 0) {
    overallStatus = 'needs_check';
  }

  const statusLabelMap = {
    met: '확인된 조건 충족',
    needs_check: '추가 확인 필요',
    unmet: '조건 불충족'
  };

  return {
    status: overallStatus,
    statusLabel: statusLabelMap[overallStatus],
    badgeText: overallStatus === 'met'
      ? '확인된 조건 충족 (예약 별도 확인)'
      : overallStatus === 'needs_check'
        ? `확인 필요 (${unverifiedReasons.length}건 미확인)`
        : '필수 조건 불충족',
    items,
    unverifiedReasons,
    unmetReasons,
    freshness,
    reservationDisclaimer: '일반 수용 조건 비교 결과이며, 해당 행사 날짜의 빈자리·예약 확정이 아닙니다.'
  };
}

/**
 * 교사·지도자의 이용 기록 집계 및 '반복 이용 사례 있음' 배지 판정(FR05, AC19, AC56)
 * - 초안(isLocalDraft), 미검토(reviewStatus !== 'approved'), 미동의(publicConsent !== true), 미래 방문일 제외
 * - duplicateGroupId가 있는 기록만 동일 실제 방문으로 묶고, 값이 없으면 기록 ID를 유지(같은 날짜·학교명만으로 자동 합산 금지)
 * - 하루 식사를 2개 배식 회차로 나눈 기록에 동일 duplicateGroupId(또는 동일 visitSessionKey+운영자 확인)가 부여된 경우 1회 방문으로 집계
 * - 최근 12개월 검토된 실제 방문 3건 이상 & 서로 다른 방문일 2일 이상일 때만 '반복 이용 사례 있음' 표시
 */
export function aggregateVisitRecordsForRestaurant(visitRecords = [], restaurantId, referenceDateStr = null) {
  const refDate = (referenceDateStr || getKoreaDateTimeParts(new Date())?.dateStr || '2026-10-19').slice(0, 10);
  const [ry, rm, rd] = refDate.split('-').map(Number);
  const windowStartMs = Date.UTC(ry - 1, rm - 1, rd);
  const windowStartDate = new Date(windowStartMs).toISOString().slice(0, 10);

  const matchingRaw = (visitRecords || []).filter(r => r && r.restaurantId === restaurantId);
  let excludedDraftOrUnreviewedCount = 0;

  const approvedRecords = [];
  for (const rec of matchingRaw) {
    if (
      rec.isLocalDraft === true ||
      rec.reviewStatus !== 'approved' ||
      rec.publicConsent !== true ||
      !rec.visitDate ||
      rec.visitDate > refDate
    ) {
      excludedDraftOrUnreviewedCount++;
      continue;
    }
    approvedRecords.push(rec);
  }

  // 운영자가 확인한 duplicateGroupId가 있을 때만 하나로 묶고, 없으면 개별 기록 ID로 유지(AC19, AC56)
  const uniqueVisitsMap = new Map();
  for (const rec of approvedRecords) {
    const dedupKey = rec.duplicateGroupId && String(rec.duplicateGroupId).trim()
      ? `dup:${String(rec.duplicateGroupId).trim()}`
      : `id:${rec.id}`;

    if (!uniqueVisitsMap.has(dedupKey)) {
      uniqueVisitsMap.set(dedupKey, {
        dedupKey,
        visitDate: rec.visitDate,
        mealSlot: rec.mealSlot || 'lunch',
        visitSessionKey: rec.visitSessionKey || null,
        eventType: rec.eventType,
        groupSize: rec.groupSize,
        menuSummary: rec.menuSummary,
        unitPriceKRW: rec.unitPriceKRW ?? null,
        serviceMinutes: rec.serviceMinutes ?? null,
        busNotes: rec.busNotes || null,
        reviewedAt: rec.reviewedAt || null,
        sourceType: rec.sourceType || 'user_report_verified',
        records: [rec]
      });
    } else {
      uniqueVisitsMap.get(dedupKey).records.push(rec);
    }
  }

  const allVerifiedVisits = Array.from(uniqueVisitsMap.values()).sort(
    (a, b) => b.visitDate.localeCompare(a.visitDate)
  );

  const recent12mVisits = allVerifiedVisits.filter(
    v => v.visitDate >= windowStartDate && v.visitDate <= refDate
  );

  const recent12mDistinctDates = new Set(recent12mVisits.map(v => v.visitDate)).size;
  const hasRepeatVisitBadge = recent12mVisits.length >= 3 && recent12mDistinctDates >= 2;

  return {
    restaurantId,
    referenceDate: refDate,
    aggregationWindow: `${windowStartDate} ~ ${refDate} (최근 12개월)`,
    policyDescription: '최근 12개월 내 운영자 검토를 마친 실제 단체 방문 3건 이상 · 서로 다른 방문일 2일 이상 기준 (교사 자격 인증이나 교육청 공식 추천이 아님)',
    totalVerifiedVisits: allVerifiedVisits.length,
    recent12mVisitCount: recent12mVisits.length,
    recent12mDistinctDates,
    excludedDraftOrUnreviewedCount,
    hasRepeatVisitBadge,
    badgeLabel: hasRepeatVisitBadge
      ? '반복 이용 사례 있음'
      : allVerifiedVisits.length > 0
        ? `검토된 이용 사례 ${allVerifiedVisits.length}건`
        : '이용 사례 미등록',
    verifiedVisits: allVerifiedVisits
  };
}

/**
 * 학생 메뉴 항목 및 원재료·조리 과정 답변 표시 정보 구성(FR06, AC17)
 * 메뉴 이름·맵기 조절 가능 여부만으로 알레르기·식사 안전을 자동 판정하지 않는다.
 */
export function evaluateMenuSafetyDisplay(menu) {
  const triLabel = val => (val === 'yes' ? '가능' : val === 'no' ? '불가' : '미확인');
  const ing = menu?.ingredientResponse || { status: 'unknown', answerText: null, cookingProcessNote: null, checkedAt: null };
  const hasIngredientAnswer = ing.status === 'answered' && Boolean(ing.answerText);

  return {
    menuId: menu?.id || null,
    name: menu?.name || '',
    priceText: menu?.priceKRW !== null && menu?.priceKRW !== undefined
      ? `${Number(menu.priceKRW).toLocaleString()}원 (${menu.priceBasis === 'per_person' ? '1인 기준' : menu.priceBasis === 'per_table' ? '테이블 기준' : menu.priceBasis === 'per_set' ? '세트 기준' : '기준 미확인'})`
      : '가격 미확인',
    studentPortionLabel: `학생용 양 조절: ${triLabel(menu?.studentPortion)}`,
    spiceAdjustmentLabel: `맵기 조절: ${triLabel(menu?.spiceAdjustment)}`,
    extraRiceLabel: `추가 밥 제공: ${triLabel(menu?.extraRice)}`,
    altMenuInquiryLabel: `대체 메뉴 문의: ${triLabel(menu?.altMenuInquiry)}`,
    ingredientStatus: hasIngredientAnswer ? 'answered' : 'unknown',
    ingredientLabel: hasIngredientAnswer
      ? `식당 원재료·조리 답변: ${ing.answerText}${ing.cookingProcessNote ? ` (${ing.cookingProcessNote})` : ''} [${ing.checkedAt || '확인일 미상'}]`
      : '원재료·조리 과정 답변: 미확인',
    autoSafetyJudgment: null, // 자동 안전 판정 생성 금지(AC17)
    safetyNotice: '특정 재료 제외나 맵기 조절 가능 여부만으로 전체 알레르기 안전이 보장되지 않으므로 방문 전 식당과 직접 재확인하세요.'
  };
}

/**
 * 공식 지정 정보(위생등급·안심식당 등)의 유효·만료·취소·동명업소 모호 상태 구분(FR06, AC18)
 */
export function evaluateOfficialDesignations(restaurant, referenceDateStr = null) {
  const refDate = (referenceDateStr || getKoreaDateTimeParts(new Date())?.dateStr || '2026-10-19').slice(0, 10);
  const rawList = Array.isArray(restaurant?.officialDesignations) ? restaurant.officialDesignations : [];

  const items = rawList.map(d => {
    const isRevoked = Boolean(d.revokedAt) || d.status === 'revoked';
    const isExpired = Boolean(d.validTo && d.validTo < refDate) || d.status === 'expired';
    const isAmbiguousMatch = d.addressMatchStatus && d.addressMatchStatus !== 'matched';

    let effectiveStatus = 'active';
    let badgeAllowed = true;
    let statusLabel = '유효 지정';

    if (isRevoked) {
      effectiveStatus = 'revoked';
      badgeAllowed = false;
      statusLabel = `지정 취소 (${d.revokedAt || '취소됨'})`;
    } else if (isExpired) {
      effectiveStatus = 'expired';
      badgeAllowed = false;
      statusLabel = `지정 기간 만료 (${d.validTo} 종료)`;
    } else if (isAmbiguousMatch || d.status !== 'active') {
      effectiveStatus = 'unverified_match';
      badgeAllowed = false;
      statusLabel = '상호·주소 대조 검토 중 (유효 배지 제외)';
    }

    return {
      ...d,
      effectiveStatus,
      badgeAllowed,
      statusLabel
    };
  });

  const validDesignations = items.filter(i => i.badgeAllowed);
  return {
    hasValidDesignation: validDesignations.length > 0,
    validDesignations,
    allDesignations: items,
    separationNotice: '공식 지정 유효 여부와 학교·선수단 단체식사 수용 조건은 별개의 정보입니다.'
  };
}

/**
 * 이용 모드(일반 맛집 / 학교 단체식사 / 선수단 식사)별 업종·메뉴 적합성 판정
 * - 초등학교 선생님·초등학생 방문 및 선수단 식사 모드('school' | 'athlete')에서는
 *   포차·술집, 주류 중심 업소, 단순 커피/디저트 카페, 날생선회/술안주 위주 업소를 추천에서 제외한다.
 */
const EXCLUDED_CATEGORIES_FOR_GROUP_MODES = new Set(['포차·술집', '카페·디저트']);
const ALCOHOL_OR_BAR_REGEX = /포차|술집|(?<![제경전진원청충여광상무나파양공영성완])주점|양조장|호프|이자카야|맥주|소주|와인|막걸리/;
const RAW_FISH_OR_ADULT_MENU_REGEX = /선어회|삼치회|활어회|전어회|물회|사시미|해물삼합|돌문어삼합|딱새우회|낙지탕탕이|흑염소/;

// 모드별 적합 여부 저장 (식당 객체·모드 기준, 같은 식당을 모드를 바꿀 때마다 다시 검사하지 않게)
const SUITABLE_CACHE = new WeakMap();
export function isSuitableForMode(place, mode = 'general') {
  if (!place || typeof place !== 'object') return false;
  if (!mode || mode === 'general') return true;
  let byMode = SUITABLE_CACHE.get(place);
  if (byMode && byMode.name === place.name && mode in byMode.result) return byMode.result[mode];
  if (!byMode || byMode.name !== place.name) {
    byMode = { name: place.name, result: {} };
    SUITABLE_CACHE.set(place, byMode);
  }
  const ok = computeSuitableForMode(place, mode);
  byMode.result[mode] = ok;
  return ok;
}

function computeSuitableForMode(place, mode) {

  const categories = Array.isArray(place.categoryIds)
    ? place.categoryIds
    : (place.category ? [place.category] : []);

  // 1) 포차·술집 및 카페·디저트 카테고리 제외
  if (categories.some(c => EXCLUDED_CATEGORIES_FOR_GROUP_MODES.has(c))) {
    return false;
  }

  const nameAndMenu = `${place.name || ''} ${place.menuSummary || ''} ${place.menu || ''}`;

  // 2) 상호나 메뉴에 포차·술집·양조장·주류가 포함된 곳 제외 (예: 41번포차, 교동포차 등)
  if (ALCOHOL_OR_BAR_REGEX.test(nameAndMenu)) {
    return false;
  }

  // 3) 초등학생·선수단 단체 식사에 부적합한 날생선회·술안주 전용 업소 제외
  if (RAW_FISH_OR_ADULT_MENU_REGEX.test(nameAndMenu)) {
    return false;
  }

  // 4) 선수단 식사 모드에서는 간식성 매점 단품 업소 제외
  if (mode === 'athlete' && /매점|꼬마김밥/.test(nameAndMenu)) {
    return false;
  }

  return true;
}

/**
 * 현재 선택된 모드에 적합한 카테고리 버튼 목록 및 추천 순서 반환
 */
const PREFERRED_CATEGORY_ORDER_BY_MODE = {
  school: ['백반·한식', '양식·일식', '고기', '한정식', '국밥·탕', '면', '분식·중식', '닭요리'],
  athlete: ['고기', '백반·한식', '국밥·탕', '닭요리', '한정식', '양식·일식', '면', '분식·중식'],
  general: ['백반·한식', '고기', '양식·일식', '국밥·탕', '한정식', '면', '닭요리', '분식·중식', '해산물', '게장', '짱뚱어·꼬막', '장어', '재첩', '카페·디저트', '포차·술집']
};

export function getCategoriesForMode(restaurantsOrMode = [], mode = 'general') {
  if (typeof restaurantsOrMode === 'string') {
    const m = restaurantsOrMode;
    return [...(PREFERRED_CATEGORY_ORDER_BY_MODE[m] || PREFERRED_CATEGORY_ORDER_BY_MODE.general)];
  }
  const restaurants = Array.isArray(restaurantsOrMode) ? restaurantsOrMode : [];
  const suitablePlaces = restaurants.filter(p => isSuitableForMode(p, mode));
  const rawCats = [
    ...new Set(
      suitablePlaces
        .flatMap(p => (Array.isArray(p.categoryIds) ? p.categoryIds : [p.category]))
        .filter(Boolean)
    )
  ].filter(cat => (mode === 'general' ? true : !EXCLUDED_CATEGORIES_FOR_GROUP_MODES.has(cat)));

  const orderList = PREFERRED_CATEGORY_ORDER_BY_MODE[mode] || PREFERRED_CATEGORY_ORDER_BY_MODE.general;
  return rawCats.sort((a, b) => {
    const ia = orderList.indexOf(a);
    const ib = orderList.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return KO_COLLATOR.compare(a, b);
  });
}

/**
 * 초등 저학년·학생 선호(안 매운 메뉴) 자동 태그 판정(#9)
 * - AC17 준수: 알레르기·식품 안전 보장이 아니라 초등학생이 먹기 편한 안 매운 대표 식사 메뉴 보유 여부를 안내한다.
 */
const KID_FRIENDLY_NON_SPICY_MENU_REGEX = /돈가스|돈까스|함박|오므라이스|카레|수제버거|떡갈비|불고기|설렁탕|곰탕|갈비탕|삼계탕|백숙|칼국수|만두|우동|자장|짜장|탕수육|생선구이|고등어구이|가자미구이|삼치구이|순살|미역국|하얀순두부|맑은순두부|콩나물국밥|보쌈|수육|전복죽|유부초밥|계란말이/;
const SPICY_ONLY_HEAVY_REGEX = /불닭|마라탕|마라샹궈|엽기떡볶이|매운갈비찜|낙지볶음|쭈꾸미볶음|주꾸미볶음|곱창전골|막창|닭발|아구찜|해물찜/;

export function evaluateElementaryMenuFriendliness(place) {
  if (!place || typeof place !== 'object') {
    return { isKidFriendlyNonSpicy: false, badgeLabel: null };
  }
  if (!isSuitableForMode(place, 'school')) {
    return { isKidFriendlyNonSpicy: false, badgeLabel: null };
  }

  const menuNames = Array.isArray(place.menus) ? place.menus.map(m => m.name).join(' ') : '';
  const text = `${place.name || ''} ${place.menu || ''} ${place.menuSummary || ''} ${menuNames} ${place.note || ''}`;

  const hasNonSpicyStaple = KID_FRIENDLY_NON_SPICY_MENU_REGEX.test(text);
  const hasSpiceAdjustment = Array.isArray(place.menus) && place.menus.some(m => m.spiceAdjustment === 'yes');
  const isHeavySpicyOnly = SPICY_ONLY_HEAVY_REGEX.test(text) && !hasNonSpicyStaple && !hasSpiceAdjustment;

  if (isHeavySpicyOnly) {
    return { isKidFriendlyNonSpicy: false, badgeLabel: null };
  }

  if (hasNonSpicyStaple || hasSpiceAdjustment) {
    return {
      isKidFriendlyNonSpicy: true,
      badgeLabel: '🧒 초등 선호(안 매움)'
    };
  }

  return { isKidFriendlyNonSpicy: false, badgeLabel: null };
}

/**
 * 일반 검색창에서 체험처·박물관·경기장 이름으로 바로 검색할 때 기준점 자동 매칭(#7)
 */
const FALLBACK_SCHOOL_TRIP_LANDMARKS = [
  { id: 'lm-gyeongbokgung', name: '경복궁·국립고궁박물관', regionCode: 'seoul-jongno', lat: 37.5796, lng: 126.9770, keywords: ['경복궁', '국립고궁박물관', '고궁박물관'] },
  { id: 'lm-seoul-history', name: '서울역사박물관·광화문광장', regionCode: 'seoul-jongno', lat: 37.5704, lng: 126.9706, keywords: ['서울역사박물관', '광화문광장', '광화문'] },
  { id: 'lm-suwon-hwaseong', name: '수원화성 행궁·박물관', regionCode: 'gyeonggi-suwon', lat: 37.2827, lng: 127.0136, keywords: ['수원화성', '화성행궁'] },
  { id: 'lm-folk-village', name: '한국민속촌·경기도어린이박물관', regionCode: 'gyeonggi-suwon', lat: 37.2588, lng: 127.1178, keywords: ['한국민속촌', '민속촌', '경기도어린이박물관'] },
  { id: 'lm-incheon-openport', name: '인천개항박물관·차이나타운', regionCode: 'incheon-junggu', lat: 37.4735, lng: 126.6215, keywords: ['인천개항박물관', '개항박물관', '차이나타운'] },
  { id: 'lm-ojukheon', name: '오죽헌·강릉시립박물관', regionCode: 'gw-gangneung', lat: 37.7791, lng: 128.8794, keywords: ['오죽헌', '강릉시립박물관'] },
  { id: 'lm-chuncheon-museum', name: '국립춘천박물관', regionCode: 'gw-chuncheon', lat: 37.8639, lng: 127.7532, keywords: ['국립춘천박물관', '춘천박물관', '애니메이션박물관'] },
  { id: 'lm-science-museum', name: '국립중앙과학관·엑스포과학공원', regionCode: 'daejeon-yuseong', lat: 36.3756, lng: 127.3765, keywords: ['국립중앙과학관', '중앙과학관', '대전과학관', '엑스포과학공원'] },
  { id: 'lm-gongju-tomb', name: '무령왕릉·공산성·국립공주박물관', regionCode: 'cn-gongju', lat: 36.4658, lng: 127.1135, keywords: ['무령왕릉', '공산성', '국립공주박물관', '국립부여박물관', '백제문화단지'] },
  { id: 'lm-bulguksa', name: '불국사·동궁과월지·첨성대', regionCode: 'gb-gyeongju', lat: 35.7898, lng: 129.3320, keywords: ['불국사', '국립경주박물관', '첨성대', '대릉원', '동궁과월지', '보문단지'] },
  { id: 'lm-daegu-museum', name: '국립대구박물관·근대역사관', regionCode: 'daegu-junggu', lat: 35.8458, lng: 128.6375, keywords: ['국립대구박물관', '대구근대역사관', '대구어린이세상'] },
  { id: 'lm-haeundae', name: '해운대해수욕장·부산아쿠아리움', regionCode: 'busan-haeundae', lat: 35.1587, lng: 129.1604, keywords: ['부산아쿠아리움', '씨라이프', '국립해양박물관', '동백섬'] },
  { id: 'lm-tongyeong-cable', name: '통영케이블카·이순신공원', regionCode: 'gn-tongyeong', lat: 34.8286, lng: 128.4235, keywords: ['통영케이블카', '스카이라인루지', '이순신공원'] },
  { id: 'lm-jeonju-hanok', name: '전주한옥마을·국립전주박물관', regionCode: 'jb-jeonju', lat: 35.8147, lng: 127.1526, keywords: ['전주한옥마을', '국립전주박물관', '경기전'] },
  { id: 'lm-gwangju-acc', name: '국립아시아문화전당·국립광주박물관', regionCode: 'gj-donggu', lat: 35.1468, lng: 126.9202, keywords: ['국립아시아문화전당', '아시아문화전당', '국립광주박물관'] },
  { id: 'lm-mokpo-cable', name: '국립해양유물전시관·목포해상케이블카', regionCode: 'jn-mokpo', lat: 34.7932, lng: 126.3792, keywords: ['국립해양유물전시관', '목포해상케이블카', '목포자연사박물관'] },
  { id: 'lm-naro-space', name: '나로우주센터 우주과학관', regionCode: 'jn-goheung', lat: 34.4392, lng: 127.5305, keywords: ['나로우주센터', '우주과학관'] },
  { id: 'lm-yeosu-expo', name: '여수세계박람회장', regionCode: 'jn-yeosu', lat: 34.7495, lng: 127.7475, keywords: ['여수세계박람회장', '여수엑스포', '아쿠아플라넷여수', '진남종합운동장', '진남관'] },
  { id: 'lm-suncheon-garden', name: '순천만국가정원', regionCode: 'jn-suncheon', lat: 34.9286, lng: 127.4988, keywords: ['순천만국가정원', '순천만습지', '팔마종합운동장', '순천만'] },
  { id: 'lm-gwangyang-stadium', name: '광양공설운동장', regionCode: 'jn-gwangyang', lat: 34.9844, lng: 127.5761, keywords: ['광양공설운동장', '백운산자연휴양림'] },
  { id: 'lm-jeju-stadium', name: '제주종합경기장·성산일출봉', regionCode: 'jj-jeju', lat: 33.4996, lng: 126.5152, keywords: ['제주종합경기장', '성산일출봉', '국립제주박물관'] }
];

const GENERIC_VENUE_STOPWORDS = new Set(['박물관', '과학관', '운동장', '종합운동장', '체육관', '공원', '광장', '해수욕장', '관광지', '유적지']);

// 같은 음식인데 다르게 적는 말을 한 가지로 맞춘다 (자료에도 두 표기가 섞여 있다)
const SPELLING_VARIANTS = [
  [/돈까/g, '돈가'],
  [/자장/g, '짜장'],
  [/떡뽁이|떡복이|떡볶기/g, '떡볶이'],
  [/쭈꾸미|쭈구미/g, '주꾸미'],
  [/아구(?=찜|탕|수육|불고기)/g, '아귀'],
  [/육계장/g, '육개장'],
  [/찌게/g, '찌개'],
  [/순댓국/g, '순대국'],
  [/만둣국/g, '만두국'],
  [/북엇국/g, '북어국'],
  [/낚지/g, '낙지']
];

/** 검색 비교용 글자: 소문자, 공백 제거, 같은 음식의 다른 표기 통일 */
export function normalizeSearchText(text) {
  let t = String(text || '').toLowerCase().replace(/\s+/g, '');
  for (const [re, to] of SPELLING_VARIANTS) t = t.replace(re, to);
  return t;
}

// 식당별 검색용 글자 저장 (글자를 칠 때마다 1만여 곳을 다시 만들지 않게)
const HAYSTACK_CACHE = new WeakMap();
function getSearchHaystack(place) {
  let h = HAYSTACK_CACHE.get(place);
  if (h === undefined) {
    const categories = Array.isArray(place.categoryIds) ? place.categoryIds : [place.category];
    const menuNames = Array.isArray(place.menus) ? place.menus.map(m => m.name) : [place.menu];
    // 항목 사이에 '|'를 넣어 앞 항목 끝과 뒤 항목 앞이 이어져 잘못 맞는 일을 막는다
    h = [place.name, place.branchName, place.city, place.address, ...categories, ...menuNames, place.note]
      .filter(Boolean)
      .map(normalizeSearchText)
      .join('|');
    HAYSTACK_CACHE.set(place, h);
  }
  return h;
}

/** 검색어를 띄어 쓴 단어로 나눠 모두 들어 있는지 볼 목록 (예: '강남 돈까스' → ['강남', '돈가스']) */
function searchTokens(query) {
  return String(query || '').split(/\s+/).map(normalizeSearchText).filter(Boolean);
}

export function matchVenueFromQuery(query = '', venues = []) {
  const rawQ = String(query || '').trim();
  if (!rawQ || rawQ.length < 2) return null;
  const lowerQ = rawQ.toLowerCase();

  const candidateEntries = [];

  for (const v of venues || []) {
    if (!v || !v.name || !Number.isFinite(v.location?.lat) || !Number.isFinite(v.location?.lng)) continue;
    const rawTokens = v.name
      .split(/[·()/\s]+/)
      .map(t => t.trim())
      .filter(t => t.length >= 2 && !GENERIC_VENUE_STOPWORDS.has(t));
    candidateEntries.push({
      id: v.id,
      name: v.name,
      regionCode: v.regionCode || null,
      lat: v.location.lat,
      lng: v.location.lng,
      type: v.type || 'attraction',
      keywords: [v.name, ...rawTokens]
    });
  }

  for (const lm of FALLBACK_SCHOOL_TRIP_LANDMARKS) {
    candidateEntries.push({
      id: lm.id,
      name: lm.name,
      regionCode: lm.regionCode,
      lat: lm.lat,
      lng: lm.lng,
      type: 'attraction',
      keywords: lm.keywords
    });
  }

  let bestMatch = null;
  let matchedKeyword = '';

  for (const entry of candidateEntries) {
    for (const kw of entry.keywords) {
      const lkw = kw.toLowerCase();
      if (lkw.length >= 2 && lowerQ.includes(lkw)) {
        if (!bestMatch || lkw.length > matchedKeyword.length) {
          bestMatch = entry;
          matchedKeyword = lkw;
        }
      }
    }
  }

  if (!bestMatch) return null;

  const remainingQuery = lowerQ
    .replace(matchedKeyword, ' ')
    .replace(/\b(근처|주변|인근|앞|맛집|식당|추천|단체식사|단체)\b/g, ' ')
    .replace(/(근처|주변|인근|맛집|식당)/g, ' ')
    .trim();

  return {
    venue: bestMatch,
    matchedKeyword,
    remainingQuery
  };
}

const POPULAR_MENU_SUGGESTIONS = [
  { label: '돈가스·카레', query: '돈가스', sub: '초등학생 인기 안 매운 메뉴' },
  { label: '불고기·떡갈비', query: '불고기', sub: '학교·선수단 든든한 고기' },
  { label: '칼국수·만두', query: '칼국수', sub: '부담 없는 단체 식사' },
  { label: '설렁탕·갈비탕', query: '갈비탕', sub: '선수단·교사 선호 국밥·탕' },
  { label: '삼계탕·닭갈비', query: '삼계탕', sub: '보양·단체 인기 메뉴' },
  { label: '백반·한정식', query: '백반', sub: '교사·단체 정식' },
  { label: '착한가격업소', query: '착한가격', sub: '가성비 1인 예산 절약' }
];

/**
 * 검색창 자동완성 목록 생성(#7: 최근 검색 · 체험처/박물관 · 시군구 지역 · 인기 메뉴)
 */
export function buildSearchSuggestions(query = '', { venues = [], regions = [], recentQueries = [] } = {}) {
  const rawQ = String(query || '').trim();
  const q = rawQ.toLowerCase();
  const results = [];
  const seenKeys = new Set();
  const pushUnique = (item) => {
    const key = `${item.kind}:${item.value}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    results.push(item);
  };

  if (!q) {
    for (const rq of (recentQueries || []).slice(0, 4)) {
      const clean = String(rq || '').trim();
      if (!clean) continue;
      pushUnique({ kind: 'recent', icon: '🕘', label: clean, sub: '최근 검색', value: clean });
    }
    for (const lm of FALLBACK_SCHOOL_TRIP_LANDMARKS.slice(0, 5)) {
      pushUnique({
        kind: 'venue',
        icon: '📍',
        label: lm.name,
        sub: '체험처·박물관 근처 거리순',
        value: lm.keywords[0] || lm.name,
        regionCode: lm.regionCode
      });
    }
    for (const m of POPULAR_MENU_SUGGESTIONS.slice(0, 4)) {
      pushUnique({ kind: 'menu', icon: '🍽️', label: m.label, sub: m.sub, value: m.query });
    }
    return results.slice(0, 10);
  }

  const venuePool = [
    ...(venues || []).map(v => ({
      name: v.name,
      regionCode: v.regionCode || null,
      keywords: [v.name],
      sub: v.typeLabel || '체험처·시설'
    })),
    ...FALLBACK_SCHOOL_TRIP_LANDMARKS.map(lm => ({
      name: lm.name,
      regionCode: lm.regionCode,
      keywords: [lm.name, ...(lm.keywords || [])],
      sub: '전국 체험처·박물관'
    }))
  ];
  let venueCount = 0;
  for (const v of venuePool) {
    if (venueCount >= 4) break;
    const hit = v.keywords.some(kw => String(kw || '').toLowerCase().includes(q));
    if (!hit) continue;
    pushUnique({
      kind: 'venue',
      icon: '📍',
      label: v.name,
      sub: v.sub,
      value: v.keywords[1] || v.name.split('·')[0],
      regionCode: v.regionCode
    });
    venueCount += 1;
  }

  let regionCount = 0;
  for (const r of regions || []) {
    if (regionCount >= 4) break;
    const hay = [r.name, r.shortName, r.sidoName, ...(r.aliases || [])].filter(Boolean).join(' ').toLowerCase();
    if (!hay.includes(q)) continue;
    const count = r.stats?.totalRestaurants ?? 0;
    pushUnique({
      kind: 'region',
      icon: '🏙️',
      label: `${r.sidoName ? `${r.sidoName} ` : ''}${r.name}`,
      sub: `등록 ${count.toLocaleString()}곳 · 이 지역으로 이동`,
      value: r.regionCode,
      regionCode: r.regionCode
    });
    regionCount += 1;
  }

  for (const m of POPULAR_MENU_SUGGESTIONS) {
    if (m.label.toLowerCase().includes(q) || m.query.toLowerCase().includes(q) || m.sub.toLowerCase().includes(q)) {
      pushUnique({ kind: 'menu', icon: '🍽️', label: m.label, sub: m.sub, value: m.query });
    }
  }

  for (const rq of recentQueries || []) {
    const clean = String(rq || '').trim();
    if (clean && clean.toLowerCase().includes(q)) {
      pushUnique({ kind: 'recent', icon: '🕘', label: clean, sub: '최근 검색', value: clean });
    }
  }

  return results.slice(0, 8);
}

/**
 * 초등학교 선생님·초등학생 및 선수단 모드별 맞춤 추천 우선순위 점수 계산 (높을수록 상단 추천)
 */
export function computeModeRecommendationScore(place, mode = 'general') {
  let score = 0;
  const categories = Array.isArray(place.categoryIds) ? place.categoryIds : [place.category];
  const primaryCat = categories[0] || '';
  const text = `${place.name || ''} ${place.menuSummary || ''} ${place.menu || ''} ${place.note || ''}`;

  // 1) 단체 수용 확인 완료(초등·선수단 맞춤 큐레이션 식당) 최우선
  if (place.groupProfile?.availability === 'yes') {
    score += 300;
  }

  // 2) 지도 좌표가 확인된 식당 우선
  if (isMappablePlace(place)) {
    score += 40;
  }

  if (mode === 'school') {
    // 초등학교 선생님과 초등학생이 가장 선호하는 대표 식사 메뉴 가산점
    if (/돈가스|돈까스|함박스테이크|카레|떡갈비|불고기|수제버거|오므라이스/.test(text)) {
      score += 120;
    } else if (/백반|정식|비빔밥|칼국수|만두|수제비|밀면|냉면|짜장|탕수육|보쌈|삼계탕|간장닭갈비|순살/.test(text)) {
      score += 80;
    }
    const catRank = PREFERRED_CATEGORY_ORDER_BY_MODE.school.indexOf(primaryCat);
    if (catRank !== -1) {
      score += (10 - catRank) * 5;
    }
  } else if (mode === 'athlete') {
    // 초등 선수단 영양·단백질 보충 식사 메뉴 가산점
    if (/불고기|떡갈비|갈비탕|설렁탕|곰탕|삼계탕|백숙|돼지갈비|삼겹살|수육|보쌈|돈가스|돈까스/.test(text)) {
      score += 130;
    } else if (/백반|한정식|국밥|닭갈비|닭구이|오리|칼국수|만두/.test(text)) {
      score += 85;
    }
    if (place.groupProfile?.earlyBreakfast?.availability === 'yes') {
      score += 25;
    }
    const catRank = PREFERRED_CATEGORY_ORDER_BY_MODE.athlete.indexOf(primaryCat);
    if (catRank !== -1) {
      score += (10 - catRank) * 5;
    }
  } else {
    // 일반 모드에서도 포차·술집이나 숫자 시작 상호가 무조건 최상단에 오지 않도록 식사 업종 우선
    if (primaryCat === '포차·술집') {
      score -= 100;
    } else if (/돈가스|돈까스|불고기|떡갈비|백반|한정식|갈비탕|설렁탕|칼국수/.test(text)) {
      score += 50;
    }
  }

  return score;
}

/**
 * 검색·필터·단체 조건 분류·정렬 통합 실행(FR01, FR03, FR04)
 * - 단체 조건이 입력된 경우 결과를 '확인된 조건 충족(confirmedMetList)'과 '추가 확인 필요(needsCheckList)'로 분리한다.
 * - 확인된 필수 조건 불충족(unmet)은 기본 결과에서 제외하되 제외 건수를 반환한다.
 */
// 한글 이름 정렬용 비교기 (localeCompare를 수천 번 부르는 것보다 훨씬 빠르고 결과는 같다)
const KO_COLLATOR = new Intl.Collator('ko');
// 식당별 판정 결과 저장 (식당 객체가 사라지면 함께 사라진다)
const EVALUATION_CACHE = new WeakMap();
// 식당 이름의 한글 정렬 순위 (식당 ID → { rank, name }, 모드가 바뀌어도 그대로 쓴다)
const NAME_RANK = new Map();

/** 판정 결과를 함께 쓸 조건(날짜·모드·단체 조건)과 그 열쇠 */
function buildEvaluationContext(filterState = {}) {
  const { mode = 'general', groupCriteria = {}, referenceDateStr = null } = filterState;
  const normalizedCriteria = normalizeGroupSearchCriteria(groupCriteria);
  const todayStr = referenceDateStr || getKoreaDateTimeParts(new Date())?.dateStr || null;
  return { mode, normalizedCriteria, todayStr, evalKey: `${todayStr}|${mode}|${JSON.stringify(normalizedCriteria)}` };
}

/** 식당 하나의 판정 결과 (조건이 같으면 지난 결과를 다시 쓴다, 식당마다 최근 4가지 조건까지 보관) */
function getCachedEvaluation(place, ctx, visitRecords) {
  let evalsByKey = EVALUATION_CACHE.get(place);
  if (!evalsByKey) {
    evalsByKey = new Map();
    if (place && typeof place === 'object') EVALUATION_CACHE.set(place, evalsByKey);
  }
  let cachedEval = evalsByKey.get(ctx.evalKey);
  if (!cachedEval || cachedEval.visitRecords !== visitRecords) {
    if (evalsByKey.size >= 4) evalsByKey.clear();
    cachedEval = {
      key: ctx.evalKey,
      visitRecords,
      todayStr: ctx.todayStr,
      groupMatch: evaluateRestaurantGroupMatch(place, ctx.normalizedCriteria, { referenceDateStr: ctx.todayStr }),
      modeScore: computeModeRecommendationScore(place, ctx.mode),
      hasPerPersonPrice: (place.menus || []).some(m => m.priceKRW !== null && m.priceKRW !== undefined && m.priceBasis === 'per_person')
    };
    evalsByKey.set(ctx.evalKey, cachedEval);
  }
  return cachedEval;
}

/**
 * 다른 모드로 바꿀 때 바로 보이도록, 한가한 시간에 판정 결과를 미리 계산해 둔다.
 * places[start]부터 count곳만 계산하고 다음 시작 위치를 돌려준다.
 */
export function warmRestaurantEvaluations(places = [], filterState = {}, visitRecords = [], start = 0, count = 300) {
  const ctx = buildEvaluationContext(filterState);
  const end = Math.min(places.length, start + count);
  for (let i = start; i < end; i++) {
    const place = places[i];
    if (!isSuitableForMode(place, ctx.mode)) continue;
    const cachedEval = getCachedEvaluation(place, ctx, visitRecords);
    // 기준점이 없을 때 쓰는 결과 객체도 미리 만들어 둔다
    if (!filterState.referencePoint) getEnriched(place, cachedEval, null);
  }
  return end;
}

// 목록·상세 화면에서만 쓰는 판정은 처음 읽을 때 계산한다 (전국 1만여 곳을 처음 거를 때 시간을 줄인다)
const LAZY_SUMMARIES = {
  visitSummary: (place, ev) => aggregateVisitRecordsForRestaurant(ev.visitRecords, place.id, ev.todayStr),
  designationSummary: (place, ev) => evaluateOfficialDesignations(place, ev.todayStr),
  kidFriendlySummary: place => evaluateElementaryMenuFriendliness(place)
};
function lazySummary(place, cachedEval, key) {
  if (!(key in cachedEval)) cachedEval[key] = LAZY_SUMMARIES[key](place, cachedEval);
  return cachedEval[key];
}
const EVAL_REF = Symbol('evaluation');
const PLACE_REF = Symbol('place');
// 결과 객체의 원형: 위 판정들을 읽을 때 계산한다 (객체마다 속성을 정의하는 것보다 빠르다)
const ENRICHED_PROTO = {};
for (const key of Object.keys(LAZY_SUMMARIES)) {
  Object.defineProperty(ENRICHED_PROTO, key, {
    get() { return lazySummary(this[PLACE_REF], this[EVAL_REF], key); },
    set(value) { Object.defineProperty(this, key, { value, enumerable: true, configurable: true, writable: true }); },
    enumerable: false,
    configurable: false
  });
}

/** 목록·지도에 넘길 결과 객체 (기준점 거리가 같으면 지난번 객체를 다시 쓴다) */
function getEnriched(place, cachedEval, straightDistanceKm) {
  if (cachedEval.enriched && cachedEval.distanceKm === straightDistanceKm) return cachedEval.enriched;
  const enriched = Object.assign(Object.create(ENRICHED_PROTO), place);
  enriched.distance = straightDistanceKm !== null ? straightDistanceKm : Infinity;
  enriched.straightDistanceKm = straightDistanceKm;
  enriched.straightDistanceLabel = formatStraightDistance(straightDistanceKm);
  enriched.groupMatch = cachedEval.groupMatch;
  enriched.modeScore = cachedEval.modeScore;
  enriched.hasPerPersonPrice = cachedEval.hasPerPersonPrice;
  enriched[PLACE_REF] = place;
  enriched[EVAL_REF] = cachedEval;
  cachedEval.enriched = enriched;
  cachedEval.distanceKm = straightDistanceKm;
  return cachedEval.enriched;
}

/** 이름 정렬 순위를 미리 정해 둔다 (전체 식당 기준 순위라 일부만 골라도 순서가 같다) */
export function warmNameRanks(places = []) {
  let fresh = true;
  for (const p of places) {
    const r = NAME_RANK.get(p.id);
    if (!r || r.name !== p.name) {
      fresh = false;
      break;
    }
  }
  if (fresh) return;
  const sorted = [...places].sort((a, b) => KO_COLLATOR.compare(a.name || '', b.name || ''));
  NAME_RANK.clear();
  let rank = 0;
  for (let i = 0; i < sorted.length; i++) {
    // 이름이 같으면 같은 순위 (원래 정렬과 같은 결과)
    if (i > 0 && KO_COLLATOR.compare(sorted[i - 1].name || '', sorted[i].name || '') !== 0) rank = i;
    NAME_RANK.set(sorted[i].id, { rank, name: sorted[i].name });
  }
}

const SORT_KEY = Symbol('defaultSortKey');
const SCORE_OFFSET = 8192; // 모드 점수(정수)를 0~16383 범위로 옮긴다
/**
 * 기본 정렬 순서(단체 조건 충족 먼저 → 영업시간 확인 → 1인 가격 확인(학교·선수단) → 모드 점수 높은 순 → 이름)를
 * 정수 하나로 만들어 붙인다. 점수가 정수가 아니거나 범위를 넘거나 이름 순위가 없으면 false (원래 비교 함수로 정렬)
 */
function attachDefaultSortKeys(lists, mode, hasCriteria) {
  for (const list of lists) {
    for (const p of list) {
      const rank = nameRankOf(p);
      const score = p.modeScore;
      if (rank === undefined || rank >= 2 ** 22 || !Number.isInteger(score) || score <= -SCORE_OFFSET || score >= SCORE_OFFSET) return false;
      const notMet = hasCriteria && p.groupMatch?.status !== 'met' ? 1 : 0;
      const unknownHours = p.openingHours?.status === 'unknown' ? 1 : 0;
      const noPrice = mode !== 'general' && !p.hasPerPersonPrice ? 1 : 0;
      p[SORT_KEY] = (((notMet * 2 + unknownHours) * 2 + noPrice) * 16384 + (SCORE_OFFSET - score)) * 2 ** 22 + rank;
    }
  }
  return true;
}

const nameRankOf = p => {
  const r = NAME_RANK.get(p.id);
  return r && r.name === p.name ? r.rank : undefined;
};

export function filterAndClassifyRestaurants(restaurants = [], filterState = {}, visitRecords = []) {
  const {
    mode = 'general',
    regionCode = 'all',
    city = 'all',
    category = 'all',
    query = '',
    favOnly = false,
    openOnly = false,
    favoriteIds = new Set(),
    referencePoint = null, // { lat, lng, label, type }
    mapBounds = null,      // { swLat, swLng, neLat, neLng } 현재 지도 영역 내 재검색(#6)
    venues = [],           // 검색창에서 체험처·박물관·경기장 이름 검색 시 자동 매칭용(#7)
    sortBy = 'default',    // 'default' | 'distance' | 'price' | 'checkedAt'
    includeNeedsCheck = true,
    groupCriteria = {},
    now = new Date(),
    referenceDateStr = null
  } = filterState;

  const normalizedCriteria = normalizeGroupSearchCriteria(groupCriteria);
  const q = String(query || '').trim().toLowerCase();

  // 검색창에 체험처·박물관·경기장 이름을 입력한 경우 기준점 자동 인식(#7)
  const venueMatch = q ? matchVenueFromQuery(query, venues) : null;
  const effectiveRefPoint = referencePoint || (venueMatch ? {
    lat: venueMatch.venue.lat,
    lng: venueMatch.venue.lng,
    label: venueMatch.venue.name,
    type: venueMatch.venue.type || 'attraction',
    autoMatchedFromQuery: true
  } : null);

  // 권역 묶음 코드('nationwide', 'seoul-metro', 'all' 등) 해석
  const groupDef = REGION_GROUPS[regionCode] || null;
  const allowedRegionSet = groupDef
    ? (groupDef.regionCodes ? new Set(groupDef.regionCodes) : null)
    : (regionCode && regionCode !== 'all' && regionCode !== 'nationwide' ? new Set([regionCode]) : null);

  const queryTokens = searchTokens(q);
  const venueTokens = searchTokens(venueMatch?.remainingQuery);

  const allEvaluated = [];
  const confirmedMetList = [];
  const needsCheckList = [];
  const excludedUnmetList = [];

  // 오늘 날짜(한국 시간)는 식당마다 다시 구하지 않고 한 번만 구한다
  const evalContext = buildEvaluationContext(filterState);
  const favSet = favoriteIds instanceof Set ? favoriteIds : new Set(favoriteIds);
  for (const place of restaurants) {
    // 지역 필터
    if (allowedRegionSet && !allowedRegionSet.has(place.regionCode)) continue;
    if (city !== 'all' && place.city !== city && place.regionCode !== city) continue;

    // 이용 모드별 적합 업종·메뉴 필터 (학교 단체식사·선수단 식사에서 술집·포차·카페·날생선회 자동 제외)
    if (!isSuitableForMode(place, mode)) continue;

    // 종류 필터
    const placeCategories = Array.isArray(place.categoryIds) ? place.categoryIds : [place.category];
    if (category !== 'all' && !placeCategories.includes(category)) continue;

    // 즐겨찾기 필터 (문자열 영구 ID 기준)
    if (favOnly && !favSet.has(place.id)) continue;

    // 영업 중 필터
    if (openOnly && getOpenStatus(place, now) !== true) continue;

    // 현재 지도 영역(bounds) 내 필터(#6)
    if (mapBounds && Number.isFinite(mapBounds.swLat) && Number.isFinite(mapBounds.neLat) && Number.isFinite(mapBounds.swLng) && Number.isFinite(mapBounds.neLng)) {
      const coords = getPlaceCoords(place);
      if (!coords) continue;
      if (coords.lat < mapBounds.swLat || coords.lat > mapBounds.neLat || coords.lng < mapBounds.swLng || coords.lng > mapBounds.neLng) {
        continue;
      }
    }

    // 기준점 직선거리 계산(FR04 및 #7 체험처 검색 자동 기준점)
    let straightDistanceKm = null;
    if (effectiveRefPoint && Number.isFinite(effectiveRefPoint.lat) && Number.isFinite(effectiveRefPoint.lng)) {
      const coords = getPlaceCoords(place);
      if (coords) {
        straightDistanceKm = distanceKm(effectiveRefPoint, coords);
      }
    }

    // 검색어(이름·지점명·메뉴·주소·지역·공개 메모 + 체험처·박물관·경기장 반경 매칭 #7)
    if (q) {
      const haystack = getSearchHaystack(place);
      const literalMatch = queryTokens.every(t => haystack.includes(t));
      let landmarkRadiusMatch = false;
      if (!literalMatch && venueMatch) {
        const coords = getPlaceCoords(place);
        const distFromVenue = coords ? distanceKm(venueMatch.venue, coords) : null;
        const isNearVenue = (distFromVenue !== null && distFromVenue <= 15) ||
          (!coords && venueMatch.venue.regionCode && place.regionCode === venueMatch.venue.regionCode);
        if (isNearVenue) {
          landmarkRadiusMatch = venueTokens.every(t => haystack.includes(t));
        }
      }
      if (!literalMatch && !landmarkRadiusMatch) continue;
    }

    const cachedEval = getCachedEvaluation(place, evalContext, visitRecords);
    const { groupMatch } = cachedEval;
    const enriched = getEnriched(place, cachedEval, straightDistanceKm);

    if (groupMatch.status === 'unmet') {
      excludedUnmetList.push(enriched);
      continue;
    }

    if (groupMatch.status === 'needs_check') {
      needsCheckList.push(enriched);
      if (includeNeedsCheck) allEvaluated.push(enriched);
    } else {
      // 'met' 또는 'unset'
      confirmedMetList.push(enriched);
      allEvaluated.push(enriched);
    }
  }

  const minVerifiedPerPersonPrice = p => {
    const perPerson = (p.menus || []).filter(m => m.priceKRW !== null && m.priceBasis === 'per_person');
    if (!perPerson.length) return Infinity;
    return Math.min(...perPerson.map(m => m.priceKRW));
  };

  const sortFn = (a, b) => {
    // 단체 조건이 설정된 경우 '확인된 조건 충족(met)'을 '추가 확인 필요(needs_check)'보다 항상 먼저 배치(PRD 6절)
    if (normalizedCriteria.hasAnyCriterion && a.groupMatch.status !== b.groupMatch.status) {
      if (a.groupMatch.status === 'met') return -1;
      if (b.groupMatch.status === 'met') return 1;
    }
    if (sortBy === 'price') {
      const pa = minVerifiedPerPersonPrice(a);
      const pb = minVerifiedPerPersonPrice(b);
      if (pa !== pb) return pa - pb;
    }
    if (sortBy === 'distance' || (sortBy === 'default' && effectiveRefPoint)) {
      if (a.distance !== b.distance) return a.distance - b.distance;
    }
    if (sortBy === 'checkedAt') {
      const ca = a.groupProfile?.checkedAt || '';
      const cb = b.groupProfile?.checkedAt || '';
      if (ca !== cb) return cb.localeCompare(ca);
    }
    // 기본 정렬에서는 영업시간을 모르는 식당(카카오맵에도 없음)을 뒤로 보낸다
    if (sortBy === 'default') {
      const ua = a.openingHours?.status === 'unknown';
      const ub = b.openingHours?.status === 'unknown';
      if (ua !== ub) return ua ? 1 : -1;
      // 학교·선수단 모드는 예산을 맞춰야 하므로 1인 가격이 확인된 식당을 먼저 보여 준다
      if (mode !== 'general' && a.hasPerPersonPrice !== b.hasPerPersonPrice) return a.hasPerPersonPrice ? -1 : 1;
    }
    // 기본 정렬 시 모드별 초등학생·교사·선수단 추천 적합도 점수 우선 적용
    if (sortBy === 'default' && a.modeScore !== b.modeScore) {
      return b.modeScore - a.modeScore;
    }
    const ra = nameRankOf(a);
    const rb = nameRankOf(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    return KO_COLLATOR.compare(a.name, b.name);
  };

  warmNameRanks(restaurants);
  // 기본 정렬(기준점 없음)은 비교 순서를 숫자 하나로 미리 묶어 정렬한다 (sortFn과 같은 순서, 1만 곳 이상에서 훨씬 빠르다)
  if (sortBy === 'default' && !effectiveRefPoint && attachDefaultSortKeys([allEvaluated, needsCheckList], mode, normalizedCriteria.hasAnyCriterion)) {
    const byKey = (a, b) => a[SORT_KEY] - b[SORT_KEY];
    confirmedMetList.sort(byKey);
    needsCheckList.sort(byKey);
    allEvaluated.sort(byKey);
  } else {
    confirmedMetList.sort(sortFn);
    needsCheckList.sort(sortFn);
    allEvaluated.sort(sortFn);
  }

  return {
    hasGroupCriteria: normalizedCriteria.hasAnyCriterion,
    criteria: normalizedCriteria,
    effectiveReferencePoint: effectiveRefPoint,
    matchedVenue: venueMatch?.venue || null,
    combinedList: allEvaluated,
    confirmedMetList,
    needsCheckList,
    excludedUnmetList,
    counts: {
      totalMatched: allEvaluated.length,
      confirmedMet: confirmedMetList.length,
      needsCheck: needsCheckList.length,
      excludedUnmet: excludedUnmetList.length,
      mappable: allEvaluated.filter(isMappablePlace).length,
      unverifiedCoords: allEvaluated.filter(p => !isMappablePlace(p)).length
    }
  };
}
