export const MAX_DEEPSEEK_PAGES = 200
const MAX_SHEET_CHARS = 3 * 1024 * 1024
const validImage = source => typeof source === 'string' && source.length <= MAX_SHEET_CHARS &&
  /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(source)
const reasons = {
  blank: 'DeepSeek 未识别到明确作答，请核对原卷',
  multiple: 'DeepSeek 识别到多选或涂改，请核对原卷',
  unclear: 'DeepSeek 无法确认作答，请核对原卷',
  text: 'DeepSeek 已转写，请对照原卷核对并判分',
}

export async function scanWithDeepSeek({ pdfPath, layout, pageCount, includeName, worker, recognize }) {
  const pages = []
  let failed = 0, needCalibration = 0, requests = 0
  for(let start=0; start<pageCount; start+=4) {
    const jobs = []
    // Keep at most four rendered sheets resident.
    for (let page = start; page < Math.min(start+4,pageCount); page++) {
      const sheet = await worker('recognitionSheet', { pdfPath, page, layout, includeName })
      if (!Array.isArray(sheet.rows) || !sheet.rows.length) throw new Error('阅卷引擎没有生成题目区域')
      if (sheet.dataUrl != null && !validImage(sheet.dataUrl)) throw new Error('答题区拼图格式无效或太大')
      if (!includeName && sheet.nameIncluded) throw new Error('姓名区未授权，已阻止上传')
      jobs.push({ page, sheet })
    }
    let next = 0

    async function consume() {
      while (next < jobs.length) {
        const { page, sheet } = jobs[next++]
        const effective = layout.overrides?.[String(page)] ?? layout
        const rules = new Map(effective.items.map(i => [i.id, i]))
        const sentRows = sheet.rows.filter(row => row.hasImage === true)
        const includeNameForPage = includeName === true && sheet.nameIncluded === true
        let response
        let pageError = false
        if (sheet.layoutMismatch) needCalibration++
        if (!sheet.layoutMismatch && sheet.dataUrl != null && (includeNameForPage || sentRows.length)) {
          requests++
          try {
            response = await recognize({
              imageDataUrl: sheet.dataUrl,
              includeName: includeNameForPage,
              rows: sentRows.map(({ ref, options, type }) => ({ ref, options, type })),
            },page)
            if (!response || !Array.isArray(response.rows)) throw new Error('无识别结果')
            const refs = new Set(response.rows.map(r => r?.ref))
            if (refs.size !== sentRows.length || response.rows.length !== sentRows.length ||
                sentRows.some(r => !refs.has(r.ref))) throw new Error('缺失、重复或未知题号')
          } catch {
            pageError = true
            failed++
            response = undefined
          }
        }
        const byRef = new Map(response?.rows.map(row => [row.ref, row]) ?? [])
        // Names are always suggested and never automatically confirmed.
        const candidate = includeNameForPage && typeof response?.name === 'string' ? response.name.trim() : null
        const name = /^[\p{L}][\p{L}\p{M} .·'’-]{0,59}$/u.test(candidate || '') ? candidate : null
        const items = sheet.rows.map(row => {
          const rule = rules.get(row.id)
          const value = byRef.get(row.ref)
          const result = {
            id: row.id, mark: row.mark, maxPoints: row.maxPoints,
            status: 'review', answer: null, points: null,
            reason: sheet.layoutMismatch ? '版式疑似错位，未上传，请重新标定' :
              pageError ? 'DeepSeek 未完成识别，本页请人工核对' :
              !row.hasImage ? '此题未标答题区，未上传' : (reasons[value?.state] ?? '模型没有可靠的作答结果'),
          }
          if (Array.isArray(rule?.answerBox)) result.answerBox = rule.answerBox
          if (!row.hasImage || !value || !rule) return result
          if (row.type === 'choice' && value.state === 'single' &&
            typeof value.answer === 'string' && row.options.includes(value.answer) &&
            row.options.includes(rule.key)) {
            const correct = value.answer === rule.key
            Object.assign(result, { status: correct ? 'correct' : 'incorrect', answer: value.answer,
              points: correct ? row.maxPoints : 0,
              reason: 'DeepSeek 识别选项，按答案键计分；请抽查' })
          }
          if (row.type === 'manual' && value.state === 'text' &&
            typeof value.answer === 'string' && value.answer.trim() && value.answer.length <= 4000) {
            result.transcript = value.answer.trim()
          }
          return result
        })
        pages[page] = { page, name, nameNeedsReview: true, layoutMismatch: !!sheet.layoutMismatch, items,
          nameNote: !includeName ? '未允许发送姓名区，请手填' : name ? 'DeepSeek 识别候选，请核对' : '未得到可靠姓名，请手填' }
      }
    }
    // Only two concurrent paid requests, never silently retry or fall back to another engine.
    await Promise.all([consume(), consume()])
  }
  return { pages, recognition: { mode: 'deepseek', pagesFailed: failed, pagesNeedCalibration: needCalibration, requests } }
}
