import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildHandler } from '../src/index'
import type { Env, FetchLike } from '../src/types'

// ---------- 测试辅助 ----------

function makeFakeKV(): KVNamespace {
  const store = new Map<string, string>()
  const kv = {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, value: string) => {
      store.set(key, value)
      return Promise.resolve()
    },
  }
  return kv as unknown as KVNamespace
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return { TOKENS: makeFakeKV(), MANIFESTS: makeFakeKV(), ...overrides }
}

// 按主机名返回假响应的 fetch：全部离线
function makeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Headers }> = []
  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, headers: new Headers(init?.headers ?? {}) })
    const route = routes[new URL(url).hostname]
    if (!route) return new Response('not found', { status: 404 })
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { calls, fetchFn }
}

const HUB_ENTRY = 'hub.example.com'

// Cache API 的假实现（node 里没有 caches 全局）：键为请求 URL
function stubCaches(): Map<string, Response> {
  const store = new Map<string, Response>()
  vi.stubGlobal('caches', {
    default: {
      match: (key: string) => Promise.resolve(store.get(key)?.clone()),
      put: (key: string, res: Response) => {
        store.set(key, res)
        return Promise.resolve()
      },
    },
  })
  return store
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------- 内置 Web 界面 ----------

describe('GET / 内置 Web 界面', () => {
  it('返回 HTML，包含链接转换 / Releases / 镜像搜索三个区块', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/`), makeEnv())
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/html')
    const html = await res.text()
    for (const marker of ['转换链接', 'Releases 版本与资产下载', '镜像搜索', '/api/releases', '/api/search']) {
      expect(html).toContain(marker)
    }
  })

  it('GET /index.html 同样返回界面', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/index.html`), makeEnv())
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('HubProxy')
  })

  it('镜像搜索页与标签详情页（/search、/search/:ns/:name）返回同一份界面', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    for (const path of ['/search', '/search/library/nginx']) {
      const res = await handler(new Request(`https://${HUB_ENTRY}${path}`), makeEnv())
      expect(res.status).toBe(200)
      expect(res.headers.get('Content-Type')).toContain('text/html')
      const html = await res.text()
      expect(html).toContain('viewDetail')
      expect(html).toContain('复制镜像名')
    }
  })

  it('GET /favicon.ico 返回图标字节（与主项目 favicon 一致）', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/favicon.ico`), makeEnv())
    expect(res.status).toBe(200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(bytes.length).toBe(2092)
    // web/public/favicon.ico 实际是 PNG（89 50 4E 47），按魔数返回 Content-Type
    expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x89, 0x50, 0x4e, 0x47])
    expect(res.headers.get('Content-Type')).toBe('image/png')
  })

  it('sticky 只作用于站点头部：不存在裸 header 选择器（避免版本标题吸顶盖住菜单栏）', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const html = await (await handler(new Request(`https://${HUB_ENTRY}/`), makeEnv())).text()
    expect(html).toContain('.site-header{position:sticky')
    // 裸标签选择器 `header{...}`（前面不是 .site- 之类的复合选择器）会让 release 内的 <header> 也吸顶
    expect(/(^|[;}])\s*header\{/.test(html)).toBe(false)
    // 界面不缓存，部署后立即生效
    const res = await handler(new Request(`https://${HUB_ENTRY}/`), makeEnv())
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('未知 /api/* 路径返回 404 JSON，不再落到 GitHub catch-all 的 403', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/nope`), makeEnv())
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: '接口不存在' })
  })
})

// ---------- 镜像搜索 / 标签 ----------

describe('GET /api/search', () => {
  it('代理 Docker Hub v1 搜索并规范化官方镜像（library 命名空间）', async () => {
    const { calls, fetchFn } = makeFetch({
      'index.docker.io': {
        body: {
          num_results: 1,
          results: [{ name: 'nginx', description: 'Official build', is_official: true, star_count: 10, pull_count: 20 }],
        },
      },
    })
    const handler = buildHandler(fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/search?q=nginx`), makeEnv())
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://index.docker.io/v1/search?q=nginx&page=1&n=25')
    // 无 User-Agent 的请求更容易被 Docker Hub WAF 直接 429
    expect(calls[0].headers.get('User-Agent')).toBe('hubproxy-worker')
    await expect(res.json()).resolves.toEqual({
      count: 1,
      results: [
        {
          repo_name: 'library/nginx',
          name: 'nginx',
          namespace: 'library',
          short_description: 'Official build',
          is_official: true,
          star_count: 10,
          pull_count: 20,
        },
      ],
    })
  })

  it('查询含 / 时按命名空间与名称过滤结果', async () => {
    const { calls, fetchFn } = makeFetch({
      'index.docker.io': {
        body: {
          num_results: 3,
          results: [{ name: 'user/app' }, { name: 'user/app2' }, { name: 'user/other' }],
        },
      },
    })
    const handler = buildHandler(fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/search?q=user/app`), makeEnv())
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://index.docker.io/v1/search?q=user%2Fapp&page=1&n=25')
    const data = (await res.json()) as { count: number; results: Array<{ repo_name: string }> }
    expect(data.count).toBe(2)
    expect(data.results.map(r => r.repo_name)).toEqual(['user/app', 'user/app2'])
  })

  it('缺少 q 返回 400', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/search`), makeEnv())
    expect(res.status).toBe(400)
  })

  it('上游 404 映射为 404 未找到', async () => {
    const handler = buildHandler(makeFetch({ 'index.docker.io': { status: 404, body: {} } }).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/search?q=zzz`), makeEnv())
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: '未找到相关镜像' })
  })

  it('新鲜期内命中边缘缓存，不再请求上游', async () => {
    stubCaches()
    const { calls, fetchFn } = makeFetch({
      'index.docker.io': { body: { num_results: 1, results: [{ name: 'redis', is_official: true }] } },
    })
    const handler = buildHandler(fetchFn)
    const url = `https://${HUB_ENTRY}/api/search?q=redis&page=1&page_size=25`
    const first = await handler(new Request(url), makeEnv())
    const second = await handler(new Request(url), makeEnv())
    expect(first.status).toBe(200)
    expect(calls).toHaveLength(1)
    await expect(second.json()).resolves.toEqual(await first.json())
  })

  it('上游 429 时回退到过期缓存而不是报错', async () => {
    const store = stubCaches()
    const okFetch = makeFetch({ 'index.docker.io': { body: { num_results: 1, results: [{ name: 'redis' }] } } })
    const url = `https://${HUB_ENTRY}/api/search?q=redis&page=1&page_size=25`
    expect((await buildHandler(okFetch.fetchFn)(new Request(url), makeEnv())).status).toBe(200)

    // 把写入时间改成很久以前，模拟缓存已过新鲜期
    const [key, cached] = [...store.entries()][0]
    store.set(key, new Response(await cached.text(), { headers: { 'X-Cached-At': '1' } }))

    const limited = buildHandler(makeFetch({ 'index.docker.io': { status: 429, body: {} } }).fetchFn)
    const res = await limited(new Request(url), makeEnv())
    expect(res.status).toBe(200)
    const data = (await res.json()) as { results: Array<{ name: string }> }
    expect(data.results[0].name).toBe('redis')
  })
})

describe('GET /api/tags/:namespace/:name', () => {
  // tags/list 需要 bearer token：auth.docker.io 换发 + registry-1 取列表
  const tokenRoute = { 'auth.docker.io': { body: { token: 'anon-token', expires_in: 300 } } }

  it('整份取回后按版本号降序排序（latest 置顶），再分页', async () => {
    const { calls, fetchFn } = makeFetch({
      ...tokenRoute,
      'registry-1.docker.io': {
        body: { name: 'library/nginx', tags: ['1.9', 'alpine', '1.10-alpine', 'latest', '1.10', '1', '1.31'] },
      },
    })
    const handler = buildHandler(fetchFn)
    const res = await handler(
      new Request(`https://${HUB_ENTRY}/api/tags/library/nginx?page=1&page_size=4`),
      makeEnv(),
    )
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull')
    expect(calls[1].url).toBe('https://registry-1.docker.io/v2/library/nginx/tags/list?n=5000')
    expect(calls[1].headers.get('Authorization')).toBe('Bearer anon-token')
    await expect(res.json()).resolves.toEqual({
      tags: [{ name: 'latest' }, { name: '1.31' }, { name: '1.10' }, { name: '1.10-alpine' }],
      has_more: true,
    })
  })

  it('第二页沿用同一排序（不重复、不跳号）', async () => {
    const { fetchFn } = makeFetch({
      ...tokenRoute,
      'registry-1.docker.io': {
        body: { tags: ['1.9', 'alpine', '1.10-alpine', 'latest', '1.10', '1', '1.31'] },
      },
    })
    const res = await buildHandler(fetchFn)(
      new Request(`https://${HUB_ENTRY}/api/tags/library/nginx?page=2&page_size=4`),
      makeEnv(),
    )
    await expect(res.json()).resolves.toEqual({
      tags: [{ name: '1.9' }, { name: '1' }, { name: 'alpine' }],
      has_more: false,
    })
  })

  it('空仓库（tags 为 null）返回空列表', async () => {
    const { fetchFn } = makeFetch({
      ...tokenRoute,
      'registry-1.docker.io': { body: { name: 'library/empty', tags: null } },
    })
    const res = await buildHandler(fetchFn)(
      new Request(`https://${HUB_ENTRY}/api/tags/library/empty`),
      makeEnv(),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ tags: [], has_more: false })
  })

  it('路径段数不足返回 400', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/tags/nginx`), makeEnv())
    expect(res.status).toBe(400)
  })
})

// ---------- GitHub Releases ----------

const RELEASE_FIXTURE = [
  {
    tag_name: 'v1.2.5',
    name: 'HubProxy v1.2.5',
    body: '修复若干问题',
    prerelease: false,
    draft: false,
    published_at: '2026-07-13T03:54:00Z',
    html_url: 'https://github.com/sky22333/hubproxy/releases/tag/v1.2.5',
    assets: [
      { name: 'hubproxy-linux-amd64.tar.gz', size: 7060000, download_count: 379, state: 'uploaded' },
      { name: 'draft.bin', size: 1, download_count: 0, state: 'starter' },
    ],
  },
  { tag_name: 'v1.2.0', name: '', draft: true, assets: [] },
]

describe('GET /api/releases', () => {
  it('解析 api.github.com 并改写资产下载地址为本站加速路径', async () => {
    const { calls, fetchFn } = makeFetch({ 'api.github.com': { body: RELEASE_FIXTURE } })
    const handler = buildHandler(fetchFn)
    const res = await handler(
      new Request(`https://${HUB_ENTRY}/api/releases?repo=sky22333/hubproxy`),
      makeEnv(),
    )
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://api.github.com/repos/sky22333/hubproxy/releases?per_page=10')
    expect(calls[0].headers.get('User-Agent')).toBe('hubproxy-worker')

    const data = (await res.json()) as {
      repo: string
      count: number
      releases: Array<{ tag_name: string; name: string; assets: Array<{ name: string; url: string; download_count: number; size: number }> }>
    }
    expect(data.repo).toBe('sky22333/hubproxy')
    // 草稿版本被过滤
    expect(data.count).toBe(1)
    expect(data.releases[0].name).toBe('HubProxy v1.2.5')
    // 非 uploaded 状态的资产被过滤
    expect(data.releases[0].assets).toHaveLength(1)
    expect(data.releases[0].assets[0]).toEqual({
      name: 'hubproxy-linux-amd64.tar.gz',
      size: 7060000,
      download_count: 379,
      url: 'https://hub.example.com/https://github.com/sky22333/hubproxy/releases/download/v1.2.5/hubproxy-linux-amd64.tar.gz',
    })
  })

  it('仓库格式非法返回 400', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/releases?repo=bad`), makeEnv())
    expect(res.status).toBe(400)
  })

  it('仓库命中黑名单返回 403', async () => {
    const handler = buildHandler(makeFetch({}).fetchFn)
    const res = await handler(
      new Request(`https://${HUB_ENTRY}/api/releases?repo=bad/repo`),
      makeEnv({ REPO_BLACKLIST: 'bad/*' }),
    )
    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: '仓库在黑名单中' })
  })

  it('上游 404 映射为 404 仓库不存在', async () => {
    const handler = buildHandler(makeFetch({ 'api.github.com': { status: 404, body: {} } }).fetchFn)
    const res = await handler(new Request(`https://${HUB_ENTRY}/api/releases?repo=a/b`), makeEnv())
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: '仓库不存在或不可访问' })
  })

  it('配置 GITHUB_TOKEN 时以 Bearer 转发', async () => {
    const { calls, fetchFn } = makeFetch({ 'api.github.com': { body: [] } })
    const handler = buildHandler(fetchFn)
    await handler(new Request(`https://${HUB_ENTRY}/api/releases?repo=a/b`), makeEnv({ GITHUB_TOKEN: 'ghp_x' }))
    expect(calls[0].headers.get('Authorization')).toBe('Bearer ghp_x')
  })

  it('解析结果缓存到 KV：第二次请求命中缓存且不再访问上游', async () => {
    const { calls, fetchFn } = makeFetch({ 'api.github.com': { body: RELEASE_FIXTURE } })
    const handler = buildHandler(fetchFn)
    const env = makeEnv()

    const first = await handler(new Request(`https://${HUB_ENTRY}/api/releases?repo=a/b`), env)
    expect(first.headers.get('X-Cache')).toBe('MISS')
    const second = await handler(new Request(`https://${HUB_ENTRY}/api/releases?repo=a/b`), env)
    expect(second.headers.get('X-Cache')).toBe('HIT')
    expect(calls).toHaveLength(1)
    await expect(second.json()).resolves.toEqual(await first.json())
  })
})
