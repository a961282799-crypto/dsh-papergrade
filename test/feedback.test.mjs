import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeFeedback } from '../feedback.mjs'

const reviewed = { name: '小雨同学', nameNeedsReview: false, items: [
  { id: '1', status: 'correct', points: 1, maxPoints: 1 },
  { id: '2', status: 'partial', points: 0.5, maxPoints: 2 }
] }
const consent = { recipient: '  测试监护人  ', confirm: true }

test('renders confirmed per-page totals and factual partial credit without contacting anyone', () => {
  const original = structuredClone(reviewed)
  const r = makeFeedback(reviewed, consent)
  assert.deepEqual(r, { total: 1.5, maxTotal: 3, recipient: '测试监护人',
    status: 'ready_for_manual_wechat', text: '您好，小雨同学这页试卷得分为 1.5/3。未得满分的题号：2。' })
  assert.deepEqual(reviewed, original)
})
test('does not leak binary rounding into a perfect score', () => {
  const items = [0.1,0.2].map((v,i) => ({ id: i+1, status: 'correct', points: v, maxPoints: v }))
  const r = makeFeedback({ ...reviewed, items }, consent)
  assert.equal(r.total, 0.3)
  assert.match(r.text, /0\.3\/0\.3。.*满分/u)
})
test('rejects missing or unconfirmed identity; recipient must be explicit, confirmed and conflict-free', () => {
  for (const patch of [{name: null},{name: ' '},{name:'甲\n乙'},{nameNeedsReview:true},{nameNeedsReview:undefined},
    {recipientConflict:true},{recipient:'其他家长'}]) {
    assert.throws(() => makeFeedback({ ...reviewed, ...patch }, consent))
  }
  for (const options of [undefined,{}, {recipient:'家长'}, {recipient:'\u200b',confirm:true},
    {recipient:' ',confirm:true}, {recipient:'家长',confirm:'true'}, {recipient:'家长',confirm:false}]) {
    assert.throws(() => makeFeedback(reviewed, options))
  }
})
test('rejects unresolved, duplicate or impossible grades', () => {
  const a = reviewed.items[0]
  for (const patch of [{status:'review'},{id:''},{maxPoints:0},{points:null},{points:'1'},
    {points:NaN},{points:Infinity},{points:-1},{points:2},{points:0.2},{status:'incorrect'},{status:'partial'},{status:'partial',points:0},{status:'incorrect',points:0.25}]) {
    assert.throws(() => makeFeedback({...reviewed,items:[{...a,...patch}]},consent))
  }
  for (const items of [[], [a,a], [null], undefined]) {
    assert.throws(() => makeFeedback({...reviewed,items},consent))
  }
})
test('includes zero credit and partial credit without guessing why', () => {
  const items = [...reviewed.items, { id: '3', status: 'incorrect', points: 0, maxPoints: 2 }]
  const r = makeFeedback({ ...reviewed, items }, consent)
  assert.equal(r.total, 1.5)
  assert.equal(r.maxTotal, 5)
  assert.match(r.text, /未得满分的题号：2、3。/u)
})
