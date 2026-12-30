import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startPaperGrade } from '../server.mjs'

test('local token guard, actual PDF scan, manual review, model suggestion and final export', async (t) => {
  let modelCalls = 0
  const app = await startPaperGrade({ grader: async ({ questionText, rubric, answerText, imageDataUrl, maxPoints }) => {
    modelCalls++
    assert.equal(questionText, '写出计算过程')
    assert.equal(rubric, '列式一分，结果一分')
    if (imageDataUrl) { assert.match(imageDataUrl, /^data:image\/(png|jpeg);base64,/); assert.equal(answerText, '') }
    else assert.equal(answerText, '1 + 1 = 2')
    assert.equal(maxPoints, 2)
    return { points: 1, reason: '模拟评分建议' }
  }})
  t.after(() => app.close())
  const url = new URL(app.url)
  const token = url.hash.slice(1)
  const origin = url.origin
  async function call(path, method = 'GET', data, opts = {}) {
    const auth = opts.auth === false ? {} : { 'x-papergrade-token': token }
    const content = data === undefined ? {} : { 'content-type': Buffer.isBuffer(data) ? 'application/pdf' : 'application/json' }
    return fetch(origin + path, { method, headers: { ...auth, ...content, ...opts.headers },
      body: data === undefined || Buffer.isBuffer(data) ? data : JSON.stringify(data) })
  }

  assert.equal((await call('/api/example-layout', 'GET', undefined, { auth: false })).status, 401)
  assert.equal((await call('/api/example-layout', 'GET', undefined, { headers: { Origin: 'https://example.com' } })).status, 403)
  assert.equal((await call('/api/jobs', 'POST', Buffer.from('hello'))).status, 400)
  const source = await readFile(new URL('../engine/fixtures/sample.pdf', import.meta.url))
  const created = await call('/api/jobs', 'POST', source)
  assert.equal(created.status, 201, await created.clone().text())
  const { id, pageCount } = await created.json()
  assert.equal(pageCount, 3)
  const p = '/api/jobs/' + id
  const png = await call(p+'/preview/1')
  assert.equal(png.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await png.arrayBuffer()).subarray(1,4).toString(), 'PNG')
  const layout = await (await call('/api/example-layout')).json()
  const scan = await call(p+'/scan', 'POST', {layout})
  assert.equal(scan.status, 200, await scan.clone().text())
  const {pages} = await scan.json()
  assert.equal(pages.length, 3)
  assert.equal(pages[0].items[0].status, 'correct')
  assert.ok(pages.some(page => page.items.some(i => i.status === 'review')))
  assert.ok(pages.every(page => page.nameNeedsReview))
  assert.equal((await call(p+'/feedback','POST',{page:0,recipient:'测试收件人',confirm:true})).status,409)
  assert.equal((await call(p+'/export','POST',{})).status,409)
  const choice = pages[0].items.find(i=>i.id==='5')
  assert.equal(choice.status,'review')
  assert.equal(choice.points,null)
  const req = {page:0,id:'5',questionText:'写出计算过程',rubric:'列式一分，结果一分',answerText:'1 + 1 = 2'}
  assert.equal((await call(p+'/suggest','POST',req)).status,400)
  assert.equal(modelCalls,0)
  assert.deepEqual(await (await call(p+'/suggest','POST',{...req,confirm:true})).json(),{points:1,reason:'模拟评分建议'})
  assert.equal(modelCalls,1)
  assert.equal((await call(p+'/suggest','POST',{...req,confirm:true,answerBox:layout.nameBox,answerText:''})).status,400)
  assert.equal(modelCalls,1)
  const answerBox=layout.items.find(i=>i.id==='5').answerBox
  assert.deepEqual(await (await call(p+'/suggest','POST',{...req,confirm:true,answerBox,answerText:''})).json(),{points:1,reason:'模拟评分建议'})
  assert.equal(modelCalls,2)
  assert.equal((await call(p+'/export','POST',{})).status,409)
  for (const page of pages) {
    const input = {page:page.page,name:'测试考生 '+page.page,items:page.items.filter(i=>i.status==='review').map(i=>({id:i.id,status:'partial',points:i.maxPoints/2}))}
    const update = await call(p+'/review','PUT',input)
    assert.equal(update.status,200,await update.clone().text())
  }
  const exp = await call(p+'/export','POST',{})
  assert.equal(exp.status,200,await exp.clone().text())
  const {pdfUrl} = await exp.json()
  const graded = Buffer.from(await (await call(pdfUrl)).arrayBuffer())
  assert.equal(graded.subarray(0,5).toString(),'%PDF-')
  assert.notDeepEqual(graded, source)
  const f = await call(p+'/feedback','POST',{page:0,recipient:'测试收件人',confirm:true})
  assert.equal(f.status,200,await f.clone().text())
  assert.equal((await f.json()).status,'ready_for_manual_wechat')
  const single = await call(p+'/export','POST',{page:0})
  assert.equal(single.status,200)
  assert.match((await single.json()).pdfUrl,/\/pdf\/0$/)
  assert.equal((await call(p,'DELETE')).status,200)
  assert.equal((await call(pdfUrl)).status,404)
})

test('DeepSeek mode only submits explicitly consented crops and scores with locally held key', async (t) => {
  let calls = 0
  let includeNameCount = 0
  const app = await startPaperGrade({ recognizer: async input => {
    ++calls
    includeNameCount += Number(input.includeName)
    assert.match(input.imageDataUrl, /^data:image\/(png|jpeg);base64,/)
    assert.ok(input.rows.every(row => !('key' in row)))
    return {name: input.includeName ? '虚构甲' : null, rows: input.rows.map(row =>
      row.type === 'manual'
        ? {ref:row.ref,state:'text',answer:'示例手写转写'}
        : {ref:row.ref,state:'single',answer:row.ref==='Q1'?'C':'A'})}
  }})
  t.after(() => app.close())
  const u = new URL(app.url)
  async function req(path, data) {
    const headers = { 'x-papergrade-token': u.hash.slice(1) }
    if (data !== undefined) headers['content-type'] = Buffer.isBuffer(data) ? 'application/pdf' : 'application/json'
    return fetch(u.origin+path, {method:data===undefined?'GET':'POST',headers,
      body: data===undefined||Buffer.isBuffer(data)?data:JSON.stringify(data)})
  }
  assert.equal((await (await req('/api/capabilities')).json()).deepseekRecognition,true)
  const source = await readFile(new URL('../engine/fixtures/sample.pdf', import.meta.url))
  const {id} = await (await req('/api/jobs',source)).json()
  const layout = await (await req('/api/example-layout')).json()
  const path = '/api/jobs/'+id+'/scan'
  const deny = await req(path,{layout,recognizer:'deepseek',includeName:true})
  assert.equal(deny.status,400)
  assert.equal(calls,0)
  const anonymous = await req(path,{layout,recognizer:'deepseek',consent:true,includeName:false})
  assert.equal(anonymous.status,200,await anonymous.clone().text())
  const a = await anonymous.json()
  assert.equal(a.recognition.mode,'deepseek')
  assert.equal(a.recognition.pagesFailed,0)
  assert.equal(calls,3)
  assert.equal(includeNameCount,0)
  assert.ok(a.pages.every(p => p.name === null))
  assert.equal(a.pages[0].items[0].status,'correct')
  assert.equal(a.pages[0].items[1].status,'incorrect')
  assert.equal(a.pages[0].items[4].transcript,'示例手写转写')
  const named = await req(path,{layout,recognizer:'deepseek',consent:true,includeName:true})
  assert.equal(named.status,200,await named.clone().text())
  assert.equal(calls,6)
  assert.equal(includeNameCount,3)
  assert.ok((await named.json()).pages.every(p => p.name === '虚构甲' && p.nameNeedsReview))
})
