import { describe, it, expect } from 'vitest';
import {
  GoogleSheetsService, parseSubstituteGroups, buildSubstituteIndex, substituteCodesOf, DEFAULT_SUBSTITUTE_GROUPS,
} from '../src/services/GoogleSheetsService';

// 메모리 시트로 GoogleSheetsService 의 읽기/쓰기만 메모리로 교체
class FakeSheets extends (GoogleSheetsService as any) {
  sheets: Record<string, any[][]>;
  constructor(sheets: Record<string, any[][]>) { super('x', 'y'); this.sheets = sheets; }
  async readSheet(name: string) { return (this.sheets[name] || []).map(r => [...r]); }
  async clearRange(name: string, range: string) {
    const m = range.match(/A(\d+):H?G?(\d+)/); const rows = this.sheets[name] || [];
    if (m) for (let i = +m[1] - 2; i <= +m[2] - 2 && i < rows.length; i++) rows[i] = [];
    return { success: true };
  }
  async writeSheet(name: string, a1: string, values: any[][]) {
    const start = parseInt(a1.slice(1)) - 2; const rows = (this.sheets[name] ||= []);
    values.forEach((v, i) => { rows[start + i] = v; }); return true;
  }
  async getSfBom() { return {}; }
  async ensureRowCount() {}
  async writeRowsChunked(name: string, startRow: number, rows: any[][]) { await this.writeSheet(name, `A${startRow}`, rows); }
}

// 입고 행: [입고일, 코드, 원료명, LOT, 입고량, 단위, 비고, 소비기한, 잔량]
const inb = (code: string, name: string, lot: string, qty: number, date = '2026-08-25', exp = '2027-02-25') =>
  [date, code, name, lot, qty, 'kg', '', exp, qty];

async function run(opts: { inbound: any[][]; bomCode: string; bomName: string; extra?: Record<string, any[][]> }) {
  const svc: any = new FakeSheets({
    원료입고: opts.inbound,
    BOM마스터: [['P1', '빵', opts.bomCode, opts.bomName, 10, 'kg']],
    생산실적: [['2026-09-02', 'P1', '빵', 2.5, '260902']],     // 사용량 25kg
    로트매칭: [], 일별수불부: [],
    ...(opts.extra || {}),
  });
  const res = await svc.rebuildStockRange('2026-09-01', '2026-09-30');
  const lm: any[][] = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
  const daily: any[][] = svc.sheets['일별수불부'].filter((r: any[]) => r.length);
  return { res, lm, daily };
}
const sumBy = (lm: any[][], code: string) => lm.filter(r => r[2] === code).reduce((a, r) => a + Number(r[4]), 0);

describe('동일유형원료 그룹 설정', () => {
  it('기본 그룹: 강력은 강력끼리, 통밀은 통밀끼리, 서로 섞이지 않음', () => {
    const idx = buildSubstituteIndex(DEFAULT_SUBSTITUTE_GROUPS);
    expect(substituteCodesOf(idx, 'R104')).toContain('R114');
    expect(substituteCodesOf(idx, 'R104')).not.toContain('R60');
    expect(substituteCodesOf(idx, 'R60')).toContain('R113');
    expect(substituteCodesOf(idx, 'R60')).not.toContain('R114');
    expect(substituteCodesOf(idx, 'R77')).toEqual([]);          // 박력은 한 종류뿐 → 같은 유형으로 쓸 원료 없음
    expect(substituteCodesOf(idx, 'R999')).toEqual([]);         // 그룹에 없는 원료
  });
  it('유기농 원료는 그룹 맨 뒤 (일반 제품에 유기농이 먼저 쓰이지 않게)', () => {
    const idx = buildSubstituteIndex(DEFAULT_SUBSTITUTE_GROUPS);
    expect(substituteCodesOf(idx, 'R114').slice(-1)[0]).toBe('R104');
    expect(substituteCodesOf(idx, 'R60').slice(-1)[0]).toBe('R102');
  });
  it('시트 파싱: 우선순위 정렬, 중복 제거, R76→R102 별칭 반영', () => {
    const g = parseSubstituteGroups([
      ['강력', 'R113', 2], ['강력', 'R60', 1], ['강력', 'R76', ''], ['강력', 'R60', 9], ['', 'R1', 1], ['통밀', '', 1],
    ]);
    expect(g).toEqual([{ name: '강력', codes: ['R60', 'R113', 'R102'] }]);
  });
});

describe('동일유형원료 차감 (로트매칭·수불부)', () => {
  it('BOM 원료 재고가 없으면 같은 그룹 원료 LOT에서 차감하고, 일보에 실제 원료·LOT와 [동일유형] 표시', async () => {
    const { lm, daily, res } = await run({
      inbound: [inb('R114', '통밀(사조)', 'LOT114', 50, '2026-08-20')],
      bomCode: 'R104', bomName: '유기농통밀(사조)',
    });
    expect(lm.length).toBeGreaterThan(0);
    expect(lm.every(r => r[2] === 'R114' && r[5] === 'LOT114')).toBe(true);
    expect(lm.every(r => String(r[3]).startsWith('[동일유형:R104]통밀(사조)'))).toBe(true);
    expect(sumBy(lm, 'R114')).toBeCloseTo(25, 4);
    expect(lm.some(r => /^(N\/A|재고부족|기존재고-)/.test(String(r[5])))).toBe(false);
    expect(res.syntheticOpeningItems).toEqual([]);                // 가짜 기존재고 LOT 없음
    expect(res.negativeItems).toEqual([]);
    // 수불부: 실제 쓴 R114 에서 사용 25 차감, R104 는 사용 없음
    // 일별수불부 열: [날짜, 코드, 이름, 전일재고, 입고, 사용, 현재고, 단위]
    const r114 = daily.filter(r => r[1] === 'R114');
    expect(r114.reduce((a, r) => a + Number(r[5] ?? 0), 0)).toBeCloseTo(25, 3);
    expect(r114.every(r => Number(r[6]) >= -1e-9)).toBe(true);
    expect(daily.some(r => r[1] === 'R104')).toBe(false);
  });

  it('BOM 원료 LOT를 먼저 쓰고 모자란 만큼만 동일유형 원료를 쓴다', async () => {
    const { lm, res } = await run({
      inbound: [
        inb('R104', '유기농통밀(사조)', 'REAL104', 10, '2026-08-25'),
        inb('R114', '통밀(사조)', 'LOT114', 50, '2026-08-20'),
      ],
      bomCode: 'R104', bomName: '유기농통밀(사조)',
    });
    const own = lm.filter(r => r[2] === 'R104');
    const sub = lm.filter(r => r[2] === 'R114');
    expect(own.length).toBeGreaterThan(0);
    expect(own.every(r => r[5] === 'REAL104' && !String(r[3]).startsWith('[동일유형'))).toBe(true);
    expect(sub.length).toBeGreaterThan(0);
    expect(sub.every(r => r[5] === 'LOT114' && String(r[3]).startsWith('[동일유형:R104]'))).toBe(true);
    expect(sumBy(lm, 'R104') + sumBy(lm, 'R114')).toBeCloseTo(25, 4);
    expect(lm.some(r => /^(N\/A|재고부족|기존재고-)/.test(String(r[5])))).toBe(false);
    expect(res.negativeItems).toEqual([]);
  });

  it('기준일 추정재고가 0이어도 동일유형 원료의 실제 입고가 있으면 가짜 기존재고 LOT를 만들지 않는다', async () => {
    // R114 는 3개월 전에 50kg 입고(소비기한은 유효) → 입고주기 추정으로는 기준일 재고 0.
    // 그룹 합산으로 계산해야 R104 부족분을 R114 실제 LOT로 메운다 (원료별로 따로 보면 '기존재고-R104' 가 생김)
    const { lm, res } = await run({
      inbound: [inb('R114', '통밀(사조)', 'LOT114', 50, '2026-06-01', '2027-06-01')],
      bomCode: 'R104', bomName: '유기농통밀(사조)',
    });
    expect(res.syntheticOpeningItems).toEqual([]);
    expect(lm.some(r => String(r[5]).startsWith('기존재고-'))).toBe(false);
    expect(lm.every(r => r[2] === 'R114' && r[5] === 'LOT114')).toBe(true);
    expect(sumBy(lm, 'R114')).toBeCloseTo(25, 4);
    expect(res.negativeItems).toEqual([]);
  });

  it('다른 종류 원료는 동일유형으로 쓰지 않는다 (강력 BOM에 통밀 LOT 사용 금지)', async () => {
    const { lm } = await run({
      inbound: [inb('R114', '통밀(사조)', 'LOT114', 50, '2026-08-20')],
      bomCode: 'R60', bomName: '강력(사조)',
    });
    expect(lm.some(r => r[5] === 'LOT114')).toBe(false);
    expect(lm.every(r => r[2] === 'R60')).toBe(true);
  });

  it('박력 BOM은 강력 LOT로 쓰이지 않는다', async () => {
    const { lm } = await run({
      inbound: [inb('R60', '강력(사조)', 'LOT60', 50, '2026-08-20')],
      bomCode: 'R77', bomName: '유기농박력(터키)',
    });
    expect(lm.some(r => r[5] === 'LOT60')).toBe(false);
  });

  it('소비기한이 지난 동일유형 LOT는 쓰지 않는다', async () => {
    const { lm } = await run({
      inbound: [inb('R114', '통밀(사조)', 'EXP114', 50, '2026-08-20', '2026-08-31')],
      bomCode: 'R104', bomName: '유기농통밀(사조)',
    });
    expect(lm.some(r => r[5] === 'EXP114')).toBe(false);
  });

  it("'동일유형원료' 시트가 있으면 시트 그룹을 쓴다 (기본 그룹은 무시)", async () => {
    // 시트 그룹: 전분(R201, R202). 기본 통밀 그룹은 적용되지 않는다.
    const extra = { 동일유형원료: [['전분', 'R201', 1], ['전분', 'R202', 2]] };
    const a = await run({
      inbound: [inb('R202', '감자전분B', 'LOT202', 50, '2026-08-20')],
      bomCode: 'R201', bomName: '감자전분A', extra,
    });
    expect(a.lm.length).toBeGreaterThan(0);
    expect(a.lm.every(r => r[2] === 'R202' && r[5] === 'LOT202')).toBe(true);
    expect(a.lm.every(r => String(r[3]).startsWith('[동일유형:R201]'))).toBe(true);

    const b = await run({
      inbound: [inb('R114', '통밀(사조)', 'LOT114', 50, '2026-08-20')],
      bomCode: 'R104', bomName: '유기농통밀(사조)', extra,
    });
    expect(b.lm.some(r => r[5] === 'LOT114')).toBe(false);
  });
});
