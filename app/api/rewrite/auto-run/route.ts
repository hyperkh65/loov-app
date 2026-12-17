/**
 * POST /api/rewrite/auto-run
 * 10분 크론: Notion 동기화 → pending 기사 최대 N개 리라이팅
 * Auth: Bearer CRON_SECRET
 */
import { PRIORITY_SOURCE_IDS } from '@/lib/rewrite-priority-sources';
import { publishSlotFree } from '@/lib/scheduler/blog-runner';
import { NextRequest, NextResponse } from 'next/server';

export const maxDuration = 300;

// 공개 도메인으로 자기 자신을 호출하면 hairpin NAT로 간헐적으로 Synology
// 에러 페이지(HTML)가 응답으로 와서 JSON 파싱이 실패하는 게 실사용 중 확인됨
// (다른 곳에서도 이미 겪은 문제 — /api/affiliate-engine/render 등). localhost는
// Next standalone server.js가 컨테이너 자체 IP에만 바인딩돼 있어 연결 거부됨
// (docker HOSTNAME env 이슈, docker run 재생성 전까진 안 고쳐짐) — 대신 도커
// 브리지 게이트웨이+게시된 포트(172.17.0.1:3100)로 우회하면 확실히 도달함(확인됨).
const BASE = 'http://172.17.0.1:3100';

async function authOk(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET || process.env.BOT_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) return true;
  try {
    const { createClient } = await import('@/lib/supabase-server');
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    return !!user;
  } catch { return false; }
}

function err(msg: string, status = 400) {
  return NextResponse.json({ ok: false, error: msg }, { status });
}

export async function POST(req: NextRequest) {
  if (!await authOk(req)) return err('인증 실패', 401);

  const body = await req.json().catch(() => ({}));
  const { max = 2, ai_model = 'qwen3', skip_sync = false } = body as {
    max?: number; ai_model?: string; skip_sync?: boolean;
  };

  const cronSecret = process.env.CRON_SECRET || process.env.BOT_SECRET || '';
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cronSecret}`,
  };

  // 1. Notion 동기화 + 소스 사이트 RSS 동기화
  let syncResult: { synced?: number; skipped?: number } = {};
  if (!skip_sync) {
    try {
      const syncRes = await fetch(`${BASE}/api/rewrite/sync`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      syncResult = await syncRes.json();
    } catch (e) {
      syncResult = { synced: 0, skipped: 0 };
      console.error('Notion sync 실패:', e);
    }

    try {
      await fetch(`${BASE}/api/rewrite/sync-sites`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) {
      console.error('사이트 RSS 동기화 실패:', e);
    }
  }

  // 2. 순서대로 리라이팅
  const results: Array<{ id: string; title: string; word_count: number } | { error: string }> = [];

  // 발행은 1시간에 1건뿐이라 이미 발행 대기(ready)가 쌓여 있으면 생성(=Ollama 토큰)을 건너뜀
  let readyBacklog = 0;
  let priorityPending = 0;
  try {
    const { createAdminClient } = await import('@/lib/supabase-server');
    const admin = createAdminClient();
    // 보관(오래된) 글은 적체로 세지 않음 — 옛 ready 1000여 편이 신선한 글 생성을 막던 문제 해결
    const { loadSourceNames, isStale, maxCutoffIso, sourceTier } = await import('@/lib/rewrite-freshness');
    const names = await loadSourceNames(admin, process.env.OWNER_USER_ID!);
    const { data: readyRows } = await admin
      .from('bossai_rewrite_articles').select('id, source_id, created_at').eq('status', 'ready').gte('created_at', maxCutoffIso());
    // 적체는 뉴스·이슈형(핵심 포함)만 센다 — 정부자료 ready가 수익 글(뉴스·이슈형) 생성을 막지 않게
    const freshReady = (readyRows || []).filter((r: { source_id: string | null; created_at: string }) => !isStale(r.created_at, names.get(r.source_id || '')) && sourceTier(r.source_id, names.get(r.source_id || '')) <= 1);
    readyBacklog = freshReady.length;
    // 다른 소스(aboda 정부자료 등) ready 적체 때문에 핵심 소스(yoosol/yoonfree) 리라이트까지 멈추던 버그 방지
    const [{ count: pc }, { count: pr }] = await Promise.all([
      admin.from('bossai_rewrite_articles').select('id', { count: 'exact', head: true })
        .eq('status', 'pending').in('source_id', [...PRIORITY_SOURCE_IDS]).gte('created_at', new Date(Date.now() - 3 * 86400000).toISOString()),
      admin.from('bossai_rewrite_articles').select('id', { count: 'exact', head: true })
        .eq('status', 'ready').in('source_id', [...PRIORITY_SOURCE_IDS]).gte('created_at', new Date(Date.now() - 3 * 86400000).toISOString()),
    ]);
    // 우선 소스도 발행 대기 3건 이상이면 더 만들지 않음(30분에 1건 발행이라 초과분은 토큰 낭비)
    priorityPending = (pr || 0) >= 3 ? 0 : (pc || 0);
  } catch { /* 조회 실패 시 그냥 진행 */ }

  for (let i = 0; i < (readyBacklog >= 3 ? Math.min(max, priorityPending) : max); i++) {
    try {
      const res = await fetch(`${BASE}/api/rewrite/process`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ai_model }),
        signal: AbortSignal.timeout(280_000),
      });
      const data = await res.json();

      if (data.processed === 0) break; // 더 이상 처리할 기사 없음
      if (data.ok && data.data) results.push(data.data);
      else results.push({ error: data.error || '알 수 없는 오류' });
    } catch (e) {
      results.push({ error: String(e) });
      break;
    }
  }

  // 3. 발행 대기열 처리 (호출당 최대 5건, 소스별 30분 간격은 publish-next가 자체 체크)
  let publishResult: unknown = null;
  try {
    // publish-next가 호출 1번에 최대 5건까지 순차 발행(각 건당 워드프레스+SNS
    // 여러 개+네이버카페+텀블러 등 실측 60~120초)하도록 바뀐 뒤로, 이 fetch의
    // 200초 제한이 먼저 끊겨버려 실제로는 서버가 백그라운드로 계속 발행을
    // 완료하고 있는데도 이쪽 로그에는 "타임아웃 실패"만 찍히는 게 실사용 중
    // 확인됨(원인은 방치, 결과는 안 놓침 — publish-next 응답을 못 받았을
    // 뿐 DB 업데이트는 이미 끝난 상태). publish-next 자체 시간예산(100초)
    // + 최악의 경우 진행 중이던 마지막 1건(~120초)을 합친 것보다 넉넉하게
    // 잡아서, 정상적으로 끝난 응답을 받아 로그에 실제 결과가 남게 함 — NAS
    // 크론 --max-time 550과 뒤 단계(6·7번, 각 280초 한도)를 고려해도 여유 있음.
    const res = await fetch(`${BASE}/api/rewrite/publish-next`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(260_000),
    });
    publishResult = await res.json();
  } catch (e) {
    publishResult = { ok: false, error: String(e) };
  }

  // 4. 고CPC 키워드 캐시 자동 재발굴 — pickKeywordForUser는 12시간 넘은 캐시를
  // 무시하고 구글트렌드로 폴백하므로(lib/scheduler/keyword-picker.ts), 그보다
  // 여유 있게 10시간마다 재발굴해서 공백이 안 생기게 함. 대시보드에서 사람이
  // 안 눌러도 이미 10분마다 도는 이 크론에 얹어서 실행하고, 응답은 기다리지
  // 않고 백그라운드로 흘려보냄(fire-and-forget) — 실패해도 리라이트/발행
  // 결과에는 영향 없음.
  try {
    const { createAdminClient } = await import('@/lib/supabase-server');
    const admin = createAdminClient();
    const { data: latest } = await admin
      .from('bossai_keyword_opportunities')
      .select('created_at')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    const staleMs = 10 * 60 * 60 * 1000;
    const isStale = !latest || Date.now() - new Date(latest.created_at).getTime() > staleMs;
    if (isStale) {
      fetch(`${BASE}/api/keyword/auto-discover`, {
        method: 'POST', headers, signal: AbortSignal.timeout(50_000),
      }).catch(() => {});
    }
  } catch { /* 캐시 신선도 체크 실패는 무시 — 부가 기능 */ }

  // 4-1. 금융 카테고리 황금키워드도 같은 방식으로 별도 재발굴(정부지원금/대출/
  // 보험 등 — 라이프스타일용 캐시와는 카테고리로 분리 저장됨)
  try {
    const { createAdminClient } = await import('@/lib/supabase-server');
    const admin = createAdminClient();
    const { data: latest } = await admin
      .from('bossai_keyword_opportunities')
      .select('created_at')
      .eq('category', 'finance')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    const staleMs = 10 * 60 * 60 * 1000;
    const isStale = !latest || Date.now() - new Date(latest.created_at).getTime() > staleMs;
    if (isStale) {
      fetch(`${BASE}/api/keyword/auto-discover?category=finance`, {
        method: 'POST', headers, signal: AbortSignal.timeout(50_000),
      }).catch(() => {});
    }
  } catch { /* 캐시 신선도 체크 실패는 무시 — 부가 기능 */ }

  // 5. wp-auto로 만든 사이트 중 가상호스트+DNS 수동연결이 끝나서 열린 것들을
  // 감지해 Search Console 자동등록 — fire-and-forget, 실패해도 본 크론에 영향 없음.
  fetch(`${BASE}/api/wp-auto/gsc-sync`, {
    method: 'POST', headers, signal: AbortSignal.timeout(50_000),
  }).catch(() => {});

  // 6. finance.2days.kr은 전체 소스가 공유하는 발행 슬롯(위 3번, 20분당 1건을
  // 30개 넘는 소스가 나눠 씀)과 무관하게 매 크론(20분)마다 무조건 새 글이
  // 나가야 해서 전용 슬롯으로 따로 처리
  let financeCycleResult: unknown = null;
  try {
    if (!await publishSlotFree('https://finance.2days.kr')) throw Object.assign(new Error('skip'), { skip: true });
    const res = await fetch(`${BASE}/api/rewrite/site-cycle`, {
      method: 'POST', headers,
      body: JSON.stringify({ site_url: 'https://finance.2days.kr' }),
      signal: AbortSignal.timeout(280_000),
    });
    financeCycleResult = await res.json();
  } catch (e) {
    financeCycleResult = (e as { skip?: boolean }).skip ? { ok: true, message: '발행 슬롯 대기(분산 발행) — 건너뜀' } : { ok: false, error: String(e) };
  }

  // 7. money.2days.kr — 뉴스 리라이팅과 별개로, 진짜 돈 되는(diamond/gold)
  // 키워드를 정면으로 노리는 오리지널 글 전용 사이클. 라우트 내부에서 4시간
  // 최소 간격을 자체 체크하니 매 크론 불러도 됨.
  const moneyCycleResult: Record<string, unknown> = {};
  // miracool.co.kr 툴 가이드는 3시간에 1번만(크론 20분 간격이라 정각대 첫 회차에만)
  const now = new Date();
  const sites = ['https://money.2days.kr', 'https://finance.2days.kr'];
  if (now.getHours() % 3 === 0 && now.getMinutes() < 20) sites.push('https://miracool.co.kr');
  for (const site_url of sites) {
    try {
      const res = await fetch(`${BASE}/api/rewrite/money-keyword-cycle`, {
        method: 'POST', headers,
        body: JSON.stringify({ ai_model, site_url }),
        signal: AbortSignal.timeout(280_000),
      });
      moneyCycleResult[site_url] = await res.json();
    } catch (e) {
      moneyCycleResult[site_url] = { ok: false, error: String(e) };
    }
  }

  // 8. blog.2days.kr 여행 특집(세계/국내 여행지·맛집) — 6시간에 1번, 이미지 생성이 길어 응답을 기다리지 않음
  if (now.getHours() % 6 === 4 && now.getMinutes() < 20) {
    fetch(`${BASE}/api/travel/feature-cycle`, { method: 'POST', headers }).catch(() => {});
  }

  return NextResponse.json({
    ok: true,
    sync: syncResult,
    processed: results.filter((r) => !('error' in r)).length,
    results,
    publish: publishResult,
    financeCycle: financeCycleResult,
    moneyCycle: moneyCycleResult,
  });
}
