import { describe, it, expect } from 'vitest';
import { GoogleSheetsService, buildBaselineLotPool, STOCK_BASELINE_DATE } from '../src/services/GoogleSheetsService';

// 메모리 시트로 GoogleSheetsService 의 읽기/쓰기만 대체
class FakeSheets extends (GoogleSheetsService as any) {
  sheets: Record<string, any[][]>;
  constructor(sheets: Record<string, any[][]>) {
    super('x', 'y');
    this.sheets = sheets;
  }
  async readSheet(name: string) { return (this.sheets[name] || []).map(r => [...r]); }
  async clearRange(name: string, range: string) {
    const m = range.match(/A(\d+):H?G?(\d+)/);
    const rows = this.sheets[name] || [];
    if (m) for (let i = +m[1] - 2; i <= +m[2] - 2 && i < rows.length; i++) rows[i] = [];
    return { success: true };
  }
  async writeSheet(name: string, a1: string, values: any[][]) {
    const start = parseInt(a1.slice(1)) - 2;
    const rows = (this.sheets[name] ||= []);
    values.forEach((v, i) => { rows[start + i] = v; });
    return true;
  }
  async getSfBom() { return {}; }
  async ensureRowCount() {}
  async writeRowsChunked(name: string, startRow: number, rows: any[][]) { await this.writeSheet(name, `A${startRow}`, rows); }
}

// 원료입고: A 입고일자, B 코드, C 이름, D 로트, E 입고량, F 단위, G 업체, H 소비기한, I 잔량(오래된 값)
const inbound = [
  ['2026-04-01', 'R1', '밀가루', 'APR', 100, 'kg', '', '2027-04-01', 100],   // 6개월 전, I열에 잔량 100 남아 있음
  ['2020-01-01', 'R1', '밀가루', 'STADJ', 50, 'kg', '', '', 50],            // 재고조정 가짜 LOT
  ['2026-09-24', 'R1', '밀가루', 'SEP24', 70, 'kg', '', '2027-09-24', 70],  // 기준일 7일 전 (주기 약 14일)
  ['2026-10-08', 'R1', '밀가루', 'OCT08', 70, 'kg', '', '2027-10-08', 70],
  ['2026-10-22', 'R1', '밀가루', 'OCT22', 70, 'kg', '', '2027-10-22', 70],
];
const bom = [['P1', '빵', 'R1', '밀가루', 10, 'kg']];
const production = [
  ['2026-10-02', 'P1', '빵', 2, '261002'],
  ['2026-10-09', 'P1', '빵', 5, '261009'],
  ['2026-10-23', 'P1', '빵', 3, '261023'],
];

describe('기준일 LOT 풀', () => {
  it('오래된 LOT·가짜 LOT는 0, 기준일 직전 LOT는 주기에 비례해 남음', () => {
    const pool = buildBaselineLotPool(inbound, '2026-10-01')['R1'];
    const by = Object.fromEntries(pool.map(l => [l.lot, l.remaining]));
    expect(by.APR).toBe(0);
    expect(by.STADJ).toBeUndefined();   // v3.10.9: 재고조정 LOT는 풀에서 아예 제외
    expect(by.SEP24).toBeGreaterThan(0);
    expect(by.SEP24).toBeLessThan(70);
    expect(by.OCT08).toBe(70);
  });
});

describe('로트매칭 + 일별수불부 기간 재계산', () => {
  it('LOT 잔량이 날짜 간 이어지고, 6개월 전 LOT는 쓰지 않으며, 수불이 연속된다', async () => {
    const svc: any = new FakeSheets({
      원료입고: inbound.map(r => [...r]),
      BOM마스터: bom,
      생산실적: production,
      로트매칭: [['2026-09-15', 'X', 'R1', '밀가루', 5, 'APR', '2027-04-01']],  // 기준일 이전 기록은 보존
      일별수불부: [["'2026-09-30", 'R1', '밀가루', 1, 0, 0, 1, 'kg']],
    });
    const res = await svc.rebuildStockRange('2026-10-01', '2026-10-31');
    expect(res.dates).toBe(31);

    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length && String(r[0]).replace(/^'/, '') >= '2026-10-01');
    const lotsUsed = new Set(lm.map((r: any[]) => r[5]));
    expect(lotsUsed.has('APR')).toBe(false);
    expect(lotsUsed.has('STADJ')).toBe(false);
    // 10/2 에 SEP24 일부 사용 → 10/9 에는 SEP24 남은 것 + OCT08 (같은 잔량을 반복 사용하지 않음)
    const sep24Total = lm.filter((r: any[]) => r[5] === 'SEP24').reduce((a: number, r: any[]) => a + r[4], 0);
    const pool = buildBaselineLotPool(inbound, '2026-10-01')['R1'];
    expect(sep24Total).toBeLessThanOrEqual(pool.find(l => l.lot === 'SEP24')!.remaining + 1e-9);
    // 생산일 이전 입고 LOT만 사용
    expect(lm.some((r: any[]) => r[5] === 'OCT22' && String(r[0]).includes('10-09'))).toBe(false);
    // 기준일 이전 로트매칭 행은 그대로
    expect(svc.sheets['로트매칭'].some((r: any[]) => r[0] === '2026-09-15')).toBe(true);

    // 일별수불부: 전일 현재고 = 다음날 전일재고, 현재고 = 전일 + 입고 − 사용
    const daily = svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'R1' && String(r[0]).includes('2026-10'));
    expect(daily.length).toBe(31);
    for (let i = 0; i < daily.length; i++) {
      const [, , , prev, inb, use, cur] = daily[i];
      expect(cur).toBeCloseTo(prev + inb - use, 3);
      if (i > 0) expect(prev).toBeCloseTo(daily[i - 1][6], 3);
    }
    const oct2 = daily.find((r: any[]) => String(r[0]).includes('10-02'));
    expect(oct2[5]).toBeCloseTo(20, 3);   // 2개 × 10kg
    const oct8 = daily.find((r: any[]) => String(r[0]).includes('10-08'));
    expect(oct8[4]).toBe(70);            // 입고 반영
    // 9/30 행은 건드리지 않음
    expect(svc.sheets['일별수불부'][0][0]).toBe("'2026-09-30");
  });
});

describe('정제수', () => {
  it('로트매칭은 재고미관리로 기록하고 일별수불부에는 넣지 않는다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [['2026-10-01', 'RM184', '정제수', 'W1', 1000, 'kg', '', '', 1000]],
      BOM마스터: [['P1', '빵', 'RM184', '정제수', 5, 'kg']],
      생산실적: [['2026-10-02', 'P1', '빵', 2, '261002']],
      로트매칭: [],
      일별수불부: [],
    });
    await svc.rebuildStockRange('2026-10-01', '2026-10-03');
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm).toHaveLength(1);
    expect(lm[0][5]).toBe('재고미관리(정제수)');
    expect(svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'RM184')).toHaveLength(0);
  });
});

describe('대량 매입 품목 기준일 재고', () => {
  it('5월 대량 입고 후 추가 입고가 없으면 기준일 재고를 사용량만큼 잡아 마이너스가 나지 않는다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [
        ['2026-05-27', 'RM211', '통밀', 'MAY', 5000, 'kg', '', '2027-05-27', 0],
        ['2026-05-01', 'RM211', '통밀', 'MAY01', 3000, 'kg', '', '2027-05-01', 0],
      ],
      BOM마스터: [['P1', '빵', 'RM211', '통밀', 10, 'kg']],
      생산실적: [['2026-10-02', 'P1', '빵', 20, '261002'], ['2026-10-20', 'P1', '빵', 30, '261020']],
      로트매칭: [],
      일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-10-01', '2026-10-31');
    expect(res.negativeItems).not.toContain('RM211');
    expect(res.openingRaisedItems).toBe(1);
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.every((r: any[]) => r[5] === 'MAY')).toBe(true);   // 가장 최근 대량 LOT에서 사용
    const daily = svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'RM211');
    expect(daily[0][3]).toBeCloseTo(500, 3);                       // 10/1 전일재고 = 기간 사용량(500kg)
    expect(daily[daily.length - 1][6]).toBeCloseTo(0, 3);
  });
});

describe('기초재고 보정', () => {
  it('입고가 부족한 품목은 기존재고 LOT로 채워 기간 중 마이너스가 없다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [
        ['2026-10-10', 'R051', '분당', 'OCT10', 50, 'kg', '', '2027-10-10', 50],
      ],
      BOM마스터: [['P1', '빵', 'R051', '분당', 10, 'kg'], ['P1', '빵', 'R104', '유기농통밀', 5, 'kg']],
      생산실적: [['2026-10-05', 'P1', '빵', 3, '261005'], ['2026-10-12', 'P1', '빵', 8, '261012']],
      로트매칭: [],
      일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-10-01', '2026-10-31');
    expect(res.negativeItems).toEqual([]);
    expect(res.syntheticOpeningItems.sort()).toEqual(['R051', 'R104']);
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.some((r: any[]) => r[5] === '기존재고-R104')).toBe(true);
    expect(lm.some((r: any[]) => String(r[5]).includes('기초재고보정'))).toBe(false);
    expect(lm.some((r: any[]) => String(r[5]).startsWith('N/A') || String(r[5]).startsWith('재고부족'))).toBe(false);
    const r051 = svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'R051');
    for (const r of r051) expect(r[6]).toBeGreaterThanOrEqual(-1e-9);
  });
});

describe('만료 LOT', () => {
  it('기준일 재고가 만료 LOT로 채워져도 생산일보에 재고부족이 남지 않고 만료 LOT를 쓰지 않는다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [
        ['2026-09-20', 'R103', '전란', 'SEP20', 300, 'kg', '', '2026-10-05', 300],   // 10/5 만료
        ['2026-10-20', 'R103', '전란', 'OCT20', 50, 'kg', '', '2026-11-10', 50],
      ],
      BOM마스터: [['P1', '빵', 'R103', '전란', 10, 'kg']],
      생산실적: [['2026-10-03', 'P1', '빵', 5, '261003'], ['2026-10-10', 'P1', '빵', 10, '261010'], ['2026-10-21', 'P1', '빵', 2, '261021']],
      로트매칭: [],
      일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-10-01', '2026-10-31');
    expect(res.negativeItems).toEqual([]);
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.some((r: any[]) => /^(N\/A|재고부족)/.test(String(r[5])))).toBe(false);
    // 10/10 생산은 만료된 SEP20 대신 보정 LOT 사용
    expect(lm.filter((r: any[]) => String(r[0]).includes('10-10')).every((r: any[]) => r[5] !== 'SEP20')).toBe(true);
  });
});

describe('동일 이름 코드 매핑', () => {
  it('입고 기록 없는 RM143 호밀가루는 R143 호밀가루 LOT를 사용하고 재고부족이 없다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [['2026-10-02', 'R143', '호밀가루', 'RYE1', 100, 'kg', '', '2027-10-02', 100]],
      BOM마스터: [['P1', '빵', 'RM143', '호밀가루', 2, 'kg']],
      생산실적: [['2026-10-05', 'P1', '빵', 3, '261005']],
      로트매칭: [],
      일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-10-01', '2026-10-07');
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm).toHaveLength(1);
    expect(lm[0][2]).toBe('R143');
    expect(lm[0][5]).toBe('RYE1');
    expect(res.syntheticOpeningItems).toEqual([]);
    const r143 = svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'R143');
    expect(r143[r143.length - 1][6]).toBeCloseTo(94, 3);
  });
});

describe('개봉 LOT 우선 배정', () => {
  it('생산일에 열려 있던 LOT를 소비기한 순서보다 먼저 쓴다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [
        ['2026-10-01', 'R1', '밀가루', 'EARLY', 100, 'kg', '', '2027-01-01', 100],
        ['2026-10-02', 'R1', '밀가루', 'OPENED', 100, 'kg', '', '2027-06-01', 100],
      ],
      BOM마스터: [['P1', '빵', 'R1', '밀가루', 1, 'kg']],
      생산실적: [['2026-10-05', 'P1', '빵', 10, '261005'], ['2026-10-09', 'P1', '빵', 10, '261009']],
      로트매칭: [],
      일별수불부: [],
    });
    await svc.rebuildStockRange('2026-10-01', '2026-10-10', undefined,
      [{ item_code: 'R1', lot_number: 'OPENED', open_date: '2026-10-04', finished_date: '2026-10-06' }]);
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.find((r: any[]) => String(r[0]).includes('10-05'))[5]).toBe('OPENED');   // 개봉 기간 안
    expect(lm.find((r: any[]) => String(r[0]).includes('10-09'))[5]).toBe('EARLY');    // 사용완료 후 → FEFO
  });
});

import { applyMaterialAlias, bumpRealOpeningLot } from '../src/services/GoogleSheetsService';
describe('v3.10.6 real-lot opening', () => {
  it('aliases R76 inbound to R102 keeping LOT number', () => {
    const out = applyMaterialAlias([['2026-10-01', 'R76', '유기농강력(터키)', '20261001-R76-001', 100, 'kg', 's', '2027-10-01', 100]])!;
    expect(out[0][1]).toBe('R102'); expect(out[0][3]).toBe('20261001-R76-001');
  });
  it('bumps latest valid pre-baseline real lot, skips expired and synthetic', () => {
    const rows: any[][] = [
      ['2026-06-01', 'R1', 'x', 'L-OLD', 10, 'kg', '', '2027-01-01', 10],
      ['2026-08-01', 'R1', 'x', 'L-EXP', 10, 'kg', '', '2026-08-20', 10],
      ['2026-09-05', 'R1', 'x', 'L-NEW', 10, 'kg', '', '2027-01-01', 10],
    ];
    expect(bumpRealOpeningLot(rows, 'R1', 5, '2026-09-01')).toBe(true);
    expect(rows[0][4]).toBe(15); expect(rows[1][4]).toBe(10); expect(rows[2][4]).toBe(10);
    expect(bumpRealOpeningLot(rows, 'R2', 5, '2026-09-01')).toBe(false);
  });
});

describe('v3.10.7 overuse → latest valid lot', () => {
  it('perishable usage above recorded inbound goes to the latest unexpired lot, no 재고부족', async () => {
    const svc: any = new FakeSheets({
      원료입고: [
        ['2026-09-10', 'R103', '전란', 'EGG-0910', 5, 'kg', '', '2026-09-17', 5],
        ['2026-09-20', 'R103', '전란', 'EGG-0920', 5, 'kg', '', '2026-09-27', 5],
      ],
      BOM마스터: [['P1', '빵', 'R103', '전란', 1, 'kg']],
      생산실적: [['2026-09-12', 'P1', '빵', 4, '260912'], ['2026-09-25', 'P1', '빵', 12, '260925']],
      로트매칭: [], 일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-09-01', '2026-09-30');
    expect(res.negativeItems).toEqual([]);
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length && String(r[0]).includes('2026-09-25'));
    expect(lm.some((r: any[]) => /^(N\/A|재고부족)/.test(String(r[5])))).toBe(false);
    expect(lm.every((r: any[]) => r[5] === 'EGG-0920' || String(r[5]).startsWith('기존재고-'))).toBe(true);
  });
});

describe('v3.10.8 입고 즉시 사용(두부)', () => {
  it('R023 usage uses latest received lot even after expiry, excluded from ledger, no 재고부족', async () => {
    const svc: any = new FakeSheets({
      원료입고: [['2026-08-20', 'R023', '두부', 'TOFU-0820', 6, 'kg', '', '2026-08-27', 6]],
      BOM마스터: [['P1', '빵', 'R023', '두부', 0.1, 'kg']],
      생산실적: [['2026-10-01', 'P1', '빵', 2, '261001']],
      로트매칭: [], 일별수불부: [],
    });
    await svc.rebuildStockRange('2026-09-01', '2026-10-31');
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length && r[2] === 'R023');
    expect(lm.length).toBe(1); expect(lm[0][5]).toBe('TOFU-0820'); expect(lm[0][6]).toBe('입고즉시사용');
    expect(svc.sheets['일별수불부'].some((r: any[]) => r[1] === 'R023')).toBe(false);
  });
});

describe('재고조정 LOT(STADJ) 제외 — v3.10.9', () => {
  const build = (extra: any[][]) => new FakeSheets({
    원료입고: [
      ['2026-08-20', 'R104', '유기농통밀(사조)', 'REAL0820', 10, 'kg', '', '2027-02-20', 10],
      ...extra,
    ],
    BOM마스터: [['P1', '빵', 'R104', '유기농통밀(사조)', 10, 'kg']],
    생산실적: [['2026-09-02', 'P1', '빵', 2.5, '260902']],   // 사용량 25kg > 기록된 실제 LOT 10kg
    로트매칭: [],
    일별수불부: [],
  }) as any;

  it('소비기한 없는 STADJ LOT가 있어도 생산일보 LOT에 찍히지 않는다', async () => {
    const svc = build([['2020-01-01', 'R104', '유기농통밀(사조)', 'STADJ-20260917-921019', 25, 'kg', '', '', 25]]);
    await svc.rebuildStockRange('2026-09-01', '2026-09-30');
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.length).toBeGreaterThan(0);
    expect(lm.some((r: any[]) => /^(STADJ|PADJ|BADJ)/.test(String(r[5])))).toBe(false);
    expect(lm.every((r: any[]) => r[5] === 'REAL0820')).toBe(true);
    expect(lm.some((r: any[]) => String(r[5]).startsWith('N/A') || String(r[5]).startsWith('재고부족'))).toBe(false);
    const daily = svc.sheets['일별수불부'].filter((r: any[]) => r.length && r[1] === 'R104');
    for (const r of daily) expect(r[6]).toBeGreaterThanOrEqual(-1e-9);
  });

  it('실제 LOT가 전혀 없고 STADJ만 있으면 STADJ 대신 기존재고 LOT로 채운다', async () => {
    const svc: any = new FakeSheets({
      원료입고: [['2020-01-01', 'R104', '유기농통밀(사조)', 'STADJ-20260917-921019', 25, 'kg', '', '', 25]],
      BOM마스터: [['P1', '빵', 'R104', '유기농통밀(사조)', 10, 'kg']],
      생산실적: [['2026-09-02', 'P1', '빵', 2.5, '260902']],
      로트매칭: [],
      일별수불부: [],
    });
    const res = await svc.rebuildStockRange('2026-09-01', '2026-09-30');
    const lm = svc.sheets['로트매칭'].filter((r: any[]) => r.length);
    expect(lm.some((r: any[]) => /^(STADJ|PADJ|BADJ)/.test(String(r[5])))).toBe(false);
    expect(lm.some((r: any[]) => r[5] === '기존재고-R104')).toBe(true);
    expect(res.negativeItems).toEqual([]);
  });
});
