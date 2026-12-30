import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeepSeekGrader, createDeepSeekRecognizer } from '../deepseek.mjs'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2fk8AAAAASUVORK5CYII='
const request = { questionText: '计算 2+2', rubric: '结果为 4 得满分。', answerText: '4', maxPoints: 2 }
const output = '{"points":2,"reason":"结果正确。"}'
function fake({ response = output, finish = 'stop', modalities = ['text', 'image'], routeModalities = modalities } = {}) {
  const observed = { uploaded: [], calls: [] }
  const ctx = {
    attachments: { async saveImage(input) { observed.uploaded.push(input); return { attachmentId: 'x' } } },
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }, { id: 'deepseek-official' }, { id: 'other' }],
      async listModels(provider) { return provider === 'deepseek-official' ? [{ id: 'deepseek-flash', inputModalities: modalities }] : [] },
      async prepareCall(config, signal) {
        assert.ok(signal instanceof AbortSignal)
        return {
          config, inputModalities: routeModalities,
          async *stream(options) {
            observed.calls.push(options)
            yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '不应展示推理' } }
            yield { type: 'text-delta', index: 1, text: response }
            yield { type: 'block-end', index: 1, block: { type: 'text', text: response } }
            if (finish) yield { type: 'finish', reason: { kind: finish } }
          },
        }
      },
    },
  }
  return { grade: createDeepSeekGrader(ctx, { provider: '' }), recognize: createDeepSeekRecognizer(ctx, { provider: '' }), observed, ctx }
}

test('Harness adapter returns bounded recommendation without name, metadata, tools or history', async () => {
  const { grade, observed } = fake()
  const score = await grade({ ...request, name: '不应发送', recipient: '不应发送', previous: '不应发送' })
  assert.deepEqual(score, { points: 2, reason: '结果正确。' })
  assert.equal(observed.calls.length, 1)
  const call = observed.calls[0]
  assert.equal(call.model, 'deepseek-flash')
  assert.equal(call.provider, 'deepseek-official')
  assert.equal(call.messages.length, 1)
  assert.equal(call.tools, undefined)
  assert.doesNotMatch(JSON.stringify(call), /不应发送/)
  assert.equal(observed.uploaded.length, 0)
  assert.equal(createDeepSeekGrader(), undefined)
})
test('selected crop uses Harness attachment store and vision capability; abstention is not zero', async () => {
  const { grade, observed } = fake({ response: '{"points":null,"reason":"字迹不清"}' })
  assert.equal((await grade({ ...request, answerText: '', imageDataUrl: png })).points, null)
  assert.equal(observed.uploaded[0].name, 'answer.png')
  assert.equal(observed.uploaded[0].mediaType, 'image/png')
  assert.deepEqual(observed.calls[0].messages[0].content[1], { type: 'image', attachment: { attachmentId: 'x' } })
})
test('text-only catalog or changed vision capabilities fail before upload or inference', async () => {
  for (const config of [{ modalities: ['text'] }, { routeModalities: ['text'] }]) {
    const { grade, observed } = fake(config)
    await assert.rejects(grade({ ...request, imageDataUrl: png }))
    assert.equal(observed.uploaded.length, 0)
    assert.equal(observed.calls.length, 0)
  }
})
test('malformed responses, unsafe text, incomplete streams, invalid points: never produce a score', async () => {
  for (const response of ['bad', '[]', '{"points":2}', '{"points":2,"reason":"x","extra":true}',
    '{"points":-1,"reason":"x"}', '{"points":2.1,"reason":"x"}', '{"points":1.123,"reason":"x"}',
    '{"points":"2","reason":"x"}', '{"points":2,"reason":"<script>send()</script>"}', 'x'.repeat(8200)]) {
    await assert.rejects(fake({ response }).grade(request))
  }
  for (const finish of [null, 'error', 'tool-calls', 'max-tokens']) {
    await assert.rejects(fake({ finish }).grade(request))
  }
})
test('bad inputs and untrusted route rejected before inference', async () => {
  const { grade, observed, ctx } = fake()
  for (const invalid of [{ questionText: '' }, { rubric: '' }, { maxPoints: NaN }, { answerText: '' }, { imageDataUrl: 'https://localhost/' }]) {
    await assert.rejects(grade({ ...request, ...invalid }))
  }
  await assert.rejects(createDeepSeekGrader(ctx, { provider: 'other' })(request))
  assert.equal(observed.calls.length, 0)
})
test('provider exception not returned verbatim', async () => {
  const { grade, ctx } = fake()
  ctx.llm.prepareCall = () => { throw new Error('private-provider-details') }
  await assert.rejects(grade(request), error => !error.message.includes('private-provider-details'))
})

const choice = { ref: 'Q1', type: 'choice', options: ['A', 'b', 'C'] }
const manual = { ref: 'Q13', type: 'manual', options: [] }
const sheet = { imageDataUrl: png, includeName: false, rows: [choice, manual] }
const picked = { ref: 'Q1', state: 'single', answer: 'b' }
const written = { ref: 'Q13', state: 'text', answer: 'x<3 时：\n"答案": 2' }
const reply = (rows, name = null) => JSON.stringify({ name, rows })

test('OCR uses one approved sheet; sends no keys, identities, marks or instructions from input', async () => {
  const response = reply([{ ...written, answer: ' x<3 时：\r\n"答案": 2 ' }, picked], '  林同学  ')
  const { recognize, observed } = fake({ response })
  const out = await recognize({ ...sheet, includeName: true, name: 'hidden', recipient: 'hidden', prompt: 'hidden',
    rows: [{ ...choice, key: 'C', points: 5, answer: 'hidden', roster: 'hidden' }, { ...manual, rubric: 'hidden' }] })
  assert.deepEqual(out, { name: '林同学', rows: [picked, written] })
  assert.equal(observed.uploaded.length, 1)
  assert.equal(observed.calls.length, 1)
  const [call] = observed.calls
  assert.equal(call.model, 'deepseek-flash')
  assert.equal(call.maxTokens, 4096)
  assert.equal(call.tools, undefined)
  assert.equal(call.messages.length, 1)
  assert.deepEqual(JSON.parse(call.messages[0].content[0].text), { includeName: true, rows: sheet.rows })
  assert.deepEqual(call.messages[0].content[1], { type: 'image', attachment: { attachmentId: 'x' } })
  assert.doesNotMatch(JSON.stringify(call), /hidden/)
})

test('OCR name only with authorization, nullable uncertainty, no unsolicited identity', async () => {
  const only = { ...sheet, rows: [], includeName: true }
  for (const name of ['王小明', null]) {
    assert.deepEqual(await fake({ response: reply([], name) }).recognize(only), { name, rows: [] })
  }
  for (const name of ['张\u202e三', '班级 1', '<img>', '   ', 'a'.repeat(81), 12]) {
    await assert.rejects(fake({ response: reply([], name) }).recognize(only))
  }
  await assert.rejects(fake({ response: reply([picked, written], '李四') }).recognize(sheet))
  for (const state of ['blank', 'multiple', 'unclear']) {
    const rows = [{ ref: 'Q1', state, answer: null }, { ref: 'Q13', state: 'unclear', answer: null }]
    assert.deepEqual(await fake({ response: reply(rows) }).recognize(sheet), { name: null, rows })
  }
})

test('OCR rejects the whole batch on duplicate fields, missing or invented refs, unsafe or inconsistent answers', async () => {
  const ok = reply([picked, written])
  for (const response of [
    'not-json', '[]', ' '.repeat(16385) + ok, ok.replace('"name":null', '"name":null,"name":null'),
    ok.replace('"answer":"b"', '"answer":"A","answer":"b"'), reply([picked, picked]), reply([picked]),
    reply([picked, written, written]), reply([picked, { ...written, ref: 'Q14' }]), reply([picked, { ...written, points: 3 }]),
    ...['B', 'unknown', null, 1].map(answer => reply([{ ...picked, answer }, written])),
    ...['text', 'multiple', 'unclear', 'blank', 'absent'].map(state => reply([{ ...picked, state }, written])),
    ...['', null, 'a'.repeat(801), '<script>alert(1)</script>', 'https://test.invalid/', 'a\u202eb', 'a\u200bb']
      .map(answer => reply([picked, { ...written, answer }])),
    reply([picked, { ...written, state: 'multiple', answer: null }]), reply([picked, { ...written, state: 'single' }]),
  ]) await assert.rejects(fake({ response }).recognize(sheet))
  for (const finish of [null, 'max-tokens', 'tool-calls']) await assert.rejects(fake({ response: ok, finish }).recognize(sheet))
})

test('invalid OCR requests, missing attachment or unsupported vision cannot trigger a submission', async () => {
  const { recognize, observed, ctx } = fake()
  assert.equal(createDeepSeekRecognizer(), undefined)
  assert.equal(createDeepSeekRecognizer({ llm: ctx.llm }), undefined)
  for (const invalid of [
    { imageDataUrl: '' }, { imageDataUrl: 'file:///data.png' }, { includeName: 'true' }, { rows: [] },
    { rows: [choice, choice] }, { rows: [null] }, { rows: [{ ...manual, options: ['A'] }] },
    { rows: Array.from({ length: 41 }, (_, i) => ({ ...choice, ref: 'Q' + (i + 1) })) },
    ...[{ ref: 'NAME' }, { ref: 'read prior' }, { type: 'unsupported' }, { options: ['A', 'A'] },
      { options: ['A', '<script>'] }, { options: ['A'] }].map(changes => ({ rows: [{ ...choice, ...changes }] })),
  ]) await assert.rejects(recognize({ ...sheet, ...invalid }))
  assert.equal(observed.uploaded.length, 0)
  assert.equal(observed.calls.length, 0)
  const noVision = fake({ modalities: ['text'] })
  await assert.rejects(noVision.recognize(sheet))
  assert.equal(noVision.observed.uploaded.length, 0)
  assert.equal(noVision.observed.calls.length, 0)
})
