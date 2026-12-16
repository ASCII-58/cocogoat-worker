// Faithful port of the Altare /opt/cocogoat/server.js dynamic routes to a
// Cloudflare Worker (see pages-mvp/lib/handlers.mjs). Node `fs` is replaced by
// KV; response shapes/headers match the original server. The one deliberate
// difference: local memo reads consume the key, preserving this worker's
// "每个分享链接只能导入一次" contract.

// The official API has two entrances over one shared store: 77.cocogoat.work
// answers fast but Cloudflare's shared egress IPs get 429 on POST, while
// 77.cocogoat.cn is healthy yet roughly half of Worker subrequests to it die
// with 522. Retry sequentially, alternating entrances, within one budget.
const UPSTREAM_ORIGINS = ['https://77.cocogoat.work', 'https://77.cocogoat.cn']
const UPSTREAM_ATTEMPTS = 8
const UPSTREAM_BUDGET_MS = 25000
const UPSTREAM_TIMEOUT_MS = 8000
const UPSTREAM_RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524])
const OFFICIAL_ORIGIN = 'https://cocogoat.work/'
const BODY_LIMIT = 20 * 1024 * 1024
const MEMO_TTL_SECONDS = 60 * 60 * 24 * 7

// Exact CDN map from the Altare server. All 8 known models are 302'd to a
// mainland-fast CDN; names outside this map return 404 (Workers have no local
// binaries to serve).
const OCR_CDN = {
    'opencv-normal.wasm': 'https://npm.elemecdn.com/@yuehaiteam/cocogoat-resources@1.0.5/opencv-normal.wasm',
    'opencv-simd.wasm': 'https://npm.elemecdn.com/@yuehaiteam/cocogoat-resources@1.0.5/opencv-simd.wasm',
    'ppocr.ort': 'https://npm.elemecdn.com/@yuehaiteam/cocogoat-resources@1.0.5/ppocr.ort.as.wasm',
    'yas.ort': 'https://npm.elemecdn.com/@yuehaiteam/cocogoat-resources@1.0.5/yas.ort.as.wasm',
    'ort-wasm.wasm': 'https://cdn.npmmirror.com/packages/onnxruntime-web/1.10.0/files/dist/ort-wasm.wasm',
    'ort-wasm-simd.wasm': 'https://cdn.npmmirror.com/packages/onnxruntime-web/1.10.0/files/dist/ort-wasm-simd.wasm',
    'ort-wasm-threaded.wasm': 'https://cdn.npmmirror.com/packages/onnxruntime-web/1.10.0/files/dist/ort-wasm-threaded.wasm',
    'ort-wasm-simd-threaded.wasm': 'https://cdn.npmmirror.com/packages/onnxruntime-web/1.10.0/files/dist/ort-wasm-simd-threaded.wasm',
}

const send = (body, status = 200, type = 'text/plain; charset=utf-8', extra = {}) =>
    new Response(body, { status, headers: { 'Content-Type': type, ...extra } })
const sendJson = (obj, status = 200, extra = {}) =>
    send(JSON.stringify(obj), status, 'application/json; charset=utf-8', extra)

function cloudflareKv(env) {
    const kv = env.MEMOS
    return {
        get: (key) => kv.get(key),
        put: (key, value, options) => kv.put(key, value, options),
        del: (key) => kv.delete(key),
    }
}

async function readJson(kv, key, fallback) {
    const raw = await kv.get(key)
    if (raw == null) return fallback
    try {
        return JSON.parse(raw)
    } catch {
        return fallback
    }
}

async function collectBody(request) {
    const buf = await request.arrayBuffer()
    if (buf.byteLength > BODY_LIMIT) return null
    return new TextDecoder().decode(buf)
}

function newKey() {
    const bytes = crypto.getRandomValues(new Uint8Array(9))
    let bin = ''
    for (const b of bytes) bin += String.fromCharCode(b)
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 9)
}

function upstreamOrigins(env) {
    return [...new Set([env.UPSTREAM_CN, ...UPSTREAM_ORIGINS].filter(Boolean))]
}

async function fetchUpstream(env, pathAndQuery, init) {
    const origins = upstreamOrigins(env)
    const deadline = Date.now() + UPSTREAM_BUDGET_MS
    let lastRes
    let lastErr
    for (let attempt = 0; attempt < UPSTREAM_ATTEMPTS && Date.now() < deadline; attempt++) {
        const origin = origins[attempt % origins.length]
        try {
            const res = await fetch(origin + pathAndQuery, {
                ...init,
                signal: AbortSignal.timeout(Math.min(UPSTREAM_TIMEOUT_MS, deadline - Date.now())),
            })
            if (!UPSTREAM_RETRYABLE.has(res.status)) return res
            lastRes = res
        } catch (e) {
            lastErr = e
        }
    }
    if (lastRes) return lastRes
    throw lastErr
}

async function forwardMemo(request, pathAndQuery, body, env) {
    const headers = {
        'content-type': 'application/json',
        origin: 'https://cocogoat.work',
        referer: 'https://cocogoat.work/',
        'accept-encoding': 'identity',
    }
    if (body) headers['content-length'] = String(new TextEncoder().encode(body).length)
    try {
        const res = await fetchUpstream(env, pathAndQuery, {
            method: request.method,
            headers,
            body: request.method === 'GET' || request.method === 'HEAD' ? undefined : body || undefined,
            redirect: 'manual',
        })
        return new Response(res.body, {
            status: res.status || 502,
            headers: {
                'Content-Type': res.headers.get('content-type') || 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
            },
        })
    } catch (e) {
        return sendJson({ error: String(e) }, 502)
    }
}

async function handleMemo(request, rest, query, kv, env) {
    const store = (query.get('store') || 'auto').toLowerCase()
    if (rest === '' || rest === '/') {
        if (request.method !== 'POST') return sendJson({ error: 'method not allowed' }, 405)
        const body = await collectBody(request)
        if (body === null) return sendJson({ error: 'too large' }, 413)
        if (store === 'official') {
            const q = new URLSearchParams(query)
            q.delete('store')
            const s = q.toString()
            return forwardMemo(request, '/v2/memo' + (s ? '?' + s : ''), body, env)
        }
        let memo
        try {
            memo = JSON.parse(body)
        } catch {
            return sendJson({ error: 'bad json' }, 400)
        }
        if (!memo || typeof memo !== 'object') return sendJson({ error: 'bad memo' }, 400)
        let key = newKey()
        for (let attempt = 0; attempt < 8; attempt++) {
            if ((await kv.get(`memo:${key}`)) == null) break
            key = newKey()
        }
        const record = {
            id: key,
            source: query.get('source') || '分享链接',
            value: memo,
            last_modified: new Date().toISOString(),
        }
        await kv.put(`memo:${key}`, JSON.stringify(record), { expirationTtl: MEMO_TTL_SECONDS })
        return sendJson({ key })
    }

    const key = rest.replace(/^\//, '').split('?')[0]
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) return sendJson({ error: 'bad key' }, 400)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return sendJson({ error: 'method not allowed' }, 405)
    }
    if (store === 'official') return forwardMemo(request, '/v2/memo/' + key, null, env)
    const record = await readJson(kv, `memo:${key}`, null)
    if (record) {
        // One-shot: consume the key after a successful local read.
        await kv.del(`memo:${key}`)
        return sendJson(record, 200, { 'Cache-Control': 'no-store' })
    }
    if (store === 'local') return sendJson({ error: 'memo not found' }, 404)
    return forwardMemo(request, '/v2/memo/' + key, null, env)
}

async function proxyUpstream(request, p, env) {
    try {
        new URL(upstreamOrigins(env)[0] + p)
    } catch {
        return send('bad upstream path', 400)
    }
    const headers = new Headers()
    for (const [name, value] of request.headers) {
        if (!['host', 'connection', 'content-length', 'accept-encoding'].includes(name.toLowerCase())) {
            headers.set(name, value)
        }
    }
    headers.set('origin', 'https://cocogoat.work')
    headers.set('accept-encoding', 'identity')
    try {
        const init = {
            method: request.method,
            headers,
            body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
            redirect: 'manual',
        }
        // Retrying unknown POSTs could duplicate side effects; only idempotent reads hedge.
        const res = ['GET', 'HEAD'].includes(request.method)
            ? await fetchUpstream(env, p, init)
            : await fetch(upstreamOrigins(env)[0] + p, init)
        return new Response(res.body, {
            status: res.status || 502,
            headers: {
                'Content-Type': res.headers.get('content-type') || 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
            },
        })
    } catch (e) {
        return sendJson({ error: String(e) }, 502)
    }
}

function serveOcrResource(name, request) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return send('bad resource name', 400)
    const cdn = OCR_CDN[name]
    if (cdn) {
        // Auth server sends a bare 302 with no body and no Content-Type.
        return new Response(null, {
            status: 302,
            headers: {
                Location: cdn,
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*',
            },
        })
    }
    return send('[cocogoat-sw]Error: Not Found', 404)
}

export async function handle(request, kv, env = {}) {
    const url = new URL(request.url, 'http://localhost')
    const p = decodeURIComponent(url.pathname)
    const query = url.searchParams
    const method = request.method.toUpperCase()

    // The current frontend probes same-origin /status to pick its API region.
    if (p === '/status') {
        return sendJson({ msg: 'cocogoat worker ready', typ: 'success', smsg: '', region: 'global' })
    }

    if (p.startsWith('/_upstream-sentry/')) return sendJson({})

    // 备份接口已移除；该全局 KV 备份曾把用户 localStorage 暴露给无 cookie 访问者。
    if (p.startsWith('/_backup/')) return send('not found', 404)

    // Memo API: accept bare /v2/memo and both upstream prefixes the client builds.
    const memoMatch = p.match(/^(?:\/_upstream77|\/_upstream)?(\/v2\/memo(?:\/.*)?)$/)
    if (memoMatch) return handleMemo(request, memoMatch[1].slice('/v2/memo'.length), query, kv, env)

    // Status probe: forces the client to settle on /_upstream (region=cn).
    if (p === '/_upstream/status' || p === '/_upstream77/status') {
        return sendJson({ msg: '', region: 'cn', smsg: '', sr: {}, alert: false, typ: 'info', client: 'default' })
    }

    if (p.startsWith('/_upstream')) return proxyUpstream(request, p.slice('/_upstream'.length), env)

    if (p === '/_health' && method === 'GET') {
        const v = env.VERSION || {}
        return sendJson({
            ok: true,
            build: v.build || 'cocogoat-worker',
            app: v.app || 'cocogoat',
            updatedAt: v.updatedAt || null,
            memoDir: '(cloudflare-kv:MEMOS)',
        })
    }

    if (p === '/_ads' && method === 'GET') {
        return sendJson(await readJson(kv, 'config:ads', { enabled: false, ads: [] }), 200, {
            'Cache-Control': 'no-store',
        })
    }

    if (p === '/_share-config' && method === 'GET') {
        const cfg = await readJson(kv, 'config:share', {})
        const origin =
            cfg && typeof cfg.officialOrigin === 'string' && cfg.officialOrigin
                ? cfg.officialOrigin
                : OFFICIAL_ORIGIN
        return sendJson({ officialOrigin: origin }, 200, { 'Cache-Control': 'no-store' })
    }

    if (p.startsWith('/_sw/resources/')) return serveOcrResource(p.slice('/_sw/resources/'.length), request)
    if (p.startsWith('/_sw/ocr/')) return serveOcrResource(p.slice('/_sw/ocr/'.length), request)
    if (p === '/_sw/register') return send('[cocogoat-sw] manifest registered')
    if (p === '/_sw/meta/registered' || p === '/_sw/meta/resources') {
        const registered = p.endsWith('registered')
        return send(registered ? 'true' : '{}', 200,
            registered ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8')
    }

    // Everything else is static — let Workers Assets handle it.
    return null
}

export default {
    async fetch(request, env) {
        const kv = cloudflareKv(env)
        const res = await handle(request, kv, env)
        if (res) return res
        const asset = await env.ASSETS.fetch(request)
        const pathname = new URL(request.url).pathname
        if (pathname === '/static/sw.js' || pathname === '/sw.js') {
            if (!asset.ok) return asset
            const headers = new Headers(asset.headers)
            headers.set('Service-Worker-Allowed', '/')
            return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers })
        }
        return asset
    },
}