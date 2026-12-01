/**
 * Interactive decisions over MAX: approvals, agent questions, and inline
 * keyboard callbacks.
 *
 * DSH exposes two host waterfalls — `approval/request` and
 * `user-questions/request`. We register with `prepend`, immediately delegate
 * with `next()` (so the Web GUI keeps its card), and then race the MAX answer
 * against the GUI answer: whichever arrives first wins. The losing channel's
 * card is edited to say where the decision was made.
 *
 * Free-text answers are routed by a per-chat index of pending question tokens.
 * The index is LRU-bounded (500 chats) and an entry is dropped as soon as its
 * question is answered, aborted with the host request, or the plugin disposes,
 * so a long-lived instance cannot grow it without limit.
 */
import { randomUUID } from 'node:crypto'
import {
  formatApprovalCard,
  formatApprovalResult,
  formatQuestionCard,
  truncate,
} from './cards.mjs'
import { PRIORITY } from './limits.mjs'
import { classifyAutonomyDecision } from './autonomy.mjs'
import { createLruMap } from './lru.mjs'
import { isTopLevelSession } from './session-kind.mjs'
import { targetQuery } from './target.mjs'

const APPROVAL_TARGET = 'approval/request'

/** Chat -> pending question tokens. Bounded: old chats are evicted LRU. */
const QUESTIONS_BY_CHAT_MAX = 500

/** What a pending card is edited to when the plugin is torn down mid-flight. */
const STALE_CARD_TEXT = {
  approval: '♻️ **Плагин перезагружен** — прими решение в GUI.',
  question: '♻️ **Плагин перезагружен** — ответь в GUI.',
}

/** Question timeout when neither `questionTimeoutMs` nor `approvalTimeoutMs` is set. */
const QUESTION_TIMEOUT_FALLBACK_MS = 120000

function callbackButton(text, payload) {
  return { type: 'callback', text, payload: JSON.stringify(payload) }
}

function keyboard(rows) {
  return [{ type: 'inline_keyboard', payload: { buttons: rows } }]
}

/**
 * @param {object} options
 * @param {object} options.client - MAX transport client.
 * @param {object} options.config - normalized plugin config.
 * @param {object} options.logger - cordis logger.
 * @param {{chatId?: string, userId?: string}} options.target - send target.
 * @param {(session: object|undefined) => (string|undefined)} options.resolveTitle
 */
export function createInteractions({ client, config, logger, target, resolveTitle, state, audit, resolveAutonomy } = {}) {
  /** token -> pending interaction */
  const pending = new Map()
  /** chat key -> Set<token> for text-answered questions (LRU-bounded, see below) */
  const questionsByChat = createLruMap({ max: QUESTIONS_BY_CHAT_MAX })
  let disposed = false

  const enabled = config?.interactive !== false
  const approvalChannel = config?.approvalChannel ?? 'both'
  const questionChannel = config?.questionChannel ?? 'both'
  function approvalTimeoutMs() {
    return Math.max(0, Number(config?.approvalTimeoutMs) || 0)
  }
  /**
   * Questions share the approval timeout unless a dedicated one is configured:
   * `questionTimeoutMs` wins, then `approvalTimeoutMs`, then two minutes.
   * `0` disables the timer; dispose/abort still settle the pending record.
   */
  function questionTimeoutMs() {
    const value = config?.questionTimeoutMs ?? config?.approvalTimeoutMs ?? QUESTION_TIMEOUT_FALLBACK_MS
    return Math.max(0, Number(value) || 0)
  }
  const rememberTools = new Set(Array.isArray(config?.approvalRememberTools) ? config.approvalRememberTools : [])
  const rememberMs = Math.max(1000, Number(config?.approvalRememberMs) || 60 * 60 * 1000)

  function chatKey(chatId) {
    return String(chatId ?? target?.chatId ?? target?.userId ?? 'default')
  }

  async function sendCard(text, rows, extraAttachments = []) {
    const params = {
      ...targetQuery(target),
      text,
      format: config?.format,
      notify: config?.notify,
      disableLinkPreview: true,
      priority: PRIORITY.critical,
    }
    const attachments = []
    if (rows) attachments.push(...keyboard(rows))
    if (Array.isArray(extraAttachments) && extraAttachments.length > 0) attachments.push(...extraAttachments)
    if (attachments.length > 0) params.attachments = attachments
    const response = await client.sendMessage(params)
    return response?.message?.body?.mid
  }

  async function editCard(messageId, text, rows) {
    if (!messageId) return
    try {
      await client.editMessage({
        messageId,
        text,
        format: config?.format,
        attachments: rows ?? [],
      })
    } catch (error) {
      logger?.debug?.('cannot edit MAX card: %s', error?.message || String(error))
    }
  }

  function addQuestionToken(record) {
    const key = chatKey(record.chatId)
    const set = questionsByChat.get(key) ?? new Set()
    set.add(record.token)
    questionsByChat.set(key, set)
  }

  function dropQuestionToken(record) {
    const key = chatKey(record.chatId)
    const set = questionsByChat.get(key)
    if (!set) return
    set.delete(record.token)
    if (set.size === 0) questionsByChat.delete(key)
  }

  function answersArray(record) {
    return record.questions.map((question) => {
      const answer = record.answers.get(question.id) ?? { selected: [] }
      const item = { id: question.id, selected: answer.selected ?? [] }
      if (answer.custom) item.custom = answer.custom
      return item
    })
  }

  function allAnswered(record) {
    return record.questions.every((question) => record.answers.has(question.id))
  }

  /**
   * Terminal bookkeeping shared by approvals and questions.
   *
   * Exactly one path may settle a record: the race winner, a MAX callback, an
   * abort, the timeout timer or dispose. The `settled`/`audited` guards make
   * the later paths no-ops, so a record never writes a second audit entry,
   * edits a truthful card into a fake one or resolves the host promise twice.
   *
   * @param {object} record pending interaction.
   * @param {string} outcome terminal outcome (`allowed-once`, `rejected`,
   *   `cancelled`, `unavailable`, `answered`, `timeout`, `gui`).
   * @param {{writeAudit?: boolean, source?: string}} [options]
   * @returns {boolean} true when this call settled the record.
   */
  function settle(record, outcome, { writeAudit = false, source } = {}) {
    if (!record || record.settled) return false
    record.settled = true
    record.outcome = outcome
    if (record.timer) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
    pending.delete(record.token)
    state?.removePendingCard?.(record.token)
    if (record.kind === 'question') dropQuestionToken(record)
    if (writeAudit && !record.audited) {
      record.audited = true
      if (record.kind === 'approval') audit?.approve?.({ tool: record.toolName, outcome, source })
      else audit?.question?.({ outcome, source, questions: record.questions.length })
    }
    if (record.kind === 'approval') record.resolve(outcome)
    else record.resolve({ answers: answersArray(record) })
    return true
  }

  /**
   * Settle every pending interaction exactly once and mark its card stale.
   * `dispose()` uses this; it is also exposed so the host (or a test) can drop
   * pending cards deliberately.
   * @returns {number} number of settled records.
   */
  function cancelAll() {
    const records = [...pending.values()]
    for (const record of records) {
      if (!settle(record, 'cancelled')) continue
      if (record.messageId) void editCard(record.messageId, STALE_CARD_TEXT[record.kind])
    }
    pending.clear()
    questionsByChat.clear()
    return records.length
  }

  // ── approvals ────────────────────────────────────────────────────────────

  async function handleApproval(request, next) {
    if (!enabled || disposed) return next()
    if (!isTopLevelSession(request?.agent?.session)) return next()
    const toolName = request?.toolName

    if (typeof resolveAutonomy === 'function' && toolName) {
      try {
        const policy = await resolveAutonomy(request?.agent?.session, request)
        // `auto` may only act on a session matched by explicit identity
        // (targetSessionId / involvedSessionIds / sessionId). A title+time
        // match is not enough to silently approve arbitrary tools on an
        // unrelated session: fall through to the normal MAX/GUI confirmation.
        if (policy?.mode === 'auto' && policy.identityVerified !== true) {
          logger?.warn?.(
            'MAX autonomy auto policy declined for %s: session identity not verified (schedule %s)',
            toolName,
            policy.scheduleId,
          )
        } else if (policy?.mode) {
          // Read-only denies network egress unless the plugin config opts in
          // (`readOnlyNetwork: true`, default false).
          const decision = classifyAutonomyDecision(policy.mode, toolName, {
            allowNetwork: config?.readOnlyNetwork === true,
          })
          if (decision.action === 'allow' || decision.action === 'deny') {
            audit?.write?.({
              kind: 'autonomy',
              scheduleId: policy.scheduleId,
              scheduleTitle: policy.title,
              mode: policy.mode,
              tool: toolName,
              outcome: decision.action === 'allow' ? 'allowed-once' : 'rejected',
              reason: decision.reason,
            })
            logger?.info?.(
              'MAX autonomy %s for %s on schedule %s (%s)',
              policy.mode,
              toolName,
              policy.scheduleId,
              decision.action,
            )
            return decision.action === 'allow' ? 'allowed-once' : 'rejected'
          }
        }
      } catch (error) {
        logger?.warn?.('cannot resolve MAX autonomy policy: %s', error?.message || String(error))
      }
    }

    if (approvalChannel === 'gui') return next()
    if (typeof client.sendMessage !== 'function') return next()
    // A remembered scope answers before a card is created; the GUI never sees it.
    const rule = state?.approvalRuleFor?.(toolName)
    if (rule) {
      audit?.approve?.({ tool: toolName, outcome: 'allowed-once', source: 'rule' })
      logger?.info?.('MAX approval auto-allowed by rule for %s until %s', toolName, new Date(rule.until).toISOString())
      return 'allowed-once'
    }

    const guiPromise = next()
    const token = randomUUID()
    const title = resolveTitle?.(request?.agent?.session)
    const displayReason =
      request?.displayReason?.ru ??
      request?.displayReason?.en ??
      Object.values(request?.displayReason ?? {})[0]
    const text = formatApprovalCard({
      title,
      toolName,
      reason: displayReason ?? request?.reason,
      callId: request?.callId,
    })

    const rows = [
      [callbackButton('✅ Разрешить', { t: 'ap', tk: token, v: 'allow' })],
      [callbackButton('❌ Отклонить', { t: 'ap', tk: token, v: 'deny' })],
    ]
    if (toolName && rememberTools.has(toolName)) {
      rows.push([callbackButton('♾️ Разрешить и запомнить', { t: 'ap', tk: token, v: 'allow-always' })])
    }

    let messageId
    try {
      messageId = await sendCard(text, rows)
    } catch (error) {
      logger?.warn?.('cannot send approval card to MAX: %s', error?.message || String(error))
      return guiPromise
    }

    const record = {
      kind: 'approval',
      token,
      messageId,
      chatId: target?.chatId,
      toolName,
      resolve: undefined,
      settled: false,
      audited: false,
      outcome: undefined,
      timer: undefined,
    }
    const chatPromise = new Promise((resolve) => {
      record.resolve = resolve
    })
    pending.set(token, record)
    state?.addPendingCard?.({ token, kind: 'approval', messageId, chatId: target?.chatId })

    // The timer settles the record itself (through the same guard as the answer
    // paths), so a timeout can never race a late callback into a second audit
    // entry or a second card edit.
    const timeoutMs = approvalTimeoutMs()
    if (timeoutMs > 0) {
      record.timer = setTimeout(() => {
        if (!settle(record, 'rejected', { writeAudit: true, source: 'timeout' })) return
        void guiPromise.catch(() => {})
        void editCard(messageId, formatApprovalResult({ outcome: 'rejected', toolName, by: 'timeout' }))
        logger?.warn?.('MAX approval timed out after %d ms for %s (rejected)', timeoutMs, toolName)
      }, timeoutMs)
      record.timer.unref?.()
    }

    const onAbort = () => {
      // Settle and audit exactly once; the race below then returns the recorded
      // outcome without touching the card again.
      if (!settle(record, 'cancelled', { writeAudit: true, source: 'abort' })) return
      void editCard(messageId, formatApprovalResult({ outcome: 'cancelled', toolName }))
    }
    request?.signal?.addEventListener?.('abort', onAbort, { once: true })
    if (request?.signal?.aborted) onAbort()

    // The plugin was torn down while the card was being sent: `dispose()` could
    // not see this record yet, so settle it here instead of leaking it.
    if (disposed) {
      void guiPromise.catch(() => {})
      if (settle(record, 'cancelled')) void editCard(messageId, STALE_CARD_TEXT.approval)
      request?.signal?.removeEventListener?.('abort', onAbort)
      return 'cancelled'
    }

    try {
      const guiOutcome = guiPromise.then(
        (outcome) => ({ from: 'gui', outcome }),
        (error) => ({ from: 'gui-error', error }),
      )
      const winner = await Promise.race([
        chatPromise.then((outcome) => ({ from: 'chat', outcome })),
        guiOutcome,
      ])
      if (winner.from === 'chat') {
        // A MAX callback, an abort or the timeout timer settled the record and
        // already wrote its single audit entry and card edit.
        void guiPromise.catch(() => {})
        return record.outcome ?? winner.outcome
      }
      if (record.settled) {
        void guiPromise.catch(() => {})
        return record.outcome ?? 'cancelled'
      }
      if (winner.from === 'gui-error') {
        settle(record, 'unavailable', { writeAudit: true, source: 'gui-error' })
        await editCard(messageId, formatApprovalResult({ outcome: 'unavailable', toolName }))
        throw winner.error
      }
      settle(record, winner.outcome, { writeAudit: true, source: 'gui' })
      await editCard(messageId, formatApprovalResult({ outcome: winner.outcome, toolName, by: 'gui' }))
      return winner.outcome
    } finally {
      if (record.timer) clearTimeout(record.timer)
      pending.delete(token)
      state?.removePendingCard?.(token)
      request?.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  // ── questions ────────────────────────────────────────────────────────────

  function renderQuestionCard(record) {
    return formatQuestionCard({ questions: record.questions, answered: record.answers.size })
  }

  /** Plan-mode review arrives through `user-questions` with intent.kind = plan-review. */
  function planQuestionOf(record) {
    const question = record?.questions?.[0]
    return question?.intent?.kind === 'plan-review' ? question : undefined
  }

  function planLabels(record) {
    const question = planQuestionOf(record)
    const options = Array.isArray(question?.options) ? question.options : []
    const approve = question?.intent?.approve ?? options[0]?.label ?? 'Approve'
    const keep = options.find((option) => option?.label !== approve)?.label ?? 'Keep planning'
    return { approve, keep }
  }

  /** Upload the full plan as a .md file; returns the attachment list (best effort). */
  async function planFileAttachments(record) {
    const question = planQuestionOf(record)
    const plan = String(question?.detail ?? '')
    if (plan === '' || typeof client.uploadMedia !== 'function') return []
    try {
      const uploaded = await client.uploadMedia({
        buffer: Buffer.from(plan, 'utf8'),
        filename: 'plan.md',
        type: 'file',
      })
      if (!uploaded?.token) return []
      return [{ type: 'file', payload: { token: uploaded.token } }]
    } catch (error) {
      logger?.warn?.('cannot upload plan.md to MAX: %s', error?.message || String(error))
      return []
    }
  }

  function renderPlanCard(record) {
    const question = planQuestionOf(record)
    const plan = String(question?.detail ?? '')
    const header = question?.header ? `${question.header}: ` : ''
    const lines = ['🧭 **Review плана**', '']
    lines.push(`${header}${question?.question ?? ''}`)
    lines.push('')
    lines.push(truncate(plan, 1800))
    if (plan.length > 1800) lines.push('', '📄 Полный план — в файле `plan.md`.')
    return lines.join('\n')
  }

  function isPlanReview(record) {
    return planQuestionOf(record) !== undefined
  }

  function planAnswerText(record, answer) {
    const { approve } = planLabels(record)
    const selected = answer?.selected?.[0]
    if (selected === approve) return '✅ **План одобрен** — выходим из режима плана.'
    if (answer?.custom) return `📝 **Фидбек отправлен агенту:**\n\n${truncate(answer.custom, 800)}`
    return '📝 **Остаёмся в режиме плана** — правь план дальше.'
  }

  function optionRows(record) {
    if (record.questions.length !== 1) return undefined
    const question = record.questions[0]
    if (question?.multiSelect) return undefined
    const options = Array.isArray(question?.options) ? question.options : []
    if (options.length === 0 || options.length > 8) return undefined
    return options.map((option, index) => [
      callbackButton(truncate(option?.label ?? `Вариант ${index + 1}`, 60), {
        t: 'q',
        tk: record.token,
        oi: index,
      }),
    ])
  }

  async function handleQuestions(request, next) {
    const guiPromise = next()
    if (!enabled || disposed) return guiPromise
    if (questionChannel === 'gui') return guiPromise
    if (!isTopLevelSession(request?.agent?.session)) return guiPromise
    if (typeof client.sendMessage !== 'function') return guiPromise

    const questions = Array.isArray(request?.questions) ? request.questions : []
    if (questions.length === 0) return guiPromise

    const token = randomUUID()
    const record = {
      kind: 'question',
      token,
      chatId: target?.chatId,
      questions,
      answers: new Map(),
      messageId: undefined,
      resolve: undefined,
      settled: false,
      audited: false,
      outcome: undefined,
      timer: undefined,
    }

    try {
      if (isPlanReview(record)) {
        const attachments = await planFileAttachments(record)
        try {
          record.messageId = await sendCard(renderPlanCard(record), optionRows(record), attachments)
        } catch (error) {
          // Some clients reject a file + inline keyboard in one message; the
          // review card alone is still useful.
          logger?.warn?.('cannot send plan.md with the review card, retrying without the file: %s', error?.message || String(error))
          record.messageId = await sendCard(renderPlanCard(record), optionRows(record))
        }
      } else {
        record.messageId = await sendCard(renderQuestionCard(record), optionRows(record))
      }
    } catch (error) {
      logger?.warn?.('cannot send question card to MAX: %s', error?.message || String(error))
      return guiPromise
    }

    const chatPromise = new Promise((resolve) => {
      record.resolve = resolve
    })
    pending.set(token, record)
    state?.addPendingCard?.({ token, kind: 'question', messageId: record.messageId, chatId: target?.chatId })
    addQuestionToken(record)

    // Questions are bounded in time too: an unanswered card must not keep the
    // host request (and the agent turn) pending forever. `0` disables the timer;
    // dispose/abort still clean the record up.
    const timeoutMs = questionTimeoutMs()
    if (timeoutMs > 0) {
      record.timer = setTimeout(() => {
        if (!settle(record, 'timeout', { writeAudit: true, source: 'timeout' })) return
        void guiPromise.catch(() => {})
        void editCard(record.messageId, '⏳ **Вопрос истёк** — ответь в GUI.')
        logger?.warn?.('MAX question timed out after %d ms, answering from GUI', timeoutMs)
      }, timeoutMs)
      record.timer.unref?.()
    }

    const onAbort = () => {
      if (!settle(record, 'cancelled', { writeAudit: true, source: 'abort' })) return
      void editCard(record.messageId, '⏹ **Вопрос отменён** — ответь в GUI.')
    }
    request?.signal?.addEventListener?.('abort', onAbort, { once: true })
    if (request?.signal?.aborted) onAbort()

    if (disposed) {
      void guiPromise.catch(() => {})
      if (settle(record, 'cancelled')) void editCard(record.messageId, STALE_CARD_TEXT.question)
      request?.signal?.removeEventListener?.('abort', onAbort)
      return { answers: answersArray(record) }
    }

    try {
      const guiOutcome = guiPromise.then(
        (answer) => ({ from: 'gui', answer }),
        (error) => ({ from: 'gui-error', error }),
      )
      const winner = await Promise.race([
        chatPromise.then((answer) => ({ from: 'chat', answer })),
        guiOutcome,
      ])
      if (record.settled && record.outcome !== 'answered') {
        // Timeout / abort / dispose settled the record and edited its card.
        void guiPromise.catch(() => {})
        return { answers: answersArray(record) }
      }
      if (disposed) {
        void guiPromise.catch(() => {})
        return { answers: answersArray(record) }
      }
      if (winner.from === 'chat') {
        void guiPromise.catch(() => {})
        // The MAX answer path only journals the answers; the card is edited
        // exactly once here, so a late answer cannot overwrite a cancelled or
        // expired card with a fake "answered in MAX" text.
        if (isPlanReview(record)) {
          const first = record.questions[0]
          await editCard(record.messageId, planAnswerText(record, record.answers.get(first.id)))
        } else {
          await editCard(record.messageId, `✅ **Ответ отправлен из MAX**\n\n${truncate(describeAnswers(record), 800)}`)
        }
        return { answers: answersArray(record) }
      }
      if (record.settled) {
        void guiPromise.catch(() => {})
        return { answers: answersArray(record) }
      }
      if (winner.from === 'gui-error') {
        settle(record, 'unavailable')
        await editCard(record.messageId, '⚠️ GUI не ответил')
        throw winner.error
      }
      settle(record, 'gui')
      await editCard(record.messageId, '✅ Ответ дан (GUI)')
      return winner.answer
    } finally {
      if (record.timer) clearTimeout(record.timer)
      pending.delete(token)
      state?.removePendingCard?.(token)
      dropQuestionToken(record)
      request?.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  function describeAnswers(record) {
    return record.questions
      .map((question) => {
        const answer = record.answers.get(question.id)
        if (!answer) return `${question.question}: —`
        const selected = answer.selected?.length ? answer.selected.join(', ') : ''
        const custom = answer.custom ? ` (${answer.custom})` : ''
        return `${question.question}: ${selected}${custom}`
      })
      .join('\n')
  }

  /** Parse a free-text answer for the oldest pending question card in this chat. */
  async function tryAnswerText({ chatId, userId, text } = {}) {
    if (!enabled) return false
    const key = chatKey(chatId)
    const tokens = questionsByChat.get(key)
    if (!tokens || tokens.size === 0) return false
    const token = [...tokens][0]
    const record = pending.get(token)
    if (!record) return false

    const value = String(text ?? '').trim()
    if (value === '') return true
    applyTextAnswer(record, value)

    if (allAnswered(record)) {
      // Journal only; `handleQuestions` edits the answered card exactly once.
      settle(record, 'answered')
    } else {
      await editCard(record.messageId, renderQuestionCard(record))
    }
    return true
  }

  function applyTextAnswer(record, value) {
    const questions = record.questions
    if (questions.length === 1) {
      const question = questions[0]
      const options = Array.isArray(question.options) ? question.options : []
      const asNumber = /^\d+$/.exec(value)
      if (asNumber && options[Number(asNumber[0]) - 1]) {
        record.answers.set(question.id, { selected: [options[Number(asNumber[0]) - 1].label] })
        return
      }
      const byLabel = options.find((option) => String(option?.label ?? '').toLowerCase() === value.toLowerCase())
      if (byLabel) {
        record.answers.set(question.id, { selected: [byLabel.label] })
        return
      }
      if (question.multiSelect) {
        const indexes = value.split(/[\s,;]+/).map((part) => Number(part)).filter((n) => Number.isInteger(n))
        const labels = indexes.map((index) => options[index - 1]?.label).filter(Boolean)
        if (labels.length > 0) {
          record.answers.set(question.id, { selected: labels })
          return
        }
      }
      record.answers.set(question.id, { selected: [], custom: value })
      return
    }

    const tokens = value.split(/[\s,;]+/).filter(Boolean)
    const numeric = tokens.every((part) => /^\d+$/.test(part))
    const allOptioned = questions.every((question) => Array.isArray(question.options) && question.options.length > 0)
    if (numeric && allOptioned && tokens.length === questions.length) {
      questions.forEach((question, index) => {
        const option = question.options[Number(tokens[index]) - 1]
        if (option) record.answers.set(question.id, { selected: [option.label] })
      })
      return
    }
    const next = questions.find((question) => !record.answers.has(question.id))
    if (next) record.answers.set(next.id, { selected: [], custom: value })
  }

  // ── callbacks ────────────────────────────────────────────────────────────

  /**
   * Handle one `message_callback` for approval/question cards.
   * @returns {Promise<boolean>} true when the callback belonged to this module.
   */
  async function handleCallback({ callbackId, payload } = {}) {
    if (!callbackId || typeof payload !== 'string') return false
    let data
    try {
      data = JSON.parse(payload)
    } catch {
      return false
    }
    if (!data || (data.t !== 'ap' && data.t !== 'q')) return false
    const record = pending.get(data.tk)
    if (!record) {
      try {
        await client.answerCallback(callbackId, { notification: 'Это действие уже неактуально.' })
      } catch (error) {
        logger?.debug?.('cannot answer stale callback: %s', error?.message || String(error))
      }
      return true
    }

    if (data.t === 'ap') {
      const allowed = data.v === 'allow' || data.v === 'allow-always'
      const remembered = data.v === 'allow-always' && record.toolName
      if (remembered) {
        state?.setApprovalRule?.(record.toolName, Date.now() + rememberMs)
      }
      const settled = settle(record, allowed ? 'allowed-once' : 'rejected', {
        writeAudit: true,
        source: remembered ? 'max-remember' : 'max',
      })
      try {
        await client.answerCallback(callbackId, {
          notification: remembered ? '✅ Разрешено и запомнено' : allowed ? '✅ Разрешено' : '⛔ Отклонено',
        })
      } catch (error) {
        logger?.debug?.('cannot answer approval callback: %s', error?.message || String(error))
      }
      if (settled) {
        await editCard(
          record.messageId,
          formatApprovalResult({
            outcome: allowed ? 'allowed-once' : 'rejected',
            toolName: record.toolName,
            by: 'max',
          }) + (remembered ? '\n\n♾️ Правило запомнено для этого инструмента.' : ''),
        )
      }
      return true
    }

    // question option
    const question = record.questions[0]
    const options = Array.isArray(question?.options) ? question.options : []
    const option = options[data.oi]
    if (option) record.answers.set(question.id, { selected: [option.label] })
    if (allAnswered(record)) {
      // Journal the answer and settle; `handleQuestions` edits the card once.
      settle(record, 'answered')
      try {
        await client.answerCallback(callbackId, { notification: '✅ Ответ отправлен' })
      } catch (error) {
        logger?.debug?.('cannot answer question callback: %s', error?.message || String(error))
      }
    } else {
      try {
        await client.answerCallback(callbackId, { notification: 'Принято' })
      } catch (error) {
        logger?.debug?.('cannot answer question callback: %s', error?.message || String(error))
      }
      await editCard(record.messageId, renderQuestionCard(record))
    }
    return true
  }

  function dispose() {
    disposed = true
    cancelAll()
  }

  return { handleApproval, handleQuestions, handleCallback, tryAnswerText, cancelAll, dispose, APPROVAL_TARGET }
}
