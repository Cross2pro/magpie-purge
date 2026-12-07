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
  guardEventSlots,
  guardHitInReply,
  guardOptions,
  guardPlaceholderReply,
  guardReplaceReply,
  guardReplaceText,
  guardMatcher,
} from './lib/purge-guard.mjs'

export function onRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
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
// 流式（onEvent）：replace 模式逐事件替换命中文字（与 word-guard 同一限制：一个词
// 被切在两个事件里看不见）；delete 模式同样逐事件替换——整条流删不掉（网关把字节
// 直接转发，middleware 拿不到「重来一次」），替换成占位是契约内能做到的全部。
// 整包（onResponse）：delete 返回占位回复（整体替换），replace 就地替换。

export function onEvent(ev, ctx) {
  if (!ev || typeof ev !== 'object') return
  try {
    const g = guardOptions(ctx?.options)
    if (!g) return
    const re = guardMatcher(g.keywords)
    if (!re) return
    let changed = false
    for (const { obj, key } of guardEventSlots(ev)) {
      if (typeof obj[key] !== 'string') continue
      const u = guardReplaceText(obj[key], re, g.mask)
      if (u !== obj[key]) { obj[key] = u; changed = true }
    }
    return changed ? ev : undefined
  } catch {
    return
  }
}

export function onResponse(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  try {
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
