import {join} from 'node:path'
import {memo,meter} from './inference.mjs'
import {randomBytes} from 'node:crypto'
import {writeFile,readFile} from 'node:fs/promises'
import {answerKey, buildPackets, check, processPages, readKey} from './grading.mjs'

// This lock covers all jobs in the host, including read-only contact lookups.
let desktopBusy = false
async function desktop(fn) {
  check(!desktopBusy,'微信正在处理另一项任务')
  desktopBusy=true
  try { return await fn() } finally { desktopBusy=false }
}
const receipt = p => ({index:p.index,name:p.name,band:p.band,issues:p.issues,contactIssue:p.contactIssue,
  message:p.message,total:p.total,max:p.max,title:p.title,status:p.status,error:p.error,pages:p.pages.map(r=>r.page)})
const version = () => randomBytes(12).toString('hex')

export function markStyle(input) {
  const style = input === undefined ? 'classic' : input
  check(style==='classic' || style==='handwritten', '未知批改笔迹')
  return style
}

export function workflow({worker,reader,grader,run,json,body,reply,send,background}) {
  return async (req,res,job,action) => {
    const respond = data=>reply(res,200,{...data,usage:meter(job)})
    if(action==='flow/status' && req.method==='GET') {
      return respond({progress:job.progress, pages:job.progress?.finished?job.auto:undefined,
        version:job.flowVersion,plan:job.plan,packets:job.packets?.map(receipt)})
    }
    check(req.method==='POST','请求方法无效')
    if(action==='flow/stop') {
      job.cancel=true
      return respond({ok:true})
    }
    const upload = /^flow\/answers\/(pdf|docx|doc)$/.exec(action)
    if(upload) {
      check(req.headers['x-answer-consent']==='yes' && reader,'请在 Harness 内授权读取答案')
      const data=await body(req,35*1024*1024)
      const ext=upload[1]
      const sig={pdf:'255044462d',docx:'504b0304',doc:'d0cf11e0a1b11ae1'}[ext]
      check(data.subarray(0,sig.length/2).toString('hex')===sig,'标准答案格式与扩展名不一致')
      return run(job,async()=>{
        const file=join(job.dir,'answer-'+version()+'.'+ext)
        await writeFile(file,data,{flag:'wx',mode:0o600})
        try {
          let local=false
          const items=await readKey(file,worker,
            (task,data)=>memo(job,'keys',data,report=>reader(task,data,report),r=>Array.isArray(r?.items)&&r.items.length>0,64),
            ()=>{local=true})
          return respond({items,local})
        }
        catch(e){ if(e.code===422) throw e
          check(false,e.constructor.name==='GradeError'?e.message:'标准答案读取失败，请另存为 PDF 或手工录入') }
      })
    }
    const input=await json(req)
    check(!job.busy,'这批试卷正在处理中')
    if(action==='flow/start' || action==='flow/retry') {
      check(reader && input.consent===true,'需要在 Harness 中授权整页识别')
      const retry=action==='flow/retry'
      check(!job.attempted?.size,'已提交过微信任务，请勿重新发起该批次')
      if(retry) check(job.progress?.finished && input.version===job.flowVersion,'请刷新复核记录')
      else {
        job.keys=answerKey(input.keys)
        if(input.refresh===true){
          job.transcripts=undefined
          job.gradesMemo?.clear()
        }
        job.auto=new Array(job.pageCount)
      }
      const indices=Array.from({length:job.pageCount},(_,i)=>i).filter(i=>!retry || job.auto[i].failed)
      check(indices.length,'没有待重试的页面')
      job.cancel=false
      job.packets=job.plan=undefined
      job.flowVersion=version()
      job.progress={done:0,total:indices.length,finished:false}
      const task=run(job,async()=>{
        try { await processPages(job,reader,grader,worker,indices) }
        catch {job.progress.error='处理失败，请重新开始'}
        finally {job.progress.finished=true}
      }).catch(()=>{job.progress={finished:true,error:'其他批次正在处理，请重试'}})
      background(task)
      return respond({version:job.flowVersion})
    }
    check(job.progress?.finished && job.flowVersion===input.version,'批次已变化，请刷新')
    if(action==='flow/plan') {
      const packets=buildPackets(job.auto,job.keys,input.pages,input.template)
      for(const p of packets) {
        if(p.pages.some(r=>job.attempted?.has(r.page))) p.status='locked'
      }
      job.packets=packets
      job.plan=version()
      return respond({plan:job.plan,packets:packets.map(receipt)})
    }
    check(job.packets && input.plan===job.plan,'发送清单已更新，请重新检查')
    const packets=job.packets
    const packet=packets[input.index]
    const style=markStyle(input.markStyle)
    const render=async p=>{
      check(p && !p.issues.length,'请先解决分卷及评分问题')
      // Keep exports distinct. A change of pen never repeats OCR or scoring.
      p.files ??= new Map()
      if(!p.files.has(style)) {
        const file=join(job.dir,'PaperGrade-'+String(p.index+1).padStart(3,'0')+'-'+job.plan.slice(0,6)+'-'+style+'.pdf')
        const meta=await worker('render',{pdfPath:job.pdfPath,outputPath:file,pages:p.pages,markStyle:style,studentTotal:[p.total,p.max]})
        check(meta.pageCount===p.pages.length,'附件页数不符')
        p.files.set(style,file)
      }
      return p.files.get(style)
    }
    if(action==='flow/pdf') return run(job,async()=>{
      check(Number.isInteger(input.index) && packet,'没有这份试卷')
      return send(res,200,'application/pdf',await readFile(await render(packet)))
    })
    if(action==='flow/lookup') {
      check(input.confirm===true,'请确认允许查询微信备注')
      return run(job,()=>desktop(async()=>{
        job.cancel=false
        for(const p of packets) {
          if(p.status==='ready') p.status=undefined
          if(!p.status) {p.title=undefined;p.error=undefined}
        }
        for(const p of packets) {
          if(job.cancel) break
          if(p.issues.length || p.contactIssue || p.status) continue
          try {
            const {title}=await worker('wechat',{name:p.name,expected:p.expected,send:false})
            check(typeof title==='string' && title.includes(p.name) && (!p.expected || title===p.expected),'请核对微信备注')
            p.title=title
          } catch(e) {p.error=e.code===422?e.message:'微信查询失败'}
        }
        for(const p of packets) {
          if(!p.title || p.status) continue
          if(packets.some(other=>other!==p && other.title===p.title)) p.error='多份试卷指向同一联系人，已暂停'
          else p.status='ready'
        }
        return respond({packets:packets.map(receipt)})
      }))
    }
    if(action==='flow/send') {
      check(input.confirm===true && Array.isArray(input.selected) && input.selected.length,'请确认本批次发送对象')
      const selected=input.selected.map(r=>{
        const p=packets[r.index]
        check(Number.isInteger(r.index) && p?.status==='ready' && p.title && p.title===r.title &&
          !p.issues.length && !p.contactIssue && !p.error && !p.pages.some(page=>job.attempted?.has(page.page)),
          '收件人或附件状态已变化，禁止重复发送')
        return p
      })
      check(new Set(selected).size===selected.length,'清单重复')
      return run(job,()=>desktop(async()=>{
        job.cancel=false
        job.attempted??=new Set()
        for(const p of selected) {
          if(job.cancel) break
          const file=await render(p)
          if(job.cancel) break
          p.status='sending'
          for(const page of p.pages) job.attempted.add(page.page)
          try {
            const result=await worker('wechat',{name:p.name,expected:p.title,send:true,file,message:p.message})
            check(result.status==='submitted' && result.title===p.title,'微信未确认提交')
            p.status='submitted'
          } catch(e) {
            p.status='uncertain'
            p.error='已暂停，请检查微信，勿重发。'+(e.code===422?e.message:'')
            break
          }
        }
        return respond({packets:packets.map(receipt)})
      }))
    }
    check(false,'未知阅卷操作')
  }
}
