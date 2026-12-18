/**
 * POST /api/rewrite/publish-next
 * "ready" 상태 기사를 SNS 계정 그룹(@2dayskr/@2dayskr_korea/@aboda_miracool)
 * 라운드로빈으로 골라 설정된 WordPress 사이트 + 연결된 SNS 전체에 발행
 * (2026-09-23, 사용자 확정 — 예전엔 소스별 로테이션이라 같은 계정으로 나가는
 * 소스끼리 서로 순서를 다퉈서 결국 한 계정만 자주 발행되던 문제가 있었음).
 * 그룹 하나가 한 번에 몰아서 쏟아지지 않도록 그룹별 발행 간격은 30분으로
 * 제한(2026-09-23: one.yoosol 적체 대응으로 10분까지 줄였다가 Supabase Disk IO
 * 예산 고갈 → 20분으로 되돌림 → 2026-09-24: hy64 NAS 자체 디스크 I/O 포화까지
 * 겹쳐서 원래 기본값인 30분으로 복귀, 사용자 확정).
 * 호출 한 번에 여러 건을 순서대로 처리해서 크론 1틱당 1건만 나가던 처리량
 * 한계는 그대로 유지 — translateAndCrossPost를 fire-and-forget으로 바꾼 뒤로
 * (2026-09-24) 기사 1건당 소요시간이 줄어서 처리 건수/시간예산을 소폭 상향.
 * 그룹 안에서는 one.yoosol/yoonfree를 우선 처리(2026-09-24 재도입, 사용자 확정).
 * Auth: Bearer CRON_SECRET
 */
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient, createClient } from '@/lib/supabase-server';
import { publishRewrittenArticle, getSnsAccountRouting } from '@/lib/rewrite-publish';
import { PRIORITY_SOURCE_IDS } from '@/lib/rewrite-priority-sources';
import { isStale, loadSourceNames, maxCutoffIso, sourceTier } from '@/lib/rewrite-freshness';
import { SLOT_WAIT_ERROR } from '@/lib/scheduler/blog-runner';

export const maxDuration = 200; // self-hosted라 실제 강제는 안 되지만 auto-run의 fetch 타임아웃과 맞춤

// 2026-10-04 사용자 확정: 그룹별 발행 간격 2~3시간 랜덤(메타 스팸 판정 회피) → 2026-12-18에 약 1시간으로 변경. 마지막 발행 시각으로 간격을 정해 무상태로 랜덤화.
// 크론이 30분 단위로 돌아 실제 간격은 30분 단위로 올림됨.
function publishIntervalMs(lastAt: string | undefined): number {
  if (!lastAt) return 0;
  const h = [...lastAt].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7);
  // 2026-12-18 사용자 요청: 발행 간격을 1시간으로 좁힘(이전 110~170분). 45~60분 + 크론이 30분 단위라 실제로는 약 1시간.
  return (45 + (h % 16)) * 60 * 1000;
}
const MAX_PUBLISHES_PER_CALL = 8;
// 기사 1건 발행(워드프레스+SNS 여러 개+네이버카페+텀블러 등 순차 호출)이 실측
// 60~90초까지 걸리는 걸 확인함(과거 maxDuration을 60→300으로 올린 이력, d14d305).
// 이 체크는 "다음 건을 시작하기 전"에만 걸리고 진행 중인 발행을 끊지는 못하므로,
// 남은 예산 + 발행 1건 최악 소요시간(~90초)의 합이 auto-run의 260s abort보다
// 작아야 안전함(2026-09-24: translateAndCrossPost가 더 이상 이 시간에 안 끼어들어서
// 예전보다 여유가 생겨 100초→150초로 상향 — 밀린 백로그를 hy64에 무리 안 가게
// 조금씩 더 빨리 줄이려는 목적, 사용자 확정).
const TIME_BUDGET_MS = 150_000;

// one.yoosol/yoonfree 우선순위 재도입(2026-09-24, 사용자 확정) — 한 번 폐지했던
// 이유는 그룹 안 다른 소스(GeekNews·파이낸셜뉴스 등) 354건이 영원히 밀리는
// 문제 때문이었는데, 그 원인이던 오래된 백로그를 정리했으니 다시 켬. 그룹
// 안에서 이 두 소스가 준비돼 있으면 항상 먼저, 그다음 오래 기다린 순.
// (lib/rewrite-priority-sources.ts로 이동, process/route.ts와 공유)

async function authOk(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET || process.env.BOT_SECRET;
  if (secret && req.headers.get('authorization') === `Bearer ${secret}`) return true;
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    return !!user;
  } catch { return false; }
}

function err(msg: string, status = 400) {
  return NextResponse.json({ ok: false, error: msg }, { status });
}

type ArticleRow = {
  id: string; source_id: string | null;
  rewritten_title: string; rewritten_content: string; rewritten_meta: string | null;
  representative_image_url: string | null;
};

async function publishArticle(supabase: ReturnType<typeof createAdminClient>, ownerId: string, article: ArticleRow) {
  try {
    const result = await publishRewrittenArticle(
      {
        title: article.rewritten_title,
        content: article.rewritten_content,
        representative_image_url: article.representative_image_url,
        meta: article.rewritten_meta,
      },
      ownerId,
      article.source_id,
    );

    // 워드프레스 발행이 (예외 없이) 조용히 빈 링크로 끝나면 예전엔 'ready'로 되돌려서
    // 다음 크론 때 또 뽑혀 SNS에 또 발행되는(그때도 워드프레스는 또 실패) 무한
    // 반복이 실사용 중 확인됨 — SNS는 이미 이번 시도에서 나갔으니 'failed'로
    // 끝내서 더 이상 재시도되지 않게 함.
    const status = result.wordpressUrl ? 'published' : 'failed';
    await supabase
      .from('bossai_rewrite_articles')
      .update({
        status,
        published_urls: { wordpress: result.wordpressUrl, sns: result.sns, naver_cafe: result.naverCafe, tumblr: result.tumblr, pinterest: result.pinterest, linkedin: result.linkedin, wordpress_com: result.wordpressCom, github_pages: result.githubPages },
        published_at: result.wordpressUrl ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', article.id);

    return { ok: true, published: !!result.wordpressUrl, data: { id: article.id, title: article.rewritten_title, ...result } };
  } catch (e) {
    // 분산 발행 슬롯 대기는 실패가 아님 — ready 그대로 두고 다음 크론에 재시도
    if (String(e).includes(SLOT_WAIT_ERROR)) return { ok: true, published: false, slotWait: true, data: { id: article.id } };
    // 예외가 나도 status를 안 건드리면 'ready'인 채로 남아 위와 똑같은 무한
    // 재시도 루프에 빠짐 — 여기도 'failed'로 종결.
    await supabase
      .from('bossai_rewrite_articles')
      .update({ status: 'failed', error_message: String(e).slice(0, 300), published_urls: { publish_error: String(e).slice(0, 300) }, updated_at: new Date().toISOString() })
      .eq('id', article.id);
    return { ok: false, error: String(e), data: { id: article.id, title: article.rewritten_title } };
  }
}

// 소스 단위 로테이션 대신 "계정 그룹" 단위로 로테이션(사용자 확정) — 소스별로
// 돌리면 같은 계정으로 나가는 소스끼리 서로 순서를 다퉈서 결국 그 계정 하나만
// 자주 발행되고 다른 계정은 밀리는 문제가 있음. @2dayskr / @2dayskr_korea /
// @aboda_miracool 세 그룹이 매번 공평하게 한 번씩 자기 차례를 받도록 함 —
// 그룹 안에서 여러 소스가 준비돼 있으면 우선순위 소스(one.yoosol/yoonfree)
// 먼저, 그다음 가장 오래 기다린 소스.
const accountGroupCache = new Map<string, string>();
async function accountGroupForSource(sourceId: string | null): Promise<string> {
  const key = sourceId ?? 'null';
  const cached = accountGroupCache.get(key);
  if (cached) return cached;
  const accounts = await getSnsAccountRouting(sourceId);
  const group = accounts[0] || '@2dayskr';
  accountGroupCache.set(key, group);
  return group;
}

async function pickNextArticle(supabase: ReturnType<typeof createAdminClient>, ownerId: string, skipGroups: Set<string> = new Set()): Promise<ArticleRow | { waitMinutes: number } | null> {
  // 신선도: 뉴스형 3일 / 정부자료 14일이 지난 ready는 발행 대상에서 제외(삭제하지 않고 보관). 조회도 14일 안으로 좁혀 1000행 제한을 피함.
  const srcNames = await loadSourceNames(supabase, ownerId);
  const { data: readyAll } = await supabase
    .from('bossai_rewrite_articles')
    .select('id, source_id, created_at')
    .eq('user_id', ownerId)
    .eq('status', 'ready')
    .gte('created_at', maxCutoffIso())
    .order('created_at', { ascending: false });
  const readyArticles = (readyAll || []).filter((a) => !isStale(a.created_at, srcNames.get(a.source_id || '')));

  if (!readyArticles.length) return null;

  // 최근 발행된 글들로 그룹별 "마지막 발행 시각"을 근사 — 그룹 자체가 컬럼이
  // 아니라 소스→그룹 매핑을 거쳐야 해서 SQL로 바로 집계가 안 됨. 그룹이 3개뿐이고
  // 발행 빈도가 높아서 최근 60건이면 세 그룹 모두 충분히 포함됨.
  const { data: recentPublished } = await supabase
    .from('bossai_rewrite_articles')
    .select('source_id, published_at')
    .eq('user_id', ownerId)
    .eq('status', 'published')
    .order('published_at', { ascending: false })
    .limit(60);

  const readyWithGroup = await Promise.all(
    readyArticles.map(async (a) => ({ ...a, group: await accountGroupForSource(a.source_id) }))
  );
  const lastPublishedAtByGroup = new Map<string, string>();
  const lastPublishedAtBySource = new Map<string, string>();
  for (const p of recentPublished || []) {
    if (p.source_id && p.published_at && !lastPublishedAtBySource.has(p.source_id)) lastPublishedAtBySource.set(p.source_id, p.published_at);
    const group = await accountGroupForSource(p.source_id);
    if (!lastPublishedAtByGroup.has(group) && p.published_at) lastPublishedAtByGroup.set(group, p.published_at);
  }

  const groupKeys = [...new Set(readyWithGroup.map((a) => a.group))].filter((g) => !skipGroups.has(g));
  if (!groupKeys.length) return null;
  const candidates = groupKeys.map((group) => {
    const lastAt = lastPublishedAtByGroup.get(group);
    const sinceLast = lastAt ? Date.now() - new Date(lastAt).getTime() : Infinity;
    return { group, lastServedAt: lastAt || '0000-01-01', waitMs: Math.max(0, publishIntervalMs(lastAt) - sinceLast) };
  });

  // 2days.kr 그룹(@2dayskr — yoosol/yoonfree/infolife 핵심 소스)을 항상 먼저(사용자 확정 2026-10-03)
  const ready = candidates.filter((c) => c.waitMs === 0).sort((a, b) =>
    (a.group === '@2dayskr' ? 0 : 1) - (b.group === '@2dayskr' ? 0 : 1) || (a.lastServedAt < b.lastServedAt ? -1 : 1));
  if (!ready.length) {
    const soonest = candidates.sort((a, b) => a.waitMs - b.waitMs)[0];
    return { waitMinutes: Math.ceil(soonest.waitMs / 60000) };
  }

  const chosenGroup = ready[0].group;
  const inGroup = readyWithGroup.filter((a) => a.group === chosenGroup)
    .sort((a, b) => {
      // 핵심 소스 → 연예·이슈 소스 → 정부 자료 순(수익 글이 슬롯을 먼저 받음)
      const ta = sourceTier(a.source_id, srcNames.get(a.source_id || ''));
      const tb = sourceTier(b.source_id, srcNames.get(b.source_id || ''));
      if (ta !== tb) return ta - tb;
      // 같은 그룹 안에선 소스별 돌아가며(infolife 적체가 yoosol/yoonfree를 밀어내지 않게)
      const la = lastPublishedAtBySource.get(a.source_id || '') || '0';
      const lb = lastPublishedAtBySource.get(b.source_id || '') || '0';
      if (la !== lb) return la < lb ? -1 : 1;
      return a.created_at < b.created_at ? 1 : -1; // 최신 글부터
    });
  const chosenId = inGroup[0].id;

  const { data } = await supabase
    .from('bossai_rewrite_articles')
    .select('id, source_id, rewritten_title, rewritten_content, rewritten_meta, representative_image_url')
    .eq('id', chosenId)
    .single();
  return data;
}

export async function POST(req: NextRequest) {
  if (!await authOk(req)) return err('인증 실패', 401);

  const ownerId = process.env.OWNER_USER_ID!;
  const supabase = await createAdminClient();

  const body = await req.json().catch(() => ({}));
  const { article_id } = body as { article_id?: string };

  if (article_id) {
    const { data: article } = await supabase
      .from('bossai_rewrite_articles')
      .select('id, source_id, rewritten_title, rewritten_content, rewritten_meta, representative_image_url')
      .eq('user_id', ownerId)
      .eq('status', 'ready')
      .eq('id', article_id)
      .single();
    if (!article) return NextResponse.json({ ok: true, published: false, reason: '발행 대기 중인 기사 없음' });
    const result = await publishArticle(supabase, ownerId, article);
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  }

  // 크론이 20분 간격으로만 도는데 소스가 19개라, 호출당 1건씩만 처리하면
  // 산술적으로 못 따라가는 게 실측 확인됨(경향신문 72시간·one.yoosol 2.5일
  // 지연) — 시간 예산/최대 건수 안에서 지금 당장 발행 가능한 소스를 있는
  // 대로 이어서 처리.
  const startedAt = Date.now();
  const results: Array<Record<string, unknown>> = [];
  let lastNoWork: { ok: true; published: false; reason: string } | null = null;
  const slotBusyGroups = new Set<string>();

  for (let i = 0; i < MAX_PUBLISHES_PER_CALL; i++) {
    if (Date.now() - startedAt > TIME_BUDGET_MS) break;

    const picked = await pickNextArticle(supabase, ownerId, slotBusyGroups);
    if (!picked) { lastNoWork = { ok: true, published: false, reason: '발행 대기 중인 기사 없음' }; break; }
    if ('waitMinutes' in picked) {
      lastNoWork = { ok: true, published: false, reason: `발행 간격 대기 중 — ${picked.waitMinutes}분 후 재시도` };
      break;
    }

    const result = await publishArticle(supabase, ownerId, picked);
    // 이 그룹 사이트가 슬롯 대기면 끝내지 말고 다른 그룹 시도(예전엔 aboda가 막히면 2days.kr까지 같이 굶었음)
    if ('slotWait' in result) { slotBusyGroups.add(await accountGroupForSource(picked.source_id)); lastNoWork = { ok: true, published: false, reason: '발행 슬롯 대기(분산 발행)' }; continue; }
    results.push(result);
  }

  if (!results.length) return NextResponse.json(lastNoWork || { ok: true, published: false, reason: '발행 대기 중인 기사 없음' });

  const publishedCount = results.filter((r) => r.ok && (r as { published?: boolean }).published).length;
  return NextResponse.json({ ok: true, published: publishedCount > 0, publishedCount, attempted: results.length, results });
}
