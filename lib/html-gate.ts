/**
 * 발행 직전 게이트: 보이지 않는 문자 제거 + 깨지거나 잘린 HTML 차단
 */

// 제로폭·방향제어·유니코드 태그 문자(LLM 워터마크에 쓰이는 U+E0000대)·한글 채움문자 등
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁤⁦-⁩­͏᠎﻿ᅟᅠㅤﾠ-]|[\u{E0000}-\u{E007F}]/gu;
// 모양만 공백인 특수 공백 → 일반 공백
const ODD_SPACE_RE = /[  -   　]/g;

// ai-watermark의 감지 목록과 동일한 문자(줄/문단 구분자, 사설 영역 포함)까지 제거
const WM_CHARS_RE = /[\u200B-\u200F\u2028-\u202E\u2060-\u2064\u00AD\u034F\u180E\uFEFF\uE000-\uF8FF]/g;
const NAMED_ENT: Record<string, string> = { nbsp: ' ', quot: '"', apos: "'", amp: '&' };
const AI_LEAD_RE = /(^\s*|[.!?]["')\]]?\s+)(?:또한|더불어|아울러|결론적으로|종합하면|정리하자면|이처럼)[,\s]+/g;

// AI가 썼다는 자기 언급·챗봇 말투 (주제로서의 AI 언급은 건드리지 않고 '내가/이 글이 AI'라는 표현만)
const AI_SELF_RE = /(?:저는|나는)\s*(?:AI|인공지능|언어\s*모델)|(?:AI|인공지능|챗\s?GPT|ChatGPT|GPT|클로드|제미나이)(?:가|로|를\s*이용해|를\s*활용해|의\s*도움으로|에\s*의해)\s*(?:이\s*(?:글|콘텐츠|포스팅)을\s*)?(?:작성|생성|제작)(?:한|했|된|됐)|(?:AI|인공지능)\s*(?:작성|생성|제작)\s*(?:글|콘텐츠|문서)|이\s*(?:글|콘텐츠|게시물|포스팅)은\s*(?:AI|인공지능)|언어\s*모델로서|\bas an? (?:AI|language model)\b|\bI(?:'m| am) an? (?:AI|language model)\b|죄송하지만\s*(?:저는|제가)/i;
const AI_SELF_SENTENCE_RE = new RegExp(`[^.!?\\n]*?(?:${AI_SELF_RE.source})[^.!?\\n]*[.!?]?[ \\t]*`, 'gi');

// 태그 바깥 글자만 대상: 엔티티 → 일반 문자(&lt; &gt;는 마크업 보호를 위해 유지), 문장 머리 AI 접속어 제거
function cleanTextSegments(html: string): string {
  return html.split(/(<[^>]*>)/).map((seg) => {
    if (seg.startsWith('<')) return seg;
    return seg
      .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
        if (e[0] === '#') {
          const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
          return code === 60 || code === 62 || !code || code > 0x10ffff ? m : (code === 160 ? ' ' : String.fromCodePoint(code));
        }
        return NAMED_ENT[e.toLowerCase()] ?? m;
      })
      .replace(AI_SELF_SENTENCE_RE, '')
      .replace(AI_LEAD_RE, '$1');
  }).join('');
}

export function sanitizeInvisible(s: string): string {
  return cleanTextSegments(s.replace(INVISIBLE_RE, '').replace(WM_CHARS_RE, '').replace(ODD_SPACE_RE, ' ')).replace(/<p[^>]*>\s*=+\s*<\/p>\n?/g, '')
    // 프롬프트의 '단락 N' 번호 라벨이 문단 머리에 그대로 노출되는 것 방지
    .replace(/(<p[^>]*>)\s*(?:<(?:b|strong|i|em)>)?\s*[(\[]?\s*단락\s*\d+\s*[)\]]?\s*[:：]?\s*(?:<\/(?:b|strong|i|em)>)?\s*/g, '$1')
    // 프롬프트의 '핵심:' 라벨이 문단 머리에 그대로 노출되는 것 방지
    .replace(/(<p[^>]*>)\s*(?:<(?:b|strong)>)?\s*핵심\s*[:：]\s*(?:<\/(?:b|strong)>)?\s*/g, '$1')
    // 문장 중간(같은 줄)에 붙은 '핵심:' 라벨 제거 — 줄 머리는 위 규칙/박스 파서가 처리
    .replace(/([.!?]["')\]]?[ \t]+)(?:<(?:b|strong)>)?핵심\s*[:：]\s*(?:<\/(?:b|strong)>)?[ \t]*/g, '$1');
}

// 한국어 글에 섞이면 안 되는 문자(태국·키릴·아랍·히브리·데바나가리·미얀마·크메르). 모델이 한 단어 중간에 끼워 넣는 깨짐(예: "304스แตน리스")을 잡는다.
// 한자·가나는 인명·곡명에 정당하게 쓰여 제외.
export const FOREIGN_SCRIPT_RE = /[\u0E00-\u0E7F\u0400-\u04FF\u0600-\u06FF\u0590-\u05FF\u0900-\u097F\u1000-\u109F\u1780-\u17FF]/;

const PAIRED_TAGS = ['p', 'h2', 'h3', 'h4', 'div', 'ul', 'ol', 'li', 'figure', 'figcaption', 'b', 'i', 'strong', 'em', 'span', 'a', 'table', 'tr', 'td', 'th'];

/**
 * AI가 낸 HTML의 여닫는 태그 짝을 맞춘다(검사에서 통째로 버려지기 전에 고침).
 * - 닫는 태그가 없으면 그 자리에서 닫고(<p> 안에 블록이 시작되면 <p>를 먼저 닫음), 짝 없는 닫는 태그는 버린다.
 * - 글 내용은 바꾸지 않는다. PAIRED_TAGS 안의 태그만 다룬다.
 */
export function repairHtml(html: string): string {
  const BLOCK = new Set(['p', 'h2', 'h3', 'h4', 'div', 'ul', 'ol', 'table', 'figure']);
  const stack: string[] = [], out: string[] = [];
  for (const part of html.split(/(<[^>]*>)/)) {
    const close = part.match(/^<\/([a-zA-Z][a-zA-Z0-9]*)\s*>$/), open = part.match(/^<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>$/);
    if (close) {
      const t = close[1].toLowerCase();
      if (!PAIRED_TAGS.includes(t)) { out.push(part); continue; }
      const i = stack.lastIndexOf(t);
      if (i < 0) continue; // 짝 없는 닫는 태그는 버림
      while (stack.length - 1 > i) out.push(`</${stack.pop()}>`);
      stack.pop(); out.push(part);
    } else if (open && !open[2]) {
      const t = open[1].toLowerCase();
      if (!PAIRED_TAGS.includes(t)) { out.push(part); continue; }
      if (BLOCK.has(t) && stack[stack.length - 1] === 'p') out.push(`</${stack.pop()}>`); // <p> 안에 블록이 열리면 <p>를 먼저 닫음
      if (t === 'li' && stack[stack.length - 1] === 'li') out.push(`</${stack.pop()}>`);
      stack.push(t); out.push(part);
    } else out.push(part);
  }
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join('');
}

/** 문제가 있으면 사유 문자열, 정상이면 null */
export function findHtmlProblem(title: string, html: string): string | null {
  if (!title || title.trim().length < 5) return '제목 없음/너무 짧음';
  if (!html) return '본문 없음';
  if (FOREIGN_SCRIPT_RE.test(title)) return `제목에 외국 문자가 섞임: ${title.match(FOREIGN_SCRIPT_RE)![0]}`;

  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 300) return `본문이 너무 짧음(${text.length}자)`;

  const fs = text.match(FOREIGN_SCRIPT_RE);
  if (fs) return `본문에 외국 문자가 섞임: ${text.slice(Math.max(0, fs.index! - 10), fs.index! + 10)}`;

  // 끝이 태그 조각 중간에서 끊김
  if (/<[a-zA-Z/][^>]*$/.test(html.trimEnd())) return '본문 끝이 태그 중간에서 잘림';

  // 태그 안 따옴표 홀수 = 속성이 잘림
  for (const m of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    if (((m[0].match(/"/g) || []).length) % 2 !== 0) return `속성이 잘린 태그: ${m[0].slice(0, 60)}`;
  }

  // 여닫는 태그 개수 불일치
  for (const t of PAIRED_TAGS) {
    const open = (html.match(new RegExp(`<${t}[\\s>]`, 'gi')) || []).length;
    const close = (html.match(new RegExp(`</${t}>`, 'gi')) || []).length;
    if (open !== close) return `<${t}> 여닫기 불일치(열림 ${open}/닫힘 ${close})`;
  }

  // 태그 문법이 본문 글자로 새어 나옴 (잘린 HTML이 이스케이프돼 노출되는 경우 포함)
  if (/style\s*=|data-ke-size|background\s*:|linear-gradient|&lt;\/?[a-z]/i.test(text)) return '본문에 태그/스타일 코드가 글자로 노출됨';

  // AI 워터마크 잔여물: 보이지 않는 문자·글자로 남은 HTML 엔티티
  if (html.replace(INVISIBLE_RE, '').replace(WM_CHARS_RE, '') !== html) return '본문에 보이지 않는 유니코드 워터마크 문자가 남음';
  const ent = html.replace(/<[^>]*>/g, ' ').match(/&(?!lt;|gt;)(?:#\d+|#x[\da-f]+|[a-z]+);/i);
  if (ent) return `본문에 HTML 엔티티가 글자로 남음: ${ent[0]}`;

  if (AI_SELF_RE.test(text)) return 'AI가 썼다는 자기 언급이 본문에 남음';

  // 프롬프트 자리표시자·마커 누출
  const leak = text.match(/===[A-Z0-9]+===|단락\s*\d|\(키워드 포함|\(메타 설명|\[뉴스\d\]|\[블로그\d\]|\b(?:short|long) sentence\s*:/i);
  if (leak) return `프롬프트 지시문/마커가 본문에 남음: ${text.slice(Math.max(0, leak.index! - 20), leak.index! + 40)}`;

  // 모델 반복 루프: 같은 단어/구절이 연달아 반복되거나 줄 끝에 구분자 '='만 남은 경우
  const loop = text.match(/([가-힣A-Za-z0-9]\S+)(?:\s+\1){4,}/) || text.match(/((?:\S+\s+){1,5}\S+)(?:\s+\1){3,}/) || text.match(/([가-힣A-Za-z0-9]{2,10}?)\1{5,}/);
  if (loop) return `같은 표현이 반복됨: ${loop[0].slice(0, 30)}`;
  if (/(^|>)\s*=+\s*(<|$)/.test(html)) return '본문에 구분자(=)가 남음';

  // 문장 중간(쉼표·콜론·여는 괄호)에서 끝남
  if (/[,:;(]$/.test(text)) return `본문이 문장 중간에서 끊김: ${text.slice(-30)}`;

  return null;
}

export function assertPublishableHtml(title: string, html: string): void {
  const problem = findHtmlProblem(title, html);
  if (problem) throw new Error(`발행 차단(불완전 HTML): ${problem}`);
}

// 한국어 본문에 새어 들어온 외국어(영·스페인·프랑스·튀르키예어 등) 단어 감지.
// 브랜드·약어는 대문자/혼합 표기(eSIM, LAFC)라 걸리지 않고, 전부 소문자인 4자 이상 단어만 본다.
const FOREIGN_ALLOW = new Set('wifi apps mail blog html http https www nbsp amp kakao naver google apple youtube tistory instagram threads iphone chatgpt claude email tips live news nasa covid json code data cloud server token app'.split(' '));

export function findForeignWords(html: string): string[] {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]*>/g, ' ').replace(/\S*\.(com|kr|net|org|co|io)\S*/g, ' ');
  return [...new Set((text.match(/\b[a-z]{4,}\b/g) || []).filter(w => !FOREIGN_ALLOW.has(w)))];
}

// 외국어가 섞인 "문장만" 지운다(글 전체를 버리지 않음). <p>·<li> 안에서 문장 단위로 걸러내고,
// 문장이 전부 지워진 문단은 문단째 제거. 제목(h태그)은 건드리지 않음 — 거기 섞였으면 남아서 호출부가 차단.
export function stripForeignSentences(html: string): { html: string; removed: number } {
  let removed = 0;
  const out = html.replace(/(<(p|li)\b[^>]*>)([\s\S]*?)(<\/\2>)/g, (m, open, _t, inner, close) => {
    if (findForeignWords(inner).length === 0 && !FOREIGN_SCRIPT_RE.test(inner)) return m;
    const kept = inner.split(/(?<=[.!?。])\s+/).filter((sentence: string) => {
      const bad = findForeignWords(sentence).length > 0 || FOREIGN_SCRIPT_RE.test(sentence);
      if (bad) removed++;
      return !bad;
    });
    return kept.length ? `${open}${kept.join(' ')}${close}` : '';
  });
  return { html: out, removed };
}

// 제목은 프롬프트로 20~32자 유도, 여기선 비정상적으로 긴 경우(50자 초과)만 안전망으로 정리 — 조금 넘는 건 자르지 않음
// 잘린 끝이 "및"·"그리고"·쉼표처럼 뜻 없이 매달리지 않게 정리
export function tightTitle(title: string, max = 50): string {
  const t = title.replace(/\s+/g, ' ').trim();
  if ([...t].length <= max) return t;
  const head = [...t].slice(0, max).join('');
  const cut = Math.max(head.lastIndexOf(','), head.lastIndexOf('·'), head.lastIndexOf('|'), head.lastIndexOf(' - '), head.lastIndexOf('–'), head.lastIndexOf(':'));
  let out: string;
  if (cut >= 12) out = head.slice(0, cut);
  else {
    const sp = head.lastIndexOf(' ');
    out = sp >= 12 ? head.slice(0, sp) : head;
  }
  // 잘린 지점이 단어 중간이면(원문의 다음 글자가 공백이 아님) 마지막 단어 버림
  if (out === head && t[max] && t[max] !== ' ') out = out.replace(/\s+\S*$/, '');
  return out.replace(/(\s+(및|그리고|또는|와|과|vs))+$/i, '').replace(/[\s,·|:–-]+$/, '').trim();
}

// 모델이 중국어·일본어를 섞어 쓰면 후처리가 한자·가나만 지우고 문장부호(、。，)는 남겨서
// "내연남으로、。 권해효의" 같은 끊긴 문장이 된다(2026-12-19 mbcdy 글에서 확인) — 이 부호가 보이면 깨진 글로 본다.
export const CJK_PUNCT_RE = /[、。，]/;

/** 리라이트 본문 품질 검사: 문제가 있으면 사유를, 없으면 null (호출 측이 다른 모델로 다시 쓰게 함) */
export function findRewriteProblem(html: string): string | null {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]*>/g, ' ');
  const p = text.match(CJK_PUNCT_RE);
  if (p) return `중국어·일본어식 문장부호가 남음: ${text.slice(Math.max(0, p.index! - 15), p.index! + 10).replace(/\s+/g, ' ')}`;
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{2,}/.test(text)) return '본문에 한자·가나가 섞임';
  const fw = findForeignWords(text);
  if (fw.length) return `영어 단어가 섞임: ${fw.slice(0, 4).join(', ')}`;
  // 모델 응답이 중간에 끊긴 글(deepseek-v4.1-flash가 531~1,600자에서 문장 중간에 끊긴 채 발행된 사례, 2026-12-22)을 거른다:
  // 본문이 너무 짧거나, 마지막이 문장 끝맺음(마침표·종결 어미)이 아니면 걸려서 다른 모델로 다시 쓴다.
  const plain = text.replace(/\s+/g, ' ').trim();
  if (plain.length < REWRITE_MIN_TEXT) return `본문이 너무 짧음(${plain.length}자) — 모델 응답이 끊겼을 수 있음`;
  if (!REWRITE_END_OK_RE.test(plain)) return `문장이 끝나지 않고 끊김: …${plain.slice(-14)}`;
  return null;
}

/** 리라이트 본문 최소 길이(보이는 글자 기준). gemma4:31b 실측 최소 2,541자 / 끊긴 deepseek 글은 531~1,619자였다 */
export const REWRITE_MIN_TEXT = 2000;
/** 마지막 글자가 마침표·물음표·닫는 따옴표/괄호이거나 종결 어미(다·요·죠·까·네)면 끝난 글로 본다 */
export const REWRITE_END_OK_RE = /(?:[.!?…~)\]"'”’」』]|[다요죠까네])$/;

/** 품질 검사에 걸린 리라이트 글을 "버리지 않고" 고친다: 전각부호·외국어 단어가 든 문장만 지우고 나머지는 그대로 둔다(발행률 유지용) */
export function repairRewriteHtml(html: string): { html: string; removed: number } {
  let removed = 0;
  const bad = (t: string) => CJK_PUNCT_RE.test(t) || /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{2,}/.test(t) || findForeignWords(t).length > 0 || FOREIGN_SCRIPT_RE.test(t);
  const out = html.replace(/(<(p|li)\b[^>]*>)([\s\S]*?)(<\/\2>)/g, (m, open, _t, inner, close) => {
    if (!bad(inner)) return m;
    const kept = inner.split(/(?<=[.!?。])\s+/).filter((sentence: string) => {
      const b = bad(sentence);
      if (b) removed++;
      return !b;
    });
    return kept.length ? `${open}${kept.join(' ')}${close}` : '';
  });
  return { html: out, removed };
}

/** 제목에 섞인 전각부호·외국어 단어를 지운다 */
export function repairRewriteTitle(title: string): string {
  return title.replace(/[、。，]/g, ' ').split(/\s+/).filter(w => !(/^[a-z]{4,}$/.test(w) && !FOREIGN_ALLOW.has(w))).join(' ').trim();
}
