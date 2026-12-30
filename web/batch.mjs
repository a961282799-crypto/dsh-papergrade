import {summer, general, summerKey} from './presets.mjs'
import {showUsage} from './usage.mjs'
import {setupMarks,canvasMark} from './marks.mjs'
const pen=setupMarks()
const $=id=>document.getElementById(id)
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const token=location.hash.slice(1)
const state={id:null,keys:[],page:0,pages:[],packets:[],templates:[structuredClone(general), structuredClone(summer)],profile:0}
const path=s=>'/api/jobs/'+state.id+'/'+s
const flow=s=>path('flow/'+s)
const template=()=>state.templates[state.profile]
const num=v=>v.trim()===''?null:Number(v)
const button=(id,text,primary=false)=>'<button id="'+id+'" class="'+(primary?'primary':'')+'">'+text+'</button>'
const opt=(value,label,selected)=>'<option value="'+esc(value)+'" '+(selected?'selected':'')+'>'+esc(label)+'</option>'
const warning=msg=>msg?'<div class="warn">'+esc(msg)+'</div>':''
function alertText(msg=''){$('alert').textContent=msg;$('alert').hidden=!msg}
function confirmBox(msg){
  const d=$('confirm')
  d.querySelector('p').textContent=msg
  d.returnValue='cancel'
  d.showModal()
  return new Promise(r=>d.onclose=()=>r(d.returnValue==='yes'))
}
async function api(url,data,method=data===undefined?'GET':'POST',download=false){
  const file=data instanceof Blob
  const headers={'x-papergrade-token':token}
  if(data!==undefined) headers['content-type']=file?'application/pdf':'application/json'
  if(file && url.includes('/answers/')) headers['x-answer-consent']='yes'
  const res=await fetch(url,{method,headers,body:file?data:JSON.stringify(data),credentials:'omit',redirect:'error',cache:'no-store'})
  if(!res.ok) throw Error((await res.json().catch(()=>({}))).error||'操作失败，请重试')
  if(download)return res.blob()
  const result=await res.json()
  if(method==='DELETE')showUsage(null)
  else if(result.usage)showUsage(result.usage)
  return result
}
function save(blob,name){
  const a=document.createElement('a')
  a.href=URL.createObjectURL(blob);a.download=name;a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),30000)
}
function busy(text,stop=false){
  $('markStyle').inert=!!text
  $('waiting').hidden=!text;$('waitText').textContent=text
  $('view').inert=!!text;$('reset').disabled=!!text;$('stop').hidden=!stop
  $('progress').removeAttribute('value')
  if(text) window.scrollTo(0,0)
}
async function run(fn){
  alertText()
  try{await fn()}catch(e){alertText(e.message);window.scrollTo(0,0)}
  finally{busy('')}
}
const on=(id,fn)=>$(id).onclick=()=>run(fn)
function render(step,html){
  $('markStyle').onchange=null
  $('steps').innerHTML=['导入资料','核对标准答案','分卷与复核','家长反馈'].map((s,i)=>'<span class="'+(step===i?'on':'')+'">'+(i+1)+'　'+s+'</span>').join('')
  $('view').innerHTML=html
  window.scrollTo(0,0)
}
$('stop').onclick=async()=>{try{await api(flow('stop'),{});$('stop').hidden=true}catch(e){alertText(e.message)}}
on('reset',async()=>{
  if(state.id){
    if(!await confirmBox('清除整批试卷和本次发送记录？已经导出的文件仍会保留。'))return
    await api('/api/jobs/'+state.id,undefined,'DELETE')
  }
  location.replace('/'+location.hash)
})
function start(auto){
  if(!auto) $('reset').textContent='转到手动阅卷'
  render(0,`<h1>按学生整理整批试卷</h1><p>同一位学生的各页请连续扫描。页数可以不同，题目和批注位置由 DeepSeek 逐页识别。</p>
  ${auto?'':warning('当前未连接 Harness 模型。可查看答案与模板，自动批改请从 DeepSeek Harness 的阅卷台入口打开。')}
  <div class="grid"><div class="card"><h2>学生试卷</h2><input id="paper" type="file" accept=".pdf"><p>一份 PDF，最多 200 页、100 MiB。建议先试几份。</p></div>
  <div class="card"><h2>标准答案</h2><input id="keyFile" type="file" accept=".doc,.docx,.pdf,.json">
  <p>支持 Word、扫描 PDF 或本工具导出的答案。旧版 DOC 需要 LibreOffice。</p>
  <details><summary>如何免用模型读取 Word 答案？</summary><p>DOCX 正文仅放一张四列表格，表头依次为“题号、题型、标准答案、满分”。题型填选择题、唯一答案或主观题，满分填数字。复杂格式仍会调用模型。也可直接导入已保存的答案 JSON。</p></details>
  <div class="row">${button('preset','试用虚构答案（85 题）')}${button('manual','手动录入')}</div></div></div>
  <div class="card"><h2>识别范围</h2><p>自动模式通过 Harness 向 DeepSeek 提交整页试卷图像（含姓名、学号）、需要模型提取的标准答案和主观题评分材料。可能产生费用并在 Harness 留存附件。微信联系人和家长模板留在本机。</p>
  <label class="space"><input type="checkbox" id="allow"> 已获授权，同意本批次使用上述材料自动识别与评分</label>
  <div class="row">${button('read','读取标准答案',true)}<span id="hint"></span></div></div>
  <div id="templates"></div>`)
  profiles()
  $('preset').onclick=()=>{state.profile=1;profiles();state.keys=summerKey();$('keyFile').value='';$('hint').textContent='仅供演示，请勿用于实际判分 · 虚构答案与四档反馈 · 85 题 / 120 分'}
  $('manual').onclick=()=>{state.keys=[{id:'1',kind:'choice',key:'',max:1}];$('keyFile').value='';$('hint').textContent='将在下一步手动录入答案'}
  $('keyFile').onchange=()=>{state.keys=[];$('hint').textContent=''}
  on('read',async()=>{
    const paper=$('paper').files[0],key=$('keyFile').files[0]
    if(!paper || !/\.pdf$/i.test(paper.name))throw Error('请选择学生试卷 PDF')
    if(!key && !state.keys.length)throw Error('请提供标准答案或选择预设')
    if(!$('allow').checked)throw Error('请先核对并授权识别范围')
    if(key && /\.json$/i.test(key.name)){
      const list=JSON.parse(await key.text())
      if(!Array.isArray(list)||!list.length||list.length>200||list.some(k=>!k||typeof k!=='object')) throw Error('答案文件格式不正确')
      state.keys=list
    }
    busy('正在导入扫描件和标准答案…')
    if(state.id)await api('/api/jobs/'+state.id,undefined,'DELETE')
    state.id=null;state.version=undefined;state.pages=[];state.packets=[];state.localKey=false
    const {id,pageCount}=await api('/api/jobs',paper)
    state.id=id;state.count=pageCount
    if(!state.keys.length){
      const ext=key.name.split('.').pop().toLowerCase()
      const answer=await api(flow('answers/'+ext),key)
      state.keys=answer.items;state.localKey=answer.local
    }
    keyView()
  })
}

function profiles(){
  const t=template()
  $('templates').innerHTML=`<div class="card"><div class="row"><h2>老师的反馈模板</h2>
    <select id="profile">${state.templates.map((t,i)=>opt(i,t.name,i===state.profile)).join('')}</select>
    ${button('duplicate','另建一份')}${button('saveTemplate','保存为文件')}${button('loadTemplate','导入模板')}<input type="file" id="profileFile" accept=".json" hidden></div>
    <details><summary>编辑分档与文案 · 按原始得分匹配</summary><p class="space">选择不大于实得分的最高起分。可使用 xxx、{姓名}、{得分}、{满分}、{错题}、{错题反馈}、{建议}、{页数}、{档位}。模板里的学情判断请按实际情况核对。</p>
    <label class="space">模板名称 <input id="profileName" value="${esc(t.name)}"></label>
    <div id="bands">${t.bands.map((b,i)=>`<div class="space"><label>起分 <input type="number" step="0.01" data-i="${i}" data-k="min" value="${esc(b.min)}">　档名 <input data-i="${i}" data-k="label" value="${esc(b.label)}"> <button data-remove="${i}">移除</button></label><textarea rows="5" maxlength="2000" data-i="${i}" data-k="body">${esc(b.body)}</textarea></div>`).join('')}</div>${button('addBand','添加分档')}</details></div>`
  $('profile').onchange=e=>{state.profile=Number(e.target.value);profiles()}
  $('profileName').oninput=e=>{t.name=e.target.value;$('profile').selectedOptions[0].textContent=t.name}
  $('bands').oninput=({target:e})=>{const {i,k}=e.dataset;if(k)t.bands[i][k]=k==='min'?num(e.value):e.value}
  function redraw(){profiles();$('templates').querySelector('details').open=true}
  $('bands').onclick=({target:e})=>{if(e.dataset.remove!==undefined && t.bands.length>1){t.bands.splice(+e.dataset.remove,1);redraw()}}
  $('addBand').onclick=()=>{if(t.bands.length<20)t.bands.push({min:60,label:'新档位',body:'{姓名}家长您好，本次得分 {得分}/{满分}。{错题反馈}'});redraw()}
  $('duplicate').onclick=()=>{state.profile=state.templates.push({...structuredClone(t),name:t.name+' 副本'})-1;redraw()}
  $('saveTemplate').onclick=()=>save(new Blob([JSON.stringify(t,null,2)]),t.name+'.json')
  $('loadTemplate').onclick=()=>$('profileFile').click()
  $('profileFile').onchange=()=>run(async()=>{
    const p=JSON.parse(await $('profileFile').files[0].text())
    if(typeof p?.name!=='string'||!Array.isArray(p.bands)||!p.bands.length||p.bands.length>20||p.bands.some(b=>typeof b?.body!=='string'||typeof b.label!=='string'||!Number.isFinite(b.min)))throw Error('模板格式无效')
    state.profile=state.templates.push(p)-1;redraw()
  })
}
function keyView(){
  render(1,`<h1>核对答案和分值</h1>${state.localKey?'<p class="ok">已在本机读取 Word 表格，答案提取未调用模型。</p>':''}<p>${state.count} 页学生试卷。多选题按选项集合比对，唯一答案区分大小写。等价表达和按步骤给分请选择主观题，写明评分规则。</p>
  <div class="card"><div class="row"><strong id="keySum" class="summary"></strong><span class="push"></span>${button('append','添加题目')}${button('saveKey','导出答案')}</div>
  <div class="scroll"><table><thead><tr><th>题号</th><th>题型</th><th>标准答案或评分细则</th><th>满分</th><th></th></tr></thead><tbody id="keys"></tbody></table></div>
  ${state.version?'<label class="space"><input type="checkbox" id="refresh"> 强制重新识别和评分（额外消耗 Token）</label><p>默认复用本批转写。只改答案或分值时，客观题在本机重新计分。改变题号、题型或顺序将重新识别。</p>':''}
  <label class="space"><input id="keyOk" type="checkbox"> 已核对原件、分值和标黄内容，按此答案开始批改</label>
  <div class="row">${button('back','换一份资料')}${button('grade','自动定位并批改',true)}</div></div>`)
  const sum=()=>$('keySum').textContent=state.keys.length+' 题 · 满分 '+state.keys.reduce((n,k)=>n+Math.round(Number(k.max)*100),0)/100
  const draw=()=>{
    $('keys').innerHTML=state.keys.map((k,i)=>`<tr data-i="${i}" class="${k.note||!k.max?'bad':''}"><td><input data-k="id" size="5" value="${esc(k.id)}"></td>
      <td><select data-k="kind">${['choice','exact','subjective'].map((v,j)=>opt(v,['选择题','唯一答案','主观题'][j],v===k.kind)).join('')}</select></td>
      <td><textarea data-k="key" rows="${k.kind==='subjective'?3:1}">${esc(k.key)}</textarea><small>${esc(k.note)}</small></td>
      <td><input type="number" min="0.01" step="0.01" data-k="max" value="${esc(k.max)}"></td><td><button>删除</button></td></tr>`).join('')
    $('keyOk').checked=false;sum()
  }
  draw()
  $('keys').oninput=({target:e})=>{const k=e.dataset.k;state.keys[e.closest('tr').dataset.i][k]=k==='max'?num(e.value):e.value;$('keyOk').checked=false;sum()}
  $('keys').onclick=({target:e})=>{if(e.tagName==='BUTTON'){state.keys.splice(+e.closest('tr').dataset.i,1);draw()}}
  $('append').onclick=()=>{state.keys.push({id:String(state.keys.length+1),kind:'choice',key:'',max:1});draw();$('keys').lastElementChild.scrollIntoView()}
  $('saveKey').onclick=()=>save(new Blob([JSON.stringify(state.keys,null,2)]),'标准答案.json')
  on('back',async()=>{state.keys=[];start(state.auto)})
  on('grade',async()=>{if(!$('keyOk').checked)throw Error('请先核对标准答案');await grade(false)})
}
async function grade(retry){
  busy('正在识别…',true)
  await api(flow(retry?'retry':'start'),{keys:state.keys,version:state.version,consent:true,refresh:!retry && $('refresh')?.checked===true})
  for(;;){
    const r=await api(flow('status'))
    const p=r.progress
    if(p.error)throw Error(p.error)
    $('progress').max=p.total;$('progress').value=p.done
    $('waitText').textContent='已处理 '+p.done+' / '+p.total+' 页'
    if(p.finished){
      state.version=r.version
      state.pages=r.pages.map((p,i)=>retry&&!state.pages[i].failed?{...state.pages[i],start:p.start,issues:p.issues}:p)
      state.page=0
      await review()
      return
    }
    await new Promise(r=>setTimeout(r,1100))
  }
}
const pending=p=>p.issues.length&&!p.verified || p.items.some(r=>r.points==null||!r.mark) || p.start&&!p.name
async function review(){
  const pages=state.pages,p=pages[state.page],n=pages.filter(pending).length
  const owner=pages.slice(0,state.page+1).findLast(q=>q.start)
  const failed=pages.filter(q=>q.failed).length
  render(2,`<div class="row"><h1>分卷与复核</h1><span>${pages.filter(q=>q.start).length} 份 · ${n} 页需检查</span><span class="push"></span>
    ${button('rules','返回答案表')}${failed?button('retry','仅重试失败的 '+failed+' 页'):''}${button('nextPending','下一待查页')}${button('plan','生成反馈和分卷清单',true)}</div>
    <div class="review"><div class="card sheet">
    <div class="row">${button('prev','‹')}<select id="pageSelect">${pages.map((q,i)=>opt(i,(pending(q)?'● ':'')+'第 '+(i+1)+' 页 '+(q.start?'首页 ':'续页 ')+(q.name||''),i===state.page)).join('')}</select>${button('next','›')}<b>${esc(owner?.name||'待填姓名')}</b></div>
    <p class="space" id="markHint">点击右侧的定位按钮，再点原卷即可调整勾叉位置。</p>
    <canvas id="sheet"></canvas></div>
    <div class="card"><label><input id="first" type="checkbox" ${p.start?'checked':''} ${!state.page?'disabled':''}> 从本页开始另一份试卷</label>
    ${p.start?'<div class="row"><input placeholder="学生姓名" id="name" value="'+esc(p.name)+'"><input id="expected" placeholder="可选 · 微信完整备注" value="'+esc(p.expected)+'"></div>':'<p>续页归入前一位学生，识别姓名为 '+esc(p.name||'空白')+'</p>'}
    ${warning(p.issues.join('，'))}
    <label class="space"><input type="checkbox" id="verified" ${p.verified?'checked':''}> 已核对本页归属、姓名与题号</label>
    <div class="row"><select id="newId">${state.keys.map(k=>opt(k.id,'第 '+k.id+' 题',false)).join('')}</select>${button('addItem','补录题目')}</div>
    <div class="scroll"><table><thead><tr><th>题号</th><th>作答与依据</th><th>得分</th><th>位置</th></tr></thead>
    <tbody id="items">${p.items.map((r,i)=>`<tr data-i="${i}" class="${r.points==null||!r.mark?'bad':''}"><td>${esc(r.id)}<br><button data-act="remove">移除</button></td>
    <td>${esc(r.answer||'—')}<small>${esc(r.reason)}</small><details><summary>答案</summary><small>${esc(state.keys.find(k=>k.id===r.id)?.key)}</small></details></td>
    <td><input type="number" min="0" step=".01" max="${r.maxPoints}" value="${esc(r.points)}"><small>满分 ${r.maxPoints}</small></td><td><button data-act="mark">${r.mark?'定位':'补位置'}</button></td></tr>`).join('')}</tbody></table></div></div></div>
    <div id="templates"></div>`)
  profiles()
  $('first').onchange=e=>run(async()=>{p.start=e.target.checked;p.verified=false;await review()})
  if(p.start){
    $('name').oninput=e=>{p.name=e.target.value.trim();p.verified=false;$('verified').checked=false;p.expected='';$('expected').value=''}
    $('expected').oninput=e=>p.expected=e.target.value.trim()
  }
  $('verified').onchange=e=>p.verified=e.target.checked
  const go=async i=>{if(i>=0&&i<pages.length){state.page=i;await review()}}
  on('rules',async()=>{if(await confirmBox('返回核对答案？重新批改会替换本次手工复核内容。相同的转写和判分默认复用。'))keyView()})
  on('prev',()=>go(state.page-1));on('next',()=>go(state.page+1))
  $('pageSelect').onchange=e=>run(()=>go(+e.target.value))
  on('nextPending',async()=>{
    const next=[...pages.slice(state.page+1),...pages.slice(0,state.page+1)].find(pending)
    if(next)await go(next.page);else alertText('当前没有待查页，可生成清单检查缺题或重号。')
  })
  if(failed)on('retry',async()=>{if(await confirmBox('重新识别失败页并重新推断分卷边界？失败页的手工改动会被替换。'))await grade(true)})
  on('addItem',async()=>{
    const k=state.keys.find(r=>r.id===$('newId').value)
    if(p.items.some(r=>r.id===k.id))throw Error('本页已有此题')
    p.items.push({id:k.id,maxPoints:k.max,mark:null,points:null,reason:'手工补录'})
    await review();$('items').lastElementChild.scrollIntoView()
  })
  const canvas=$('sheet'),ctx=canvas.getContext('2d')
  let placing=null,image
  function draw(){
    if(!image)return
    ctx.drawImage(image,0,0)
    p.items.forEach((r,i)=>{
      if(!r.mark)return
      const status=r.points==null?'review':r.points===r.maxPoints?'correct':r.points===0?'incorrect':'partial'
      canvasMark(ctx,pen.value,status,p.page,i,r.mark)
    })
  }
  $('markStyle').onchange=draw
  $('items').oninput=({target:e})=>{
    const item=p.items[e.closest('tr').dataset.i]
    item.points=e.validity.valid?num(e.value):null;draw()
  }
  $('items').onclick=({target:e})=>run(async()=>{
    if(!e.dataset.act)return
    const i=+e.closest('tr').dataset.i
    if(e.dataset.act==='remove'){p.items.splice(i,1);await review();return}
    placing=p.items[i];$('markHint').textContent='点击原卷设置第 '+placing.id+' 题批注位置'
  })
  canvas.onclick=e=>{
    if(!placing)return
    const rect=canvas.getBoundingClientRect()
    placing.mark=[(e.clientX-rect.left)/rect.width,(e.clientY-rect.top)/rect.height]
    placing=null;draw();$('markHint').textContent='已更新位置'
  }
  on('plan',async()=>{
    busy('核对题目覆盖和各生页码…')
    const edits=pages.map(({page,start,name,expected,verified,items})=>({page,start,name,expected,verified,items:items.map(({id,points,mark})=>({id,points,mark}))}))
    const r=await api(flow('plan'),{version:state.version,pages:edits,template:template()})
    state.plan=r.plan;state.packets=r.packets;packets()
  })
  busy('加载第 '+(state.page+1)+' 页…')
  image=await createImageBitmap(await api(path('preview/'+state.page),undefined,'GET',true))
  canvas.width=image.width;canvas.height=image.height;draw()
}
const payload=extra=>({version:state.version,plan:state.plan,markStyle:pen.value,...extra})
function packets(){
  const list=state.packets
  const labels={ready:'待确认',locked:'已锁定，请检查微信',submitted:'已提交微信',uncertain:'状态不明，请人工核对',sending:'正在发送'}
  render(3,`<div class="row"><h1>家长反馈</h1>${button('review','返回复核')}<span class="push"></span>${button('lookup','查找微信联系人')}${button('send','发送已勾选的反馈和试卷',true)}</div>
    <p class="space">请先检查姓名、页码、文案和附件。查找只会操作 Windows 微信搜索框，按备注中的姓名匹配。发送时将使用鼠标和剪贴板，请保持微信可见，不操作电脑。提交不代表家长已收到。</p>
    <label class="space"><input id="all" type="checkbox"> 已核对分卷与备注，选择全部匹配成功的学生</label>
    <div class="grid">${list.map((p,i)=>`<article class="card"><div class="row"><h2>${esc(p.name||'未填写姓名')}</h2><b>${p.issues.length?'待处理':p.total+' / '+p.max+' · '+esc(p.band)}</b><span class="push">${esc(labels[p.status])}</span></div>
    <p>原卷第 ${p.pages.map(n=>n+1).join('、')} 页</p>
    ${warning([...p.issues,p.contactIssue,p.error].filter(Boolean).join('，'))}
    ${p.issues.length?'':'<textarea readonly rows="6" id="msg'+i+'">'+esc(p.message)+'</textarea>'}
    <div class="row">${button('edit'+i,'检查原卷')}${p.issues.length?'':button('pdf'+i,'下载个人 PDF')+button('copy'+i,'复制文案')}</div>
    ${p.title?'<label class="space"><input type="checkbox" class="recipient" data-index="'+i+'" '+(p.status==='ready'?'':'disabled')+'> '+esc(p.title)+'</label>':''}</article>`).join('')}</div>`)
  on('review',review)
  $('all').onchange=e=>document.querySelectorAll('.recipient:enabled').forEach(c=>c.checked=e.target.checked)
  list.forEach((p,i)=>{
    on('edit'+i,()=>{state.page=p.pages[0];return review()})
    if(p.issues.length)return
    on('pdf'+i,async()=>{
      busy('正在生成单独的批改附件…')
      save(await api(flow('pdf'),payload({index:i}),'POST',true),p.name+'-批改卷-'+(i+1)+'.pdf')
    })
    on('copy'+i,async()=>{
      try{await navigator.clipboard.writeText(p.message);$('copy'+i).textContent='已复制'}
      catch{$('msg'+i).select();alertText('请按 Ctrl+C 复制')}
    })
  })
  on('lookup',async()=>{
    if(!await confirmBox('允许插件切换到微信搜索姓名并读取联系人备注？会替换剪贴板内容，本步骤不发送。'))return
    busy('正在查询联系人，请勿操作鼠标和键盘…',true)
    state.packets=(await api(flow('lookup'),payload({confirm:true}))).packets
    packets()
  })
  on('send',async()=>{
    const selected=Array.from(document.querySelectorAll('.recipient:enabled:checked'),c=>list[+c.dataset.index])
    if(!selected.length)throw Error('请先匹配微信备注，再勾选已核对的学生')
    if(!await confirmBox('确认向以下 '+selected.length+' 位家长发送各自的批改 PDF（'+pen.label+'）和反馈？\n'+selected.map(p=>p.name+' → '+p.title+'（'+p.pages.length+' 页）').join('\n')+'\n请保持微信在前台，勿操作键鼠。'))return
    busy('正在逐人核验和提交，遇到异常自动停止…',true)
    try{state.packets=(await api(flow('send'),payload({confirm:true,selected:selected.map(({index,title})=>({index,title}))}))).packets}
    catch(e){state.packets=(await api(flow('status'))).packets;packets();throw e}
    packets()
  })
}
run(async()=>{state.auto=(await api('/api/capabilities')).auto;start(state.auto)})
