function toast(msg){
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('on'), 2800);
}
function fallbackCopy(text, done){
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed'; ta.style.top = '-999px'; ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { if (document.execCommand('copy')) done(); else toast('抖音号 ' + text); }
  catch(e){ toast('抖音号 ' + text); }
  document.body.removeChild(ta);
}
// 教学视频：抖音号 93391271128，点一下复制（抖音没有稳定的「按抖音号直达」网页链接，
// 复制号再在 App 里搜索最可靠，避免放一个会失效的深链）。
const DY_ID = '93391271128';
function openVideo(){
  const done = () => toast('抖音号已复制：' + DY_ID + '，打开抖音搜索即可看到教学视频');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(DY_ID).then(done).catch(() => fallbackCopy(DY_ID, done));
  } else {
    fallbackCopy(DY_ID, done);
  }
}

function toB64(buf){
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function importViaPhone(){
  const rev=recordRevision(), id=states.fit.request;
  const f = $('file').files[0];
  if (!f) { log('先在「选择 .fit 文件」里选一个文件。', 'bad'); return; }
  const t = getToken();
  if (!t) { log('先填 token。', 'bad'); return; }
  const manual = !!($('impManual') && $('impManual').checked);
  $('importOut').textContent = '进行中…（推文件' + (manual ? ' + 打开 Keep 页' : ' + 自动点选择器') + '，约 60–120 秒，别动模拟器）';
  log('① 准备导入：把 ' + f.name + ' 推到模拟器' + (manual ? '，再把 Keep 停在「我的 → 全部数据 → 运动数据同步」……' : '，并点到「我的 → 全部数据 → 运动数据同步 → 去上传 → 选择文件 → 下载 → 点中它」……'));
  try {
    const buf = await f.arrayBuffer();
    const res = await api('/api/import', {mode: 'prepare', name: f.name, b64: toB64(buf), token: t, manual: manual});
    if (rev!==recordRevision() || id!==states.fit.request) return;
    if (res.error) { $('importOut').textContent = '✗ ' + res.error; log('准备失败：' + res.error, 'bad'); return; }
    $('importOut').textContent = (res.ok ? '✓ ' : '⚠️ ') + res.msg;
    log((res.ok ? '已就位。\n' : '没准备好。\n') + res.msg, res.ok ? 'ok' : 'bad');
  } catch (e) {
    if (rev!==recordRevision() || id!==states.fit.request) return;
    $('importOut').textContent = '✗ ' + e;
    log('准备异常：' + e, 'bad');
  }
}

function importStartMs(){ return parsed?.startEpochMs; }

async function importFinish(){
  const rev=recordRevision(), id=states.fit.request;
  const t = getToken();
  if (!t) { log('先填 token。', 'bad'); return; }
  const startMs = importStartMs();
  if (!startMs) { log('先在「从 FIT 导入」里选一次文件（要知道开始时间才能核对）。', 'bad'); return; }
  $('importOut').textContent = '等待记录出现…最多 5 分钟';
  log('② 正在轮询账号，等这条记录出现（开始时间 ' + new Date(startMs).toLocaleString('zh-CN') + '）……');
  try {
    const res = await api('/api/import', {mode: 'finish', token: t, startTime: startMs, timeout: 300});
    if (rev!==recordRevision() || id!==states.fit.request) return;
    if (res.error) { $('importOut').textContent = '✗ ' + res.error; log('确认失败：' + res.error, 'bad'); return; }
    $('importOut').textContent = (res.ok ? '✓ ' : '⚠️ ') + res.msg;
    log((res.ok ? '导入成功。\n' : '还没成功。\n') + res.msg, res.ok ? 'ok' : 'bad');
    if (res.ok) log('已在当前账号中找到记录。可在「克隆记录」页拉取并检查数据。', 'ok');
  } catch (e) {
    if (rev!==recordRevision() || id!==states.fit.request) return;
    $('importOut').textContent = '✗ ' + e;
    log('确认异常：' + e, 'bad');
  }
}

function pad2(n){ return String(n).padStart(2, '0'); }

function formDate(){
  // 把 #f_date + #f_time 拼成本地时间的 Date，失败返回 null
  const dv = ($('f_date').value || '').trim();
  if (!dv) return null;
  const tv = ($('f_time').value || '00:00').trim() || '00:00';
  const dp = dv.split('-').map(Number);
  const tp = tv.split(':').map(Number);
  if (dp.length !== 3) return null;
  const d = new Date(dp[0], dp[1] - 1, dp[2], tp[0] || 0, tp[1] || 0, tp[2] || 0);
  return isNaN(d.getTime()) ? null : d;
}

function setFormDate(d){
  if (!d) return;
  $('f_date').value = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  $('f_time').value = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function shiftForm(sec){
  const d = formDate() || new Date();
  setFormDate(new Date(d.getTime() + sec * 1000));
  markDirty(states.clone);
}

function setFormNow(){ setFormDate(new Date()); markDirty(states.clone); }

/* ---------------- 样本库：2.02~2.09 公里的现成数据 ---------------- */
const CLONE_SAMPLES = [
  {name:'01 轻松恢复跑', km:2.03, dur:853, kcal:170, cad:166, hravg:142, hrmax:158, feel:8,
   note:'最慢、心率最低的一档：连续训练日里挑它当恢复跑。'},
  {name:'02 轻松有氧', km:2.06, dur:803, kcal:165, cad:170, hravg:150, hrmax:166, feel:10,
   note:'能正常说话的有氧配速，心率 150 上下，适合日常打底。'},
  {name:'03 标准慢跑', km:2.08, dur:780, kcal:163, cad:172, hravg:155, hrmax:170, feel:12,
   note:'最像普通人日常跑的一档：6 分出头配速，步频 172。'},
  {name:'04 匀速跑', km:2.05, dur:738, kcal:158, cad:174, hravg:158, hrmax:174, feel:14,
   note:'6:00 整配速，心率 158，进入「有点喘但还能撑」的区间。'},
  {name:'05 节奏跑', km:2.04, dur:673, kcal:150, cad:176, hravg:168, hrmax:182, feel:18,
   note:'5:30 配速的节奏跑，心率 168 上下，练的是乳酸阈值。'},
  {name:'06 快节奏', km:2.07, dur:658, kcal:148, cad:180, hravg:172, hrmax:186, feel:20,
   note:'最快的一档：5:18 配速、步频 180、心率 172，接近全力。'},
  {name:'07 爬坡小跑', km:2.02, dur:697, kcal:145, cad:175, hravg:165, hrmax:180, feel:17,
   note:'距离最短但心率不低：上坡多，配速 5:45 却比平路更费劲。'},
  {name:'08 天热心率偏高', km:2.09, dur:847, kcal:175, cad:168, hravg:152, hrmax:168, feel:11,
   note:'配速慢（6:45）但心率比同配速高 8~10 下——天气热、没睡好时就是这样。'},
  {name:'09 疲劳跑', km:2.05, dur:841, kcal:165, cad:164, hravg:146, hrmax:162, feel:9,
   note:'腿沉：步频掉到 164、感受只有 9，心率也上不去，典型的疲劳日。'},
  {name:'10 状态好', km:2.06, dur:721, kcal:152, cad:176, hravg:162, hrmax:177, feel:16,
   note:'5:50 配速还有余力，心率 162，步幅接近 1 米。'}
];

function samplePace(s){ return Math.round(s.dur / s.km); }

function sampleLabel(s){
  const p = samplePace(s);
  return s.name + ' ｜ ' + s.km.toFixed(2) + ' km ｜ ' + Math.floor(s.dur / 60) + ':' + pad2(s.dur % 60)
       + ' ｜ 配速 ' + Math.floor(p / 60) + ':' + pad2(p % 60) + ' ｜ ' + s.kcal + ' 千卡';
}

function initSamples(){
  const sel = $('s_pick');
  if (!sel) return;
  sel.innerHTML = CLONE_SAMPLES.map(function(s, i){
    return '<option value="' + i + '">' + sampleLabel(s) + '</option>';
  }).join('');
  sel.onchange = sampleInfo;
  sampleInfo();
}

function sampleInfo(){
  const sel = $('s_pick'); if (!sel) return;
  const s = CLONE_SAMPLES[parseInt(sel.value, 10) || 0]; if (!s) return;
  const p = samplePace(s);
  const st = Math.round(s.cad * s.dur / 60);
  const stride = s.km * 1000 / st;
  const bits = [
    '配速 ' + Math.floor(p / 60) + ':' + pad2(p % 60),
    '总步数 ' + st + ' 步',
    '步幅 ' + stride.toFixed(2) + ' 米',
    '步频 ' + s.cad + ' 步/分',
    '心率 ' + s.hravg + '（最大 ' + s.hrmax + '）',
    '卡路里 ' + s.kcal,
    '感受 ' + s.feel + '/30'
  ];
  $('s_info').textContent = '这一条：' + bits.join(' · ') + '。' + s.note
    + ' 分段按每整公里自动切（1 公里 + 1 公里 + 最后一截），和 Keep 原生记录一样。';
}

/* ---------------- 开机自启（写 HKCU 的 Run 项） ---------------- */
async function loadAutostart(){
  const box = $('autostart');
  if (!box) return;
  try {
    const d = await (await fetch('/api/autostart')).json();
    box.checked = !!d.enabled;
    box.disabled = !d.installed;
    $('autostartState').textContent =
      !d.supported ? '仅 Windows 支持'
      : (!d.installed ? '源码运行，不写启动项'
        : (d.enabled ? (d.managed ? '已开启' : '已开启（指向旧目录，点一下开关会修正）') : '未开启'));
  } catch (e) {
    $('autostartState').textContent = '读取失败';
  }
}

async function setAutostart(on){
  const box = $('autostart');
  const state = $('autostartState');
  if (state) state.textContent = '保存中…';
  try {
    const res = await fetch('/api/autostart', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({enabled: !!on})
    });
    const d = await res.json();
    if (!d.ok) {
      box.checked = !on;
      if (state) state.textContent = d.message || '没改成';
      return;
    }
    if (state) state.textContent = d.message || '';
    setTimeout(loadAutostart, 400);
  } catch (e) {
    box.checked = !on;
    if (state) state.textContent = '保存失败：' + e;
  }
}

/* ---------------- 路线工坊（做 FIT）：探测 / 拉起 / 内嵌 ---------------- */
async function studioCall(start){
  try {
    const res = await fetch(start ? '/api/studio/start' : '/api/studio/status',
      start ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : undefined);
    return await res.json();
  } catch (e) {
    return { ok: false, error: '连不上工具箱自己的接口：' + e };
  }
}

async function ensureStudio(){
  const s = await studioCall(false);
  if (s.ok) return s;
  $('studioState').textContent = '正在启动路线工坊…（第一次约 2–3 秒）';
  return studioCall(true);
}

function studioProblem(s){
  if (s.error) return '✗ ' + s.error;
  if (s.exists === false) return '✗ 没找到路线工坊目录：' + (s.dir || '');
  if (!s.node) return '✗ 没找到 Node.js（路线工坊需要 Node 20+）';
  return '✗ 路线工坊没启动起来';
}

async function openStudio(){
  // 新标签先占位，避免「await 完再 window.open」被浏览器当成弹窗拦掉；
  // 服务已经预热时这里几乎是瞬开。
  const tab = window.open('about:blank', '_blank');
  let s = await studioCall(false);
  if (!s.ok) {
    $('studioState').textContent = '正在启动路线工坊…';
    s = await studioCall(true);
  }
  if (s.ok) {
    if (tab) {
      try { tab.location.replace(s.url); } catch (e) { window.open(s.url, '_blank', 'noopener'); }
    } else {
      window.open(s.url, '_blank', 'noopener');
    }
    $('studioState').textContent = '工坊地址 ' + s.url;
  } else {
    if (tab) { try { tab.close(); } catch (e) {} }
    $('studioState').textContent = studioProblem(s);
  }
}

async function inlineStudio(){
  const s = await ensureStudio();
  if (!s.ok) {
    $('studioState').textContent = studioProblem(s);
    return;
  }
  $('studioFrame').src = s.url;
  $('studioWrap').classList.remove('hidden');
  $('studioWrap').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('studioState').textContent = '已在页内打开。导出后回到「从 FIT 导入」选择文件。';
}

function closeStudio(){
  $('studioWrap').classList.add('hidden');
  $('studioFrame').src = 'about:blank';
}
