import test from 'node:test'
import assert from 'node:assert/strict'
import {questionIndex,unpack} from '../wire.mjs'
import {createDocumentReader,createDeepSeekRecognizer} from '../deepseek.mjs'
import {answerKey,processPages,readKey} from '../grading.mjs'
import {meter, measured, scoreOnce} from '../inference.mjs'
import {summerKey} from '../web/presets.mjs'
import {startPaperGrade} from '../server.mjs'
import {writeFile} from 'node:fs/promises'

test('the compressed index is lossless for ranges, subquestions, gaps, and literal leading zeros',()=>{
  assert.deepEqual(questionIndex(summerKey()).questions,[['choice',1,55],['exact',56,85]])
  const ids=['1','3','4','05','6','7','9(1)','A','10','11','12','13']
  const questions=ids.map((id,i)=>({id,kind:i<9?'exact':'subjective',key:'secret'}))
  const compact=questionIndex(questions)
  assert.deepEqual(compact.questions,[['exact',1],['exact',3,4],['exact','05'],['exact',6,7],['exact','9(1)'],['exact','A'],['exact',10],['subjective',11,13]])
  assert.ok(!JSON.stringify(compact).includes('secret'))
})

const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2fk8AAAAASUVORK5CYII='
function fixture(data) {
  const calls=[]
  const ctx={llm:{
    listProviders:()=>[{id:'deepseek-account'}],
    listModels:async()=>[{id:'deepseek-flash',inputModalities:['text','image']}],
    prepareCall:async config=>({config,inputModalities:['text','image'],async *stream(input){
      calls.push(input)
      yield {type:'usage',usage:{inputTokens:10,outputTokens:1}}
      yield {type:'block-end',block:{type:'text',text:JSON.stringify(data)}}
      yield {type:'usage',usage:{inputTokens:10,outputTokens:25,cacheReadTokens:5,totalTokens:40}}
      yield {type:'finish',reason:{kind:'stop'}}
    }})
  },attachments:{saveImage:async()=>({attachmentId:'fixture'})}}
  return {ctx,calls}
}
test('compact OCR rows and host token counts preserve nulls, uncertainty and cached input',async()=>{
  const {ctx,calls}=fixture({name:'测试',number:'003',first:true,pageNo:1,items:[
    ['1','clear','B',.16,.83],['2','blank','',.21,.19],['3','unclear','?',null,.22,'问题']]})
  const job={}
  const data=await measured(job,report=>createDocumentReader(ctx)('page',{image,questions:summerKey(),recipient:'private'},report))
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text),{questions:[['choice',1,55],['exact',56,85]]})
  assert.equal(data.number,'003')
  assert.equal(data.items[1].state,'blank')
  assert.equal(data.items[2].x,null)
  assert.equal(data.items[2].question,'问题')
  assert.deepEqual([job.usage.total,job.usage.input,job.usage.output,job.usage.cacheRead],[40,15,25,5])
  await measured(job,async()=>null)
  assert.equal(job.usage.reported,1)
  assert.equal(job.usage.calls,2)
  assert.equal(job.usage.total,40)
  assert.throws(()=>unpack('page',{items:[['1','clear','A']]}))
  assert.deepEqual(unpack('key',{items:[['2','exact','3.5',null]]}).items[0],{id:'2',kind:'exact',key:'3.5',max:null})
})

test('manual compact replies use original strict state and reference validation',async()=>{
  const input={imageDataUrl:image,includeName:false,rows:[{ref:'Q1',type:'choice',options:['A','B']}]}
  const recognizer=row=>createDeepSeekRecognizer(fixture({name:null,rows:[row]}).ctx)(input)
  assert.deepEqual((await recognizer(['Q1','single','B'])).rows[0],{ref:'Q1',state:'single',answer:'B'})
  for(const row of [['Q1','single','C'],['Q2','single','A'],['Q1','blank','A'],['Q1','single','A','test']])await assert.rejects(recognizer(row))
})

test('regrade reuses the original transcript, conditions on item type and invalidates the exact affected scores',async()=>{
  const keys=answerKey([{id:'1',kind:'choice',key:'A',max:2},{id:'2',kind:'subjective',key:'评分规则',max:4}])
  const job={keys,auto:[],progress:{done:0}}
  let renders=0,reads=0,grades=0
  const run=()=>processPages(job,async()=>{reads++;return {name:'示例',items:[
    {id:'1',state:'clear',answer:'A',x:.1,y:.1},{id:'2',state:'clear',question:'题干',answer:'解答',x:.4,y:.2}]}},
    async()=>{grades++;return {points:1,reason:'部分分'}},async()=>{renders++;return{image}},[0])
  await run()
  assert.equal(job.auto[0].items[0].points,2)
  job.keys[0].key='B'
  await run()
  assert.equal(job.auto[0].items[0].points,0)
  assert.deepEqual([renders,reads,grades],[1,1,1])
  job.keys[1].key='修订后的规则'
  await run()
  job.keys[1].max=3
  await run()
  assert.deepEqual([renders,reads,grades],[1,1,3])
  job.keys[0].kind='exact'
  await run()
  assert.deepEqual([renders,reads,grades],[2,2,3])
  assert.equal(meter(job).pagesReused,3)
  assert.equal(meter(job).gradesReused,2)
})

test('job-local cache merges identical in-flight scoring only, rejects errors and abstentions',async()=>{
  const input={questionText:'题',rubric:'规则',answerText:'答案',maxPoints:5}
  let n=0
  const grader=async()=>{n++;return {points:5,reason:'正确'}}
  const job={}
  await Promise.all([1,2,3].map(()=>scoreOnce(job,grader,'1',input)))
  assert.equal(n,1)
  await scoreOnce(job,grader,'2',input)
  await scoreOnce(job,grader,'1',{...input,answerText:'不同答案'})
  await scoreOnce({},grader,'1',input)
  assert.equal(n,4)
  await assert.rejects(scoreOnce(job,async()=>{throw Error('bad')},'3',input))
  await scoreOnce(job,async()=>({points:null,reason:'不确定'}),'3',input)
  await scoreOnce(job,grader,'3',input)
  assert.equal(n,5)
})

test('pen selection flows into per-student files including simulated WeChat, no model call on switch',async t=>{
  const renders=[]
  let reads=0,sent=''
  const app=await startPaperGrade({
    reader:async()=>{reads++;return {name:'测试学生',items:[{id:'1',state:'clear',answer:'A',x:.45,y:.23}]}},
    worker:async(op,v)=>{
      if(op==='preview')return {pageCount:1}
      if(op==='pageImage')return {image}
      if(op==='render'){
        renders.push(v.markStyle)
        await writeFile(v.outputPath,'DOC-'+v.markStyle)
        return {pageCount:1}
      }
      if(op==='wechat'){
        if(v.send)sent=v.file
        return {title:'测试学生家长',status:'submitted'}
      }
      throw Error(op)
    }
  })
  t.after(()=>app.close())
  const u=new URL(app.url)
  const req=(path,data)=>fetch(u.origin+path,{method:data?'POST':'GET',headers:{'x-papergrade-token':u.hash.slice(1),'content-type':Buffer.isBuffer(data)?'application/pdf':'application/json'},body:Buffer.isBuffer(data)?data:JSON.stringify(data)})
  const {id}=await (await req('/api/jobs',Buffer.from('%PDF-demo'))).json()
  const f=(path,data)=>req('/api/jobs/'+id+'/flow/'+path,data)
  const start=async refresh=>{
    const init=await (await f('start',{keys:[{id:'1',kind:'choice',key:'A',max:2}],consent:true,refresh})).json()
    let result
    do{result=await(await f('status')).json()}while(!result.progress.finished)
    assert.equal(result.version,init.version)
    return result
  }
  await start(false)
  await start(false)
  assert.equal(reads,1)
  const r=await start(true)
  assert.equal(reads,2)
  const {plan}=await(await f('plan',{version:r.version,pages:r.pages,template:'{姓名}'})).json()
  const payload={version:r.version,plan,index:0}
  for(const markStyle of ['classic','handwritten','classic']){
    assert.equal(await(await f('pdf',{...payload,markStyle})).text(),'DOC-'+markStyle)
  }
  assert.equal((await f('pdf',{...payload,markStyle:'invalid'})).status,422)
  await f('lookup',{...payload,confirm:true})
  const result=await(await f('send',{...payload,markStyle:'handwritten',confirm:true,selected:[{index:0,title:'测试学生家长'}]})).json()
  assert.equal(result.packets[0].status,'submitted')
  assert.match(sent,/handwritten\.pdf$/)
  assert.deepEqual(renders,['classic','handwritten'])
  assert.equal(reads,2)
})

test('local Word answers are all-or-nothing, while a mixed or invalid file keeps the original model path',async()=>{
  const table=[['01','选择题','AC','1.5'],['02','主观题','过程两分，结论两分','4']]
  let calls=0
  const parse=doc=>readKey('a.docx',async()=>({text:'文档',images:[],...doc}),async()=>{
    calls++
    return {items:[{id:'1',key:'C',kind:'choice',max:1}]}
  })
  const local=await parse({table})
  assert.equal(calls,0)
  assert.deepEqual(local[0],{id:'01',kind:'choice',key:'AC',max:1.5})
  assert.equal(local[1].key,'过程两分，结论两分')
  await parse({table:[table[0],table[0]]})
  await parse({table:[['1','无法辨认','A','1']]})
  await parse({table,images:['one']})
  assert.equal(calls,4)
})
