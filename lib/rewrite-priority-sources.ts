// one.yoosol/yoonfree 우선순위(2026-09-24 재도입, 2026-10-01 process에도 적용 —
// 사용자 확정). publish-next(ready→발행)뿐 아니라 process(pending→ready)에서도
// 이 소스들에 대기 글이 있으면 항상 먼저 처리해서, 다른 19개 소스와의 공정
// 라운드로빈 때문에 이 소스만 계속 밀리는 문제(실사용 중 118건 적체 확인)를 막음.
export const PRIORITY_SOURCE_IDS = new Set([
  '1c036b9d-2a2b-449d-9b97-0a12c76dab6f', // one.yoosol
  '132c4df6-2a18-4693-8799-342893aa1469', // yoonfree
  '80affbc7-2915-4840-a096-ab83e13963a2', // mbcdy(유니워니) — one.yoosol 원본이 12/10 이후 멈춰서 대체 연예·이슈 소스(2026-12-18 사용자 확정)
  // infolife.infowid.com(627b59b2…)은 2026-10-03에 우선으로 넣었으나 투데이즈 조회의 0.9%뿐이고 하루 수십 건씩 우선 슬롯을 차지해 2026-12-18에 우선에서 뺌(소스는 계속 활성)
]);
