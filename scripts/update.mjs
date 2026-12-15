/* cocogoat-worker 自动更新
 * 用法：
 *   node scripts/update.mjs           检查线上版本，有更新就重建 public/ 并部署
 *   node scripts/update.mjs --check   只打印 UP_TO_DATE / UPDATE_AVAILABLE
 *   node scripts/update.mjs --auto    无更新静默退出（定时任务用）
 *   node scripts/update.mjs --force   忽略版本比较，强制重建并部署
 *   node scripts/update.mjs --build-only  只重建到 public.staging/ 并校验，不换入、不部署
 *
 * 流程：拉 https://gi.cocogoat.cn/index.json → 下载 sw 清单里的静态资源 →
 * 离线补丁（同源化 API、Sentry 黑洞、分享码双来源）→ 用 scripts/index.template.html
 * 重建带内联备份/分享/广告脚本的 index.html → 校验（含分享安全网）→ 备份旧 public/
 * → 换入新 public/ → wrangler deploy → 线上验证；任何一步失败自动回滚。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const STAGING = path.join(ROOT, 'public.staging');
const BACKUP = path.join(ROOT, 'backup');
const TEMPLATE = path.join(ROOT, 'scripts', 'index.template.html');
const LOG = path.join(ROOT, 'update.log');
const LOCK = path.join(ROOT, 'update.lock');
const BASE = 'https://gi.cocogoat.cn';
const INDEX_URL = BASE + '/index.json';
const DEPLOY_URL = 'https://cocogoat.ascii58.dpdns.org';
const PATCH_TAG = 'p10';

const CHECK = process.argv.includes('--check');
const AUTO = process.argv.includes('--auto');
const FORCE = process.argv.includes('--force');
const BUILD_ONLY = process.argv.includes('--build-only');
const TEXT_RE = /\.(js|css|json|html|htm|txt|map|svg)$/i;

function log(...a) {
  const line = '[' + new Date().toISOString() + '] ' + a.join(' ');
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
}
function fail(msg) { log('ERROR ' + msg); throw new Error(msg); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function get(url, binary = false, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://cocogoat.work/' },
        signal: AbortSignal.timeout(30000)
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      return binary ? Buffer.from(await r.arrayBuffer()) : await r.text();
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(700 * (i + 1));
    }
  }
  throw last;
}

function base36(s) {
  let v = 0;
  for (const c of s) {
    const d = /[0-9]/.test(c) ? +c : c.charCodeAt(0) - 87;
    v = v * 36 + d;
  }
  return v;
}

/* 与服务器版一致的离线补丁：
 *  1) 资源根路径 https://gi.cocogoat.cn -> /（同源）
 *  2) 业务 API https://77.cocogoat.cn -> /_upstream（worker 自己处理）
 *  3) https://77.cocogoat.work -> /_upstream77
 *  4) Sentry 上报 -> /_upstream-sentry 黑洞
 *  5) 分享码双来源：导出问存哪、链接 base 跟着选、导入按来源取
 */
function patch(text) {
  const before = text;
  text = text.split('https://gi.cocogoat.cn').join('');
  text = text.split('https://77.cocogoat.cn').join('/_upstream');
  text = text.split('https://77.cocogoat.work').join('/_upstream77');
  text = text.replace(/https:\/\/[a-f0-9]+@cd2-big\.cocogoat\.cn:11443/g, '/_upstream-sentry');
  text = text.split('https://cd2-big.cocogoat.cn:11443').join('/_upstream-sentry');
  text = text.split('showads:!0').join('showads:!1');
  // 已知良好部署版用 /_sw/ocr/ 前缀（worker 同时兼容 /_sw/resources/），
  // 归一化保证重建结果与已验证的线上版本一致。
  text = text.split('/_sw/resources/').join('/_sw/ocr/');
  // 去掉打包时烧死的失效 OCR CDN 探测项（404 / 连接关闭 / 证书错误），
  // 只留可用的 npm.elemecdn.com，避免 HEAD 探测超时拖慢 OCR 资源初始化。
  const cdnList = text.match(/JSON\.parse\('(\[[^']*"tag":"ort"[^']*\])'\)/);
  if (cdnList) {
    try {
      const list = JSON.parse(cdnList[1]);
      const kept = list.filter(x => typeof x.prefix === 'string' && x.prefix.includes('npm.elemecdn.com'));
      if (kept.length && kept.length !== list.length) {
        text = text.replace(cdnList[0], "JSON.parse('" + JSON.stringify(kept) + "')");
      }
    } catch {}
  }
  // 删除当前用户后不留幽灵占位行：loadAllUsers 不再为已删的 currentUser 造“默认”行，
  // delUser 删除当前用户时切到第一个真实存在的账号，没有则留空而不是残留 uid。
  const ghost =
    'return e.find((e=>e===h.value))||t.unshift({id:h.value,name:"默认",avatar:"traveler"}),t';
  if (text.includes(ghost)) {
    text = text.split(ghost).join('return t');
  }
  const ghostDel = '_.Ny.value=_.q_.value[0].id';
  if (text.includes(ghostDel)) {
    text = text.split(ghostDel).join('_.Ny.value=(_.q_.value.find((u=>u.id!==e.id))||{id:"empty-uid"}).id');
  }
  if (text.includes('"/v2/memo?source=')) {
    text = text.split('"/v2/memo?source=分享链接"').join('"/v2/memo?source=分享链接&store="+await window.__ccMemoStoreArg()');
    text = text.split('{memo:n.key}),location.href).toString()').join('{memo:n.key}),window.__ccShareOrigin()).toString()');
    text = text.split('"/v2/memo/"+e').join('"/v2/memo/"+e+"?store="+(window.__ccMemoStore||"auto")');
    text = text.split('console.error(t),Va.df.error("分享失败，请稍后再试")')
      .join('console.error(t),t&&t.__ccCancel?0:Va.df.error("分享失败，请稍后再试")');
  }
  // 成就高级筛选（原生栏内联）：性质/状态/显隐多选 + 独立反选 + 本地持久化；锚点不唯一则跳过，校验段兜底拦截
  {
    const repAch = (from, to) => {
      if (text.split(from).length - 1 === 1) text = text.split(from).join(to);
    };
    repAch("))),M=(0,i.KR)([]),$=(0,i.KR)([]),L=e=>d.value[e]&&d.value[e].status>Be.OX.ACHIEVEMENT_UNFINISHED,x=(0,i.KR)([]);(0,o.wB)([p,A],(()=>{x.value=[]}));", ")));const __ccAF={nature:(0,i.KR)([]),natureInv:(0,i.KR)(!1),st:(0,i.KR)([]),stInv:(0,i.KR)(!1),vis:(0,i.KR)([]),visInv:(0,i.KR)(!1)};const __ccWhite={COMBAT_CONFIG_COMMON:1,MP_KILL_MONSTER_NUM:1,MP_KILL_MONSTER_ID_NUM:1,ELEMENT_REACTION_TIMELIMIT_KILL_NUM:1,ELEMENT_REACTION_TIMELIMIT_NUM:1,COMBAT_MULTICOND_CONFIG_COMMON:1,BATTLE_FOR_MONSTER_DIE_AND:1,BATTLE_FOR_MONSTER_DIE_OR:1,KILLED_BY_SPECIFIC_ABILITY:1,KILLED_BY_CERTAIN_MONSTER:1,VEHICLE_KILLED_BY_MONSTER:1,ATTACK_TAG_TIMELIMIT_KILL_NUM:1,HUNTING_FINISH_NUM:1,DONE_TOWER_UNHURT:1,DONE_TOWER_STARS:1,FINISH_TOWER_LEVEL:1,DONE_DUNGEON_WITH_SAME_ELEMENT_AVATARS:1,DONE_TOWER_GADGET_UNHURT:1,FINISH_CHALLENGE_IN_DURATION:1,MAX_CRITICAL_DAMAGE:1,CUR_AVATAR_HURT_BY_SPECIFIC_ABILITY:1};const __ccKw=[\"击败\",\"击杀\",\"讨伐\",\"消灭\",\"击破\",\"战胜\",\"破坏\"];const __ccTail=e=>{let t=e;while(t.postStage){const n=A.value.achievements.find((x=>x.id===t.postStage));if(n)t=n;else break}return t};const __ccState=e=>{const t=__ccTail(e),f=d.value[t.id];if(!f)return \"unfin\";if(f.status>Be.OX.ACHIEVEMENT_UNFINISHED)return \"done\";const hasP=f.partial&&Object.keys(f.partial).some((k=>f.partial[k]>0));return hasP||(f.current||0)>0?\"prog\":\"unfin\"};const __ccIsFight=e=>{const ty=e.trigger&&e.trigger.type||\"\";if(__ccWhite[ty])return 1;if(ty.indexOf(\"ROLE_COMBAT\")===0||ty.indexOf(\"GCG\")===0)return 0;const t=((Xe.Ru.amos[e.name]||\"\")+\" \"+(Xe.Ru.amos[e.desc]||\"\"));for(let i=0;i<__ccKw.length;i++)if(t.indexOf(__ccKw[i])>=0)return 1;return 0};const __ccHit=(sel,inv,v)=>{if(!sel||!sel.length)return 1;const has=sel.indexOf(v)>=0;return inv?!has:has};const M=(0,i.KR)([]),$=(0,i.KR)([]),L=e=>d.value[e]&&d.value[e].status>Be.OX.ACHIEVEMENT_UNFINISHED,x=(0,i.KR)([]);(0,o.wB)([p,A],(()=>{x.value=[]}));(0,o.wB)([__ccAF.nature,__ccAF.natureInv,__ccAF.st,__ccAF.stInv,__ccAF.vis,__ccAF.visInv,$,M],(()=>{x.value=[]}));(0,o.wB)([__ccAF.nature,__ccAF.natureInv,__ccAF.st,__ccAF.stInv,__ccAF.vis,__ccAF.visInv],(()=>{try{localStorage.setItem(\"cocogoat.achFilter.v1\",JSON.stringify({nature:__ccAF.nature.value,natureInv:__ccAF.natureInv.value,st:__ccAF.st.value,stInv:__ccAF.stInv.value,vis:__ccAF.vis.value,visInv:__ccAF.visInv.value}))}catch(e){}}));try{const __ccSaved=JSON.parse(localStorage.getItem(\"cocogoat.achFilter.v1\")||\"null\");if(__ccSaved){if(Array.isArray(__ccSaved.nature))__ccAF.nature.value=__ccSaved.nature;if(Array.isArray(__ccSaved.st))__ccAF.st.value=__ccSaved.st;if(Array.isArray(__ccSaved.vis))__ccAF.vis.value=__ccSaved.vis;__ccAF.natureInv.value=!!__ccSaved.natureInv;__ccAF.stInv.value=!!__ccSaved.stInv;__ccAF.visInv.value=!!__ccSaved.visInv}}catch(e){}const __ccClear=()=>{__ccAF.nature.value=[];__ccAF.st.value=[];__ccAF.vis.value=[];__ccAF.natureInv.value=!1;__ccAF.stInv.value=!1;__ccAF.visInv.value=!1};const __ccHas=(0,i.KR)(!1);(0,o.wB)([__ccAF.nature,__ccAF.natureInv,__ccAF.st,__ccAF.stInv,__ccAF.vis,__ccAF.visInv],()=>{__ccHas.value=!!(__ccAF.nature.value.length||__ccAF.st.value.length||__ccAF.vis.value.length||__ccAF.natureInv.value||__ccAF.stInv.value||__ccAF.visInv.value)},{immediate:!0});window.__ccAchFilter=__ccAF;"); // achRefs
    repAch("const a=$.value.map((e=>\"MQ\"===e?\"\":e));return a.length>0&&(e=e.filter((e=>a.includes(A.value.quest[e.id])))),M.value.length>0&&(e=e.filter((e=>M.value.includes(ea[e.id]||0)))),p.value&&(", "const a=$.value.map((e=>\"MQ\"===e?\"\":e));(function(){if(!__ccAF)return;if(__ccAF.nature.value&&__ccAF.nature.value.length){const inv=!!__ccAF.natureInv.value;e=e.filter((x=>__ccHit(__ccAF.nature.value,inv,__ccIsFight(x)?\"fight\":\"normal\")))}if(__ccAF.st.value&&__ccAF.st.value.length){const inv=!!__ccAF.stInv.value;e=e.filter((x=>__ccHit(__ccAF.st.value,inv,__ccState(x))))}if(__ccAF.vis.value&&__ccAF.vis.value.length){const inv=!!__ccAF.visInv.value;e=e.filter((x=>__ccHit(__ccAF.vis.value,inv,x.hidden?\"hidden\":\"shown\")))}})();return a.length>0&&(e=e.filter((e=>a.includes(A.value.quest[e.id])||a.includes(\"__NONE__\")&&!A.value.quest[e.id]))),M.value.length>0&&(e=e.filter((e=>M.value.includes(ea[e.id]||0)))),p.value&&("); // achFilter
    repAch("(0,o.bF)(S,{value:\"AQ\",label:\"魔神任务\"})])),_:1},8,[\"modelValue\"])", "(0,o.bF)(S,{value:\"AQ\",label:\"魔神任务\"}),(0,o.bF)(S,{value:\"LQ\",label:\"邀约任务\"}),(0,o.bF)(S,{value:\"__NONE__\",label:\"无关联任务\"})])),_:1},8,[\"modelValue\"]),(0,o.bF)(I,{modelValue:e.ccNature,\"onUpdate:modelValue\":t[20]||(t[20]=t=>e.ccNature=t),multiple:\"\",clearable:\"\",\"collapse-tags\":\"\",\"collapse-tags-tooltip\":\"\",class:\"status-nature\",placeholder:\"性质\"},{default:(0,o.k6)((()=>[(0,o.bF)(S,{value:\"fight\",label:\"打怪\"}),(0,o.bF)(S,{value:\"normal\",label:\"普通\"})])),_:1},8,[\"modelValue\"]),(0,o.bF)(I,{modelValue:e.ccState,\"onUpdate:modelValue\":t[21]||(t[21]=t=>e.ccState=t),multiple:\"\",clearable:\"\",\"collapse-tags\":\"\",\"collapse-tags-tooltip\":\"\",class:\"status-state\",placeholder:\"状态\"},{default:(0,o.k6)((()=>[(0,o.bF)(S,{value:\"unfin\",label:\"未完成\"}),(0,o.bF)(S,{value:\"prog\",label:\"进行中\"}),(0,o.bF)(S,{value:\"done\",label:\"已完成\"})])),_:1},8,[\"modelValue\"]),(0,o.bF)(I,{modelValue:e.ccVis,\"onUpdate:modelValue\":t[22]||(t[22]=t=>e.ccVis=t),multiple:\"\",clearable:\"\",\"collapse-tags\":\"\",\"collapse-tags-tooltip\":\"\",class:\"status-vis\",placeholder:\"显隐\"},{default:(0,o.k6)((()=>[(0,o.bF)(S,{value:\"shown\",label:\"显示成就\"}),(0,o.bF)(S,{value:\"hidden\",label:\"隐藏成就\"})])),_:1},8,[\"modelValue\"])"); // typeOpts
    repAch("t[13]=t=>e.hideFinished=t),label:\"隐藏已完成\",size:\"large\"},null,8,[\"modelValue\"])])", "t[13]=t=>e.hideFinished=t),label:\"隐藏已完成\",size:\"large\"},null,8,[\"modelValue\"])]),(0,o.Lk)(\"div\",{class:\"cc-ach-bar\",style:{flexBasis:\"100%\",height:\"0\"}},null),(0,o.Lk)(\"div\",De,[(0,o.bF)(A,{modelValue:e.ccNatureInv,\"onUpdate:modelValue\":t[23]||(t[23]=t=>e.ccNatureInv=t),label:\"反选性质\",size:\"large\"},null,8,[\"modelValue\"])]),(0,o.Lk)(\"div\",De,[(0,o.bF)(A,{modelValue:e.ccStateInv,\"onUpdate:modelValue\":t[24]||(t[24]=t=>e.ccStateInv=t),label:\"反选状态\",size:\"large\"},null,8,[\"modelValue\"])]),(0,o.Lk)(\"div\",De,[(0,o.bF)(A,{modelValue:e.ccVisInv,\"onUpdate:modelValue\":t[25]||(t[25]=t=>e.ccVisInv=t),label:\"反选显隐\",size:\"large\"},null,8,[\"modelValue\"])]),e.ccHas?((0,o.uX)(),(0,o.CE)(\"button\",{class:\"cc-ach-clear\",onClick:t[26]||(t[26]=t=>e.ccClear&&e.ccClear())},\"清除性质/状态/显隐筛选\")):(0,o.Q3)(\"\",!0)"); // invSwitches
    repAch("\"modelValue\"])]))]),(0,o.Lk)(\"div\",{class:(0,r.C4)([\"right\"", "\"modelValue\"])])),e.currentAch&&e.currentAch.length?(0,o.Q3)(\"\",!0):((0,o.uX)(),(0,o.CE)(\"div\",{class:\"cc-ach-empty\",style:{flexBasis:\"100%\",padding:\"8px 4px\"}},\"无符合当前筛选的成就，改一下条件或点上方清除\"))]),(0,o.Lk)(\"div\",{class:(0,r.C4)([\"right\""); // achEmpty
    repAch("statusQuest:$,statusVersion:M,", "statusQuest:$,statusVersion:M,ccNature:__ccAF.nature,ccNatureInv:__ccAF.natureInv,ccState:__ccAF.st,ccStateInv:__ccAF.stInv,ccVis:__ccAF.vis,ccVisInv:__ccAF.visInv,ccClear:__ccClear,ccHas:__ccHas,"); // returnFields
    repAch("x.value=e.map((e=>e.id))", "e.length?x.value=e.map((e=>e.id)):x.value.length&&(x.value=[])");
  }
  return { text, changed: text !== before };
}

function writeFile(rel, data) {
  const dst = path.join(STAGING, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, data);
}
function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(PUBLIC, 'version.json'), 'utf8')); }
  catch { return { build: 'unknown', app: 'unknown' }; }
}

async function pool(items, limit, worker) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const n = i++;
      await worker(items[n], n);
    }
  }));
}

const HEADERS_CONTENT =
  '# 哈希命名的静态资源长缓存：文件名带哈希、内容不变，浏览器直接用本地副本，少一次往返校验。\n' +
  '# 例外（sw.js / version.json）：必须立刻生效（SW 更新、版本探测），保持短缓存。\n' +
  '/static/*\n  Cache-Control: public, max-age=31536000, immutable\n\n' +
  '/static/sw.js\n  Cache-Control: no-cache, must-revalidate\n\n' +
  '/sw.js\n  Cache-Control: no-cache, must-revalidate\n\n' +
  '/version.json\n  Cache-Control: no-cache, must-revalidate\n\n' +
  '/manifest.json\n  Cache-Control: public, max-age=86400\n';

function buildIndex(buildRaw, cssList, vendors, app) {
  const tpl = fs.readFileSync(TEMPLATE, 'utf8');
  const links = cssList.map(c => '<link rel="stylesheet" href="/' + c + '"/>').join('\n');
  return tpl
    .replace('<!--CSS_LINKS-->', links)
    .replace('__BUILD_DECIMAL__', String(base36(buildRaw)))
    .replace('__VENDORS__', vendors)
    .replace('__APP__', app);
}

async function main() {
  if (fs.existsSync(LOCK)) {
    const age = Date.now() - fs.statSync(LOCK).mtimeMs;
    if (age < 10 * 60 * 1000) { log('另一轮更新仍在进行（lock ' + Math.round(age / 1000) + 's），跳过'); return; }
  }
  fs.writeFileSync(LOCK, String(process.pid));
  fs.mkdirSync(BACKUP, { recursive: true });

  try {
    const local = readVersion();
    log('本地 build=' + local.build + ' app=' + local.app);
    const idx = JSON.parse(await get(INDEX_URL));
    const [buildRaw, scripts, styles, swManifest] = idx;
    if (!buildRaw || !Array.isArray(scripts) || !swManifest) fail('index.json 结构异常: ' + String(idx).slice(0, 200));
    log('线上 build=' + buildRaw + ' app=' + scripts[scripts.length - 1] + ' sw=' + swManifest);

    const upToDate = buildRaw === local.build;
    if (CHECK) { console.log(upToDate ? 'UP_TO_DATE' : 'UPDATE_AVAILABLE'); return; }
    if (AUTO && upToDate) { log('自动检查：已是最新，退出'); return; }
    if (!FORCE && upToDate) { log('已是最新版本，无需更新（如需重部署加 --force）'); return; }

    // ---- 1. 下载清单 ----
    const rel = u => u.replace(/^https?:\/\/[^/]+\//, '');
    const assets = JSON.parse(await get(BASE + '/' + swManifest));
    const set = new Set(assets);
    scripts.forEach(u => set.add(rel(u)));
    styles.forEach(u => set.add(rel(u)));
    set.add(swManifest);
    set.add('manifest.json');
    const list = [...set];
    log('待下载资源 ' + list.length + ' 个');

    fs.rmSync(STAGING, { recursive: true, force: true });
    fs.mkdirSync(STAGING, { recursive: true });
    const originals = new Set();
    const binary = p => !TEXT_RE.test(p);

    await pool(list, 8, async (p) => {
      let url = BASE + '/' + p;
      if (p === 'manifest.json') url = 'https://cocogoat.work/manifest.json';
      let data;
      try { data = await get(url, binary(p)); }
      catch (e) {
        if (p === 'manifest.json') {
          data = JSON.stringify({ id: '/', short_name: '椰羊', name: '椰羊', description: '椰羊cocogoat: 原神网页工具箱', icons: [{ src: '/static/favicon.png', type: 'image/png', sizes: '500x500' }], start_url: '/', background_color: '#fff', display: 'standalone', scope: '/', theme_color: '#fff' }, null, 4);
        } else throw e;
      }
      // 与已验证的线上版本保持一致：去掉 cocogoat.work manifest 里指向不存在
      // 图标的 shortcuts（PWA 会出现破图标）。
      if (p === 'manifest.json' && typeof data === 'string') {
        try { const m = JSON.parse(data); delete m.shortcuts; data = JSON.stringify(m, null, 4); } catch {}
      }
      if (typeof data === 'string') {
        const r = patch(data);
        if (r.changed) originals.add(p);
        data = r.text;
      }
      writeFile(p, data);
    });
    log('下载完成，改写文件 ' + originals.size + ' 个');

    // ---- 2. 改写过的 JS 换文件名，避免 CF immutable 缓存拿到旧内容 ----
    const jsDir = path.join(STAGING, 'static/js');
    const renamed = new Map();
    for (const p of originals) {
      if (!p.startsWith('static/js/') || !p.endsWith('.js')) continue;
      const base = path.basename(p);
      const m = base.match(/^(.*)\.([0-9a-f]{8,})\.js$/);
      if (!m) continue;
      const full = path.join(jsDir, base);
      if (!fs.existsSync(full)) continue;
      const nextBase = m[1] + '.' + m[2] + '.' + PATCH_TAG + '.js';
      fs.renameSync(full, path.join(jsDir, nextBase));
      renamed.set(base, nextBase);
      renamed.set('"' + m[2] + '"', '"' + m[2] + '.' + PATCH_TAG + '"');
    }
    for (const [needle, repl] of renamed) {
      if (!needle.startsWith('"')) continue;
      for (const name of fs.readdirSync(jsDir)) {
        if (!name.endsWith('.js')) continue;
        const full = path.join(jsDir, name);
        const txt = fs.readFileSync(full, 'utf8');
        if (!txt.includes(needle)) continue;
        fs.writeFileSync(full, txt.split(needle).join(repl));
      }
    }
    const tagged = [...renamed].filter(([k]) => !k.startsWith('"'));
    if (tagged.length) log('改写过的 JS 换文件名：' + tagged.map(([a, b]) => a + ' -> ' + b).join(', '));

    // ---- 3. 部署专属文件 ----
    // SW 禁用：上游 workbox SW 预缓存 https://gi.cocogoat.cn 绝对地址会导致浏览器继续用远端 bundle。
    const SW_STUB = '// cocogoat-worker：SW 已禁用（同源部署，静态资源由 Worker Assets 提供）\n' +
      'self.addEventListener("install", () => self.skipWaiting());\n' +
      'self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))).then(() => self.clients.claim())));\n';
    const realSW = await get(BASE + '/static/sw.js').catch(() => '');
    if (realSW) writeFile(path.join('.upstream-originals', 'static', 'sw.js'), realSW);
    writeFile('static/sw.js', SW_STUB);
    writeFile('sw.js', '// cocogoat-worker：SW 已禁用\nself.addEventListener("install", () => self.skipWaiting());\n');
    // Workers Assets 的 _headers：给哈希命名的 /static/* 长缓存（回访零请求）
    writeFile('_headers', HEADERS_CONTENT);

    const cssList = list.filter(p => p.endsWith('.css'));
    const finalName = n => renamed.get(n) || n;
    const appName = finalName(path.basename(scripts[scripts.length - 1]));
    const vendorsName = finalName(path.basename(scripts[0]));
    writeFile('index.html', buildIndex(buildRaw, cssList, vendorsName, appName));
    writeFile('files.json', JSON.stringify(list, null, 1));
    writeFile('version.json', JSON.stringify({
      build: buildRaw,
      buildDecimal: base36(buildRaw),
      app: appName,
      vendors: vendorsName,
      swManifest,
      assetCount: list.length,
      updatedAt: new Date().toISOString(),
      source: BASE
    }, null, 2));

    // ---- 4. 校验（含分享功能安全网）----
    for (const f of ['index.html', 'version.json', 'static/sw.js', '_headers', 'static/js/' + appName, 'static/js/' + vendorsName]) {
      if (fs.statSync(path.join(STAGING, f)).size === 0) fail('暂存文件为空: ' + f);
    }
    const stagedIndex = fs.readFileSync(path.join(STAGING, 'index.html'), 'utf8');
    if (!stagedIndex.includes('build:' + base36(buildRaw))) fail('index.html 未写入新 build');
    if (!stagedIndex.includes('endpoint:"local"')) fail('index.html 缺少本地 endpoint 注入');
    if (!stagedIndex.includes("fetch('/_ads'")) fail('index.html 缺少广告渲染器');
    if (!stagedIndex.includes('__ccPickStore')) fail('index.html 缺少分享码来源选择器');
    if (!stagedIndex.includes('__ccShareOrigin')) fail('index.html 缺少分享链接 base 注入');
    if (fs.readFileSync(path.join(STAGING, 'static/js/' + appName), 'utf8').length < 10000) fail('新主包内容异常');
    let hasMemo = false;
    for (const name of fs.readdirSync(jsDir)) {
      if (!name.endsWith('.js')) continue;
      if (fs.readFileSync(path.join(jsDir, name), 'utf8').includes('/v2/memo')) { hasMemo = true; break; }
    }
    if (!hasMemo) fail('新版本静态资源中找不到 /v2/memo，分享链接会失效，放弃更新');
    const shareChunk = [...renamed.entries()].find(([from, to]) =>
      !from.startsWith('"') && fs.readFileSync(path.join(jsDir, to), 'utf8').includes('__ccShareOrigin'));
    if (renamed.size && !shareChunk) fail('改写后的 JS 里找不到分享补丁，导出弹窗不会生效');
    if (shareChunk) {
      const mv = shareChunk[1].replace(/^[^.]+\./, '').replace(/\.js$/, '');
      const mapped = fs.readdirSync(jsDir).some(n => n.endsWith('.js') && fs.readFileSync(path.join(jsDir, n), 'utf8').includes(':"' + mv + '"'));
      if (!mapped) fail('分享补丁 chunk 未接入 chunk 映射，导出弹窗不会生效');
    }
    let hasAchFilter = false;
    for (const name of fs.readdirSync(jsDir)) {
      if (!name.endsWith('.js')) continue;
      const t = fs.readFileSync(path.join(jsDir, name), 'utf8');
      if (t.includes('__ccWhite') && t.includes('status-nature') && t.includes('无关联任务') && t.includes('cc-ach-clear') && t.includes('cc-ach-empty') && t.includes('x.value.length&&(x.value=[]')) { hasAchFilter = true; break; }
    }
    if (!hasAchFilter) fail('新版本静态资源中找不到成就高级筛选补丁（原生栏内联），放弃更新');
    log('暂存目录构建校验通过（含分享功能安全网）');

    if (BUILD_ONLY) { log('BUILD_ONLY：已生成并校验 public.staging/，未换入、未部署'); return; }

    // ---- 5. 换入新 public/ ----
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const oldDir = path.join(BACKUP, 'public-' + ts);
    if (fs.existsSync(PUBLIC)) fs.renameSync(PUBLIC, oldDir);
    let swapped = false;
    try {
      fs.renameSync(STAGING, PUBLIC);
      swapped = true;
      log('新前端已就位，旧版本备份于 backup/' + path.basename(oldDir));

      // ---- 6. wrangler deploy ----
      // 优先用项目内 node_modules 的 wrangler（CI 安装），再退回本机全局安装。
      const node = process.execPath;
      const candidates = [
        process.env.WRANGLER_CLI,
        path.join(ROOT, 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js'),
        path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js')
      ].filter(Boolean);
      const cli = candidates.find(p => fs.existsSync(p));
      if (!cli) fail('找不到 wrangler CLI，尝试过: ' + candidates.join(', '));
      const args = [cli, 'deploy', '--routes', 'cocogoat.ascii58.dpdns.org/*'];
      log('部署：' + node + ' ' + args.join(' '));
      const r = spawnSync(node, args, { cwd: ROOT, encoding: 'utf8', timeout: 15 * 60 * 1000 });
      if (r.error) fail('wrangler deploy 启动失败: ' + r.error.message);
      if (r.status !== 0) fail('wrangler deploy 失败: ' + (r.stderr || r.stdout || '').slice(-1000));
      log('wrangler deploy 完成');

      // ---- 7. 线上验证 ----
      let ok = false;
      for (let i = 0; i < 15; i++) {
        const page = await get(DEPLOY_URL + '/').catch(() => '');
        if (page.includes('build:' + base36(buildRaw)) && page.includes('endpoint:"local"')) { ok = true; break; }
        await sleep(800);
      }
      if (!ok) fail('线上校验失败：首页 build/endpoint 未生效');
      const health = await get(DEPLOY_URL + '/_health').catch(() => '');
      if (!health.includes('ok')) fail('线上 _health 异常');
      log('线上校验通过：/ 与 /_health 正常');
      log('UPDATE_OK build=' + buildRaw + ' backup=' + path.basename(oldDir));
    } catch (e) {
      log('部署失败，开始回滚：' + e.message);
      if (swapped) {
        fs.renameSync(PUBLIC, path.join(BACKUP, 'public-failed-' + ts));
        if (fs.existsSync(oldDir)) fs.renameSync(oldDir, PUBLIC);
      } else if (fs.existsSync(oldDir) && !fs.existsSync(PUBLIC)) {
        fs.renameSync(oldDir, PUBLIC);
      }
      throw e;
    }

    const olds = fs.readdirSync(BACKUP).filter(n => /^public-\d/.test(n)).sort();
    if (olds.length > 3) log('提示：backup 中已有 ' + olds.length + ' 份旧前端，可按需清理（未删除）');
  } finally {
    try { fs.rmSync(LOCK, { force: true }); } catch {}
  }
}

main().catch(e => { log('FATAL ' + (e && e.stack || e)); process.exitCode = 1; });
