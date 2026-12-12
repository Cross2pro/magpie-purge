// 回复侧关键词守护（moejs，禁止导入任何 node:* 模块）。
//
// 与 inspect（观测，Bun 侧）不同：这里跑在网关进程的 middleware 里，负责
// 「客户端最终拿到的回复」的命中处理。两种模式：
//   replace  命中的文字换成占位符（word-guard 同款），整条回复保留；
//   delete   整条回复替换成一段占位对象，客户端看到的是「已移除」提示。
//
// 命中记录怎么到下一轮：middleware 沙箱写不了盘，但 hooks（Bun）的 onResponse
// 会看到 middleware 处理后的同一条回复——它再匹配一次就能发现「客户端拿到的
// 回复是占位提示」，把命中写进 state/guard.json，下一轮 onRequest 修正上下文。
// 所以这里不落任何状态，只做纯函数改写；失败 fail-open，绝不让正常回复坏掉。
//
// 文档依据（magpie docs/subsystems/gateway-middleware.md §Run.Wrap）：
//   onEvent     返回对象=替换该事件，null=丢弃，undefined=原样；
//   onResponse  返回对象=整体替换回复。

export const DEFAULT_PLACEHOLDER = '[该回复因命中关键词已被移除，请重新提问]'

/** guardOptions 把 options.inspect.guard 收敛成安全形状；默认关闭。
 *  关键词只认用户自己配的（options.inspect.keywords），一个都没配给 null。 */
export function guardOptions(options) {
  const g = options?.inspect?.guard && typeof options.inspect.guard === 'object' ? options.inspect.guard : null
  if (!g) return null
  const action = g.action === 'delete' ? 'delete' : g.action === 'replace' ? 'replace' : ''
  if (!action) return null
  const keywords = (Array.isArray(options.inspect.keywords) ? options.inspect.keywords : [])
    .map((k) => String(k ?? '').trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 64)
  if (!keywords.length) return null
  return {
    action,
    keywords,
    placeholder: typeof g.placeholder === 'string' && g.placeholder.trim() ? g.placeholder : DEFAULT_PLACEHOLDER,
    mask: typeof g.mask === 'string' && g.mask ? g.mask : '***',
  }
}

/** guardMatcher 把关键词列表编译成一个大小写不敏感的正则；空列表给 null。 */
export function guardMatcher(keywords) {
  const parts = []
  for (const w of keywords || []) {
    const s = String(w ?? '').trim()
    if (s) parts.push(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  }
  return parts.length ? new RegExp(parts.join('|'), 'gi') : null
}

/** guardHits 返回 text 里命中的关键词（原文形式，去重）；没有给 []。 */
export function guardHits(text, keywords) {
  const re = guardMatcher(keywords)
  if (!re) return []
  const hits = []
  let m
  re.lastIndex = 0
  while ((m = re.exec(String(text ?? ''))) !== null) {
    if (m[0] && !hits.includes(m[0])) hits.push(m[0])
    if (m.index === re.lastIndex) re.lastIndex++
  }
  return hits
}

/** guardReplaceText 对一段文本做占位替换；没命中原样返回。 */
export function guardReplaceText(text, re, mask) {
  if (typeof text !== 'string' || !re) return text
  re.lastIndex = 0
  return text.replace(re, () => mask)
}

/**
 * guardHitInReply 判断一条整包回复里有没有命中关键词，返回命中的词（[]为没有）。
 * 覆盖四种协议的回复形状（与 lib/response.mjs 的 replyText 同一套，但不 import 它——
 * middleware 与 hooks 是两个宿主，这边保持自包含）。
 */
export function guardHitInReply(body, keywords) {
  const texts = []
  const push = (v) => { if (typeof v === 'string' && v) texts.push(v) }
  if (Array.isArray(body?.content)) for (const b of body.content) if (b?.type === 'text') push(b.text)
  if (Array.isArray(body?.choices)) for (const c of body.choices) push(c?.message?.content)
  if (Array.isArray(body?.output)) {
    for (const it of body.output) {
      if (it?.type === 'message' && Array.isArray(it.content)) for (const p of it.content) if (p?.type === 'output_text') push(p.text)
    }
  }
  if (Array.isArray(body?.candidates)) {
    for (const c of body.candidates) if (Array.isArray(c?.content?.parts)) for (const p of c.content.parts) push(p.text)
  }
  const hits = []
  for (const t of texts) for (const h of guardHits(t, keywords)) if (!hits.includes(h)) hits.push(h)
  return hits
}

/**
 * guardReplaceReply 按 replace 模式就地替换回复里的命中文字；返回是否改动。
 * 与 guardHitInReply 同一套槽位。
 */
export function guardReplaceReply(body, re, mask) {
  let changed = false
  const fix = (obj, k) => {
    if (obj && typeof obj[k] === 'string') {
      const u = guardReplaceText(obj[k], re, mask)
      if (u !== obj[k]) { obj[k] = u; changed = true }
    }
  }
  if (Array.isArray(body?.content)) for (const b of body.content) if (b?.type === 'text') fix(b, 'text')
  if (Array.isArray(body?.choices)) for (const c of body.choices) fix(c?.message, 'content')
  if (Array.isArray(body?.output)) {
    for (const it of body.output) {
      if (it?.type === 'message' && Array.isArray(it.content)) for (const p of it.content) if (p?.type === 'output_text') fix(p, 'text')
    }
  }
  if (Array.isArray(body?.candidates)) {
    for (const c of body.candidates) if (Array.isArray(c?.content?.parts)) for (const p of c.content.parts) fix(p, 'text')
  }
  return changed
}

/**
 * guardPlaceholderReply 构造 delete 模式的占位回复：形状跟着原回复走，
 * 只换正文文本，保留 id/model/role 等外壳字段，客户端不会因为形状突变而报错。
 */
export function guardPlaceholderReply(body, protocol, placeholder) {
  const text = String(placeholder ?? DEFAULT_PLACEHOLDER)
  const next = JSON.parse(JSON.stringify(body ?? {}))
  const put = (obj, k) => { if (obj && typeof obj[k] === 'string') obj[k] = text }
  if (Array.isArray(next.content)) for (const b of next.content) if (b?.type === 'text') put(b, 'text')
  if (Array.isArray(next.choices)) for (const c of next.choices) put(c?.message, 'content')
  if (Array.isArray(next.output)) {
    for (const it of next.output) {
      if (it?.type === 'message' && Array.isArray(it.content)) for (const p of it.content) if (p?.type === 'output_text') put(p, 'text')
    }
  }
  if (Array.isArray(next.candidates)) {
    for (const c of next.candidates) if (Array.isArray(c?.content?.parts)) for (const p of c.content.parts) put(p, 'text')
  }
  // 兜底：以上槽位一个都没碰到（未知形状）就按协议给最小占位，宁可粗也别把命中的原文放出去
  const touched =
    (Array.isArray(next.content) && next.content.some((b) => b?.type === 'text' && b.text === text)) ||
    (Array.isArray(next.choices) && next.choices.some((c) => c?.message?.content === text)) ||
    JSON.stringify(next).includes(text)
  if (!touched) {
    if (protocol === 'anthropic') next.content = [{ type: 'text', text }]
    else if (protocol === 'gemini') next.candidates = [{ content: { parts: [{ text }] } }]
    else if (protocol === 'responses') next.output = [{ type: 'message', content: [{ type: 'output_text', text }] }]
    else next.choices = [{ message: { role: 'assistant', content: text } }]
  }
  return next
}

/**
 * guardEventSlots 是流式事件里可读文本的槽位（与 lib/response.mjs 的 streamSlots
 * 同一套形状；middleware 宿主自包含，不 import Bun 侧文件）。
 */
export function guardEventSlots(ev) {
  const out = []
  if (!ev || typeof ev !== 'object') return out
  if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') out.push({ obj: ev.delta, key: 'text' })
  else if (ev.type === 'response.output_text.delta') out.push({ obj: ev, key: 'delta' })
  else if (Array.isArray(ev.choices)) {
    for (const c of ev.choices) if (c?.delta && typeof c.delta.content === 'string') out.push({ obj: c.delta, key: 'content' })
  } else if (Array.isArray(ev.candidates)) {
    for (const c of ev.choices) if (Array.isArray(c?.content?.parts)) for (const p of c.content.parts) if (typeof p?.text === 'string') out.push({ obj: p, key: 'text' })
  }
  return out
}

/**
 * guardEventEnd 判断一个流式事件是不是「流结束帧」（与 hooks.js 的 isEnd 同一套形状，
 * 再补三种 hooks 那版没有的收尾：Chat 的 finish_reason 在 choices[0] 上、
 * Gemini 的最后一块带 finishReason 在 candidates[0] 上、Anthropic 的
 * message_delta 带 delta.stop_reason——认不出结束帧，缓冲就永远不 flush，
 * 下一条回复会拼进上一条的残留里）。
 */
export function guardEventEnd(ev) {
  if (!ev || typeof ev !== 'object') return false
  return (
    ev.type === 'message_stop' ||
    ev.type === 'response.completed' ||
    ev.type === 'message_end' ||
    ev.type === 'chat.completed' ||
    ev.type === 'generation_stop' ||
    ev.finishReason !== undefined ||
    ev.finish_reason !== undefined ||
    (Array.isArray(ev.choices) && ev.choices.some((c) => c && (c.finish_reason !== undefined || c.finishReason !== undefined))) ||
    (Array.isArray(ev.candidates) && ev.candidates.some((c) => c && c.finishReason !== undefined)) ||
    (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason !== undefined) ||
    (ev.type === 'message_delta' && ev.delta && ev.delta.stopReason !== undefined)
  )
}

/**
 * guardEventBegin 判断一个流式事件是不是「新流开始」：
 * message_start（Anthropic）、response.created / response.in_progress（Responses）、
 * chat.completion 的首个块（choices[0].delta.role === 'assistant'）、
 * Gemini 的第一个 candidate 块（candidates[0].content.parts 且无前文）。
 * 用于结束时漏认后、下一条流开始时兜底放行残留缓冲。
 */
export function guardEventBegin(ev) {
  if (!ev || typeof ev !== 'object') return false
  if (ev.type === 'message_start' || ev.type === 'response.created' || ev.type === 'response.in_progress') return true
  if (Array.isArray(ev.choices) && ev.choices.some((c) => c?.delta?.role === 'assistant')) return true
  return false
}

/**
 * createStreamGuard 是 delete 模式的流式缓冲器：
 *
 * 流式回复的字节一旦发出就收不回来，所以「整条替换成占位」只能在发出前判定。
 * 把文本增量扣在缓冲里（onEvent 返回 null 丢弃该事件），直到流结束帧：
 *   - 缓冲里命中关键词 → 发一个带占位文本的结束事件（整体替换）；
 *   - 没命中 → 把缓冲原样补发回去（正常回复几乎无损地放行）。
 * 缓冲期间关键词跨 chunk 也能完整看见，修掉了逐事件掩码「词被切在两个事件里」的漏词。
 *
 * 缓冲上限：正常回复也整条压着不发，网关/客户端的超时压力全在我们这边，
 * 所以缓冲到 MAX 就当场判定——超限视为没命中，缓冲原样放行并停止缓冲
 * （此时残余关键词用掩码兜底替换，回退到旧行为）。
 */
export const GUARD_STREAM_MAX = 512 * 1024

/**
 * createStreamGuard 是 delete 模式的流式缓冲器（挂在 ctx.state 上，跨事件存活）：
 *
 *   - push(ev) 处理一个流式事件：
 *     - 返回 { ev, flush }  → 发 flush（放行积压 + 本事件）；
 *     - 返回 null           → 丢弃该事件（文本已进缓冲）；
 *     - 返回 undefined      → 原样放行。
 *   - flush() 把缓冲一次性放行。
 *
 * 命中判定与掩码/占位都做在缓冲文本上，不碰事件外壳。
 */
export function createStreamGuard(g) {
  const re = guardMatcher(g.keywords)
  if (!re) return null
  return {
    action: g.action,
    re,
    mask: g.mask,
    placeholder: g.placeholder,
    buffered: '',
    held: false, // 正在扣事件
    overflow: false, // 超过缓冲上限，放弃缓冲
  }
}

/** streamGuardHold 在 delete 模式下扣住一个文本事件，缓冲进 g.buffered：
 *  有文本槽位 → 清空槽位文本、返回 null（丢弃该事件）；
 *  没有文本槽位 → 返回 undefined（原样放行，message_start / content_block_stop 这类外壳事件不能丢）。 */
export function streamGuardHold(g, ev) {
  const slots = guardEventSlots(ev)
  if (!slots.length) return undefined
  for (const { obj, key } of slots) {
    if (typeof obj[key] !== 'string') continue
    g.buffered += obj[key]
    obj[key] = ''
  }
  g.held = true
  if (g.buffered.length > GUARD_STREAM_MAX) g.overflow = true
  return null
}
