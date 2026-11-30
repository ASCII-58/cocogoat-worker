const base = process.env.WORKER_URL || 'http://127.0.0.1:8787'
const ok = (cond, msg) => { if (!cond) throw new Error(msg) }
const jsonHeaders = { 'Content-Type': 'application/json' }

// --- status (same-origin region probe) ---
const statusJson = await (await fetch(`${base}/status`)).json()
ok(statusJson.region === 'global', `status region: ${statusJson.region}`)

// --- memo: create / read-once / upstream status ---
const payload = {
    info: { export_app: 'cocogoat', uiaf_version: 'v1.1' },
    list: [{ id: 1, timestamp: 1700000000, current: 1, status: 3 }],
}
const created = await fetch(`${base}/v2/memo?source=test`, {
    method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload),
})
const { key } = await created.json()
ok(created.ok && typeof key === 'string' && key.length === 9, `memo create failed: ${created.status}`)
ok(/^[A-Za-z0-9_-]{9}$/.test(key), `bad key alphabet: ${key}`)

const first = await fetch(`${base}/v2/memo/${key}`)
const firstJson = await first.json()
ok(first.ok && firstJson.id === key, `memo read id mismatch: ${first.status}`)
ok(firstJson.source === 'test' && firstJson.value?.list?.length === 1 && firstJson.last_modified,
    `memo record shape mismatch: ${JSON.stringify(firstJson)}`)

const second = await fetch(`${base}/v2/memo/${key}`)
ok(second.status === 404, `memo should be consumed once, got ${second.status}`)

const upstreamStatus = await (await fetch(`${base}/_upstream/status`)).json()
ok(upstreamStatus.region === 'cn', `upstream status region: ${upstreamStatus.region}`)

// --- dynamic routes ---
const swRegister = await fetch(`${base}/_sw/register`)
ok(swRegister.ok && (await swRegister.text()).includes('manifest registered'), 'sw register failed')
const swMeta = await fetch(`${base}/_sw/meta/registered`)
ok(swMeta.ok && (await swMeta.text()) === 'true', 'sw meta failed')
const ocr = await fetch(`${base}/_sw/resources/ppocr.ort`, { redirect: 'manual' })
ok(ocr.status === 302 && ocr.headers.get('location')?.includes('ppocr.ort'), `ocr redirect failed: ${ocr.status}`)
const health = await (await fetch(`${base}/_health`)).json()
ok(health.ok === true && health.memoDir.includes('MEMOS'), 'health failed')
const shareCfg = await (await fetch(`${base}/_share-config`)).json()
ok(typeof shareCfg.officialOrigin === 'string', 'share config failed')
const ads = await (await fetch(`${base}/_ads`)).json()
ok(Array.isArray(ads.ads), 'ads failed')

// --- SPA fallback ---
const spa = await fetch(`${base}/achievement`)
const spaHtml = await spa.text()
ok(spa.ok && (spaHtml.includes('<div id="toki"') || spaHtml.includes('<div id="vueload"')), 'SPA fallback failed')

console.log('PASS: status, memo create/read-once(shape), upstream status, sw routes, ocr 302, health, share-config, ads, SPA fallback')
