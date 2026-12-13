// 请求/回复观测：查看经过网关的请求内容，并按关键字匹配打标。
//
// 这是与 routing-trace（只存元数据）不同的一项功能：用户明确要求能看到
// 「agent 到底发了什么」。既有立场是不在 trace 里写 prompt 正文，所以观测
// 单独落在 state/inspect.json，且：
//   - 默认关闭：options.inspect.enabled !== true 时一个字节都不记；
//   - 只写本地 state 目录，绝不外发；
//   - 文本截断（PREVIEW_CHARS），环形缓冲有上限（MAX_RECORDS）；
//   - 失败一律 fail-open：记录过程出错不影响请求/回复本身。
//
// 匹配语义：把 system + messages（或回复可读文本）拼成一段，对关键字列表
// 做大小写不敏感的子串匹配；命中的关键字记进 record.matches。关键字不配
// 时只记录不打标——「查看内容」与「按关键字筛选」是同一份数据的两种用法。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 每条记录里请求/回复文本各截多少字符。2000 字符足够看清 system 开头与首条消息。 */
export const PREVIEW_CHARS = 2000
/** 环形缓冲上限：50 条足够回看最近一段流量，也不会让 inspect.json 无限膨胀。 */
export const MAX_RECORDS = 50
/** 单个关键字长度上限。 */
export const KEYWORD_MAX = 200

/** inspectPath 是观测记录的落盘位置（state 目录下）。 */
export const inspectPath = (p) => p?.stateDir ? join(p.stateDir, 'inspect.json') : ''

/** readInspect 读回观测记录；没有或坏了就当空的。 */
export function readInspect(p) {
  const file = inspectPath(p)
  if (!file || !existsSync(file)) return { records: [] }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return { records: Array.isArray(data?.records) ? data.records.slice(0, MAX_RECORDS) : [] }
  } catch {
    return { records: [] }
  }
}

/** appendInspect 追加一条记录并落盘（新在前）。失败静默：观测不能弄挂网关。 */
export function appendInspect(p, record) {
  const file = inspectPath(p)
  if (!file || !record || typeof record !== 'object') return
  try {
    const current = readInspect(p).records
    const next = [{ ...record, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` }, ...current].slice(0, MAX_RECORDS)
    mkdirSync(p.stateDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ records: next }, null, 2)}\n`, 'utf8')
  } catch {
    /* 落盘失败不影响请求 */
  }
}

/** matchKeywords 对文本做大小写不敏感的子串匹配，返回命中的关键字（去重）。 */
export function matchKeywords(text, keywords) {
  const s = String(text ?? '')
  if (!s) return []
  const hits = []
  for (const raw of Array.isArray(keywords) ? keywords : []) {
    const kw = String(raw ?? '').trim()
    if (!kw || kw.length > KEYWORD_MAX) continue
    if (hits.some((h) => h.toLowerCase() === kw.toLowerCase())) continue
    if (s.toLowerCase().includes(kw.toLowerCase())) hits.push(kw)
  }
  return hits
}

/**
 * markLastRequest 把最近一条 request 记录的 injected 标记改成给定值。
 *
 * inject/defer 发生在记录写入之后（观测先于路由判断），ctx.state 在直连调用里
 * 可能不存在，所以以「翻新盘上最后一条 side=request 的记录」为准。
 * 找不到就什么都不动：观测的任何失误都不能影响请求主流程。
 */
export function markLastRequest(p, injected) {
  const file = inspectPath(p)
  if (!file) return
  try {
    const current = readInspect(p).records
    const idx = current.findIndex((r) => r && r.side === 'request')
    if (idx < 0 || current[idx].injected === injected) return
    current[idx] = { ...current[idx], injected }
    mkdirSync(p.stateDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ records: current }, null, 2)}\n`, 'utf8')
  } catch {
    /* 翻新失败不影响请求 */
  }
}

/** normalizeInspectOptions 把 options.inspect 收敛成安全形状；默认关闭。 */
export function normalizeInspectOptions(options) {
  const o = options?.inspect && typeof options.inspect === 'object' ? options.inspect : {}
  return {
    enabled: o.enabled === true,
    captureResponses: o.captureResponses !== false,
    keywords: (Array.isArray(o.keywords) ? o.keywords : [])
      .map((k) => String(k ?? '').trim().slice(0, KEYWORD_MAX))
      .filter(Boolean)
      .slice(0, 32),
  }
}

/**
 * requestText 把请求体里「会发给模型的可读文本」拼成一段。
 *
 * 覆盖四种 protocol 的形状（与 rewrite.mjs 对应）：
 *   anthropic  顶层 system（串/块数组）+ messages
 *   chat       messages（system/developer/user/assistant 都算）
 *   responses  instructions + input 数组里的文本
 *   gemini     systemInstruction.parts + contents.parts
 * 未知形状尽量兜住：能取到多少算多少，取不到就空串。
 */
export function requestText(body) {
  if (!body || typeof body !== 'object') return ''
  const out = []
  const push = (v) => { const s = String(v ?? ''); if (s.trim()) out.push(s) }
  const pushBlocks = (blocks) => {
    if (!Array.isArray(blocks)) return
    for (const b of blocks) {
      if (typeof b === 'string') push(b)
      else if (b && typeof b === 'object') {
        push(b.text)
        // responses 的 input[].content[].text 这类嵌套块也要下钻
        if (Array.isArray(b.content)) pushBlocks(b.content)
      }
    }
  }
  const pushMessages = (msgs) => {
    if (!Array.isArray(msgs)) return
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue
      if (typeof m.content === 'string') push(m.content)
      else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (typeof part === 'string') push(part)
          else if (part && typeof part === 'object') push(part.text)
        }
      }
    }
  }

  // anthropic：system 在顶层
  if (typeof body.system === 'string') push(body.system)
  else if (Array.isArray(body.system)) pushBlocks(body.system)
  if (body.instructions !== undefined) push(body.instructions) // responses
  pushMessages(body.messages)
  // responses：input 可以是串或块数组
  if (typeof body.input === 'string') push(body.input)
  else if (Array.isArray(body.input)) pushBlocks(body.input)
  // gemini
  const sys = body.systemInstruction ?? body.system_instruction
  if (Array.isArray(sys?.parts)) pushBlocks(sys.parts)
  else if (typeof sys?.parts === 'string') push(sys.parts)
  if (Array.isArray(body.contents)) {
    for (const c of body.contents) if (Array.isArray(c?.parts)) pushBlocks(c.parts)
  }
  return out.join('\n').slice(0, PREVIEW_CHARS)
}

// ── 回复守护（guard）────────────────────────────────────────────────────────
//
// middleware（moejs 沙箱，写不了盘）在回复命中关键词后替换/删除它；hooks（Bun）
// 的 onResponse 看到的是处理后的回复——识别出「这是守护占位」就把命中记进
// state/guard.json，下一轮 onRequest 据此把上下文里那条旧回复换成重问提示。
// 这是钩子契约内「自动重新提问」的全部：网关一请求一次推理，没有钩子能当场重发。

/** GUARD_MARKER 是 middleware delete 模式的默认占位文案；识别它就知道回复被守护过。 */
export const GUARD_MARKER = '[该回复因命中关键词已被移除，请重新提问]'
/** guardStatePath 是命中记录的落盘位置。 */
export const guardStatePath = (p) => p?.stateDir ? join(p.stateDir, 'guard.json') : ''

/** readGuard 读上一次的命中记录；没有就 null。 */
export function readGuard(p) {
  const file = guardStatePath(p)
  if (!file || !existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && Array.isArray(data.matches) && data.matches.length ? data : null
  } catch {
    return null
  }
}

/** writeGuard 写命中记录；失败静默（守护不能弄挂网关）。 */
export function writeGuard(p, record) {
  const file = guardStatePath(p)
  if (!file) return
  try {
    mkdirSync(p.stateDir, { recursive: true })
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  } catch {
    /* 写不进去不影响请求 */
  }
}

/** clearGuard 清掉已消费的命中记录。 */
export function clearGuard(p) {
  const file = guardStatePath(p)
  if (!file || !existsSync(file)) return
  try {
    rmSync(file, { force: true })
  } catch {
    /* 清不掉下次还会再修一遍，无害 */
  }
}

/**
 * repairContext 在下一轮请求里消化上一次的命中：
 * 把 messages 里「正文就是守护占位」的那条 assistant 回复换成重问提示，
 * 让模型基于原问题重新作答而不是引用被删的内容。改了就返回 true。
 *
 * 占位识别：默认 GUARD_MARKER 前缀，或与 record.placeholder（用户自定义占位，
 * 记账时从 options 写进 guard.json）相等——middleware 换上的占位可能是自定义文案。
 * 只动「整条正文都是占位」的回复——替换模式（replace）只换词、
 * 回复还有正文，不值得重问，也不该动。
 */
export function repairContext(body, record) {
  if (!body || typeof body !== 'object' || !record) return false
  const placeholder = typeof record.placeholder === 'string' && record.placeholder.trim() ? record.placeholder.trim() : ''
  const isGuarded = (text) => {
    const t = String(text ?? '').trim()
    if (!t) return false
    if (t.startsWith(GUARD_MARKER) || t.endsWith(GUARD_MARKER)) return true
    return Boolean(placeholder && (t === placeholder || t.endsWith(placeholder)))
  }
  const hint =
    `[系统提示] 上一条回答因命中关键词（${record.matches.join('、')}）已被移除。` +
    '请基于用户最近的问题重新作答：不要复述或改写被移除回答的措辞，直接给出新的、不含这些关键词的回答。'
  let changed = false
  const fix = (content) => {
    if (typeof content === 'string') {
      if (isGuarded(content)) return hint
      return content
    }
    if (Array.isArray(content)) {
      let touched = false
      const next = content.map((part) => {
        if (part && typeof part.text === 'string' && isGuarded(part.text)) {
          touched = true
          return { ...part, text: hint }
        }
        return part
      })
      return touched ? next : content
    }
    return content
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (!m || m.role !== 'assistant') continue
      const next = fix(m.content)
      if (next !== m.content) { m.content = next; changed = true }
    }
  }
  // responses 协议：input 里 role: assistant 的条目
  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (!it || it.role !== 'assistant') continue
      if (typeof it.content === 'string') {
        if (isGuarded(it.content)) { it.content = hint; changed = true }
      } else if (Array.isArray(it.content)) {
        let touched = false
        const next = it.content.map((part) => {
          if (part && typeof part.text === 'string' && isGuarded(part.text)) {
            touched = true
            return { ...part, text: hint }
          }
          return part
        })
        if (touched) { it.content = next; changed = true }
      }
    }
  }
  // gemini 协议：contents 里 role: model 的条目
  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (!c || (c.role !== 'model' && c.role)) continue
      if (!Array.isArray(c.parts)) continue
      let touched = false
      const next = c.parts.map((part) => {
        if (part && typeof part.text === 'string' && isGuarded(part.text)) {
          touched = true
          return { ...part, text: hint }
        }
        return part
      })
      if (touched) { c.parts = next; changed = true }
    }
  }
  return changed
}
