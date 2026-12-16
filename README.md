# cocogoat-worker

将 cocogoat 前端与动态后端部署在同一个 Cloudflare Worker 上，静态资源走 Assets。

## 结构

- `src/worker.js` — Worker 入口：把 Altare 服务器 `/opt/cocogoat/server.js` 的动态路由忠实移植到 Worker（见 `../pages-mvp/lib/handlers.mjs`），Node `fs` 换成 KV。
- `public/` — 服务器 `deploy/` 的完整前端副本（195 文件，含 `.p3.js` 补丁），导入导出界面/逻辑与服务器一致；`index.html` 内联分享码/链接切换、自动/官方/自建来源选择、备份同步，API 走同源。
- `wrangler.jsonc` — Assets 指向 `./public`；KV 绑定 `MEMOS`；`run_worker_first` 列出所有动态路由前缀。
- `scripts/test-memo.mjs` — 端到端验证脚本。
- `scripts/update.mjs` — 自动更新：跟随上游 `gi.cocogoat.cn` 版本重建 `public/` 并部署，带回滚安全网。
- `scripts/index.template.html` — 重建 `index.html` 的模板，内联备份/分享/广告脚本与精致 UI。
- `.github/workflows/update.yml` — GitHub Actions 定时入口（每天 12:35 UTC+8，完全脱离 PC）。

## 动态路由

| 路径 | 说明 |
| --- | --- |
| `POST /v2/memo?source=...` | 创建分享，body 为 UIAF JSON，返回 `{ "key": "9位码" }`。记录形状 `{ id, source, value, last_modified }`，TTL 7 天。 |
| `GET /v2/memo/{key}` | 读取分享，返回整条记录（含 `id`）。**本地读取后立即删除**（一次性），保持"每个链接只能导入一次"。 |
| `GET /v2/memo/...?store=official` | 转发到官方后端（`77.cocogoat.work` 与 `77.cocogoat.cn` 同一存储：Worker 出口访问前者常被限流 429、访问后者约一半 522，因此顺序交替重试，最多 8 次 / 25 秒）；`store=local` 只读本地、未命中即 404；默认 `auto` 先本地后官方。 |
| `GET /status` | 同源 API 区域探测，返回 `region: "global"`。 |
| `GET /_upstream/status` / `/_upstream77/status` | 强制前端落在 `region: "cn"` 的上游探测。 |
| `/_upstream/*` | 反向代理到官方后端；GET/HEAD 走双入口顺序重试，其它方法单次转发。 |
| `/_sw/resources/*` / `/_sw/ocr/*` | 8 个已知 OCR 模型 302 到国内 CDN；其余 404。 |
| `/_sw/register`、`/_sw/meta/registered`、`/_sw/meta/resources` | Service Worker 注册与缓存清单。 |
| `/_health`、`/_ads`、`/_share-config`、`/_backup/*`、`/_upstream-sentry/*` | 健康检查、配置、备份、崩溃上报黑洞。 |

memo key 用 base64url 生成（9 位，含大小写/数字/`-`/`_`），校验 `^[A-Za-z0-9_-]{1,64}$`。

**与权威服务器的刻意差异**：本地 memo 读取后删除（服务器/官方不删）；`/status` 保留 `region: "global"`（当前前端用同源 `/status` 探测，官方地址在 `memoService.ts` 中硬编码）。KV 为最终一致，极端并发下一次性语义可能读到两次。

## 本地运行

```bash
npx wrangler dev --port 8787
node scripts/test-memo.mjs               # 另开一个终端
```

访问 `http://127.0.0.1:8787/achievement` 验证服务器同款前端与 SPA fallback。

## 部署

本地 KV 由 Wrangler 自动创建。部署前需先创建生产 KV namespace 并把 id 写入 `wrangler.jsonc`：

```bash
npx wrangler kv namespace create MEMOS
```

已部署到 `https://cocogoat.ascii58.dpdns.org`（KV namespace `MEMOS` id 已写入 `wrangler.jsonc`）。注意：`wrangler dev` 会连到同一个生产 KV。

## 自动更新

已用 **GitHub Actions** 实现定时，完全脱离 PC：每天 `12:35 UTC+8`（workflow 里是 `35 4 * * *` UTC）运行 `.github/workflows/update.yml`，在云端 checkout 仓库、装 Node 24 与 wrangler、跑 `node scripts/update.mjs --auto`，检查上游 `gi.cocogoat.cn/index.json` 的 build。也可在 Actions 页面手动触发（workflow_dispatch）。需要仓库 Secret `CLOUDFLARE_API_TOKEN`（ Workers Scripts 编辑权限）与 `CLOUDFLARE_ACCOUNT_ID`。

- 无新版本：静默退出。
- 有新版本：下载上游清单 → 离线补丁（同源化 API、Sentry 黑洞、分享码双来源）→ 用模板重建 `index.html` → 安全网校验 → 备份旧 `public/` → 换入 → `wrangler deploy` → 线上验证 `/` 与 `/_health`；任何一步失败自动回滚。
- **安全网**（来自服务器版经验）：改写后的资源必须仍含 `/v2/memo`、`endpoint:"local"`、`fetch('/_ads'`、`__ccPickStore`、`__ccShareOrigin`，分享补丁 chunk 必须接入 webpack 映射；否则判定上游结构变化，放弃更新。
- 10 分钟文件锁防止重入；旧版本保留最近 3 份于 `backup/`；日志见 Actions 运行记录。

手动操作：

```bash
node scripts/update.mjs --check        # 只查版本 UP_TO_DATE / UPDATE_AVAILABLE
node scripts/update.mjs --auto         # 定时任务同款（无更新静默）
node scripts/update.mjs --force --build-only  # 强制重建到 public.staging/ 并校验，不部署
node scripts/update.mjs --force        # 强制重建并部署
```

上游结构大幅变化导致补丁失效时，脚本会自动回滚并报错；需要人工核对 `patch()` 与 `scripts/index.template.html`（尤其是分享补丁 chunk 的 hash 映射）。
