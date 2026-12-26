// Shared by the toolbox and Route Studio. Seconds are relative to the activity.
(() => {
  const curves = {
    hr: {label:'心率', unit:'bpm', min:1, max:254, step:1, presets:{
      '轻松跑': [[0,95],[.18,133],[.68,146],[.85,143],[1,112]],
      '渐进跑': [[0,103],[.2,136],[.5,151],[.85,176],[1,148]],
      '间歇跑': [[0,108],[.14,140],[.24,175],[.34,128],[.46,178],[.55,134],[.68,180],[.8,130],[.9,173],[1,117]]
    }},
    alt: {label:'海拔', unit:'m', min:-500, max:12606.8, step:.1, presets:{
      '平路': [[0,20],[.28,21],[.6,19],[.88,20],[1,20]],
      '缓坡': [[0,20],[.25,32],[.7,88],[1,115]],
      '起伏': [[0,18],[.23,70],[.45,32],[.7,94],[.9,45],[1,23]]
    }}
  };
  const clamp = (n,min,max) => Math.min(max, Math.max(min,n));
  const stamp = s => Math.floor(s/60) + ':' + String(Math.round(s)%60).padStart(2,'0');
  const at = (points,duration) => {
    const values = new Map();
    for (const [f,v] of points) values.set(clamp(Math.round(f*duration),0,duration),v);
    values.set(0,points[0][1]);
    values.set(duration,points.at(-1)[1]);
    return [...values].sort((a,b)=>a[0]-b[0]);
  };
  let next = 0;
  class ProfileEditor {
    constructor(root, options) {
      this.root = root;
      this.options = options;
      this.id = 'profile' + (++next);
      this.key = 'hr';
      root.classList.add('pe');
      root.innerHTML = '<div class="pe-head"><div class="pe-switch"></div><span class="pe-status"></span></div>'
        + '<div class="pe-presets"></div><div class="pe-plot"></div><div class="pe-controls"></div>'
        + '<div class="pe-note" aria-live="polite"></div>';
      this.el = cls => root.querySelector('.pe-' + cls);
      this.el('plot').addEventListener('pointerdown', e => this.startDrag(e));
      this.el('plot').addEventListener('pointermove', e => this.drag(e));
      this.el('plot').addEventListener('lostpointercapture', () => {
        this.moving = null;
        this.render();
      });
      this.load({});
    }
    duration() {
      const n = Math.round(Number(this.options.duration()));
      return n > 0 && Number.isFinite(n) ? n : (this.originalDuration || 1200);
    }
    load(profile = {}) {
      this.moving = null;
      this.originalDuration = Math.max(0, Math.round(Number(profile.duration) || 0));
      this.original = {};
      for (const k of Object.keys(curves)) {
        const points = profile[k];
        if (points?.length) this.original[k] = points.map(([s,v])=>[s/(this.originalDuration||this.duration()),v]);
      }
      this.custom = {};
      this.selected = 0;
      this.render();
    }
    restore(data = {}) {
      this.moving = null;
      this.custom = {};
      for (const k of Object.keys(curves)) {
        const points = data[k];
        if (points?.length >= 2) {
          const end = Number(points.at(-1)[0]);
          if (end > 0) this.custom[k] = points.map(([s,v])=>[s/end,v]);
        }
      }
      this.selected = 0;
      this.render();
    }
    value() {
      const result = {};
      for (const k of Object.keys(this.custom)) result[k] = at(this.custom[k],this.duration());
      return result;
    }
    refresh() { this.render(); }
    points() {
      const k = this.key;
      return at(this.custom[k] || this.original[k] || Object.values(curves[k].presets)[0], this.duration());
    }
    change() {
      this.render();
      this.options.onChange?.();
    }
    setPoints(points) {
      this.custom[this.key] = points.map(([s,v])=>[s/this.duration(),v]);
      this.change();
    }
    edit() {
      // Editing starts from a small set of handles. Untouched samples are never reduced on save.
      const pts = this.points();
      const count = Math.min(pts.length, 9);
      this.selected = 0;
      this.setPoints(Array.from({length:count}, (_,i)=>pts[Math.round(i*(pts.length-1)/(count-1))]));
    }
    add(seconds) {
      const p = this.points();
      if (p.length >= 32) return this.note('最多可编辑 32 个节点');
      let i = 1;
      if (seconds == null) {
        for (let j=2;j<p.length;++j) if (p[j][0]-p[j-1][0]>p[i][0]-p[i-1][0]) i=j;
        seconds = Math.round((p[i][0] + p[i-1][0])/2);
      } else i = p.findIndex(([s]) => s>=seconds);
      if (i<1 || seconds<=p[i-1][0] || seconds>=p[i][0]) return this.note('请在两个时间点之间选择新的位置');
      const [a,b] = p[i-1], [c,d] = p[i];
      p.splice(i,0,[seconds,this.round(b + (d-b)*(seconds-a)/(c-a))]);
      this.selected = i;
      this.setPoints(p);
    }
    round(v) {
      const spec = curves[this.key];
      return clamp(this.key==='hr' ? Math.round(v) : Math.round(v*10)/10,spec.min,spec.max);
    }
    note(v) { this.el('note').textContent = v; }
    startDrag(e) {
      if (!this.custom[this.key] || e.button!==0) return;
      const plot = this.el('plot'), box = plot.querySelector('svg').getBoundingClientRect();
      const index = e.target.getAttribute('data-node');
      if (index == null) {
        const x = (e.clientX-box.left)/box.width;
        if (x > 0 && x < 1) this.add(Math.round(this.duration()*x));
        return;
      }
      this.selected = Number(index);
      this.moving = {box,low:this.low,span:this.span};
      plot.setPointerCapture(e.pointerId);
      this.render();
    }
    drag(e) {
      if (!this.moving || !this.el('plot').hasPointerCapture(e.pointerId)) return;
      const {box,low,span} = this.moving;
      const p = this.points(), i = this.selected;
      if (i && i<p.length-1) p[i][0] = clamp(Math.round(this.duration()*(e.clientX-box.left)/box.width),p[i-1][0]+1,p[i+1][0]-1);
      p[i][1] = this.round(low+span*(1-(e.clientY-box.top)/box.height));
      this.setPoints(p);
    }
    button(parent, text, handler, cls = '') {
      const el = document.createElement('button');
      el.type='button'; el.textContent=text; el.className=cls;
      el.addEventListener('click',handler);
      parent.append(el);
      return el;
    }
    render() {
      const k = this.key, spec = curves[k], edited = !!this.custom[k], orig = !!this.original[k];
      const p = this.points(), seconds = this.duration();
      this.selected = clamp(this.selected,0,p.length-1);
      this.root.dataset.channel = k;
      const sw = this.el('switch'), presets = this.el('presets'), controls = this.el('controls');
      sw.replaceChildren(); presets.replaceChildren(); controls.replaceChildren();
      for (const [id,item] of Object.entries(curves)) {
        const b = this.button(sw,item.label,()=>{this.key=id; this.selected=0; this.render();},id===k?'active':'');
        b.setAttribute('aria-pressed',id===k);
        b.dataset.channel=id;
        if(this.custom[id]) b.classList.add('modified');
      }
      this.el('status').textContent = edited ? '已自定义 · '+p.length+' 个节点' : orig ? '保留原曲线' : '模板预览 · 未应用';
      for(const [name,pts] of Object.entries(spec.presets)) {
        this.button(presets,name,()=>{this.custom[k]=pts; this.selected=0; this.change();},this.custom[k]===pts?'active':'');
      }
      if (edited) this.button(presets,orig?'恢复原值':'取消应用',()=>{delete this.custom[k];this.selected=0;this.change();},'pe-reset');
      else this.button(presets,'自定义',()=>this.edit(),'pe-reset');
      const ys=p.map(row=>row[1]), high=Math.max(...ys), low=Math.min(...ys);
      const margin = Math.max((high-low)*.18, k==='hr'?8:2);
      // Keep the axis still while dragging. Rescale once on pointer release.
      this.low=this.moving?.low ?? Math.floor(low-margin);
      this.span=this.moving?.span ?? Math.ceil(high+margin)-this.low;
      const xy = p.map(([s,v])=>[(s*100/seconds).toFixed(3), (100-(v-this.low)*100/this.span).toFixed(3)]);
      const path = xy.map(pair=>pair.join(',')).join(' ');
      const plot = this.el('plot');
      plot.classList.toggle('editing',edited);
      plot.innerHTML = '<div class="pe-axis"><span>'+ (this.low+this.span) +'</span><span>'+spec.unit+'</span><span>'+this.low+'</span></div>'
        + '<div class="pe-area"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="'+spec.label+'随时间变化">'
        + '<defs><linearGradient id="'+this.id+'" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".28"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>'
        + '<polygon points="0,100 '+path+' 100,100" fill="url(#'+this.id+')"/>'
        + '<polyline points="'+path+'" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" stroke-width="2.5" stroke-linejoin="round"/></svg>'
        + (edited ? xy.map(([x,y],j)=>'<span data-node="'+j+'" class="pe-point '+(j===this.selected?'chosen':'')+'" style="left:'+x+'%;top:'+y+'%" title="'+stamp(p[j][0])+' · '+p[j][1]+' '+spec.unit+'"></span>').join('') : '')
        + '<div class="pe-times">'+[0,.25,.5,.75,1].map(f=>'<span>'+stamp(Math.round(seconds*f))+'</span>').join('')+'</div></div>';
      if (!edited) {
        controls.textContent='起点 '+ys[0]+'   ·   最高 '+high+'   ·   终点 '+ys.at(-1)+' '+spec.unit;
        this.note(orig ? '可选模板或自定义节点。编辑前保留原始采样。' : '点击模板即可应用，时间随运动时长调整。');
        return;
      }
      const i=this.selected, fixed=i===0||i===p.length-1;
      const sel=document.createElement('select');sel.setAttribute('aria-label','选择节点');
      p.forEach(([s],j)=>sel.add(new Option((j===0?'起点':j===p.length-1?'终点':'节点 '+j)+' · '+stamp(s),j,false,j===i)));
      sel.onchange=()=>{this.selected=+sel.value; this.render();};
      controls.append(sel);
      const field = (label,val,min,max,step,disabled,onChange)=>{
        const box = document.createElement('label'); box.textContent=label;
        const inp=document.createElement('input');
        Object.assign(inp,{type:'number',value:val,min,max,step,disabled,required:true});
        inp.onchange=()=>{
          if(!inp.checkValidity()){ inp.reportValidity(); inp.value=val; return; }
          onChange(Number(inp.value));
        };
        box.append(inp);controls.append(box);
      };
      field('时间 (秒)',p[i][0],fixed?0:p[i-1][0]+1,fixed?seconds:p[i+1][0]-1,1,fixed,v=>{p[i][0]=v;this.setPoints(p);});
      field(spec.label+' ('+spec.unit+')',p[i][1],spec.min,spec.max,spec.step,false,v=>{p[i][1]=v;this.setPoints(p);});
      this.button(controls,'＋ 节点',()=>this.add()).disabled=p.length>=32||p.length>=seconds+1;
      this.button(controls,'删除',()=>{p.splice(i,1);this.selected--;this.setPoints(p);}).disabled=fixed;
      this.note('拖动圆点或输入数值。点图中空白处可增加节点，起止时间固定。');
    }
  }
  window.ProfileEditor=ProfileEditor;
})();
