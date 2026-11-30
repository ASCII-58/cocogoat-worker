import fs from 'node:fs'
const cfg = process.env.APPDATA + '\\xdg.config\\.wrangler\\config\\default.toml'
const m = fs.readFileSync(cfg, 'utf8').match(/(?:oauth_token|api_token)\s*=\s*['"]([^'"]+)['"]/)
if (!m) { console.log('NO_TOKEN'); process.exit(0) }
const h = { Authorization: 'Bearer ' + m[1] }
const A = 'f0d8f6d4784027a73c1b49a28078e44f'
const urls = [
  ['user', 'https://api.cloudflare.com/client/v4/user'],
  ['acct-orders', `https://api.cloudflare.com/client/v4/accounts/${A}/orders`],
  ['billing-sub', `https://api.cloudflare.com/client/v4/accounts/${A}/billing/subscription`],
  ['workers-account-settings', `https://api.cloudflare.com/client/v4/accounts/${A}/workers/account-settings`],
  ['zones-plan', 'https://api.cloudflare.com/client/v4/zones/7dd4dc361d506aa1c343a67e69072f2d'],
]
for (const [label, url] of urls) {
  try {
    const j = await (await fetch(url, { headers: h })).json()
    const r = j.result
    const out = label === 'zones-plan'
      ? { plan: r?.plan, errors: j.errors?.map(e => e.message) }
      : label === 'user'
        ? { id: r?.id, email: r?.email, two_factor: r?.two_factor_authentication_enabled, errors: j.errors?.map(e => e.message) }
        : { result: r, errors: j.errors?.map(e => e.message) }
    console.log(label + ': ' + JSON.stringify(out).slice(0, 600))
  } catch (e) { console.log(label + ' ERR ' + e.message) }
}
