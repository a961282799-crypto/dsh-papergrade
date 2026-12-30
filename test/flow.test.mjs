import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {answerKey, gradePage, groupPages, processPages, buildPackets} from '../grading.mjs'
import {summer, summerKey, general} from '../web/presets.mjs'
import {startPaperGrade} from '../server.mjs'

const key=answerKey([{id:'1',kind:'choice',key:'BA',max:2},{id:'2',kind:'subjective',key:'按步骤给分',max:3}])
const row=(id,answer='AB')=>({id,answer,state:'clear',x:.3,y:.4,question:'给出步骤'})
const page=(name,items,first=false)=>({name,items,first})
const grade=async(i,data)=>gradePage(i,data,new Map(key.map(k=>[k.id,k])),async()=>({points:1.5,reason:'缺一步'}))
test('85 answers and raw score tiers on a 120 point exam',()=>{
  const all=answerKey(summerKey())
  assert.equal(all.length,85)
  assert.equal(all.reduce((n,k)=>n+k.max,0),120)
  assert.equal(all[69].key,'K')
  for(const [points,tier] of [[59.5,'薄弱档'],[60,'及格档'],[74.5,'及格档'],[75,'良好档'],[89.5,'良好档'],[90,'优异档'],[120,'优异档']]){
    const p={page:0,issues:[],name:'演示甲',start:true,items:[{id:'1',points,mark:[.2,.4]}]}
    const [r]=buildPackets([p],[{id:'1',max:120}],[p],summer)
    assert.equal(r.band,tier)
    assert.match(r.message,/演示甲家长您好/)
    assert.ok(r.message.includes('满分120分')&&r.message.includes('成绩'+points+'分'))
  }
})
test('unclear, invalid and missing results are held, never converted to zero',async()=>{
  const p=await grade(0,page('演示乙',[{...row('1'),state:'unclear'},{...row('2'),x:999},row('99')]))
  assert.deepEqual(p.items.map(i=>i.points),[null,null])
  assert.equal(p.issues.length,1)
  assert.throws(()=>answerKey([key[0],key[0]]))
  assert.throws(()=>answerKey([{...key[1],max:null}]))
  const [a]=groupPages([await grade(0,page('演示甲',[row('1')]))])
  assert.match(buildPackets([a],key,[a],general)[0].issues.join(),/缺题/)
})
test('86 page queue with two concurrent readers, 43 anonymous continuations and no key disclosure',async()=>{
  const job={keys:key,pageCount:86,auto:[],progress:{done:0}}
  let concurrent=0,high=0
  await processPages(job,async(_,data)=>{
    assert.ok(data.questions.every(q=>!('key' in q)))
    high=Math.max(high,++concurrent)
    await new Promise(r=>setTimeout(r,1))
    concurrent--
    const n=data.image
    return n%2?page('',[row('2','过程')]):page('演示'+n,[row('1')],true)
  },async()=>({points:2.5,reason:'过程'}),async(_,v)=>({image:v.page}),Array.from({length:86},(_,i)=>i))
  const packets=buildPackets(job.auto,key,job.auto,general)
  assert.equal(job.progress.done,86);assert.equal(high,2)
  assert.equal(packets.length,43)
  assert.ok(packets.every(p=>!p.issues.length&&p.total===4.5&&p.pages.length===2))
})
test('mixed page counts, ambiguous matches, duplicate names and missing ids',async()=>{
  const pages=groupPages([await grade(0,page('同名甲',[row('1')])),await grade(1,page('',[row('2')])),await grade(2,page('同名甲',[row('1'),row('2')],true))])
  const packets=buildPackets(pages,key,pages,general)
  assert.deepEqual(packets.map(p=>p.pages.length),[2,1])
  assert.ok(packets.every(p=>p.contactIssue))
  pages[0].expected='同名甲妈妈';pages[2].expected='同名甲爸爸'
  assert.ok(buildPackets(pages,key,pages,general).every(p=>!p.contactIssue))
})
test('server locks recipient and attachment pages, blocks replay and stops after uncertain submission',async t=>{
  const sent=[],rendered=[]
  const records=[page('虚构甲',[row('1')]),page('',[row('2')]),page('虚构乙',[row('1'),row('2')],true)]
  const app=await startPaperGrade({
    reader:async(_,v)=>records[v.image],grader:async()=>({points:1,reason:'步骤'}),
    worker:async (op,v)=>{
      if(op==='preview')return {pageCount:3}
      if(op==='pageImage')return {image:v.page}
      if(op==='render'){rendered.push(v.pages.map(p=>p.page));return {pageCount:v.pages.length}}
      if(op==='wechat'){
        if(!v.send)return {title:'英语'+v.name+'妈妈'}
        sent.push(v)
        throw Error('模拟失焦')
      }
      throw Error(op)
    }
  })
  t.after(()=>app.close())
  const u=new URL(app.url)
  const req=(path,body)=>fetch(u.origin+path,{method:body?'POST':'GET',headers:{'x-papergrade-token':u.hash.slice(1),'content-type':Buffer.isBuffer(body)?'application/pdf':'application/json'},body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  const {id}=await (await req('/api/jobs',Buffer.from('%PDF-demo'))).json()
  const api=(url,data)=>req('/api/jobs/'+id+'/flow/'+url,data)
  assert.equal((await api('start',{keys:key})).status,422)
  const {version}=await (await api('start',{keys:key,consent:true})).json()
  let r
  do {r=await (await api('status')).json()}while(!r.progress.finished)
  const {plan}=await (await api('plan',{version,pages:r.pages,template:general})).json()
  const input={version,plan,confirm:true}
  const {packets}=await (await api('lookup',input)).json()
  assert.deepEqual(packets.map(p=>p.pages),[[0,1],[2]])
  const selected=packets.map(({index,title})=>({index,title}))
  assert.equal((await api('send',{...input,selected:[{index:0,title:'虚构乙'}]})).status,422)
  assert.equal((await api('send',{...input,selected,confirm:false})).status,422)
  const result=await (await api('send',{...input,selected})).json()
  assert.equal(result.packets[0].status,'uncertain')
  assert.equal(sent.length,1);assert.deepEqual(rendered,[[0,1]])
  assert.equal((await api('send',{...input,selected})).status,422)
  assert.equal(sent.length,1)
})
test('actual PDF answer and student document rendering with simulated model, no live contact',async t=>{
  const src=await readFile(new URL('../engine/fixtures/sample.pdf',import.meta.url))
  let calls=0
  const app=await startPaperGrade({reader:async(type,v)=>{
    assert.match(v.image,/^data:image\/jpeg;base64,/)
    if(type==='key')return {items:[{id:String(++calls),kind:'choice',max:1,key:'A'}]}
    return page('测试'+(++calls),[row('1','A'),row('2','B'),row('3','A')],true)
  }})
  t.after(()=>app.close())
  const u=new URL(app.url)
  const req=(path,data,consent=false)=>fetch(u.origin+path,{method:data?'POST':'GET',headers:{'x-papergrade-token':u.hash.slice(1),'x-answer-consent':consent?'yes':'no','content-type':Buffer.isBuffer(data)?'application/pdf':'application/json'},body:Buffer.isBuffer(data)?data:JSON.stringify(data)})
  const {id}=await (await req('/api/jobs',src)).json()
  const f='/api/jobs/'+id+'/flow/'
  assert.equal((await req(f+'answers/pdf',src)).status,422)
  const {items}=await (await req(f+'answers/pdf',src,true)).json()
  assert.equal(items.length,3)
  const {version}=await (await req(f+'start',{consent:true,keys:items})).json()
  let r
  do{await new Promise(r=>setTimeout(r,80));r=await (await req(f+'status')).json()}while(!r.progress.finished)
  const {packets,plan}=await (await req(f+'plan',{version,pages:r.pages,template:general})).json()
  assert.equal(packets[0].total,2)
  const pdf=await req(f+'pdf',{version,plan,index:0})
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,5).toString(),'%PDF-')
})
