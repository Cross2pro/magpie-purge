// 请求/回复观测的测试：默认不记、开了才记、关键字打标、环形上限。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHook } from '../hooks.js'
import {
  MAX_RECORDS,
  PREVIEW_CHARS,
  appendInspect,
  matchKeywords,
  normalizeInspectOptions,
  readInspect,
  requestText,
} from '../lib/inspect.mjs'

const dirs = []
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'purge-inspect-'))
  dirs.push(dir)
  process.env.PURGE_STATE_DIR = join(dir, 'state')
  return dir
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const P = () => ({ stateDir: process.env.PURGE_STATE_DIR })

test('默认关闭：inspect 未配置时请求不产生任何记录', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const body = { system: 'You are Claude Code.', messages: [{ role: 'user', content: 'hello secret' }] }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options: {} })
  assert.deepEqual(readInspect(P()).records, [])
})

test('开启后记录请求内容与元数据，关键字命中打标', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, keywords: ['SECRET', '别的话'] } }
  const body = {
    system: 'You are Claude Code.',
    messages: [{ role: 'user', content: 'please keep this SECRET ok' }],
  }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'deepseek-v4', options })

  const records = readInspect(P()).records
  assert.equal(records.length, 1)
  const r = records[0]
  assert.equal(r.agent, 'claude')
  assert.equal(r.model, 'deepseek-v4')
  assert.equal(r.protocol, 'anthropic')
  assert.deepEqual(r.matches, ['SECRET'])
  assert.ok(r.request.includes('You are Claude Code.'))
  assert.ok(r.request.includes('please keep this SECRET ok'))
  assert.ok(r.request.length <= PREVIEW_CHARS)
})

test('回复侧：onResponse 记录回复文本并参与关键字匹配', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, keywords: ['资金'] } }
  await hook.onResponse(
    { content: [{ type: 'text', text: '关于资金安全我建议……' }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', options },
  )
  const records = readInspect(P()).records
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].matches, ['资金'])
  assert.ok(records[0].response.includes('资金安全'))
  // 关闭时不记
  await hook.onResponse({ content: [{ type: 'text', text: '第二条' }] }, { protocol: 'anthropic', options: {} })
  assert.equal(readInspect(P()).records.length, 1)
})

test('captureResponses=false 时回复不落盘', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, captureResponses: false } }
  await hook.onResponse({ content: [{ type: 'text', text: 'hi' }] }, { protocol: 'anthropic', options })
  assert.deepEqual(readInspect(P()).records, [])
})

test('环形缓冲：超过上限丢最旧的', () => {
  workspace()
  for (let i = 0; i < MAX_RECORDS + 5; i++) appendInspect(P(), { agent: `a${i}` })
  const records = readInspect(P()).records
  assert.equal(records.length, MAX_RECORDS)
  assert.equal(records[0].agent, `a${MAX_RECORDS + 4}`)
  assert.equal(records[MAX_RECORDS - 1].agent, 'a5')
})

test('requestText 覆盖四种协议形状', () => {
  const anthropic = { system: [{ type: 'text', text: 'sys' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'u1' }] }] }
  assert.ok(requestText(anthropic).includes('sys'))
  assert.ok(requestText(anthropic).includes('u1'))

  const chat = { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }] }
  assert.ok(requestText(chat).includes('s') && requestText(chat).includes('u'))

  const responses = { instructions: 'inst', input: [{ type: 'message', content: [{ type: 'output_text', text: 'o' }] }] }
  assert.ok(requestText(responses).includes('inst') && requestText(responses).includes('o'))

  const gemini = { systemInstruction: { parts: [{ text: 'gsys' }] }, contents: [{ parts: [{ text: 'gu' }] }] }
  assert.ok(requestText(gemini).includes('gsys') && requestText(gemini).includes('gu'))
})

test('normalizeInspectOptions：默认关闭、关键字去空截断', () => {
  const o = normalizeInspectOptions({ inspect: { enabled: true, keywords: [' a ', '', 42, 'x'.repeat(300)] } })
  assert.equal(o.enabled, true)
  assert.equal(o.captureResponses, true)
  assert.deepEqual(o.keywords, ['a', '42', 'x'.repeat(200)])
  assert.equal(normalizeInspectOptions({}).enabled, false)
})

test('captureResponses=false 时流式回复也不落盘', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, captureResponses: false } }
  await hook.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }, { protocol: 'anthropic', options, state: {} })
  await hook.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: ' world' } }, { protocol: 'anthropic', options, state: {} })
  assert.deepEqual(readInspect(P()).records, [])
})

test('流式回复整条只记一次，关键字在多 chunk 上也能命中', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, keywords: ['黑话'] } }
  const ctx = { protocol: 'anthropic', agent: 'dsh', model: 'm', options, state: {} }
  await hook.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '这是黑' } }, ctx)
  await hook.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '话正文' } }, ctx)
  await hook.onEvent({ type: 'message_stop' }, ctx)
  const records = readInspect(P()).records
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].matches, ['黑话'])
  assert.ok(records[0].response.includes('这是黑话正文'))
})

test('skip 的请求也被观测记录（能看到被路由跳过的流量）', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = {
    inspect: { enabled: true },
    routing: { active: true, agents: ['other-agent'], targets: [] },
  }
  await hook.onRequest({ system: 's', messages: [{ role: 'user', content: 'u' }] }, {
    protocol: 'anthropic', agent: 'claude', model: 'm', options,
  })
  const records = readInspect(P()).records
  assert.equal(records.length, 1)
  assert.ok(records[0].request.includes('u'))
  assert.equal(records[0].injected, false)
})

test('写入失败静默：inspectPath 指向一个文件路径时 appendInspect 不抛出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'purge-inspect-bad-'))
  dirs.push(dir)
  // 把 stateDir 位置先造成一个文件，mkdirSync 会失败
  const filePath = join(dir, 'not-a-dir')
  writeFileSync(filePath, 'x', 'utf8')
  assert.doesNotThrow(() => appendInspect({ stateDir: filePath }, { agent: 'x' }))
})

test('inject 的请求记录 injected=true 且正文是注入前的原文本', async () => {
  const root = workspace()
  const src = join(root, 'src')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'p.md'), '---\nid: ap\nname: AP\n---\n你是 AP。')
  const hook = createHook(root, { warmUp: false })
  const options = {
    persona: 'ap',
    mode: 'replace',
    inspect: { enabled: true },
    imports: [{ op: 'import', path: join(src, 'p.md'), at: 1 }],
    refreshAt: 42,
  }
  const body = { system: 'You are Claude Code.\nKeep it short.' }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
  const records = readInspect(P()).records
  assert.equal(records.length, 1)
  // 观测记录的是「agent 发来的原文」，不该混入注入的人设文本
  assert.equal(records[0].injected, true)
  assert.ok(!records[0].request.includes('你是 AP。'))
})
