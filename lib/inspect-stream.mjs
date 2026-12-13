// 回复侧观测：onResponse（整包）与 onEvent（流式）共用的记录逻辑。
//
// 独立成文件而不是塞进 inspect.mjs：流式需要「每条回复一个累积器」，
// 与 inspect.mjs 的纯函数不同，而且 middleware.js 沙箱永远用不到它。
// 依旧只读不写回复本体，fail-open，观测出错绝不能弄坏一条正常回复。

import { appendInspect, matchKeywords, normalizeInspectOptions, PREVIEW_CHARS } from './inspect.mjs'
import { replyText, streamSlots, stripLeadingThink } from './response.mjs'

/** 整包回复：取可读文本，默认剥 think 后记录（命中守护占位时 keepThink=true 以免 <think> 占位被剥空）。 */
export function recordResponse(p, body, ctx, { keepThink = false, guarded = false } = {}) {
  const o = normalizeInspectOptions(ctx?.options)
  if (!o.enabled || !o.captureResponses) return
  const raw = replyText(body)
  const text = (keepThink ? raw : stripLeadingThink(raw)).slice(0, PREVIEW_CHARS)
  const hits = matchKeywords(text, o.keywords)
  const matches = guarded && !hits.length ? ['[已守护替换]'] : hits
  appendInspect(p, {
    at: Date.now(),
    side: 'response',
    agent: ctx?.agent || '',
    model: ctx?.model || '',
    protocol: ctx?.protocol || '',
    response: text,
    matches,
    ...(guarded ? { guarded: true } : {}),
    status: typeof ctx?.status === 'number' ? ctx.status : undefined,
  })
}

/**
 * createStreamRecorder 累积一条流式回复；流结束（closed）时落一条记录。
 *
 * 复用 onEvent 现成的 streamSlots 取文本槽位；ctx.state.purgeInspect 是
 * 「这条回复的累积状态」，跟 st.purge / st.purgeStream 一个生命周期。
 */
export function createStreamRecorder() {
  return {
    text: '',
    /** push 收一个事件的可读文本；永远返回 undefined（不改变事件流）。 */
    push(ev) {
      for (const { obj, key } of streamSlots(ev)) {
        if (typeof obj[key] === 'string') this.text += obj[key]
      }
    },
    /** close 在回复结束时调用：剥 think、截断、落盘。 */
    close(p, ctx) {
      const o = normalizeInspectOptions(ctx?.options)
      if (!o.enabled || !o.captureResponses) return
      const text = stripLeadingThink(this.text).slice(0, PREVIEW_CHARS)
      if (!text.trim()) return
      appendInspect(p, {
        at: Date.now(),
        side: 'response',
        agent: ctx?.agent || '',
        model: ctx?.model || '',
        protocol: ctx?.protocol || '',
        response: text,
        matches: matchKeywords(text, o.keywords),
      })
    },
  }
}

/** streamRecorderOf 从 ctx.state 拿（或建）这条回复的累积器。 */
export function streamRecorderOf(ctx) {
  const st = (ctx.state ??= {})
  if (!st.purgeInspect) st.purgeInspect = createStreamRecorder()
  return st.purgeInspect
}
