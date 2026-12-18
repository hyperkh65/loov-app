import sharp from 'sharp'
import { uploadToR2 } from './r2-storage'
import { injectAiXmp } from './xmp-ai'

// /api/gen-thumbnail 호출 → PNG 반환 → R2 업로드
// size: 'blog' = 1200×628 (OGP 표준, 기본값), 'square' = 1080×1080 (인스타그램)
// 배경 후보를 순서대로 시도하고, 다 실패하면 포트레이트 배경 10종 중 랜덤(gen-thumbnail이 처리).
export async function generateAndUploadThumbnail(
  title: string,
  keyword: string,
  colorScheme: 'blue' | 'dark' | 'green' | 'red' | 'orange' | 'violet' | 'teal' | 'golden' = 'blue',
  bgImageUrl?: string | string[],
  site?: string,
  sub?: string,
  size: 'blog' | 'square' = 'square',
): Promise<string> {
  // 공개 도메인으로 자기 자신을 호출하면 hairpin NAT로 간헐적으로 실패함.
  // localhost는 컨테이너 바인딩 이슈로 연결 거부되어 도커 브리지
  // 게이트웨이+게시된 포트로 우회(app/api/rewrite/auto-run/route.ts 참고).
  const appUrl = 'http://172.17.0.1:3100'

  const render = async (bg?: string) => {
    const params = new URLSearchParams({ title, keyword, color: colorScheme, size })
    if (bg) params.set('bg', bg)
    if (site) params.set('site', site)
    if (sub) params.set('sub', sub)
    const res = await fetch(`${appUrl}/api/gen-thumbnail?${params.toString()}`, { signal: AbortSignal.timeout(25_000) })
    if (!res.ok) throw new Error(`썸네일 생성 실패: HTTP ${res.status}`)
    return { buffer: Buffer.from(await res.arrayBuffer()), hasBg: res.headers.get('x-bg') === '1', portrait: res.headers.get('x-portrait') === '1' }
  }

  const candidates = (Array.isArray(bgImageUrl) ? bgImageUrl : [bgImageUrl]).filter((u): u is string => !!u).slice(0, 4)
  let out: { buffer: Buffer; hasBg: boolean; portrait: boolean } | null = null
  for (const bg of candidates) {
    out = await render(bg).catch(() => null)
    if (out?.hasBg) break
  }
  // 사진 배경이 없으면(후보 전부 실패 포함) 게이트웨이가 준비된 10개 포트레이트 배경 중 랜덤으로 그려줌
  // (2026-12-18 사용자 확정: 파란 민짜·AI 장면 대신 이 배경). 사진 후보가 아예 없을 때도 같은 경로.
  if (!out) out = await render()

  // PNG(평균 약 1.1MB)는 R2 저장 용량의 주범(월 5~6GB씩 증가) → JPEG q88로 저장(약 1/4~1/6).
  // WebP는 인스타·스레드 등 SNS 업로드가 받지 못해 JPEG로 통일. 변환 실패 시 기존 PNG로 폴백.
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  try {
    let jpg = await sharp(out.buffer).flatten({ background: '#ffffff' }).jpeg({ quality: 88, mozjpeg: true }).toBuffer()
    // AI로 만든 포트레이트 배경이 들어간 썸네일에는 IPTC AI 생성 메타데이터를 넣는다(구글 표시 표준)
    if (out.portrait) jpg = injectAiXmp(jpg)
    return await uploadToR2(`thumbnails/${id}.jpg`, jpg, 'image/jpeg')
  } catch (e) {
    console.error('[thumbnail] JPEG 변환 실패→PNG 저장:', (e as Error).message)
    return uploadToR2(`thumbnails/${id}.png`, out.buffer, 'image/png')
  }
}
