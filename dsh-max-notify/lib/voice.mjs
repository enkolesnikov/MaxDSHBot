/**
 * Optional voice/audio transcription for MAX attachments.
 *
 * Pure module: it knows nothing about MAX or DSH. Callers save an attachment to
 * disk and pass its path together with an OpenAI-compatible endpoint
 * (`/audio/transcriptions`). Network access is injected via `fetchImpl`, so
 * tests never touch the network. The API key is never logged or embedded in
 * returned error strings.
 */
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { asBoolean } from './settings-validate.mjs'

export const VOICE_PROMPT_LIMIT = 4000
export const DEFAULT_VOICE_MODEL = 'whisper-1'
export const DEFAULT_VOICE_MAX_BYTES = 25 * 1024 * 1024
export const DEFAULT_VOICE_TIMEOUT_MS = 60000
/** Upper bound for the STT HTTP response body; longer bodies are rejected. */
export const VOICE_RESPONSE_MAX_BYTES = 1024 * 1024

const RESPONSE_TOO_LARGE = 'ответ STT слишком большой'

const TRANSCRIPTIONS_PATH = '/audio/transcriptions'

const MIME_BY_EXTENSION = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
}

function mimeFor(filename) {
  const dot = String(filename ?? '').toLowerCase().lastIndexOf('.')
  return (dot >= 0 && MIME_BY_EXTENSION[String(filename).toLowerCase().slice(dot)]) || 'application/octet-stream'
}

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** Remove the exact API key from an error message (defence in depth). */
function scrub(message, apiKey) {
  const text = String(message ?? '')
  const key = typeof apiKey === 'string' ? apiKey : ''
  return key === '' ? text : text.split(key).join('<redacted>')
}

/**
 * Replace a local file path with its basename in user-facing text. Absolute
 * paths must not leak into MAX messages or logs; the short name is enough to
 * identify the attachment.
 * @param {string} message
 * @param {string} filePath
 * @returns {string}
 */
function scrubLocalPath(message, filePath) {
  const text = String(message ?? '')
  const path = typeof filePath === 'string' ? filePath : ''
  if (path === '') return text
  const name = basename(path)
  if (name === '' || name === path) return text
  return text.split(path).join(name)
}

/** Error detail for a local file operation: no api key, no absolute path. */
function fileErrorDetail(error, apiKey, filePath) {
  return scrubLocalPath(scrub(error?.message ?? String(error ?? ''), apiKey), filePath)
}

/** Read a `content-length` header without trusting exotic mock responses. */
function declaredContentLength(response) {
  try {
    const headers = response?.headers
    if (!headers || typeof headers.get !== 'function') return null
    const raw = headers.get('content-length')
    if (raw === null || raw === undefined || String(raw).trim() === '') return null
    const value = Number.parseInt(String(raw), 10)
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Read the response body while enforcing a byte cap. Supports real fetch
 * responses (stream / arrayBuffer / text) and the simple fakes used in tests;
 * returns `{}` when the object exposes no readable body so the caller can fall
 * back to `json()`.
 * @param {object} response
 * @param {number} limit
 * @returns {Promise<{text?: string, tooLarge?: boolean}>}
 */
async function readLimitedResponseText(response, limit) {
  const body = response?.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const decoder = new TextDecoder('utf-8')
    const parts = []
    let total = 0
    let overflow = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || typeof value.byteLength !== 'number') continue
        total += value.byteLength
        if (total > limit) {
          overflow = true
          break
        }
        parts.push(decoder.decode(value, { stream: true }))
      }
    } finally {
      if (overflow) {
        try {
          await reader.cancel()
        } catch {
          // best effort: the body is being discarded anyway
        }
      } else {
        try {
          if (typeof reader.releaseLock === 'function') reader.releaseLock()
        } catch {
          // lock state is irrelevant once the body has been consumed
        }
      }
    }
    if (overflow) return { tooLarge: true }
    parts.push(decoder.decode())
    return { text: parts.join('') }
  }

  if (typeof response?.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer()
    const bytes = Number(buffer?.byteLength)
    if (Number.isFinite(bytes) && bytes > limit) return { tooLarge: true }
    return { text: new TextDecoder('utf-8').decode(new Uint8Array(buffer)) }
  }

  if (typeof response?.text === 'function') {
    const text = String((await response.text()) ?? '')
    if (Buffer.byteLength(text, 'utf8') > limit) return { tooLarge: true }
    return { text }
  }

  return {}
}

/**
 * Build the transcription URL from an API base.
 *
 * Accepts `https://api.openai.com/v1`, `https://host/v1/` or an already
 * complete `.../audio/transcriptions` URL. Only http(s) endpoints are allowed;
 * anything else throws a `TypeError`. Whenever an API key will be sent
 * (`hasApiKey`), the endpoint must be `https:`; plain `http:` is accepted only
 * with the explicit `insecureVoiceEndpoint: true` config opt-in (self-hosted or
 * private-network setups). The flag defaults to false.
 *
 * @param {string} baseUrl
 * @param {{hasApiKey?: boolean, insecureVoiceEndpoint?: boolean}} [options]
 * @returns {string}
 */
export function resolveVoiceEndpoint(baseUrl, { hasApiKey = false, insecureVoiceEndpoint = false } = {}) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (raw === '') throw new TypeError('voice endpoint не задан')

  let url
  try {
    url = new URL(raw)
  } catch {
    throw new TypeError(`voice endpoint не является URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`voice endpoint должен быть http(s), получено: ${url.protocol}`)
  }
  if (url.protocol === 'http:' && asBoolean(hasApiKey, false) && !asBoolean(insecureVoiceEndpoint, false)) {
    throw new TypeError(
      'voice endpoint должен быть https:// при заданном API-ключе (http разрешён только с insecureVoiceEndpoint: true)',
    )
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('voice endpoint не должен содержать логин/пароль')
  }

  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith(TRANSCRIPTIONS_PATH) ? path : `${path}${TRANSCRIPTIONS_PATH}`
  return url.toString()
}

function describeHttpFailure({ status, statusText, payload, raw }) {
  const detail =
    (typeof payload?.error?.message === 'string' && payload.error.message.trim()) ||
    (typeof payload?.message === 'string' && payload.message.trim()) ||
    (typeof raw === 'string' ? raw.trim().slice(0, 300) : '')
  const head = status > 0 ? `HTTP ${status}` : 'HTTP ошибка'
  const tail = detail || String(statusText ?? '').trim()
  return `${head}${tail ? `: ${tail}` : ''}`.slice(0, 500)
}

/**
 * Transcribe one audio file through an OpenAI-compatible endpoint.
 *
 * Never throws: every failure is returned as `{ ok: false, error }`.
 *
 * @param {object} options
 * @param {string} options.filePath - local audio file.
 * @param {string} options.endpoint - API base (`.../v1`) or full transcriptions URL.
 * @param {string} options.apiKey - bearer token; never logged.
 * @param {string} [options.model]
 * @param {string} [options.language]
 * @param {boolean} [options.insecureVoiceEndpoint] - allow a plain-http endpoint
 *   while an API key is sent; defaults to false (https is required).
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @returns {Promise<{ok: true, text: string} | {ok: false, error: string}>}
 */
export async function transcribeAudio({
  filePath,
  endpoint,
  apiKey,
  model = DEFAULT_VOICE_MODEL,
  language,
  insecureVoiceEndpoint = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_VOICE_TIMEOUT_MS,
  maxBytes = DEFAULT_VOICE_MAX_BYTES,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key === '') return { ok: false, error: 'voiceApiKey не задан' }

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') return { ok: false, error: 'fetch недоступен' }

  let url
  try {
    url = resolveVoiceEndpoint(endpoint, { hasApiKey: true, insecureVoiceEndpoint })
  } catch (error) {
    return { ok: false, error: scrub(error?.message, key) }
  }

  if (typeof filePath !== 'string' || filePath === '') {
    return { ok: false, error: 'filePath не задан' }
  }
  const limit = positiveNumber(maxBytes, DEFAULT_VOICE_MAX_BYTES)

  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, error: `Файл не найден: ${basename(filePath)}` }
    return { ok: false, error: `Не удалось прочитать файл: ${fileErrorDetail(error, key, filePath)}` }
  }
  if (!info.isFile()) return { ok: false, error: `Не файл: ${basename(filePath)}` }
  if (info.size > limit) {
    return { ok: false, error: `Файл больше лимита: ${info.size} > ${limit} байт` }
  }

  let buffer
  try {
    buffer = await readFile(filePath)
  } catch (error) {
    return { ok: false, error: `Не удалось прочитать файл: ${fileErrorDetail(error, key, filePath)}` }
  }
  if (buffer.length === 0) return { ok: false, error: 'Файл пуст' }
  if (buffer.length > limit) {
    return { ok: false, error: `Файл больше лимита: ${buffer.length} > ${limit} байт` }
  }

  if (typeof FormData !== 'function' || typeof Blob !== 'function') {
    return { ok: false, error: 'текущая среда Node.js не поддерживает FormData/Blob' }
  }

  const filename = basename(filePath)
  const form = new FormData()
  form.append('file', new Blob([buffer], { type: mimeFor(filename) }), filename)
  form.append('model', String(model ?? '').trim() || DEFAULT_VOICE_MODEL)
  const lang = typeof language === 'string' ? language.trim() : ''
  if (lang !== '') form.append('language', lang)
  form.append('response_format', 'json')

  const timeout = Math.min(positiveNumber(timeoutMs, DEFAULT_VOICE_TIMEOUT_MS), 2_147_483_647)
  let signal
  try {
    signal = AbortSignal.timeout(timeout)
  } catch (error) {
    return { ok: false, error: `Не удалось создать таймаут: ${scrub(error?.message, key)}` }
  }

  let response
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal,
    })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { ok: false, error: `Таймаут запроса (${timeout} мс)` }
    }
    return { ok: false, error: `Сеть: ${scrub(error?.message || String(error), key)}` }
  }

  if (!response || typeof response !== 'object') {
    return { ok: false, error: 'fetch не вернул ответ' }
  }

  const status = Number(response.status) || 0
  const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300

  // Cap the response body before consuming it: an STT transcript is small, so a
  // multi-megabyte (or unbounded) body is either a broken proxy or an attack.
  const declared = declaredContentLength(response)
  if (declared !== null && declared > VOICE_RESPONSE_MAX_BYTES) {
    return { ok: false, error: RESPONSE_TOO_LARGE }
  }

  let raw = ''
  let payload
  try {
    const bodyRead = await readLimitedResponseText(response, VOICE_RESPONSE_MAX_BYTES)
    if (bodyRead.tooLarge === true) return { ok: false, error: RESPONSE_TOO_LARGE }
    if (typeof bodyRead.text === 'string') {
      raw = bodyRead.text
      if (raw.trim() !== '') {
        try {
          payload = JSON.parse(raw)
        } catch {
          payload = undefined
        }
      }
    }
    // Fake/non-standard responses may only expose json(); a real Response has
    // already been consumed above, so this call fails harmlessly.
    if (payload === undefined && typeof response.json === 'function') {
      try {
        payload = await response.json()
      } catch {
        payload = undefined
      }
    }
  } catch (error) {
    return { ok: false, error: `Не удалось прочитать ответ: ${scrub(error?.message, key)}` }
  }

  if (!ok) {
    return {
      ok: false,
      error: scrub(
        describeHttpFailure({
          status,
          statusText: response.statusText,
          payload,
          raw,
        }),
        key,
      ),
    }
  }

  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: `Ответ транскрипции не JSON (HTTP ${status})` }
  }
  const text = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (text === '') return { ok: false, error: 'Пустой текст в ответе транскрипции' }

  return { ok: true, text }
}

/**
 * Prompt fragment for the agent: a labelled transcript capped at 4000 chars.
 * An empty transcript yields an empty string (nothing to forward).
 *
 * @param {string} transcript
 * @param {{prefix?: string}} [options]
 * @returns {string}
 */
export function voicePromptText(transcript, { prefix = '🎤 Голосовое сообщение' } = {}) {
  const text = String(transcript ?? '').trim()
  if (text === '') return ''
  const label = String(prefix ?? '').trim()
  const composed = label === '' ? text : `${label}:\n${text}`
  return composed.length <= VOICE_PROMPT_LIMIT ? composed : composed.slice(0, VOICE_PROMPT_LIMIT)
}

/**
 * Whether voice transcription can be used with this config.
 * `voiceApiKeyFile` is only checked for presence — it is never read here.
 *
 * Expected fields: `voiceTranscribe`, `voiceEndpoint`, `voiceApiKey` or
 * `voiceApiKeyFile`, optionally `insecureVoiceEndpoint`.
 *
 * The endpoint must be `https:` because an API key is always sent with the
 * request; plain `http:` is accepted only when the config explicitly sets
 * `insecureVoiceEndpoint: true`.
 *
 * @param {object} config
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function voiceConfigured(config) {
  if (!config || typeof config !== 'object') return { ok: false, reason: 'нет настроек плагина' }
  if (!asBoolean(config.voiceTranscribe, false)) return { ok: false, reason: 'voiceTranscribe выключен' }

  const endpoint = typeof config.voiceEndpoint === 'string' ? config.voiceEndpoint.trim() : ''
  if (endpoint === '') return { ok: false, reason: 'voiceEndpoint не задан' }

  const apiKey = typeof config.voiceApiKey === 'string' ? config.voiceApiKey.trim() : ''
  const apiKeyFile = typeof config.voiceApiKeyFile === 'string' ? config.voiceApiKeyFile.trim() : ''
  if (apiKey === '' && apiKeyFile === '') {
    return { ok: false, reason: 'voiceApiKey и voiceApiKeyFile не заданы' }
  }

  try {
    resolveVoiceEndpoint(endpoint, {
      hasApiKey: true,
      insecureVoiceEndpoint: config.insecureVoiceEndpoint,
    })
  } catch (error) {
    return { ok: false, reason: `voiceEndpoint невалиден: ${error?.message || String(error)}` }
  }

  return { ok: true }
}
