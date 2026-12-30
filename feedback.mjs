// Pure renderer. Never opens WeChat, sends a message, or stores a contact.
function label(value, field) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
      !value.trim() || value.trim().length > 100) {
    throw new Error('请核对' + field + '，须为非空单行文本。')
  }
  return value.trim()
}

// Sum decimal scores exactly as decimal strings, not repeated binary floats.
// Reject sums not representable with a practical precision for grading.
function addScores(values) {
  let precision = 0
  const scored = values.map(value => {
    const [whole, fraction = ''] = String(value).split('.')
    if (!/^\d+$/u.test(whole) || !/^\d{0,6}$/u.test(fraction)) {
      throw new Error('分值超出可用精度。')
    }
    precision = Math.max(precision, fraction.length)
    return [whole, fraction]
  })
  const sum = scored.reduce((n, [w, f]) => n + BigInt(w + f.padEnd(precision, '0')), 0n)
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('总分超出范围。')
  return Number(sum) / 10 ** precision
}

export function makeFeedback(page, { recipient, confirm } = {}) {
  if (!page || page.nameNeedsReview !== false) {
    throw new Error('请先核对并确认本页学生姓名。')
  }
  const student = label(page.name, '学生姓名')
  const target = label(recipient, '微信收件人')
  if (confirm !== true || page.recipientConflict === true ||
      (page.recipient != null && label(page.recipient, '已核对收件人') !== target)) {
    throw new Error('请先核对这位学生与微信收件人的对应关系。')
  }
  if (!Array.isArray(page.items) || !page.items.length) throw new Error('本页没有可核对的题目。')
  const ids = new Set()
  const notFull = []
  for (const item of page.items) {
    if (!item || !['correct', 'incorrect', 'partial'].includes(item.status)) {
      throw new Error('还有待批改或待复核的题目。')
    }
    const id = label(Number.isSafeInteger(item.id) ? String(item.id) : item.id, '题号')
    if (ids.has(id)) throw new Error('本页有重复题号，请先核对。')
    ids.add(id)
    const { points, maxPoints, status } = item
    if (!Number.isFinite(points) || !Number.isFinite(maxPoints) ||
        maxPoints <= 0 || points < 0 || points > maxPoints ||
        status !== (points === maxPoints ? 'correct' : points === 0 ? 'incorrect' : 'partial')) {
      throw new Error('题目分值或批改状态不一致，请先复核。')
    }
    if (points < maxPoints) notFull.push(id)
  }

  const total = addScores(page.items.map(i => i.points))
  const maxTotal = addScores(page.items.map(i => i.maxPoints))
  const details = notFull.length ? '未得满分的题号：' + notFull.join('、') + '。' : '本页所有题目均得满分。'
  const text = '您好，' + student + '这页试卷得分为 ' + total + '/' + maxTotal + '。' + details
  return { recipient: target, text, total, maxTotal, status: 'ready_for_manual_wechat' }
}
