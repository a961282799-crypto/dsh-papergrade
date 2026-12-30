// Offline comparison. No API key, network, live students, or per-token billing.
// Run node test/benchmark.mjs <path to the unpacked 0.4.0 source directory>.
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {summerKey,summer} from '../web/presets.mjs'
import * as current from '../grading.mjs'
import {createDocumentReader} from '../deepseek.mjs'

const base=process.argv[2]
if (!base) throw new Error('Pass the directory containing the previous version of grading.mjs')
const old=await import(pathToFileURL(resolve(base,'grading.mjs')))
const oldReader=(await import(pathToFileURL(resolve(base,'deepseek.mjs')))).createDocumentReader
const source=summerKey()
const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2fk8AAAAASUVORK5CYII='
const indices=Array.from({length:86},(_,i)=>i)
const samples=indices.map(page=>{
  const student=Math.floor(page/2)
  const rows=page%2?source.slice(68):source.slice(0,68)
  return {name:page%2?'':'虚构学生'+(student+1),number:'',first:page%2===0,pageNo:page%2+1,
    items:rows.map((k,i)=>({
      id:k.id,answer:(student+i)%7?k.key:(k.kind==='choice'?'C':'word'),question:'',state:'clear',
      x:(i%4+1)/5,y:Math.round((Math.floor(i/4)+1)*1000/19)/1000,
    }))}
})
function size(){return {calls:0,questionChars:0,promptChars:0,answerChars:0,textUnits:0}}
async function simulate(engine,reader,compact) {
  let stats=size()
  const job={auto:[],keys:engine.answerKey(source),progress:{done:0}}
  const read=async (task,data)=>{
    const p=samples[data.image]
    const answer=JSON.stringify(compact?{...p,items:p.items.map(r=>[r.id,r.state,r.answer,r.x,r.y])}:p)
    const ctx={
      attachments:{saveImage:async()=>({attachmentId:'simulated'})},
      llm:{
        listProviders:()=>[{id:'deepseek-account'}],
        listModels:async()=>[{id:'deepseek-flash',inputModalities:['text','image']}],
        prepareCall:async config=>({config,inputModalities:['text','image'],async *stream(request){
          const text=request.messages[0].content[0].text
          assert.ok(!text.includes('"key"') && !text.includes('"max"'))
          stats.calls++
          stats.questionChars+=text.length
          stats.promptChars+=request.system.length
          stats.answerChars+=answer.length
          // Heuristic used by this Harness build for text, not invoice tokens.
          stats.textUnits+=Math.ceil(text.length/4)+Math.ceil(request.system.length/4)+Math.ceil(answer.length/4)
          yield {type:'block-end',block:{type:'text',text:answer}}
          yield {type:'finish',reason:{kind:'stop'}}
        }})
      }
    }
    return reader(ctx)(task,{...data,image})
  }
  const process=async()=>{
    await engine.processPages(job,read,null,async (_,args)=>({image:args.page}),indices)
    const results=engine.buildPackets(job.auto,job.keys,job.auto,summer)
    assert.equal(results.length,43)
    assert.ok(results.every(r=>!r.issues.length && r.items.length===85))
    return {stats,results}
  }
  const first=await process()
  stats=size()
  job.keys[0].key='A'
  const amended=await process()
  return {first,amended}
}
const a=await simulate(old,oldReader,false)
const b=await simulate(current,createDocumentReader,true)
assert.deepEqual(b.first.results,a.first.results)
assert.deepEqual(b.amended.results,a.amended.results)
assert.notEqual(b.amended.results[0].total,b.first.results[0].total)
assert.equal(b.amended.stats.calls,0)
for(const key of ['first','amended']){
  const before=a[key].stats,after=b[key].stats
  console.log(key,{before,after})
  const chars=s=>s.questionChars+s.promptChars+s.answerChars
  console.log('text chars',chars(before),chars(after),'reduction',((1-chars(after)/chars(before))*100).toFixed(1)+'%')
}
console.log('All per-student packets (pages, marks, scores and feedback) match.')
