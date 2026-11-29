/**
 * dsh-notify — Host half.
 *
 * Turns DSH's "someone needs you" moments into freedesktop desktop
 * notifications. Approvals and yes/no questions can be settled from the
 * notification buttons, but the in-page card stays available either way; a
 * notification failure never reaches the caller.
 */
import { notify, notifyWithAction, closeNotification, forget, shutdown } from './lib/notify.js'
import { revealHarness } from './lib/open.js'
import { installRevealRoute } from './lib/reveal.js'

export const name = 'dsh-notify'

const DEFAULTS = {
  appName: 'DeepSeek Harness',
  language: 'zh',
  separator: '',
  subjectSeparator: '',
  icon: '',
  notifyOnApproval: true,
  notifyOnQuestion: true,
  notifyOnTurnEnd: true,
  notifyOnError: true,
  notifyOnGoal: true,
  notifyOnAbort: false,
  includeSubagents: true,
  approvalTimeout: 0,
  questionTimeout: 0,
  turnTimeout: 8000,
  errorTimeout: 12000,
  goalTimeout: 8000,
  closeOnAnswer: true,
  openButton: true,
  answerFromNotification: true,
  maxBodyChars: 180,
}

const TEXT = {
  zh: {
    approve: '审批请求',
    question: '等待应询',
    done: '已完成',
    failed: '运行失败',
    truncated: '输出截断',
    blocked: '轮次终止',
    aborted: '取消轮次',
    goalDone: '目标完成',
    goalBlocked: '目标受阻',
    separator: '::',
    subject: '@',
    subagent: '子代理',
    open: '详情',
    approveOnce: '批准一次',
    reject: '不批准',
    doneBody: '打开 DSH 查看这一轮的结果。',
    errorBody: '这一轮以错误结束。',
    truncatedBody: '输出达到长度上限，这一轮提前结束。',
    blockedBody: '这一轮被停止。',
    abortedBody: '这一轮已取消。',
    goalDoneBody: '目标已标记完成。',
    goalBlockedBody: '目标受阻。',
    questions: (count) => `（共 ${count} 个问题）`,
  },
  en: {
    approve: 'Approval',
    question: 'Question',
    done: 'Finished',
    failed: 'Failed',
    truncated: 'Truncated',
    blocked: 'Stopped',
    aborted: 'Cancelled',
    goalDone: 'Goal done',
    goalBlocked: 'Goal blocked',
    separator: '::',
    subject: '@',
    subagent: 'Subagent',
    open: 'Details',
    approveOnce: 'Allow once',
    reject: 'Deny',
    doneBody: 'Open DSH to read this turn.',
    errorBody: 'The turn ended with an error.',
    truncatedBody: 'The output hit the length limit.',
    blockedBody: 'The turn was stopped.',
    abortedBody: 'The turn was cancelled.',
    goalDoneBody: 'The goal was marked complete.',
    goalBlockedBody: 'The goal is blocked.',
    questions: (count) => ` (${count} questions)`,
  },
}

/** One failed turn emits `agent/error` and then `turn/end`; only the first one notifies. */
const ERROR_DEDUPE_MS = 4000
/** A goal that completes during a turn makes the turn's own completion redundant. */
const GOAL_DEDUPE_MS = 5000

/**
 * Copy the known tunables out of a row config, ignoring unknown keys.
 * @param {unknown} input - raw row config.
 * @returns {typeof DEFAULTS} effective config.
 */
function normalizeConfig(input) {
  const config = { ...DEFAULTS }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return config
  for (const key of Object.keys(DEFAULTS)) {
    const value = input[key]
    if (value !== undefined && value !== null) config[key] = value
  }
  if (!Object.hasOwn(TEXT, config.language)) config.language = DEFAULTS.language
  return config
}

/** Intent kinds whose two options mean "go ahead" and "do not". */
const BINARY_INTENTS = new Set(['approval', 'plan-review'])

/**
 * Reduce an intent-tagged question to the yes/no pair a notification can offer.
 * Only these intents carry their semantics in `intent`; ordinary questions are
 * left to the in-page card.
 * @param {unknown} question - one AskUserQuestionItem.
 * @returns {{ id: string, approve: string, reject: string } | undefined} the pair, when present.
 */
function binaryDecision(question) {
  if (question === null || typeof question !== 'object' || typeof question.id !== 'string') return undefined
  const intent = question.intent
  if (intent === null || typeof intent !== 'object' || !BINARY_INTENTS.has(intent.kind)) return undefined
  const options = Array.isArray(question.options)
    ? question.options.filter((option) => option !== null && typeof option === 'object' && typeof option.label === 'string')
    : []
  if (options.length < 2) return undefined
  const approve = typeof intent.approve === 'string' && options.some((option) => option.label === intent.approve)
    ? intent.approve
    : options[0].label
  let reject
  if (typeof intent.reject === 'string' && options.some((option) => option.label === intent.reject)) {
    reject = intent.reject
  } else {
    reject = options.find((option) => option.label !== approve)?.label
  }
  if (typeof reject !== 'string' || reject === approve) return undefined
  return { id: question.id, approve, reject }
}

/**
 * Keep a button caption readable inside a notification action.
 * @param {string} label - the option label.
 * @returns {string} a bounded caption.
 */
function buttonLabel(label) {
  const value = String(label ?? '').trim()
  return value.length <= 24 ? value : `${value.slice(0, 23).trimEnd()}…`
}

/** Table row and table separator lines carry nothing useful in a notification. */
const TABLE_LINE = /^\|.*\|\s*$/
const TABLE_RULE = /^\|?[\s:|-]+\|?$/
const RULE_LINE = /^([-*_])\1{2,}$/
const HEADING_LINE = /^#{1,6}\s+/
const LIST_MARKER = /^([-*+]|\d+\.)\s+/
const QUOTE_MARKER = /^>\s?/

/**
 * Strip inline Markdown so a rendered paragraph reads as plain text.
 * @param {string} line - one source line.
 * @returns {string} the line without emphasis, links, code spans, or bare URLs.
 */
function cleanInline(line) {
  return line
    .replace(/!\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    // Drop a bare URL but keep the punctuation that followed it.
    .replace(/https?:\/\/\S+/g, (url) => url.match(/[.,;:!?，。；：！？、）】》]+$/)?.[0] ?? '')
    .replace(/\s+([，。；：！？、,.!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Collect the assistant content into its plain-text form, keeping line breaks
 * so the notification body can pick the first real paragraph.
 * @param {unknown} content - message content blocks.
 * @returns {string} text blocks joined by newlines.
 */
function blocksToText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Reduce a Markdown answer to the first plain paragraph, which is what a
 * notification can actually show: headings, tables, rules, and fenced code
 * are dropped, inline markers are stripped, and list markers disappear.
 * @param {unknown} markdown - assistant message text.
 * @param {number} max - maximum characters.
 * @returns {string} notification-sized plain text, possibly empty.
 */
function summarize(markdown, max) {
  const source = String(markdown ?? '').replace(/```[\s\S]*?```/g, '\n')
  const blocks = []
  let current = []
  const flush = () => {
    const line = current.join(' ').trim()
    if (line) blocks.push(line)
    current = []
  }
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) { flush(); continue }
    if (TABLE_LINE.test(line) || TABLE_RULE.test(line) || RULE_LINE.test(line) || HEADING_LINE.test(line)) {
      flush()
      continue
    }
    const cleaned = cleanInline(line.replace(QUOTE_MARKER, '').replace(LIST_MARKER, ''))
    if (cleaned) current.push(cleaned)
  }
  flush()
  return clamp(blocks[0] ?? '', max)
}

/**
 * Bound one free-form string without inventing line breaks.
 * @param {unknown} text - candidate body.
 * @param {number} max - maximum characters.
 * @returns {string} the bounded body.
 */
function clamp(text, max) {
  const value = String(text ?? '').trim()
  const limit = Number.isFinite(max) && max > 20 ? max : DEFAULTS.maxBodyChars
  if (value.length <= limit) return value
  return `${value.slice(0, limit - 1).trimEnd()}…`
}

/**
 * Pick the first available translation from a localized display record.
 * @param {unknown} record - record keyed by locale.
 * @param {readonly string[]} locales - preference order.
 * @returns {string | undefined} the selected text.
 */
function localized(record, locales) {
  if (record === null || typeof record !== 'object') return undefined
  for (const locale of locales) {
    const value = record[locale]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

/**
 * Read a human message out of an unknown error.
 * @param {unknown} error - error value.
 * @returns {string} best-effort message.
 */
function messageOf(error) {
  if (typeof error === 'string') return error
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return ''
}

/**
 * Install the notification listeners.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {unknown} rawConfig - row config from the patch layer.
 */
export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const text = TEXT[cfg.language]
  const separator = cfg.separator || text.separator
  const subjectSeparator = cfg.subjectSeparator || text.subject
  const sessionKeys = ['approval', 'question', 'turn', 'failure', 'goal']

  /** Latest text of the current turn, per session, for the completion body. */
  const lastAssistant = new Map()
  /** Session id → time of the last failure notification, to avoid the turn/end duplicate. */
  const lastErrorAt = new Map()
  /** Session id → time of the last completed-goal notification. */
  const lastGoalDoneAt = new Map()

  /** Host → page channel for switching the visible session; absent without a web server. */
  let reveal
  ctx.inject(['webServer'], (scope) => {
    reveal = installRevealRoute(scope)
  })

  const sessionOf = (agent) => {
    try { return agent?.id ? ctx.get('sessions')?.get?.(agent.id) : undefined } catch { return undefined }
  }

  const titleOf = (session) => {
    if (session) {
      try {
        const title = ctx.get('sessionTitle')?.get?.(session)?.title
        if (typeof title === 'string' && title.trim()) return title.trim()
      } catch { /* no title service: fall through */ }
    }
    return 'DSH'
  }

  /** A subagent notifies for the conversation it belongs to, not for itself. */
  const sessionNameOf = (session) => {
    if (!session) return 'DSH'
    const parentId = session.header?.parentSession
    if (session.header?.origin === 'subagent' && parentId !== undefined) {
      try {
        const parent = ctx.get('sessions')?.get?.(parentId)
        if (parent) return titleOf(parent)
      } catch { /* parent already gone */ }
    }
    return titleOf(session)
  }

  /** The subagent's own name, when the subagent service knows one. */
  const subagentLabelOf = (session) => {
    if (session?.header?.origin !== 'subagent') return undefined
    try {
      const agent = ctx.get('agents')?.get?.(session.id)
      const name = agent ? ctx.get('subagents')?.namesOf?.(agent)?.self : undefined
      if (typeof name === 'string' && name.trim()) return name.trim()
    } catch { /* provider without member names */ }
    const title = titleOf(session)
    if (title !== 'DSH') return title
    const short = String(session.id ?? '').slice(-4)
    return short || text.subagent
  }

  /**
   * Build the notification title: `状态::属性@会话::子代理`.
   * @param {string} label - state word.
   * @param {object | undefined} session - the session the event belongs to.
   * @param {string} [attribute] - optional first attribute, such as the tool name.
   * @returns {string} the title.
   */
  const titleFor = (label, session, attribute) => {
    const head = attribute ? `${label}${separator}${attribute}` : label
    const base = `${head}${subjectSeparator}${sessionNameOf(session)}`
    const subagent = subagentLabelOf(session)
    return subagent ? `${base}${separator}${subagent}` : base
  }

  const isQuietSubagent = (session) => session?.header?.origin === 'subagent' && !cfg.includeSubagents

  const send = (payload) => {
    void notify({
      appName: cfg.appName,
      icon: cfg.icon || undefined,
      ...payload,
    }).catch(() => {})
  }

  /** Attention items carry buttons; plain notices stay process-free. */
  const attention = (payload, actions) => {
    const base = { appName: cfg.appName, icon: cfg.icon || undefined, ...payload }
    const list = (Array.isArray(actions) ? actions : [])
      .filter((action) => action !== null && typeof action === 'object' && action.name && action.label)
    if (list.length === 0) return { id: notify(base), action: Promise.resolve(undefined) }
    return notifyWithAction({ ...base, actions: list })
  }

  /** Focus the Desktop app, then ask open pages to switch to this session. */
  const revealSession = (session) => {
    let url
    try {
      url = ctx.get('webApp')?.getAdvertisedUrl?.() ?? ctx.get('webServer')?.getOrigin?.()
    } catch { /* no web runtime in this profile */ }
    const parent = session?.header?.origin === 'subagent' ? session?.header?.parentSession : undefined
    const target = parent !== undefined ? String(parent) : session?.id !== undefined ? String(session.id) : undefined
    void revealHarness(typeof url === 'string' ? url : undefined)
    if (target !== undefined) reveal?.broadcast(target)
  }

  /** Handle the "details" button of a notification. */
  const handleAction = (delivery, session) => {
    void delivery.action.then((action) => {
      if (action === 'open') revealSession(session)
    })
  }

  ctx.on('approval/request', (request, next) => {
    // The in-page card stays available; a notification button may settle first.
    const outcome = next()
    outcome.catch(() => {})
    if (!cfg.notifyOnApproval || !request) return outcome
    const session = sessionOf(request.agent)
    const key = `approval:${request.agent?.id ?? 'unknown'}`
    const reason = localized(request.displayReason, ['zh', 'en'])
      ?? (typeof request.reason === 'string' ? cleanInline(request.reason) : '')
    const body = clamp(reason, cfg.maxBodyChars)
    const decided = cfg.answerFromNotification ? Promise.withResolvers() : undefined
    const actions = []
    if (decided !== undefined) {
      actions.push({ name: 'approve', label: text.approveOnce }, { name: 'reject', label: text.reject })
    }
    if (cfg.openButton) actions.push({ name: 'open', label: text.open })
    const delivery = attention({
      key,
      summary: titleFor(text.approve, session, request.toolName || 'tool'),
      body,
      urgency: 'critical',
      timeout: cfg.approvalTimeout,
      category: 'x-dsh.approval',
    }, actions)
    void delivery.action.then((action) => {
      if (action === 'approve') decided?.resolve('allowed-once')
      else if (action === 'reject') decided?.resolve('rejected')
      else if (action === 'open') revealSession(session)
    })
    const close = () => {
      void delivery.id.then((id) => {
        if (id !== undefined) void closeNotification(id, key)
      })
    }
    if (decided !== undefined) return Promise.race([outcome, decided.promise]).finally(close)
    if (cfg.closeOnAnswer) outcome.then(close, close)
    return outcome
  })

  ctx.on('user-questions/request', (request, next) => {
    // Delegate first: the in-page card must stay available either way.
    const answer = next()
    answer.catch(() => {})
    if (!cfg.notifyOnQuestion || !request) return answer

    const session = sessionOf(request.agent)
    const key = `question:${request.agent?.id ?? 'unknown'}`
    const questions = Array.isArray(request.questions) ? request.questions : []
    const first = questions[0]
    const decision = cfg.answerFromNotification && questions.length === 1
      ? binaryDecision(first)
      : undefined

    if (decision === undefined) {
      const questionText = typeof first?.question === 'string' ? cleanInline(first.question) : ''
      const extra = questions.length > 1 ? text.questions(questions.length) : ''
      const body = clamp(`${questionText}${extra}`.trim(), cfg.maxBodyChars)
      const delivery = attention({
        key,
        summary: titleFor(text.question, session),
        body,
        urgency: 'critical',
        timeout: cfg.questionTimeout,
        category: 'x-dsh.question',
      }, cfg.openButton ? [{ name: 'open', label: text.open }] : [])
      handleAction(delivery, session)
      if (cfg.closeOnAnswer) {
        const close = () => {
          void delivery.id.then((id) => {
            if (id !== undefined) void closeNotification(id, key)
          })
        }
        answer.then(close, close)
      }
      return answer
    }

    // A yes/no intent: the notification can settle the same request the card
    // shows, whichever the user reaches first.
    const questionText = localized(first.intent?.display?.question, ['zh', 'en'])
      ?? (typeof first.question === 'string' ? cleanInline(first.question) : '')
    const body = clamp(questionText, cfg.maxBodyChars)
    const decided = Promise.withResolvers()
    const actions = [
      { name: 'approve', label: buttonLabel(decision.approve) },
      { name: 'reject', label: buttonLabel(decision.reject) },
    ]
    if (cfg.openButton) actions.push({ name: 'open', label: text.open })
    const delivery = attention({
      key,
      summary: titleFor(text.question, session),
      body,
      urgency: 'critical',
      timeout: cfg.questionTimeout,
      category: 'x-dsh.question',
    }, actions)
    void delivery.action.then((action) => {
      if (action === 'approve') decided.resolve({ answers: [{ id: decision.id, selected: [decision.approve] }] })
      else if (action === 'reject') decided.resolve({ answers: [{ id: decision.id, selected: [decision.reject] }] })
      else if (action === 'open') revealSession(session)
    })
    const close = () => {
      void delivery.id.then((id) => {
        if (id !== undefined) void closeNotification(id, key)
      })
    }
    return Promise.race([answer, decided.promise]).finally(close)
  })

  const notifyTurnEnd = (session, event) => {
    const reason = event?.data?.reason
    const kind = reason?.kind
    if (!session || !kind || !cfg.notifyOnTurnEnd) return
    if (isQuietSubagent(session)) return

    const remembered = lastAssistant.get(session.id)
    // The body is prose only: an answer that opens with a table or a heading
    // still gets a readable first paragraph.
    const snippet = remembered && remembered.turn === event.data.turn
      ? summarize(remembered.text, cfg.maxBodyChars)
      : ''

    let label
    let body
    let urgency = 'normal'
    let timeout = cfg.turnTimeout
    let key = `turn:${session.id}`
    switch (kind) {
      case 'completed':
        // The goal notification already covers the turn that just completed it.
        if (Date.now() - (lastGoalDoneAt.get(session.id) ?? 0) < GOAL_DEDUPE_MS) return
        label = text.done
        body = snippet || text.doneBody
        break
      case 'error':
        // `agent/error` normally fires first for the same failure.
        if (Date.now() - (lastErrorAt.get(session.id) ?? 0) < ERROR_DEDUPE_MS) return
        lastErrorAt.set(session.id, Date.now())
        label = text.failed
        body = messageOf(reason.error) || snippet || text.errorBody
        urgency = 'critical'
        timeout = cfg.errorTimeout
        key = `failure:${session.id}`
        break
      case 'max-tokens':
        label = text.truncated
        body = snippet || text.truncatedBody
        break
      case 'blocked':
        label = text.blocked
        body = snippet || text.blockedBody
        break
      case 'aborted':
        if (!cfg.notifyOnAbort) return
        label = text.aborted
        body = snippet || text.abortedBody
        break
      default:
        return
    }

    send({
      key,
      summary: titleFor(label, session),
      body: clamp(body, cfg.maxBodyChars),
      urgency,
      timeout,
      category: 'x-dsh.turn',
    })
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    if (event.type === 'assistant/message') {
      const assistant = blocksToText(event.data?.message?.content)
      if (assistant) lastAssistant.set(session.id, { turn: event.data?.turn ?? -1, text: assistant })
      return
    }
    if (event.type === 'turn/end') notifyTurnEnd(session, event)
  })

  ctx.on('session/disposed', (session) => {
    if (!session) return
    lastAssistant.delete(session.id)
    lastErrorAt.delete(session.id)
    lastGoalDoneAt.delete(session.id)
    for (const prefix of sessionKeys) forget(`${prefix}:${session.id}`)
  })

  ctx.on('agent/error', (payload) => {
    if (!cfg.notifyOnError || !payload?.agent) return
    const id = payload.agent.id
    const session = sessionOf(payload.agent)
    if (isQuietSubagent(session)) return
    const now = Date.now()
    if (now - (lastErrorAt.get(id) ?? 0) < ERROR_DEDUPE_MS) return
    lastErrorAt.set(id, now)
    send({
      key: `failure:${id}`,
      summary: titleFor(text.failed, session),
      body: clamp(messageOf(payload.error) || text.errorBody, cfg.maxBodyChars),
      urgency: 'critical',
      timeout: cfg.errorTimeout,
      category: 'x-dsh.error',
    })
  })

  ctx.on('goal/changed', (payload) => {
    if (!cfg.notifyOnGoal || !payload?.agent || !payload.change) return
    const { agent, change } = payload
    const session = sessionOf(agent)
    if (isQuietSubagent(session)) return
    const goal = change.goal
    if (change.operation === 'complete') {
      lastGoalDoneAt.set(agent.id, Date.now())
      send({
        key: `goal:${agent.id}`,
        summary: titleFor(text.goalDone, session),
        body: clamp(goal?.objective ?? text.goalDoneBody, cfg.maxBodyChars),
        urgency: 'normal',
        timeout: cfg.goalTimeout,
        category: 'x-dsh.goal',
      })
    } else if (change.operation === 'block') {
      send({
        key: `goal:${agent.id}`,
        summary: titleFor(text.goalBlocked, session),
        body: clamp(goal?.blockedReason?.message ?? goal?.objective ?? text.goalBlockedBody, cfg.maxBodyChars),
        urgency: 'critical',
        timeout: cfg.errorTimeout,
        category: 'x-dsh.goal',
      })
    }
  })

  ctx.effect(() => () => shutdown(), 'dsh-notify: notification subprocesses')

  try {
    ctx.logger?.info?.(`[dsh-notify] armed: notify-send, app "${cfg.appName}", language "${cfg.language}"`)
  } catch { /* logging must not break activation */ }
}
