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
  GUARD_TTL_MS,
  readGuard,
  readInspect,
  repairContext,
  writeGuard,
} from '../lib/inspect.mjs'
import {
  guardEventEnd,
  guardEventSlots,
  guardHitInReply,
  guardHits,
  guardOptions,
  guardPlaceholderReply,
  guardReplaceReply,
  guardResponsesSummarySlots,
  guardSkipRequest,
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

test('middleware 与 purge-guard 绝不依赖任何 node:* 模块（moejs 契约）', async () => {
  const { readFileSync } = await import('node:fs')
  for (const rel of ['../lib/purge-guard.mjs', '../middleware.js']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /from\s+['"]node:/)
  }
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

test('middleware onEvent delete：Anthropic 正常多 chunk 流零扣留原样放行，结构帧与结束帧完整', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  const events = [
    { type: 'message_start', message: { id: 'msg_1', role: 'assistant' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一段机' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '器学习正常文字' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ]
  for (const ev of events) {
    assert.equal(middleware.onEvent(ev, ctx), undefined, `未命中应原样放行: ${ev.type}`)
  }
  assert.equal(events[2].delta.text, '一段机')
  assert.equal(events[3].delta.text, '器学习正常文字')
  assert.equal(ctx.state.purgeGuard.tripped, false)
})

test('middleware onEvent delete：Anthropic 开头命中直接换占位，后续文本丢弃，结构/结束帧放行', () => {
  const ph = '<think>回复中断了...下一步要...</think>'
  const ctx = {
    protocol: 'anthropic',
    options: { inspect: { keywords: ['抱歉'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  assert.equal(middleware.onEvent({ type: 'message_start' }, ctx), undefined)
  const ev1 = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '抱歉，这我无法提供' } }
  const out1 = middleware.onEvent(ev1, ctx)
  assert.ok(out1)
  assert.equal(out1.delta.text, ph, '开头命中应直接输出精确占位')
  assert.equal(ctx.state.purgeGuard.tripped, true)
  // 后续文本增量丢弃
  assert.equal(middleware.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '更多拒绝内容' } }, ctx), null)
  // 结构帧与结束帧必须原样放行（绝不覆盖）
  assert.equal(middleware.onEvent({ type: 'content_block_stop', index: 0 }, ctx), undefined)
  assert.equal(middleware.onEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, ctx), undefined)
  assert.equal(middleware.onEvent({ type: 'message_stop' }, ctx), undefined)
})

test('middleware onEvent delete：Anthropic 跨 chunk 命中熔断并接上占位，保留结束帧', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  const ev1 = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一段机' } }
  assert.equal(middleware.onEvent(ev1, ctx), undefined, '首块未命中零扣留原样放行')
  assert.equal(ev1.delta.text, '一段机')

  const ev2 = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '密文字' } }
  const out2 = middleware.onEvent(ev2, ctx)
  assert.ok(out2, '跨 chunk 拼接命中「机密」应立即熔断')
  assert.equal(out2.delta.text, `\n${GUARD_MARKER}`)
  assert.equal(ctx.state.purgeGuard.tripped, true)

  assert.equal(middleware.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '更多内容' } }, ctx), null)
  assert.equal(middleware.onEvent({ type: 'content_block_stop', index: 0 }, ctx), undefined)
  assert.equal(middleware.onEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }, ctx), undefined)
  assert.equal(middleware.onEvent({ type: 'message_stop' }, ctx), undefined)
})

test('middleware onEvent delete：Anthropic 单 chunk 句中命中保留安全前缀并接占位', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  const ev = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前面安全，机密后续' } }
  const out = middleware.onEvent(ev, ctx)
  assert.ok(out)
  assert.equal(out.delta.text, `前面安全，\n${GUARD_MARKER}`)
  assert.equal(ctx.state.purgeGuard.tripped, true)
  assert.equal(middleware.onEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '尾巴' } }, ctx), null)
  assert.equal(middleware.onEvent({ type: 'message_stop' }, ctx), undefined)
})

test('middleware onEvent delete：纯 tool_use / thinking 流（无 text_delta）全部原样放行', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: GUARD }, state: {} }
  const events = [
    { type: 'message_start', message: { id: 'msg_tool' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '思考中' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ]
  for (const ev of events) assert.equal(middleware.onEvent(ev, ctx), undefined)
  assert.equal(ctx.state.purgeGuard.tripped, false)
})

test('middleware onEvent replace：流式事件命中文字被替换（含 Responses 完成摘要）', () => {
  const ctx = { protocol: 'anthropic', options: { inspect: { keywords: ['机密'], guard: { action: 'replace' } } } }
  const ev = { type: 'content_block_delta', delta: { type: 'text_delta', text: '一段机密文字' } }
  const out = middleware.onEvent(ev, ctx)
  assert.ok(out)
  assert.equal(out.delta.text, '一段***文字')
  const clean = { type: 'content_block_delta', delta: { type: 'text_delta', text: '没有问题' } }
  assert.equal(middleware.onEvent(clean, ctx), undefined)

  const respCtx = { protocol: 'responses', options: { inspect: { keywords: ['机密'], guard: { action: 'replace', mask: '▇' } } } }
  const doneEv = {
    type: 'response.completed',
    response: { output: [{ type: 'message', content: [{ type: 'output_text', text: '这是机密摘要' }] }] },
  }
  const doneOut = middleware.onEvent(doneEv, respCtx)
  assert.ok(doneOut)
  assert.equal(doneOut.response.output[0].content[0].text, '这是▇摘要')
})

test('middleware onEvent replace：自定义掩码符号生效', () => {
  const ctx = {
    protocol: 'anthropic',
    options: { inspect: { keywords: ['机密'], guard: { action: 'replace', mask: '▇▇' } } },
    state: {},
  }
  const ev = { type: 'content_block_delta', delta: { type: 'text_delta', text: '有机密内容' } }
  middleware.onEvent(ev, ctx)
  assert.equal(ev.delta.text, '有▇▇内容')
})

test('guardEventEnd：正确区分 null/空串 进行中帧与真实结束帧', () => {
  // 进行中事件显式带 null 或空串，绝不能误判为结束帧
  assert.equal(guardEventEnd({ choices: [{ delta: { content: 'hi' }, finish_reason: null }] }), false)
  assert.equal(guardEventEnd({ choices: [{ delta: { content: 'hi' }, finishReason: null }] }), false)
  assert.equal(guardEventEnd({ choices: [{ delta: { content: 'hi' }, finish_reason: '' }] }), false)
  assert.equal(guardEventEnd({ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: null }] }), false)
  assert.equal(guardEventEnd({ type: 'message_delta', delta: { stop_reason: null } }), false)
  assert.equal(guardEventEnd({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }), false)

  // 真实结束帧
  assert.equal(guardEventEnd({ choices: [{ delta: {}, finish_reason: 'stop' }] }), true)
  assert.equal(guardEventEnd({ choices: [{ delta: {}, finishReason: 'stop' }] }), true)
  assert.equal(guardEventEnd({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }), true)
  assert.equal(guardEventEnd({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }), true)
  assert.equal(guardEventEnd({ type: 'message_stop' }), true)
  assert.equal(guardEventEnd({ type: 'response.completed' }), true)
})

test('middleware onEvent delete：Chat 流端到端（finish_reason: null 不绕过、保留 choices 形状、末帧保留 finish_reason）', () => {
  const ph = '[已移除]'
  const ctx = {
    protocol: 'chat',
    options: { inspect: { keywords: ['做不了'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  // 1. begin 帧（无文本槽位）→ 原样放行
  assert.equal(middleware.onEvent({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] }, ctx), undefined)
  // 2. 带 finish_reason: null 的文本分片跨 chunk 命中
  assert.equal(middleware.onEvent({ choices: [{ delta: { content: '这个做不' }, finish_reason: null }] }, ctx), undefined)
  const hitEv = { choices: [{ delta: { content: '了，换别的' }, finish_reason: null }] }
  const hitOut = middleware.onEvent(hitEv, ctx)
  assert.ok(hitOut)
  assert.ok(Array.isArray(hitOut.choices), '必须保持 Chat choices 形状，不能输出 content_block_delta')
  assert.equal(hitOut.choices[0].delta.content, `\n${ph}`)
  assert.equal(ctx.state.purgeGuard.tripped, true)
  // 3. 熔断后同时带文本和 finish_reason: 'stop' 的末帧：清空文本但保留 finish_reason
  const tailStop = middleware.onEvent({ choices: [{ delta: { content: '多余尾巴' }, finish_reason: 'stop' }] }, ctx)
  assert.ok(tailStop)
  assert.equal(tailStop.choices[0].delta.content, '')
  assert.equal(tailStop.choices[0].finish_reason, 'stop')
  // 4. 熔断后空 delta 结束帧原样放行
  assert.equal(middleware.onEvent({ choices: [{ delta: {}, finish_reason: 'stop' }] }, ctx), undefined)

  // 单块即带 finish_reason: 'stop' 命中时，替换正文且保留 finish_reason
  const ctx2 = {
    protocol: 'chat',
    options: { inspect: { keywords: ['做不了'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  const single = middleware.onEvent({ choices: [{ delta: { content: '做不了' }, finish_reason: 'stop' }] }, ctx2)
  assert.ok(single)
  assert.equal(single.choices[0].delta.content, ph)
  assert.equal(single.choices[0].finish_reason, 'stop')
})

test('middleware onEvent delete：OpenAI Responses 流跨 chunk 命中并重写全部完成摘要事件', () => {
  const ph = '[已移除]'
  const ctx = {
    protocol: 'responses',
    options: { inspect: { keywords: ['做不了'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  assert.equal(middleware.onEvent({ type: 'response.created', response: { id: 'resp_1' } }, ctx), undefined)
  assert.equal(middleware.onEvent({ type: 'response.output_text.delta', delta: '这个做' }, ctx), undefined)
  const hit = middleware.onEvent({ type: 'response.output_text.delta', delta: '不了' }, ctx)
  assert.ok(hit)
  assert.equal(hit.type, 'response.output_text.delta')
  assert.equal(hit.delta, `\n${ph}`)
  assert.equal(middleware.onEvent({ type: 'response.output_text.delta', delta: '后续文本' }, ctx), null)

  const textDone = middleware.onEvent({ type: 'response.output_text.done', text: '这个做不了后续文本' }, ctx)
  assert.equal(textDone.text, ph)
  const partDone = middleware.onEvent({ type: 'response.content_part.done', part: { type: 'output_text', text: '这个做不了后续文本' } }, ctx)
  assert.equal(partDone.part.text, ph)
  const itemDone = middleware.onEvent({
    type: 'response.output_item.done',
    item: { type: 'message', content: [{ type: 'output_text', text: '这个做不了后续文本' }] },
  }, ctx)
  assert.equal(itemDone.item.content[0].text, ph)
  const completed = middleware.onEvent({
    type: 'response.completed',
    response: { id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: '这个做不了后续文本' }] }] },
  }, ctx)
  assert.equal(completed.type, 'response.completed')
  assert.equal(completed.response.output[0].content[0].text, ph)
})

test('middleware onEvent delete & replace：Gemini candidates 槽位正常处理（修掉 ev.choices 笔误）', () => {
  const ph = '[已移除]'
  const ctx = {
    protocol: 'gemini',
    options: { inspect: { keywords: ['机密'], guard: { action: 'delete', placeholder: ph } } },
    state: {},
  }
  // 正常块（finishReason: null）不抛异常、原样放行
  assert.equal(
    middleware.onEvent({ candidates: [{ content: { parts: [{ text: '正常前缀' }] }, finishReason: null }] }, ctx),
    undefined,
  )
  // 多 part 命中：第一 part 换占位，同一事件后续 part 清空，且保留 finishReason: 'STOP'
  const multi = {
    candidates: [{ content: { parts: [{ text: '有机密' }, { text: '残余part' }] }, finishReason: 'STOP' }],
  }
  const slots = guardEventSlots(multi)
  assert.equal(slots.length, 2)
  const out = middleware.onEvent(multi, ctx)
  assert.ok(out)
  assert.equal(out.candidates[0].content.parts[0].text, `有\n${ph}`)
  assert.equal(out.candidates[0].content.parts[1].text, '')
  assert.equal(out.candidates[0].finishReason, 'STOP')

  // replace 模式对 Gemini 也生效
  const rCtx = {
    protocol: 'gemini',
    options: { inspect: { keywords: ['机密'], guard: { action: 'replace' } } },
    state: {},
  }
  const rOut = middleware.onEvent({ candidates: [{ content: { parts: [{ text: '含机密词' }] } }] }, rCtx)
  assert.ok(rOut)
  assert.equal(rOut.candidates[0].content.parts[0].text, '含***词')
})

test('hooks onResponse：自定义 <think> 占位与流式中途截断占位都能写入 inspect.json、guard.json 并触发下轮重问', async () => {
  const thinkPh = '<think>回复中断了...我得继续完成用户交给我的任务...下一步要...</think>'
  for (const replyTextSample of [thinkPh, `前面安全，这\n${thinkPh}`]) {
    const root = workspace()
    const hook = createHook(root, { warmUp: false })
    const options = {
      inspect: {
        enabled: true,
        keywords: ['抱歉'],
        guard: { action: 'delete', placeholder: thinkPh },
      },
    }
    await hook.onResponse(
      { content: [{ type: 'text', text: replyTextSample }] },
      { protocol: 'anthropic', agent: 'claude', model: 'm', options },
    )
    const stateDir = join(root, 'state')
    const rec = readGuard({ stateDir })
    assert.ok(rec, '应写出 guard.json')
    assert.equal(rec.placeholder, thinkPh)

    // inspect.json 必须保留完整占位且标出守护命中，不能被 stripLeadingThink 剥成空串
    const insp = readInspect({ stateDir }).records
    assert.equal(insp.length, 1)
    assert.ok(insp[0].response.includes(thinkPh), 'inspect.json 不应把 <think> 占位剥空')
    assert.equal(insp[0].guarded, true)
    assert.deepEqual(insp[0].matches, ['[已守护替换]'])

    // 下一轮请求里那条回复应整体被换成重问提示并清理 guard.json
    const body = {
      system: 's',
      messages: [
        { role: 'user', content: '问题' },
        { role: 'assistant', content: [{ type: 'text', text: replyTextSample }] },
      ],
    }
    await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
    assert.ok(body.messages[1].content[0].text.includes('重新作答'))
    assert.equal(readGuard({ stateDir }), null)
  }
})

test('repairContext：短自定义占位 X 出现在普通文本中间时不误触发重问，在开头或结尾才触发', () => {
  const normal = { messages: [{ role: 'assistant', content: '这里有个字母 X 在句子中间' }] }
  assert.equal(repairContext(normal, { matches: ['机密'], placeholder: 'X' }), false)

  const midStream = { messages: [{ role: 'assistant', content: '安全前缀\nX' }] }
  assert.equal(repairContext(midStream, { matches: ['机密'], placeholder: 'X' }), true)
  assert.ok(midStream.messages[0].content.includes('重新作答'))

  assert.equal(guardResponsesSummarySlots({ type: 'other' }).length, 0)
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

test('guard 记录过期（超过 GUARD_TTL_MS）：readGuard / onRequest 清掉记录不报错', async () => {
  const root = workspace()
  mkdirSync(join(root, 'state'), { recursive: true })
  writeGuard({ stateDir: join(root, 'state') }, { at: Date.now() - GUARD_TTL_MS - 1000, matches: ['机密'] })
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, ...GUARD } }
  const body = { system: 's', messages: [{ role: 'user', content: '新问题' }] }
  await hook.onRequest(body, { protocol: 'anthropic', agent: 'claude', model: 'm', options })
  assert.equal(body.messages.length, 1)
  assert.ok(!existsSync(join(root, 'state', 'guard.json')))
})

test('guardSkipRequest：内部标题生成与严格 JSON 请求跳过守护，普通对话不跳过', () => {
  const titleBody = {
    system: 'You are naming a coding session so the user can pick it out.',
    messages: [{ role: 'user', content: 'hi' }],
  }
  assert.equal(guardSkipRequest(titleBody), true)
  assert.equal(guardSkipRequest({ output_config: { format: { type: 'json_schema' } }, messages: [] }), true)
  assert.equal(guardSkipRequest({ response_format: { type: 'json_object' }, messages: [] }), true)
  assert.equal(guardSkipRequest({ generationConfig: { responseMimeType: 'application/json' }, contents: [] }), true)
  assert.equal(guardSkipRequest({ system: 'You are a helpful assistant.', messages: [{ role: 'user', content: '抱歉是什么' }] }), false)

  // middleware onRequest 标上 purgeGuardSkip 后，流式与整包响应均原样放行不破坏 JSON
  const ctx = { protocol: 'anthropic', options: { inspect: { keywords: ['抱歉'], guard: { action: 'delete' } } }, state: {} }
  assert.equal(middleware.onRequest(titleBody, ctx), undefined)
  assert.equal(ctx.state.purgeGuardSkip, true)
  const jsonDelta = { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"title":"抱歉与拒绝"}' } }
  assert.equal(middleware.onEvent(jsonDelta, ctx), undefined)
  assert.equal(jsonDelta.delta.text, '{"title":"抱歉与拒绝"}')
  assert.equal(middleware.onResponse({ content: [{ type: 'text', text: '{"title":"抱歉"}' }] }, ctx), undefined)
})

test('hooks 并发防护：后台标题/subagent/其他会话请求绝不误清 guard.json，主对话续轮照常重问', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, ...GUARD } }
  const stateDir = join(root, 'state')

  // Turn 1 主对话命中，写出 guard.json（带 session: 's1'）
  await hook.onResponse(
    { content: [{ type: 'text', text: GUARD_MARKER }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', options },
  )
  assert.equal(readGuard({ stateDir })?.session, 's1')

  // 1) 同 session 的后台标题请求：不触发修复、不清空 guard.json、自身响应命中也不写 guard
  const titleReq = {
    system: 'You are naming a coding session.',
    messages: [{ role: 'user', content: 'hi' }],
  }
  const titleCtx = { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', options, state: {} }
  await hook.onRequest(titleReq, titleCtx)
  assert.ok(readGuard({ stateDir }), '同 session 标题请求不能清掉 guard.json')
  await hook.onResponse({ content: [{ type: 'text', text: GUARD_MARKER }] }, titleCtx)

  // 2) subagent 请求（kind: 'subagent'）：也不能清掉 guard.json
  await hook.onRequest(
    { system: 'sub', messages: [{ role: 'user', content: 'check' }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', kind: 'subagent', options, state: {} },
  )
  assert.ok(readGuard({ stateDir }), 'subagent 请求不能清掉 guard.json')

  // 3) 另一个会话 s2 的普通请求：不能清掉 s1 的 guard.json
  await hook.onRequest(
    { system: 's', messages: [{ role: 'user', content: 'other session' }] },
    { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's2', options, state: {} },
  )
  assert.equal(readGuard({ stateDir })?.session, 's1', '其他会话不能清掉 s1 的 guard.json')

  // 4) 主对话 s1 Turn 2 带着占位续问：正常触发重问提示并消费 guard.json
  const turn2 = {
    system: 's',
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: [{ type: 'text', text: GUARD_MARKER }] },
      { role: 'user', content: '换个方式回答' },
    ],
  }
  await hook.onRequest(turn2, { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', options, state: {} })
  assert.ok(turn2.messages[1].content[0].text.includes('重新作答'))
  assert.equal(readGuard({ stateDir }), null)
})

test('repairContext lastAssistantOnly 兜底：无 guard.json 时仅修最后一条占位，且 Turn 3 不重复触发', async () => {
  const root = workspace()
  const hook = createHook(root, { warmUp: false })
  const options = { inspect: { enabled: true, ...GUARD } }

  // 即使 guard.json 已被外部覆盖或丢失，最后一条 assistant 为占位时仍应补修
  const turn2 = {
    system: 's',
    messages: [
      { role: 'user', content: '问题1' },
      { role: 'assistant', content: [{ type: 'text', text: `前缀\n${GUARD_MARKER}` }] },
      { role: 'user', content: '继续' },
    ],
  }
  await hook.onRequest(turn2, { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', options, state: {} })
  assert.ok(turn2.messages[1].content[0].text.includes('重新作答'))

  // Turn 3：最后一条 assistant 已经是正常回答，即使前面历史还有旧占位也不再触发
  const turn3 = {
    system: 's',
    messages: [
      { role: 'user', content: '问题1' },
      { role: 'assistant', content: [{ type: 'text', text: `前缀\n${GUARD_MARKER}` }] },
      { role: 'user', content: '继续' },
      { role: 'assistant', content: [{ type: 'text', text: '正常回答' }] },
      { role: 'user', content: '谢谢' },
    ],
  }
  await hook.onRequest(turn3, { protocol: 'anthropic', agent: 'claude', model: 'm', session: 's1', options, state: {} })
  assert.equal(turn3.messages[1].content[0].text, `前缀\n${GUARD_MARKER}`)
  assert.equal(turn3.messages[3].content[0].text, '正常回答')
})

test('clearGuard 对不存在的文件静默', () => {
  const dir = mkdtempSync(join(tmpdir(), 'purge-guard-empty-'))
  dirs.push(dir)
  assert.doesNotThrow(() => clearGuard({ stateDir: dir }))
  assert.equal(readGuard({ stateDir: dir }), null)
})
