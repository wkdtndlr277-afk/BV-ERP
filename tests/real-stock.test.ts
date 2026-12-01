import { describe, it, expect } from 'vitest';
import { GoogleSheetsService, openingToInboundRows, buildExactLotPool, type StockContext } from '../src/services/GoogleSheetsService';

// 메모리 시트로 GoogleSheetsService 의 읽기/쓰기만 메모리로 교체
class FakeSheets extends (GoogleSheetsService as any) {
  sheets: Record<string, any[][]>;
  constructor(sheets: Record<string, any[][]>) { super('x', 'y'); this.sheets = sheets; }
  async readSheet(name: string) { return (this.sheets[name] || []).map(r => [...r]); }
  async clearRange(name: string, range: string) {
    const m = range.match(/A(\d+):[A-Z]+(\d*)/); const rows = this.sheets[name] || [];
    if (m) { const end = m[2] ? +m[2] - 2 : rows.length - 1; for (let i = +m[1] - 2; i <= end && i < rows.length; i++) rows[i] = []; }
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

const OPEN_DATE = '2026-12-02';
const ctxBase = (): StockContext => ({
  opening: {
    date: OPEN_DATE,
    lots: [
      { code: 'R104', name: '유기농통밀(사조)', lot: 'OP-A', expiry: '2027-05-01', qty: 30, unit: 'kg' },
      { code: 'R60', name: '강력(사조)', lot: 'OP-B', expiry: '2027-04-01', qty: 20, unit: 'kg' },
    ],
  },
});
// 입고 행: [입고일, 코드, 원료명, LOT, 입고량, 단위, 업체, 소비기한, 잔량]
const inb = (date: string, code: string, name: string, lot: string, qty: number, exp = '2027-06-01') => [date, code, name, lot, qty, 'kg', '', exp, qty];

const sheetsOf = (prod: any[][], inbound: any[][], bom: any[][] = [['P1', '빵', 'R104', '유기농통밀(사조)', 10, 'kg']]) => ({
  원료입고: inbound, BOM마스터: bom, 생산실적: prod, 로트매칭: [] as any[][], 일별수불부: [] as any[][],
});
const lmOf = (svc: any) => svc.sheets['로트매칭'].filter((r: any[]) => r.length) as any[][];
const dailyOf = (svc: any) => svc.sheets['일별수불부'].filter((r: any[]) => r.length) as any[][];
const day = (r: any[]) => String(r[0]).replace(/^'/, '');
const qtyOf = (rows: any[][], code: string, lot?: string) => rows.filter(r => r[2] === code && (!lot || r[5] === lot)).reduce((a, r) => a + Number(r[4]), 0);

describe('실사 기초재고 변환/풀', () => {
  it('실사일 이전 입고 기록과 날짜 없는 행은 버리고, 실사 LOT는 실사일 전날 입고로 만든다', () => {
    const rows = openingToInboundRows(ctxBase().opening!, [
      inb('2026-11-20', 'R60', '강력(사조)', 'OLD', 100),
      inb('', 'R60', '강력(사조)', 'NODATE', 100),
      inb('2026-12-03', 'R104', '유기농통밀(사조)', 'NEW', 50),
    ]);
    expect(rows.map(r => r[3]).sort()).toEqual(['NEW', 'OP-A', 'OP-B']);
    expect(rows.find(r => r[3] === 'OP-A')![0]).toBe('2026-12-01');
  });
  it('풀은 수량 그대로이며 소비기한 빠른 순', () => {
    const pool = buildExactLotPool([inb('2026-12-01', 'R60', 'x', 'L2', 10, '2027-08-01'), inb('2026-12-01', 'R60', 'x', 'L1', 5, '2027-02-01'), inb('2026-12-03', 'R60', 'x', 'STADJ-1', 99)]);
    expect(pool.R60.map(l => [l.lot, l.remaining])).toEqual([['L1', 5], ['L2', 10]]);   // 조정 LOT 제외
  });
});

describe('실사 방식 수불 (추정 없음)', () => {
  it('실사 LOT에서 그대로 차감하고, 기존재고·보정 LOT 없이 수불부 전일재고 = 실사 수량', async () => {
    const svc: any = new FakeSheets(sheetsOf([[OPEN_DATE, 'P1', '빵', 2.5, '261202']], [inb('2026-11-20', 'R60', '강력(사조)', 'OLD', 100)]));
    const res = await svc.rebuildStockRange(OPEN_DATE, OPEN_DATE, undefined, undefined, ctxBase());
    const lm = lmOf(svc);
    expect(res.mode).toBe('count');
    expect(lm.length).toBeGreaterThan(0);
    expect(lm.every(r => r[2] === 'R104' && r[5] === 'OP-A')).toBe(true);
    expect(qtyOf(lm, 'R104')).toBeCloseTo(25, 4);
    expect(res.syntheticOpeningItems).toEqual([]);
    expect(lm.some(r => /기존재고|ADJ/.test(String(r[5])))).toBe(false);
    expect(res.negativeItems).toEqual([]);
    // 일별수불부 열: [날짜, 코드, 이름, 전일재고, 입고, 사용, 현재고, 단위]
    const d104 = dailyOf(svc).find(r => r[1] === 'R104')!;
    expect([d104[3], d104[4], d104[5], d104[6]]).toEqual([30, 0, 25, 5]);
    const d60 = dailyOf(svc).find(r => r[1] === 'R60')!;
    expect(d60[3]).toBe(20);                    // 실사일 이전 입고(OLD 100kg)는 쓰지 않음 → 20kg
  });

  it('실사 수량보다 많이 쓰면 숨기지 않고 마이너스·미확인으로 드러난다', async () => {
    const svc: any = new FakeSheets(sheetsOf([[OPEN_DATE, 'P1', '빵', 4, '261202']], []));     // 40kg 필요, 실사 30kg
    const res = await svc.rebuildStockRange(OPEN_DATE, OPEN_DATE, undefined, undefined, ctxBase());
    expect(res.negativeItems).toContain('R104');
    expect(res.syntheticOpeningItems).toEqual([]);
    const d104 = dailyOf(svc).find(r => r[1] === 'R104')!;
    expect(d104[3]).toBe(30);                   // 시작 재고는 실사 그대로 (부풀리지 않음)
    expect(d104[6]).toBeCloseTo(-10, 3);
  });

  it('실사에도 입고에도 없는 원료는 N/A 로 남고 미확인 건수에 잡힌다', async () => {
    const svc: any = new FakeSheets(sheetsOf([[OPEN_DATE, 'P1', '빵', 1, '261202']], [], [['P1', '빵', 'R999', '없는원료', 2, 'kg']]));
    const res = await svc.rebuildStockRange(OPEN_DATE, OPEN_DATE, undefined, undefined, ctxBase());
    expect(res.unmatchedRows).toBeGreaterThan(0);
    expect(lmOf(svc).some(r => r[2] === 'R999' && /^N\/A/.test(String(r[5])))).toBe(true);
  });

  it('실사 이후 입고 LOT는 실사 LOT를 쓴 뒤 선입선출로 이어서 쓴다 (2일)', async () => {
    const svc: any = new FakeSheets(sheetsOf(
      [[OPEN_DATE, 'P1', '빵', 2.5, '261202'], ['2026-12-03', 'P1', '빵', 2.5, '261203']],
      [inb('2026-12-03', 'R104', '유기농통밀(사조)', 'IN-1', 50, '2027-06-01')]));
    const res = await svc.rebuildStockRange(OPEN_DATE, '2026-12-03', undefined, undefined, ctxBase());
    const lm = lmOf(svc);
    expect(qtyOf(lm.filter(r => day(r) === OPEN_DATE), 'R104', 'OP-A')).toBeCloseTo(25, 4);
    const d3 = lm.filter(r => day(r) === '2026-12-03');
    expect(qtyOf(d3, 'R104', 'OP-A')).toBeCloseTo(5, 4);       // 남은 5kg 먼저
    expect(qtyOf(d3, 'R104', 'IN-1')).toBeCloseTo(20, 4);
    expect(res.negativeItems).toEqual([]);
    const r3 = dailyOf(svc).find(r => day(r) === '2026-12-03' && r[1] === 'R104')!;
    expect([r3[3], r3[4], r3[5], r3[6]]).toEqual([5, 50, 25, 30]);
  });
});

describe('일마감 확정(잠금)', () => {
  const build = () => new FakeSheets(sheetsOf(
    [[OPEN_DATE, 'P1', '빵', 2.5, '261202'], ['2026-12-03', 'P1', '빵', 2.5, '261203']],
    [inb('2026-12-03', 'R104', '유기농통밀(사조)', 'IN-1', 50, '2027-06-01')])) as any;

  it('확정된 날짜의 원료 LOT는 다시 계산해도 그대로이고, 다음 날은 그 사용량을 반영해 이어진다', async () => {
    const svc = build();
    await svc.rebuildStockRange(OPEN_DATE, '2026-12-03', undefined, undefined, ctxBase());
    const before = JSON.stringify(lmOf(svc).filter(r => day(r) === OPEN_DATE));
    // 12/2 확정 후, 12/2 생산수량을 바꿔도(누군가 시트를 고침) 확정된 LOT 는 바뀌지 않는다
    svc.sheets['생산실적'][0][3] = 1;
    const res = await svc.rebuildStockRange('2026-12-03', '2026-12-04', undefined, undefined, { ...ctxBase(), lockedDates: [OPEN_DATE] });
    expect(JSON.stringify(lmOf(svc).filter(r => day(r) === OPEN_DATE))).toBe(before);
    const d3 = lmOf(svc).filter(r => day(r) === '2026-12-03');
    expect(qtyOf(d3, 'R104', 'OP-A')).toBeCloseTo(5, 4);       // 12/2 에 25kg 쓴 것으로 이어짐 (1개로 바뀐 값 아님)
    expect(qtyOf(d3, 'R104', 'IN-1')).toBeCloseTo(20, 4);
    expect(res.negativeItems).toEqual([]);
  });

  it('rebuildLotMatchingForDates 도 확정된 날짜는 건너뛴다', async () => {
    const svc = build();
    await svc.rebuildStockRange(OPEN_DATE, '2026-12-03', undefined, undefined, ctxBase());
    const before = JSON.stringify(lmOf(svc).filter(r => day(r) === OPEN_DATE));
    svc.sheets['생산실적'][0][3] = 1;
    const inbound = openingToInboundRows(ctxBase().opening!, svc.sheets['원료입고']);
    const r = await svc.rebuildLotMatchingForDates([OPEN_DATE], inbound, { baseline: OPEN_DATE, exactPool: true, lockedDates: [OPEN_DATE] });
    expect(r.skippedLockedDates).toEqual([OPEN_DATE]);
    expect(JSON.stringify(lmOf(svc).filter(r => day(r) === OPEN_DATE))).toBe(before);
  });

  it('잠그지 않으면(확정 해제) 같은 변경이 반영된다', async () => {
    const svc = build();
    await svc.rebuildStockRange(OPEN_DATE, '2026-12-03', undefined, undefined, ctxBase());
    svc.sheets['생산실적'][0][3] = 1;
    await svc.rebuildStockRange(OPEN_DATE, '2026-12-03', undefined, undefined, ctxBase());
    expect(qtyOf(lmOf(svc).filter(r => day(r) === OPEN_DATE), 'R104')).toBeCloseTo(10, 4);
  });
});
