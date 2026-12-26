'use strict';
const $ = id => document.getElementById(id);
let parsed = null;
let active = 'fit';
let presets = [];
let writing = false;
let review = null;
const columns = [
  ['km','距离 (km)','0.00',.00001,10000,'any','km'],
  ['dur','时长 (秒)','1200',1,604800,1,'duration'],
  ['kcal','热量 (kcal)','保留原值',0,1000000,'any','calorie'],
  ['cad','步频 (步/分)','保留原值',0,1000,'any','cadence'],
  ['hravg','平均心率','bpm',1,254,'any','hrAvg'],
  ['hrmax','最高心率','bpm',1,254,'any','hrMax'],
  ['feel','感受 (1–30)','不填写',-1,30,1,'feel'],
  ['load','运动负载','保留原值',0,32767,'any','trainingLoad'],
  ['laps','分段数','按公里划分',1,10000,1,'laps']
];

function log(msg,cls='') {
  $('log').className=cls;
  $('log').textContent=String(msg);
  if (cls==='bad') toast(String(msg).slice(0,95));
}
async function api(path,body) {
  try {
    const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return await response.json();
  } catch {
    return {error:'未收到本地服务的有效回复。若已提交，请先查询记录再决定是否重试。'};
  }
}
function makeState(name,prefix) {
  const panel=document.createElement('div');
  panel.id=name+'Fields';
  const grid=document.createElement('div'); grid.className='grid';
  panel.append(grid);
  const more=document.createElement('details');
  more.innerHTML='<summary>分段设置</summary><div class="row"></div>';
  panel.append(more);
  const state={name,prefix,panel,source:null,version:0,fields:{},text:'',dirty:false,customJson:false,request:0};
  for (const [short,title,ph,min,max,step,key] of columns) {
    const label=document.createElement('label');
    label.textContent=title;
    const input=document.createElement('input');
    Object.assign(input,{id:prefix+'_'+short,type:'number',min,max,step,placeholder:ph});
    label.append(input); state.fields[key]=input;
    (key==='laps'?more.querySelector('.row'):grid).append(label);
    input.addEventListener('input',()=>{
      if(key==='duration') {
        state.chart.refresh();
        syncHeart(state);
      }
      markDirty(state);
    });
  }
  more.querySelector('.row').append('留空沿用原分段。距离或时长变化时按整公里重算，填数字则等分。');
  $('fields').append(panel);
  state.chart=new ProfileEditor($(name+'Chart'),{
    duration:()=>Number(state.fields.duration.value),
    onChange:()=>{syncHeart(state);markDirty(state);}
  });
  return state;
}
const states={fit:makeState('fit','e'),clone:makeState('clone','f')};

// 自定义心率时，表单改为展示曲线统计值，避免两套输入互相覆盖。
function syncHeart(state) {
  const points=state.chart.value().hr;
  const {hrAvg,hrMax}=state.fields;
  if(points) {
    if(!hrAvg.disabled) state.beforeCurve=[hrAvg.value,hrMax.value];
    let area=0;
    for(let i=1;i<points.length;i++) {
      const [t,v]=points[i], [last,y]=points[i-1];
      area+=(t-last)*(v+y)/2;
    }
    hrAvg.value=Number((area/points.at(-1)[0]).toFixed(1));
    hrMax.value=Math.max(...points.map(p=>p[1]));
  } else if(hrAvg.disabled) {
    [hrAvg.value,hrMax.value]=state.beforeCurve;
  }
  hrAvg.disabled=hrMax.disabled=!!points;
  hrAvg.title=hrMax.title=points?'由心率曲线计算，恢复原曲线后可以手填':'';
}

function markDirty(state) {
  state.dirty=true; state.version++;
  if(active===state.name) updateDraftInfo();
}
function tab(name) {
  if(!states[name]) return;
  active=name;
  document.querySelectorAll('.tab').forEach(t=>t.classList.toggle('on',t.dataset.tab===name));
  for(const s of Object.values(states)) {
    for(const el of [s.panel,$(s.name+'Chart'),$('pane-'+s.name)]) el.classList.toggle('hidden',s.name!==name);
  }
  $('presetSel').value=''; $('presetDelete').hidden=true;
  $('btnWrite').textContent=name==='fit'?'写入 Keep':'克隆写入';
  $('payload').value=states[name].text;
  updateDraftInfo();
}
function updateDraftInfo() {
  const state=states[active];
  const d=state.draft;
  $('btnWrite').disabled=writing||!state.source;
  $('apply').disabled=!state.source;
  const msg=!d ? (active==='fit'?'请先选择 FIT 文件。通过草稿写入不会生成地图。':'请先选中或读取源记录。')
    : state.dirty ? '有未预览的修改。写入前将自动更新草稿。'
    : state.customJson ? '已编辑 JSON，写入时将使用这份草稿。'
    : [(d.distance/1000).toFixed(2)+' km',d.duration+' 秒',d.heartRate?.averageHeartRate ? '平均心率 '+d.heartRate.averageHeartRate : null,
      '感受 '+(d.feel>0?d.feel:'—'),'负载 '+(state.preview?.trainingLoad??'—'),d.geoPoints?'保留源地图':'无地图'].filter(Boolean).join('  ·  ');
  $('draftInfo').textContent=msg;
}
function setDraft(state,response) {
  state.draft=response?.draft;
  state.preview=response?.profile;
  state.text=state.draft?JSON.stringify(state.draft,null,2):'';
  state.customJson=false;
  state.dirty=false;
  if (state.name===active) {
    $('payload').value=state.text;
    updateDraftInfo();
  }
}
function setSource(state,response) {
  state.version++;
  state.source=response;
  const d=response?.draft || {}, profile=response?.profile || {};
  state.fields.hrAvg.disabled=state.fields.hrMax.disabled=false;
  const data={duration:d.duration,km:d.distance!=null?Number((d.distance/1000).toFixed(8)):null,
    calorie:d.calorie, cadence:d.averageStepFrequency,hrAvg:d.heartRate?.averageHeartRate,
    hrMax:d.heartRate?.maxHeartRate,feel:d.feel>0?d.feel:null,trainingLoad:profile.trainingLoad};
  for(const [key,input] of Object.entries(state.fields)) input.value=data[key]??'';
  state.chart.load(profile);
  if (state.name==='clone') {
    if(d.startTime) setFormDate(new Date(d.startTime));
    else { $('f_date').value=''; $('f_time').value=''; }
  }
  if (state.name===active) { $('presetSel').value=''; $('presetDelete').hidden=true; }
  setDraft(state,response);
}
function resetFields() {
  const s=states[active];
  setSource(s,s.source);
  toast(s.source?'已恢复源数据':'已重置编辑内容');
}
function readFields(state) {
  const out={profile:state.chart.value()};
  for(const [key,input] of Object.entries(state.fields)) {
    if (!input.checkValidity()) { input.reportValidity();throw new Error('请检查'+input.parentElement.textContent); }
    if(input.value!=='') out[key]=Number(input.value);
  }
  if(out.feel===0) throw new Error('感受请填 1–30，留空可沿用原值。');
  if (out.profile.hr) { delete out.hrAvg; delete out.hrMax; }
  return out;
}
function submission(state) {
  const data=readFields(state);
  if(data.km!=null) {data.distance=data.km*1000;delete data.km;}
  if(state.name==='clone'){
    const date=formDate();
    if (!date || !$('f_time').value) throw new Error('请选择开始日期和时间。');
    if(date.getTime()!==Math.floor(state.source.draft.startTime/1000)*1000) data.startTime=date.getTime();
  }
  return data;
}
function setFormFromSource() {
  const start=states.clone.source?.draft.startTime;
  if (!start) return toast('请先读取一条记录');
  setFormDate(new Date(start)); markDirty(states.clone);
}
for(const id of ['f_date','f_time']) $(id).addEventListener('input',()=>markDirty(states.clone));

function resetCloneSource() {
  states.clone.request++;
  review=null;
  $('review').hidden=true;
  setSource(states.clone,null);
  $('importOut').textContent='';
  log('等待选择运动记录');
}
async function cloneRead() {
  const token=getToken(), logId=$('c_logId').value.trim();
  if (!token) return;
  if (!logId) return toast('请先选择源记录或填写记录 ID');
  const s=states.clone, version=recordRevision(), request=++s.request;
  log('正在读取源记录…');
  const result=await api('/api/clone',{token,logId,write:false});
  if (version!==recordRevision() || request!==s.request) return;
  if (result.error) return log(result.error,'bad');
  setSource(s,result);
  log(result.hasMap?'已读取源记录和地图轨迹。':'已读取源记录，这条记录没有地图轨迹。',result.hasMap?'ok':'warn');
}
function showSummary(p) {
  $('summary').replaceChildren();
  const pace=p.distanceM&&p.elapsedSec?Math.round(p.elapsedSec*1000/p.distanceM):0;
  for(const [key,value] of [
    ['开始时间',p.startEpochMs?new Date(p.startEpochMs).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—'],
    ['平均配速',pace?Math.floor(pace/60)+"′"+pad2(pace%60)+'″':'—'],
    ['采样点',p.pointCount],['总步数',p.steps??'—']]) {
    const line=document.createElement('span'), b=document.createElement('b');
    b.textContent=value; line.append(key,b); $('summary').append(line);
  }
}
async function parseFile() {
  const file=$('file').files[0], s=states.fit, id=++s.request;
  setSource(s,null); parsed=null;
  $('summary').replaceChildren(); $('importOut').textContent='';
  $('fileTitle').textContent=file?.name || '拖入 FIT 文件，或点击选择';
  $('fileHint').textContent=file?'正在解析…':'在本机解析运动数据，生成可编辑草稿';
  if(!file) return;
  try {
    if(!/\.fit$/i.test(file.name)) throw new Error('请选择扩展名为 .fit 的文件');
    const result=await api('/api/parse',{b64:toB64(await file.arrayBuffer())});
    if(id!==s.request) return;
    if(result.error) throw new Error(result.error);
    parsed=result.parsed;
    showSummary({...parsed,steps:parsed.steps??result.draft.totalSteps});
    setSource(s,result);
    $('fileHint').textContent=(file.size/1024).toFixed(1)+' KB · 已解析，可以编辑数据';
    log('FIT 已读入，原始文件保持不变。草稿写入不包含地图。','ok');
  } catch(e) {
    if(id!==s.request) return;
    $('fileHint').textContent='解析失败，请重新选择';
    log(e.message,'bad');
  }
}
$('file').addEventListener('change',parseFile);
$('drop').ondragover=e=>{e.preventDefault();$('drop').classList.add('over');};
$('drop').ondragleave=()=>$('drop').classList.remove('over');
$('drop').ondrop=e=>{
  e.preventDefault();$('drop').classList.remove('over');
  if(e.dataTransfer.files.length!==1) return toast('请一次选择一个 FIT 文件');
  $('file').files=e.dataTransfer.files; parseFile();
};

$('payload').oninput=()=>{
  const s=states[active];
  s.version++; s.text=$('payload').value; s.customJson=true;
  updateDraftInfo();
};
function copyPayload() {
  const text=$('payload').value;
  if(!text) return toast('请先生成草稿');
  navigator.clipboard.writeText(text).then(()=>toast('已复制草稿')).catch(()=>toast('复制失败，请手动复制草稿'));
}

async function preview() {
  const state=states[active];
  if(!state.source) return;
  if(state.customJson && !confirm('重新预览将用源数据和当前表单替换手改的 JSON，继续吗？')) return;
  const version=state.version;
  try {
    const result=await api('/api/payload/apply',{draft:state.source.draft,fields:submission(state)});
    if(version!==state.version||active!==state.name) return;
    if(result.error) throw new Error(result.error);
    setDraft(state,result);
    log('草稿已更新。\n'+$('draftInfo').textContent,'ok');
    return result.draft;
  } catch(e) { log(e.message,'bad'); }
}
async function writeRecord() {
  if(writing) return;
  const s=states[active], token=getToken(), rev=recordRevision();
  if(!s.source || !token) return;
  writing=true; updateDraftInfo();
  try {
    const draft=s.dirty ? await preview() : JSON.parse(s.text);
    if (!draft || rev!==recordRevision() || active!==s.name) return;
    const version=s.version;
    review=null;
    $('review').hidden=true;
    log('正在写入 Keep…');
    const result=await api('/api/write',{token,draft});
    if(rev!==recordRevision()) return;
    if(result.error) throw new Error(result.error);
    log((result.ok?'写入成功':'未确认新增记录')+'\n'+(result.explain||''),result.ok?'ok':'warn');
    toast(result.ok?'写入成功':'未确认新增记录，请查看操作结果');
    if(result.ok) {
      if(result.logId) {
        review={logId:result.logId,rev};
        $('review').hidden=false;
      }
      if(s.name==='clone' && s.version===version && $('s_advance').checked) {
        setFormDate(new Date(draft.startTime+(draft.duration+600)*1000)); markDirty(s);
      }
    }
  } catch(e) { log(e.message,'bad'); }
  finally { writing=false; updateDraftInfo(); }
}

async function checkUploaded() {
  const request=review, token=getToken();
  if(!request || !token || request.rev!==recordRevision()) return;
  $('review').disabled=true;
  try {
    const res=await api('/api/record/summary',{token,logId:request.logId});
    if(review!==request || request.rev!==recordRevision()) return;
    if(res.error) return log('暂时无法核对，记录可能还在处理中。'+res.error,'warn');
    const r=res.summary;
    log(['Keep 记录详情返回',
      '心率  '+(r.heartPoints?r.heartPoints+' 个采样点':r.heartAverage?'平均 '+r.heartAverage+' bpm':'未返回'),
      '海拔  '+(r.altitudePoints?r.altitudePoints+(r.splitOnly?' 个分段值':' 个采样点'):'未返回'),
      '感受  '+(r.feel>0?r.feel+' / 30':'未返回'),
      '运动负载  '+(r.trainingLoad??'未返回')].join('\n'));
  } finally { $('review').disabled=false; }
}

async function loadPresets() {
  try {
    presets=(await (await fetch('/api/presets')).json()).presets || [];
    $('presetSel').replaceChildren(new Option('套用预设',''));
    presets.forEach((p,i)=>$('presetSel').add(new Option(p.name,String(i))));
    $('presetDelete').hidden=true;
  } catch { log('未能载入本地预设。','warn'); }
}
function applyPreset() {
  const i=$('presetSel').value;
  $('presetDelete').hidden=i==='';
  if(i==='')return;
  applyValues(states[active],presets[+i].data);
  toast('已套用预设，开始时间保持不变');
}
function applyValues(s,data) {
  s.fields.hrAvg.disabled=s.fields.hrMax.disabled=false;
  for(const [k,el] of Object.entries(s.fields)) el.value=data[k]??'';
  s.chart.restore(data.profile);
  syncHeart(s);
  markDirty(s);
}
async function savePreset() {
  try {
    const data=readFields(states[active]);
    const name=prompt('预设名称')?.trim();
    if(!name || (presets.some(p=>p.name===name) && !confirm('覆盖同名预设？'))) return;
    const result=await api('/api/presets/save',{name,data});
    if(result.error) throw new Error(result.error);
    await loadPresets();
    toast('预设已保存在本机');
  } catch(e) {log(e.message,'bad');}
}
async function deletePreset() {
  const p=presets[$('presetSel').value];
  if(!p||!confirm('删除预设「'+p.name+'」？')) return;
  const result=await api('/api/presets/delete',{name:p.name});
  if(result.error) return log(result.error,'bad');
  await loadPresets();
}
function sampleApply() {
  const s=CLONE_SAMPLES[Number($('s_pick').value)];
  applyValues(states.clone,{km:s.km,duration:s.dur,calorie:s.kcal,cadence:s.cad,hrAvg:s.hravg,hrMax:s.hrmax,feel:s.feel});
  toast('已套用样本，请核对后再写入');
}

document.querySelector('.contours').innerHTML=Array.from({length:12},(_,i)=>
  '<path transform="translate('+i*8+' '+i*4+')" d="M37 -10 Q5 26 70 50 T58 106 Q20 121 26 166"/>').join('')
  +'<path stroke="#65f5bf" stroke-width="2.6" d="M172 26 C128 17 146 62 100 62 S91 124 50 117"/><circle cx="172" cy="26" r="4" fill="#abefce"/><circle cx="50" cy="117" r="4" fill="#abefce"/>';
tab('fit');
initSamples(); loadPresets(); loadAccounts(); loadAutostart();
if(new URLSearchParams(location.search).get('studio')==='inline') inlineStudio();
