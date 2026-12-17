// 리라이팅 신선도 정책 (2026-12-17 사용자 확정)
// - 뉴스·이슈형 소스는 만든 지 3일, 정부·기관 자료는 14일이 지나면 "보관" — 발행·생성 대상에서만 빼고 DB 글은 지우지 않는다.
// - 발행은 최신 글부터. 연예·이슈 소스(수익 글)가 정부 자료보다 먼저 슬롯을 받는다.
import { PRIORITY_SOURCE_IDS } from '@/lib/rewrite-priority-sources';

const NEWS_RE = /인포데믹|yellow|yoosol|yoonfree|infolife|mbcdy/i;
export const STALE_DAYS_NEWS = 3;
export const STALE_DAYS_OTHER = 14;
export const isNewsSource = (name?: string | null) => NEWS_RE.test(name || '');
export const staleDays = (name?: string | null) => (isNewsSource(name) ? STALE_DAYS_NEWS : STALE_DAYS_OTHER);
export const staleCutoffIso = (name?: string | null) => new Date(Date.now() - staleDays(name) * 86400000).toISOString();
export const isStale = (createdAt: string, name?: string | null) => createdAt < staleCutoffIso(name);
// 가장 느슨한 기준(14일) — DB 조회 범위를 좁혀서 행 수 제한(1000개)에 걸리지 않게 함
export const maxCutoffIso = () => staleCutoffIso(null);
// 0: 핵심(yoosol/yoonfree/infolife) · 1: 연예·이슈 · 2: 그 외(정부 자료 등)
export const sourceTier = (sourceId: string | null, name?: string | null) =>
  PRIORITY_SOURCE_IDS.has(sourceId || '') ? 0 : isNewsSource(name) ? 1 : 2;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = { from: (t: string) => any };
export async function loadSourceNames(supabase: Admin, ownerId: string): Promise<Map<string, string>> {
  const { data } = await supabase.from('bossai_rewrite_sources').select('id, name').eq('user_id', ownerId);
  return new Map(((data || []) as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]));
}
