// ---------- HTTP 响应边缘缓存（Cache API，零绑定、按 PoP 生效） ----------
//
// 背景：Docker Hub 的 registry.hub.docker.com 对 Cloudflare 共享出口 IP 限流极严，
// 镜像搜索/标签请求经常直接 429。缓存到边缘后热门关键词几乎不再打上游。

/** 视为新鲜的有效期（秒）：命中即直接返回，不请求上游 */
export const HTTP_CACHE_TTL = 900

/** 保留期（秒）：过了新鲜期仍留在缓存里，供上游 429 时兜底返回旧数据 */
const RETENTION = 86400

export interface HttpCacheHit<T> {
  /** 写入时间（秒，取自 X-Cached-At） */
  at: number
  data: T
}

/** 测试环境（node/vitest）没有 caches 全局，缓存退化为空实现 */
function cacheStore(): Cache | null {
  return typeof caches === 'undefined' ? null : caches.default
}

/** 读缓存；未命中或内容损坏返回 null。是否过期由调用方按 at 判断 */
export async function readHttpCache<T>(key: string): Promise<HttpCacheHit<T> | null> {
  const store = cacheStore()
  if (store === null) return null
  const hit = await store.match(key).catch(() => undefined)
  if (hit === undefined || hit === null) return null
  const at = Number(hit.headers.get('X-Cached-At') ?? '0')
  const data = (await hit.json().catch(() => null)) as T | null
  return data === null ? null : { at, data }
}

/** 写缓存：失败静默，缓存不能让正常响应失效 */
export async function writeHttpCache(key: string, data: unknown): Promise<void> {
  const store = cacheStore()
  if (store === null) return
  await store
    .put(
      key,
      new Response(JSON.stringify(data), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `max-age=${RETENTION}`,
          'X-Cached-At': String(Math.floor(Date.now() / 1000)),
        },
      }),
    )
    .catch(() => {})
}
