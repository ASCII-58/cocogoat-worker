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
const PATCH_TAG = 'p13';
const TP_JSON = 'achievements-thirdparty.json';
const BWIKI_API = 'https://wiki.biligame.com/ys/api.php';
// V7.3 新增成就（14 个，来源：米游社 80292724 / Wotpack）。BWIKI 成就筛选尚未更新 7.3，此处补齐第三方成就集，官方成就集不变。
const V73_ROWS = [{"name":"女皇的棋局","desc":"完成「冰宫密令·其三」。","ver":7.3,"coll":"天地万象","reward":5},{"name":"不要轻易发怒…","desc":"在嵌合海盘兽进入「极怒态」前，将其击败。","ver":7.3,"coll":"天地万象","reward":5},{"name":"404 Not Found","desc":"在永恒超验统辖矩阵启动协议前，破坏所有光塑立方。","ver":7.3,"coll":"天地万象","reward":5},{"name":"我的名字叫无人…","desc":"在完成一次挑战的过程中，不曾让永恒超验统辖矩阵成功降下惩罚。","ver":7.3,"coll":"天地万象","reward":5},{"name":"武装列车在前进","desc":"击退袭击至冬全境的兽潮。","ver":7.3,"coll":"天地万象","reward":5},{"name":"叽里咕噜大作战","desc":"留给我们的时间不多了…","ver":7.3,"coll":"天地万象","reward":5},{"name":"神圣的牺牲","desc":"那将是为了整个至冬的愿望。","ver":7.3,"coll":"天地万象","reward":5},{"name":"致无垢的黎明","desc":"完成「致无垢的黎明」。","ver":7.3,"coll":"天地万象","reward":10},{"name":"他走过的道路","desc":"通过第三降临者的视角知晓了真相。","ver":7.3,"coll":"天地万象","reward":5},{"name":"「另一种命运」","desc":"见证命运的另一种可能…","ver":7.3,"coll":"天地万象","reward":5},{"name":"不再被神离弃的人们","desc":"「慈爱」的力量会超越一切诅咒。","ver":7.3,"coll":"天地万象","reward":5},{"name":"神明亦会流血","desc":"以弑神的箭矢击落神明。","ver":7.3,"coll":"天地万象","reward":5},{"name":"自新世界","desc":"在新的旅途再会吧。","ver":7.3,"coll":"天地万象","reward":5},{"name":"她所眷爱的世界","desc":"完成「她所眷爱的世界」。","ver":7.3,"coll":"天地万象","reward":10}];

const CHECK = process.argv.includes('--check');
const AUTO = process.argv.includes('--auto');
const FORCE = process.argv.includes('--force');
const BUILD_ONLY = process.argv.includes('--build-only');
const TP_ONLY = process.argv.includes('--tp-only');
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
  // 第三方成就页面（/achievement-thirdparty，路由决定数据源）：68449 官方集留档 __ccAChOff；k 按模块作用域响应式 __ccSrcRef 在官方/第三方间选集（ref 按路径初值，setup watcher 提前求值 k 也能订阅）；版本映射快照 __ccVerOrig 可还原；模板路径钩子经 __ccApplySrc 切换并消费 __ccAchSrcPending
  {
    const repTp = (from, to) => {
      if (text.split(from).length - 1 === 1) text = text.split(from).join(to);
    };
    repTp('68449:function(e,d,r){r.r(d),d["default"]=[{id:0,', '68449:function(e,d,r){r.r(d),d["default"]=window.__ccAChOff=window.__ccAChOff||[{id:0,');
    repTp('Ye=(a(38858),a(58944));', 'Ye=(a(38858),a(58944));window.__ccSrcRef=window.__ccSrcRef||(0,i.KR)(window.__ccIsThirdRoute?"third":"off");');
    repTp('var ea=Jt;', 'var ea=Jt;window.__ccVerOrig=Object.assign({},Jt);if(window.__ccTPVer)Object.assign(ea,window.__ccTPVer);window.__ccGM=window.__ccGM||{};window.__ccRBGM=cats=>{try{for(const k in window.__ccGM)delete window.__ccGM[k];for(const c of cats||[]){c.key=(c.key||"").replace(/_/g,"-")||String(c.id);for(const a of c.achievements||[])window.__ccGM[a.id]=c.id}}catch(err){}};');
    repTp('const e=Oe["default"].map((e=>{if(999', 'const e=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).map((e=>{if(999');
    repTp('_:1},8,["emit-update","items","custom-scrollbar","onUpdate"]', '_:2},1039,["emit-update","items","custom-scrollbar","onUpdate"]');
    repTp('e.achievements.forEach((t=>{s[t.id]=e.id}))}))},13156:function', 'e.achievements.forEach((t=>{s[t.id]=e.id}))}));window.__ccGM=s;},13156:function');
    repTp('s=Oe["default"].find((e=>e.id===n))', 's=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).find((e=>e.id===n))');
    repTp('ea[e.id]<=y.value.latestPublishedVersion||(t+=e.reward,!1)', 'ea[e.id]<=y.value.latestPublishedVersion||(t+=e.reward,!1)');
    repTp('t<=e.publishedInfo.latestPublishedVersion?((0,o.uX)(),(0,o.Wv)(S,{key:t,value:t', '(window.__ccSrcRef&&window.__ccSrcRef.value==="third")||t<=e.publishedInfo.latestPublishedVersion?((0,o.uX)(),(0,o.Wv)(S,{key:t,value:t');
    repTp('allVersions:ta,autoImportId:X,', 'allVersions:(0,o.EW)((()=>{if(!(window.__ccSrcRef&&window.__ccSrcRef.value==="third"))return ta;const _s=new Set(ta);const _add=m=>{for(const _k in m||{}){const _n=Number(m[_k]);if(Number.isFinite(_n))_s.add(_n)}};if(window.__ccTPVer)_add(window.__ccTPVer);if(window.__ccTPAch)for(const _c of window.__ccTPAch)for(const _a of _c.achievements||[])_add({v:ea[_a.id]});return[..._s].sort((a,b)=>b-a)})),autoImportId:X,');
    repTp('const e=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).map((e=>{if(999===y.value.latestPublishedVersion)return e;', 'const e=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).map((e=>{if(999===y.value.latestPublishedVersion||(window.__ccSrcRef&&window.__ccSrcRef.value==="third"))return e;');
    // 识别/导出继续使用官方数据，但第三方页面须走第三方成就集（含 7.3 追加文本）；iframe 扫描器經 parent 取得同一份集
    repTp('const e=Oe["default"].find((e=>e.id===t.achievement.categoryId));', 'const e=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).find((e=>e.id===t.achievement.categoryId));');
    repTp('"日期",key:"date"}],Oe["default"].forEach', '"日期",key:"date"}],(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch?window.__ccTPAch:Oe["default"]).forEach');
    repTp('const a=I["default"].find((e=>e.id===t.achievement.categoryId));', 'const a=(window.__ccIsThirdRoute&&window.__ccTPAch?window.__ccTPAch:I["default"]).find((e=>e.id===t.achievement.categoryId));');
    text = text.replace(/([A-Za-z_$][\w$]*)\.initAchievementMap\(([A-Za-z_$][\w$]*)\["default"\],([A-Za-z_$][\w$]*)\)/g, '$1.initAchievementMap((window.parent!==window&&window.parent.__ccIsThirdRoute&&window.parent.__ccTPAch?window.parent.__ccTPAch:$2["default"]),$3)');
    // 第三方页面路由与导航（复用官方成就布局/组件）：/achievement-thirdparty 与 /achievement 同级插入，导航在成就项后加「第三方成就」
    repTp('n.bind(n,92130))}]},{path:"/extra/installer"', 'n.bind(n,92130))}]},{path:"/achievement-thirdparty",component:()=>Promise.all([n.e(8133),n.e(9663),n.e(9243),n.e(6341)]).then(n.bind(n,12551)),children:[{path:":cat?",name:"achievement.thirdparty.index",component:()=>Promise.all([n.e(8133),n.e(8449),n.e(9291),n.e(3155),n.e(6887),n.e(9243),n.e(9460),n.e(7905),n.e(3755)]).then(n.bind(n,63013))},{path:"scan-and-export",name:"achievement.thirdparty.scan-and-export",component:()=>Promise.all([n.e(8133),n.e(8449),n.e(3964)]).then(n.bind(n,92130))}]},{path:"/extra/installer"'); // keep
    repTp('v=(0,s.Lk)("span",{class:"txt"},"成就",-1)', 'v=(0,s.Lk)("span",{class:"txt"},"成就",-1);const v2=v;const w2=(0,s.Lk)("span",{class:"txt"},"第三方成就",-1)');
    repTp('(0,s.bF)(b,{to:{name:"achievement.index"}},{default:(0,s.k6)((()=>[(0,s.bF)(k,{class:"v-icon achievement"}),v])),_:1},8,["to"])', '(0,s.bF)(b,{to:{name:"achievement.index"}},{default:(0,s.k6)((()=>[(0,s.bF)(k,{class:"v-icon achievement"}),v2])),_:1},8,["to"]),(0,s.bF)(b,{to:{name:"achievement.thirdparty.index"}},{default:(0,s.k6)((()=>[(0,s.bF)(k,{class:"v-icon achievement"}),w2])),_:1},8,["to"])');
    repTp('statusQuest:$,statusVersion:M,', 'statusQuest:$,statusVersion:M,ccSrc:window.__ccSrcRef,ccSetSrc:window.__ccApplySrc=v=>{if(v==="third"&&!window.__ccTPAch){fetch("/achievements-thirdparty.json").then(r=>r.json()).then(tp=>{if(!tp||!tp.cats)throw new Error("tp");window.__ccTPAch=tp.cats;window.__ccTPVer=tp.ver||{};Object.assign(ea,window.__ccTPVer);try{window.__ccRBGM&&window.__ccRBGM(window.__ccTPAch)}catch(err){}window.__ccSrcRef.value="third"}).catch(()=>{window.__ccSrcRef.value="off"});return}if(v==="third"&&window.__ccTPVer)Object.assign(ea,window.__ccTPVer);if(v==="off"&&window.__ccVerOrig){for(const kk in ea)if(!(kk in window.__ccVerOrig))delete ea[kk];Object.assign(ea,window.__ccVerOrig)}if(v!=="third"){const _ov=new Set(Object.values(ea));M.value=M.value.filter(e=>e===999||_ov.has(e))}try{window.__ccRBGM&&window.__ccRBGM(v==="third"&&window.__ccTPAch?window.__ccTPAch:window.__ccAChOff)}catch(err){}window.__ccSrcRef.value=v},__ccInit:(()=>{try{if(window.__ccAchSrcPending&&window.__ccSrcRef){const p=window.__ccAchSrcPending;delete window.__ccAchSrcPending;window.__ccApplySrc&&window.__ccApplySrc(p)}}catch(err){}})(),');
    // 官方 Achievement.amos getter 只查官方 goalMap/成就表；第三方页（含扫描识别/导入/导出）的合成 id 会抛 Achievement <id> not found，命中第三方集时直接返回对应条目。
    repTp('get amos(){if(this._amos)return Promise.resolve(this._amos);', 'get amos(){if(this._amos)return Promise.resolve(this._amos);if(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccTPAch){let __ccR=null;for(const __ccC of window.__ccTPAch)for(const __ccA of __ccC.achievements||[])if(__ccA.id===this.id)__ccR=__ccA;if(__ccR){this._amos=__ccR;this._part=[];return Promise.resolve(__ccR)}}');
  }
  // 隔离官方/第三方用户成就进度：两个独立字段，第三方从空开始，绝不复制官方进度
  {
    // app 加载存档时把第三方字段也还原为 Achievement 实例（否则刷新第三方页后 finishPartial/goalId 等实例方法缺失）
    const appOld='n.achievement2=s.H.fromObject(n.achievement2),n}function m()';
    const appNew='n.achievement2=s.H.fromObject(n.achievement2),n.achievement2ThirdV2=s.H.fromObject(n.achievement2ThirdV2||{}),n}function m()';
    if (text.split(appOld).length - 1 === 1) text = text.split(appOld).join(appNew);
    // __ccAchMap 被识别回写、导入等非 setup 作用域调用，必须定义在 webpack 模块顶层；放在组件 setup 内会报 ReferenceError
    const topOld='(window.__ccIsThirdRoute?"third":"off");const Ge={};';
    const topNew='(window.__ccIsThirdRoute?"third":"off");const __ccAchMap=()=>{const M=je.M_.value;if(window.__ccSrcRef&&window.__ccSrcRef.value==="third"){if(!M.achievement2ThirdV2)M.achievement2ThirdV2={};return M.achievement2ThirdV2}return M.achievement2};const Ge={};';
    if (text.split(topOld).length - 1 === 1) text = text.split(topOld).join(topNew);
    // computed d 继续引用顶层 __ccAchMap（此句本身含 je.M_.value.achievement2，需先于全局替换处理）
    const dOld='const d=(0,o.EW)({get(){return je.M_.value.achievement2},set(e){je.M_.value.achievement2=e}})';
    const dNew='const d=(0,o.EW)({get(){return __ccAchMap()},set(e){const M=je.M_.value;if(window.__ccSrcRef&&window.__ccSrcRef.value==="third")M.achievement2ThirdV2=e;else M.achievement2=e}})';
    if (text.split(dOld).length - 1 === 1) text = text.split(dOld).join(dNew);
    // 其余所有直接读写 je.M_.value.achievement2（导出/导入/批量完成等）统一路由到当前源 map
    text = text.split('je.M_.value.achievement2').join('__ccAchMap()');
    // 清空/按分类删除进度经 d 的 getter/setter 路由（此时原文的 achievement2 已被全局替换）
    const pOld='P=async e=>{e?__ccAchMap()={}:Object.keys(d.value).forEach((e=>{const t=Ve.goalMap[d.value[Number(e)].id];t===A.value.id&&delete __ccAchMap()[Number(e)]})),K.value=!1}';
    const pNew='P=async e=>{const cur=d.value;if(e)d.value={};else Object.keys(cur).forEach((e=>{const t=Ve.goalMap[cur[Number(e)].id];t===A.value.id&&delete cur[Number(e)]})),K.value=!1}';
    if (text.split(pOld).length - 1 === 1) text = text.split(pOld).join(pNew);
    // 第三方成就的 id→分类映射只在 __ccGM（官方 goalMap 为静态构建，不含合成 id）；统计与按分类清空进度需回退到第三方映射。
    const gmStatsOld = 'const a=d.value[Number(t)],n=Ve.goalMap[a.id];var s;a.status>';
    const gmStatsNew = 'const a=d.value[Number(t)],n=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccGM&&window.__ccGM[a.id]!=null?window.__ccGM[a.id]:Ve.goalMap[a.id]);var s;a.status>';
    if (text.split(gmStatsOld).length - 1 === 1) text = text.split(gmStatsOld).join(gmStatsNew);
    const gmClearOld = 'const t=Ve.goalMap[cur[Number(e)].id];t===A.value.id';
    const gmClearNew = 'const t=(window.__ccSrcRef&&window.__ccSrcRef.value==="third"&&window.__ccGM&&window.__ccGM[cur[Number(e)].id]!=null?window.__ccGM[cur[Number(e)].id]:Ve.goalMap[cur[Number(e)].id]);t===A.value.id';
    if (text.split(gmClearOld).length - 1 === 1) text = text.split(gmClearOld).join(gmClearNew);
  }

  // 扫描识别修复：命中成就不能只靠"标题+副标题"同时存在（完整成就卡无副标题会被误标"错误"），
  // 且 pi() 对中文从不拒绝（fuse 把错字标题错配到不相干成就）。改为纯名称阈值匹配 + 允许仅标题。
  {
    const rOld = 'if(e&&r){const n=await(0,i.vA)(e.image);n.text=n.text.replace(c.pb,""),a.title=n;const o=!isNaN(n.confidence)&&c.lx.find((t=>t.str===n.text));if(o&&n.confidence>85&&!/.*[0-9]{1,}.*/.test(c.zX[o.obj.desc])&&!c.zX[o.obj.desc].includes("次"))t=o.obj;else{const e=await(0,i.vA)(r.image);e.text=e.text.replace(c.pb,""),a.subtitle=e;const o=\`\${n.text}-\${e.text}\`,l=(0,s.pi)("str",o,c.GU,o.length/3);if(l)t=l.obj;else{const n=(0,s.pi)("str",e.text,c.b4,e.text.length/3);n&&(t=n.obj)}}}';
    const rNew = 'if(e){const n=await(0,i.vA)(e.image);n.text=n.text.replace(c.pb,""),a.title=n;const o=!isNaN(n.confidence)&&c.lx.find((t=>t.str===n.text));if(o&&n.confidence>85&&!/.*[0-9]{1,}.*/.test(c.zX[o.obj.desc])&&!c.zX[o.obj.desc].includes("次"))t=o.obj;else{const nm=(0,s.pi)("str",n.text,c.lx,0);if(nm&&__ccLev(n.text,nm.str)<=Math.max(1,Math.floor(n.text.length/3)))t=nm.obj;else if(r){const e=await(0,i.vA)(r.image);e.text=e.text.replace(c.pb,""),a.subtitle=e;const o=`${n.text}-${e.text}`,l=(0,s.pi)("str",o,c.GU,o.length/3);if(l)t=l.obj;else{const n=(0,s.pi)("str",e.text,c.b4,e.text.length/3);n&&(t=n.obj)}}}}';
    if (text.split(rOld).length - 1 === 1) text = text.split(rOld).join(rNew);
    // pi() 的阈值对中文不生效，需自带真实编辑距离做门槛判定
    const levAnchor = 'async function R(n){let t=null;';
    const levHelper = 'function __ccLev(e,t){let n,r;const o=[],i=[];if(e===t)return 0;if(0===e.length)return t.length;if(0===t.length)return e.length;let a=0;while(a<e.length)o[a]=e.charCodeAt(a),i[a]=++a;let s,u=0;while(u<t.length){const c=t.charCodeAt(u);s=n=u++,a=-1;while(++a<e.length)r=c===o[a]?n:n+1,n=i[a],i[a]=s=n>s?r>s?s+1:r:r>n?n+1:r}return s||1/0}';
    if (text.split(levAnchor).length - 1 === 1) text = text.split(levAnchor).join(levHelper + levAnchor);
  }

  return { text, changed: text !== before };
}

/* ---------- 第三方成就集（BWIKI 快照） ---------- */
function splitTop(s) {
  const parts = []; let depth = 0, cur = '', inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) { const c = s[i];
    if (inStr) { cur += c; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; cur += c; continue; }
    if (c === '{' || c === '[') depth++;
    if (c === '}' || c === ']') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}
function findArrEnd(t, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) { const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) return i; }
  }
  return -1;
}
function cleanJsString(v) {
  let b = v.slice(1, -1); let cnt = 0, esc = false;
  for (const c of b) { if (esc) { esc = false; continue; } if (c === '\\') { esc = true; continue; } if (c === '"') cnt++; }
  if (cnt % 2 === 1) b = b.replace(/(?<!\\)"/g, '\\"');
  return '"' + b + '"';
}
function parseLiteralValue(v) {
  v = v.trim();
  if (v === 'true' || v === '!0') return true;
  if (v === 'false' || v === '!1') return false;
  if (v === 'null' || v === 'void 0' || v === 'undefined') return null;
  if (v.startsWith('"')) { try { return JSON.parse(cleanJsString(v)); } catch { return v.slice(1, -1); } }
  if (v.startsWith('[')) { const e = findArrEnd(v, 0); return splitTop(v.slice(1, e)).map(parseLiteralValue); }
  if (v.startsWith('{')) return parseObjLiteral(v);
  return Number(v);
}
function parseObjLiteral(src) {
  src = src.trim();
  if (!src.startsWith('{')) return null;
  const o = {};
  for (const p of splitTop(src.slice(1, -1))) {
    const ci = p.indexOf(':'); if (ci < 0) continue;
    let k = p.slice(0, ci).trim();
    if (k.startsWith('"')) { try { k = JSON.parse(cleanJsString(k)); } catch {} }
    o[k] = parseLiteralValue(p.slice(ci + 1));
  }
  return o;
}
function parseAmos(text) {
  const m = /var\s+[A-Za-z_$][\w$]*=\[/.exec(text);
  if (!m) return null;
  const s = text.indexOf('[', m.index);
  const e = findArrEnd(text, s);
  if (e < 0) return null;
  return splitTop(text.slice(s + 1, e)).map(x => parseLiteralValue(x));
}
function parseOfficialCats(text) {
  let s = text.indexOf('window.__ccAChOff=window.__ccAChOff||[');
  if (s >= 0) s = text.indexOf('[', s);
  if (s < 0) s = text.indexOf('window.__ccTPAch||[');
  if (s >= 0) s = text.indexOf('[', s);
  else { const i = text.indexOf('d["default"]=['); if (i < 0) return null; s = i + 'd["default"]'.length + 1; }
  const e = findArrEnd(text, s);
  if (e < 0) return null;
  return splitTop(text.slice(s + 1, e)).map(parseObjLiteral).filter(Boolean);
}
function cleanWikiText(s) {
  return s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/'''/g, '').replace(/<[^>]+>/g, '').trim();
}
function parseBwikiRows(html) {
  const rows = [];
  // 成就筛选页已改为 {{#ask:[[分类:成就项]]|template=成就列表/行}} 动态汇总，静态 wikitext 不含条目。
  const re = /<tr class="ach-item[^"]*"[^>]*>([\s\S]*?)<\/tr>/g; let m;
  while ((m = re.exec(html)) !== null) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => cleanWikiText(x[1])
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)));
    if (tds.length < 5) continue;
    const ver = parseFloat(tds[2]);
    const reward = parseInt(tds[4].replace(/[^0-9]/g, ''), 10);
    if (!tds[0] || Number.isNaN(reward) || Number.isNaN(ver)) continue;
    rows.push({ name: tds[0], desc: tds[1], ver, coll: tds[3].replace(/^成就[：:]/, ''), reward });
  }
  // V7.3 achievements (14, Miyoushe 80292724 / Wotpack). BWIKI 成就筛选 has not been updated for 7.3 yet,
  // so they are appended here to keep the third-party set current without touching the official achievement set.
  for (const r of V73_ROWS) {
    if (!rows.some(x => x.ver === r.ver && baseName(x.name) === baseName(r.name))) rows.push({ ...r });
  }
  return rows;
}
async function fetchBwikiRevid() {
  const u = BWIKI_API + '?action=query&titles=' + encodeURIComponent('成就筛选') + '&prop=revisions&rvprop=ids|timestamp&rvlimit=1&format=json&formatversion=2';
  const j = JSON.parse(await get(u));
  return Object.values(j.query.pages)[0].revisions[0].revid;
}
async function fetchBwiki() {
  const revid = await fetchBwikiRevid();
  const u = BWIKI_API + '?action=parse&page=' + encodeURIComponent('成就筛选') + '&prop=text&format=json&formatversion=2';
  const j = JSON.parse(await get(u));
  const html = j.parse && j.parse.text;
  if (!html) throw new Error('BWIKI 渲染数据为空');
  return { revid, rows: parseBwikiRows(html) };
}
function normName(s) {
  return String(s || '').replace(/…/g, '...').replace(/\.{3,}/g, '...').replace(/\s+/g, ' ').trim();
}
function baseName(s) { return normName(s).replace(/-\d+$/, ''); }
function canonAchText(s) { return normName(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }
function buildThirdParty(catsOff, amosZh, amosEn, rows) {
  if (!catsOff || !catsOff.length || !amosZh || !amosEn) throw new Error('官方数据不完整');
  const appends = [];
  const baseIdx = Math.max(amosZh.length, amosEn.length);
  const appendText = t => { appends.push(t); return baseIdx + appends.length - 1; };
  const catByName = new Map();
  for (const c of catsOff) { const nm = amosZh[c.name]; if (nm != null && !catByName.has(nm)) catByName.set(nm, c); }
  const bwColls = [...new Set(rows.map(r => r.coll))];
  const usedCats = new Set();
  const collToCat = new Map();
  const newCats = [];
  let maxCatId = Math.max(...catsOff.map(c => c.id));
  let maxCatOrder = Math.max(...catsOff.map(c => c.order || 0));
  for (const coll of bwColls) { const hit = catByName.get(coll); if (hit) { collToCat.set(coll, hit); usedCats.add(hit.id); } }
  const freeCats = catsOff.filter(c => !usedCats.has(c.id));
  for (const coll of bwColls) {
    if (collToCat.has(coll)) continue;
    let best = null, bestLcp = 0;
    for (const c of freeCats) {
      if (usedCats.has(c.id)) continue;
      const nm = amosZh[c.name] || '';
      let l = 0; while (l < coll.length && l < nm.length && coll[l] === nm[l]) l++;
      if (l > bestLcp) { bestLcp = l; best = c; }
    }
    if (best && bestLcp >= 4 && bestLcp >= Math.min(coll.length, (amosZh[best.name] || '').length) * 0.5) {
      collToCat.set(coll, best); usedCats.add(best.id);
    } else {
      const nc = { id: ++maxCatId, key: 'thirdparty' + maxCatId, name: appendText(coll), order: ++maxCatOrder, achievements: [], totalReward: 0 };
      newCats.push(nc); collToCat.set(coll, nc);
    }
  }
  const offIndex = new Map();
  const offByCat = new Map();
  const catBaseOrder = new Map();
  for (const c of catsOff) {
    catBaseOrder.set(c.id, c.achievements.reduce((mx, a) => Math.max(mx, a.order || 0), 0));
    const catList = [];
    for (const a of c.achievements) {
      const key = c.id + '|' + baseName(amosZh[a.name]);
      if (!offIndex.has(key)) offIndex.set(key, []);
      offIndex.get(key).push(a);
      catList.push({ a, key, cn: canonAchText(amosZh[a.name]), cd: canonAchText(amosZh[a.desc]) });
    }
    offByCat.set(c.id, catList);
  }
  for (const nc of newCats) catBaseOrder.set(nc.id, 0);
  for (const arr of offIndex.values()) arr.sort((x, y) => (x.order || 0) - (y.order || 0));
  const ptr = new Map();
  const consumed = new Set();
  const outCats = new Map();
  for (const c of catsOff) outCats.set(c.id, { ...c, achievements: [] });
  for (const nc of newCats) outCats.set(nc.id, nc);
  const ver = {};
  const groups = new Map();
  const synthNames = [];
  const matchedFuzzy = [];
  const dropped = [];
  let synthSeq = 0;
  // 保留已上线 p13 的 7.3 合成 id（900007-900020），避免旧进度迁移后错配；新合成从旧最大 id 之后分配。
  let nextSynthId = 900021;
  const usedSynthIds = new Set();
  for (const r of rows) {
    const cat = collToCat.get(r.coll);
    const rowKey = cat.id + '|' + baseName(r.name);
    const queue = offIndex.get(rowKey) || [];
    let pi = ptr.get(rowKey) || 0;
    while (pi < queue.length && consumed.has(queue[pi].id)) pi++;
    let off = null;
    if (pi < queue.length) {
      off = queue[pi];
      ptr.set(rowKey, pi + 1);
    } else {
      // BWIKI 与官方文本常有全半角/空格/书名号/错字差异；只在同分类未占用官方条目中回退匹配，避免生成重复id。
      const cands = (offByCat.get(cat.id) || []).filter(x => !consumed.has(x.a.id));
      const rn = canonAchText(r.name), rd = canonAchText(r.desc);
      let hit = cands.filter(x => rn && x.cn === rn);
      if (hit.length > 1) {
        const byDesc = hit.filter(x => rd && x.cd === rd);
        if (byDesc.length) hit = byDesc;
      }
      hit.sort((x, y) => (x.a.order || 0) - (y.a.order || 0));
      if (hit.length) off = hit[0].a;
      else if (rd.length >= 6) {
        hit = cands.filter(x => x.cd && x.cd === rd);
        if (hit.length > 1) {
          const byName = hit.filter(x => x.cn === rn);
          if (byName.length === 1) hit = byName;
        }
        if (hit.length === 1) off = hit[0].a;
      }
      if (!off && rn.length >= 4 && rd.length >= 4) {
        hit = cands.filter(x => x.cn && (x.cn.startsWith(rn) || rn.startsWith(x.cn)) && x.cd && (x.cd.includes(rd) || rd.includes(x.cd)));
        if (hit.length === 1) off = hit[0].a;
      }
      if (off) matchedFuzzy.push({ name: r.name, id: off.id, officialName: amosZh[off.name] });
    }
    let ach;
    let groupKey = rowKey;
    if (off) {
      consumed.add(off.id);
      ach = { ...off };
      ver[ach.id] = Math.max(ver[ach.id] || 0, r.ver);
      groupKey = cat.id + '|' + baseName(amosZh[off.name]);
    } else {
      const vIdx = V73_ROWS.findIndex(x => x.ver === r.ver && baseName(x.name) === baseName(r.name));
      // BWIKI 会保留官方已删除/改名的旧条目；只有明确策划的 7.3 新成就才允许合成，其余未匹配行直接丢弃。
      if (vIdx < 0) { dropped.push(r.name + ' @' + r.coll + ' v' + r.ver); continue; }
      synthSeq++;
      const sid = 900007 + vIdx;
      if (usedSynthIds.has(sid)) throw new Error('第三方新增条目 id 冲突: ' + sid);
      usedSynthIds.add(sid);
      ach = {
        id: sid, name: appendText(r.name), desc: appendText(r.desc),
        categoryId: cat.id, reward: r.reward, hidden: false,
        order: (catBaseOrder.get(cat.id) || 0) + synthSeq * 0.001, total: 1,
        trigger: { type: 'THIRD_PARTY' }
      };
      ver[ach.id] = r.ver;
      if (synthNames.length < 30) synthNames.push(r.name + ' @' + r.coll);
    }
    outCats.get(cat.id).achievements.push(ach);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(ach);
  }
  const missingOfficial = [];
  for (const c of catsOff) for (const a of c.achievements) if (!consumed.has(a.id)) missingOfficial.push(a.id);
  if (missingOfficial.length) throw new Error('官方成就有 ' + missingOfficial.length + ' 条未在第三方集匹配: ' + missingOfficial.slice(0, 12).join(','));
  for (const c of catsOff) {
    for (const a of c.achievements) {
      if (!consumed.has(a.id)) outCats.get(c.id).achievements.push({ ...a });
    }
  }
  for (const arr of groups.values()) {
    const gv = Math.max(0, ...arr.map(a => ver[a.id] || 0));
    const hasSynth = arr.some(a => a.id >= 900000);
    for (let i = 0; i < arr.length; i++) {
      if (arr.length >= 2 && hasSynth) {
        if (i > 0) arr[i].preStage = arr[i - 1].id; else delete arr[i].preStage;
        if (i < arr.length - 1) arr[i].postStage = arr[i + 1].id; else delete arr[i].postStage;
      }
      if (gv > 0 && ver[arr[i].id] == null) ver[arr[i].id] = gv;
    }
  }
  const catsOut = [...outCats.values()].filter(c => c.achievements.length > 0).sort((a, b) => (a.order || 0) - (b.order || 0));
  for (const c of catsOut) c.totalReward = c.achievements.reduce((s, a) => s + (a.reward || 0), 0);
  const CAT_KEY_OVERRIDES = { 31: "sumeru-the-rainforest-of-lore", 32: "mortal-travails-series-iii", 33: "meetings-in-outrealm-series-iii", 34: "challenger-series-vi", 35: "sumeru-the-gilded-desert-series-i", 36: "elemental-specialist-series-ii", 37: "genius-invokation-tcg", 38: "sumeru-the-gilded-desert-series-ii", 39: "challenger-series-vii", 41: "blessed-hamada", 42: "fontaine-dance-of-the-dew-white-springs-i", 43: "mortal-travails-series-iv", 44: "meetings-in-outrealm-series-iv", 45: "fontaine-dance-of-the-dew-white-springs-ii", 40: "challenger-series-viii", 46: "fontaine-dance-of-the-dew-white-springs-iii", 47: "chenyus-splendor", 48: "rhapsodia-in-the-ancient-sea", 49: "challenger-series-ix", 50: "imaginarium-theater-the-first-folio", 51: "natlan-the-land-of-fire-and-competition-i", 52: "imaginarium-theater-the-second-folio", 53: "meetings-in-outrealm-series-v", 54: "duelist-series-i", 55: "natlan-the-land-of-fire-and-competition-ii", 56: "duelist-series-ii", 58: "repertoire-of-myriad-melodies" };
  for (const c of catsOut) c.key = CAT_KEY_OVERRIDES[c.id] || String(c.key || '').replace(/_/g, '-') || String(c.id);
  const flat = catsOut.flatMap(c => c.achievements);
  if (new Set(flat.map(a => a.id)).size !== flat.length) throw new Error('第三方成就 id 重复');
  const missingVer = flat.filter(a => ver[a.id] == null);
  if (missingVer.length) throw new Error('第三方成就有 ' + missingVer.length + ' 条缺少版本映射: ' + missingVer.slice(0, 8).map(a => a.id).join(','));
  return { cats: catsOut, ver, appends, baseIdx, synthSeq, synthNames, matchedFuzzy, dropped };
}
function applyAmosAppends(absPath, texts, padNulls, oldLen) {
  const t = fs.readFileSync(absPath, 'utf8');
  const m = /var\s+[A-Za-z_$][\w$]*=\[/.exec(t);
  if (!m) return false;
  const s = t.indexOf('[', m.index);
  const e = findArrEnd(t, s);
  if (e < 0) return false;
  let extra = '';
  if (padNulls > 0) extra += ',' + Array(padNulls).fill('null').join(',');
  extra += texts.map(x => ',' + JSON.stringify(x)).join('');
  if (!extra) return true;
  const nt = t.slice(0, e) + extra + t.slice(e);
  const parsed = parseAmos(nt);
  if (!parsed || parsed.length !== oldLen + padNulls + texts.length) return false;
  fs.writeFileSync(absPath, nt);
  return true;
}
function readTpJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function scanAchChunks(jsDir) {
  let offCats = null, amosZh = null, amosEn = null, zhRel = null, enRel = null;
  for (const name of fs.readdirSync(jsDir)) {
    if (!name.endsWith('.js')) continue;
    const txt = fs.readFileSync(path.join(jsDir, name), 'utf8');
    if (!offCats && txt.includes('68449:function(')) offCats = parseOfficialCats(txt);
    if (!amosZh && txt.includes('64811:function(')) { zhRel = 'static/js/' + name; amosZh = parseAmos(txt); }
    if (!amosEn && txt.includes('89919:function(')) { enRel = 'static/js/' + name; amosEn = parseAmos(txt); }
  }
  return { offCats, amosZh, amosEn, zhRel, enRel };
}
async function generateThirdParty(originals, buildRaw) {
  const jsDir = path.join(STAGING, 'static/js');
  const { offCats, amosZh, amosEn, zhRel, enRel } = scanAchChunks(jsDir);
  let tp = null, synthNames = [], synthCount = 0, dropped = [];
  try {
    if (!offCats || !amosZh || !amosEn) throw new Error('官方成就数据块定位失败');
    const bw = await fetchBwiki();
    const built = buildThirdParty(offCats, amosZh, amosEn, bw.rows);
    synthNames = built.synthNames; synthCount = built.synthSeq; dropped = built.dropped;
    tp = { build: buildRaw, revid: bw.revid, generatedAt: new Date().toISOString(), cats: built.cats, ver: built.ver, amosBase: built.baseIdx, amosAppends: built.appends };
  } catch (e) {
    log('WARN 第三方成就生成失败，尝试沿用上一版: ' + e.message);
    const prev = readTpJsonFile(path.join(PUBLIC, TP_JSON));
    if (!prev || prev.build !== buildRaw) fail('第三方成就生成失败且无同 build 上一版可沿用: ' + e.message);
    tp = prev;
    log('沿用上一版第三方成就 revid=' + tp.revid);
  }
  const appended = tp.amosAppends.length;
  if (appended) {
    if (!amosZh || !amosEn || !zhRel || !enRel) fail('amos 数据块定位失败，无法追加第三方文本');
    if (!applyAmosAppends(path.join(STAGING, zhRel), tp.amosAppends, Math.max(0, tp.amosBase - amosZh.length), amosZh.length)) fail('zh amos 追加失败');
    if (!applyAmosAppends(path.join(STAGING, enRel), tp.amosAppends, Math.max(0, tp.amosBase - amosEn.length), amosEn.length)) fail('en amos 追加失败');
    originals.add(zhRel); originals.add(enRel);
  }
  writeFile(TP_JSON, JSON.stringify(tp));
  const count = tp.cats.reduce((s, c) => s + c.achievements.length, 0);
  log('第三方成就集：revid=' + tp.revid + ' 条目=' + count + ' 合成=' + synthCount + ' amos追加=' + appended);
  if (synthNames.length) log('合成条目抽样: ' + synthNames.join(' | '));
  if (dropped.length) log('丢弃未匹配官方且不在 7.3 清单的 BWIKI 行 ' + dropped.length + ' 条: ' + dropped.slice(0, 12).join(' | '));
  return { revid: tp.revid, count, appended, sampleAppend: tp.amosAppends[0] || null, zhRel, synthCount, dropped: dropped.length };
}
async function writeTpOnly() {
  const { offCats, amosZh, amosEn } = scanAchChunks(path.join(PUBLIC, 'static/js'));
  if (!offCats || !amosZh || !amosEn) fail('--tp-only：官方成就数据块定位失败');
  const bw = await fetchBwiki();
  const built = buildThirdParty(offCats, amosZh, amosEn, bw.rows);
  const local = readVersion();
  const tp = { build: local.build, revid: bw.revid, generatedAt: new Date().toISOString(), cats: built.cats, ver: built.ver, amosBase: built.baseIdx, amosAppends: built.appends };
  fs.writeFileSync(path.join(PUBLIC, TP_JSON), JSON.stringify(tp));
  log('TP_ONLY：revid=' + bw.revid + ' 条目=' + tp.cats.reduce((s, c) => s + c.achievements.length, 0) + ' 合成=' + built.synthSeq + ' amos追加=' + built.appends.length + ' -> ' + path.relative(ROOT, path.join(PUBLIC, TP_JSON)));
  if (built.synthNames.length) log('合成条目抽样: ' + built.synthNames.join(' | '));
  if (built.dropped.length) log('丢弃未匹配官方且不在 7.3 清单的 BWIKI 行 ' + built.dropped.length + ' 条: ' + built.dropped.slice(0, 12).join(' | '));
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
  '/achievements-thirdparty.json\n  Cache-Control: no-cache, must-revalidate\n\n' +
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
  if (TP_ONLY) { await writeTpOnly(); return; }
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
    if (AUTO && upToDate) {
      let tpRevid = null;
      try { tpRevid = await fetchBwikiRevid(); } catch (e) { log('AUTO：BWIKI revid 检查失败，跳过: ' + e.message); }
      const prevTp = readTpJsonFile(path.join(PUBLIC, TP_JSON));
      if (tpRevid != null && (!prevTp || prevTp.revid !== tpRevid)) { log('AUTO：第三方成就 revid 变化，强制重建一次'); }
      else { log('自动检查：已是最新，退出'); return; }
    }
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

    let tpInfo = null;
    try { tpInfo = await generateThirdParty(originals, buildRaw); }
    catch (e) { fail('生成第三方成就数据失败: ' + e.message); }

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
      thirdparty: tpInfo ? { revid: tpInfo.revid, count: tpInfo.count, appended: tpInfo.appended } : null,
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
    let hasTpRoute = false, hasTpLabel = false, hasTpApply = false, hasTpRef = false, hasTpAmos = false, hasTpGoal = false;
    for (const name of fs.readdirSync(jsDir)) {
      if (!name.endsWith('.js')) continue;
      const t = fs.readFileSync(path.join(jsDir, name), 'utf8');
      if (t.includes('achievement.thirdparty.index')) hasTpRoute = true;
      if (t.includes('第三方成就')) hasTpLabel = true;
      if (t.includes('__ccApplySrc')) hasTpApply = true;
      if (t.includes('__ccTPVer') && t.includes('__ccSrcRef') && t.includes('__ccSrcRef.value')) hasTpRef = true;
      if (t.includes('this._part=[];return Promise.resolve(__ccR)')) hasTpAmos = true;
      if (t.includes('window.__ccGM[cur[Number(e)].id]!=null')) hasTpGoal = true;
    }
    if (!hasTpRoute || !hasTpLabel || !hasTpApply || !hasTpRef) fail('新版本静态资源中找不到第三方成就页面补丁，放弃更新');
    if (!hasTpAmos) fail('新版本 app 主包中找不到第三方成就 amos 兼容补丁，第三方成就无法识别/导入，放弃更新');
    if (!hasTpGoal) fail('新版本静态资源中找不到第三方成就 goalMap 回退补丁，放弃更新');
    if (tpInfo) {
      const tpStaged = readTpJsonFile(path.join(STAGING, TP_JSON));
      if (!tpStaged || !Array.isArray(tpStaged.cats) || tpStaged.cats.length < 70) fail('第三方成就 JSON 结构异常');
      const tpCount = tpStaged.cats.reduce((s, c) => s + c.achievements.length, 0);
      if (tpCount < 1800) fail('第三方成就条目过少: ' + tpCount);
      if (tpStaged.amosAppends.length !== tpInfo.appended) fail('第三方 amos 追加计数不一致');
      const zhStaged = tpInfo.appended ? (renamed.get(path.basename(tpInfo.zhRel)) ? path.join(jsDir, renamed.get(path.basename(tpInfo.zhRel))) : path.join(STAGING, tpInfo.zhRel)) : null;
      if (tpInfo.appended && !fs.readFileSync(zhStaged, 'utf8').includes(JSON.stringify(tpInfo.sampleAppend))) fail('zh amos 未找到第三方追加文本');
      log('第三方成就校验通过：条目=' + tpCount + ' revid=' + tpStaged.revid + ' amos追加=' + tpInfo.appended);
    }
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
