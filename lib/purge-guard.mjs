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
    for (const c of ev.candidates) if (Array.isArray(c?.content?.parts)) for (const p of c.content.parts) if (typeof p?.text === 'string') out.push({ obj: p, key: 'text' })
  }
  return out
}

const hasStop = (v) => v !== undefined && v !== null && v !== ''

/**
 * guardResponsesSummarySlots 提取 OpenAI Responses 流式完成摘要事件上的整段文本槽位，
 * 避免 response.output_text.done / content_part.done / output_item.done / response.completed
 * 在流末把原始命中正文原样带回（gatewayReply 会优先采用 response.completed.response）。
 */
export function guardResponsesSummarySlots(ev) {
  const out = []
  if (!ev || typeof ev !== 'object') return out
  if (ev.type === 'response.output_text.done' && typeof ev.text === 'string') {
    out.push({ obj: ev, key: 'text' })
  } else if (ev.type === 'response.content_part.done' && ev.part && typeof ev.part.text === 'string') {
    out.push({ obj: ev.part, key: 'text' })
  } else if (ev.type === 'response.output_item.done' && Array.isArray(ev.item?.content)) {
    for (const p of ev.item.content) {
      if (p?.type === 'output_text' && typeof p.text === 'string') out.push({ obj: p, key: 'text' })
    }
  } else if (ev.type === 'response.completed' && Array.isArray(ev.response?.output)) {
    for (const it of ev.response.output) {
      if (it?.type === 'message' && Array.isArray(it.content)) {
        for (const p of it.content) {
          if (p?.type === 'output_text' && typeof p.text === 'string') out.push({ obj: p, key: 'text' })
        }
      }
    }
  }
  return out
}

/**
 * guardEventEnd 判断一个流式事件是不是「流结束帧」：
 * 注意 Chat/Gemini/Anthropic 进行中的事件常常显式带 `"finish_reason": null` /
 * `"stop_reason": null` / `""`，只有非空真值才算结束。
 */
export function guardEventEnd(ev) {
  if (!ev || typeof ev !== 'object') return false
  return (
    ev.type === 'message_stop' ||
    ev.type === 'response.completed' ||
    ev.type === 'message_end' ||
    ev.type === 'chat.completed' ||
    ev.type === 'generation_stop' ||
    hasStop(ev.finishReason) ||
    hasStop(ev.finish_reason) ||
    (Array.isArray(ev.choices) && ev.choices.some((c) => c && (hasStop(c.finish_reason) || hasStop(c.finishReason)))) ||
    (Array.isArray(ev.candidates) && ev.candidates.some((c) => c && hasStop(c.finishReason))) ||
    (ev.type === 'message_delta' && Boolean(ev.delta) && (hasStop(ev.delta.stop_reason) || hasStop(ev.delta.stopReason)))
  )
}

/**
 * createStreamGuard 是 delete 模式的零扣留只读跨 chunk 守卫（挂在 ctx.state 上，单次请求内存活）：
 *   - 正常文本零延迟、零扣留直接放行，只读保存最后 maxLen - 1 字符到 tail 用于跨 chunk 拼接判定；
 *   - 一旦命中关键词即置 tripped = true，就地截断并接上占位，后续文本增量直接丢弃（null），
 *     结构帧与结束帧永远原样放行，绝不破坏流终止。
 */
export function createStreamGuard(g) {
  const re = guardMatcher(g.keywords)
  if (!re) return null
  let maxLen = 1
  for (const k of g.keywords || []) {
    const len = String(k ?? '').length
    if (len > maxLen) maxLen = len
  }
  return {
    action: g.action,
    re,
    mask: g.mask,
    placeholder: g.placeholder,
    tail: '', // 只读滑窗尾巴（已发出的最后 maxLen - 1 字符，从不扣留）
    keep: maxLen - 1,
    tripped: false, // 已命中熔断：后续纯文本增量丢弃
    hasOutput: false,
  }
}

const HELPER_SYSTEM_RE = /You are naming a coding session|Please write a \d+-\d+ word title|Generate a (?:concise|short)[^.\n]{0,30}title/i

function systemTextOf(body) {
  if (!body || typeof body !== 'object') return ''
  if (typeof body.system === 'string') return body.system
  if (Array.isArray(body.system)) {
    return body.system.map((b) => (typeof b === 'string' ? b : (b?.text ?? ''))).join('\n')
  }
  if (typeof body.instructions === 'string') return body.instructions
  if (Array.isArray(body.messages)) {
    return body.messages
      .filter((m) => m && (m.role === 'system' || m.role === 'developer'))
      .map((m) =>
        typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('')
            : '',
      )
      .join('\n')
  }
  return ''
}

/**
 * guardSkipRequest 判断请求是否属于客户端内部辅助/严格 JSON 输出请求
 * （例如 Claude Code 的会话标题生成或 json_schema/json_object 约束输出）：
 * 对这类请求做回复截断/换占位会破坏 JSON 语法并引发客户端重试风暴。
 */
export function guardSkipRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const fmt = body.output_config?.format?.type || body.response_format?.type || body.text?.format?.type || ''
  if (fmt === 'json_schema' || fmt === 'json_object') return true
  if (body.generationConfig?.responseMimeType === 'application/json') return true
  const sys = systemTextOf(body)
  return Boolean(sys && HELPER_SYSTEM_RE.test(sys))
}
