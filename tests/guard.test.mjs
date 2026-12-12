// 回复守护（关键词命中 → 删除/替换 + 下一轮重问修正）的测试。
// middleware 侧（moejs 纯 JS）与 hooks 侧（Bun，记账与上下文修正）各测各的。
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import * as middleware from '../middleware.js'
import { createHook } from '../hooks.js'
import {
  clearGuard,
  GUARD_MARKER,
  readGuard,
  repairContext,
  writeGuard,
} from '../lib/inspect.mjs'
import {
  guardEventEnd,
  guardHitInReply,
  guardHits,
  guardOptions,
  guardPlaceholderReply,
  guardReplaceReply,
} from '../lib/purge-guard.mjs'

const dirs = []
function workspace(name = 'purge-guard-') {
  const dir = mkdtempSync(join(tmpdir(), name))
  dirs.push(dir)
  process.env.PURGE_STATE_DIR = join(dir, 'state')
  return dir
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

// 守护的关键词现在只认 options.inspect.keywords（用户自己的列表，无内置词表）：
// GUARD 造一个「inspect 配置」，keywords 在 inspect 层，guard 只带 action 与占位。
const GUARD = {
  keywords: ['机密'],
  guard: {
    action: 'delete',
    placeholder: GUARD_MARKER,
  },
}

test('middleware 绝不依赖任何 node:* 模块（purge-guard 也要过 moejs 契约）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/purge-guard.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /from\s+['"]node:/)
})

test('guardOptions：没配置给 null，不完整的配置也给 null', () => {
  assert.equal(guardOptions({}), null)
  assert.equal(guardOptions({ inspect: { guard: { action: 'delete' } } }), null)
  assert.equal(guardOptions({ inspect: { guard: { keywords: ['a'] } } }), null)
  assert.equal(guardOptions({ inspect: { guard: { action: 'nope', keywords: ['a'] } } }), null)
  // 没配关键词（options.inspect.keywords）就不守护：没有内置词表，开箱不误伤
  const ok = guardOptions({ inspect: { keywords: [' a ', '', 'b'], guard: { action: 'replace' } } })
  assert.deepEqual(ok, { action: 'replace', keywords: ['a', 'b'], placeholder: GUARD_MARKER, mask: '***' })
  // placeholder 可自定义
  const ph = guardOptions({ inspect: { keywords: ['机密'], guard: { action: 'delete', placeholder: '【已移除】' } } })
  assert.equal(ph.placeholder, '【已移除】')
})

test('middleware onResponse delete：命中回复整条换成占位，没命中原样放行', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD } }
  const hit = { content: [{ type: 'text', text: '这是机密内容' }] }
  const out = middleware.onResponse(hit, ctx)
  assert.ok(out)
  assert.equal(out.content[0].text, GUARD_MARKER)

  const clean = { content: [{ type: 'text', text: '这是正常内容' }] }
  assert.equal(middleware.onResponse(clean, ctx), undefined)
  assert.equal(clean.content[0].text, '这是正常内容')
})

test('middleware onResponse delete：占位回复保留外壳字段', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD } }
  const body = { id: 'msg_1', model: 'm', role: 'assistant', content: [{ type: 'text', text: '机密' }] }
  const out = middleware.onResponse(body, ctx)
  assert.equal(out.id, 'msg_1')
  assert.equal(out.model, 'm')
  assert.equal(out.role, 'assistant')
  assert.equal(out.content[0].type, 'text')
})

test('middleware onResponse replace：只换命中的词', () => {
  const ctx = { protocol: 'chat', options: { inspect: { keywords: ['机密'], guard: { action: 'replace' } } } }
  const body = { choices: [{ message: { role: 'assistant', content: '这是机密文件' } }] }
  const out = middleware.onResponse(body, ctx)
  assert.ok(out)
  assert.equal(out.choices[0].message.content, '这是***文件')
})

test('middleware onEvent delete：流式缓冲到流结束，命中发占位（跨 chunk 也认得）', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  // 关键词「机密」被切在两个事件里——旧逐事件掩码看不见它，缓冲后看得见
  const ev1 = { type: 'content_block_delta', delta: { type: 'text_delta', text: '一段机' } }
  const ev2 = { type: 'content_block_delta', delta: { type: 'text_delta', text: '密文字' } }
  assert.equal(middleware.onEvent(ev1, ctx), null, '文本事件应被扣住（返回 null 丢弃）')
  assert.equal(middleware.onEvent(ev2, ctx), null)
  const stop = { type: 'message_stop' }
  const out = middleware.onEvent(stop, ctx)
  assert.ok(out, '结束帧应触发判定并发出占位事件')
  assert.equal(out.delta.text, GUARD_MARKER)
})

test('middleware onEvent delete：没命中在流结束把缓冲原样补发', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  const ev1 = { type: 'content_block_delta', delta: { type: 'text_delta', text: '一段正常' } }
  const ev2 = { type: 'content_block_delta', delta: { type: 'text_delta', text: '文字' } }
  assert.equal(middleware.onEvent(ev1, ctx), null)
  assert.equal(middleware.onEvent(ev2, ctx), null)
  const out = middleware.onEvent({ type: 'message_stop' }, ctx)
  assert.ok(out)
  assert.equal(out.delta.text, '一段正常文字')
})

test('middleware onEvent replace：流式事件命中文字被替换（逐事件掩码不变）', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: { keywords: ['机密'], guard: { action: 'replace' } } } }
  const ev = { type: 'content_block_delta', delta: { type: 'text_delta', text: '一段机密文字' } }
  const out = middleware.onEvent(ev, ctx)
  assert.ok(out)
  assert.equal(out.delta.text, '一段***文字')
  const clean = { type: 'content_block_delta', delta: { type: 'text_delta', text: '没有问题' } }
  assert.equal(middleware.onEvent(clean, ctx), undefined)
})

test('middleware onEvent delete：自定义占位文案原样发出（不被 GUARD_MARKER 覆盖）', () => {
  const ph = '【这条回复已按你的规则移除】'
  const ctx = {
    protocol: 'anthropic',
    options: { inspect: { keywords: ['机密'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  assert.equal(middleware.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '机密' } }, ctx), null)
  const out = middleware.onEvent({ type: 'message_stop' }, ctx)
  assert.equal(out.delta.text, ph)
})

test('hooks onResponse：自定义占位文案也记账，下一轮 repairContext 认得它', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const ph = '【这条回复已按你的规则移除】'
  const options = {
    inspect: {
      enabled: true,
      keywords: ['机密'],
      guard: { action: 'delete', placeholder: ph },
    },
  }
  // middleware 用自定义占位换掉的回复到达 hooks onResponse
  await hook.onResponse(
    { content: [{ type: 'text', text: ph }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', options },
  )
  const stateDir = join(root, 'state')
  const rec = readGuard({ stateDir })
  assert.ok(rec, '自定义占位也应写出 guard.json')
  assert.equal(rec.placeholder, ph)

  // 下一轮请求里那条自定义占位回复应被换成重问提示
  const body = {
    system: 's',
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: [{ type: 'text', text: ph }] },
    ],
  }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
  assert.ok(body.messages[1].content[0].text.includes('重新作答'))
})

test('middleware onEvent delete：流超限放弃缓冲，回退逐事件掩码', () => {
  const ctx = {
    protocol: 'anthropic',
    options: { inspect: { keywords: ['机密'.repeat(60)], guard: { action: 'delete', placeholder: 'X' } } },
    state: {},
  }
  // 塞满缓冲触发 overflow（关键词很长，前面的文本不含它）
  const big = '字'.repeat(512 * 1024 + 1)
  assert.equal(middleware.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: big } }, ctx), null)
  assert.equal(ctx.state.purgeGuard.overflow, true, '超限后应标记 overflow')
  // 之后的文本事件走掩码：长关键词不在这段里，原样放行
  const r = middleware.onEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: '普通文字' } }, ctx)
  assert.equal(r, undefined)
})

test('guardEventEnd 认出 Chat/Gemini/Anthropic 各自的结束帧', () => {
  // Chat Completions：finish_reason 在 choices[0] 上（此前认不出 → 缓冲永不 flush）
  assert.equal(guardEventEnd({ choices: [{ delta: {}, finish_reason: 'stop' }] }), true)
  assert.equal(guardEventEnd({ choices: [{ delta: {}, finishReason: 'stop' }] }), true)
  // Gemini：finishReason 在 candidates[0] 上
  assert.equal(guardEventEnd({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }), true)
  // Anthropic：message_delta 带 delta.stop_reason
  assert.equal(guardEventEnd({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), true)
  // 原有形状不回归
  assert.equal(guardEventEnd({ type: 'message_stop' }), true)
  assert.equal(guardEventEnd({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }), false)
})

test('middleware onEvent delete：Chat 结束帧（choices[0].finish_reason）触发 flush', () => {
  const ctx = {
    protocol: 'chat',
    options: { inspect: { keywords: ['做不了'], guard: { action: 'delete', placeholder: '[已移除]' } } },
    state: {},
  }
  // begin 帧带 role: assistant、无文本槽位 → 原样放行（不被丢弃）
  assert.equal(middleware.onEvent({ choices: [{ delta: { role: 'assistant' } }] }, ctx), undefined)
  assert.equal(middleware.onEvent({ choices: [{ delta: { content: '今天天气不错' } }] }, ctx), null)
  const out = middleware.onEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }, ctx)
  assert.ok(out, 'Chat 结束帧应触发 flush')
  assert.equal(out.delta.text, '今天天气不错', '没命中应原样补发')
})

test('middleware onEvent delete：结束帧漏认时，下一条流的开始帧兜底放行残留', () => {
  const ctx = {
    protocol: 'chat',
    options: { inspect: { keywords: ['做不了'], guard: { action: 'delete', placeholder: '[已移除]' } } },
    state: {},
  }
  // 流1：文本进缓冲，然后用一个完全未知的形状「结束」（guardEventEnd 认不出）
  assert.equal(middleware.onEvent({ choices: [{ delta: { content: '这个做不了' } }] }, ctx), null)
  assert.equal(middleware.onEvent({ unknown_end: true }, ctx), undefined)
  assert.equal(ctx.state.purgeGuard.buffered, '这个做不了', '流1 结束后残留还在缓冲里')
  // 流2：新回复的 message_start 应先兜底放行残留（命中 → 占位），再扣自己的文本
  const out = middleware.onEvent({ type: 'message_start' }, ctx)
  assert.ok(out, 'message_start 应触发残留 flush')
  assert.equal(out.delta.text, '[已移除]', '残留命中 → 占位')
  assert.equal(ctx.state.purgeGuard.buffered, '', '放行后缓冲清空')
  // 流2 自己的文本正常扣住，不带流1 的残留
  assert.equal(middleware.onEvent({ choices: [{ delta: { content: '今天天气不错' } }] }, ctx), null)
  assert.equal(ctx.state.purgeGuard.buffered, '今天天气不错', '新缓冲只含本条回复的文本')
})

test('guardHitInReply 覆盖四种协议回复形状', () => {
  const kws = ['机密']
  assert.deepEqual(guardHitInReply({ content: [{ type: 'text', text: '机密' }] }, kws), ['机密'])
  assert.deepEqual(guardHitInReply({ choices: [{ message: { content: '有机密' } }] }, kws), ['机密'])
  assert.deepEqual(guardHitInReply({ output: [{ type: 'message', content: [{ type: 'output_text', text: '机密啊' }] }] }, kws), ['机密'])
  assert.deepEqual(guardHitInReply({ candidates: [{ content: { parts: [{ text: '机' }] } }] }), [])
  assert.deepEqual(guardHitInReply({ candidates: [{ content: { parts: [{ text: '有机密' }] } }] }, kws), ['机密'])
  assert.deepEqual(guardHitInReply({ choices: [{ message: { content: '干净' } }] }, kws), [])
})

test('guardHits 返回原文命中，同一原文去重，大小写不同的变体分开记', () => {
  assert.deepEqual(guardHits('SECRET 和 secret 和机密', ['secret', '机密']), ['SECRET', 'secret', '机密'])
  assert.deepEqual(guardHits('SECRET 和 SECRET', ['secret']), ['SECRET'])
  assert.deepEqual(guardHits('干净', ['x']), [])
})

test('middleware onResponse：4xx/5xx 回复不做守护', () => {
  const ctx = { protocol: 'anthropic', status: 500, options: { inspect: GUARD } }
  const body = { content: [{ type: 'text', text: '机密' }] }
  assert.equal(middleware.onResponse(body, ctx), undefined)
})

test('guardPlaceholderReply：未知形状按协议给最小占位', () => {
  const weird = { other: 'shape' }
  const out = guardPlaceholderReply(weird, 'chat', GUARD_MARKER)
  assert.equal(out.choices[0].message.content, GUARD_MARKER)
  const ant = guardPlaceholderReply({}, 'anthropic', GUARD_MARKER)
  assert.equal(ant.content[0].text, GUARD_MARKER)
})

test('hooks onResponse：识别守护占位并记账（guard.json），下一轮 onRequest 修正上下文', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, ...GUARD } }
  // 模拟 middleware 已替换过的回复到达 hooks onResponse
  await hook.onResponse(
    { content: [{ type: 'text', text: GUARD_MARKER }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', options },
  )
  const stateDir = join(root, 'state')
  const rec = readGuard({ stateDir })
  assert.ok(rec, 'guard.json 应该有记录')
  assert.ok(Array.isArray(rec.matches))
  assert.equal(rec.matches[0], '机密')

  // 下一轮请求带着那条占位回复进来：应被替换成重问提示
  const body = {
    system: 's',
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: [{ type: 'text', text: GUARD_MARKER }] },
    ],
  }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
  assert.ok(body.messages[1].content[0].text.includes('重新作答'))
  assert.ok(!existsSync(join(stateDir, 'guard.json')), '消费后应清掉 guard.json')
})

test('repairContext：replace 模式的部分替换不触发修正', () => {
  const body = { messages: [{ role: 'assistant', content: '这是***文件' }] }
  assert.equal(repairContext(body, { matches: ['机密'] }), false)
  assert.equal(body.messages[0].content, '这是***文件')
})

test('repairContext：占位回复在字符串 content 与 responses/gemini 形状下都修', () => {
  const chat = { messages: [{ role: 'assistant', content: GUARD_MARKER }] }
  assert.equal(repairContext(chat, { matches: ['机密'] }), true)
  assert.ok(chat.messages[0].content.includes('机密'))

  const responses = { input: [{ role: 'assistant', content: GUARD_MARKER }] }
  assert.equal(repairContext(responses, { matches: ['机密'] }), true)

  const gemini = { contents: [{ role: 'model', parts: [{ text: GUARD_MARKER }] }] }
  assert.equal(repairContext(gemini, { matches: ['机密'] }), true)
})

test('guard 记录过期（客户端自己删了那条回复）：onRequest 清掉记录不报错', async () => {
  const root = workspace()
  mkdirSync(join(root, 'state'), { recursive: true })
  writeGuard({ stateDir: join(root, 'state') }, { at: Date.now(), matches: ['机密'] })
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, ...GUARD } }
  const body = { system: 's', messages: [{ role: 'user', content: '新问题' }] }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
  assert.equal(body.messages.length, 1)
  assert.ok(!existsSync(join(root, 'state', 'guard.json')))
})

test('clearGuard 对不存在的文件静默', () => {
  const dir = mkdtempSync(join(tmpdir(), 'purge-guard-empty-'))
  dirs.push(dir)
  assert.doesNotThrow(() => clearGuard({ stateDir: dir }))
  assert.equal(readGuard({ stateDir: dir }), null)
})
