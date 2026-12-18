/**
 * POST /api/rewrite/process
 * 리라이팅 처리: pending 기사 1개를 AI로 리라이팅
 * Auth: Bearer CRON_SECRET
 * Body: { article_id?: string, ai_model?: string }
 *   - article_id 없으면 oldest pending 자동 선택
 *
 * 프롬프트/파싱은 "블로그 자동화"(generateBlogContent)와 동일한 검증된
 * 파이프라인(buildBlogPrompt + parseAiOutput)을 재사용한다 — 원래 이 라우트만
 * 쓰던 별도의 인라인 HTML 프롬프트는 출력 토큰이 훨씬 많아 자주 중간에
 * 끊기거나(본문 누락) 시간이 오래 걸렸음.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createAdminClient, createClient } from '@/lib/supabase-server';
import { generateText, getLastProvider } from '@/lib/auto-blog-ai';
import { LOOV_REWRITE_STYLE } from '@/lib/rewrite-style';
import { cleanWatermarks } from '@/lib/ai-watermark';
import { sanitizeInvisible, assertPublishableHtml, findRewriteProblem, repairRewriteHtml, repairRewriteTitle } from '@/lib/html-gate';
import { rehostImages, searchInlineImages, searchNaver, buildBlogPrompt, parseAiOutput, insertRepresentativeImageIntoContent, insertImagesIntoContent } from '@/lib/blog-content-generator';
import { generateAndUploadThumbnail } from '@/lib/auto-blog-thumbnail';
import { scrapeArticleFull } from '@/lib/rewrite-site-scraper';
import { PRIORITY_SOURCE_IDS } from '@/lib/rewrite-priority-sources';

const INFOLIFE_SOURCE_ID = '627b59b2-01f5-4537-ab7d-4f4a2c401573';

export const maxDuration = 300;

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

// 돈 되는 키워드 발굴 목적에 맞게, 같은 소스 내에서는 오래된 순서보다 이런
// 단어가 제목에 들어간 글(지원금/신청 대상/가격 변동/할인·혜택 등 수익성
// 높은 이슈)을 먼저 처리 — 소스 간 공정성(라운드로빈)은 그대로 유지하고,
// 한 소스 안에서 "어떤 글부터"만 우선순위를 매김
const MONEY_KEYWORDS = [
  '지원금', '신청', '대상', '환급', '가격', '출시', '할인', '보조금', '대출',
  '청약', '보험', '비교', '추천', '후기', '리콜', '변경', '무료', '혜택',
];
function moneyScore(title: string): number {
  let score = 0;
  for (const kw of MONEY_KEYWORDS) if (title.includes(kw)) score++;
  return score;
}

const REWRITE_MODEL = 'deepseek-v4.1-flash';
const REWRITE_RETRY_MODEL = 'gemma4:31b'; // 첫 결과가 품질 검사에서 걸리면 이 모델로 한 번 더 씀

export async function POST(req: NextRequest) {
  if (!await authOk(req)) return err('인증 실패', 401);

  const body = await req.json().catch(() => ({}));
  const { article_id, ai_model: reqModel } = body as { article_id?: string; ai_model?: string };
  // 'qwen3'는 올라마에서 내려간 모델의 옛 이름표 — 한국어 실험(2026-12-19, 외국어 혼입 0·가장 길고 자연스러움·34~51초)으로 deepseek-v4.1-flash로 대체
  const ai_model = !reqModel || reqModel === 'qwen3' ? REWRITE_MODEL : reqModel;
  const ownerId = process.env.OWNER_USER_ID!;

  const supabase = await createAdminClient();

  // maxDuration(300s)을 넘겨 함수가 강제 종료되면 catch 블록까지 못 가고
  // 'rewriting' 상태에서 영영 멈추는 문제가 실사용 중 확인됨(위즈데이터센터
  // 소스에서 최대 3일 이상 방치된 사례 다수) — 10분 이상 rewriting인 건 죽은
  // 시도로 보고 pending으로 되돌려 다음 라운드에 재시도되게 함
  const staleThreshold = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await supabase
    .from('bossai_rewrite_articles')
    .update({ status: 'pending', updated_at: new Date().toISOString() })
    .eq('status', 'rewriting')
    .lt('updated_at', staleThreshold);

  // 처리할 기사 선택
  type ArticleRow = {
    id: string; title: string; original_content: string;
    source_id: string | null; source_url: string | null; representative_image_url: string | null; image_urls: string[] | null;
  };
  const SELECT_COLS = 'id, title, original_content, source_id, source_url, representative_image_url, image_urls';
  let article: ArticleRow | null = null;

  if (article_id) {
    const { data } = await supabase
      .from('bossai_rewrite_articles')
      .select(SELECT_COLS)
      .eq('id', article_id)
      .eq('user_id', ownerId)
      .single();
    article = data;
  } else {
    // 전체 통틀어 가장 오래된 pending 하나만 뽑으면, 백로그가 큰 소스(예:
    // 수십 개씩 쌓인 소스)가 큐를 계속 독점해서 다른 소스의 새 글이 몇 시간이고
    // 뒤로 밀리는 문제가 실사용 중 확인됨 — 소스별로 "가장 최근에 처리된 시각"이
    // 오래된(=한동안 순서를 못 받은) 소스부터 우선 배정하는 라운드로빈으로 변경
    // 신선도: 오래된 pending(뉴스형 3일/정부자료 14일 초과)은 건너뜀(삭제 안 함). 조회도 14일 안으로 좁혀 1000행 제한 때문에 최신 글이 안 보이던 문제를 막음.
    const { loadSourceNames, isStale, maxCutoffIso, staleCutoffIso } = await import('@/lib/rewrite-freshness');
    const srcNames = await loadSourceNames(supabase, ownerId);
    // 비용 절감: 발행 대기(ready, 3일 이내)가 충분히 쌓였으면 새로 쓰지 않음(올라마 유료 크레딧 낭비 방지)
    const { count: readyFresh } = await supabase
      .from('bossai_rewrite_articles')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', ownerId)
      .eq('status', 'ready')
      .gte('created_at', staleCutoffIso('인포데믹'));
    if ((readyFresh || 0) >= 60) {
      return NextResponse.json({ ok: true, message: `발행 대기 ${readyFresh}건 — 생성 보류`, processed: 0 });
    }
    const { data: pendingAll } = await supabase
      .from('bossai_rewrite_articles')
      .select('source_id, created_at')
      .eq('user_id', ownerId)
      .eq('status', 'pending')
      .gte('created_at', maxCutoffIso())
      .order('created_at', { ascending: true });
    const pendingBySource = (pendingAll || []).filter((r: { source_id: string | null; created_at: string }) => !isStale(r.created_at, srcNames.get(r.source_id || '')));

    if (pendingBySource?.length) {
      const oldestPendingBySource = new Map<string, string>(); // source_id(또는 'null') -> article created_at(최고참)
      for (const row of pendingBySource) {
        const key = row.source_id ?? 'null';
        if (!oldestPendingBySource.has(key)) oldestPendingBySource.set(key, row.created_at);
      }

      // one.yoosol/yoonfree(PRIORITY_SOURCE_IDS)는 다른 소스와 공정 라운드로빈을
      // 돌리면 소스 수(19개+)에 밀려 적체가 수백 건까지 쌓이는 게 실사용 중
      // 확인됨(2026-10-01, 사용자 확정) — 대기 글이 있으면 항상 이 소스부터.
      const pendingKeys = [...oldestPendingBySource.keys()];
      const priorityPendingKeys = pendingKeys.filter((k) => PRIORITY_SOURCE_IDS.has(k));
      const candidateKeys = priorityPendingKeys.length ? priorityPendingKeys : pendingKeys;

      let bestSourceKey = 'null';
      let bestLastServedAt = '9999-12-31'; // 이 소스가 최근에 처리된 적이 있는지 — 없으면 최우선(가장 옛날 취급)
      for (const sourceKey of candidateKeys) {
        let lastServedAt = '0000-01-01';
        if (sourceKey !== 'null') {
          const { data: lastServed } = await supabase
            .from('bossai_rewrite_articles')
            .select('updated_at')
            .eq('user_id', ownerId)
            .eq('source_id', sourceKey)
            .neq('status', 'pending')
            .order('updated_at', { ascending: false })
            .limit(1)
            .single();
          lastServedAt = lastServed?.updated_at || '0000-01-01';
        }
        if (lastServedAt < bestLastServedAt) {
          bestLastServedAt = lastServedAt;
          bestSourceKey = sourceKey;
        }
      }

      // 오래된 순으로 최대 15개만 후보로 뽑아서, 그 안에서 돈 되는
      // 키워드 점수가 가장 높은 글을 우선 처리(동점이면 더 오래된 글)
      let query = supabase
        .from('bossai_rewrite_articles')
        .select(SELECT_COLS)
        .eq('user_id', ownerId)
        .eq('status', 'pending')
        .gte('created_at', staleCutoffIso(bestSourceKey === 'null' ? null : srcNames.get(bestSourceKey)))
        .order('created_at', { ascending: false }) // 최신 글부터
        .limit(15);
      query = bestSourceKey === 'null' ? query.is('source_id', null) : query.eq('source_id', bestSourceKey);
      const { data: candidates } = await query;
      if (candidates?.length) {
        article = candidates.reduce((best, cur) =>
          moneyScore(cur.title) > moneyScore(best.title) ? cur : best
        );
      }
    }
  }

  if (!article) {
    return NextResponse.json({ ok: true, message: '처리할 기사 없음', processed: 0 });
  }

  // 상태를 rewriting으로 변경
  await supabase
    .from('bossai_rewrite_articles')
    .update({ status: 'rewriting', updated_at: new Date().toISOString() })
    .eq('id', article.id);

  try {
    // 다른 뉴스/블로그도 곁들여 맥락 보강 (블로그 자동화와 동일)
    const [news, blogs] = await Promise.all([
      searchNaver('news', article.title),
      searchNaver('blog', article.title),
    ]);

    const prompt = buildBlogPrompt(article.title, news, blogs, {
      title: article.title,
      content: article.original_content,
    }) + '\n' + LOOV_REWRITE_STYLE;

    // 생성 → 품질 검사(중국어·일본어 문장부호, 한자·가나, 영어 단어 혼입) → 걸리면 다른 모델로 1회 재작성.
    // 두 번째도 걸리면 글을 버리지 않는다(발행률 유지, 사용자 요청 2026-12-19): 두 결과 중 문제가 적은 쪽을 골라
    // 문제가 든 문장만 지우고 그대로 발행한다. 파싱 실패·본문이 너무 짧아진 경우에만 실패 처리.
    const startedAt = Date.now();
    type Cand = { title: string; meta: string | null | undefined; content: string; problem: string | null; score: number; model: string };
    const cands: Cand[] = [];
    let usedModel = '', lastProblem: string | null = null, clean: Cand | null = null;
    for (const model of [ai_model, REWRITE_RETRY_MODEL]) {
      if (usedModel && Date.now() - startedAt > 150_000) break; // maxDuration(300초) 안에서 재시도 여유가 없으면 중단
      const raw = await generateText(prompt, model, undefined, undefined, undefined, undefined, { ollamaOnly: true });
      const cleaned = sanitizeInvisible(cleanWatermarks(raw));
      const parsed = parseAiOutput(cleaned);
      usedModel = getLastProvider() || model;
      if (!parsed.title || !parsed.content) { lastProblem = 'AI 출력 파싱 실패 (제목/본문 없음) — 모델 응답이 중간에 끊겼을 수 있음'; continue; }
      const problem = findRewriteProblem(parsed.title + ' ' + parsed.content);
      const c: Cand = { title: parsed.title, meta: parsed.meta_description, content: parsed.content, problem, model: usedModel,
        score: problem ? repairRewriteHtml(parsed.content).removed + 1 : 0 };
      lastProblem = problem;
      if (!problem) { clean = c; break; }
      cands.push(c);
    }
    let title = '', meta: string | null | undefined, rawContent = '';
    if (clean) { title = clean.title; meta = clean.meta; rawContent = clean.content; usedModel = clean.model; }
    else if (cands.length) {
      const best = cands.sort((a, b) => a.score - b.score)[0];
      const fixed = repairRewriteHtml(best.content);
      const fixedTitle = repairRewriteTitle(best.title);
      if (fixed.html.replace(/<[^>]*>/g, '').length >= 1500 && fixedTitle.length >= 8) {
        title = fixedTitle; meta = best.meta ? repairRewriteTitle(best.meta) : best.meta; rawContent = fixed.html; usedModel = best.model + ` (문장 ${fixed.removed}개 정리)`;
      } else {
        lastProblem = `${best.problem} — 정리 후 본문이 너무 짧음`;
      }
    }
    if (!title || !rawContent) throw new Error(`리라이트 품질 검사 실패(${usedModel}): ${lastProblem}`);

    // 소스에 따라 스크랩 이미지 대신 항상 자체 썸네일을 생성 (예: 실제 사진이
    // 아니라 사이트 자체의 범용 미리보기 템플릿 배너를 대표이미지로 쓰는 소스)
    let useOwnThumbnail = false;
    if (article.source_id) {
      const { data: source } = await supabase
        .from('bossai_rewrite_sources')
        .select('use_generated_thumbnail')
        .eq('id', article.source_id)
        .single();
      useOwnThumbnail = !!source?.use_generated_thumbnail;
    }

    // 이미지 규칙(2days.kr 자동발행, 사용자 확정 2026-10-03):
    //  - 원문에 대표+본문 사진이 다 있으면: 대표는 원문 대표사진을 배경으로 대표이미지툴에 넣어 제작, 본문 사진은 가져와 재호스팅
    //  - 한쪽만 있으면: 있는 사진을 배경으로 대표이미지만 제작(본문 사진 임의 삽입 금지)
    //  - 둘 다 없으면: 네이버 이미지 검색 1장 → 없으면 AI 이미지를 배경으로 제작 (infolife는 AI만)
    // 우선순위(사용자 확정 2026-10-04): 원문 본문 이미지 → 네이버 이미지 검색 → AI 생성. 자체 블로그 원문(yoosol 등)의 사진도 그대로 쓴다.
    // infodemic.kr(남의 인물정보 블로그)은 원문·검색 사진(인물 사진 저작권/초상권)을 쓰지 않고 AI 배경만 사용(사용자 확정 2026-10-18)
    const plainBgOnly = article.source_id === INFOLIFE_SOURCE_ID || !!article.source_url?.includes('infodemic.kr');
    const needScrape = !plainBgOnly && !!article.source_url;
    const scraped = needScrape ? await scrapeArticleFull(article.source_url as string).catch(() => null) : null;
    const srcRep: string | null = plainBgOnly || useOwnThumbnail ? null : (article.representative_image_url || scraped?.images[0] || null);
    const srcBody: string[] = plainBgOnly ? [] : (scraped?.bodyImages || []);

    let content: string = rawContent;
    let bgUrl: string | undefined;
    if (srcRep && srcBody.length) {
      const inlineImages = await rehostImages(srcBody);
      if (inlineImages.length) content = insertImagesIntoContent(content, inlineImages, title);
      bgUrl = srcRep;
    } else {
      bgUrl = srcRep || srcBody[0];
    }
    if (!bgUrl) {
      bgUrl = (await searchInlineImages(title, 1, { aiThumb: true, hq: plainBgOnly, noInline: plainBgOnly }).catch(() => ({ thumbUrl: undefined as string | undefined }))).thumbUrl;
    }

    let representativeImageUrl: string | null = null;
    {
      const shortTitle = title.split(/[,，·|:]/)[0].trim().split(' ').slice(0, 3).join(' ');
      try {
        representativeImageUrl = await generateAndUploadThumbnail(title, plainBgOnly ? shortTitle : article.title, 'blue', bgUrl);
      } catch {
        try { representativeImageUrl = await generateAndUploadThumbnail(title, article.title, 'blue'); } catch { /* 썸네일은 선택사항 */ }
      }
      if (representativeImageUrl) content = insertRepresentativeImageIntoContent(content, representativeImageUrl, title);
    }

    content = sanitizeInvisible(content);
    assertPublishableHtml(title, content);

    const wordCount = content.replace(/<[^>]+>/g, '').length;

    await supabase
      .from('bossai_rewrite_articles')
      .update({
        rewritten_title: title,
        rewritten_meta: meta,
        rewritten_content: content,
        representative_image_url: representativeImageUrl,
        ai_model: usedModel || ai_model,
        status: 'ready',
        word_count: wordCount,
        error_message: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', article.id);

    return NextResponse.json({
      ok: true,
      processed: 1,
      data: { id: article.id, title, word_count: wordCount },
    });
  } catch (e) {
    await supabase
      .from('bossai_rewrite_articles')
      .update({
        status: 'failed',
        // 500자는 Ollama 9키 폴백 실패 사유를 다 담기엔 너무 짧아서 항상 key2
        // 근처에서 잘려 나머지 키가 시도됐는지조차 진단이 안 됐음 — 확장
        error_message: String(e).slice(0, 3000),
        updated_at: new Date().toISOString(),
      })
      .eq('id', article.id);

    return NextResponse.json({ ok: false, error: String(e), processed: 0 }, { status: 500 });
  }
}
