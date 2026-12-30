import {showUsage} from './usage.mjs'
import {setupMarks,svgMark} from './marks.mjs'
const pen=setupMarks()
document.getElementById('markStyle').onchange=()=>{if(state.mode>=2)overlay()}
const el = id => document.getElementById(id);
const token = location.hash.slice(1);
const esc = val => String(val ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const valid = n => Number.isFinite(n) && n >= 0 && n <= 1;
const rect = a => Array.isArray(a) && a.length===4 && a.every(valid) && a[0]<a[2] && a[1]<a[3];
const point = a => Array.isArray(a) && a.length===2 && a.every(valid);
const copy = obj => JSON.parse(JSON.stringify(obj));
const state = {job:null,count:0,page:0,mode:0,layout:null,qi:0,tool:null,zoom:100,revision:0,pages:[],dirty:false,working:false,
  recognizer:'local',capabilities:null,recognition:null};
const path = suffix => '/api/jobs/'+state.job+(suffix?'/'+suffix:'');
const currentLayout = () => state.layout?.overrides?.[state.page] ?? state.layout;
const currentQuestion = () => currentLayout()?.items[state.qi];
const currentPage = () => state.pages.find(p=>p.page===state.page);
const ungraded = p => p.items.some(x=>x.status==='review');
const pending = p => p.nameNeedsReview || ungraded(p);
const question = id => ({id:String(id),key:'',maxPoints:1,options:{A:null,B:null,C:null,D:null},mark:null});
const newLayout = () => ({aspectRatio:el('preview').naturalWidth/el('preview').naturalHeight,nameBox:null,items:[question(1)]});
const names = ['导入试卷','标记版式','批改复核','导出反馈'];
const labels = {correct:'正确',incorrect:'错误',partial:'部分得分',review:'待手批'};
const notice = text => {el('message').textContent=text||''; el('message').hidden=!text};
const ask = text => new Promise(resolve=>{
  el('askText').textContent=text;
  el('ask').returnValue='cancel';
  el('ask').onclose=()=>resolve(el('ask').returnValue==='yes');
  el('ask').showModal();
});
async function api(url,method='GET',input,blob=false){
  if(!url.startsWith('/api/')) throw new Error('请求地址无效。');
  const headers={'x-papergrade-token':token};
  const init={method,headers,redirect:'error',credentials:'omit',cache:'no-store'};
  if(input!==undefined){
    const pdf=input instanceof Blob;
    headers['Content-Type']=pdf?'application/pdf':'application/json';
    init.body=pdf?input:JSON.stringify(input);
  }
  const response=await fetch(url,init);
  if(!response.ok){
    const info=await response.json().catch(()=>({}));
    throw new Error(info.error||'无法处理，请检查文件后重试。');
  }
  if(blob)return response.blob();
  const data=await response.json();
  const usage=response.headers.get('X-PaperGrade-Usage');
  if(method==='DELETE')showUsage(null);
  else if(usage || data.usage)showUsage(usage?JSON.parse(usage):data.usage);
  return data;
}
async function run(label,work){
  if(state.working)return;
  el('markStyle').inert=true;state.working=true;notice('');
  el('busy').textContent=label;el('busy').hidden=false;
  document.body.classList.add('busy');
  for(const area of ['start','desk','destroy'])el(area).inert=true;
  try{await work()}catch(err){notice(err.message||'操作失败');el('message').scrollIntoView({block:'nearest'})}
  finally{
    for(const area of ['start','desk','destroy'])el(area).inert=false;
    el('markStyle').inert=false;state.working=false;document.body.classList.remove('busy');el('busy').hidden=true;
  }
}
function download(blob,name){
  const a=document.createElement('a'),url=URL.createObjectURL(blob);
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
function stepbar(){
  el('progress').innerHTML=names.map((n,i)=>'<span class="step '+(i===state.mode?'now':i<state.mode?'done':'')+'"><b>'+(i<state.mode?'✓':i+1)+'</b>'+n+'</span>').join('<span class="divider"></span>');
  el('start').hidden=!!state.job;el('desk').hidden=!state.job;el('destroy').hidden=!state.job;
}
async function loadImage(page){
  const blob=await api(path('preview/'+page),'GET',undefined,true);
  const url=URL.createObjectURL(blob),old=el('preview').src;
  const tmp=new Image();tmp.src=url;
  try{await tmp.decode()}catch(err){URL.revokeObjectURL(url);throw new Error('预览加载失败，请重试。')}
  el('preview').src=url;if(old.startsWith('blob:'))URL.revokeObjectURL(old);
  await el('preview').decode();
  state.page=page;state.qi=0;state.tool=null;
  el('scroll').scrollTo(0,0);
}
function answerError(q){
  if(!point(q.mark))return '请标出批改符号的位置。';
  if(!(q.maxPoints>0&&q.maxPoints<=1000))return '请设置题目满分。';
  if(q.type==='manual')return '';
  if(!q.options||!Object.hasOwn(q.options,q.key))return '请选择标准答案。';
  if(!Object.values(q.options).every(rect))return '请补完所有选项区域。';
  return '';
}
function validateLayout(l,strict=false,sub=false){
  if(!l||!Array.isArray(l.items)||!l.items.length||l.items.length>200)throw new Error('每份版式至少 1 题，至多 200 题。');
  if(l.nameBox!=null&&!rect(l.nameBox))throw new Error('姓名区域无效。');
  if(strict&&!l.nameBox)throw new Error('请先标记姓名栏，用于防止答题区裁图含姓名。标记不代表同意发送。');
  const ids=new Set();
  for(const q of l.items){
    if(!q||typeof q!=='object'||!['string','number'].includes(typeof q.id)||!String(q.id).trim()||ids.has(String(q.id)))throw new Error('题号重复或为空。');
    ids.add(String(q.id));
    if(q.type!=='manual'&&(!q.options||Array.isArray(q.options)||Object.keys(q.options).length<2||Object.keys(q.options).length>10))throw new Error('选项须为 2 至 10 个。');
    if(q.type!=='manual'&&Object.keys(q.options).some(k=>!/^[A-J]$/.test(k)))throw new Error('请用 A 至 J 作为选项名。');
    if(strict&&answerError(q))throw new Error('第 '+q.id+' 题：'+answerError(q));
  }
  if(l.overrides!=null){
    if(sub||typeof l.overrides!=='object'||Array.isArray(l.overrides))throw new Error('单页版式格式错误。');
    for(const [i,subLayout] of Object.entries(l.overrides)){
      if(!/^\d+$/.test(i)||+i>=state.count)throw new Error('单页版式超出 PDF 页数。');
      try{validateLayout(subLayout,strict,true)}catch(err){throw new Error('第 '+(+i+1)+' 页：'+err.message)}
    }
  }
}
async function openFile(file,sample=false){
  if(!file&&!sample)return;
  await run('正在准备预览…',async()=>{
    const pdf=sample?await api('/api/example-pdf','GET',undefined,true):file;
    if(pdf.size>100*1024*1024)throw new Error('PDF 超过 100 MB，请拆分后导入。');
    const layout=sample?await api('/api/example-layout'):null;
    state.capabilities=await api('/api/capabilities').catch(()=>null);
    state.recognizer=state.capabilities?.deepseekRecognition===true?'deepseek':'local';
    state.recognition=null;
    const {id,pageCount}=await api('/api/jobs','POST',pdf);
    state.job=id;state.count=pageCount;
    try{
      await loadImage(0);
      state.layout=layout||newLayout();
      state.mode=1;state.tool=sample?null:'name';
      el('fileLabel').textContent=(sample?'虚构样卷.pdf':file.name)+' · '+pageCount+' 页';
      redraw();
    }catch(err){await api(path(),'DELETE').catch(()=>{});state.job=null;state.mode=0;stepbar();throw err}
  });
}
el('choose').onclick=()=>el('pdfFile').click();
el('demo').onclick=()=>openFile(null,true);
el('pdfFile').onchange=e=>{const file=e.target.files[0];e.target.value='';openFile(file)};
el('drop').ondragover=e=>{e.preventDefault();el('drop').classList.add('hover')};
el('drop').ondragleave=()=>el('drop').classList.remove('hover');
el('drop').ondrop=e=>{
  e.preventDefault();el('drop').classList.remove('hover');
  if(e.dataTransfer.files.length!==1)return notice('一次只导入一份 PDF。');
  openFile(e.dataTransfer.files[0]);
};
el('destroy').onclick=async()=>{
  if(!await ask('清除本批试卷、临时预览和批改记录？不会删除已下载的 PDF 或单独留存的 Harness 附件。'))return;
  run('正在清除本批文件…',async()=>{
    try{await api(path(),'DELETE')}catch(e){if(!e.message.includes('已过期'))throw e}
    URL.revokeObjectURL(el('preview').src);el('preview').removeAttribute('src');
    Object.assign(state,{job:null,mode:0,page:0,pages:[],layout:null,dirty:false,count:0});
    el('panel').replaceChildren();el('paint').replaceChildren();el('fileLabel').textContent='';
    el('pageSelect').replaceChildren();setZoom(100);stepbar();
  });
};
function setZoom(z){
  state.zoom=Math.min(300,Math.max(75,z));
  el('scale').textContent=state.zoom+'%';el('paper').style.width=state.zoom+'%';
}
el('zoomIn').onclick=()=>setZoom(state.zoom+25);
el('zoomOut').onclick=()=>setZoom(state.zoom-25);
el('prev').onclick=()=>changePage(state.page-1);
el('next').onclick=()=>changePage(state.page+1);
el('pageSelect').onchange=e=>{const n=+e.target.value;e.target.value=String(state.page);changePage(n)};
async function changePage(page){
  if(page===state.page||page<0||page>=state.count)return;
  if(state.dirty&&!await ask('这一页的改动未保存。放弃改动并换页？'))return;
  run('正在切换试卷…',async()=>{await loadImage(page);state.dirty=false;redraw()});
}
function redraw(){
  stepbar();el('pageTitle').textContent=names[state.mode];
  el('prev').disabled=state.page===0;el('next').disabled=state.page===state.count-1;
  el('pageSelect').innerHTML=Array.from({length:state.count},(_,i)=>{
    const pg=state.pages.find(p=>p.page===i);
    const status=state.mode===1?(state.layout.overrides?.[i]?' · 单独':''):(pg&&pending(pg)?' · 待核':' · 已核');
    return '<option value="'+i+'">第 '+(i+1)+' / '+state.count+' 页'+status+'</option>';
  }).join('');
  el('pageSelect').value=String(state.page);
  if(state.mode===1)drawEditor();else if(state.mode===2){drawReview();drawCrops()}else drawOutput();
  overlay();
}
const btn=(text,action,v='',className='')=>'<button data-act="'+action+'" data-v="'+esc(v)+'" class="'+className+'">'+esc(text)+'</button>';
function modelLimit(){
  const max=state.capabilities?.maxDeepSeekPages;
  return Number.isInteger(max)&&max>0?max:5;
}
function recognitionControls(){
  const available=state.capabilities?.deepseekRecognition===true;
  const remote=state.recognizer==='deepseek';
  const limit=modelLimit();
  const risk='只发送本批框选的裁图，不发送整份 PDF。可能产生模型费用，裁图可能保留在 Harness 附件目录。模型可能误读，请逐页确认姓名和分数。';
  const option='<option value="deepseek" '+(available?'':'disabled ')+(remote?'selected':'')+'>DeepSeek 视觉识别'+(available?'':'（不可用）')+'</option>'+
    '<option value="local" '+(remote?'':'selected')+'>本机识别 · 不联网</option>';
  return '<section class="recognizer box"><label>识别方式<select id="recognizer" autocomplete="off">'+option+'</select></label>'+
    (remote?
      '<small title="'+risk+'">单选题按标准答案初判。主观题框选作答区后可转写，未框选的题目手批。</small>'+
      (state.count>limit?'<div class="notice">每批最多 '+limit+' 页。请拆分试卷或手动切换到本机识别。</div>':
      '<small class="risk" title="'+risk+'">'+risk+'</small>'+
      '<label class="checkbox"><input id="scanConsent" type="checkbox" autocomplete="off">已逐页检查，获准将 '+state.count+' 页的选项和作答区裁图发送给 DeepSeek，不含个人信息。</label>'+
      '<label class="checkbox"><input id="includeName" type="checkbox" autocomplete="off">另已获准发送姓名栏裁图给 DeepSeek 识别。不勾选时姓名由老师手填。</label><label class="checkbox"><input id="refreshScan" type="checkbox">强制重识别（默认复用本批相同裁图）</label>'):
      '<small>'+(available?'':state.capabilities?'未连接 DeepSeek 视觉识别。':'无法读取 DeepSeek 状态。')+'本机按填涂判分，姓名识别依赖本机 OCR，无法识别时需手填。</small>')+'</section>';
}
function recognitionSummary(){
  const rec=state.recognition;
  if(!rec||rec.mode!=='deepseek')return '<small>本机识别 · 请核对姓名与判分。</small>';
  const failed=Array.isArray(rec.pagesFailed)?rec.pagesFailed.length:rec.pagesFailed;
  return '<small>DeepSeek 识别'+(Number.isInteger(rec.requests)?' · 请求 '+rec.requests+' 次':'')+'。明确的单选答案按答案键初判。'+(rec.includeName?'请核对姓名和判分。':'姓名栏未发送，请手填。')+'</small>'+
    (rec.pagesNeedCalibration>0?'<div class="notice">本批有 '+esc(rec.pagesNeedCalibration)+' 页版式疑似错位，未发送。请手批或返回调整。</div>':'')+
    (failed>0?'<div class="notice" role="alert">本批有 '+esc(failed)+' 页模型识别失败，已留给老师手批，未改用本机识别。</div>':'');
}
function drawEditor(){
  const l=currentLayout(),q=currentQuestion(),single=l!==state.layout;
  const tool=(key,title,isset)=>btn(title,'tool',key,(state.tool===key?'active ':isset?'set ':''));
  const options=Object.keys(q.options||{});
  el('panel').innerHTML=[
    '<div class="row between"><h3>版式设置</h3><span class="pill">'+(single?'仅本页':'共用版式')+'</span></div>',
    '<div class="row compact">'+tool('name',rect(l.nameBox)?'✓ 姓名区域':'框选姓名',rect(l.nameBox))+(state.count>1?btn(single?'恢复共用':'单独调整此页','scope'):'')+'</div>',
    '<small>选择区域后在卷面拖框。需标记姓名栏以防误传，是否发送另行确认。新版式可按页调整。</small>',
    '<hr><div class="row between"><h3>答案键 · '+l.items.length+' 题</h3>'+btn('添加题目','add')+'</div>',
    '<div class="questions">'+l.items.map((x,i)=>btn(x.id+(answerError(x)?' ·':' ✓'),'select',i,i===state.qi?'active':'')).join('')+'</div>',
    '<div class="box"><div class="row between"><strong>第 '+esc(q.id)+' 题</strong>'+btn('删除此题','remove','','quiet bad')+'</div>',
    '<div class="grid"><label>题型<select id="qType"><option value="single">单选填涂</option><option value="manual" '+(q.type==='manual'?'selected':'')+'>人工阅卷</option></select></label><label>满分<input id="qMax" type="number" min="0.01" max="1000" step="any" value="'+esc(q.maxPoints)+'"></label></div>',
    q.type==='manual'?'<p class="help">框选作答区后可由 DeepSeek 转写填空、计算或手写答案，分数由老师确认。</p>':
      '<div class="grid"><label>选项数<select id="qCount">'+Array.from({length:9},(_,i)=>'<option '+(options.length===i+2?'selected':'')+'>'+(i+2)+'</option>').join('')+'</select></label><label>标准答案<select id="qKey"><option value="">请选择</option>'+options.map(k=>'<option '+(k===q.key?'selected':'')+'>'+esc(k)+'</option>').join('')+'</select></label></div>',
    '<div class="chips">'+options.map(k=>tool(k,(rect(q.options[k])?'✓ ':'')+k,rect(q.options[k]))).join('')+(q.type==='manual'?tool('answer',rect(q.answerBox)?'✓ 作答区':'作答区（可选）',rect(q.answerBox)):'')+tool('mark',point(q.mark)?'✓ 批改位置':'批改位置',point(q.mark))+'</div>',
    '<small>'+(q.type==='manual'?'点一下试卷空白处，确定批改位置。':'逐个紧贴填涂框拖选，不含字母。最后点空白处放置批改符号。')+'</small></div>',
    '<details><summary>保存 / 载入版式</summary><small>只保存位置、答案和分值，无扫描图。单页设置将按页码一并保存。</small><textarea id="layoutJSON" rows="6" class="code" aria-label="JSON 版式">'+esc(JSON.stringify(state.layout,null,2))+'</textarea><div class="row compact">'+btn('应用 JSON','apply')+btn('下载版式','downloadLayout')+btn('载入版式','loadLayout')+'</div><input type="file" id="layoutFile" accept=".json,application/json" hidden></details>',
    recognitionControls(),btn('开始批改 · '+state.count+' 页','scan','','primary full'),
    '<small>仅处理你已添加的题目。请逐页看框是否对齐，再开始批改。</small>'
  ].join('');
}
function syncLayoutJSON(){
  if(el('layoutJSON'))el('layoutJSON').value=JSON.stringify(state.layout,null,2);
}
function applyLayout(text){
  let obj;
  try{obj=JSON.parse(text)}catch{throw new Error('版式文件不是有效 JSON。')}
  validateLayout(obj);state.layout=obj;state.qi=0;state.tool=null;redraw();
}
function drawReview(){
  const p=currentPage(),left=state.pages.filter(pending).length;
  const sum=field=>Number(p.items.reduce((s,q)=>s+(q[field]??0),0).toFixed(6));
  const count=p.items.filter(x=>x.status==='review').length;
  const field=(item,i)=>{
    const config=currentLayout()?.items?.find(q=>String(q.id)===String(item.id));
    const answerKey=config?.key;
    return '<div class="item '+esc(item.status)+'" data-row="'+i+'"><div class="row"><strong>第 '+esc(item.id)+' 题</strong><span>'+esc(labels[item.status])+' · '+esc(item.points??'—')+' / '+esc(item.maxPoints)+'</span></div>'+
    '<small>'+(config?.type==='manual'?'':'识别：'+esc(item.answer||'—')+'　')+(answerKey?'标准答案：'+esc(answerKey)+'　':'')+esc(item.reason)+'</small>'+
    (item.transcript?'<div class="transcript">作答转写（请核对）<br>'+esc(item.transcript)+'</div>':'')+
    '<div class="row compact">'+btn('满分','full',i)+btn('零分','zero',i)+'<label>得分<input type="number" step="any" min="0" max="'+esc(item.maxPoints)+'" data-score="'+i+'" value="'+esc(item.points??'')+'" placeholder="待批"></label></div>'+(item.status==='review'&&config?.type==='manual'?suggestionHTML(i,item):'')+'</div>';
  };
  el('panel').innerHTML=[
    '<div class="row between"><h3>核对原卷</h3>'+btn('返回版式','back','','quiet')+'</div>',
    '<div class="stat"><strong>已计 '+sum('points')+' / '+sum('maxPoints')+' 分</strong><span>'+count+' 题待批</span></div>',
    recognitionSummary(),
    p.layoutMismatch?'<div class="notice">本页版式可能不符，请检查位置或返回单独标记本页。</div>':'',
    '<label>学生姓名 · '+(p.nameNeedsReview?'请对照原卷确认':'已确认')+'<input id="student" maxlength="80" value="'+esc(p.name)+'" placeholder="按试卷手动输入"></label>',
    '<small>保存即确认本页姓名和当前判分。不确定的分数先留空，不能直接导出。</small>',
    ...p.items.map((item,i)=>item.status==='review'?field(item,i):''),
    '<details '+(count?'':'open')+'><summary>已判定 '+(p.items.length-count)+' 题 · 展开修改</summary>'+p.items.map((item,i)=>item.status!=='review'?field(item,i):'').join('')+'</details>',
    btn('保存本页复核','save','','primary full'),
    left?'<div class="row between"><small>全批还需核对 '+left+' / '+state.count+' 页</small>'+btn('定位待核页','seek')+'</div>':btn('导出与微信反馈','done','','full'),
    '<small>✓ 正确　× 错误　带竖线的勾为部分得分　? 待批</small>'
  ].join('');
}
function drawOutput(){
  const p=currentPage();
  el('panel').innerHTML=[
    '<div class="row between"><h3>批改完成</h3>'+btn('返回复核','toReview','','quiet')+'</div>',
    '<div class="stat"><strong>'+state.count+' 页均已核对</strong><span>可导出</span></div>',
    btn('下载本页批改 PDF','export','page','primary full'),btn('下载整批批改 PDF','export','','full'),
    '<small>整批文件包含所有学生信息，请勿发给单个家长。</small>',
    '<hr><h3>个人微信 · 第 '+(state.page+1)+' 页</h3><div class="box"><strong>'+esc(p.name)+'</strong><p>请核对原卷和微信联系人，仅生成本页文字。</p></div>',
    '<label>微信收件人备注<input id="recipient" autocomplete="off" placeholder="输入核对过的联系人备注" maxlength="100"></label>',
    '<label class="checkbox"><input type="checkbox" id="confirm">我已确认此联系人与本页学生对应。</label>',
    btn('生成本页反馈','feedback','','full'),
    '<section id="draft" hidden><p class="help" id="target"></p><textarea id="feedbackText" rows="4" aria-label="待发送反馈" readonly></textarea>'+btn('复制反馈文字','copy','','primary full')+'<p id="copied" class="help"></p></section>',
    '<small>未连接微信。请粘贴至核对过的聊天，手动发送。切换页面需重新核对。</small>'
  ].join('');
}
const px=v=>Math.round(v*10000)/10;
const svgBox=(a,color,title='')=>rect(a)?'<rect x="'+px(a[0])+'" y="'+px(a[1])+'" width="'+px(a[2]-a[0])+'" height="'+px(a[3]-a[1])+'" fill="'+color+'" fill-opacity=".13" stroke="'+color+'" stroke-width="1.6" vector-effect="non-scaling-stroke"><title>'+esc(title)+'</title></rect>':'';
function overlay(extra){
  const edit=state.mode===1,l=currentLayout(),tool=state.tool;
  const paint=el('paint');
  paint.classList.toggle('drawing',edit&&!!tool);
  el('hint').textContent=!edit?'卷面符号按已保存结果预览，原件不变。':!tool?'先点右侧标记按钮，即可在卷面拖选。':tool==='mark'?'在题目旁的留白处单击，设置勾叉位置。':tool==='name'?'拖框选中姓名，尽量不含「姓名」二字。':tool==='answer'?'仅框选本题作答区域，不含姓名、学号或其他隐私。':'第 '+currentQuestion().id+' 题：框选 '+tool+' 填涂处，不含选项字母。';
  let svg=svgBox(l.nameBox,'#3278ae','姓名');
  if(edit){
    l.items.forEach((q,i)=>{
      const color=i===state.qi?'#137253':'#8b9d92';
      for(const [label,box] of Object.entries(q.options||{}))svg+=svgBox(box,color,q.id+' '+label);
      svg+=svgBox(q.answerBox,'#7652b4','作答转写 / 可选试评区域');
      if(point(q.mark))svg+='<circle cx="'+px(q.mark[0])+'" cy="'+px(q.mark[1])+'" r="6" fill="'+color+'"/><text x="'+px(q.mark[0]+.01)+'" y="'+px(q.mark[1]+.005)+'" font-size="16" fill="'+color+'">'+esc(q.id)+'</text>';
    });
  }else{
    for(const [i,item] of currentPage().items.entries()){
      if(point(item.mark))svg+=svgMark(pen.value,item.status,state.page,i,item.mark,el('preview'));
    }
  }
  paint.innerHTML=svg+svgBox(extra,'#2d64d0');
}
const coord=e=>{
  const r=el('paint').getBoundingClientRect(),n=x=>+Math.min(1,Math.max(0,x)).toFixed(6);
  return [n((e.clientX-r.left)/r.width),n((e.clientY-r.top)/r.height)];
};
let drag=null;
const region=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1])];
el('paint').onpointerdown=e=>{
  if(e.button!==0||state.mode!==1||!state.tool||drag)return;
  e.preventDefault();el('paint').setPointerCapture(e.pointerId);
  drag={from:coord(e),id:e.pointerId};
};
el('paint').onpointermove=e=>{if(drag?.id===e.pointerId&&state.tool!=='mark')overlay(region(drag.from,coord(e)))};
el('paint').onpointercancel=()=>{drag=null;overlay()};
el('paint').onpointerup=e=>{
  if(!drag||e.pointerId!==drag.id)return;
  const end=coord(e),a=region(drag.from,end);
  drag=null;notice('');
  const q=currentQuestion(),t=state.tool;
  if(t==='mark'){q.mark=end;state.tool=null}
  else if(!rect(a)||a[2]-a[0]<.003||a[3]-a[1]<.003){notice('这个框太小了。请按住鼠标拖出矩形。');overlay();return}
  else if(t==='name'){currentLayout().nameBox=a;state.tool=null}
  else if(t==='answer'){q.answerBox=a;state.tool=null}
  else {q.options[t]=a;state.tool=Object.keys(q.options).find(k=>!rect(q.options[k]))||(point(q.mark)?null:'mark')}
  redraw();
};
function suggestionHTML(i,item){
  const box=item.answerBox??currentLayout().items.find(q=>q.id===item.id)?.answerBox;
  return '<details class="suggest" data-sug="'+i+'"><summary>DeepSeek 试评 · 需授权</summary>'+
    '<small>仅作参考，不会自动改分。请勿提供姓名、学号、联系方式或真实隐私。</small>'+
    '<label>题干<textarea rows="2" data-ai="questionText" maxlength="2000"></textarea></label>'+
    '<label>评分标准 / 参考答案<textarea rows="2" data-ai="rubric" maxlength="3000"></textarea></label>'+
    '<label>匿名誊写答案'+(item.transcript?'（已填入转写，核对并删除个人信息）':'')+'<textarea rows="2" data-ai="answerText" maxlength="4000">'+esc(item.transcript)+'</textarea></label>'+
    (rect(box)?'<label class="checkbox"><input type="checkbox" data-ai="picture">附上下面的本题截图（可能写入 Harness 附件）</label><canvas class="crop" id="crop'+i+'" aria-label="本题作答截图"></canvas>':'<small>可在标记版式时框选本题作答区，或只誊写答案。</small>')+
    '<label class="checkbox"><input type="checkbox" data-ai="consent">我已检查并获准将以上匿名内容及勾选的截图发送给 DeepSeek，可能产生模型费用。</label>'+
    btn('请求评分建议','suggest',i)+'<p class="advice" role="status"></p></details>';
}
function drawCrops(){
  const img=el('preview');
  for(const [i,item] of currentPage().items.entries()){
    const canvas=el('crop'+i);if(!canvas)continue;
    const b=item.answerBox??currentLayout().items.find(q=>q.id===item.id)?.answerBox;
    const w=img.naturalWidth,h=img.naturalHeight;
    const x=Math.floor(b[0]*w),y=Math.floor(b[1]*h),cw=Math.ceil(b[2]*w)-x,ch=Math.ceil(b[3]*h)-y;
    canvas.width=cw;canvas.height=ch;
    canvas.getContext('2d').drawImage(img,x,y,cw,ch,0,0,cw,ch);
  }
}
async function suggest(i){
  const container=document.querySelector('[data-sug="'+i+'"]'),field=k=>container.querySelector('[data-ai="'+k+'"]');
  const item=currentPage().items[i],confirm=field('consent').checked;
  if(!confirm)throw new Error('先检查提交范围并确认已获准向模型发送本题内容。');
  const input={page:state.page,id:item.id,confirm};
  for(const k of ['questionText','rubric','answerText'])input[k]=field(k).value.trim();
  if(field('picture')?.checked)input.answerBox=item.answerBox??currentLayout().items.find(q=>q.id===item.id)?.answerBox;
  if(!input.questionText||!input.rubric||(!input.answerText&&!input.answerBox))throw new Error('请填写题干、评分标准，以及匿名作答或截图。');
  field('consent').checked=false;container.querySelector('.advice').textContent='';
  const v=await api(path('suggest'),'POST',input);
  container.querySelector('.advice').textContent=(v.points==null?'无法可靠判分':'参考分数 '+v.points+' / '+item.maxPoints)+'。'+v.reason+' 请核对后手动填分。';
}
function makeChanges(){
  const p=currentPage(),items=[];
  const name=el('student').value.trim();
  if(!name)throw new Error('请先对照原卷填写并核对姓名。');
  for(const [i,q] of p.items.entries()){
    const input=document.querySelector('[data-score="'+i+'"]');
    if(!input.value.trim()){
      if(q.status!=='review'||input.validity.badInput)throw new Error('第 '+q.id+' 题请填写有效分数。');
      continue;
    }
    const points=Number(input.value);
    if(!input.checkValidity()||!Number.isFinite(points)||points<0||points>q.maxPoints)throw new Error('第 '+q.id+' 题得分超出范围。');
    if(points!==q.points||q.status==='review')items.push({id:q.id,points,status:points===0?'incorrect':points===q.maxPoints?'correct':'partial'});
  }
  return {page:p.page,name,items,revision:state.revision};
}
function setResults(data){
  state.pages=data.pages;state.revision=data.revision;state.mode=2;state.tool=null;state.dirty=false;redraw();
}
function clearDraft(){
  if(!el('draft'))return;
  el('draft').hidden=true;el('feedbackText').value='';el('copied').textContent='';el('target').textContent='';
}
el('panel').oninput=e=>{
  const input=e.target;
  if(state.mode===2){
    if(input.matches('[data-score],#student'))state.dirty=true;
    if(input.dataset.ai&&input.dataset.ai!=='consent'){
      const parent=input.closest('.suggest');
      parent.querySelector('[data-ai="consent"]').checked=false;
      parent.querySelector('.advice').textContent='';
    }
  }
  if(input.id==='qMax'){currentQuestion().maxPoints=Number(input.value);syncLayoutJSON()}
  if(input.id==='recipient')el('confirm').checked=false;
  if(state.mode===3)clearDraft();
};
el('panel').onchange=async e=>{
  const input=e.target;
  if(state.mode!==1)return;
  const q=currentQuestion();
  try{
    if(input.id==='recognizer'){
      state.recognizer=input.value==='deepseek'&&state.capabilities?.deepseekRecognition===true?'deepseek':'local';
    }else if(input.id==='qType'){
      if(input.value==='manual'){q.type='manual';delete q.options;delete q.key;state.tool='mark'}
      else {delete q.type;delete q.answerBox;q.key='';q.options={A:null,B:null,C:null,D:null};state.tool='A'}
    }else if(input.id==='qKey'){q.key=input.value}
    else if(input.id==='qCount'){
      q.options=Object.fromEntries('ABCDEFGHIJ'.slice(0,+input.value).split('').map(k=>[k,q.options[k]||null]));
      if(!Object.hasOwn(q.options,q.key))q.key='';
      state.tool=null;
    }else if(input.id==='layoutFile'&&input.files[0]){
      if(input.files[0].size>512*1024)throw new Error('版式文件超过 512 KiB。');
      applyLayout(await input.files[0].text());return;
    }else return;
    redraw();
  }catch(err){notice(err.message)}
};
async function handle(action,val){
  const l=currentLayout(),q=currentQuestion(),i=Number(val);
  switch(action){
    case 'tool':state.tool=state.tool===val?null:val;break;
    case 'scope':
      if(l===state.layout){
        const {overrides,...base}=state.layout;
        state.layout.overrides??={};state.layout.overrides[state.page]={...copy(base),aspectRatio:el('preview').naturalWidth/el('preview').naturalHeight};
      }else{
        if(!await ask('恢复共用版式会丢弃本页的单独标记，继续吗？'))return;
        delete state.layout.overrides[state.page];
      }
      state.qi=0;state.tool=null;break;
    case 'select':state.qi=i;state.tool=null;break;
    case 'add':{
      if(l.items.length>=200)throw new Error('每页最多 200 题。');
      let id=l.items.length+1;while(l.items.some(item=>String(item.id)===String(id)))id++;
      const next=question(id);
      if(q?.type==='manual'){delete next.options;delete next.key;next.type='manual'}
      else if(q)next.options=Object.fromEntries(Object.keys(q.options).map(x=>[x,null]));
      next.maxPoints=q?.maxPoints||1;
      l.items.push(next);state.qi=l.items.length-1;state.tool=next.type==='manual'?'mark':Object.keys(next.options)[0];break;
    }
    case 'remove':
      if(l.items.length===1)throw new Error('至少保留一道题。');
      if(!await ask('删除第 '+q.id+' 题的版式和答案？'))return;
      l.items.splice(state.qi,1);state.qi=Math.max(0,state.qi-1);state.tool=null;break;
    case 'apply':applyLayout(el('layoutJSON').value);return;
    case 'downloadLayout':download(new Blob([JSON.stringify(state.layout,null,2)],{type:'application/json'}),'papergrade-layout.json');return;
    case 'loadLayout':el('layoutFile').click();return;
    case 'scan':{
      validateLayout(state.layout,true);
      const recognizer=state.recognizer,remote=recognizer==='deepseek';
      const consent=remote&&el('scanConsent')?.checked===true;
      const includeName=remote&&el('includeName')?.checked===true;
      if(remote&&state.count>modelLimit())throw new Error('DeepSeek 每批最多 '+modelLimit()+' 页，请先拆分或手动切换至本机。');
      if(remote&&!consent)throw new Error('请核对每页选项和作答区的范围，确认获准发送给 DeepSeek，或切换至本机识别。');
      if(state.pages.length&&!await ask('重新批改会覆盖本批已保存的人工分数。继续吗？'))return;
      if(remote)el('scanConsent').checked=el('includeName').checked=false;
      return run(remote?'DeepSeek 正在识别本批裁图，请稍候…':'正在本机识别并批改，请稍候…',async()=>{
        const result=await api(path('scan'),'POST',{layout:state.layout,recognizer,consent,includeName,refresh:el('refreshScan')?.checked===true});
        if(remote&&result.recognition?.mode!=='deepseek')throw new Error('服务未确认使用 DeepSeek 识别，请检查插件版本。');
        state.recognition={mode:recognizer,...result.recognition,includeName};
        setResults(result);
      });
    }
    case 'full':case 'zero':{
      const input=document.querySelector('[data-score="'+i+'"]');
      input.value=action==='zero'?0:currentPage().items[i].maxPoints;
      state.dirty=true;return;
    }
    case 'back':
      if(state.dirty&&!await ask('返回版式将丢弃本页未保存的改动。确认返回？'))return;
      state.mode=1;state.qi=0;state.tool=null;state.dirty=false;break;
    case 'save':return run('正在保存复核…',async()=>{
      const v=await api(path('review'),'PUT',makeChanges());setResults(v);
      notice(pending(currentPage())?'姓名已核对，仍有待批题目。':state.pages.some(pending)?'本页已保存，点击「定位待核页」继续。':'全部核对完成，可以导出。');
    });
    case 'suggest':return run('正在请求 DeepSeek 本题评分建议…',()=>suggest(i));
    case 'seek':{
      const next=state.pages.find(p=>pending(p)&&p.page>state.page)??state.pages.find(pending);
      if(next?.page===state.page){notice('本页仍需复核。');return}
      if(next)return changePage(next.page);return;
    }
    case 'done':
      if(state.dirty)throw new Error('请先保存当前复核。');
      if(state.pages.some(pending))throw new Error('尚有未核对的试卷。');
      state.mode=3;break;
    case 'toReview':state.mode=2;break;
    case 'export':return run('正在生成带批注的 PDF…',async()=>{
      const {pdfUrl}=await api(path('export'),'POST',{page:val==='page'?state.page:undefined,markStyle:pen.value});
      const blob=await api(pdfUrl,'GET',undefined,true);download(blob,val==='page'?'阅卷台-第'+(state.page+1)+'页.pdf':'阅卷台-整批批改.pdf');
    });
    case 'feedback':return run('正在生成反馈…',async()=>{
      clearDraft();
      const recipient=el('recipient').value.trim(),confirm=el('confirm').checked;
      if(!recipient||!confirm)throw new Error('请先输入微信收件人备注，核对后勾选确认。');
      const result=await api(path('feedback'),'POST',{page:state.page,recipient,confirm});
      el('target').textContent='待手动发送给：'+recipient;
      el('draft').hidden=false;el('feedbackText').value=result.text;
    });
    case 'copy':{
      if(el('draft').hidden||!el('confirm').checked||!el('feedbackText').value)return;
      try{await navigator.clipboard.writeText(el('feedbackText').value);el('copied').textContent='已复制，尚未发送。'}
      catch{el('feedbackText').select();el('copied').textContent='请按 Ctrl+C 手动复制。'}
      return;
    }
    default:return;
  }
  redraw();
}
el('panel').onclick=e=>{
  const b=e.target.closest('button[data-act]');if(!b||state.working)return;
  notice('');
  handle(b.dataset.act,b.dataset.v).catch(err=>{notice(err.message);el('message').scrollIntoView({block:'nearest'})});
};
stepbar();
if(!token)notice('请从 Harness 或本机服务提供的完整链接打开，保留 # 后面的访问凭据。');

el('batch').onclick=()=>location.assign('/batch'+location.hash);
