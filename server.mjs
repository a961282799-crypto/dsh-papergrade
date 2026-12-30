import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { meter, memo, scoreOnce } from './inference.mjs'
import { workflow, markStyle } from './workflow.mjs'
import { makeFeedback } from './feedback.mjs'
import { MAX_DEEPSEEK_PAGES, scanWithDeepSeek } from './recognition.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const engine = join(here, 'engine', 'worker.py')
const MAX_PDF = 100 * 1024 * 1024
const MAX_JSON = 8 * 1024 * 1024
const MAX_JOBS = 5
const TTL = 60 * 60_000
const MIME = {
  '/usage.mjs': ['usage.mjs','text/javascript; charset=utf-8'],
  '/marks.mjs': ['marks.mjs','text/javascript; charset=utf-8'],
  '/marks.css': ['marks.css','text/css; charset=utf-8'],
  '/pen.json': ['pen.json','application/json; charset=utf-8'],
  '/batch': ['batch.html','text/html; charset=utf-8'],
  '/batch.mjs':['batch.mjs','text/javascript; charset=utf-8'],
  '/presets.mjs':['presets.mjs','text/javascript; charset=utf-8'],
  '/batch.css':['batch.css','text/css; charset=utf-8'], '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] }
const fail = (code, message) => Object.assign(new Error(message), { code })

async function body(req, max) {
  if (Number(req.headers['content-length']) > max) throw fail(413, '文件或设置太大')
  const buffers = []
  let size = 0
  // Do not destroy the request socket on limit: let the client receive an HTTP error.
  for await (const bytes of req.iterator({ destroyOnReturn: false })) {
    if ((size += bytes.length) > max) { req.resume(); throw fail(413, '文件或设置太大') }
    buffers.push(bytes)
  }
  return Buffer.concat(buffers, size)
}
async function json(req) {
  if (String(req.headers['content-type']).split(';')[0].trim() !== 'application/json') throw fail(415, '需要 JSON')
  let parsed
  try { parsed = JSON.parse((await body(req, MAX_JSON)).toString('utf8')) } catch (e) {
    if (e.code) throw e
    throw fail(400, 'JSON 不正确')
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw fail(400, '参数不正确')
  return parsed
}

function makeWorker(python) {
  return (action, input) => new Promise((resolve, reject) => {
    const child = execFile(python, ['-B', engine, action], { timeout: 180_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, out) => {
      let parsed
      try { parsed = JSON.parse(out) } catch {}
      if (err) {
        if (err.code === 'ENOENT') return reject(fail(503, '未找到 Python。请按 README 配置 PAPERGRADE_PYTHON。'))
        if (err.killed) return reject(fail(422, '处理超时，请缩小批次。'))
        if (parsed?.error && /^[\p{Script=Han}\p{L}\p{N} .,!?：，。！、；（）()_-]{1,180}$/u.test(parsed.error))
          return reject(fail(422, parsed.error))
        return reject(fail(422, '无法处理 PDF 或版式，请检查依赖、页面或版式配置。'))
      }
      if (parsed?.error) return reject(fail(422, '无法处理 PDF 或版式，请检查配置。'))
      if (!parsed || typeof parsed !== 'object') return reject(fail(502, '阅卷组件没有返回有效结果'))
      resolve(parsed)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
  })
}

export async function startPaperGrade({ python = process.env.PAPERGRADE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), worker = makeWorker(python), port = 0, grader, recognizer, reader, frameAncestors = "'none'" } = {}) {
  let sample
  function demo() {
    // Generate from synthetic data. Never expose a PDF supplied by a local user.
    sample ??= new Promise((resolve, reject) => {
      execFile(python, ['-B', join(here, 'engine', 'make_fixtures.py'), '--stdout'],
        { encoding: 'buffer', timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, data) => err ? reject(fail(503, '无法生成示例，请检查 Python 和引擎依赖。')) : resolve(data))
    }).catch(err => { sample = undefined; throw err })
    return sample
  }
  const root = await mkdtemp(join(tmpdir(), 'papergrade-'))
  const token = randomBytes(32).toString('hex')
  const jobs = new Map()
  const pending = new Set()
  let host
  let closing = false
  const send = (res, code, type, data) => {
    res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) })
    res.end(data)
  }
  const reply = (res, code, value) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(value))
  const expire = async job => {
    if (job.busy || !jobs.delete(job.id)) return
    await rm(job.dir, { recursive: true, force: true })
  }
  const timer = setInterval(() => {
    for (const job of jobs.values()) if (Date.now() - job.touched > TTL) expire(job).catch(() => {})
  }, 60_000)
  timer.unref()
  let workers = 0
  const run = async (job, fn) => {
    if (job.busy || workers >= 2) throw fail(409, '正在处理其他操作，请稍后再试。')
    workers++
    job.busy = true
    try { return await fn() } finally { job.busy = false; job.touched = Date.now(); workers-- }
  }

  const batch = workflow({worker,reader,grader,run,json,body,reply,send,background(task) {
    pending.add(task)
    task.finally(()=>pending.delete(task)).catch(()=>{})
  }})
  const handler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors "+frameAncestors+"; form-action 'none'")
    try {
      if (closing) throw fail(503, '阅卷台正在关闭')
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) throw fail(403, '仅允许当前电脑上的阅卷台访问')
      const path = new URL(req.url, `http://${host}`).pathname
      if (req.method === 'GET' && path === '/favicon.ico') { res.writeHead(204); return res.end() }
      if (req.method === 'GET' && Object.hasOwn(MIME, path)) {
        const [file, type] = MIME[path]
        return send(res, 200, type, await readFile(join(here, 'web', file)))
      }
      const supplied = req.headers['x-papergrade-token']
      if (!/^\w{64}$/.test(supplied || '') || typeof supplied !== 'string' ||
          Buffer.byteLength(supplied) !== 64 || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) throw fail(401, '请从 Harness 重新打开阅卷台。')
      if (req.method === 'GET' && path === '/api/capabilities')
        return reply(res, 200, { auto: typeof reader === "function", deepseekRecognition: typeof recognizer === 'function', maxDeepSeekPages: MAX_DEEPSEEK_PAGES })
      if (req.method === 'GET' && path === '/api/example-layout')
        return send(res, 200, 'application/json; charset=utf-8', await readFile(join(here, 'engine', 'fixtures', 'layout.json')))
      if (req.method === 'GET' && path === '/api/example-pdf')
        return send(res, 200, 'application/pdf', await demo())
      if (req.method === 'POST' && path === '/api/jobs') {
        if (String(req.headers['content-type']).split(';')[0].trim() !== 'application/pdf') throw fail(415, '请选择 PDF')
        if (jobs.size >= MAX_JOBS) throw fail(429, '最多保留 5 份试卷，请先删除不用的试卷。')
        const data = await body(req, MAX_PDF)
        if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw fail(400, '不是有效的 PDF 文件')
        if (jobs.size >= MAX_JOBS) throw fail(429, '最多保留 5 份试卷，请先删除不用的试卷。')
        const id = randomBytes(16).toString('hex')
        const dir = join(root, id)
        const pdfPath = join(dir, 'source.pdf')
        const job = { id, dir, pdfPath, touched: Date.now(), pages: null, busy: true, revision: 0, exported: new Map() }
        jobs.set(id, job)
        try {
          if (workers >= 2) throw fail(409, '正在处理其他试卷，请稍后再试')
          await mkdir(dir)
          await writeFile(pdfPath, data, { flag: 'wx', mode: 0o600 })
          job.busy = false
          const meta = await run(job, () => worker('preview', { pdfPath, page: 0, outputPath: join(dir, 'page-0.png') }))
          if (!Number.isInteger(meta.pageCount) || meta.pageCount < 1 || meta.pageCount > 200)
            throw fail(400, '只接受 1 到 200 页的 PDF')
          job.pageCount = meta.pageCount
        } catch (err) { job.busy = false; await expire(job); throw err }
        return reply(res, 201, { id, pageCount: job.pageCount })
      }

      const match = /^\/api\/jobs\/([a-f0-9]{32})(?:\/(.*))?$/.exec(path)
      if (!match) throw fail(404, '找不到这个页面')
      const [, id, action = ''] = match
      const job = jobs.get(id)
      if (!job) throw fail(404, '试卷不存在或已过期，请重新导入 PDF')
      job.touched = Date.now()
      if (!action && req.method === 'DELETE') {
        if (job.busy) throw fail(409, '试卷正在处理中')
        await expire(job)
        return reply(res, 200, { deleted: true })
      }
      if (action.startsWith('flow/')) return await batch(req,res,job,action)
      const preview = /^preview\/(\d{1,3})$/.exec(action)
      if (preview && req.method === 'GET') {
        return await run(job, async () => {
          const page = Number(preview[1])
          if (page >= job.pageCount) throw fail(400, '页码超出范围')
          const outputPath = join(job.dir, `page-${page}.png`)
          let data
          try { data = await readFile(outputPath) } catch (e) {
            if (e.code !== 'ENOENT') throw e
            const meta = await worker('preview', { pdfPath: job.pdfPath, page, outputPath })
            job.pageCount = meta.pageCount
            data = await readFile(outputPath)
          }
          if (Number.isInteger(job.pageCount)) res.setHeader('X-PaperGrade-Pages', job.pageCount)
          return send(res, 200, 'image/png', data)
        })
      }
      if (action === 'scan' && req.method === 'POST') {
        const { layout, recognizer: mode = 'local', consent, includeName = false, refresh = false } = await json(req)
        if (!layout || typeof layout !== 'object' || !Array.isArray(layout.items) || !layout.items.length) throw fail(400, '请先框选答题区并填写答案键')
        if (mode !== 'local' && mode !== 'deepseek') throw fail(400, '请先选择识别方式')
        if (mode === 'deepseek') {
          if (consent !== true || typeof includeName !== 'boolean') throw fail(400, '请先确认允许向 DeepSeek 提交裁好的答题区域')
          if (typeof recognizer !== 'function') throw fail(503, '请从已配置 DeepSeek 的 Harness 中启动；或改选本机识别')
          if (job.pageCount > MAX_DEEPSEEK_PAGES) throw fail(400, `DeepSeek 试用每批最多 ${MAX_DEEPSEEK_PAGES} 页，请将 PDF 分成小批`)
        }
        return await run(job, async () => {
          if(mode==='deepseek' && refresh===true) job.sheetsMemo?.clear()
          const before=meter(job).calls
          const result = mode === 'deepseek'
            ? await scanWithDeepSeek({ pdfPath: job.pdfPath, layout, pageCount: job.pageCount, includeName, worker, recognize: (input,page) =>
                memo(job,'sheets',[page,input],report=>recognizer(input,report),
                  r=>Array.isArray(r?.rows) && r.rows.length===input.rows.length && r.rows.every(row=>row.state!=='unclear'),200) })
            : await worker('scan', { pdfPath: job.pdfPath, layout })
          if (!Array.isArray(result.pages) || !result.pages.length) throw fail(502, '阅卷组件没有识别到可检查的页面')
          if (result.recognition) result.recognition.requests = meter(job).calls - before
          job.pages = result.pages.map(page => ({ ...page, nameNeedsReview: true }))
          job.layout = layout
          job.revision++
          return reply(res, 200, { pages: job.pages, revision: job.revision, usage:meter(job), recognition: result.recognition ?? { mode: 'local', pagesFailed: 0 } })
        })
      }
      if (!job.pages) throw fail(409, '请先完成初次判卷')
      if (action === 'review' && req.method === 'PUT') {
        const input = await json(req)
        if (job.busy) throw fail(409, '正在处理，请稍后重试')
        if (input.revision != null && input.revision !== job.revision) throw fail(409, '记录已变化，请刷新复核结果')
        const page = job.pages.find(p => p.page === input.page)
        if (!page) throw fail(404, '找不到对应试卷页')
        const changed = structuredClone(page)
        if (input.name !== undefined) {
          if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(input.name)) throw fail(400, '请输入要确认的姓名')
          changed.name = input.name.trim()
          changed.nameNeedsReview = false
        }
        if (input.items !== undefined) {
          if (!Array.isArray(input.items)) throw fail(400, '复核项目格式不正确')
          const seen = new Set()
          for (const i of input.items) {
            const item = changed.items.find(x => x.id === i?.id)
            if (!item || seen.has(i.id)) throw fail(400, '题号不存在或重复')
            seen.add(i.id)
            if (!Number.isFinite(i.points) || i.points < 0 || i.points > item.maxPoints ||
                (i.status !== (i.points === item.maxPoints ? 'correct' : i.points === 0 ? 'incorrect' : 'partial'))) throw fail(400, '判定与分数不符：满分为正确，部分得分为部分正确，零分为错误')
            if (i.answer !== undefined && (typeof i.answer !== 'string' || i.answer.length > 160)) throw fail(400, '答案文本太长或不合法')
            Object.assign(item, { status: i.status, points: i.points, manuallyReviewed: true, reason: '人工复核' })
            if (i.answer !== undefined) item.answer = i.answer
          }
        }
        job.pages = job.pages.map(p => p === page ? changed : p)
        job.revision++
        return reply(res, 200, { pages: job.pages, revision: job.revision })
      }
      if (action === 'export' && req.method === 'POST') {
        const { page, markStyle: selected } = await json(req)
        const style = markStyle(selected)
        if (job.busy) throw fail(409, '试卷正在处理中')
        if (page !== undefined && (!Number.isInteger(page) || page < 0 || page >= job.pageCount)) throw fail(400, '不存在此页')
        const pages = page === undefined ? job.pages : job.pages.filter(p => p.page === page)
        if (!pages.length) throw fail(404, '找不到该页')
        if (pages.some(p => p.nameNeedsReview || p.items.some(i => i.status === 'review'))) throw fail(409, '请先确认所选试卷的姓名与待复核答案，再导出最终 PDF')
        const suffix = page === undefined ? 'all' : String(page)
        return await run(job, async () => {
          const outputPath = join(job.dir, `graded-${suffix}.pdf`)
          job.exported.delete(suffix)
          await worker('render', { pdfPath: job.pdfPath, outputPath, pages, markStyle: style })
          job.exported.set(suffix, job.revision)
          return reply(res, 200, { pdfUrl: `/api/jobs/${id}/pdf/${suffix}` })
        })
      }
      const pdf = /^pdf\/(all|\d{1,3})$/.exec(action)
      if (pdf && req.method === 'GET') {
        const suffix = pdf[1]
        if (job.exported.get(suffix) !== job.revision || job.busy) throw fail(409, '结果已更新，请重新导出')
        res.setHeader('Content-Disposition', `attachment; filename="graded-paper-${suffix}.pdf"`)
        return send(res, 200, 'application/pdf', await readFile(join(job.dir, `graded-${suffix}.pdf`)))
      }
      if (action === 'suggest' && req.method === 'POST') {
        const { page: pageNo, id: itemId, questionText, rubric, answerText = "", answerBox, confirm } = await json(req)
        if (confirm !== true) throw fail(400, '先检查并同意发送匿名作答文本与评分标准')
        const page = job.pages.find(candidate => candidate.page === pageNo)
        const item = page?.items.find(candidate => candidate.id === itemId)
        if (!item) throw fail(404, '该试卷页没有此题')
        if (item.status !== 'review') throw fail(409, '只给尚未复核的题生成建议')
        if (typeof grader !== 'function') throw fail(503, '未配置可用的 DeepSeek 判分模型。仍可人工复核。')
        for (const [txt, max, needed] of [[questionText, 2000, true], [rubric, 3000, true], [answerText, 4000, !answerBox]]) {
          if (typeof txt !== 'string' || (needed && !txt.trim()) || txt.length > max) throw fail(400, '请提供题干、评分标准和匿名作答区或文本')
        }
        if (answerBox !== undefined) {
          if (page.layoutMismatch) throw fail(400, '此页版式不吻合，请校准本页后再提交裁图，或输入匿名文字')
          const area = b => Array.isArray(b) && b.length === 4 && b.every(v => Number.isFinite(v) && v >= 0 && v <= 1) && b[0] < b[2] && b[1] < b[3]
          const chosenLayout = job.layout?.overrides?.[String(pageNo)] ?? job.layout
          const nameBox = chosenLayout?.nameBox
          if (!area(nameBox) || !area(answerBox) || (answerBox[2]-answerBox[0])*(answerBox[3]-answerBox[1]) > 0.30)
            throw fail(400, '请先标记姓名区，并选择仅含本题答案的小区域')
          if (Math.max(nameBox[0], answerBox[0]) < Math.min(nameBox[2], answerBox[2]) && Math.max(nameBox[1], answerBox[1]) < Math.min(nameBox[3], answerBox[3]))
            throw fail(400, '答题区域碰到了姓名区，请缩小范围')
        }
        if (page.name && page.name.length >= 2 && [questionText, rubric, answerText].some(txt => txt.includes(page.name)))
          throw fail(400, '文本中可能含本页学生姓名，请先删除再提交')
        return await run(job, async () => {
          let suggestion
          let imageDataUrl
          if (answerBox !== undefined) {
            const nameBox = (job.layout?.overrides?.[String(pageNo)] ?? job.layout).nameBox
            const crop = await worker('crop', { pdfPath: job.pdfPath, page: pageNo, box: answerBox, maskBoxes: [nameBox] })
            imageDataUrl = crop.dataUrl
            if (typeof imageDataUrl !== 'string' || !/^data:image\/(?:jpeg|png);base64,/.test(imageDataUrl) || imageDataUrl.length > 3 * 1024 * 1024)
              throw fail(422, '选中区域无法读取或太大')
          }
          try { suggestion = await scoreOnce(job,grader,item.id,{ questionText: questionText.trim(), rubric: rubric.trim(), answerText: answerText.trim(), imageDataUrl, maxPoints: item.maxPoints }) }
          catch { throw fail(502, 'DeepSeek 未返回可核对的评分建议，请检查模型配置或改用人工复核。') }
          if (!suggestion || (suggestion.points !== null && (!Number.isFinite(suggestion.points) || suggestion.points < 0 || suggestion.points > item.maxPoints)) || typeof suggestion.reason !== 'string')
            throw fail(502, 'DeepSeek 建议格式无效，未写入分数')
          // Model output is returned as plain text only. The grade remains untouched.
          res.setHeader('X-PaperGrade-Usage',JSON.stringify(meter(job)))
          return reply(res, 200, { points: suggestion.points, reason: suggestion.reason.slice(0, 700) })
        })
      }
      if (action === 'feedback' && req.method === 'POST') {
        const { page, recipient, confirm } = await json(req)
        if (job.busy) throw fail(409, '正在处理，请稍后重试')
        try { return reply(res, 200, makeFeedback(job.pages.find(p => p.page === page), { recipient, confirm })) }
        catch (e) { throw fail(409, e.message) }
      }
      throw fail(404, '找不到这个操作')
    } catch (err) {
      if (!res.headersSent) reply(res, Number.isInteger(err.code) ? err.code : 500, { error: Number.isInteger(err.code) ? err.message : '读取失败。请确认已安装插件全部文件。' })
      else res.end()
    }
  }

  const server = createServer((req, res) => {
    const active = handler(req, res)
    pending.add(active)
    active.finally(() => pending.delete(active)).catch(() => {})
  })
  server.requestTimeout = 190_000
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
  } catch (e) {
    clearInterval(timer)
    await rm(root, { recursive: true, force: true })
    throw e
  }
  host = `127.0.0.1:${server.address().port}`
  let closed
  return {
    url: `http://${host}/batch#${token}`,
    close() {
      if (closed) return closed
      closing = true
      for (const job of jobs.values()) job.cancel = true
      clearInterval(timer)
      closed = new Promise(resolve => server.close(resolve)).then(async () => {
        await Promise.allSettled(pending)
        await rm(root, { recursive: true, force: true })
      })
      server.closeAllConnections()
      return closed
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await startPaperGrade()
  console.log(`阅卷台只在本机开放：${app.url}`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await app.close(); process.exit(0) })
}
