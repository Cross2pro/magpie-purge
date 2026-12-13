// 网关侧路由组成员条件注入中间件（moejs，禁止导入任何 node:* 模块）。
//
// 职责分界：
//   - hooks.js（gatewayHooks，Bun）负责读人设/技能文件与决定「当前请求是否要直接注入，或延迟到供应商阶段筛选」；
//   - middleware.js（moejs，每条上游 provider 重试前执行 onProvider）负责按命中到的具体上游
//     provider/model 决定这一跳要不要执行 rewrite，并剥离临时标记键 __magpie_purge_pending__；
//   - 回复侧守护（onEvent / onResponse，本文件下半）按 options.inspect.guard 的模式处理
//     命中关键词的回复：replace 换占位符，delete 整条换占位回复。命中之后「下一轮重问」
//     由 hooks（Bun）侧完成：它看到替换后的回复会记下命中，下一轮 onRequest 修正上下文。
//
// 失败一律 fail-open：任何非预期输入都原样放行，绝不破坏正常对话。

import { rewrite, supported } from './lib/rewrite.mjs'
import { PENDING_KEY, matchProviderTarget } from './lib/routing.mjs'
import {
  createStreamGuard,
  guardEventSlots,
  guardEventEnd,
  guardHitInReply,
  guardMatcher,
  guardOptions,
  guardPlaceholderReply,
  guardReplaceReply,
  guardReplaceText,
  guardResponsesSummarySlots,
  guardSkipRequest,
} from './lib/purge-guard.mjs'

export function onRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  if (guardSkipRequest(body)) {
    if (ctx && typeof ctx === 'object') {
      if (!ctx.state || typeof ctx.state !== 'object') ctx.state = {}
      ctx.state.purgeGuardSkip = true
    }
  }
  if (!Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) return

  const pending = body[PENDING_KEY]
  delete body[PENDING_KEY]

  if (pending && typeof pending === 'object' && pending.text && pending.mode) {
    if (ctx && typeof ctx === 'object') {
      if (!ctx.state || typeof ctx.state !== 'object') ctx.state = {}
      ctx.state.purgePending = {
        ...pending,
        protocol: pending.protocol || ctx.protocol || '',
      }
    }
  }
  return body
}

export function onProvider(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  let bodyPending = null
  let stripped = false
  if (Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) {
    bodyPending = body[PENDING_KEY]
    delete body[PENDING_KEY]
    stripped = true
  }

  const pending = ctx?.state?.purgePending || bodyPending
  const proto = [ctx?.protocol, pending?.protocol, ctx?.provider?.protocol].find((p) => supported(p)) || ''
  if (!pending || typeof pending !== 'object' || !pending.text || !pending.mode || !proto) {
    return stripped ? body : undefined
  }

  const hit = matchProviderTarget(ctx?.provider, pending.targets)
  if (!hit) return stripped ? body : undefined

  rewrite(body, proto, pending.text, pending.mode)
  return body
}

// ── 回复侧守护（关键词命中处理）─────────────────────────────────────────
// options.inspect.guard: { action: 'replace'|'delete', keywords: [], placeholder?, mask? }
// 未配置 / 关键词为空 / 配置不完整时一律原样放行。
//
// 流式（onEvent）：
//   - replace 模式逐事件把命中文字换成掩码（含 Responses 完成摘要事件）；
//   - delete 模式采用「零扣留只读滑窗跨 chunk 检测 + 命中立即熔断换占位」：
//     正常回复零扣留、零延迟原样放行，仅在 ctx.state 维护只读尾巴（最长关键词 - 1 字符）
//     用于跨 chunk 拼接检测；一旦命中立即就地截断并接上占位，置 tripped = true 后
//     丢弃后续纯文本增量（保留结构帧、结束帧与非文本事件原样放行，绝不占用结束帧）；
//     Responses 协议的完成摘要事件同步替换为占位。
// 整包（onResponse）：delete 返回占位回复（整体替换），replace 就地替换。

export function onEvent(ev, ctx) {
  if (!ev || typeof ev !== 'object') return
  try {
    if (ctx?.state?.purgeGuardSkip) return
    const g = guardOptions(ctx?.options)
    if (!g) return
    if (g.action === 'delete') {
      if (ctx && typeof ctx === 'object' && (!ctx.state || typeof ctx.state !== 'object')) ctx.state = {}
      const st = ctx?.state ?? {}
      if (!st.purgeGuard) st.purgeGuard = createStreamGuard(g)
      const guard = st.purgeGuard
      if (!guard) return

      // OpenAI Responses 流末摘要事件（response.output_text.done / content_part.done /
      // output_item.done / response.completed）带整段正文；命中或已熔断时同步换成占位，
      // 保证客户端与 gatewayReply 拿到一致的占位回复。
      const summarySlots = guardResponsesSummarySlots(ev)
      if (summarySlots.length) {
        let hit = guard.tripped
        if (!hit) {
          for (const { obj, key } of summarySlots) {
            guard.re.lastIndex = 0
            if (guard.re.test(obj[key])) { hit = true; break }
          }
        }
        if (!hit) return undefined
        guard.tripped = true
        guard.tail = ''
        for (const { obj, key } of summarySlots) obj[key] = guard.placeholder
        return ev
      }

      if (guard.tripped) {
        const slots = guardEventSlots(ev)
        // 无文本槽位的外壳/结构/结束帧（content_block_stop / message_delta / message_stop /
        // 空 delta 的 finish_reason 等）永远原样放行，绝不破坏流终止。
        if (!slots.length) return undefined
        // Chat/Gemini 末帧若同时携带文本增量与 finish_reason/finishReason，清空文本并保留结束标志。
        if (guardEventEnd(ev)) {
          for (const { obj, key } of slots) {
            if (typeof obj[key] === 'string') obj[key] = ''
          }
          return ev
        }
        return null
      }

      const slots = guardEventSlots(ev)
      if (!slots.length) return undefined
      return streamGuardDelete(guard, ev, slots)
    }

    const re = guardMatcher(g.keywords)
    if (!re) return
    let changed = false
    for (const { obj, key } of [...guardEventSlots(ev), ...guardResponsesSummarySlots(ev)]) {
      if (typeof obj[key] !== 'string') continue
      const u = guardReplaceText(obj[key], re, g.mask)
      if (u !== obj[key]) { obj[key] = u; changed = true }
    }
    return changed ? ev : undefined
  } catch {
    return
  }
}

/**
 * streamGuardDelete 在未熔断时用只读滑窗拼接检测跨 chunk 关键词：
 *   - 未命中：不改动事件，仅更新只读 tail（不扣留任何字符）；
 *   - 命中：就地保留命中点前的安全前缀并接上 placeholder，置 tripped = true。
 */
function streamGuardDelete(guard, ev, slots) {
  let changed = false
  for (const { obj, key } of slots) {
    if (typeof obj[key] !== 'string') continue
    if (guard.tripped) {
      if (obj[key] !== '') { obj[key] = ''; changed = true }
      continue
    }
    const chunk = obj[key]
    if (!chunk) continue
    const tailLen = guard.tail.length
    const probe = guard.tail + chunk
    guard.re.lastIndex = 0
    const m = guard.re.exec(probe)
    if (m) {
      guard.tripped = true
      guard.tail = ''
      const localIdx = m.index - tailLen
      const safePrefix = localIdx > 0 ? chunk.slice(0, localIdx) : ''
      const hasPriorOutput = guard.hasOutput || safePrefix.length > 0
      const sep = hasPriorOutput && !safePrefix.endsWith('\n') ? '\n' : ''
      obj[key] = safePrefix + sep + guard.placeholder
      guard.hasOutput = true
      changed = true
    } else {
      guard.hasOutput = true
      guard.tail = guard.keep > 0 ? probe.slice(-guard.keep) : ''
    }
  }
  return changed ? ev : undefined
}

export function onResponse(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  try {
    if (ctx?.state?.purgeGuardSkip) return
    const g = guardOptions(ctx?.options)
    if (!g) return
    // 失败的回复（4xx/5xx）没有需要守护的内容
    if (typeof ctx?.status === 'number' && ctx.status >= 400) return
    if (g.action === 'replace') {
      const re = guardMatcher(g.keywords)
      if (!re) return
      return guardReplaceReply(body, re, g.mask) ? body : undefined
    }
    // delete：先确认真的命中（没命中原样放行，别把好回复换成占位）
    const hits = guardHitInReply(body, g.keywords)
    if (!hits.length) return
    return guardPlaceholderReply(body, ctx?.protocol || '', g.placeholder)
  } catch {
    return
  }
}
