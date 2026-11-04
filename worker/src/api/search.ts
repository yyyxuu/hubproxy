// ---------- 镜像搜索 / 标签 API（对齐上游 src/handlers/search.go 的响应结构） ----------
import { jsonResponse, positiveInt } from './json'
import { HTTP_CACHE_TTL, readHttpCache, writeHttpCache } from '../utils/http_cache'
import { getCachedToken, setCachedToken } from '../utils/cache'
import type { Env, FetchLike } from '../types'

// 搜索走 index.docker.io 的 v1 接口：registry.hub.docker.com/v2 的搜索/标签接口对
// Cloudflare 共享出口 IP 限到 180/分钟（实测基本长期 429），v1 搜索是 3000/分钟且字段够用。
// shortcut: v1 搜索是旧接口，若哪天返回 404/410 需换回 v2 或自带索引，届时改这一处即可。
const SEARCH_API = 'https://index.docker.io/v1/search'

// 标签走 Registry V2 的 tags/list（Hub API 的 tags 接口同样被 180/分钟限死）
const REGISTRY_API = 'https://registry-1.docker.io/v2'
const AUTH_API = 'https://auth.docker.io/token'
const TOKEN_SERVICE = 'registry.docker.io'

// 一次取回的标签上限：Docker Hub 的 tags/list 不支持 offset，要整体排序就得整份拉
const TAG_LIMIT = 5000

// Docker Hub 的 WAF 对无 User-Agent 的请求更容易直接 429，固定带上（与 releases.ts 一致）
const HUB_HEADERS = { Accept: 'application/json', 'User-Agent': 'hubproxy-worker' }

interface RawRepo {
  repo_name?: string
  short_description?: string
  is_official?: boolean
  star_count?: number
  pull_count?: number
  repo_owner?: string
  namespace?: string
}

/** 规范化仓库信息：官方镜像归入 library，拆分命名空间与名称（对齐上游 normalizeRepository） */
function normalizeRepo(raw: RawRepo, nsHint = ''): {
  repo_name: string
  name: string
  namespace: string
  short_description: string
  is_official: boolean
  star_count: number
  pull_count: number
} {
  const rawName = (raw.repo_name ?? '').trim()
  const name = rawName.includes('/') ? rawName.slice(rawName.lastIndexOf('/') + 1) : rawName
  const official = raw.is_official === true
  const namespace = official
    ? 'library'
    : raw.namespace || nsHint || raw.repo_owner || rawName.slice(0, Math.max(rawName.lastIndexOf('/'), 0))

  return {
    repo_name: namespace ? `${namespace}/${name}` : name,
    name,
    namespace,
    short_description: raw.short_description ?? '',
    is_official: official,
    star_count: raw.star_count ?? 0,
    pull_count: raw.pull_count ?? 0,
  }
}

/** 归一化后的搜索结果（也是缓存里存的形状） */
interface SearchPayload {
  count: number
  results: Array<ReturnType<typeof normalizeRepo>>
}

/** v1 搜索的单条结果字段（name 为仓库全名，官方镜像不带 library/ 前缀） */
interface RawSearchHit {
  name?: string
  description?: string
  is_official?: boolean
  star_count?: number
  pull_count?: number
}

/**
 * GET /api/search?q=&page=&page_size=
 *
 * 统一走 Docker Hub v1 搜索（含 `user/repo` 形式的查询），再按命名空间/名称过滤。
 * 结果按请求 URL 缓存到边缘：15 分钟内不请求上游，429 时回退到过期缓存。
 */
export async function handleSearch(request: Request, fetchFn: FetchLike): Promise<Response> {
  const url = new URL(request.url)
  const query = (url.searchParams.get('q') ?? '').trim()
  if (query === '') return jsonResponse({ error: '搜索关键词不能为空' }, 400)

  const page = positiveInt(url.searchParams.get('page'), 1)
  const pageSize = Math.min(positiveInt(url.searchParams.get('page_size'), 25), 100)

  const cached = await readHttpCache<SearchPayload>(request.url)
  if (cached !== null && Date.now() / 1000 - cached.at < HTTP_CACHE_TTL) {
    return jsonResponse(cached.data)
  }

  const [ns, name] = query.includes('/') ? query.split('/', 2) : ['', '']
  const byNamespace = ns !== '' && name !== ''
  const upstream = `${SEARCH_API}?q=${encodeURIComponent(query)}&page=${page}&n=${pageSize}`

  let resp: Response
  try {
    resp = await fetchFn(upstream, { headers: HUB_HEADERS })
  } catch {
    return jsonResponse({ error: '请求 Docker Hub 失败，请稍后重试' }, 502)
  }
  if (resp.status === 404) return jsonResponse({ error: '未找到相关镜像' }, 404)
  if (resp.status === 429) {
    if (cached !== null) return jsonResponse(cached.data)
    return jsonResponse({ error: '请求过于频繁，请稍后重试' }, 429)
  }
  if (!resp.ok) return jsonResponse({ error: `Docker Hub 请求失败（${resp.status}）` }, 502)

  const data = (await resp.json().catch(() => null)) as { num_results?: number; results?: RawSearchHit[] } | null
  if (data === null) return jsonResponse({ error: 'Docker Hub 响应解析失败' }, 502)
  let results = (data.results ?? []).map(hit =>
    normalizeRepo(
      {
        repo_name: hit.name,
        short_description: hit.description,
        is_official: hit.is_official,
        star_count: hit.star_count,
        pull_count: hit.pull_count,
      },
      byNamespace ? ns : '',
    ),
  )
  if (byNamespace) {
    const needle = name.toLowerCase()
    results = results.filter(r => r.namespace === ns && r.name.toLowerCase().includes(needle))
  }

  const payload: SearchPayload = { count: results.length, results }
  await writeHttpCache(request.url, payload)
  return jsonResponse(payload)
}

/** 标签页响应（也是缓存里存的形状）：只剩标签名 */
interface TagPayload {
  tags: Array<{ name: string }>
  has_more: boolean
}

/** 换发（并缓存）匿名拉取 token；失败返回 null */
async function registryToken(env: Env, fetchFn: FetchLike, repo: string): Promise<string | null> {
  const scope = `repository:${repo}:pull`
  const cached = await getCachedToken(env, TOKEN_SERVICE, scope)
  if (cached !== null) return cached

  let resp: Response
  try {
    resp = await fetchFn(`${AUTH_API}?service=${TOKEN_SERVICE}&scope=${encodeURIComponent(scope)}`, {
      headers: HUB_HEADERS,
    })
  } catch {
    return null
  }
  if (!resp.ok) return null
  const data = (await resp.json().catch(() => null)) as { token?: unknown; expires_in?: unknown } | null
  if (typeof data?.token !== 'string') return null
  // KV 的 expirationTtl 最小 60 秒；上游 token 通常 300 秒，留 30 秒余量
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 300
  await setCachedToken(env, TOKEN_SERVICE, scope, data.token, Math.max(60, expiresIn - 30)).catch(() => {})
  return data.token
}

/**
 * 标签名的降序比较：latest 置顶，其余按数字感知的版本号排序（1.29.1 > 1.29.0 > 1.9 > alpine）。
 * tags/list 只给名字、不给时间戳，所以这是「从新到旧」的近似：版本号越大越新。
 */
function compareTagsDesc(a: string, b: string): number {
  if (a === 'latest') return b === 'latest' ? 0 : -1
  if (b === 'latest') return 1
  const pa = a.toLowerCase().split(/[.\-+_]/)
  const pb = b.toLowerCase().split(/[.\-+_]/)
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === y) continue
    const numeric = /^\d+$/.test(x)
    const otherNumeric = /^\d+$/.test(y)
    if (numeric && otherNumeric) return Number(y) - Number(x) // 数字大的在前
    if (numeric !== otherNumeric) return numeric ? -1 : 1 // 版本号排在文字别名前面
    return x < y ? 1 : -1
  }
  // 一边是另一边的前缀：「1」和「1.31」是高低版本，「1.31」和「1.31-alpine」是同一版本的变体
  const [longer, extra] = pa.length > pb.length ? [pa, pa.slice(pb.length)] : [pb, pb.slice(pa.length)]
  if (extra.length === 0) return 0
  const longerIsNewer = /^\d/.test(extra[0])
  return (pa.length > pb.length) === longerIsNewer ? -1 : 1
}

/**
 * GET /api/tags/:namespace/:name?page=&page_size=
 * 返回 { tags, has_more }，与上游 TagPageResult 一致。
 *
 * 走 Registry V2 的 tags/list（Hub API 的 tags 接口在共享出口 IP 上只有 180/分钟）。
 * 它只返回标签名、按字典序、且不支持 offset：这里按仓库整份取回、本地按版本号降序排好，
 * 再按 page/page_size 切片（整份列表单独缓存，翻页不重复打上游）。
 * shortcut: 最多取 TAG_LIMIT 个标签，超过的部分（极端大的仓库）不参与排序与分页。
 */
export async function handleTags(
  request: Request,
  fetchFn: FetchLike,
  env: Env,
  namespace: string,
  name: string,
): Promise<Response> {
  if (namespace === '' || name === '') return jsonResponse({ error: '命名空间和名称不能为空' }, 400)

  const url = new URL(request.url)
  const page = positiveInt(url.searchParams.get('page'), 1)
  const pageSize = Math.min(positiveInt(url.searchParams.get('page_size'), 100), 100)
  const repo = `${namespace}/${name}`

  // 合成 key：整份（已排序）标签列表按仓库缓存，与分页参数无关
  const cacheKey = `https://tags.hubproxy.internal/${repo}`
  const cached = await readHttpCache<string[]>(cacheKey)
  const fresh = cached !== null && Date.now() / 1000 - cached.at < HTTP_CACHE_TTL

  let all: string[] | null = fresh ? cached.data : null

  if (all === null) {
    const token = await registryToken(env, fetchFn, repo)
    if (token === null) return jsonResponse({ error: '请求 Docker Hub 失败，请稍后重试' }, 502)

    let resp: Response
    try {
      resp = await fetchFn(`${REGISTRY_API}/${repo}/tags/list?n=${TAG_LIMIT}`, {
        headers: { ...HUB_HEADERS, Authorization: `Bearer ${token}` },
      })
    } catch {
      return jsonResponse({ error: '请求 Docker Hub 失败，请稍后重试' }, 502)
    }
    if (resp.status === 404) return jsonResponse({ error: '该镜像不存在或暂无标签' }, 404)
    if (resp.status === 429) {
      if (cached !== null) return jsonResponse(pageOf(cached.data, page, pageSize))
      return jsonResponse({ error: '请求过于频繁，请稍后重试' }, 429)
    }
    if (!resp.ok) return jsonResponse({ error: `Docker Hub 请求失败（${resp.status}）` }, 502)

    // tags 为 null 表示空仓库
    const data = (await resp.json().catch(() => null)) as { tags?: string[] | null } | null
    if (data === null) return jsonResponse({ error: 'Docker Hub 响应解析失败' }, 502)
    all = (data.tags ?? []).sort(compareTagsDesc)
    await writeHttpCache(cacheKey, all)
  }

  return jsonResponse(pageOf(all, page, pageSize))
}

/** 从整份（已排序）列表里切出一页 */
function pageOf(all: string[], page: number, pageSize: number): TagPayload {
  const start = (page - 1) * pageSize
  return {
    tags: all.slice(start, start + pageSize).map(tag => ({ name: tag })),
    has_more: all.length > start + pageSize,
  }
}
