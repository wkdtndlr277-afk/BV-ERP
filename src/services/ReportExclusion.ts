/**
 * 생산일보 출력용: 원료 LOT 차감이 안 된 제품 LOT 판별 (v3.12.2)
 *
 * 로트매칭 시트(원료 LOT 차감 결과)를 보고, 아래에 해당하는 제품은 생산일보에서 제외한다.
 *  ① 로트매칭에 원료 행이 하나도 없는 제품 (BOM 없음 등 — 차감 자체가 안 됨)
 *  ② 원료 LOT 칸이 '재고부족' / 'N/A' / 'SF_BOM미정의' 인 행이 하나라도 있는 제품 (일부 원료 차감 실패)
 * 정제수는 재고 미관리 품목이라 판정에서 뺀다.
 */

// ★★★ v3.12.2: 원료 LOT 차감이 안 된 제품 LOT 판별 (생산일보 출력에서 제외) ★★★
// 제외 대상: ① 로트매칭에 원료 행이 하나도 없는 제품(BOM 없음 등) ② 원료 LOT 칸이 재고부족 / N/A / SF_BOM미정의 인 행이 하나라도 있는 제품
// (정제수는 재고 미관리 품목이라 판정에서 뺀다)
export const UNDEDUCTED_LOT_RE = /^(N\/A|재고부족|SF_BOM미정의)/;

export function normSheetDate(v: any): string {
  let d: any = v;
  if (typeof d === 'number' || /^\d+$/.test(String(d ?? ''))) {
    d = new Date((parseInt(String(d)) - 25569) * 86400 * 1000).toISOString().split('T')[0];
  } else if (typeof d === 'string') {
    d = d.replace(/^'/, '');
  }
  return String(d ?? '');
}

/** lotMatchingRows: 로트매칭 A2:G 전체. 반환 verdictOf(생산행) → null(정상) | 제외 사유 */
export function buildLotVerdict(lotMatchingRows: any[][], date: string) {
  const byLot = new Map<string, { n: number; bad: number }>();
  for (const row of lotMatchingRows) {
    if (normSheetDate(row[0]) !== date) continue;
    const lot = String(row[1] ?? '');
    const e = byLot.get(lot) || { n: 0, bad: 0 };
    e.n++;
    const isWater = String(row[3] || '').includes('정제수');
    if (!isWater && UNDEDUCTED_LOT_RE.test(String(row[5] ?? '').trim())) e.bad++;
    byLot.set(lot, e);
  }
  // 로트매칭 B열은 'LOT-제품코드' 형식(v3.6.10~)과 예전 형식을 모두 지원
  const lotKeyOf = (prod: any): string | null => {
    const lotStr = String(prod.lot_number || '');
    const full = lotStr.includes('-') ? lotStr : `${lotStr}-${prod.product_code}`;
    return byLot.has(full) ? full : (byLot.has(lotStr) ? lotStr : null);
  };
  const verdictOf = (prod: any): string | null => {
    const k = lotKeyOf(prod);
    if (!k) return '원료 LOT 차감 없음';
    const e = byLot.get(k)!;
    if (e.n === 0) return '원료 LOT 차감 없음';
    if (e.bad > 0) return '원료 재고부족/LOT 미지정';
    return null;
  };
  return { verdictOf, lotKeyOf };
}

