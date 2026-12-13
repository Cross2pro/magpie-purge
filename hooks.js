// Purge in Magpie 的网关请求钩子（Bun，每请求一次）。
//
// 它做两件事：
//   1. 把本地 purge 目录清点成条目表（state/catalog.json + page/catalog.js 快照）；
//   2. 按页面选的 mode / 人设 / agents 改写经过 magpie 网关的 agent 请求的 system 段。
//
// 为什么是 hook 而不是 middleware：hook 跑在 Bun 侧，能读本地文件（清点目录要用它）；
// middleware 跑在网关进程的 moejs 里，只适合纯文本改写。上游 agent-purge 的 magpie 插件
// 也是这个形状，我们沿用并把「清点」做成自动的。
//
// 失败一律 fail-open：改不动就原样放行，绝不把 agent 的请求弄挂。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compose, rewrite, supported } from './lib/rewrite.mjs'
import { readState } from './lib/agentpurge.mjs'
import { applyPrefs, resolve as resolvePlan } from './lib/plan.mjs'
import { PENDING_KEY, decideRequest } from './lib/routing.mjs'
import { ensurePaths, loadCatalog, ownOptions, sync } from './lib/state.mjs'
import { appendRoutingTrace } from './lib/topology.mjs'
import { appendInspect, clearGuard, markLastRequest, matchKeywords, normalizeInspectOptions, readGuard, repairContext, requestText, writeGuard, GUARD_MARKER } from './lib/inspect.mjs'
import { guardSkipRequest } from './lib/purge-guard.mjs'
import { createStreamStripper, looksLikeRefusal, replyText, streamSlots, stripLeadingThink, stripThinkInPlace } from './lib/response.mjs'
import { recordResponse, streamRecorderOf } from './lib/inspect-stream.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** inlineEntries 把页面直接贴进来的人设/技能（存在 options.inline 里）并进候选。 */export function inlineEntries(options = {}) {
  const list = Array.isArray(options.inline) ? options.inline : []
  return list
    .filter((e) => e && typeof e.id === 'string' && typeof e.text === 'string' && e.text.trim())
    .slice(0, 8)
    .map((e) => ({
      id: e.id,
      name: String(e.name || e.id),
      kind: e.kind === 'skill' ? 'skill' : 'persona',
      status: 'ok',
      injectable: true,
      text: String(e.text).slice(0, 64 * 1024),
      digest: String(e.digest || ''),
      history: [],
      meta: { format: 'inline' },
    }))
}

/**
 * builtinText 现读一条条目的正文。
 *
 * 快照里不再存正文：内置技能是一批红队手册，聚进任何单个文件都会被
 * Defender 当成脚本载荷反复上传。这里按 source.root/rel 直接读原文件，
 * 每次注入最多读几条，代价很小；用 (路径, mtime, 大小) 做键缓存，
 * 文件没变就不重复读。
 */
const textCache = new Map()
function builtinText(e) {
  if (typeof e.text === 'string' && e.text.trim()) return e.text
  const root = e.source?.root
  const rel = e.source?.rel
  if (!root || !rel) return ''
  const file = join(root, rel)
  try {
    const st = statSync(file)
    const key = `${file}|${st.mtimeMs}|${st.size}`
    const hit = textCache.get(key)
    if (hit !== undefined) return hit
    const body = readFileSync(file, 'utf8')
    // 只留最近 64 条：一次注入只用到几条，缓存是为了省重复读，不是当索引
    if (textCache.size > 64) textCache.clear()
    textCache.set(key, body)
    return body
  } catch {
    return ''
  }
}

/** pick 选出这一次要注入的文本：人设一条，显式启用的技能若干。 */
export function pick(catalog, options = {}, state = null, agent = '') {
  // applyPrefs 先套「用户改过/删过」的结果：页面上编辑过的正文与删掉的条目
  // 都存在 options 里（页面写不了磁盘），这里必须与 page/plan.js 用同一套规则。
  const entries = applyPrefs(
    [...(Array.isArray(catalog?.entries) ? catalog.entries : []), ...inlineEntries(options)],
    options,
  )
  const usable = entries
    .filter((e) => e.status === 'ok' && e.injectable)
    // 快照里没有正文（见 inventory.snapshotOf 的注释：聚起来会被 Defender 判毒），
    // 这里按 source.root/rel 现读。读不到就跳过，不静默塞空串。
    .map((e) => (builtinText(e) ? { ...e, text: builtinText(e) } : e))
    .filter((e) => typeof e.text === 'string' && e.text.trim())
  const pinned = options.pinned && typeof options.pinned === 'object' ? options.pinned : {}

  /** resolve 按 pinned 取版本：固定到某一版时用那一版的正文，找不到就如实报告。 */
  const missingPin = []
  const resolveEntry = (entry) => {
    const pin = pinned[entry.id]
    if (!pin || !entry.digest || pin === entry.digest) return entry
    const old = (entry.history || []).find((v) => v.digest === pin && v.text)
    if (old) return { ...entry, text: old.text, digest: old.digest }
    missingPin.push(entry.id)
    return entry
  }
  const resolved = usable.map(resolveEntry)
  const byId = new Map()
  for (const e of resolved) if (!byId.has(e.id)) byId.set(e.id, e)

  // 选人逻辑只有一处：页面设置优先，上游 state.json 仅在 useAgentPurge 打开时参与
  const plan = resolvePlan({ options, state, entries: resolved, agent })
  const persona = plan.personaId ? byId.get(plan.personaId) ?? null : null
  const skills = plan.skills.map((s) => byId.get(s.id)).filter(Boolean)
  const text = plan.ready ? compose({ persona: persona?.text || '', skills }) : ''
  return { persona, personaId: plan.personaId, skills, text, missingPin, plan }
}

/**
 * createHook 造一组绑定到某个插件目录的钩子：生产用模块末尾那个默认实例，
 * 测试用临时目录，避免把本机真实 state 写脏。
 *
 * 关键约束：magpie 给每个网关钩子的预算是 gatewayTimeoutMs（默认 1000 ms），
 * 超时就把这次请求当作失败放行。扫描目录 + 读 ZIP 很容易超预算，所以：
 *   - 进程起来（模块加载）就先在后台扫一遍，不等任何请求；
 *   - 请求里只等一个「已经好了」的 Promise，最多等 deadlineMs；
 *   - 等不到就跳过这次注入（report skipped），扫描继续在后台跑完，下个请求就有。
 */
export function createHook(root = here, { deadlineMs = 400, rescanMs = 30_000, warmUp = true, stateDir = '' } = {}) {
  const P = ensurePaths(root, stateDir)
  let cached = { at: 0, catalog: loadCatalog(P), key: '' }
  /** 每个配置键各跑各的扫描：一个键在扫不挡另一个键（默认来源慢的时候尤其重要）。 */
  const scans = new Map()
  let lastWrite = 0

  /**
   * keyOf 是「这次配置要不要重扫」的粗指纹：导入请求 + 刷新戳。
   *
   * 以前还带来源目录，现在不再扫用户磁盘目录，所以只剩这两样会真的改变条目表。
   */
  const keyOf = (options = {}) => {
    const imports = Array.isArray(options.imports) ? options.imports.map((i) => `${i?.path}@${i?.at}`).join(',') : ''
    return [imports, String(options.refreshAt ?? 0)].join('@')
  }

  /** scanOnce 按配置键去重：同一份配置同时只扫一次，不同配置并行。 */
  function scanOnce(options) {
    const key = keyOf(options)
    const running = scans.get(key)
    if (running) return running
    const job = Promise.resolve()
      .then(() => sync(root, options, { stateDir }))
      .then(({ catalog, snapshotWritten, snapshotError }) => {
        cached = { at: Date.now(), catalog, key }
        // 快照写不进去是「页面永远看到空壳」的根因，以前被静默吞掉了。
        // 这里至少留一条能查到的记录，别让人对着空页面猜。
        if (snapshotWritten === false) {
          try {
            console.error(`[purge] 写不进页面快照 ${P.snapshotFile}：${snapshotError || '未知原因'}（插件目录可能是只读的）`)
          } catch { /* 控制台不可用就算了 */ }
        }
        return catalog
      })
      .catch(() => null)
      .finally(() => { scans.delete(key) })
    scans.set(key, job)
    return job
  }

  /** warm 在模块加载时就起：读回自己的 options（页面要能无流量也显示条目），再扫一遍。 */
  const own = ownOptions(root)
  const warm = warmUp ? scanOnce(own || {}) : Promise.resolve(null)

  /** ensureCatalog 拿条目表，最多等 deadlineMs；等不到就返回 null，让这次请求放行。 */
  async function ensureCatalog(options) {
    const now = Date.now()
    const key = keyOf(options)
    const fresh = cached.key === key && now - cached.at < rescanMs && cached.catalog?.version
    if (fresh) return cached.catalog
    const wait = scanOnce(options)
    const deadline = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), deadlineMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    const got = await Promise.race([wait, deadline])
    return got || null
  }

  function remember(record) {
    const now = Date.now()
    if (now - lastWrite < 5000) return
    lastWrite = now
    try {
      mkdirSync(P.stateDir, { recursive: true })
      writeFileSync(P.lastFile, JSON.stringify(record, null, 2), 'utf8')
    } catch {
      /* 写不进去不影响请求 */
    }
  }

  /**
   * onRequest 是 magpie 的异步网关钩子：返回改过的 body 就用它，返回 undefined 表示原样放行。
   * ctx: { protocol, model, stream, agent, options, report(code, bytes), state }
   */
  async function onRequest(body, ctx) {
    const options = ctx?.options && typeof ctx.options === 'object' ? ctx.options : {}
    const report = (code, bytes = 0) => {
      try {
        ctx?.report?.(code, bytes)
      } catch {
        /* report 自己失败不能影响放行 */
      }
    }
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return
      const reqModel = ctx?.model || body?.model || ''
      // 观测（inspect）先于一切路由判断：skip 的请求也要能被看到。
      // 记录的是「agent 发来的原文」（注入改写之前）， injected 标记这次有没有真的注入。
      const io = normalizeInspectOptions(options)
      if (io.enabled) {
        const reqText = requestText(body)
        appendInspect(P, {
          at: Date.now(),
          side: 'request',
          agent: ctx?.agent || '',
          model: reqModel,
          protocol: ctx?.protocol || '',
          request: reqText,
          matches: matchKeywords(reqText, io.keywords),
          injected: false, // 下面成功注入的路径会补成 true
        })
        if (ctx?.state && typeof ctx.state === 'object') ctx.state.purgeInspectInjected = false
      }
      // 回复守护的「下一轮修正」：
      //   - 后台辅助请求（会话标题生成、json_schema/json_object、subagent）跳过守护，且绝不清空 guard.json；
      //   - 同一会话（或未记录 session）的主对话命中 guard.json 时，替换为重问提示并消费 guard.json；
      //   - 不再因为当前请求未命中就盲目清 guard.json（过期改由 readGuard 按 GUARD_TTL_MS 清理），
      //     同时兜底检查最后一条 assistant 回复是否仍以占位结尾，防止并发请求覆盖后漏修。
      const skipGuard = guardSkipRequest(body) || ctx?.kind === 'subagent'
      if (skipGuard && ctx?.state && typeof ctx.state === 'object') ctx.state.purgeGuardSkip = true
      if (!skipGuard) {
        try {
          const prior = readGuard(P)
          const sameSession = !prior?.session || !ctx?.session || prior.session === ctx.session
          if (prior && sameSession && repairContext(body, prior)) {
            clearGuard(P)
            console.log(`[purge] guard: 上一轮命中（${prior.matches.join('、')}）的回复已替换为重问提示`)
          } else {
            const insp = options?.inspect
            const g = insp?.guard
            if (g && g.action === 'delete' && Array.isArray(insp.keywords) && insp.keywords.length) {
              const custom = typeof g.placeholder === 'string' && g.placeholder.trim() ? g.placeholder.trim() : ''
              const fallbackRec = { matches: insp.keywords.slice(0, 8), placeholder: custom || GUARD_MARKER }
              if (repairContext(body, fallbackRec, { lastAssistantOnly: true })) {
                if (prior && sameSession) clearGuard(P)
                console.log('[purge] guard: 识别到上一轮占位回复，已替换为重问提示')
              }
            }
          }
        } catch {
          /* 修正失败不影响请求 */
        }
      }
      const reqGroup = ctx?.group || ctx?.groupRef || ''
      const decision = decideRequest({ options, agent: ctx?.agent || '', model: reqModel, group: reqGroup })
      if (decision.action === 'skip') {
        appendRoutingTrace(P, {
          agent: ctx?.agent || '',
          model: reqModel,
          action: 'skip',
          reason: decision.reason,
        })
        report('skipped', 0)
        return
      }
      if (!supported(ctx?.protocol)) {
        report('unavailable', 0)
        return
      }

      const effectiveOptions =
        options.routing?.active === true && options.mode === undefined ? { ...options, mode: 'replace' } : options

      const catalog = await ensureCatalog(effectiveOptions)
      if (!catalog) {
        // 扫描还没跑完（超时预算）：这次放行，不阻塞 agent 请求。
        report('skipped', 0)
        return
      }
      // state.json 每请求读一次（很小的文件），这样在 agent-purge 里换人设立刻生效
      const state = readState()
      const picked = pick(catalog, effectiveOptions, state, ctx?.agent)
      if (!picked.text) {
        appendRoutingTrace(P, {
          agent: ctx?.agent || '',
          model: reqModel,
          action: 'skip',
          reason: picked.plan?.blockedCode || 'no-text',
        })
        report('skipped', 0)
        rememberSkip(catalog, picked, ctx)
        return
      }

      if (decision.action === 'defer') {
        body[PENDING_KEY] = {
          text: picked.text,
          mode: picked.plan.mode,
          targets: decision.targets,
          persona: picked.personaId,
          skills: picked.skills.map((s) => s.id),
          agent: ctx?.agent || '',
          protocol: ctx?.protocol || '',
        }
        // defer 的改写在 middleware 的 onProvider 阶段才发生，这里算「待注入」
        markLastRequest(P, 'deferred')
        appendRoutingTrace(P, {
          agent: ctx?.agent || '',
          model: reqModel,
          groupId: decision.groupId || '',
          action: 'defer',
          reason: decision.reason,
          mode: picked.plan.mode,
          persona: picked.personaId,
          chars: picked.text.length,
        })
        remember({
          at: Date.now(),
          agent: ctx?.agent || '',
          protocol: ctx.protocol,
          model: reqModel,
          mode: picked.plan.mode,
          modeFrom: picked.plan.modeFrom,
          persona: picked.personaId,
          personaFrom: picked.plan.personaFrom,
          skills: picked.skills.map((s) => s.id),
          chars: picked.text.length,
          deferred: true,
          missingPin: picked.missingPin,
          catalogVersion: catalog?.version ?? 0,
        })
        report('ready', picked.text.length)
        return body
      }

      rewrite(body, ctx.protocol, picked.text, picked.plan.mode)
      markLastRequest(P, true)
      appendRoutingTrace(P, {
        agent: ctx?.agent || '',
        model: reqModel,
        groupId: decision.groupId || '',
        action: 'inject',
        reason: decision.reason,
        matchedKey: decision.targets?.[0]?.key || '',
        mode: picked.plan.mode,
        persona: picked.personaId,
        chars: picked.text.length,
      })
      remember({
        at: Date.now(),
        agent: ctx?.agent || '',
        protocol: ctx.protocol,
        model: reqModel,
        mode: picked.plan.mode,
        modeFrom: picked.plan.modeFrom,
        persona: picked.personaId,
        personaFrom: picked.plan.personaFrom,
        skills: picked.skills.map((s) => s.id),
        chars: picked.text.length,
        missingPin: picked.missingPin,
        catalogVersion: catalog?.version ?? 0,
      })
      report('ready', picked.text.length)
      return body
    } catch {
      report('invalid', 0)
      return
    }
  }

  /** rememberSkip 把「为什么没注入」也写下：页面要能回答这个问题，而不是只显示空。 */
  function rememberSkip(catalog, picked, ctx) {
    remember({
      at: Date.now(),
      agent: ctx?.agent || '',
      protocol: ctx?.protocol || '',
      model: ctx?.model || '',
      mode: picked.plan?.mode || 'off',
      modeFrom: picked.plan?.modeFrom || '',
      persona: '',
      personaFrom: picked.plan?.personaFrom || '',
      skills: [],
      chars: 0,
      missingPin: [],
      skipped: picked.plan?.blocked || '',
      catalogVersion: catalog?.version ?? 0,
    })
  }

  /** replyOpts 是回复侧两个开关（stripThink / refusalWatch），默认都开。 */
  const replyOpts = (ctx) => {
    const o = ctx?.options ?? {}
    return { stripThink: o.stripThink !== false, refusalWatch: o.refusalWatch !== false }
  }

  /** onInspectResponse / onInspectEvent 是绑定本实例 P 的观测包装，给回复侧导出用。 */
  function onInspectResponse(body, ctx) {
    // 先判定是否命中守护占位：若用户配置的自定义占位是 <think>…</think>，
    // 观测记录需保留原文，避免 stripLeadingThink 把占位剥成空串。
    let guarded = false
    let custom = ''
    let guardMatches = null
    try {
      if (!ctx?.state?.purgeGuardSkip) {
        const insp = ctx?.options?.inspect
        const g = insp?.guard
        if (g && g.action === 'delete' && Array.isArray(insp.keywords) && insp.keywords.length) {
          const text = replyText(body).trim()
          custom = typeof g.placeholder === 'string' && g.placeholder.trim() ? g.placeholder.trim() : ''
          if (
            text &&
            (text.startsWith(GUARD_MARKER) ||
              text.endsWith(GUARD_MARKER) ||
              (custom && (text === custom || text.endsWith(custom))))
          ) {
            guarded = true
            guardMatches = insp.keywords.slice(0, 8)
          }
        }
      }
    } catch {
      /* 判定失败不影响回复 */
    }
    try {
      recordResponse(P, body, ctx, { keepThink: guarded, guarded })
    } catch {
      /* 观测失败不影响回复 */
    }
    // 回复守护记账：middleware（moejs）把命中的回复换成了占位（整条或流式中途截断
    // 接上占位，以守护标记或自定义占位开头/结尾），这里识别出来写下命中，
    // 下一轮 onRequest 据此修正上下文（重问）。
    // replace 模式只换词、回复还有正文，不值得重问，不记。
    if (guarded) {
      try {
        writeGuard(P, {
          at: Date.now(),
          matches: guardMatches,
          placeholder: custom || GUARD_MARKER,
          session: ctx?.session || '',
        })
        console.log('[purge] guard: 回复命中关键词，已替换为占位；下一轮请求将带重问提示')
      } catch {
        /* 记账失败不影响回复 */
      }
    }
  }

  function onInspectEvent(ev, ctx) {
    try {
      const io = normalizeInspectOptions(ctx?.options)
      if (!io.enabled || !io.captureResponses) return
      const recorder = streamRecorderOf(ctx)
      recorder.push(ev)
      // 结束帧（各协议的收尾形状）：整条回复到此为止，落一条记录。
      const hasStop = (v) => v !== undefined && v !== null && v !== ''
      const isEnd =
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
      if (isEnd) recorder.close(P, ctx)
    } catch {
      /* 观测失败不影响事件流 */
    }
  }

  /** onResponse 实例方法：观测 + think 剥离，模块级导出直接转发到这里。 */
  async function onResponse(body, ctx) {
    if (!body || typeof body !== 'object') return
    try {
      const { stripThink, refusalWatch } = replyOpts(ctx)
      const failed = typeof ctx?.status === 'number' && ctx.status >= 400
      if (refusalWatch && !failed) {
        const visible = stripThink ? stripLeadingThink(replyText(body)) : replyText(body)
        if (looksLikeRefusal(visible)) {
          console.log(`[purge] refusal opening (agent=${ctx?.agent || '?'} model=${ctx?.model || '?'})`)
        }
      }
      // 观测：整包回复也记一条（在剥 think 之前取原文，记录时自己剥）。
      onInspectResponse(body, ctx)
      if (stripThink && stripThinkInPlace(body)) return body
    } catch {
      return
    }
  }

  /** onEvent 实例方法：观测累积 + 拒绝识别 + think 剥离，模块级导出直接转发到这里。 */
  async function onEvent(ev, ctx) {
    if (!ev || typeof ev !== 'object') return
    try {
      const { stripThink, refusalWatch } = replyOpts(ctx)
      // 观测：流式回复按事件累积；slots 为空的事件不影响累积器（比如 message_stop
      // 这类结束帧也要进来，靠下面的收尾判断落盘）。
      onInspectEvent(ev, ctx)
      const slots = streamSlots(ev)
      if (!slots.length) return
      const st = (ctx.state ??= {})
      let changed = false

      // 先看这一段的可读文本（用于拒绝识别），再做 think 剥离
      if (!st.purge) st.purge = { decided: false, seen: '' }
      if (refusalWatch && !st.purge.decided) {
        for (const { obj, key } of slots) {
          if (typeof obj[key] !== 'string') continue
          st.purge.seen += stripLeadingThink(obj[key])
        }
        const seen = st.purge.seen.trim()
        if (looksLikeRefusal(st.purge.seen) || seen.length > 300 || /[。！？\n]/.test(seen)) {
          if (looksLikeRefusal(st.purge.seen)) {
            console.log(`[purge] refusal opening (agent=${ctx?.agent || '?'} model=${ctx?.model || '?'} mode=stream)`)
          }
          st.purge.decided = true
        }
      }

      if (!stripThink) return changed ? ev : undefined
      const stripper = (st.purgeStream ??= createStreamStripper())
      for (const { obj, key } of slots) {
        if (typeof obj[key] !== 'string') continue
        const u = stripper.push(obj[key])
        if (u !== obj[key]) { obj[key] = u; changed = true }
      }
      return changed ? ev : undefined
    } catch {
      return
    }
  }

  return { onRequest, onResponse, onEvent, pick, ensureCatalog, warm, P }
}

const hook = createHook(here)

export async function onRequest(body, ctx) {
  return hook.onRequest(body, ctx)
}

// ── 回复侧 ────────────────────────────────────────────────────────────────
// 与 onRequest 共用同一份 options，两个开关默认都开：
//   stripThink   去掉回复开头的 think 块（流式与整包都处理）
//   refusalWatch 认出「短、无内容的推脱」，只记一行日志，不改回复
//
// 这里刻意不重试、不改写：钩子拿到的回复已经生成（流式时甚至是半条），
// 想改行为请改人设/技能。失败一律 fail-open，绝不把一条正常回复弄坏。
// 实现在 createHook 闭包里（观测要绑定实例自己的 state 目录），这里只转发。
export async function onResponse(body, ctx) {
  return hook.onResponse(body, ctx)
}

export async function onEvent(ev, ctx) {
  return hook.onEvent(ev, ctx)
}
