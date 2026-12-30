import {meter, measured, scoreOnce} from './inference.mjs'

// No transport or UI dependencies. Model output is untrusted throughout.
export function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), {code: 422})
}
const plain = (v, limit = 64) => typeof v === 'string' && v.trim().length <= limit &&
  !/[\p{Cc}\p{Cf}]/u.test(v) ? v.trim() : ''
const score = n => Number.isFinite(n) && n >= 0 && n <= 1000 && Math.abs(n*100 - Math.round(n*100)) < 1e-7
const coordinate = x => Number.isFinite(x) && x >= 0 && x <= 1
const text = (v, max) => typeof v === 'string' && v.length <= max ? v.trim() : ''
const status = (p, max) => p === null ? 'review' : p === max ? 'correct' : p === 0 ? 'incorrect' : 'partial'
const norm = s => s.normalize('NFC').trim()
const choices = s => {
  const v = s.normalize('NFKC').toUpperCase().replace(/[\s,、]+/g,'')
  return /^[A-Z]{1,10}$/.test(v) && new Set(v).size === v.length ? [...v].sort().join('') : ''
}
export function answerKey(items) {
  check(Array.isArray(items) && items.length && items.length <= 200, '请提供 1 到 200 道题的答案')
  const seen = new Set()
  return items.map(r => {
    const id = plain(r?.id)
    check(id && !seen.has(id), '请核对空白或重复题号 ' + id)
    seen.add(id)
    check(['choice','exact','subjective'].includes(r.kind) && text(r.key,4000), '请核对第 '+id+' 题答案与题型')
    check(r.kind !== 'choice' || choices(r.key), '第 '+id+' 题选项需为 A 到 Z，复杂规则请选择主观题')
    check(score(r.max) && r.max > 0, '请补全第 '+id+' 题满分，最多两位小数')
    return {id, kind:r.kind, key:r.key.trim(), max:r.max}
  })
}
function standardTable(rows) {
  const kinds = new Map([['选择题','choice'],['单选题','choice'],['多选题','choice'],
    ['唯一答案','exact'],['主观题','subjective']])
  if (!Array.isArray(rows) || rows.some(row=>!Array.isArray(row) || row.length!==4))return
  const items=rows.map(([id,label,key,max])=>({id,kind:kinds.get(label),key,
    max:/^\d{1,4}(?:\.\d{1,2})?$/.test(max) ? Number(max) : null}))
  try { return answerKey(items) } catch { return undefined }
}
export async function readKey(file, worker, read, onLocal) {
  const doc = await worker('answerDocument',{file})
  const local=!doc.pdf && doc.images?.length===0 && standardTable(doc.table)
  if(local){onLocal?.();return local}
  const items = []
  const consume = async data => {
    const result = await read('key', data)
    check(Array.isArray(result?.items), '答案结构不完整，请核对原件')
    for (const row of result.items) {
      check(items.length < 200, '标准答案超过 200 题，请拆分')
      items.push({id: plain(row?.id) || (Number.isInteger(row?.id)?String(row.id):''),
        kind:['choice','exact','subjective'].includes(row?.kind)?row.kind:'subjective',
        key:text(row?.key,4000), max:score(row?.max)?row.max:null})
    }
  }
  if (doc.pdf) {
    for(let page=0; page<doc.count; page++)
      await consume(await worker('pageImage',{pdfPath:file.replace(/\.doc$/,'.pdf'), page}))
  } else {
    if(doc.text) await consume({text:doc.text})
    for(const image of doc.images) await consume(await worker('answerImage',{file,image}))
  }
  check(items.length,'未识别到标准答案，可手工填入或更换文件')
  return items
}

export async function gradePage(page, raw, keys, grader) {
  check(Array.isArray(raw?.items) && raw.items.length <= 200,'无法识别题目列表')
  const result = {page,name:plain(raw.name),number:plain(raw.number),first:raw.first===true,
    pageNo:Number.isInteger(raw.pageNo) && raw.pageNo>0 && raw.pageNo<=200 ? raw.pageNo : null,items:[],issues:[]}
  const seen = new Set()
  for(const row of raw.items) {
    const id = plain(row?.id) || (Number.isInteger(row?.id)?String(row.id):'')
    const k = keys.get(id)
    if(!k || seen.has(id)) {
      result.issues.push('题号未匹配或重复 '+(id||'未知'))
      continue
    }
    seen.add(id)
    const located = coordinate(row.x) && coordinate(row.y)
    const item = {id, answer:text(row.answer,4000), maxPoints:k.max, points:null, status:'review',
      reason:'请核对笔迹和题号', mark:located?[row.x,row.y]:null}
    result.items.push(item)
    if (!located) { item.reason='请点击原卷补充批注位置'; continue }
    if(row.state !== 'clear' || !item.answer) {
      if(row.state==='blank') item.reason='疑似空白，请核对'
      continue
    }
    let points = null
    if(k.kind==='choice') {
      if(!choices(item.answer)) continue
      points = choices(item.answer) === choices(k.key) ? k.max : 0
      item.reason = '按选项集合计分'
    } else if(k.kind==='exact') {
      points = norm(item.answer) === norm(k.key) ? k.max : 0
      item.reason = '按唯一标准答案计分'
    } else {
      const questionText = text(row.question,2000)
      if(!questionText || !grader) {item.reason='缺题干或评分模型'; continue}
      try {
        const r = await grader({questionText,rubric:k.key,answerText:item.answer,maxPoints:k.max},id)
        if(score(r?.points) && r.points<=k.max && text(r.reason,480)) points=r.points
        item.reason = text(r?.reason,480) || '缺少评分依据'
      } catch { item.reason='主观题判分失败，请复核' }
    }
    item.points = points
    item.status = status(points,k.max)
  }
  return result
}

export function groupPages(pages) {
  let group
  for(const p of pages) {
    const prev=pages[p.page-1]
    const different = group && ((p.number && group.number && p.number!==group.number) ||
      (p.name && group.name && p.name!==group.name))
    const resets = p.pageNo===1 || p.first
    p.start = !group || !!different || resets || !!p.failed || !!prev?.failed
    if(p.start) group = {name:p.name,number:p.number}
    else {
      const identified = (p.name && p.name===group.name) || (p.number && p.number===group.number)
      const a=Number(prev.items.at(-1)?.id), b=Number(p.items[0]?.id)
      const follows=Number.isInteger(a) && b===a+1
      if(!identified && !follows && !(prev.pageNo && p.pageNo===prev.pageNo+1))
        p.issues.push('续页缺少明确身份或连续页码')
      if(prev.pageNo && p.pageNo && prev.pageNo+1!==p.pageNo) p.issues.push('卷内页码不连续')
      group.name ||= p.name
      group.number ||= p.number
    }
    if(p.start && p.pageNo>1) p.issues.push('疑似缺少首页')
    if(p.start && !p.name) p.issues.push('首页姓名缺失')
    if(!p.items.length) p.issues.push('本页未识别出题目')
  }
  return pages
}

export async function processPages(job, read, grader, worker, indices) {
  const keys = new Map(job.keys.map(k=>[k.id,k]))
  const questions = job.keys.map(({id,kind})=>({id,kind}))
  // The source PDF is immutable for a job. Its page number + exact ordered
  // (id,kind) list determine the OCR input. The answer key is never sent here.
  const signature = JSON.stringify(questions)
  if (job.transcripts?.signature !== signature) job.transcripts = {signature, pages:new Map()}
  const cache=job.transcripts.pages
  const scoreItem=grader ? (input,id)=>job.cancel ? null : scoreOnce(job,grader,id,input) : null
  let i=0
  const consume = async () => {
    while(i<indices.length && !job.cancel) {
      const page=indices[i++]
      try {
        let raw=cache.get(page)
        if(raw) meter(job).pagesReused++
        else {
          const data=await worker('pageImage',{pdfPath:job.pdfPath,page})
          if(job.cancel) break
          raw=await measured(job, report=>read('page',{image:data.image,questions},report))
        }
        const result=await gradePage(page,raw,keys,scoreItem)
        job.auto[page]=result
        if(!result.issues.length && result.items.length && result.items.every(item=>item.mark) &&
          raw.items.every(r=>['clear','blank','unclear'].includes(r.state))) cache.set(page,raw)
      } catch(e) {
        job.auto[page]={page,name:'',number:'',pageNo:null,items:[],failed:true,issues:[
          e?.constructor?.name==='GradeError' ? e.message : '识别失败，请重试或人工录入']}
      }
      job.progress.done++
      // A misconfigured route must not cause a request for every page.
      if (job.progress.done===2 && indices.length>2 && indices.slice(0,2).every(n=>job.auto[n]?.failed)) job.cancel=true
    }
  }
  await Promise.all([consume(),consume()])
  for(const page of indices) job.auto[page] ??= {page,name:'',number:'',items:[],failed:true,issues:['已暂停，尚未识别']}
  for(const p of job.auto) {
    p.originalIssues ??= [...p.issues]
    p.issues=[...p.originalIssues]
  }
  groupPages(job.auto)
}

export const defaultTemplate = '{姓名}家长您好！本次测验得分 {得分}/{满分}。\n{错题反馈}\n{建议}\n随附批改后的试卷，共 {页数} 页。'
export function buildPackets(pages, keys, edits, template) {
  check(Array.isArray(edits) && edits.length===pages.length && edits[0]?.start===true,'请逐页确认分卷')
  const bands = typeof template==='string' ? [{min:0,label:'通用',body:template}] : template?.bands
  check(Array.isArray(bands) && bands.length && bands.length<=20 && bands.every(b=>Number.isFinite(b?.min) && b.min>=0 && text(b.body,2000) && plain(b.label)) &&
    bands.some(b=>b.min===0) && new Set(bands.map(b=>b.min)).size===bands.length,'分档需包含 0 分，起分不能重复，档名和正文不能为空')
  const sorted = [...bands].sort((a,b)=>b.min-a.min)
  const rules=new Map(keys.map(k=>[k.id,k]))
  const packets=[]
  let packet
  for(const [i,edit] of edits.entries()) {
    const p=pages[i]
    check(edit?.page===i && typeof edit.start==='boolean' && Array.isArray(edit.items),'分卷页序异常')
    if(edit.start) {
      packet={index:packets.length,name:plain(edit.name),pages:[],issues:[],items:[],expected:plain(edit.expected,100)}
      packets.push(packet)
    }
    const issues=packet.issues
    if(!packet.name) issues.push('请填写首页学生姓名')
    if(p.issues.length && edit.verified!==true) issues.push('第 '+(i+1)+' 页需核对归属和题号')
    if(p.name && p.name!==packet.name && edit.verified!==true) issues.push('第 '+(i+1)+' 页姓名不一致')
    if(p.number && packet.number && p.number!==packet.number && edit.verified!==true) issues.push('学号冲突')
    if(p.number) packet.number ||= p.number
    const record={page:i,items:[]}
    packet.pages.push(record)
    for(const row of edit.items) {
      const rule=rules.get(row?.id)
      check(rule,'请核对第 '+(i+1)+' 页题号')
      if(packet.items.some(x=>x.id===rule.id)) issues.push('重复题号 '+rule.id)
      if(!score(row.points) || row.points>rule.max) issues.push('第 '+rule.id+' 题待评分')
      if(!Array.isArray(row.mark) || row.mark.length!==2 || !row.mark.every(coordinate)) issues.push('第 '+rule.id+' 题缺少批注位置')
      const item={id:rule.id,mark:row.mark,maxPoints:rule.max,points:row.points,status:status(row.points,rule.max)}
      record.items.push(item)
      packet.items.push(item)
    }
  }
  for(const packet of packets) {
    const missing=keys.filter(k=>!packet.items.some(i=>i.id===k.id))
    if(missing.length) packet.issues.push('缺题 '+missing.map(k=>k.id).join('、')+'，请补录或修正分卷')
    if(packet.issues.length) continue
    const sum=f=>packet.items.reduce((n,x)=>n+Math.round(x[f]*100),0)/100
    const lost=packet.items.filter(i=>i.status!=='correct')
    const ids=lost.map(i=>i.id).join('、')
    const fields={'姓名':packet.name,'得分':sum('points'),'满分':sum('maxPoints'),'页数':packet.pages.length,
      '错题':ids||'无','错题反馈':ids?'未得满分的题目为第 '+ids+' 题。':'本次全部答对。',
      '建议':ids?'建议先独立重做第 '+lost.slice(0,3).map(i=>i.id).join('、')+' 题，再对照批注检查。':'建议试着讲一讲解题过程，巩固思路。'}
    const band=sorted.find(b=>fields['得分']>=b.min)
    fields['档位']=packet.band=band.label
    packet.message=band.body.replace(/xxx/gi,'{姓名}').replace(/\{([^{}]+)\}/g,(_,key)=>{
      check(Object.hasOwn(fields,key),'未知模板字段 '+key)
      return fields[key]
    })
    check(packet.message.trim() && packet.message.length<=3000,'反馈为空或过长')
    packet.total=fields['得分']
    packet.max=fields['满分']
  }
  for(const p of packets) {
    if(packets.filter(q=>q.name===p.name).length>1 && (!p.expected || packets.some(q=>q!==p && q.expected===p.expected)))
      p.contactIssue='同名学生需分别填写不同的完整微信备注'
    if(p.expected && !p.expected.includes(p.name)) p.contactIssue='微信备注必须含学生姓名'
    if(p.name.length<2) p.contactIssue='姓名太短，无法唯一定位联系人'
  }
  return packets
}
