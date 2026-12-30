import test from 'node:test'
import assert from 'node:assert/strict'
import { scanWithDeepSeek } from '../recognition.mjs'
const img = 'data:image/png;base64,AAAA'
const layout = { items: [
  {id:'1',key:'A'}, {id:'2',key:'B'}, {id:'5',type:'manual',answerBox:[.1,.5,.4,.6]},
]}
function sheet({nameIncluded=false,layoutMismatch=false}={}) {
  return { nameIncluded, layoutMismatch, dataUrl: layoutMismatch ? null : img, rows: [
    {ref:'Q1',id:'1',type:'choice',options:['A','B'],hasImage:!layoutMismatch,mark:[.5,.1],maxPoints:2},
    {ref:'Q2',id:'2',type:'choice',options:['A','B'],hasImage:!layoutMismatch,mark:[.5,.2],maxPoints:2},
    {ref:'Q3',id:'5',type:'manual',options:[],hasImage:!layoutMismatch,mark:[.5,.5],maxPoints:3},
  ]}
}
const normal = {name:'演示甲',rows:[
  {ref:'Q1',state:'single',answer:'A'}, {ref:'Q2',state:'multiple',answer:null}, {ref:'Q3',state:'text',answer:'只转写，不用给分'},
]}
test('routes cropped regions only, uses local answer key, keeps suggested identity and text unapproved', async () => {
  let called=false
  const r=await scanWithDeepSeek({pdfPath:'never/model.pdf',layout,pageCount:1,includeName:true,
    worker:async (action, args)=>{assert.equal(action,'recognitionSheet');assert.equal(args.includeName,true);return sheet({nameIncluded:true})},
    recognize:async req=>{
      called=true
      assert.deepEqual(Object.keys(req).sort(), ['imageDataUrl','includeName','rows'])
      assert.deepEqual(req.rows[0], {ref:'Q1',type:'choice',options:['A','B']})
      assert.equal(req.includeName,true)
      return normal
    }})
  assert.ok(called)
  const p=r.pages[0]
  assert.equal(p.name,'演示甲')
  assert.equal(p.nameNeedsReview,true)
  assert.equal(p.items[0].status,'correct')
  assert.equal(p.items[0].points,2)
  assert.equal(p.items[1].status,'review')
  assert.equal(p.items[2].transcript,'只转写，不用给分')
  assert.equal(p.items[2].points,null)
})
test('review queue on provider failures/geometry; no name or file silently sent', async () => {
  let calls=0
  const r=await scanWithDeepSeek({pdfPath:'x',layout,pageCount:3,includeName:false,
    worker:async (_,a)=>sheet({layoutMismatch:a.page===2}),
    recognize:async input=>{assert.equal(input.includeName,false);if(++calls===1)throw new Error('do not expose sensitive provider error');return normal}})
  assert.equal(r.recognition.pagesFailed,1)
  assert.equal(r.recognition.pagesNeedCalibration,1)
  assert.equal(calls,2)
  assert.equal(r.pages[0].items[0].status,'review')
  assert.equal(r.pages[1].name,null)
  assert.equal(r.pages[2].items[0].status,'review')
  assert.doesNotMatch(JSON.stringify(r), /expose sensitive/)
})
test('all preparations happen before sending; prevent unexpected name/oversize/bad rows', async () => {
  let calls=0
  const recognize=async ()=>{++calls;return {rows:[]}}
  await assert.rejects(scanWithDeepSeek({pdfPath:'x',layout,pageCount:2,includeName:false,
    worker:async (_,a)=>sheet({nameIncluded:a.page>0}),recognize}),/姓名/)
  await assert.rejects(scanWithDeepSeek({pdfPath:'x',layout,pageCount:1,includeName:false,
    worker:async ()=>({...sheet(),dataUrl:'http://not-an-image'}),recognize}),/拼图/)
  assert.equal(calls,0)
  const r=await scanWithDeepSeek({pdfPath:'x',layout,pageCount:1,includeName:false,worker:async()=>sheet(),recognize})
  assert.equal(r.recognition.pagesFailed,1)
  assert.ok(r.pages[0].items.every(i=>i.status==='review'))
})
