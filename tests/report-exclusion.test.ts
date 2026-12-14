/**
 * 생산일보 출력 — 원료 LOT 차감이 안 된 제품 제외 (v3.12.2)
 */
import { describe, it, expect } from 'vitest';
import { buildLotVerdict, normSheetDate } from '../src/services/ReportExclusion';

// 로트매칭 행: [생산일, 제품LOT, 원료코드, 원료명, 사용량, 원료LOT, 소비기한]
const D = '2026-11-01';
const row = (lot: string, code: string, name: string, qty: number, mlot: string, date = D) =>
  [date, lot, code, name, String(qty), mlot, '2027-01-01'];

const prod = (code: string, lot: string) => ({ product_code: code, lot_number: lot });

describe('원료 LOT 차감이 안 된 제품 판별', () => {
  const rows = [
    // 정상: 모든 원료에 실제 LOT
    row('261101-PR001', 'R101', '밀가루', 1, '20261001-R101-001'),
    row('261101-PR001', 'R102', '소금', 0.1, '20260901-R102-001'),
    // 일부 원료 재고부족 → 제외
    row('261101-PR002', 'R101', '밀가루', 1, '20261001-R101-001'),
    row('261101-PR002', 'R103', '전란', 0.5, '재고부족(만료LOT제외)'),
    // N/A, SF_BOM미정의 → 제외
    row('261101-PR003', 'R101', '밀가루', 1, 'N/A'),
    row('261101-PR004', 'SF001', '르방', 1, 'SF_BOM미정의'),
    // 정제수만 LOT 이상 → 제외하지 않음 (재고 미관리 품목)
    row('261101-PR005', 'R101', '밀가루', 1, '20261001-R101-001'),
    row('261101-PR005', 'RM184', '정제수', 5, '재고부족'),
    // 실사 기초재고 LOT 는 정상 차감
    row('261101-PR006', 'R131', '요거트', 1, '기초재고-R131'),
    // 다른 날짜 행은 영향 없음
    row('261102-PR007', 'R101', '밀가루', 1, '재고부족', '2026-11-02'),
  ];
  const { verdictOf, lotKeyOf } = buildLotVerdict(rows, D);

  it('정상 제품은 제외하지 않는다', () => {
    expect(verdictOf(prod('PR001', '261101'))).toBeNull();
  });

  it('원료 재고부족이 하나라도 있으면 제외', () => {
    expect(verdictOf(prod('PR002', '261101'))).toBe('원료 재고부족/LOT 미지정');
  });

  it('N/A, SF_BOM미정의 도 제외', () => {
    expect(verdictOf(prod('PR003', '261101'))).toBe('원료 재고부족/LOT 미지정');
    expect(verdictOf(prod('PR004', '261101'))).toBe('원료 재고부족/LOT 미지정');
  });

  it('로트매칭 행이 없는 제품(BOM 없음)은 제외', () => {
    expect(verdictOf(prod('PD192', '261101'))).toBe('원료 LOT 차감 없음');
  });

  it('정제수 행의 LOT 표기는 판정에서 뺀다', () => {
    expect(verdictOf(prod('PR005', '261101'))).toBeNull();
  });

  it('기초재고 LOT 는 정상으로 본다', () => {
    expect(verdictOf(prod('PR006', '261101'))).toBeNull();
  });

  it('다른 날짜의 로트매칭은 보지 않는다', () => {
    expect(verdictOf(prod('PR007', '261101'))).toBe('원료 LOT 차감 없음');
  });

  it("제품 LOT 가 '날짜-제품코드' 형식이어도 같은 방식으로 찾는다", () => {
    expect(lotKeyOf(prod('PR001', '261101-PR001'))).toBe('261101-PR001');
    expect(verdictOf(prod('PR002', '261101-PR002'))).toBe('원료 재고부족/LOT 미지정');
  });
});

describe('시트 날짜 정규화', () => {
  it('엑셀 숫자·앞 따옴표·문자열을 YYYY-MM-DD 로 맞춘다', () => {
    expect(normSheetDate(46327)).toBe('2026-11-01');
    expect(normSheetDate("'2026-11-01")).toBe('2026-11-01');
    expect(normSheetDate('2026-11-01')).toBe('2026-11-01');
  });
});
