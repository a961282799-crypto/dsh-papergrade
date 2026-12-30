// Work stays in a single in-memory job and expires with the source document.
// Each call reports at most one final (cumulative) usage record.
import { createHash } from 'node:crypto'

export function meter(job) {
  return job.usage ??= {
    calls: 0, reported: 0, input: 0, output: 0, total: 0, cacheRead: 0,
    pagesReused: 0, gradesReused: 0, keysReused: 0, sheetsReused: 0,
  }
}
const count = n => Number.isSafeInteger(n) && n >= 0
export async function measured(job, request) {
  const totals = meter(job)
  totals.calls++
  let last
  try {
    return await request(usage => { last = usage })
  } finally {
    if (count(last?.inputTokens) && count(last?.outputTokens)) {
      const read = count(last.cacheReadTokens) ? last.cacheReadTokens : 0
      const write = count(last.cacheWriteTokens) ? last.cacheWriteTokens : 0
      const all = count(last.totalTokens) ? last.totalTokens : last.inputTokens + last.outputTokens + read + write
      if (all >= last.outputTokens && all > 0) {
        totals.reported++
        totals.input += all - last.outputTokens
        totals.output += last.outputTokens
        totals.cacheRead += read
        totals.total += all
      }
    }
  }
}

// Exact equality only, never fuzzy matching. Do not retain source images in
// memory as cache keys. A failed or abstained call is eligible for a new try.
export function memo(job, category, parts, request, acceptable, limit=1024) {
  const cache = job[category+'Memo'] ??= new Map()
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const hit = cache.get(key)
  if (hit) {
    meter(job)[category+'Reused']++
    return hit
  }
  const result = measured(job, request)
  if (cache.size >= limit) cache.delete(cache.keys().next().value)
  cache.set(key, result)
  const discard = () => { if (cache.get(key)===result) cache.delete(key) }
  result.then(value => { if (!acceptable(value)) discard() }, discard)
  return result
}

export function scoreOnce(job, grader, id, input) {
  return memo(job,'grades',[id,input],report=>grader(input,report),r=>
    Number.isFinite(r?.points) && r.points>=0 && r.points<=input.maxPoints &&
    Math.abs(r.points*100-Math.round(r.points*100)) < 1e-7 &&
    typeof r.reason==='string' && !!r.reason.trim() && r.reason.length<=480)
}
