// Google Sheets API 연동 서비스
// v1.0.0: 구글 시트 기반 생산관리 시스템

const SHEET_ID = '1aEvc4673J0wZoPuojwgrxVu7qhkR5VuymmlKPdHpNfU';

// 서비스 계정 정보 (환경변수에서 로드)
interface ServiceAccountCredentials {
  client_email: string;
  private_key: string;
}

// JWT 토큰 생성을 위한 Base64 URL 인코딩
function base64UrlEncode(str: string): string {
  const base64 = btoa(str);
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

// JWT 헤더/페이로드 생성
async function createJWT(credentials: ServiceAccountCredentials): Promise<string> {
  const header = {
    alg: 'RS256',
    typ: 'JWT'
  };

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signatureInput = `${encodedHeader}.${encodedPayload}`;

  // RSA-SHA256 서명
  const privateKey = credentials.private_key;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(privateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signatureInput)
  );

  const encodedSignature = base64UrlEncode(String.fromCharCode(...new Uint8Array(signature)));
  return `${signatureInput}.${encodedSignature}`;
}

// PEM 형식을 ArrayBuffer로 변환
function pemToArrayBuffer(pem: string): ArrayBuffer {
  const base64 = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

// 액세스 토큰 획득
async function getAccessToken(credentials: ServiceAccountCredentials): Promise<string> {
  const jwt = await createJWT(credentials);
  
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
  });

  const data = await response.json() as { access_token: string };
  return data.access_token;
}

// ===== 시트 작업 함수들 =====

// ============================================================================
// ★ v3.9.0: 수불 기준일 및 LOT 풀(pool) 계산
// ----------------------------------------------------------------------------
// 원료입고 시트 I열(잔량)은 실제 사용이 반영되지 않아 몇 달 전 LOT가 계속 남아 있었음.
// 기준일 이후로는 I열을 쓰지 않고 아래 규칙으로 LOT 잔량을 계산한다.
//  - 기준일 이후 입고 LOT: 입고량 전량에서 시작, 입고일부터 사용 가능
//  - 기준일 이전 입고 LOT: 품목별 평균 입고주기(I일) 동안 일정하게 소진된다고 보고
//      기준일 시점 잔량 = 입고량 × max(0, 1 − 경과일/I)  → 한 주기보다 오래된 LOT는 0
//  - 재고조정용 가짜 LOT(입고일 2020-01-01 등 기준일 1년 이전)는 0
// 이후 날짜별 로트매칭 사용량을 날짜순으로 차감하며 이어간다.
// ============================================================================
const THOUSANDS_RE = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
export function stripThousands(v: any): any {
  return typeof v === 'string' && THOUSANDS_RE.test(v.trim()) ? v.trim().replace(/,/g, '') : v;
}

export const STOCK_BASELINE_DATE = '2026-09-01';

export type LotPoolItem = { lot: string; expiry: string; qty: number; remaining: number; inboundDate: string };

const normDate = (v: any): string => {
  const t = (v ?? '').toString().replace(/^'/, '').trim();
  const m = t.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
};
const dayDiff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000);

/** 소비기한 빠른 순(빈 값은 맨 뒤) → 입고일 빠른 순 */
export function sortLotsFEFO(lots: LotPoolItem[]) {
  lots.sort((a, b) => {
    if (!a.expiry !== !b.expiry) return a.expiry ? -1 : 1;
    return a.expiry.localeCompare(b.expiry) || a.inboundDate.localeCompare(b.inboundDate);
  });
}

/** 원료입고 시트 행(A:입고일자, B:원료코드, D:로트, E:입고량, H:소비기한, I:잔량) → 기준일 시점 LOT 풀 */
// ★ v3.10.6: 같은 원료가 두 코드로 입고되는 경우 (BOM 코드로 합친다). 입고 LOT 번호는 그대로 둔다.
// ★ v3.10.8: 입고 즉시 사용 원료 — 재고로 두지 않음(수불부 제외), 생산일보에는 직전 입고 LOT 표시
export const DIRECT_USE_CODES = new Set<string>(['R023']);  // 두부

export const MATERIAL_ALIAS: Record<string, string> = {
  R76: 'R102',   // 유기농강력(터키) — BOM은 R102 '유기농강력(터키) R76', 입고는 대부분 R76
};
export function applyMaterialAlias(rows: any[][] | undefined): any[][] | undefined {
  if (!rows) return rows;
  return rows.map(r => {
    const code = r?.[1]?.toString().trim();
    return code && MATERIAL_ALIAS[code] ? [r[0], MATERIAL_ALIAS[code], ...r.slice(2)] : r;
  });
}

// ★ v3.11.0: 동일유형원료 그룹 — BOM에 등록된 원료의 LOT 재고가 모자랄 때, 같은 그룹의 다른 원료 LOT에서 차감한다.
//   (같은 종류 밀가루가 거래처·등록코드별로 따로 입고되는 경우: 강력은 강력끼리, 박력은 박력끼리, 통밀은 통밀끼리)
//   - 그룹은 사용자가 승인한 것만 쓴다 (이름이 같다고 자동으로 묶지 않음 — 유기농/원산지/규격 확인 필요)
//   - 우선순위: BOM 원료 → 그룹에 적은 순서. 그룹 안에서 앞에 쓴 원료부터 먼저 쓴다
//   - 구글시트 '동일유형원료' 탭(A:그룹명, B:원료코드, C:우선순위[선택])이 있으면 그것을, 없으면 아래 기본값을 쓴다
export type SubstituteGroup = { name: string; codes: string[] };
export const DEFAULT_SUBSTITUTE_GROUPS: SubstituteGroup[] = [
  // 일반 원료를 앞에, 유기농 원료는 뒤에 둔다 (일반 제품에 유기농이 먼저 쓰이지 않게)
  { name: '통밀', codes: ['R114', 'RM211', 'RM1040', 'RM1041', 'R104'] },
  { name: '강력', codes: ['R60', 'R113', 'RM1042', 'R102'] },
  { name: '박력', codes: ['R77'] },
];
const normMatCode = (c: any): string => {
  const t = (c ?? '').toString().trim();
  return MATERIAL_ALIAS[t] || t;
};
/** '동일유형원료' 시트 행(A:그룹명, B:원료코드, C:우선순위[선택]) → 그룹 목록. 우선순위가 같거나 비어 있으면 입력 순서 */
export function parseSubstituteGroups(rows: any[][] | undefined): SubstituteGroup[] {
  const byName = new Map<string, Array<{ code: string; pri: number; idx: number }>>();
  (rows || []).forEach((r, idx) => {
    const name = (r?.[0] ?? '').toString().trim();
    const code = normMatCode(r?.[1]);
    if (!name || !code) return;
    const p = parseFloat((r?.[2] ?? '').toString());
    const list = byName.get(name) || [];
    if (!list.some(x => x.code === code)) list.push({ code, pri: Number.isFinite(p) ? p : 1e6, idx });
    byName.set(name, list);
  });
  return [...byName.entries()].map(([name, list]) => ({
    name,
    codes: list.sort((a, b) => a.pri - b.pri || a.idx - b.idx).map(x => x.code),
  }));
}
export type SubstituteIndex = { groupOf: Record<string, string>; codesOf: Record<string, string[]> };
export function buildSubstituteIndex(groups: SubstituteGroup[]): SubstituteIndex {
  const groupOf: Record<string, string> = {};
  const codesOf: Record<string, string[]> = {};
  for (const g of groups) {
    const codes = [...new Set(g.codes.map(normMatCode).filter(Boolean))];
    if (codes.length < 2) continue;                 // 원료가 하나뿐인 그룹은 같은 유형으로 쓸 원료가 없음
    codesOf[g.name] = codes;
    for (const c of codes) if (!groupOf[c]) groupOf[c] = g.name;   // 한 원료는 한 그룹에만
  }
  return { groupOf, codesOf };
}
/** primary 를 뺀 같은 그룹 원료 코드(우선순위 순). 그룹이 없으면 [] */
export function substituteCodesOf(idx: SubstituteIndex, primary: string): string[] {
  const p = normMatCode(primary);
  const g = idx.groupOf[p];
  return g ? idx.codesOf[g].filter(c => c !== p) : [];
}

// ★ v3.10.6: 기초재고가 모자랄 때 가짜 LOT를 만들지 않고, 기준일 이전 마지막 실제 LOT(소비기한 유효)에 더한다.
//   그런 LOT가 없을 때만 false → 호출 쪽에서 '기존재고' LOT로 처리
// 실제 LOT로 채울 수 없는 기초재고: '기존재고-코드' LOT (입고일 = 기준일 전날, 소비기한 = 그 원료의 평소 소비기한으로 환산)
export const OPENING_LOT_PREFIX = '기존재고-';

// ★ v3.10.9: 바코드 '재고 정정/직접 설정'이 만드는 조정 LOT(STADJ·PADJ·BADJ)는 실제 입고 LOT가 아니다
//   (입고일 2020-01-01, 소비기한 없음). 생산일보 원료 LOT에 찍히면 추적성이 깨지므로 LOT 배정 대상에서 제외한다.
export const isAdjustmentLot = (lot: any): boolean => /^(STADJ|PADJ|BADJ)/i.test((lot ?? '').toString().trim());

export function openingStockRow(rows: any[][], code: string, name: string, unit: string, qty: number, baseline: string): any[] {
  const spans: number[] = [];
  for (const r of rows) {
    if (r?.[1]?.toString().trim() !== code) continue;
    const d = normDate(r[0]); const e = normDate(r[7]);
    if (d && e && e > d) spans.push(dayDiff(e, d));
  }
  spans.sort((a, b) => a - b);
  const shelf = spans.length ? spans[Math.floor(spans.length / 2)] : 365;
  const inDate = new Date(Date.parse(baseline) - 86400000).toISOString().slice(0, 10);
  const exp = new Date(Date.parse(inDate) + shelf * 86400000).toISOString().slice(0, 10);
  return [inDate, code, name, `${OPENING_LOT_PREFIX}${code}`, qty, unit, '기존재고', exp, qty];
}

export function bumpRealOpeningLot(rows: any[][], code: string, add: number, baseline: string): boolean {
  let best = -1;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r?.[1]?.toString().trim() !== code) continue;
    const lot = r[3]?.toString() || '';
    if (!lot || lot.startsWith(OPENING_LOT_PREFIX) || isAdjustmentLot(lot)) continue;
    const d = normDate(r[0]); const exp = normDate(r[7]);
    if (!d || d >= baseline) continue;
    if (exp && exp < baseline) continue;
    if (best < 0 || d > normDate(rows[best][0])) best = i;
  }
  if (best < 0) return false;
  const r = [...rows[best]];
  r[4] = Math.round(((parseFloat(r[4]?.toString() || '0') || 0) + add) * 10000) / 10000;
  r[8] = r[4];
  rows[best] = r;
  return true;
}

export function buildBaselineLotPool(inboundRows: any[][], baseline: string, openingOverride?: Record<string, number>): Record<string, LotPoolItem[]> {
  const byCode: Record<string, LotPoolItem[]> = {};
  for (const row of inboundRows) {
    const code = row[1]?.toString().trim() || '';
    const qty = parseFloat(row[4]?.toString() || '0') || 0;
    if (!code || qty <= 0 || isAdjustmentLot(row[3])) continue;   // v3.10.9: 재고조정 LOT 제외
    (byCode[code] ||= []).push({
      lot: row[3]?.toString() || '',
      expiry: normDate(row[7]),
      qty,
      remaining: qty,
      inboundDate: normDate(row[0])
    });
  }
  for (const code of Object.keys(byCode)) {
    const lots = byCode[code];
    const dates = [...new Set(lots.map(l => l.inboundDate).filter(Boolean))].sort();
    const gaps: number[] = [];
    for (let i = 1; i < dates.length; i++) gaps.push(dayDiff(dates[i], dates[i - 1]));
    gaps.sort((a, b) => a - b);
    const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 60;
    const cycle = Math.min(120, Math.max(7, median));
    for (const l of lots) {
      if (!l.inboundDate || l.inboundDate >= baseline) continue;
      const age = dayDiff(baseline, l.inboundDate);
      l.remaining = (l.expiry && l.expiry < baseline) ? 0 : Math.round(l.qty * Math.max(0, 1 - age / cycle) * 10000) / 10000;
    }
    // ★ v3.9.3: 기준일 재고를 지정하면(다음 입고 전까지 실제 사용량 등) 가장 최근 입고 LOT부터 채운다
    const want = openingOverride?.[code];
    if (want !== undefined) {
      // 기존재고 LOT는 항상 전량 먼저 반영, 나머지를 실제 LOT(최근 입고순)에 채운다
      let left = want;
      for (const l of lots) {
        if (!l.lot.startsWith(OPENING_LOT_PREFIX)) continue;
        l.remaining = l.qty;
        left -= l.qty;
      }
      const pre = lots.filter(l => !l.lot.startsWith(OPENING_LOT_PREFIX) && l.inboundDate && l.inboundDate < baseline && !(l.expiry && l.expiry < baseline))
        .sort((a, b) => b.inboundDate.localeCompare(a.inboundDate));
      for (const l of pre) {
        const take = Math.min(l.qty, Math.max(0, left));
        l.remaining = Math.round(take * 10000) / 10000;
        left -= take;
      }
    }
    sortLotsFEFO(lots);
  }
  return byCode;
}

// ============================================================================
// ★ v3.12.0: 실사 기초재고 방식 (실제 수불)
//   기존: 기준일 재고를 입고주기로 '추정'하고 모자라면 '기존재고' LOT를 만들어 맞춤.
//   변경: 기준일(실사일) 시작 시점의 원료·LOT·소비기한·수량을 직접 센 값으로 시작한다.
//        - 추정·보정 없음. 실사 LOT 에 없는 원료는 그 뒤 입고분에서만 차감, 모자라면 '재고부족'/마이너스로 그대로 드러난다.
//        - 실사일 이전 입고 기록은 쓰지 않는다 (실사 수량이 곧 그날 시작 재고).
//   기준일 시작 재고 = 기준일 전날 마감 재고 (기준일 당일 입고분은 기준일 입고로 별도 처리)
// ============================================================================
export type OpeningLot = { code: string; name?: string; lot: string; expiry?: string; qty: number; unit?: string };
export type StockContext = {
  opening?: { date: string; lots: OpeningLot[] };   // 실사 기초재고 (있으면 '실사 방식')
  lockedDates?: string[];                            // 확정(잠금)된 날짜 — 로트매칭을 다시 쓰지 않는다
};

/** 실사 LOT → 입고 행 형식(기준일 전날 입고) + 기준일 이후 입고 행. 기준일 이전 입고 행은 버린다 */
export function openingToInboundRows(opening: { date: string; lots: OpeningLot[] }, inboundRows: any[][]): any[][] {
  const eve = new Date(Date.parse(opening.date) - 86400000).toISOString().slice(0, 10);
  const nameOf: Record<string, { name: string; unit: string }> = {};
  for (const r of inboundRows) {
    const c = normMatCode(r?.[1]); if (c && !nameOf[c]) nameOf[c] = { name: r[2]?.toString() || c, unit: r[5]?.toString() || 'kg' };
  }
  const rows: any[][] = [];
  for (const l of opening.lots) {
    const code = normMatCode(l.code); const qty = Number(l.qty);
    if (!code || !(qty > 0) || !l.lot) continue;
    rows.push([eve, code, l.name || nameOf[code]?.name || code, l.lot, qty, l.unit || nameOf[code]?.unit || 'kg', '실사', l.expiry || '', qty]);
  }
  for (const r of inboundRows) {
    const d = normDate(r?.[0]);
    if (!d || d < opening.date) continue;                  // 실사일 이전·날짜 없는 입고 기록은 쓰지 않음
    rows.push(r);
  }
  return rows;
}

/** 실사 방식 LOT 풀: 모든 행이 수량 그대로 남아 있고(추정·감소 없음), 소비기한 빠른 순 */
export function buildExactLotPool(rows: any[][]): Record<string, LotPoolItem[]> {
  const byCode: Record<string, LotPoolItem[]> = {};
  for (const row of rows) {
    const code = normMatCode(row?.[1]);
    const qty = parseFloat(row?.[4]?.toString() || '0') || 0;
    if (!code || qty <= 0 || isAdjustmentLot(row[3])) continue;
    (byCode[code] ||= []).push({ lot: row[3]?.toString() || '', expiry: normDate(row[7]), qty, remaining: qty, inboundDate: normDate(row[0]) });
  }
  for (const code of Object.keys(byCode)) sortLotsFEFO(byCode[code]);
  return byCode;
}

/** 기준일 이전 날짜 재계산용 (기존 방식: I열 잔량 사용) */
export function buildLegacyLotPool(inboundRows: any[][]): Record<string, LotPoolItem[]> {
  const byCode: Record<string, LotPoolItem[]> = {};
  for (const row of inboundRows) {
    const code = row[1]?.toString() || '';
    const qty = parseFloat(row[4]?.toString() || '0') || 0;
    const remaining = parseFloat(row[8]?.toString() || '0') || 0;
    if (!code || qty <= 0 || remaining <= 0) continue;
    (byCode[code] ||= []).push({ lot: row[3]?.toString() || '', expiry: row[7]?.toString() || '', qty, remaining, inboundDate: '' });
  }
  for (const code of Object.keys(byCode)) byCode[code].sort((a, b) => a.expiry.localeCompare(b.expiry));
  return byCode;
}

export class GoogleSheetsService {
  private credentials: ServiceAccountCredentials;
  private accessToken: string | null = null;

  constructor(clientEmail: string, privateKey: string) {
    this.credentials = { client_email: clientEmail, private_key: privateKey };
  }

  // 토큰 획득 (캐싱)
  private async getToken(): Promise<string> {
    if (!this.accessToken) {
      this.accessToken = await getAccessToken(this.credentials);
    }
    return this.accessToken;
  }

  // 시트 읽기
  async readSheet(sheetName: string, range: string = ''): Promise<any[][]> {
    const token = await this.getToken();
    const fullRange = range ? `${sheetName}!${range}` : sheetName;
    
    const response = await this.fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}`,
      { headers: { Authorization: `Bearer ${token}` } },
      `readSheet ${fullRange}`, 5, true
    );
    if (!response) return [];

    const data = await response.json() as { values?: any[][] };
    // ★ v3.9.6: 시트 셀 서식 때문에 '3,085.01' 처럼 천 단위 쉼표가 붙어 오면 parseFloat 가 3 으로 읽던 문제
    //   → 순수 숫자(천 단위 쉼표 형식)인 셀만 쉼표 제거 (날짜·코드·문자열은 그대로)
    return (data.values || []).map(row => row.map(stripThousands));
  }

  /**
   * ★ v3.9.0: 구글 API 호출 재시도 + 실패 시 예외
   * 이전에는 429(요청 한도)/5xx 응답도 빈 배열로 처리되어,
   * 읽기 실패 → "데이터 없음"으로 오인 → 시트 전체 clear 후 일부만 재작성(이력 유실),
   * 전일재고 0으로 시작(수불 연속성 끊김) 문제가 발생했음.
   */
  private async fetchWithRetry(url: string, init: RequestInit, label: string, maxTries = 5, allowMissingRange = false): Promise<Response | null> {
    let lastStatus = 0;
    let lastBody = '';
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      const res = await fetch(url, init);
      if (res.ok) return res;
      lastStatus = res.status;
      lastBody = (await res.text()).slice(0, 300);
      // 없는 시트 탭(예: 원료마스터) 읽기는 기존처럼 '빈 데이터'로 취급
      if (allowMissingRange && res.status === 400 && lastBody.includes('Unable to parse range')) {
        console.warn(`[sheets] ${label}: 시트/범위 없음 → 빈 데이터로 처리`);
        return null;
      }
      if (res.status !== 429 && res.status < 500) break;
      await new Promise(r => setTimeout(r, Math.min(8000, 500 * 2 ** (attempt - 1))));
    }
    throw new Error(`구글시트 호출 실패 (${label}): HTTP ${lastStatus} ${lastBody}`);
  }

  // ★★★ 수식 읽기 (valueRenderOption=FORMULA) ★★★
  // ★ v3.11.0: 동일유형원료 그룹 로드 ('동일유형원료' 탭 우선, 없거나 읽기 실패 시 기본값). 인스턴스 안에서 한 번만 읽는다.
  private substGroupsCache?: SubstituteGroup[];
  async getSubstituteGroups(): Promise<SubstituteGroup[]> {
    if (this.substGroupsCache) return this.substGroupsCache;
    let groups = DEFAULT_SUBSTITUTE_GROUPS;
    try {
      const parsed = parseSubstituteGroups(await this.readSheet('동일유형원료', 'A2:C'));
      if (parsed.length) groups = parsed;
    } catch (e: any) {
      console.warn('[동일유형원료] 시트 읽기 실패 → 기본 그룹 사용:', e?.message || e);
    }
    return (this.substGroupsCache = groups);
  }

  async readSheetFormulas(sheetName: string, range: string = ''): Promise<any[][]> {
    const token = await this.getToken();
    const fullRange = range ? `${sheetName}!${range}` : sheetName;
    
    const response = await this.fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}?valueRenderOption=FORMULA`,
      { headers: { Authorization: `Bearer ${token}` } },
      `readSheetFormulas ${fullRange}`, 5, true
    );
    if (!response) return [];

    const data = await response.json() as { values?: any[][] };
    return data.values || [];
  }

  // 시트에 데이터 쓰기 (덮어쓰기)
  async writeSheet(sheetName: string, range: string, values: any[][]): Promise<boolean> {
    const token = await this.getToken();
    const fullRange = `${sheetName}!${range}`;

    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values })
      }
    );

    return response.ok;
  }

  // ★ 여러 범위 한 번에 쓰기 (batchUpdate) - 성능 최적화
  async batchWriteSheet(updates: Array<{ sheetName: string; range: string; values: any[][] }>): Promise<boolean> {
    const token = await this.getToken();
    
    const data = updates.map(u => ({
      range: `${u.sheetName}!${u.range}`,
      values: u.values
    }));

    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data
        })
      }
    );

    if (!response.ok) {
      const error = await response.json();
      console.error('[batchWriteSheet] API 오류:', JSON.stringify(error).slice(0, 500));
      throw new Error(`batchWriteSheet 실패: ${JSON.stringify(error).slice(0, 300)}`);
    }

    return response.ok;
  }

  // 시트에 데이터 추가 (Append)
  async appendSheet(sheetName: string, values: any[][]): Promise<{ success: boolean; updates?: any; error?: string }> {
    const token = await this.getToken();

    // ★ Google Sheets API append는 범위 지정 필요 (시트명!A:Z 형태)
    const range = `${sheetName}!A:Z`;
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values })
      }
    );

    const result = await response.json() as any;
    
    if (!response.ok) {
      console.error('[appendSheet] API 오류:', result);
      return { success: false, error: result.error?.message || 'Unknown error' };
    }
    
    console.log('[appendSheet] 성공:', result.updates);
    return { success: true, updates: result.updates };
  }

  // 시트 생성 (없으면 생성)
  async createSheetIfNotExists(sheetName: string): Promise<boolean> {
    const token = await this.getToken();
    
    // 먼저 시트 존재 여부 확인
    const infoResponse = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    
    if (!infoResponse.ok) return false;
    
    const info = await infoResponse.json();
    const existingSheets = info.sheets?.map((s: any) => s.properties?.title) || [];
    
    if (existingSheets.includes(sheetName)) {
      return true; // 이미 존재
    }
    
    // 시트 생성
    const createResponse = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          requests: [{
            addSheet: {
              properties: { title: sheetName }
            }
          }]
        })
      }
    );
    
    return createResponse.ok;
  }

  // 시트 초기화 (헤더 포함)
  async initializeSheets(): Promise<{ success: boolean; message: string }> {
    try {
      const token = await this.getToken();

      // 1. 시트 목록 생성 요청
      const sheetsToCreate = [
        '원료입고',
        '발주서', 
        'BOM마스터',
        '생산실적',
        '일별수불부',
        '부자재수불부',  // ★ v3.6.53: 부자재(SM*) 전용 수불부
        '로트매칭',
        '출고일지',
        '제품재고',
        '제품마스터'  // ★ 바코드별 제품 정보 + 소비기한
      ];

      // 기존 시트 정보 조회
      const infoResponse = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const sheetInfo = await infoResponse.json() as { sheets: { properties: { title: string; sheetId: number } }[] };
      const existingSheets = sheetInfo.sheets?.map((s: any) => s.properties.title) || [];

      // 새 시트 추가 요청
      const requests: any[] = [];
      for (const sheetName of sheetsToCreate) {
        if (!existingSheets.includes(sheetName)) {
          requests.push({
            addSheet: {
              properties: { title: sheetName }
            }
          });
        }
      }

      if (requests.length > 0) {
        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ requests })
          }
        );
      }

      // 2. 각 시트에 헤더 설정
      const headers: Record<string, string[]> = {
        '원료입고': ['입고일자', '원료코드', '원료명', '로트번호', '입고량', '단위', '공급업체', '유통기한', '잔량'],
        '발주서': ['발주일자', '제품코드', '제품명', '주문수량', '납기일', '채널', '비고', '상태'],
        // v3.6.53: BOM마스터 8열 확장 (G:포장단위, H:입수량 추가) - 부자재(SM*) 관리용
        'BOM마스터': ['제품코드', '제품명', '원료코드', '원료명', '배합비(kg)', '단위', '포장단위', '입수량'],
        '생산실적': ['생산일자', '제품코드', '제품명', '생산수량', '제품로트', '채널', '비고', '등록시간'],
        '일별수불부': ['일자', '원료코드', '원료명', '전일재고', '입고량', '사용량', '현재고', '단위'],
        // v3.6.53: 부자재수불부 - 일별수불부와 동일한 8열 구조 (SM* 코드만 포함)
        '부자재수불부': ['일자', '부자재코드', '부자재명', '전일재고', '입고량', '사용량', '현재재고', '단위'],
        '로트매칭': ['생산일자', '제품로트', '원료코드', '원료명', '사용량', '원료로트', '유통기한'],
        '제품마스터': ['제품코드', '제품명', '바코드', '발주상품명', '판매채널', '소비기한(일)', '박스수량', '등록일']
      };

      for (const [sheetName, headerRow] of Object.entries(headers)) {
        await this.writeSheet(sheetName, 'A1', [headerRow]);
      }

      return { success: true, message: `시트 초기화 완료: ${sheetsToCreate.join(', ')}` };
    } catch (error: any) {
      return { success: false, message: error.message };
    }
  }

  // ===== ERP 연동 함수들 =====

  // 원료 입고 데이터 동기화 (ERP → 시트)
  async syncInboundData(inboundData: any[]): Promise<boolean> {
    const rows = inboundData.map(item => [
      item.inbound_date,
      item.item_code,
      item.item_name,
      item.lot_number,
      item.origin_qty,
      item.unit || 'kg',
      item.supplier || '',
      item.expiry_date || '',
      item.remain_qty
    ]);

    // 헤더 유지하고 데이터 덮어쓰기
    if (rows.length > 0) {
      await this.writeSheet('원료입고', 'A2', rows);
    }
    return true;
  }

  // 발주서 데이터 동기화 (ERP → 시트)
  async syncOrderData(orderData: any[]): Promise<boolean> {
    const rows = orderData.map(item => [
      item.order_date,
      item.product_code,
      item.product_name,
      item.quantity,
      item.delivery_date || '',
      item.channel || '',
      item.memo || '',
      item.status || '대기'
    ]);

    if (rows.length > 0) {
      await this.writeSheet('발주서', 'A2', rows);
    }
    return true;
  }

  // BOM 데이터 동기화 (ERP → 시트)
  // v3.6.53: 8열 확장 (G:포장단위, H:입수량) - 부자재(SM*) 지원
  async syncBomData(bomData: any[]): Promise<boolean> {
    const rows = bomData.map(item => [
      item.product_code,
      item.product_name,
      item.item_code,
      item.item_name,
      item.quantity,
      item.unit || 'kg',
      item.package_unit || '',    // G열: 포장단위 (박스/봉투/PET 등, 원료는 비어있음)
      item.pack_qty || ''         // H열: 입수량 (1박스당 개수, 원료는 비어있음)
    ]);

    if (rows.length > 0) {
      await this.writeSheet('BOM마스터', 'A2', rows);
    }
    return true;
  }

  // 생산 실적 추가 (앱 → 시트)
  async addProductionRecord(record: {
    prod_date: string;
    product_code: string;
    product_name: string;
    quantity: number;
    lot_number: string;
    channel?: string;
    memo?: string;
  }): Promise<boolean> {
    const row = [
      record.prod_date,
      record.product_code,
      record.product_name,
      record.quantity,
      record.lot_number,
      record.channel || '',
      record.memo || '',
      new Date().toISOString()
    ];

    return await this.appendSheet('생산실적', [row]);
  }

  // 생산 실적 조회 (시트 → ERP)
  // ★ 실제 생산실적 시트 구조: A:생산일, B:제품코드, C:제품명, D:수량, E:LOT번호, F:채널, G:비고, H:생성일
  async getProductionRecords(date?: string): Promise<any[]> {
    const data = await this.readSheet('생산실적', 'A2:H');
    
    // ★★★ v3.6.35: 제품마스터에서 제품명 맵 조회 (생산실적에 제품명 없을 때 대비) ★★★
    const productMasterData = await this.readSheet('제품마스터', 'A2:B');
    const productNameMap = new Map<string, string>();
    for (const row of productMasterData) {
      const code = row[0]?.toString() || '';
      const name = row[1]?.toString() || '';
      if (code && name && !productNameMap.has(code)) {
        productNameMap.set(code, name);
      }
    }
    
    const records = data.map(row => {
      // ★ 날짜 처리: 엑셀 숫자 또는 문자열 모두 지원
      let prodDate = row[0];
      if (typeof prodDate === 'number' || /^\d+$/.test(prodDate)) {
        // 엑셀 날짜 숫자를 YYYY-MM-DD로 변환
        const excelDate = parseInt(prodDate);
        const jsDate = new Date((excelDate - 25569) * 86400 * 1000);
        prodDate = jsDate.toISOString().split('T')[0];
      } else if (typeof prodDate === 'string') {
        // 앞의 ' 제거 (문자열 강제 마커)
        prodDate = prodDate.replace(/^'/, '');
      }
      
      const productCode = row[1]?.toString() || '';
      // ★ 제품명: 생산실적에 없으면 제품마스터에서 조회
      const productName = row[2]?.toString() || productNameMap.get(productCode) || '';
      
      // ★ 실제 시트 구조에 맞춤 (단위 컬럼 없음)
      // A:생산일, B:제품코드, C:제품명, D:수량, E:LOT번호, F:채널, G:비고, H:생성일
      return {
        prod_date: prodDate,
        product_code: productCode,
        product_name: productName,
        quantity: parseFloat(row[3]) || 0,
        lot_number: row[4]?.toString() || '',
        channel: row[5]?.toString() || '',
        memo: row[6]?.toString() || '',
        created_at: row[7]?.toString() || ''
      };
    });

    if (date) {
      return records.filter(r => r.prod_date === date);
    }
    return records;
  }

  // 일별수불부 조회 (시트에서 계산된 결과)
  // ★★★ v3.6.137: 품목마스터에서 품목명 조회하여 수식/빈값 문제 해결 ★★★
  async getDailyStockReport(date: string): Promise<any[]> {
    // 1. 원료마스터에서 품목명 맵 먼저 조회 (SSOT - 원료는 원료마스터에 있음)
    // 원료마스터 구조: A=품목코드, B=품목명, C=카테고리, D=단위, E=안전재고
    const rawMasterData = await this.readSheet('원료마스터', 'A2:B');
    const itemNameMap = new Map<string, string>();
    rawMasterData.forEach(row => {
      const code = row[0]?.toString().trim();
      const name = row[1]?.toString().trim();
      if (code && name) {
        itemNameMap.set(code, name);
      }
    });
    console.log(`[getDailyStockReport] 원료마스터에서 ${itemNameMap.size}개 품목명 로드`);
    
    // ★★★ v3.6.138: BOM마스터에서도 원료명 조회 (원료마스터에 없는 경우 백업용) ★★★
    // BOM마스터 구조: A=제품코드, B=제품명, C=원료코드, D=원료명, E=수량, F=단위
    const bomMasterData = await this.readSheet('BOM마스터', 'C2:D');
    bomMasterData.forEach(row => {
      const code = row[0]?.toString().trim();
      const name = row[1]?.toString().trim();
      if (code && name && !itemNameMap.has(code)) {
        itemNameMap.set(code, name);
      }
    });
    console.log(`[getDailyStockReport] BOM마스터 백업 후 총 ${itemNameMap.size}개 품목명 로드`);
    
    // 2. 일별수불부 데이터 조회
    const data = await this.readSheet('일별수불부', 'A2:H');
    
    // ★ v3.5.68: 품목코드순 정렬 헬퍼 (R002 < R012 < R102 자연스러운 정렬)
    const sortByItemCode = (a: any, b: any) => {
      const aMatch = a.item_code?.match(/^([A-Z]+)(\d+)$/);
      const bMatch = b.item_code?.match(/^([A-Z]+)(\d+)$/);
      if (aMatch && bMatch) {
        if (aMatch[1] === bMatch[1]) {
          return parseInt(aMatch[2]) - parseInt(bMatch[2]);
        }
        return aMatch[1].localeCompare(bMatch[1]);
      }
      return (a.item_code || '').localeCompare(b.item_code || '');
    };
    
    // ★★★ v3.6.08: 날짜 앞 따옴표(') 제거하여 비교 ★★★
    const cleanDate = date.replace(/^'/, '');
    
    return data
      .filter(row => {
        const rowDate = row[0]?.toString().replace(/^'/, '') || '';
        return rowDate === cleanDate;
      })
      .map(row => {
        const itemCode = row[1]?.toString().trim() || '';
        let itemName = row[2]?.toString().trim() || '';
        
        // ★★★ v3.6.137: 품목명이 비었거나 수식이면 품목마스터에서 조회 ★★★
        if (!itemName || itemName.startsWith('=') || itemName.includes('VLOOKUP') || itemName.includes('#REF')) {
          itemName = itemNameMap.get(itemCode) || itemCode;  // 없으면 품목코드 표시
        }
        
        return {
          date: row[0]?.toString().replace(/^'/, '') || '',
          item_code: itemCode,
          item_name: itemName,
          prev_stock: parseFloat(row[3]) || 0,
          inbound_qty: parseFloat(row[4]) || 0,
          used_qty: parseFloat(row[5]) || 0,
          current_stock: parseFloat(row[6]) || 0,
          unit: row[7]
        };
      })
      .sort(sortByItemCode);  // 품목코드순 정렬
  }

  // 로트 매칭 결과 조회 (시트에서 FEFO 계산된 결과)
  // ★★★ v3.6.08: 날짜 앞 따옴표(') 제거하여 비교 ★★★
  async getLotMatching(prodDate: string, productLot: string): Promise<any[]> {
    const data = await this.readSheet('로트매칭', 'A2:G');
    const cleanProdDate = prodDate.replace(/^'/, '');
    
    return data
      .filter(row => {
        const rowDate = row[0]?.toString().replace(/^'/, '') || '';
        return rowDate === cleanProdDate && row[1] === productLot;
      })
      .map(row => ({
        prod_date: row[0]?.toString().replace(/^'/, '') || '',
        product_lot: row[1],
        item_code: row[2],
        item_name: row[3],
        used_qty: parseFloat(row[4]) || 0,
        material_lot: row[5],
        expiry_date: row[6]
      }));
  }

  // ===== v3.5.21: 고급 시트 작업 =====

  // ★★★ v3.6.51: SF_BOM 읽기 (반제품 BOM 마스터) ★★★
  // SF 1kg 제조 시 필요한 원료 비율 반환
  async getSfBom(): Promise<Record<string, Array<{ materialCode: string; materialName: string; ratio: number; expiryDays: number }>>> {
    const data = await this.readSheet('SF_BOM', 'A2:G');
    const sfBomMap: Record<string, Array<{ materialCode: string; materialName: string; ratio: number; expiryDays: number }>> = {};
    
    // SF_BOM 시트 구조: A:SF코드, B:SF명, C:원료코드, D:원료명, E:배합비(1kg기준), F:단위, G:소비기한(일)
    for (const row of data) {
      const sfCode = row[0]?.toString() || '';
      const materialCode = row[2]?.toString() || '';
      const materialName = row[3]?.toString() || '';
      const ratio = parseFloat(row[4]?.toString() || '0') || 0;
      const expiryDays = parseInt(row[6]?.toString() || '5') || 5;
      
      if (!sfCode || !materialCode || ratio <= 0) continue;
      
      if (!sfBomMap[sfCode]) {
        sfBomMap[sfCode] = [];
      }
      sfBomMap[sfCode].push({ materialCode, materialName, ratio, expiryDays });
    }
    
    console.log(`[getSfBom] SF_BOM 로드 완료: ${Object.keys(sfBomMap).length}개 SF, 총 ${data.length}개 원료`);
    return sfBomMap;
  }

  // 시트 ID 조회 (sheetId 필요한 작업용)
  async getSheetId(sheetName: string): Promise<number | null> {
    const token = await this.getToken();
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const data = await response.json() as { sheets: { properties: { title: string; sheetId: number } }[] };
    const sheet = data.sheets?.find(s => s.properties.title === sheetName);
    return sheet?.properties.sheetId ?? null;
  }

  /** ★ v3.9.1: 시트 행 수가 부족하면 늘린다 (values PUT 은 격자 밖에 쓸 수 없음) */
  async ensureRowCount(sheetName: string, neededRows: number): Promise<void> {
    const token = await this.getToken();
    const res = (await this.fetchWithRetry(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=sheets.properties(title,sheetId,gridProperties.rowCount)`,
      { headers: { Authorization: `Bearer ${token}` } },
      `ensureRowCount ${sheetName}`
    ))!;
    const data = await res.json() as { sheets: { properties: { title: string; sheetId: number; gridProperties?: { rowCount?: number } } }[] };
    const sheet = data.sheets?.find(x => x.properties.title === sheetName);
    if (!sheet) throw new Error(`시트 없음: ${sheetName}`);
    const rowCount = sheet.properties.gridProperties?.rowCount || 0;
    if (rowCount >= neededRows) return;
    const r = await this.batchUpdate([{ appendDimension: { sheetId: sheet.properties.sheetId, dimension: 'ROWS', length: neededRows - rowCount + 500 } }]);
    if (!r.success) throw new Error(`행 추가 실패 (${sheetName}): ${r.error}`);
  }

  /** ★ v3.9.1: 대량 행을 나눠서 쓰고, 실패 시 구글 오류 내용을 그대로 알림 */
  async writeRowsChunked(sheetName: string, startRow: number, rows: any[][], chunk = 3000): Promise<void> {
    const token = await this.getToken();
    for (let i = 0; i < rows.length; i += chunk) {
      const part = rows.slice(i, i + chunk);
      const range = `${sheetName}!A${startRow + i}`;
      await this.fetchWithRetry(
        `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
        { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ values: part }) },
        `write ${range} (${part.length}행)`
      );
    }
  }

  // batchUpdate 실행 (수식 설정, 셀 서식 등)
  async batchUpdate(requests: any[]): Promise<{ success: boolean; error?: string }> {
    const token = await this.getToken();
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ requests })
      }
    );

    if (!response.ok) {
      const error = await response.text();
      return { success: false, error };
    }
    return { success: true };
  }

  // 범위 데이터 삭제 (헤더 제외)
  async clearSheetData(sheetName: string, startRow: number = 2): Promise<boolean> {
    const token = await this.getToken();
    const range = `${sheetName}!A${startRow}:Z`;
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(range)}:clear`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      }
    );
    
    return response.ok;
  }

  // 시트에 수식 포함 데이터 쓰기 (USER_ENTERED로 수식 해석)
  async writeWithFormulas(sheetName: string, range: string, values: any[][]): Promise<boolean> {
    const token = await this.getToken();
    const fullRange = `${sheetName}!${range}`;

    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values })
      }
    );

    return response.ok;
  }

  // 일별수불부 수식 설정 (v3.5.57 - 로트매칭 시트 기반으로 단순화)
  async setupDailyStockFormulas(): Promise<{ success: boolean; message: string }> {
    try {
      // 일별수불부 시트 구조:
      // A: 일자, B: 원료코드, C: 원료명, D: 전일재고, E: 입고량, F: 사용량, G: 현재고, H: 단위
      // 
      // ★ 핵심 원칙: 
      // - 입고량: 원료입고 시트에서 SUMIFS
      // - 사용량: 로트매칭 시트에서 SUMIFS (ERP가 생산등록 시 기록)
      // - 전일재고/현재고: 수식으로 자동 계산
      
      const sheetId = await this.getSheetId('일별수불부');
      if (sheetId === null) {
        return { success: false, message: '일별수불부 시트를 찾을 수 없습니다' };
      }

      // 헤더 행 설정
      const headerRow = [
        '일자', '원료코드', '원료명', 
        '전일재고', '입고량', '사용량', '현재고', '단위'
      ];
      await this.writeSheet('일별수불부', 'A1:H1', [headerRow]);

      // ★ 수식 행을 설정하지 않음 - 각 행에 개별 수식 적용 방식으로 변경
      // setupDailyStockWithFormulas() 함수에서 실제 데이터 행에 수식 적용

      return { 
        success: true, 
        message: '일별수불부 헤더 설정 완료. setupDailyStockWithFormulas()로 수식을 적용하세요.' 
      };
    } catch (error: any) {
      return { success: false, message: error.message };
    }
  }

  // ★★★ v3.5.57: 일별수불부 수식 기반 데이터 생성 ★★★
  // 일자+원료코드 조합을 받아서 수식이 적용된 행 생성
  async setupDailyStockWithFormulas(
    date: string, 
    itemCodes: string[]
  ): Promise<{ success: boolean; message: string; rows_created: number }> {
    try {
      // 기존 해당 일자 데이터 확인 (중복 방지)
      const existingData = await this.readSheet('일별수불부', 'A2:B');
      const existingKeys = new Set(
        existingData
          .filter(row => row[0]?.toString().replace(/^'/, '') === date)
          .map(row => `${row[0]?.toString().replace(/^'/, '')}_${row[1]}`)
      );

      // 새로 추가할 원료코드만 필터링
      const newItemCodes = itemCodes.filter(code => !existingKeys.has(`${date}_${code}`));
      
      if (newItemCodes.length === 0) {
        return { 
          success: true, 
          message: `${date} 일자에 이미 모든 원료가 등록되어 있습니다.`,
          rows_created: 0
        };
      }

      // 수식이 적용된 행 생성
      const rows: any[][] = [];
      for (const itemCode of newItemCodes) {
        const rowNum = existingData.length + rows.length + 2; // 다음 행 번호
        
        rows.push([
          `'${date}`,  // A: 일자 (문자열 강제)
          itemCode,    // B: 원료코드
          // C: 원료명 - 원료입고에서 VLOOKUP
          `=IFERROR(VLOOKUP(B${rowNum},원료입고!B:C,2,FALSE),"")`,
          // D: 전일재고 - 전일 기준 원료입고 잔량 합계
          `=IFERROR(SUMIFS(원료입고!I:I,원료입고!B:B,B${rowNum},원료입고!A:A,"<"&A${rowNum}),0)`,
          // E: 입고량 - 당일 원료입고 합계
          `=IFERROR(SUMIFS(원료입고!E:E,원료입고!B:B,B${rowNum},원료입고!A:A,A${rowNum}),0)`,
          // F: 사용량 - 로트매칭 시트에서 해당 일자+원료코드 합계 ★핵심★
          `=IFERROR(SUMIFS(로트매칭!E:E,로트매칭!C:C,B${rowNum},로트매칭!A:A,A${rowNum}),0)`,
          // G: 현재고 = 전일재고 + 입고 - 사용
          `=D${rowNum}+E${rowNum}-F${rowNum}`,
          'kg'  // H: 단위
        ]);
      }

      // 일별수불부 시트에 수식 행 추가
      if (rows.length > 0) {
        await this.appendSheetWithFormulas('일별수불부', rows);
      }

      return { 
        success: true, 
        message: `${date} 일별수불부 ${rows.length}건 수식 행 생성 완료`,
        rows_created: rows.length
      };
    } catch (error: any) {
      return { success: false, message: error.message, rows_created: 0 };
    }
  }

  // 수식 포함 데이터 append (USER_ENTERED 모드)
  async appendSheetWithFormulas(sheetName: string, values: any[][]): Promise<{ success: boolean; updates?: any; error?: string }> {
    const token = await this.getToken();
    const range = `${sheetName}!A:Z`;
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values })
      }
    );

    const result = await response.json() as any;
    
    if (!response.ok) {
      console.error('[appendSheetWithFormulas] API 오류:', result);
      return { success: false, error: result.error?.message || 'Unknown error' };
    }
    
    return { success: true, updates: result.updates };
  }

  // ★★★ v3.5.62: 특정 범위에 수식 포함 데이터 쓰기 ★★★
  async writeSheetWithFormulas(sheetName: string, range: string, values: any[][]): Promise<{ success: boolean; updates?: any; error?: string }> {
    const token = await this.getToken();
    const fullRange = `${sheetName}!${range}`;
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ values })
      }
    );

    const result = await response.json() as any;
    
    if (!response.ok) {
      console.error('[writeSheetWithFormulas] API 오류:', result);
      return { success: false, error: result.error?.message || 'Unknown error' };
    }
    
    return { success: true, updates: result };
  }

  // ★★★ v3.5.62: 특정 범위 클리어 ★★★
  async clearRange(sheetName: string, range: string): Promise<{ success: boolean; error?: string }> {
    const token = await this.getToken();
    const fullRange = `${sheetName}!${range}`;
    
    const response = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent(fullRange)}:clear`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const result = await response.json() as any;
    
    if (!response.ok) {
      console.error('[clearRange] API 오류:', result);
      return { success: false, error: result.error?.message || 'Unknown error' };
    }
    
    return { success: true };
  }

  // 로트매칭 자동화 시트 설정 (FEFO 기반)
  async setupLotMatchingFormulas(): Promise<{ success: boolean; message: string }> {
    try {
      const sheetId = await this.getSheetId('로트매칭');
      if (sheetId === null) {
        return { success: false, message: '로트매칭 시트를 찾을 수 없습니다' };
      }

      // 로트매칭 시트 구조:
      // A: 생산일자, B: 제품로트, C: 원료코드, D: 원료명, E: 사용량, F: 원료로트, G: 유통기한
      //
      // ★ FEFO 로직: 유통기한 빠른 로트부터 자동 매칭
      // ERP에서 생산실적 등록 시 → 로트매칭 시트에 자동 기록

      const headerRow = [
        '생산일자', '제품로트', '원료코드', '원료명', 
        '사용량(kg)', '원료로트(FEFO)', '유통기한'
      ];
      await this.writeSheet('로트매칭', 'A1:G1', [headerRow]);

      // 로트매칭은 ERP API(/test/calculate-usage)가 FEFO 로직으로 기록
      // 시트 수식으로는 복잡한 FEFO 구현 어려움 → API 방식 유지
      
      return { 
        success: true, 
        message: '로트매칭 헤더 설정 완료. FEFO 매칭은 생산 등록 시 자동 실행됩니다.' 
      };
    } catch (error: any) {
      return { success: false, message: error.message };
    }
  }

  // ===== 제품마스터 관련 =====

  // 제품마스터 시트 초기화 (바코드별 1행)
  async initProductMaster(): Promise<{ success: boolean; message: string }> {
    try {
      // 시트 생성
      await this.createSheetIfNotExists('제품마스터');
      
      // 헤더 설정
      const headers = [
        '제품코드', '제품명', '바코드', '발주상품명', 
        '판매채널', '소비기한(일)', '박스수량', '등록일'
      ];
      await this.writeSheet('제품마스터', 'A1:H1', [headers]);
      
      return { success: true, message: '제품마스터 시트 초기화 완료' };
    } catch (error: any) {
      return { success: false, message: error.message };
    }
  }

  // 제품마스터 데이터 동기화 (D1 production_barcodes → 구글시트)
  async syncProductMaster(barcodeData: any[]): Promise<{ success: boolean; count: number; message?: string }> {
    try {
      // 시트가 없으면 생성
      await this.initProductMaster();
      
      // 데이터 변환 (바코드별 1행)
      const rows = barcodeData.map(item => [
        item.production_code || item.product_code || '',
        item.production_name || item.product_name || '',
        item.barcode || '',
        item.order_product_name || item.product_name || '',
        item.channel || '',
        item.expiry_days || 24,  // 기본값 24일
        item.box_quantity || 1,
        item.created_at || new Date().toISOString().split('T')[0]
      ]);

      if (rows.length > 0) {
        // 기존 데이터 삭제 후 새로 작성 (헤더 제외)
        await this.writeSheet('제품마스터', 'A2', rows);
      }
      
      return { success: true, count: rows.length };
    } catch (error: any) {
      return { success: false, count: 0, message: error.message };
    }
  }

  // 제품마스터 조회 (구글시트 → 앱)
  async getProductMaster(productCode?: string): Promise<any[]> {
    const data = await this.readSheet('제품마스터', 'A2:H');
    
    const products = data.map(row => ({
      product_code: row[0],
      product_name: row[1],
      barcode: row[2],
      order_product_name: row[3],
      channel: row[4],
      expiry_days: parseInt(row[5]) || 24,
      box_quantity: parseInt(row[6]) || 1,
      created_at: row[7]
    }));

    if (productCode) {
      return products.filter(p => p.product_code === productCode);
    }
    return products;
  }

  // 제품별 소비기한 조회 (생산일보용)
  async getProductExpiryDays(productCode: string, channel?: string): Promise<number> {
    const products = await this.getProductMaster(productCode);
    
    if (products.length === 0) {
      return 24; // 기본값
    }
    
    // 채널 일치하는 것 우선
    if (channel) {
      const matched = products.find(p => 
        p.channel && p.channel.toLowerCase().includes(channel.toLowerCase())
      );
      if (matched) return matched.expiry_days;
    }
    
    // 첫 번째 결과 반환
    return products[0].expiry_days;
  }

  // 원료별 현재고 조회 (시트 수식 기반)
  async getCurrentStock(itemCode?: string): Promise<any[]> {
    // 원료입고 시트에서 원료별 잔량 합계 계산
    const inboundData = await this.readSheet('원료입고', 'A2:I');
    
    const stockMap = new Map<string, { item_name: string; total_qty: number; lots: any[] }>();
    
    for (const row of inboundData) {
      const code = row[1];
      const remainQty = parseFloat(row[8]) || 0;
      
      if (remainQty <= 0) continue;
      if (itemCode && code !== itemCode) continue;
      
      if (!stockMap.has(code)) {
        stockMap.set(code, { item_name: row[2], total_qty: 0, lots: [] });
      }
      
      const stock = stockMap.get(code)!;
      stock.total_qty += remainQty;
      stock.lots.push({
        lot_number: row[3],
        remain_qty: remainQty,
        expiry_date: row[7],
        inbound_date: row[0]
      });
    }
    
    // FEFO 정렬 (유통기한 빠른 순)
    for (const [, stock] of stockMap) {
      stock.lots.sort((a, b) => (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999'));
    }
    
    return Array.from(stockMap.entries()).map(([code, data]) => ({
      item_code: code,
      item_name: data.item_name,
      total_qty: data.total_qty,
      unit: 'kg',
      lots: data.lots
    }));
  }

  // ★ BOM(배합표) 조회 - 제품코드별 원료 목록
  // BOM마스터 시트 구조: A:제품코드, B:제품명, C:원료코드, D:원료명, E:배합비(kg), F:단위
  async getBOM(productCode: string): Promise<any[]> {
    const data = await this.readSheet('BOM마스터', 'A2:F');
    
    return data
      .filter(row => row[0] === productCode)
      .map(row => ({
        product_code: row[0],
        product_name: row[1],
        material_code: row[2],
        material_name: row[3],
        ratio_kg: parseFloat(row[4]) || 0,  // 제품 1개당 원료 사용량 (kg)
        unit: row[5] || 'kg'
      }));
  }

  // ★ 전체 BOM 조회 (캐싱용)
  async getAllBOM(): Promise<Map<string, any[]>> {
    const data = await this.readSheet('BOM마스터', 'A2:F');
    const bomMap = new Map<string, any[]>();
    
    for (const row of data) {
      const productCode = row[0]?.toString() || '';
      if (!productCode) continue;
      
      if (!bomMap.has(productCode)) {
        bomMap.set(productCode, []);
      }
      
      // ★ v3.5.70: BOM 단위 통일 - g → kg 변환
      const rawQty = parseFloat(row[4]) || 0;
      const unit = (row[5] || 'kg').toString().toLowerCase().trim();
      // g 단위면 /1000으로 kg 변환
      const ratio_kg = unit === 'g' ? rawQty / 1000 : rawQty;
      
      bomMap.get(productCode)!.push({
        product_code: row[0],
        product_name: row[1],
        material_code: row[2]?.toString() || '',
        material_name: row[3]?.toString() || '',
        ratio_kg: ratio_kg,  // 항상 kg 단위
        unit: 'kg'  // 통일
      });
    }
    
    return bomMap;
  }

  // ★ FEFO 기반 원료 LOT 자동 할당 (선입선출)
  // 필요한 원료량을 유통기한 빠른 순으로 차감
  async allocateMaterialLotsFEFO(
    materialCode: string, 
    requiredQty: number
  ): Promise<{ lot_number: string; used_qty: number; expiry_date: string }[]> {
    const inboundData = await this.readSheet('원료입고', 'A2:I');
    
    // 해당 원료의 LOT 목록 (잔량 > 0, 유통기한 빠른 순 정렬)
    const availableLots = inboundData
      .filter(row => row[1] === materialCode && (parseFloat(row[8]) || 0) > 0)
      .map(row => ({
        row_index: inboundData.indexOf(row),
        lot_number: row[3]?.toString() || '',
        remain_qty: parseFloat(row[8]) || 0,
        expiry_date: row[7]?.toString() || ''
      }))
      .sort((a, b) => (a.expiry_date || '9999').localeCompare(b.expiry_date || '9999'));
    
    const allocations: { lot_number: string; used_qty: number; expiry_date: string }[] = [];
    let remaining = requiredQty;
    
    for (const lot of availableLots) {
      if (remaining <= 0) break;
      
      const useQty = Math.min(lot.remain_qty, remaining);
      allocations.push({
        lot_number: lot.lot_number,
        used_qty: useQty,
        expiry_date: lot.expiry_date
      });
      remaining -= useQty;
    }
    
    return allocations;
  }

  // ★ 원료입고 잔량 차감 (생산 시 사용)
  async updateMaterialRemainQty(
    materialCode: string, 
    lotNumber: string, 
    usedQty: number
  ): Promise<boolean> {
    const inboundData = await this.readSheet('원료입고', 'A2:I');
    
    for (let i = 0; i < inboundData.length; i++) {
      const row = inboundData[i];
      if (row[1] === materialCode && row[3] === lotNumber) {
        const currentRemain = parseFloat(row[8]) || 0;
        const newRemain = Math.max(0, currentRemain - usedQty);
        
        // I열 (잔량) 업데이트
        await this.writeSheet('원료입고', `I${i + 2}`, [[newRemain]]);
        return true;
      }
    }
    return false;
  }

  // ★★★ v3.5.66: 중복 방지 - 생산실적 중복 체크 ★★★
  // 동일 날짜 + 제품코드 + LOT번호 조합이 이미 있으면 true
  async isProductionDuplicate(
    prodDate: string,
    productCode: string,
    lotNumber: string
  ): Promise<boolean> {
    const data = await this.readSheet('생산실적', 'A2:E');
    
    for (const row of data) {
      let rowDate = row[0]?.toString().replace(/^'/, '') || '';
      // 엑셀 시리얼 번호 변환
      if (/^\d{5}$/.test(rowDate)) {
        const excelDate = parseInt(rowDate);
        const jsDate = new Date((excelDate - 25569) * 86400 * 1000);
        rowDate = jsDate.toISOString().split('T')[0];
      }
      
      const rowProductCode = row[1]?.toString() || '';
      const rowLotNumber = row[4]?.toString() || '';
      
      if (rowDate === prodDate && rowProductCode === productCode && rowLotNumber === lotNumber) {
        return true;  // 중복 있음
      }
    }
    return false;  // 중복 없음
  }

  // ★★★ v3.6.52: 중복 방지 - 채널 포함하여 정확한 중복 체크 ★★★
  // 중복 키: 날짜_제품코드_LOT번호_채널 (같은 제품이 다른 채널로 들어올 수 있음)
  async appendProductionWithDedup(rows: any[][]): Promise<{ added: number; skipped: number }> {
    // ★ 채널 정보도 읽어야 하므로 F컬럼까지 조회
    const existing = await this.readSheet('생산실적', 'A2:F');
    
    // 기존 키 세트 생성 (날짜_제품코드_LOT번호_채널)
    const existingKeys = new Set<string>();
    for (const row of existing) {
      let rowDate = row[0]?.toString().replace(/^'/, '') || '';
      if (/^\d{5}$/.test(rowDate)) {
        const excelDate = parseInt(rowDate);
        const jsDate = new Date((excelDate - 25569) * 86400 * 1000);
        rowDate = jsDate.toISOString().split('T')[0];
      }
      const productCode = row[1]?.toString() || '';
      const lotNumber = row[4]?.toString() || '';
      const channel = row[5]?.toString() || '';  // ★ 채널 추가
      existingKeys.add(`${rowDate}_${productCode}_${lotNumber}_${channel}`);
    }
    
    // 새 행에서 중복 필터링
    const newRows: any[][] = [];
    let skipped = 0;
    
    for (const row of rows) {
      const date = row[0]?.toString().replace(/^'/, '') || '';
      const productCode = row[1]?.toString() || '';
      const lotNumber = row[4]?.toString() || '';
      const channel = row[5]?.toString() || '';  // ★ 채널 추가
      const key = `${date}_${productCode}_${lotNumber}_${channel}`;
      
      if (existingKeys.has(key)) {
        skipped++;
        console.log(`[appendProductionWithDedup] 중복 스킵: ${key}`);
      } else {
        newRows.push(row);
        existingKeys.add(key);  // 새로 추가된 것도 중복 방지
      }
    }
    
    console.log(`[appendProductionWithDedup] 입력: ${rows.length}건, 추가: ${newRows.length}건, 스킵: ${skipped}건`);
    
    if (newRows.length > 0) {
      await this.appendSheet('생산실적', newRows);
    }
    
    return { added: newRows.length, skipped };
  }

  // ★★★ v3.5.66: 중복 방지 - 로트매칭 필터링 후 추가 ★★★
  async appendLotMatchingWithDedup(rows: any[][]): Promise<{ added: number; skipped: number }> {
    const existing = await this.readSheet('로트매칭', 'A2:E');
    
    // ★ v3.5.67: 소수점 2자리 반올림 헬퍼
    const roundUsage = (val: any): string => {
      const num = parseFloat(val?.toString() || '0');
      return (Math.round(num * 100) / 100).toString();
    };
    
    // 기존 키 세트 생성 (날짜_제품LOT_원료코드_사용량(반올림))
    const existingKeys = new Set<string>();
    for (const row of existing) {
      let rowDate = row[0]?.toString().replace(/^'/, '') || '';
      if (/^\d{5}$/.test(rowDate)) {
        const excelDate = parseInt(rowDate);
        const jsDate = new Date((excelDate - 25569) * 86400 * 1000);
        rowDate = jsDate.toISOString().split('T')[0];
      }
      const productLot = row[1]?.toString() || '';
      const materialCode = row[2]?.toString() || '';
      const usage = roundUsage(row[4]);  // 소수점 2자리 반올림
      existingKeys.add(`${rowDate}_${productLot}_${materialCode}_${usage}`);
    }
    
    // 새 행에서 중복 필터링
    const newRows: any[][] = [];
    let skipped = 0;
    
    for (const row of rows) {
      const date = row[0]?.toString().replace(/^'/, '') || '';
      const productLot = row[1]?.toString() || '';
      const materialCode = row[2]?.toString() || '';
      const usage = roundUsage(row[4]);  // 소수점 2자리 반올림
      const key = `${date}_${productLot}_${materialCode}_${usage}`;
      
      if (existingKeys.has(key)) {
        skipped++;
      } else {
        newRows.push(row);
        existingKeys.add(key);
      }
    }
    
    if (newRows.length > 0) {
      await this.appendSheet('로트매칭', newRows);
    }
    
    return { added: newRows.length, skipped };
  }

  // ★ v3.5.77: LOT 매칭 재구축 (특정 날짜들)
  // ★★★ v3.5.95: 만료 LOT 정보 포함 반환 ★★★
  async rebuildLotMatchingForDates(dates: string[], inboundOverride?: any[][], opts: { dryRun?: boolean; openingOverride?: Record<string, number>; baseline?: string; openLots?: Array<{ item_code: string; lot_number: string; open_date: string; finished_date: string | null }>; exactPool?: boolean; lockedDates?: string[] } = {}): Promise<{ 
    newRows?: any[][];
    totalRows: number; 
    dateResults: Record<string, number>;
    expiredLotsWarning?: string[];  // 만료로 건너뛴 LOT 경고 목록
    unmatchedRows?: number;         // LOT를 못 찾은 행(N/A·재고부족·SF_BOM미정의) 수
    skippedLockedDates?: string[];  // 확정(잠금)이라 다시 쓰지 않은 날짜
  }> {
    // 1. 기존 로트매칭 데이터 읽기
    // ★★★ v3.6.11: 로트매칭 읽기 범위 확장 (10000 → 50000) ★★★
    const existingData = await this.readSheet('로트매칭', 'A2:G');
    
    // 2. 대상 날짜 제외한 기존 데이터 보존
    // ★ v3.12.0: 확정(잠금)된 날짜는 다시 계산하지 않는다 — 서명된 생산일보의 원료 LOT 가 바뀌지 않도록 (보존 행으로 취급, 이후 날짜 LOT 잔량에서 차감)
    const lockedSet = new Set((opts.lockedDates || []).map(d => d.replace(/^'/, '')));
    const cleanDates = dates.map(d => d.replace(/^'/, ''));
    const skippedLockedDates = cleanDates.filter(d => lockedSet.has(d));
    const dateSet = new Set(cleanDates.filter(d => !lockedSet.has(d)));
    const preservedRows = existingData.filter(row => {
      const rowDate = row[0]?.toString().replace(/^'/, '') || '';
      return !dateSet.has(rowDate);
    });
    
    // 3. 원료입고 데이터 읽기 (FEFO용)
    // ★ v3.9.2: ERP DB 입고 데이터를 넘겨받으면 그것을 사용 (원료입고 시트는 동기화 누락이 있음)
    const inboundData = applyMaterialAlias(inboundOverride ?? await this.readSheet('원료입고', 'A2:J'))!;
    const orderedTargets = [...dateSet].sort();
    const baseline = opts.baseline ?? STOCK_BASELINE_DATE;
    // ★ v3.9.0: 기준일(10/1) 이후 날짜는 '입고량 − 이전 날짜 로트매칭 사용량'으로 LOT 잔량을 이어서 계산.
    //   (이전: 원료입고 시트 I열 잔량을 매번 그대로 써서 날마다 같은 오래된 LOT가 반복 매칭됨)
    const useCarryForward = orderedTargets.length > 0 && orderedTargets[0] >= baseline;
    const inboundByMaterial = opts.exactPool
      ? buildExactLotPool(inboundData)                       // v3.12.0: 실사 방식 (추정 없음)
      : useCarryForward
        ? buildBaselineLotPool(inboundData, baseline, opts.openingOverride)
        : buildLegacyLotPool(inboundData);
    // 기준일 이후의 보존 행(다시 계산하지 않는 날짜)은 해당 날짜에 도달하면 LOT 잔량에서 차감
    const preservedUsageByDate: Record<string, Array<{ code: string; lot: string; qty: number }>> = {};
    if (useCarryForward) {
      for (const row of preservedRows) {
        const d = row[0]?.toString().replace(/^'/, '') || '';
        if (d < baseline) continue;
        (preservedUsageByDate[d] ||= []).push({
          code: row[2]?.toString() || '',
          lot: row[5]?.toString() || '',
          qty: parseFloat(row[4]?.toString() || '0') || 0
        });
      }
    }
    const applyPreserved = (upToExclusive: string, fromInclusive: string) => {
      for (const d of Object.keys(preservedUsageByDate).sort()) {
        if (d < fromInclusive || d >= upToExclusive) continue;
        for (const u of preservedUsageByDate[d]) {
          const lot = (inboundByMaterial[u.code] || []).find(l => l.lot === u.lot);
          if (lot) lot.remaining = Math.max(0, lot.remaining - u.qty);
        }
      }
    };
    let preservedCursor = baseline;
    // ★ v3.9.5: 입고 기록이 없는 BOM 원료코드는 '같은 이름'으로 입고되는 코드의 LOT 사용 (예: RM143 → R143 호밀가루)
    const normName = (n: any) => (n ?? '').toString().replace(/^\[[^\]]*\]/, '').replace(/\s+/g, '');
    const codesByName: Record<string, Set<string>> = {};
    for (const row of inboundData) {
      const c = row[1]?.toString().trim() || ''; const n = normName(row[2]);
      if (c && n && (inboundByMaterial[c] || []).length) (codesByName[n] ||= new Set()).add(c);
    }
    // ★ v3.10.0: 현장 '개봉 LOT 기록' — 생산일에 열려 있던 LOT를 먼저 사용, 나머지는 FEFO
    const openByCode: Record<string, Array<{ lot: string; from: string; to: string | null }>> = {};
    for (const o of opts.openLots || []) (openByCode[o.item_code] ||= []).push({ lot: o.lot_number, from: o.open_date, to: o.finished_date });
    const orderOpenFirst = (lots: LotPoolItem[], code: string, day: string): LotPoolItem[] => {
      const open = (openByCode[code] || []).filter(o => o.from <= day && (!o.to || o.to >= day));
      if (!open.length) return lots;
      const rank = new Map(open.map((o, i) => [o.lot, i]));
      return [...lots].sort((a, b) => (rank.has(a.lot) ? rank.get(a.lot)! : 1e9) - (rank.has(b.lot) ? rank.get(b.lot)! : 1e9));
    };
    const effCode = (code: string, name: string): string => {
      if ((inboundByMaterial[code] || []).length) return code;
      const cands = codesByName[normName(name)];
      return cands && cands.size === 1 ? [...cands][0] : code;
    };
    const directUseRow = (code: string, name: string, qty: number, d: string, productLot: string) => {
      let best: any = null;
      for (const l of (inboundByMaterial[code] || [])) {
        if (l.inboundDate && l.inboundDate > d) continue;
        if (!best || (l.inboundDate || '') > (best.inboundDate || '')) best = l;
      }
      return [`'${d}`, productLot, code, name, Math.round(qty * 10000) / 10000, best ? best.lot : '입고즉시사용', '입고즉시사용'];
    };
    // ★ v3.10.7: 기록된 입고량보다 많이 쓴 경우(배합·계량 편차, 입고 누락) 재고부족 줄 대신
    //   생산일에 소비기한이 유효한 가장 최근 입고 LOT에 붙인다 (그날 실제로 쓰던 LOT)
    const latestValidLot = (lots: any[], d: string) => {
      let best: any = null;
      for (const l of lots) {
        if (l.inboundDate && l.inboundDate > d) continue;
        if (l.expiry && l.expiry < d) continue;
        if (!best || (l.inboundDate || '') > (best.inboundDate || '')) best = l;
      }
      return best;
    };

    // ★ v3.11.0: 동일유형원료 — BOM 원료 LOT로 모자란 양을 같은 그룹 원료의 LOT(소비기한 유효)에서 우선순위 순으로 차감.
    //   로트매칭 행에는 '실제로 쓴' 원료코드·원료명·LOT를 그대로 적는다 (별도 표시 문구 없음).
    //   (수불부는 로트매칭의 원료코드별 합계로 만들어지므로 실제 쓴 원료에서 차감된다)
    const subIdx = buildSubstituteIndex(await this.getSubstituteGroups());
    const nameByCode: Record<string, string> = {};
    for (const row of inboundData) {
      const c = row[1]?.toString().trim() || ''; const n = row[2]?.toString().trim() || '';
      if (c && n && !nameByCode[c]) nameByCode[c] = n;
    }
    const fillFromSubstitutes = (primary: string, remaining: number, d: string, productLot: string, label: (subCode: string, subName: string) => string): { rows: any[][]; remaining: number } => {
      const rows: any[][] = [];
      if (remaining <= 0.0005) return { rows, remaining };
      for (const sub of substituteCodesOf(subIdx, primary)) {
        if (DIRECT_USE_CODES.has(sub)) continue;
        for (const lot of orderOpenFirst(inboundByMaterial[sub] || [], sub, d)) {
          if (remaining <= 0.0005) break;
          if (lot.remaining <= 0) continue;
          if (lot.inboundDate && lot.inboundDate > d) continue;   // 생산일 이후 입고 LOT 제외
          if (lot.expiry && lot.expiry < d) continue;             // 소비기한 지난 LOT 제외
          const q = Math.min(lot.remaining, remaining);
          lot.remaining -= q; remaining -= q;
          rows.push([`'${d}`, productLot, sub, label(sub, nameByCode[sub] || sub), Math.round(q * 10000) / 10000, lot.lot, lot.expiry]);
        }
        if (remaining <= 0.0005) break;
      }
      return { rows, remaining: remaining <= 0.0005 ? 0 : remaining };
    };

    // ★★★ v3.5.95: 소비기한 만료 LOT 필터링을 위한 기준일 ★★★
    const today = new Date().toISOString().split('T')[0];  // YYYY-MM-DD
    console.log(`[updateLotMatching] 소비기한 검증 기준일: ${today}`);
    
    // 4. 생산실적 데이터 읽기
    // ★★★ v3.6.52: 5000 → 50000 (실측 11,275행 초과 상태) ★★★
    const productionData = await this.readSheet('생산실적', 'A2:H');
    
    // 5. BOM 데이터 읽기
    // ★★★ v3.5.88: 'BOM마스터' 시트명 수정 (이전 'BOM'은 잘못된 이름) ★★★
    const bomData = await this.readSheet('BOM마스터', 'A2:F');
    const bomMap: Record<string, Array<{ materialCode: string; materialName: string; usage: number }>> = {};
    
    // ★★★ v3.5.88: BOM마스터 시트 구조 매핑 ★★★
    // A:제품코드, B:제품명, C:원료코드, D:원료명, E:배합비(kg), F:단위
    for (const row of bomData) {
      const productCode = row[0]?.toString() || '';
      const materialCode = row[2]?.toString() || '';  // C열: 원료코드
      const materialName = row[3]?.toString() || '';  // D열: 원료명
      const usageRaw = parseFloat(row[4]?.toString() || '0') || 0;  // E열: 배합비(kg)
      // 이미 kg 단위이므로 변환 불필요
      const usage = usageRaw;
      
      if (!productCode || !materialCode) continue;
      
      if (!bomMap[productCode]) {
        bomMap[productCode] = [];
      }
      bomMap[productCode].push({ materialCode, materialName, usage });
    }
    
    // ★★★ v3.6.51: SF_BOM 데이터 읽기 (반제품 → 원료 전개용) ★★★
    const sfBomMap = await this.getSfBom();
    console.log(`[rebuildLotMatchingForDates v3.6.51] SF_BOM 로드: ${Object.keys(sfBomMap).length}개 SF`);
    
    // 6. 대상 날짜별 LOT 매칭 생성
    const newRows: any[][] = [];
    const dateResults: Record<string, number> = {};
    const allExpiredLotsWarnings: string[] = [];  // ★★★ v3.5.95: 만료 LOT 경고 수집 ★★★
    
    for (const cleanDate of orderedTargets) {
      let dateRowCount = 0;
      if (useCarryForward) {
        applyPreserved(cleanDate, preservedCursor);
        preservedCursor = cleanDate;
      }
      
      // 해당 날짜 생산실적 필터
      const dayProduction = productionData.filter(row => {
        const prodDate = row[0]?.toString().replace(/^'/, '') || '';
        return prodDate === cleanDate;
      });
      
      for (const prod of dayProduction) {
        const productCode = prod[1]?.toString() || '';
        const productName = prod[2]?.toString() || '';
        const quantity = parseFloat(prod[3]?.toString() || '0') || 0;
        const rawLot = prod[4]?.toString() || '';
        // ★★★ v3.6.10: 제품LOT 형식 통일 (LOT번호-제품코드) ★★★
        const productLot = rawLot.includes('-') 
          ? rawLot  // 이미 제품코드 포함
          : `${rawLot}-${productCode}`;  // 제품코드 추가
        
        const bom = bomMap[productCode] || [];
        
        for (const item of bom) {
          const totalUsage = item.usage * quantity;
          if (totalUsage <= 0) continue;
          
          // ★★★ v3.6.51: SF 원료 분기 - SF_BOM 전개 ★★★
          if (item.materialCode.startsWith('SF')) {
            const sfBomItems = sfBomMap[item.materialCode] || [];
            
            if (sfBomItems.length === 0) {
              // SF_BOM에 정의되지 않은 SF → 기존처럼 N/A로 기록
              console.warn(`[SF전개] ${item.materialCode} SF_BOM 미정의 - 건너뜀`);
              newRows.push([
                `'${cleanDate}`,
                productLot,
                item.materialCode,
                item.materialName,
                Math.round(totalUsage * 10000) / 10000,
                'SF_BOM미정의',
                'N/A'
              ]);
              dateRowCount++;
              continue;
            }
            
            // SF 사용량 기준으로 실제 원료 전개
            console.log(`[SF전개] ${item.materialCode} ${totalUsage}kg → ${sfBomItems.length}개 원료 전개`);
            
            for (const sfItem of sfBomItems) {
              const realUsage = totalUsage * sfItem.ratio;  // SF사용량 × 원료비율
              if (realUsage <= 0) continue;
              // ★ v3.9.2: 정제수는 재고로 잡지 않음 → LOT 매칭 없이 사용량만 기록
              if ((sfItem.materialName || '').includes('정제수')) {
                newRows.push([`'${cleanDate}`, productLot, sfItem.materialCode, `[${item.materialCode}]${sfItem.materialName}`,
                  Math.round(realUsage * 10000) / 10000, '재고미관리(정제수)', '']);
                dateRowCount++;
                continue;
              }
              
              // 실제 원료에 대해 FEFO 매칭 (기존 로직 재사용)
              let remainingUsage = realUsage;
              const sfCode = effCode(sfItem.materialCode, sfItem.materialName);
              if (DIRECT_USE_CODES.has(sfCode)) {
                newRows.push(directUseRow(sfCode, `[${item.materialCode}]${sfItem.materialName}`, realUsage, cleanDate, productLot));
                dateRowCount++;
                continue;
              }
              const lots = orderOpenFirst(inboundByMaterial[sfCode] || [], sfCode, cleanDate);
              const skippedExpiredLots: string[] = [];
              
              for (const lot of lots) {
                if (remainingUsage <= 0) break;
                if (lot.remaining <= 0) continue;
                if (lot.inboundDate && lot.inboundDate > cleanDate) continue;  // v3.9.0: 생산일 이후 입고 LOT 제외
                
                // 소비기한 만료 체크
                if (lot.expiry && lot.expiry < cleanDate) {
                  skippedExpiredLots.push(`${lot.lot}(만료:${lot.expiry})`);
                  continue;
                }
                
                const useQty = Math.min(lot.remaining, remainingUsage);
                lot.remaining -= useQty;
                remainingUsage -= useQty;
                
                // 로트매칭 행 추가 (SF 전개된 원료)
                newRows.push([
                  `'${cleanDate}`,
                  productLot,
                  sfCode,       // 실제 원료코드 (동일 이름 코드 매핑 반영)
                  `[${item.materialCode}]${sfItem.materialName}`,  // [SF001]강력(사조) 형태
                  Math.round(useQty * 10000) / 10000,
                  lot.lot,
                  lot.expiry
                ]);
                dateRowCount++;
              }
              
              // 만료 경고
              if (skippedExpiredLots.length > 0) {
                const warningMsg = `${cleanDate} [SF전개]${sfItem.materialCode}(${sfItem.materialName}): 만료LOT ${skippedExpiredLots.length}건 제외`;
                allExpiredLotsWarnings.push(warningMsg);
              }
              
              // ★ v3.11.0: 이 원료 LOT가 모자라면 같은 그룹 원료 LOT에서 차감
              {
                const sub = fillFromSubstitutes(sfCode, remainingUsage, cleanDate, productLot,
                  (sc, sn) => `[${item.materialCode}]${sn}`);
                if (sub.rows.length) { newRows.push(...sub.rows); dateRowCount += sub.rows.length; }
                remainingUsage = sub.remaining;
              }
              // 재고 부족
              const fbSf = remainingUsage > 0.0005 ? latestValidLot(lots, cleanDate) : null;
              if (fbSf) {
                fbSf.remaining -= remainingUsage;
                newRows.push([`'${cleanDate}`, productLot, sfCode, `[${item.materialCode}]${sfItem.materialName}`, Math.round(remainingUsage * 10000) / 10000, fbSf.lot, fbSf.expiry]);
                dateRowCount++;
                remainingUsage = 0;
              }
              if (remainingUsage > 0.0005) {  // v3.9.5: 반올림 잔여분은 재고부족으로 기록하지 않음
                newRows.push([
                  `'${cleanDate}`,
                  productLot,
                  sfCode,
                  `[${item.materialCode}]${sfItem.materialName}`,
                  Math.round(remainingUsage * 10000) / 10000,
                  skippedExpiredLots.length > 0 ? '재고부족(만료LOT제외)' : 'N/A',
                  'N/A'
                ]);
                dateRowCount++;
              }
            }
            
            continue;  // SF 처리 완료, 다음 BOM 항목으로
          }
          
          // ★ v3.9.2: 정제수는 재고로 잡지 않음 → LOT 매칭 없이 사용량만 기록
          if ((item.materialName || '').includes('정제수')) {
            newRows.push([`'${cleanDate}`, productLot, item.materialCode, item.materialName,
              Math.round(totalUsage * 10000) / 10000, '재고미관리(정제수)', '']);
            dateRowCount++;
            continue;
          }

          // ★★★ 기존 로직 (R, RM 원료) - 수정 없음 ★★★
          // ★★★ v3.5.95: FEFO + 소비기한 만료 검증 ★★★
          // 소비기한 빠른 LOT부터 차감하되, 만료된 LOT는 건너뜀
          let remainingUsage = totalUsage;
          const mCode = effCode(item.materialCode, item.materialName);
          if (DIRECT_USE_CODES.has(mCode)) {
            newRows.push(directUseRow(mCode, item.materialName, remainingUsage, cleanDate, productLot));
            dateRowCount++;
            continue;
          }
          const lots = orderOpenFirst(inboundByMaterial[mCode] || [], mCode, cleanDate);
          const skippedExpiredLots: string[] = [];  // 만료로 건너뛴 LOT 목록
          
          for (const lot of lots) {
            if (remainingUsage <= 0) break;
            if (lot.remaining <= 0) continue;
            if (lot.inboundDate && lot.inboundDate > cleanDate) continue;  // v3.9.0: 생산일 이후 입고 LOT 제외
            
            // ★★★ 소비기한 만료 체크 (생산일 기준) ★★★
            const productionDateForCheck = cleanDate;  // 생산일
            if (lot.expiry && lot.expiry < productionDateForCheck) {
              // 만료된 LOT는 건너뛰기
              console.log(`[FEFO] 만료 LOT 건너뜀: ${item.materialCode} LOT:${lot.lot} 소비기한:${lot.expiry} < 생산일:${productionDateForCheck}`);
              skippedExpiredLots.push(`${lot.lot}(만료:${lot.expiry})`);
              continue;
            }
            
            const useQty = Math.min(lot.remaining, remainingUsage);
            lot.remaining -= useQty;
            remainingUsage -= useQty;
            
            // 로트매칭 행 추가
            newRows.push([
              `'${cleanDate}`,      // A: 날짜
              productLot,           // B: 제품로트
              mCode,                // C: 원료코드 (동일 이름 코드 매핑 반영)
              item.materialName,    // D: 원료명
              Math.round(useQty * 10000) / 10000, // E: 사용량
              lot.lot,              // F: 원료로트
              lot.expiry            // G: 소비기한
            ]);
            dateRowCount++;
          }
          
          // 만료 LOT로 인한 재고 부족 경고 로깅 + 응답용 수집
          if (skippedExpiredLots.length > 0) {
            const warningMsg = `${cleanDate} ${item.materialCode}(${item.materialName}): 만료LOT ${skippedExpiredLots.length}건 제외 - ${skippedExpiredLots.join(', ')}`;
            console.warn(`[FEFO] ${warningMsg}`);
            allExpiredLotsWarnings.push(warningMsg);
          }
          
          // ★ v3.11.0: 이 원료 LOT가 모자라면 같은 그룹 원료 LOT에서 차감 (일보에는 실제 쓴 원료·LOT 표기)
          {
            const sub = fillFromSubstitutes(mCode, remainingUsage, cleanDate, productLot,
              (sc, sn) => sn);
            if (sub.rows.length) { newRows.push(...sub.rows); dateRowCount += sub.rows.length; }
            remainingUsage = sub.remaining;
          }

          // 재고 부족 시 로트 없이 기록
          const fb = remainingUsage > 0.0005 ? latestValidLot(lots, cleanDate) : null;
          if (fb) {
            fb.remaining -= remainingUsage;
            newRows.push([`'${cleanDate}`, productLot, mCode, item.materialName, Math.round(remainingUsage * 10000) / 10000, fb.lot, fb.expiry]);
            dateRowCount++;
            remainingUsage = 0;
          }
          if (remainingUsage > 0.0005) {  // v3.9.5: 반올림 잔여분 제외
            const expiredNote = skippedExpiredLots.length > 0 
              ? `재고부족(만료LOT제외)` 
              : 'N/A';
            newRows.push([
              `'${cleanDate}`,
              productLot,
              mCode,
              item.materialName,
              Math.round(remainingUsage * 10000) / 10000,
              expiredNote,
              'N/A'
            ]);
            dateRowCount++;
          }
        }
      }
      
      dateResults[cleanDate] = dateRowCount;
    }
    
    const unmatchedRows = newRows.filter(r => /^(N\/A|재고부족|SF_BOM미정의)/.test(String(r[5] ?? ''))).length;
    if (opts.dryRun) {
      return { newRows, totalRows: newRows.length, dateResults, unmatchedRows, skippedLockedDates };
    }

    // 7. 기존 데이터 + 새 데이터 합쳐서 저장
    const allRows = [...preservedRows, ...newRows];
    
    // 날짜순 정렬
    allRows.sort((a, b) => {
      const dateA = a[0]?.toString().replace(/^'/, '') || '';
      const dateB = b[0]?.toString().replace(/^'/, '') || '';
      return dateA.localeCompare(dateB);
    });
    
    // 클리어 후 다시 쓰기
    // ★★★ v3.6.11: 로트매칭 클리어 범위 확장 (10000 → 50000) ★★★
    // ★ v3.9.1: 행 수 확보 후 나눠 쓰기 + 실패 시 예외 (이전: 쓰기 실패를 무시 → 지운 뒤 비어 있는 채로 남음)
    await this.ensureRowCount('로트매칭', allRows.length + 20);
    await this.clearRange('로트매칭', 'A2:G');
    if (allRows.length > 0) {
      await this.writeRowsChunked('로트매칭', 2, allRows);
    }
    
    // ★★★ v3.5.95: 만료 LOT 경고 포함 반환 ★★★
    return { 
      totalRows: newRows.length, 
      dateResults,
      expiredLotsWarning: allExpiredLotsWarnings.length > 0 ? allExpiredLotsWarnings : undefined,
      unmatchedRows,
      skippedLockedDates
    };
  }

  /**
   * ★ v3.9.0: 기간 수불 일괄 재계산 (생산일보 로트매칭 + 일별수불부)
   * from~to 모든 날짜를 날짜순으로 다시 계산한다. from은 기준일(STOCK_BASELINE_DATE) 이후여야 함.
   *  1) 로트매칭: LOT 잔량을 날짜순으로 이어서 FEFO 매칭
   *  2) 일별수불부: 전일재고 + 입고 − 사용(로트매칭 합계) = 현재고, 날짜 간 연속
   * 기준일 시점 재고는 buildBaselineLotPool 규칙(입고주기 기준 추정)으로 시작한다.
   */
  async rebuildStockRange(from: string, to: string, inboundOverride?: any[][], openLots?: Array<{ item_code: string; lot_number: string; open_date: string; finished_date: string | null }>, ctx: StockContext = {}): Promise<{ dates: number; lotMatchingRows: number; dailyRows: number; items: number; negativeItems: string[]; openingRaisedItems: number; syntheticOpeningItems: string[]; mode?: 'count' | 'estimate'; baseline?: string; unmatchedRows?: number; lockedSkipped?: number }> {
    // ★ v3.12.0: 실사 기초재고(ctx.opening)가 있으면 '실사 방식' — 추정 없이 실사 LOT 에서 시작
    const real = !!ctx.opening;
    const baseline = real ? ctx.opening!.date : from;  // v3.9.5: (추정 방식) 재계산 시작일을 기준일로 사용
    if (real) { if (from < baseline) throw new Error(`시작일은 실사 기준일(${baseline}) 이후여야 합니다`); }
    else if (from < STOCK_BASELINE_DATE) throw new Error(`시작일은 ${STOCK_BASELINE_DATE} 이후여야 합니다`);
    if (to < from) throw new Error('종료일이 시작일보다 빠릅니다');
    const dates: string[] = [];
    for (let d = from; d <= to; d = new Date(Date.parse(d) + 86400000).toISOString().slice(0, 10)) dates.push(d);
    if (dates.length > 120) throw new Error('한 번에 최대 120일까지 재계산할 수 있습니다');
    inboundOverride = applyMaterialAlias(inboundOverride);
    const lockedSet = new Set(ctx.lockedDates || []);
    const lotDates = dates.filter(d => !lockedSet.has(d));   // 확정된 날짜는 LOT 를 다시 배정하지 않음

    // ★ v3.9.3: 기준일 재고 = max(입고주기 추정, 기준일~첫 신규입고 전날까지 실제 사용량)
    //   대량 매입 품목(예: 5월에 몇 달 치 입고)이 주기 규칙으로 0이 되어 마이너스 나던 문제 해결.
    //   기준일 이전 입고 총량을 넘지는 않음(가장 최근 LOT부터 채움).
    const openingOverride: Record<string, number> = {};
    const syntheticLots: string[] = [];
    const bumpedLots: string[] = [];
    let inboundAug: any[][] | undefined = inboundOverride;
    if (real) {
      // 실사 방식: 실사 LOT + 실사일 이후 입고만 사용. 추정·기존재고 LOT 생성 없음
      const src = applyMaterialAlias(inboundOverride ?? await this.readSheet('원료입고', 'A2:J'))!;
      inboundAug = openingToInboundRows(ctx.opening!, src);
    } else {
      const inboundForPlan = inboundOverride ?? await this.readSheet('원료입고', 'A2:J');
      const dry = await this.rebuildLotMatchingForDates(dates, inboundForPlan, { dryRun: true, baseline, openLots });
      const basePool = buildBaselineLotPool(inboundForPlan, baseline);
      // 품목별 일자별 (입고 − 사용) → 기간 중 최저 누적치가 0 아래로 내려가지 않도록 기준일 재고를 정한다
      // ★ v3.11.0: 동일유형원료 그룹은 합쳐서 계산한다 (그룹 안에서 서로 대신 쓰므로, 원료별로 따로 보면 부족분이 부풀려짐)
      //   그룹이 아닌 원료는 그룹키 = 원료코드 → 이전과 완전히 같은 계산
      const subIdx = buildSubstituteIndex(await this.getSubstituteGroups());
      const gkey = (code: string) => { const g = subIdx.groupOf[normMatCode(code)]; return g ? `G:${g}` : code; };
      const delta: Record<string, Record<string, number>> = {};
      const nameOf: Record<string, string> = {};
      const unitOf: Record<string, string> = {};
      const dryUse: Record<string, number> = {};
      for (const row of inboundForPlan) {
        const code = row[1]?.toString().trim() || ''; const d = normDate(row[0]);
        if (!code) continue;
        nameOf[code] ||= row[2]?.toString() || code; unitOf[code] ||= row[5]?.toString() || 'kg';
        if (d >= baseline && d <= to) { const k = gkey(code); ((delta[k] ||= {})[d] = (delta[k][d] || 0) + (parseFloat(row[4]?.toString() || '0') || 0)); }
      }
      for (const r of dry.newRows || []) {
        const code = r[2]?.toString() || ''; const d = normDate(r[0]);
        if (!code || code.startsWith('SF') || String(r[5]).startsWith('재고미관리') || DIRECT_USE_CODES.has(code)) continue;
        nameOf[code] ||= (r[3]?.toString() || code).replace(/^\[[^\]]*\]/, '');
        const q = parseFloat(r[4]?.toString() || '0') || 0;
        const k = gkey(code);
        ((delta[k] ||= {})[d] = (delta[k][d] || 0) - q);
        dryUse[code] = (dryUse[code] || 0) + q;
      }
      const extraRows: any[][] = [];
      const preOf = (c: string) => (basePool[c] || []).filter(l => l.inboundDate < baseline);
      for (const [key, byDay] of Object.entries(delta)) {
        let run = 0, minRun = 0;
        for (const d of Object.keys(byDay).sort()) { run += byDay[d]; if (run < minRun) minRun = run; }
        const need = -minRun;
        const members = key.startsWith('G:') ? (subIdx.codesOf[key.slice(2)] || [key]) : [key];
        const est = members.reduce((a, c) => a + preOf(c).reduce((s, l) => s + l.remaining, 0), 0);
        if (need <= est + 0.0001) continue;
        // 부족분을 올려 둘 원료: 그룹이면 기준일 이전 실제 LOT(소비기한 유효)가 가장 최근인 원료, 없으면 가장 많이 쓴 원료
        let target = members[0];
        if (members.length > 1) {
          let bestDate = '', bestUse = -1;
          for (const c of members) {
            const latest = preOf(c).filter(l => !(l.expiry && l.expiry < baseline) && l.lot && !l.lot.startsWith(OPENING_LOT_PREFIX))
              .reduce((m, l) => (l.inboundDate > m ? l.inboundDate : m), '');
            if (latest && latest > bestDate) { bestDate = latest; target = c; }
            else if (!bestDate && (dryUse[c] || 0) > bestUse) { bestUse = dryUse[c] || 0; target = c; }
          }
        }
        const preT = preOf(target);
        const estT = preT.reduce((a, l) => a + l.remaining, 0);
        const want = estT + (need - est);          // 그룹 부족분(need − est)을 target 에 더한다 (그룹이 아니면 want = need)
        openingOverride[target] = want;
        // 실제 매입량(최근 1년)으로도 모자라면 '기존재고' LOT로 채운다 (인위 보정, LOT명으로 구분)
        const purchased = preT.filter(l => !(l.expiry && l.expiry < baseline)).reduce((a, l) => a + l.qty, 0);
        const extra = Math.round((want - purchased) * 10000) / 10000;
        if (extra > 0.0001) extraRows.push(openingStockRow(inboundForPlan, target, nameOf[target] || target, unitOf[target] || 'kg', extra, baseline));
      }
      {
        const aug = [...inboundForPlan];
        for (const x of extraRows) {
          if (bumpRealOpeningLot(aug, x[1], x[4], baseline)) bumpedLots.push(x[1]);
          else { aug.push(x); syntheticLots.push(x[1]); }
        }
        inboundAug = aug;
      }

      // 2차 계산(쓰기 없음): 소비기한 만료 등으로 여전히 LOT를 못 찾는 사용량은 기존재고 LOT에 더한다
      //   (만료된 LOT를 생산일보에 찍지 않으면서 '재고부족' 줄이 남지 않게)
      for (let pass = 0; pass < 4; pass++) {
      const dry2 = await this.rebuildLotMatchingForDates(dates, inboundAug, { dryRun: true, openingOverride, baseline, openLots });
      const short: Record<string, number> = {};
      for (const r of dry2.newRows || []) {
        const code = r[2]?.toString() || '';
        if (!code || code.startsWith('SF')) continue;
        if (/^(N\/A|재고부족)/.test(String(r[5]))) short[code] = (short[code] || 0) + (parseFloat(r[4]?.toString() || '0') || 0);
      }
      if (Object.keys(short).length) {
        const aug = [...inboundAug];
        for (const [code, q] of Object.entries(short)) {
          const add = Math.ceil(q * 10000) / 10000 + 0.001;
          const idx = aug.findIndex(r => r[3] === `${OPENING_LOT_PREFIX}${code}`);
          if (idx >= 0) { const r = [...aug[idx]]; r[4] = (parseFloat(r[4]) || 0) + add; r[8] = r[4]; aug[idx] = r; }
          else if (pass < 2 && bumpRealOpeningLot(aug, code, add, baseline)) { if (!bumpedLots.includes(code)) bumpedLots.push(code); }
          else { aug.push(openingStockRow(aug, code, nameOf[code] || code, unitOf[code] || 'kg', add, baseline)); syntheticLots.push(code); }
          const pre = (basePool[code] || []).filter(l => l.inboundDate < baseline).reduce((a, l) => a + l.remaining, 0);
          openingOverride[code] = (openingOverride[code] ?? pre) + add;
        }
        inboundAug = aug;
      } else break;
      }
    }

    const lm: { totalRows: number; unmatchedRows?: number } = real
      ? (lotDates.length ? await this.rebuildLotMatchingForDates(lotDates, inboundAug, { baseline, openLots, exactPool: true, lockedDates: ctx.lockedDates })
                         : { totalRows: 0, unmatchedRows: 0 })
      : await this.rebuildLotMatchingForDates(dates, inboundAug, { openingOverride, baseline, openLots });

    const [inboundRows, lotRows, dailyRows] = await Promise.all([
      inboundAug ? Promise.resolve(inboundAug) : this.readSheet('원료입고', 'A2:J'),
      this.readSheet('로트매칭', 'A2:G'),
      this.readSheet('일별수불부', 'A2:H')
    ]);

    const pool = real ? {} as Record<string, LotPoolItem[]> : buildBaselineLotPool(inboundRows, baseline, openingOverride);
    const info: Record<string, { name: string; unit: string }> = {};
    const inboundByDate: Record<string, Record<string, number>> = {};
    for (const row of inboundRows) {
      const code = row[1]?.toString().trim() || '';
      if (!code || code.startsWith('RT')) continue;
      if (!info[code]) info[code] = { name: row[2]?.toString() || code, unit: row[5]?.toString() || 'kg' };
      const d = normDate(row[0]);
      const q = parseFloat(row[4]?.toString() || '0') || 0;
      if (d >= baseline && q > 0) ((inboundByDate[d] ||= {})[code] = ((inboundByDate[d] ||= {})[code] || 0) + q);
    }
    const usageByDate: Record<string, Record<string, number>> = {};
    for (const row of lotRows) {
      const d = normDate(row[0]);
      const code = row[2]?.toString().trim() || '';
      if (!code || code.startsWith('RT') || code.startsWith('SF') || d < baseline) continue;
      if (!info[code]) info[code] = { name: (row[3]?.toString() || code).replace(/^\[[^\]]*\]/, ''), unit: 'kg' };
      const q = parseFloat(row[4]?.toString() || '0') || 0;
      (usageByDate[d] ||= {})[code] = ((usageByDate[d] ||= {})[code] || 0) + q;
    }

    // 기준일 시점 재고 → from 전날까지 이어서 계산
    const stock: Record<string, number> = {};
    for (const code of Object.keys(info)) {
      stock[code] = (pool[code] || []).filter(l => l.inboundDate < baseline).reduce((a, l) => a + l.remaining, 0);
    }
    if (real) {   // 실사 수량 합계 = 기준일 시작 재고 (추정·반올림 보정 없음)
      for (const r of inboundRows) {
        const code = normMatCode(r?.[1]); const q = parseFloat(r?.[4]?.toString() || '0') || 0;
        if (code && q > 0 && !isAdjustmentLot(r[3]) && normDate(r[0]) < baseline) stock[code] = (stock[code] || 0) + q;
      }
    }
    for (let d = baseline; d < from; d = new Date(Date.parse(d) + 86400000).toISOString().slice(0, 10)) {
      for (const code of Object.keys(info)) stock[code] += (inboundByDate[d]?.[code] || 0) - (usageByDate[d]?.[code] || 0);
    }

    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    // 정제수(물)는 재고 관리 대상이 아님
    for (const code of Object.keys(info)) if ((info[code].name || '').includes('정제수') || DIRECT_USE_CODES.has(code)) delete info[code];
    const codes = Object.keys(info).sort((a, b) => {
      const ma = a.match(/^([A-Z]+)(\d+)$/), mb = b.match(/^([A-Z]+)(\d+)$/);
      if (ma && mb && ma[1] === mb[1]) return parseInt(ma[2]) - parseInt(mb[2]);
      return a.localeCompare(b);
    });
    // 반올림 찌꺼기로 생기는 아주 작은 마이너스는 기초재고에 흡수 (수불 보정)
    {
      const run: Record<string, number> = { ...stock }; const minRun: Record<string, number> = {};
      for (const d of dates) for (const code of codes) {
        run[code] += (inboundByDate[d]?.[code] || 0) - (usageByDate[d]?.[code] || 0);
        if (run[code] < (minRun[code] ?? 0)) minRun[code] = run[code];
      }
      for (const [code, m] of Object.entries(minRun)) if (m < -0.00001 && (!real || m > -0.001)) stock[code] += Math.ceil(-m * 10000) / 10000;   // 실사 방식: 0.001 미만 반올림 오차만 흡수, 실제 마이너스는 그대로 표시
    }
    const out: any[][] = [];
    const negative = new Set<string>();
    for (const d of dates) {
      for (const code of codes) {
        const prev = stock[code];
        const inb = inboundByDate[d]?.[code] || 0;
        const use = usageByDate[d]?.[code] || 0;
        const cur = prev + inb - use;
        stock[code] = cur;
        if (cur < -0.0001) negative.add(code);
        if (Math.abs(prev) < 0.00005 && inb === 0 && use === 0) continue;  // 재고·거래 없는 품목은 생략
        out.push([`'${d}`, code, info[code].name, r4(prev), r4(inb), r4(use), r4(cur), info[code].unit]);
      }
    }

    // 기존 일별수불부에서 대상 기간 행만 교체 (기간 이전 행과 수식은 건드리지 않음)
    const inRange = (row: any[]) => { const d = normDate(row[0]); return d >= from && d <= to; };
    const firstIdx = dailyRows.findIndex(inRange);
    const tailIsRange = firstIdx >= 0 && dailyRows.slice(firstIdx).every(r => !normDate(r[0]) || inRange(r));
    let writeRow: number;
    if (firstIdx < 0) {
      writeRow = dailyRows.length + 2;
    } else if (tailIsRange) {
      await this.clearRange('일별수불부', `A${firstIdx + 2}:H${dailyRows.length + 1}`);
      writeRow = firstIdx + 2;
    } else {
      // 기간 행이 중간에 끼어 있으면 해당 행만 비우고 맨 아래에 새로 기록
      let start = -1;
      for (let i = 0; i <= dailyRows.length; i++) {
        const hit = i < dailyRows.length && inRange(dailyRows[i]);
        if (hit && start < 0) start = i;
        if (!hit && start >= 0) { await this.clearRange('일별수불부', `A${start + 2}:H${i + 1}`); start = -1; }
      }
      writeRow = dailyRows.length + 2;
    }
    if (out.length > 0) {
      await this.ensureRowCount('일별수불부', writeRow + out.length + 10);
      await this.writeRowsChunked('일별수불부', writeRow, out);
    }
    return { dates: dates.length, lotMatchingRows: lm.totalRows, dailyRows: out.length, items: codes.length, negativeItems: [...negative], openingRaisedItems: Object.keys(openingOverride).length, syntheticOpeningItems: syntheticLots, realLotOpeningItems: bumpedLots, mode: real ? 'count' : 'estimate', baseline, unmatchedRows: lm.unmatchedRows ?? 0, lockedSkipped: dates.length - lotDates.length } as any;
  }

  // ★ v3.5.77: 일별수불부 날짜 추가 (연속성 보장)
  // ★★★ v3.6.15: APPEND 방식으로 완전 재작성 - 기존 데이터 보존 ★★★
  // 버그 수정: 전체 클리어/재작성 시 기존 날짜가 손상되는 문제 해결
  async addDailyStockDate(targetDate: string): Promise<{ date: string; prev_date: string; new_rows: number; total_rows: number; write_success?: boolean; write_error?: string }> {
    const cleanDate = targetDate.replace(/^'/, '');
    console.log(`[addDailyStockDate v3.6.50] ========== 시작: ${cleanDate} ==========`);
    
    // 1. 기존 일별수불부 데이터 읽기
    // ★★★ v3.6.21: 읽기 범위 확장 (5000 → 50000) ★★★
    const existingData = await this.readSheet('일별수불부', 'A2:H');
    
    // ★★★ v3.6.20: 해당 날짜 데이터가 있으면 삭제 후 재생성 ★★★
    const existingDateRows = existingData.filter(row => {
      const rowDate = row[0]?.toString().replace(/^'/, '') || '';
      return rowDate === cleanDate;
    });
    
    if (existingDateRows.length > 0) {
      console.log(`[addDailyStockDate v3.6.51] 이미 ${cleanDate} 데이터 ${existingDateRows.length}건 있음 - 해당 날짜 행만 삭제 (다른 날짜 수식 보존)`);
      
      // ★★★ v3.6.51 핵심 수정: 다른 날짜의 수식을 절대 건드리지 않기 위해 
      //   해당 날짜 행의 실제 시트 rowNumber를 찾아 개별적으로 clear.
      //   기존 로직(전체 clear + remainingData 재write)은 수식을 값으로 파괴하는 버그가 있었음. ★★★
      const targetRowNumbers: number[] = [];
      for (let i = 0; i < existingData.length; i++) {
        const rowDate = existingData[i][0]?.toString().replace(/^'/, '') || '';
        if (rowDate === cleanDate) {
          targetRowNumbers.push(i + 2);  // A2가 첫 데이터 행이므로 +2
        }
      }
      
      if (targetRowNumbers.length > 0) {
        // 연속된 행 번호를 묶어서 range 형태로 clear (batch clear로 최적화)
        const ranges: string[] = [];
        let start = targetRowNumbers[0];
        let prev = start;
        for (let i = 1; i < targetRowNumbers.length; i++) {
          if (targetRowNumbers[i] === prev + 1) {
            prev = targetRowNumbers[i];
          } else {
            ranges.push(start === prev ? `A${start}:H${start}` : `A${start}:H${prev}`);
            start = targetRowNumbers[i];
            prev = start;
          }
        }
        ranges.push(start === prev ? `A${start}:H${start}` : `A${start}:H${prev}`);
        
        console.log(`[addDailyStockDate v3.6.51] ${cleanDate} 대상 행 ${targetRowNumbers.length}개, ${ranges.length}개 range로 clear`);
        for (const range of ranges) {
          await this.clearRange('일별수불부', range);
        }
      }
      
      // existingData에서 해당 날짜 제거 (아래 로직에서 사용)
      // ⚠️ 물리적 행 번호(빈 행 포함)를 유지하기 위해 요소를 삭제하지 않고 
      //    빈 값으로 채워서 자리를 유지 (append 시 실제 rowNum과 일치시키기 위함)
      for (let i = existingData.length - 1; i >= 0; i--) {
        const rowDate = existingData[i][0]?.toString().replace(/^'/, '') || '';
        if (rowDate === cleanDate) {
          // 요소 삭제 대신 빈 배열로 마크 (뒤에서 append 위치 계산에 영향 없도록)
          existingData[i] = ['', '', '', '', '', '', '', ''];
        }
      }
      console.log(`[addDailyStockDate v3.6.51] ${cleanDate} 데이터 clear 완료 (다른 날짜 수식은 그대로 보존됨)`);
    }
    
    // 3. 전날 날짜 계산
    const dateParts = cleanDate.split('-').map(Number);
    const prevDateObj = new Date(dateParts[0], dateParts[1] - 1, dateParts[2] - 1);
    const prevDate = prevDateObj.toISOString().split('T')[0];
    
    // 4. 전날 현재고 가져오기
    const prevDayData = existingData.filter(row => {
      const rowDate = row[0]?.toString().replace(/^'/, '') || '';
      return rowDate === prevDate;
    });
    
    const prevStockMap: Record<string, { name: string; current: number; unit: string }> = {};
    
    // ★★★ v3.6.15: 재귀 제거 - 전날 데이터 없으면 경고만 ★★★
    if (prevDayData.length === 0) {
      console.warn(`[addDailyStockDate v3.6.15] 전일(${prevDate}) 데이터 없음 - 원료마스터에서 품목 목록 가져옴`);
      
      // 전일 데이터가 없으면 원료마스터에서 품목 목록 조회
      const rawMaterialData = await this.readSheet('원료입고', 'B2:F');  // B:원료코드, C:원료명, F:단위
      const uniqueItems = new Map<string, { name: string; unit: string }>();
      
      for (const row of rawMaterialData) {
        const code = row[0]?.toString() || '';
        const name = row[1]?.toString() || '';
        const unit = row[4]?.toString() || 'kg';
        
        // ★★★ v3.6.51: RT(자재), SF(반제품), SM(반제품), RM184(정제수), RM1054(부자재), RM1014(미등록) 제외 ★★★
        if (code && !code.startsWith('SF') && !code.startsWith('SM') && !code.startsWith('RT') && code !== 'RM184' && code !== 'RM1054' && code !== 'RM1014') {
          if (!uniqueItems.has(code)) {
            uniqueItems.set(code, { name, unit });
          }
        }
      }
      
      // 전일재고 = 0으로 초기화
      for (const [code, info] of uniqueItems) {
        prevStockMap[code] = { name: info.name, current: 0, unit: info.unit };
      }
      console.log(`[addDailyStockDate v3.6.15] 원료마스터에서 ${uniqueItems.size}개 품목 조회`);
    } else {
      // 전일 데이터가 있는 경우 - prevStockMap 채우기
      for (const row of prevDayData) {
        const code = row[1]?.toString() || '';
        const name = row[2]?.toString() || '';
        const current = parseFloat(row[6]?.toString() || '0') || 0;
        const unit = row[7]?.toString() || 'kg';
        // ★★★ v3.6.51: RT(자재), RM1054(부자재), RM1014(미등록) 제외 ★★★
        if (code.startsWith('RT') || code === 'RM1054' || code === 'RM1014') continue;
        prevStockMap[code] = { name, current, unit };
      }
      console.log(`[addDailyStockDate v3.6.16] 전일(${prevDate}) 데이터에서 ${Object.keys(prevStockMap).length}개 품목 조회 (RT 제외)`);
    }
    
    // 5. 당일 입고량 가져오기
    const inboundData = await this.readSheet('원료입고', 'A2:J');
    const inboundMap: Record<string, number> = {};
    for (const row of inboundData) {
      const inboundDate = row[0]?.toString().replace(/^'/, '') || '';
      if (inboundDate !== cleanDate) continue;
      
      const code = row[1]?.toString() || '';
      const qty = parseFloat(row[4]?.toString() || '0') || 0;
      // ★★★ v3.6.51: RT, SF, SM, RM184, RM1054, RM1014(미등록) 제외 ★★★
      if (code.startsWith('SF') || code.startsWith('SM') || code.startsWith('RT') || code === 'RM184' || code === 'RM1054' || code === 'RM1014') continue;
      
      inboundMap[code] = (inboundMap[code] || 0) + qty;
    }
    
    // ★★★ v3.6.18: 로트매칭에서 사용량 직접 계산 (수식 대신 값) ★★★
    const lotMatchingData = await this.readSheet('로트매칭', 'A2:G');
    const usageMap: Record<string, number> = {};
    for (const row of lotMatchingData) {
      const lotDate = row[0]?.toString().replace(/^'/, '') || '';
      if (lotDate !== cleanDate) continue;
      
      const code = row[2]?.toString() || '';  // C열: 원료코드
      const usage = parseFloat(row[4]?.toString() || '0') || 0;  // E열: 사용량
      
      // 제외 품목 (v3.6.51: RM1014 미등록 추가)
      if (code.startsWith('SF') || code.startsWith('SM') || code.startsWith('RT') || code === 'RM184' || code === 'RM1054' || code === 'RM1014') continue;
      
      usageMap[code] = (usageMap[code] || 0) + usage;
    }
    console.log(`[addDailyStockDate v3.6.43] 로트매칭에서 ${Object.keys(usageMap).length}개 원료 사용량 계산`);
    
    // 6. 새 날짜 행 생성 - 품목코드 순 정렬
    const sortedCodes = Object.keys(prevStockMap).sort();
    const newRows: any[][] = [];
    
    // ★★★ v3.6.43: 현재 일별수불부 시트의 마지막 행 번호 확인 ★★★
    const startRowNum = existingData.length + 2;  // 헤더(1행) + 기존데이터 + 1
    
    // ★★★ v3.8.11: 전날 블록 범위 계산 (D열 전일재고 수식용) ★★★
    // 전날 블록(prevDayData)의 실제 시트 행 번호 범위를 찾아 INDEX/MATCH 수식에 사용
    // 생산일보 생성 등으로 재계산되어도 수식이 유지되어 전일재고가 끊기지 않음
    let prevBlockStartRow: number | null = null;
    let prevBlockEndRow: number | null = null;
    for (let i = 0; i < existingData.length; i++) {
      const rowDate = existingData[i][0]?.toString().replace(/^'/, '') || '';
      if (rowDate === prevDate) {
        const sheetRow = i + 2;  // A2가 첫 데이터 행
        if (prevBlockStartRow === null) prevBlockStartRow = sheetRow;
        prevBlockEndRow = sheetRow;
      }
    }
    const hasPrevBlock = prevBlockStartRow !== null && prevBlockEndRow !== null;
    console.log(`[addDailyStockDate v3.8.11] 전날 블록 범위: ${hasPrevBlock ? `${prevBlockStartRow}~${prevBlockEndRow}` : '없음(값으로 fallback)'}`);
    
    for (let i = 0; i < sortedCodes.length; i++) {
      const code = sortedCodes[i];
      const { name, unit } = prevStockMap[code];
      const rowNum = startRowNum + i;
      
      // ★★★ v3.8.11: 전일재고를 수식으로 입력 (전날 블록이 있을 때만) ★★★
      // 전날 블록이 존재하면 INDEX/MATCH 수식으로 연결 → 전날 재고 변경 시 자동 반영
      // 전날 블록이 없으면 (최초 날짜 등) 기존처럼 값으로 입력
      const prevStock = prevStockMap[code]?.current || 0;
      const prevStockCell = hasPrevBlock
        ? `=IFERROR(INDEX($G$${prevBlockStartRow}:$G$${prevBlockEndRow},MATCH(B${rowNum},$B$${prevBlockStartRow}:$B$${prevBlockEndRow},0)),0)`
        : prevStock;
      
      newRows.push([
        `'${cleanDate}`,   // A: 날짜 (문자열 강제)
        code,              // B: 품목코드
        name,              // C: 품목명
        // D: 전일재고 - v3.8.11 INDEX/MATCH 수식 (전날 블록 참조)
        prevStockCell,
        // E: 입고량 - 원료입고 시트에서 해당 날짜 입고량
        // ★★★ v3.6.45: SUMPRODUCT + TEXT() 함수로 날짜 형식 통일 (텍스트 vs 날짜 매칭 문제 해결) ★★★
        // 참고: 전체 열(A:A) 대신 실제 데이터 범위로 제한하면 더 빠름
        `=IFERROR(SUMIFS(원료입고!E:E,원료입고!B:B,B${rowNum},원료입고!A:A,A${rowNum}),0)`,
        // F: 사용량 - 로트매칭 시트에서 해당 일자+원료코드 합계
        `=IFERROR(SUMIFS(로트매칭!E:E,로트매칭!C:C,B${rowNum},로트매칭!A:A,A${rowNum}),0)`,
        // G: 현재고 = 전일재고 + 입고 - 사용 (수식 유지)
        `=D${rowNum}+E${rowNum}-F${rowNum}`,
        unit               // H: 단위
      ]);
    }
    
    // ★★★ 7. v3.6.50: append 방식으로 변경 - writeSheet의 startRowNum 오차 문제 해결 ★★★
    // 문제: existingData.length + 2로 계산한 startRowNum이 실제 시트의 마지막 행과 다를 수 있음
    // 해결: appendSheetWithFormulas는 Google Sheets가 자동으로 마지막 빈 행을 찾아 append
    let writeSuccess = false;
    let writeError: string | undefined = undefined;
    
    if (newRows.length > 0) {
      // rowNum 재계산 필요: append 시 실제 위치를 알 수 없으므로 수식에서 상대 참조 대신 절대 참조 사용
      // 하지만 SUMIFS는 셀 참조가 필요하므로, 실제 append 후 반환값으로 rowNum 재계산 후 update 필요
      // 방법: 먼저 값만 append → 반환된 range로 실제 rowNum 확인 → 수식 재적용
      
      // Step 1: 임시 값으로 append (rowNum을 알기 위해)
      const placeholderRows = newRows.map(r => [r[0], r[1], r[2], r[3], 0, 0, 0, r[7]]);
      const appendResult = await this.appendSheetWithFormulas('일별수불부', placeholderRows);
      
      if (!appendResult.success) {
        writeError = appendResult.error || 'Append 실패';
        console.error(`[addDailyStockDate v3.6.50] ❌ Append 실패:`, writeError);
      } else {
        // Step 2: 반환된 updatedRange 파싱해서 실제 시작 행 번호 확인
        const updatedRange = appendResult.updates?.updates?.updatedRange || appendResult.updates?.updatedRange || '';
        console.log(`[addDailyStockDate v3.6.50] Append 완료, updatedRange: ${updatedRange}`);
        
        // "일별수불부!A12539:H12729" 형식에서 시작 행 번호 추출
        const rangeMatch = updatedRange.match(/[A-Z]+(\d+):/);
        if (rangeMatch) {
          const actualStartRow = parseInt(rangeMatch[1], 10);
          console.log(`[addDailyStockDate v3.6.50] 실제 시작 행: ${actualStartRow} (예상: ${startRowNum})`);
          
          // Step 3: 정확한 rowNum으로 수식 재생성
          const correctedRows: any[][] = [];
          for (let i = 0; i < sortedCodes.length; i++) {
            const code = sortedCodes[i];
            const { name, unit } = prevStockMap[code];
            const rowNum = actualStartRow + i;
            const prevStock = prevStockMap[code]?.current || 0;
            
            correctedRows.push([
              `'${cleanDate}`,
              code,
              name,
              prevStock,
              `=IFERROR(SUMIFS(원료입고!E:E,원료입고!B:B,B${rowNum},원료입고!A:A,A${rowNum}),0)`,
              `=IFERROR(SUMIFS(로트매칭!E:E,로트매칭!C:C,B${rowNum},로트매칭!A:A,A${rowNum}),0)`,
              `=D${rowNum}+E${rowNum}-F${rowNum}`,
              unit
            ]);
          }
          
          // Step 4: 정확한 위치에 수식으로 덮어쓰기
          const correctRange = `A${actualStartRow}:H${actualStartRow + correctedRows.length - 1}`;
          const writeResult = await this.writeSheetWithFormulas('일별수불부', correctRange, correctedRows);
          
          if (writeResult.success) {
            writeSuccess = true;
            console.log(`[addDailyStockDate v3.6.50] ✅ 수식 적용 완료 (범위: ${correctRange})`);
          } else {
            writeError = writeResult.error || 'Write 실패';
            console.error(`[addDailyStockDate v3.6.50] ❌ 수식 적용 실패:`, writeError);
          }
        } else {
          writeError = `updatedRange 파싱 실패: ${updatedRange}`;
          console.error(`[addDailyStockDate v3.6.50] ❌ ${writeError}`);
        }
      }
    } else {
      console.warn(`[addDailyStockDate v3.6.50] 경고: 새 행이 0건 - prevStockMap 크기: ${Object.keys(prevStockMap).length}`);
      writeError = 'prevStockMap이 비어있어 새 행을 생성할 수 없음';
    }
    
    console.log(`[addDailyStockDate v3.6.50] ========== 완료: ${cleanDate}, 기존 ${existingData.length}행 + 신규 ${newRows.length}행, write_success=${writeSuccess} ==========`);
    
    return {
      date: cleanDate,
      prev_date: prevDate,
      new_rows: writeSuccess ? newRows.length : 0,
      total_rows: existingData.length + (writeSuccess ? newRows.length : 0),
      write_success: writeSuccess,
      write_error: writeError
    };
  }
  
  // ═══════════════════════════════════════════════════════════════
  // ★★★ v3.6.53: 부자재수불부 날짜 추가 (SM* 부자재 전용) ★★★
  // - 일별수불부의 addDailyStockDate와 동일한 구조
  // - 사용량 계산: 생산실적 × BOM 입수량 (ceil 처리)
  //   원료는 로트매칭 시트에서 SUMIFS로 가져오지만, 
  //   부자재는 로트매칭에 없으므로 실시간 계산해서 값으로 저장
  // - 컬럼: A:일자 B:부자재코드 C:부자재명 D:전일재고(값) E:입고량(SUMIFS수식) 
  //         F:사용량(값,ceil계산) G:현재재고(=D+E-F 수식) H:단위(박스)
  // ═══════════════════════════════════════════════════════════════
  async addSubsidiaryStockDate(targetDate: string): Promise<{ date: string; prev_date: string; new_rows: number; total_rows: number; write_success?: boolean; write_error?: string }> {
    const cleanDate = targetDate.replace(/^'/, '');
    console.log(`[addSubsidiaryStockDate v3.6.55] ========== 시작: ${cleanDate} ==========`);
    
    // ★★★ v3.6.55: EARLY EXIT - BOM에 SM 부자재가 없으면 즉시 종료 (503 방지) ★★★
    // BOM만 먼저 가볍게 읽어서 SM 코드 존재 여부만 확인
    // BOM에 SM 코드가 0개면 부자재수불부에 쓸 내용이 없으므로 모든 무거운 작업을 건너뜀
    try {
      const bomCheck = await this.readSheet('BOM마스터', 'C2:C').catch(() => []);
      const hasSmCode = (bomCheck || []).some((row: any) => {
        const code = row[0]?.toString().trim() || '';
        return code.startsWith('SM');
      });
      
      if (!hasSmCode) {
        console.log(`[addSubsidiaryStockDate v3.6.55] ⏭️ BOM에 SM 부자재 없음 - 즉시 종료 (subrequest 절약)`);
        return {
          date: cleanDate,
          prev_date: '',
          new_rows: 0,
          total_rows: 0,
          write_success: true,
          write_error: 'BOM에 SM 부자재 없음 - 건너뜀 (early exit)'
        };
      }
    } catch (checkError: any) {
      console.warn(`[addSubsidiaryStockDate] BOM 사전 체크 실패, 계속 진행: ${checkError.message}`);
    }
    
    // 1. 기존 부자재수불부 데이터 읽기
    const existingData = await this.readSheet('부자재수불부', 'A2:H').catch(() => []);
    
    // 2. 해당 날짜 데이터가 있으면 해당 행만 개별 clear (다른 날짜 수식 보존)
    const existingDateRows = existingData.filter(row => {
      const rowDate = row[0]?.toString().replace(/^'/, '') || '';
      return rowDate === cleanDate;
    });
    
    if (existingDateRows.length > 0) {
      console.log(`[addSubsidiaryStockDate] 이미 ${cleanDate} 데이터 ${existingDateRows.length}건 있음 - 개별 clear`);
      const targetRowNumbers: number[] = [];
      for (let i = 0; i < existingData.length; i++) {
        const rowDate = existingData[i][0]?.toString().replace(/^'/, '') || '';
        if (rowDate === cleanDate) {
          targetRowNumbers.push(i + 2);
        }
      }
      
      if (targetRowNumbers.length > 0) {
        const ranges: string[] = [];
        let start = targetRowNumbers[0];
        let prev = start;
        for (let i = 1; i < targetRowNumbers.length; i++) {
          if (targetRowNumbers[i] === prev + 1) {
            prev = targetRowNumbers[i];
          } else {
            ranges.push(start === prev ? `A${start}:H${start}` : `A${start}:H${prev}`);
            start = targetRowNumbers[i];
            prev = start;
          }
        }
        ranges.push(start === prev ? `A${start}:H${start}` : `A${start}:H${prev}`);
        
        for (const range of ranges) {
          await this.clearRange('부자재수불부', range);
        }
      }
      
      for (let i = existingData.length - 1; i >= 0; i--) {
        const rowDate = existingData[i][0]?.toString().replace(/^'/, '') || '';
        if (rowDate === cleanDate) {
          existingData[i] = ['', '', '', '', '', '', '', ''];
        }
      }
    }
    
    // 3. 전날 날짜 계산
    const dateParts = cleanDate.split('-').map(Number);
    const prevDateObj = new Date(dateParts[0], dateParts[1] - 1, dateParts[2] - 1);
    const prevDate = prevDateObj.toISOString().split('T')[0];
    
    // 4. BOM 마스터에서 모든 SM 부자재 목록 조회 (원료명, 포장단위 획득)
    const bomData = await this.readSheet('BOM마스터', 'A2:H');
    const smMasterMap: Record<string, { name: string; package_unit: string; pack_qty: number }> = {};
    for (const row of bomData || []) {
      const code = row[2]?.toString().trim() || '';  // C: 부자재코드
      if (!code.startsWith('SM')) continue;
      
      const name = row[3]?.toString().trim() || '';  // D: 부자재명
      const packageUnit = row[6]?.toString().trim() || '박스';  // G: 포장단위
      const packQty = parseFloat(row[7]?.toString() || '0') || 0;  // H: 입수량
      
      if (!smMasterMap[code]) {
        smMasterMap[code] = { name, package_unit: packageUnit, pack_qty: packQty };
      }
    }
    console.log(`[addSubsidiaryStockDate] BOM에서 SM 부자재 ${Object.keys(smMasterMap).length}개 발견`);
    
    // 5. 전일 데이터에서 부자재 현재재고 조회
    const prevDayData = existingData.filter(row => {
      const rowDate = row[0]?.toString().replace(/^'/, '') || '';
      return rowDate === prevDate;
    });
    
    const prevStockMap: Record<string, { name: string; current: number; unit: string }> = {};
    
    if (prevDayData.length === 0) {
      console.warn(`[addSubsidiaryStockDate] 전일(${prevDate}) 데이터 없음 - BOM의 SM 부자재로 초기화 (재고 0)`);
      for (const [code, info] of Object.entries(smMasterMap)) {
        prevStockMap[code] = { name: info.name, current: 0, unit: info.package_unit };
      }
    } else {
      for (const row of prevDayData) {
        const code = row[1]?.toString().trim() || '';
        if (!code.startsWith('SM')) continue;  // SM만
        const name = row[2]?.toString() || '';
        const current = parseFloat(row[6]?.toString() || '0') || 0;
        const unit = row[7]?.toString() || '박스';
        prevStockMap[code] = { name, current, unit };
      }
      
      // BOM에 새로 추가된 SM이 있으면 전일재고 0으로 추가
      for (const [code, info] of Object.entries(smMasterMap)) {
        if (!prevStockMap[code]) {
          prevStockMap[code] = { name: info.name, current: 0, unit: info.package_unit };
        }
      }
      console.log(`[addSubsidiaryStockDate] 전일(${prevDate}) 데이터에서 ${Object.keys(prevStockMap).length}개 부자재 조회`);
    }
    
    // 6. 당일 부자재 사용량 계산: 생산실적 × BOM 입수량 (ceil)
    // BOM 구조 재순회: 제품코드별 SM 부자재 매핑
    const productBomSm: Record<string, Array<{ code: string; pack_qty: number }>> = {};
    for (const row of bomData || []) {
      const productCode = row[0]?.toString().trim() || '';
      const materialCode = row[2]?.toString().trim() || '';
      const packQty = parseFloat(row[7]?.toString() || '0') || 0;
      if (!materialCode.startsWith('SM') || packQty <= 0) continue;
      
      if (!productBomSm[productCode]) productBomSm[productCode] = [];
      productBomSm[productCode].push({ code: materialCode, pack_qty: packQty });
    }
    
    // 생산실적에서 해당 날짜의 제품별 생산개수 집계
    const productionData = await this.readSheet('생산실적', 'A2:H');
    const productionByProduct: Record<string, number> = {};
    for (const row of productionData || []) {
      const prodDate = row[0]?.toString().replace(/^'/, '') || '';
      if (prodDate !== cleanDate) continue;
      const productCode = row[1]?.toString().trim() || '';
      const qty = parseFloat(row[3]?.toString() || '0') || 0;
      if (!productCode || qty <= 0) continue;
      productionByProduct[productCode] = (productionByProduct[productCode] || 0) + qty;
    }
    
    // 부자재별 사용 박스수 계산 (ceil per 제품)
    // ⚠️ 여러 제품이 같은 SM을 쓸 수 있음 → 각 제품별로 ceil 후 합산
    //    (예: 제품A 25개/입수12 = 3박스, 제품B 10개/입수12 = 1박스, 합 4박스)
    const usageMap: Record<string, number> = {};
    for (const [productCode, prodQty] of Object.entries(productionByProduct)) {
      const smList = productBomSm[productCode] || [];
      for (const sm of smList) {
        if (sm.pack_qty <= 0) continue;
        const boxes = Math.ceil(prodQty / sm.pack_qty);
        usageMap[sm.code] = (usageMap[sm.code] || 0) + boxes;
      }
    }
    console.log(`[addSubsidiaryStockDate] ${cleanDate} 부자재 사용량 집계: ${Object.keys(usageMap).length}개 부자재, 총 ${Object.values(usageMap).reduce((a,b) => a+b, 0)}박스`);
    
    // 7. 새 날짜 행 생성 - 부자재코드 순 정렬
    const sortedCodes = Object.keys(prevStockMap).sort();
    if (sortedCodes.length === 0) {
      console.warn(`[addSubsidiaryStockDate] 경고: BOM에 등록된 SM 부자재가 없음`);
      return {
        date: cleanDate, prev_date: prevDate,
        new_rows: 0, total_rows: existingData.length,
        write_success: true,
        write_error: 'BOM에 등록된 SM 부자재가 없음 (사용자가 BOM에 부자재 등록 필요)'
      };
    }
    
    const startRowNum = existingData.length + 2;
    const newRows: any[][] = [];
    
    for (let i = 0; i < sortedCodes.length; i++) {
      const code = sortedCodes[i];
      const { name, unit } = prevStockMap[code];
      const rowNum = startRowNum + i;
      const prevStock = prevStockMap[code]?.current || 0;
      const todayUsage = usageMap[code] || 0;
      
      newRows.push([
        `'${cleanDate}`,   // A: 날짜
        code,              // B: 부자재코드
        name,              // C: 부자재명
        prevStock,         // D: 전일재고 (값)
        // E: 입고량 - 원료입고 시트에서 해당 날짜 SM 입고량 SUMIFS
        `=IFERROR(SUMIFS(원료입고!E:E,원료입고!B:B,B${rowNum},원료입고!A:A,A${rowNum}),0)`,
        // F: 사용량 - 생산실적 × BOM 입수량으로 계산한 값 (ceil 처리됨)
        todayUsage,
        // G: 현재재고 = D + E - F (수식)
        `=D${rowNum}+E${rowNum}-F${rowNum}`,
        unit               // H: 단위 (박스)
      ]);
    }
    
    // 8. Append 방식으로 쓰기 (일별수불부와 동일 패턴)
    let writeSuccess = false;
    let writeError: string | undefined = undefined;
    
    if (newRows.length > 0) {
      const placeholderRows = newRows.map(r => [r[0], r[1], r[2], r[3], 0, r[5], 0, r[7]]);
      const appendResult = await this.appendSheetWithFormulas('부자재수불부', placeholderRows);
      
      if (!appendResult.success) {
        writeError = appendResult.error || 'Append 실패';
      } else {
        const updatedRange = appendResult.updates?.updates?.updatedRange || appendResult.updates?.updatedRange || '';
        const rangeMatch = updatedRange.match(/[A-Z]+(\d+):/);
        if (rangeMatch) {
          const actualStartRow = parseInt(rangeMatch[1], 10);
          
          const correctedRows: any[][] = [];
          for (let i = 0; i < sortedCodes.length; i++) {
            const code = sortedCodes[i];
            const { name, unit } = prevStockMap[code];
            const rowNum = actualStartRow + i;
            const prevStock = prevStockMap[code]?.current || 0;
            const todayUsage = usageMap[code] || 0;
            
            correctedRows.push([
              `'${cleanDate}`,
              code,
              name,
              prevStock,
              `=IFERROR(SUMIFS(원료입고!E:E,원료입고!B:B,B${rowNum},원료입고!A:A,A${rowNum}),0)`,
              todayUsage,
              `=D${rowNum}+E${rowNum}-F${rowNum}`,
              unit
            ]);
          }
          
          const correctRange = `A${actualStartRow}:H${actualStartRow + correctedRows.length - 1}`;
          const writeResult = await this.writeSheetWithFormulas('부자재수불부', correctRange, correctedRows);
          
          if (writeResult.success) {
            writeSuccess = true;
            console.log(`[addSubsidiaryStockDate] ✅ ${cleanDate} 수식 적용 완료 (범위: ${correctRange})`);
          } else {
            writeError = writeResult.error || 'Write 실패';
          }
        } else {
          writeError = `updatedRange 파싱 실패: ${updatedRange}`;
        }
      }
    }
    
    console.log(`[addSubsidiaryStockDate] ========== 완료: ${cleanDate}, 신규 ${newRows.length}행, write_success=${writeSuccess} ==========`);
    
    return {
      date: cleanDate,
      prev_date: prevDate,
      new_rows: writeSuccess ? newRows.length : 0,
      total_rows: existingData.length + (writeSuccess ? newRows.length : 0),
      write_success: writeSuccess,
      write_error: writeError
    };
  }
}

export const GOOGLE_SHEET_ID = SHEET_ID;
