import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROVIDER = 'freebuff-cli'
const MODEL_ID = 'freebuff'
const SDK = '@ai-sdk/openai-compatible'
const BASE_URL = 'http://freebuff-cli-bridge.invalid/v1'
const API_KEY_PLACEHOLDER = 'freebuff-cli'
const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli_helper.py')
const HELPER_BUN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli_helper_bun.mjs')
const DEFAULT_TIMEOUT_MS = 240000
const API_ORIGIN = 'https://www.codebuff.com'
const USER_AGENT = 'ai-sdk/openai-compatible/1.0.0/codebuff'
const ICON =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111827"/>' +
      '<path d="M14 20h36v6H14zM14 32h24v6H14zM14 44h30v6H14z" fill="#22c55e"/></svg>',
  ).toString('base64')

function accountsDir() {
  return process.env.FREEBUFF_CLI_ACCOUNTS_DIR || path.join(os.homedir(), '.config', 'freebuff-cli-accounts')
}

function defaultConfigDir() {
  return process.env.FREEBUFF_CONFIG_DIR || path.join(os.homedir(), '.config', 'manicode')
}

function stateFile() {
  return process.env.FREEBUFF_CLI_STATE || path.join(os.homedir(), '.config', 'freebuff-cli-bridge', 'state.json')
}

function sanitizeName(value) {
  return String(value || 'account').replace(/[^A-Za-z0-9._@-]+/g, '_').slice(0, 80) || 'account'
}

const CLI_META_URL = 'https://registry.npmjs.org/freebuff/latest'
const CLI_DOWNLOAD_ORIGIN = 'https://codebuff.com'
const CLI_INSTALL_TIMEOUT_MS = 180000

function cliBinDir() {
  return process.env.FREEBUFF_CLI_BIN_DIR || path.join(os.homedir(), '.config', 'freebuff-cli-bridge', 'bin')
}

function managedCliPath() {
  return path.join(cliBinDir(), process.platform === 'win32' ? 'freebuff.exe' : 'freebuff')
}

function pathLookup(name) {
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
  const exts = process.platform === 'win32' ? ['', ...String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? name + ext : name)
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
      } catch {
        // keep looking
      }
    }
  }
  return null
}

/** Locate an installed official freebuff CLI: env → managed copy → PATH → known install dirs. */
function findCli() {
  const envCli = process.env.FREEBUFF_CLI
  if (envCli) {
    try {
      if (fs.existsSync(envCli)) return envCli
    } catch {
      // ignore
    }
  }
  const managed = managedCliPath()
  try {
    if (fs.existsSync(managed)) return managed
  } catch {
    // ignore
  }
  const names = process.platform === 'win32' ? ['freebuff.exe', 'freebuff.cmd', 'freebuff.bat'] : ['freebuff']
  for (const name of names) {
    const found = pathLookup(name)
    if (found) return found
  }
  const extra =
    process.platform === 'win32'
      ? [
          path.join(process.env.APPDATA || '', 'npm', 'freebuff.cmd'),
          path.join(process.env.APPDATA || '', 'npm', 'freebuff.exe'),
          path.join(os.homedir(), '.bun', 'bin', 'freebuff.exe'),
          path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'freebuff', 'freebuff.exe'),
        ]
      : [
          path.join(os.homedir(), '.local', 'bin', 'freebuff'),
          path.join(os.homedir(), '.bun', 'bin', 'freebuff'),
          '/usr/local/bin/freebuff',
          '/opt/homebrew/bin/freebuff',
        ]
  for (const candidate of extra) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate
    } catch {
      // ignore
    }
  }
  return null
}

/**
 * Download the official freebuff CLI from the official release URL into
 * ~/.config/freebuff-cli-bridge/bin when no local CLI can be found.
 * Uses the same archive + sha256 as the official npm launcher.
 */
async function installCli() {
  const metaUrl = process.env.FREEBUFF_CLI_META_URL || CLI_META_URL
  const metaRes = await fetch(metaUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  })
  if (!metaRes.ok) throw new Error(`npm registry HTTP ${metaRes.status}`)
  const meta = await metaRes.json()
  const version = String(meta?.version || '')
  const checksums = meta?.binaryChecksums && typeof meta.binaryChecksums === 'object' ? meta.binaryChecksums : {}
  if (!/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('unexpected npm version')
  }
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  let target = `${process.platform}-${arch}`
  if (!checksums[target] && checksums[`${target}-baseline`]) target = `${target}-baseline`
  if (!checksums[target]) throw new Error(`no Freebuff CLI build for ${process.platform}-${arch}`)

  const origin = process.env.FREEBUFF_CLI_DOWNLOAD_ORIGIN || CLI_DOWNLOAD_ORIGIN
  const url = `${origin}/api/releases/download/${version}/freebuff-${target}.tar.gz`
  const res = await fetch(url, { signal: AbortSignal.timeout(CLI_INSTALL_TIMEOUT_MS), redirect: 'follow' })
  if (!res.ok) throw new Error(`download HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const digest = crypto.createHash('sha256').update(buf).digest('hex')
  if (digest !== String(checksums[target]).toLowerCase()) throw new Error('archive checksum mismatch')

  const binDir = cliBinDir()
  fs.mkdirSync(binDir, { recursive: true })
  const archive = path.join(binDir, `freebuff-${target}.tar.gz`)
  fs.writeFileSync(archive, buf)
  let extracted = false
  for (const tarCmd of process.platform === 'win32' ? ['tar.exe', 'tar'] : ['tar']) {
    try {
      const result = spawnSync(tarCmd, ['-xzf', archive, '-C', binDir], { stdio: 'ignore', timeout: 120000 })
      if (!result.error && result.status === 0) {
        extracted = true
        break
      }
    } catch {
      // try next
    }
  }
  fs.rmSync(archive, { force: true })
  if (!extracted) throw new Error('could not extract the CLI archive (tar missing?)')
  const bin = managedCliPath()
  if (!fs.existsSync(bin)) throw new Error('CLI binary missing after extraction')
  if (process.platform !== 'win32') fs.chmodSync(bin, 0o755)
  return bin
}

let cliInstall = null

async function ensureCli() {
  const found = findCli()
  if (found) return found
  if (process.env.FREEBUFF_CLI_AUTO_INSTALL === '0') return null
  if (!cliInstall) {
    cliInstall = installCli()
      .catch((err) => {
        if (process.env.FREEBUFF_CLI_DEBUG === '1') console.error('[freebuff-cli-bridge] CLI auto-install failed:', err?.message ?? err)
        return null
      })
      .finally(() => {
        cliInstall = null
      })
  }
  return cliInstall
}

function contentToText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (!part || typeof part !== 'object') return ''
        if (typeof part.text === 'string') return part.text
        if (part.type === 'image_url' || part.type === 'image') return '[image omitted: text-only bridge]'
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

function messagesToPrompt(messages) {
  const list = Array.isArray(messages) ? messages : []
  const system = list
    .filter((m) => m && m.role === 'system')
    .map((m) => contentToText(m.content).trim())
    .filter(Boolean)
  const convo = list.filter((m) => m && m.role !== 'system')

  if (convo.length === 1 && convo[0].role === 'user') {
    const text = contentToText(convo[0].content).trim()
    return system.length ? `${system.join('\n\n')}\n\n${text}` : text
  }

  const parts = []
  if (system.length) parts.push(system.join('\n\n'))
  for (const m of convo) {
    const text = contentToText(m.content).trim()
    if (!text) continue
    if (m.role === 'user') parts.push(`User: ${text}`)
    else if (m.role === 'assistant') parts.push(`Assistant: ${text}`)
    else if (m.role === 'tool') parts.push(`Tool (${m.name || m.tool_call_id || 'tool'}): ${text}`)
    else parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * Magpie hands loader()'s getAuth() the provider's account map:
 *   { "freebuff-cli": {...}, "freebuff-cli#abc123": {...} }
 * A single account may also arrive as a plain record. Both shapes are accepted here.
 */
function collectAccounts(auth) {
  const accounts = []
  const push = (record, suffix) => {
    if (!record || typeof record !== 'object') return
    const meta = record.metadata && typeof record.metadata === 'object' ? record.metadata : {}
    const id = String(meta.accountId || meta.email || meta.label || (suffix ? `account-${suffix}` : 'default'))
    const configDir = String(meta.configDir || (meta.accountId ? path.join(accountsDir(), sanitizeName(id)) : defaultConfigDir()))
    accounts.push({
      id,
      key: typeof record.key === 'string' ? record.key : typeof record.access === 'string' ? record.access : '',
      configDir,
      label: String(meta.name || meta.email || id),
    })
  }

  if (Array.isArray(auth)) {
    auth.forEach((record, index) => push(record, String(index)))
  } else if (auth && typeof auth === 'object') {
    const keys = Object.keys(auth)
    const providerKeys = keys.filter((key) => key === PROVIDER || key.startsWith(`${PROVIDER}#`))
    if (providerKeys.length) {
      for (const key of providerKeys) {
        push(auth[key], key.includes('#') ? key.slice(key.indexOf('#') + 1) : '')
      }
    } else if (typeof auth.key === 'string' || typeof auth.access === 'string') {
      push(auth, '')
    }
  }

  const seen = new Set()
  return accounts.filter((account) => {
    if (seen.has(account.configDir)) return false
    seen.add(account.configDir)
    return true
  })
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    return {
      lastIndex: Number.isInteger(parsed?.lastIndex) ? parsed.lastIndex : -1,
      cooldowns: parsed && typeof parsed.cooldowns === 'object' && parsed.cooldowns ? parsed.cooldowns : {},
    }
  } catch {
    return { lastIndex: -1, cooldowns: {} }
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2))
  } catch {
    // best effort
  }
}

function pickAccount(accounts, state) {
  const now = Date.now()
  const count = accounts.length
  const start = Number.isInteger(state.lastIndex) ? state.lastIndex : -1
  for (let step = 1; step <= count; step += 1) {
    const index = (((start + step) % count) + count) % count
    const account = accounts[index]
    const until = Number(state.cooldowns[account.id] || 0)
    if (!Number.isFinite(until) || until <= now) return { account, index }
  }
  return null
}

function nextPacificMidnight() {
  const now = new Date()
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0))
  if (reset.getTime() <= now.getTime()) reset.setUTCDate(reset.getUTCDate() + 1)
  return reset.getTime()
}

function cooldownUntil(result) {
  const text = String(result?.error || '')
  const seconds = text.match(/(?:retry(?:\s+after)?|try again in|wait)\D{0,12}(\d+)\s*(s|sec|seconds?|m|min|minutes?)/i)
  if (seconds) {
    const amount = Number(seconds[1])
    const unit = seconds[2].toLowerCase()
    return Date.now() + amount * (unit.startsWith('m') ? 60000 : 1000)
  }
  return nextPacificMidnight()
}

function minCooldownMs(accounts, state) {
  const now = Date.now()
  let min = Number.POSITIVE_INFINITY
  for (const account of accounts) {
    const until = Number(state.cooldowns[account.id] || 0)
    if (until > now) min = Math.min(min, until - now)
  }
  return Number.isFinite(min) ? min : 60000
}

let queue = Promise.resolve()
function enqueue(task) {
  const run = queue.then(task, task)
  queue = run.catch(() => {})
  return run
}

function runHelper(input, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, signal } = {}) {
  return new Promise((resolve) => {
    const customHelper = env.FREEBUFF_CLI_HELPER
    let runner
    let helper
    if (customHelper) {
      runner = env.FREEBUFF_CLI_PYTHON || 'python3'
      helper = customHelper
    } else if (process.platform === 'win32') {
      // Windows: Bun's built-in terminal (ConPTY), no Python needed.
      runner = env.FREEBUFF_CLI_PYTHON || process.execPath
      helper = HELPER_BUN
    } else {
      runner = env.FREEBUFF_CLI_PYTHON || 'python3'
      helper = HELPER
    }
    let child
    try {
      child = spawn(runner, [helper], { stdio: ['pipe', 'pipe', 'pipe'], env })
    } catch (err) {
      resolve({ ok: false, error: `could not start helper: ${err?.message ?? err}` })
      return
    }

    let stdout = ''
    let stderr = ''
    let done = false
    let onAbort = null
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      finish({ ok: false, error: 'Freebuff CLI bridge timed out', code: 'timeout' })
    }, timeoutMs + 15000)

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      finish({ ok: false, error: `could not start ${runner}: ${err?.message ?? err}` })
    })
    child.on('close', () => {
      let result = null
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const event = JSON.parse(trimmed)
          if (event && event.type === 'result') result = event
        } catch {
          // ignore non-JSON lines
        }
      }
      if (result && result.ok) {
        finish({ ok: true, text: String(result.text ?? ''), conversationId: result.conversationId ?? '' })
      } else {
        finish({
          ok: false,
          code: result?.code || 'error',
          error: result?.error || stderr.trim().slice(-400) || 'Freebuff CLI bridge failed without an answer',
        })
      }
    })

    if (signal) {
      onAbort = () => {
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 3000).unref?.()
        finish({ ok: false, error: 'request aborted', code: 'aborted' })
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      child.stdin.write(JSON.stringify(input))
      child.stdin.end()
    } catch (err) {
      finish({ ok: false, error: `could not send prompt to helper: ${err?.message ?? err}` })
    }
  })
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4))
}

function jsonCompletion(id, model, text, promptText) {
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: estimateTokens(promptText),
      completion_tokens: estimateTokens(text),
      total_tokens: estimateTokens(promptText) + estimateTokens(text),
    },
  }
}

function sseCompletion(id, model, text, promptText) {
  const created = Math.floor(Date.now() / 1000)
  const chunks = []
  const size = Math.max(80, Math.ceil(text.length / 6))
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size))
  if (chunks.length === 0) chunks.push('')
  const events = []
  for (let i = 0; i < chunks.length; i += 1) {
    const delta = i === 0 ? { role: 'assistant', content: chunks[i] } : { content: chunks[i] }
    events.push(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    )
  }
  events.push(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: estimateTokens(promptText),
        completion_tokens: estimateTokens(text),
        total_tokens: estimateTokens(promptText) + estimateTokens(text),
      },
    })}\n\n`,
  )
  events.push('data: [DONE]\n\n')
  return new Response(events.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}

function errorResponse(message, status = 502, code = 'freebuff_cli_error', extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { message, type: 'freebuff_cli_error', code } }), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

async function verifyToken(token) {
  try {
    const res = await fetch(`${API_ORIGIN}/api/v1/me?fields=id%2Cemail%2Cname`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return null
    const json = await res.json().catch(() => null)
    if (!json || typeof json !== 'object') return null
    return {
      id: typeof json.id === 'string' ? json.id : '',
      email: typeof json.email === 'string' ? json.email : '',
      name: typeof json.name === 'string' ? json.name : '',
    }
  } catch {
    return null
  }
}

function writeAccountCredentials(configDir, { token, id, email, name }) {
  fs.mkdirSync(configDir, { recursive: true })
  const file = path.join(configDir, 'credentials.json')
  const profile = { authToken: token, id: id || '', email: email || '', name: name || '' }
  fs.writeFileSync(file, JSON.stringify({ default: profile }, null, 2), { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // ignore
  }
}

function toModel() {
  return {
    id: MODEL_ID,
    providerID: PROVIDER,
    name: 'Freebuff CLI（官方客户端桥接）',
    api: { id: MODEL_ID, url: BASE_URL, npm: SDK },
    limit: { context: 200000, output: 0 },
    capabilities: {
      temperature: false,
      reasoning: false,
      toolcall: false,
      attachment: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    options: {},
    headers: {},
    variants: {},
    status: 'active',
    release_date: '',
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function accountFromUser(user, label = '') {
  const token = String(user?.authToken || user?.key || '').trim()
  if (!token) return null
  const email = typeof user.email === 'string' && user.email ? user.email : ''
  const id = typeof user.id === 'string' ? user.id : ''
  const name = typeof user.name === 'string' && user.name ? user.name : label || email
  const accountId = email || label || id || `account-${crypto.randomUUID().slice(0, 8)}`
  const configDir = path.join(accountsDir(), sanitizeName(accountId))
  writeAccountCredentials(configDir, { token, id, email: email || accountId, name })
  return {
    type: 'success',
    key: token,
    metadata: { accountId, email: email || accountId, name, configDir },
  }
}

function webLoginUrl(loginUrl) {
  try {
    const url = new URL(loginUrl)
    if (/(^|\.)codebuff\.com$/i.test(url.hostname) && url.pathname === '/login' && url.searchParams.has('auth_code')) {
      url.protocol = 'https:'
      url.hostname = 'freebuff.com'
      url.port = ''
      return url.toString()
    }
  } catch {
    // keep original
  }
  return loginUrl
}

/** Browser sign-in for adding an account: freebuff.com/login?auth_code=... + status polling. */
async function startBrowserSignIn() {
  const fingerprintId = crypto.randomUUID()
  let codeRes
  try {
    codeRes = await fetch(`${API_ORIGIN}/api/auth/cli/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify({ fingerprintId }),
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    throw new Error(`Could not reach Freebuff to start sign-in: ${err?.message ?? err}`)
  }
  const code = await codeRes.json().catch(() => null)
  if (!codeRes.ok) throw new Error(`Freebuff sign-in could not start (HTTP ${codeRes.status})`)
  const loginUrl = typeof code?.loginUrl === 'string' ? code.loginUrl : ''
  const fingerprintHash = typeof code?.fingerprintHash === 'string' ? code.fingerprintHash : ''
  const expiresAt = code?.expiresAt ?? ''
  if (!loginUrl || !fingerprintHash) throw new Error('Freebuff sign-in response is missing loginUrl')
  const query = new URLSearchParams({
    fingerprintId,
    fingerprintHash,
    expiresAt: String(expiresAt),
  }).toString()

  return {
    url: webLoginUrl(loginUrl),
    instructions: '在浏览器里用要添加的 freebuff.com 账号登录（Google / GitHub / Email），登录完成后自动保存为独立账号。',
    method: 'auto',
    async callback() {
      const pollMs = Number(process.env.FREEBUFF_LOGIN_POLL_MS) > 0 ? Number(process.env.FREEBUFF_LOGIN_POLL_MS) : 2000
      const expiresMs = Number(expiresAt)
      const deadline =
        Number.isFinite(expiresMs) && expiresMs > Date.now()
          ? Math.min(expiresMs, Date.now() + 60 * 60 * 1000)
          : Date.now() + 10 * 60 * 1000
      while (Date.now() < deadline) {
        await sleep(pollMs)
        try {
          const res = await fetch(`${API_ORIGIN}/api/auth/cli/status?${query}`, {
            headers: { accept: 'application/json', 'user-agent': USER_AGENT },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) continue
          const data = await res.json().catch(() => null)
          const user = data?.user
          if (user && typeof user === 'object' && typeof user.authToken === 'string' && user.authToken) {
            const result = accountFromUser(user)
            if (result) return result
          }
        } catch {
          // keep polling
        }
      }
      return { type: 'failed' }
    },
  }
}

export const FreebuffCliBridgePlugin = async () => {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: 'Freebuff CLI (bridge)',
        npm: SDK,
        api: BASE_URL,
        ...was,
        models: was.models ?? {},
      }
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: 1,
      icon: ICON,
      methods: [
        {
          type: 'oauth',
          label: 'Freebuff 账号（浏览器登录，推荐，可重复添加多个账号）',
          authorize: startBrowserSignIn,
        },
        {
          type: 'oauth',
          label: 'Freebuff 账号（标签 + authToken，可重复登录添加多个账号）',
          prompts: [
            {
              type: 'text',
              key: 'label',
              message: '账号标签（邮箱或备注，用于区分多账号）',
            },
            {
              type: 'text',
              key: 'token',
              message: 'Freebuff authToken（~/.config/manicode/credentials.json 的 default.authToken，或浏览器登录得到的 token）',
            },
          ],
          async authorize(inputs) {
            const token = String(inputs?.token || '').trim()
            const label = String(inputs?.label || '').trim()
            return {
              url: '',
              instructions: '',
              method: 'auto',
              async callback() {
                if (!token) return { type: 'failed' }
                const info = await verifyToken(token)
                if (!info) return { type: 'failed' }
                const accountId = info.email || label || info.id || `account-${crypto.randomUUID().slice(0, 8)}`
                const configDir = path.join(accountsDir(), sanitizeName(accountId))
                writeAccountCredentials(configDir, {
                  token,
                  id: info.id,
                  email: info.email || accountId,
                  name: info.name || label || accountId,
                })
                return {
                  type: 'success',
                  key: token,
                  metadata: {
                    accountId,
                    email: info.email || accountId,
                    name: info.name || label || accountId,
                    configDir,
                  },
                }
              },
            }
          },
        },
      ],
      async loader(getAuth) {
        return {
          baseURL: BASE_URL,
          apiKey: API_KEY_PLACEHOLDER,
          async fetch(input, init) {
            const method = String(init?.method ?? 'GET').toUpperCase()
            const text = typeof init?.body === 'string' ? init.body : null
            if (method !== 'POST' || !text) {
              return errorResponse('only chat completions are supported', 404, 'not_found')
            }
            let request
            try {
              request = JSON.parse(text)
            } catch {
              return errorResponse('request body is not JSON', 400, 'bad_request')
            }

            const prompt = messagesToPrompt(request.messages)
            if (!prompt.trim()) return errorResponse('empty prompt', 400, 'bad_request')

            const authMap = await getAuth()
            const accounts = collectAccounts(authMap)
            if (accounts.length === 0) {
              return errorResponse(
                '没有已登录的 Freebuff CLI 账号。请运行 magpie plugin login freebuff-cli 添加账号（标签 + authToken）。',
                401,
                'no_accounts',
              )
            }

            const timeoutMs =
              Number(process.env.FREEBUFF_CLI_TIMEOUT_MS) > 0 ? Number(process.env.FREEBUFF_CLI_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
            const workdir = process.env.FREEBUFF_CLI_WORKDIR || path.join(os.homedir(), '.freebuff-cli-work')
            const cliPath = process.env.FREEBUFF_CLI_HELPER ? process.env.FREEBUFF_CLI || 'freebuff' : await ensureCli()
            if (!cliPath) {
              return errorResponse(
                '本机没有找到官方 freebuff CLI，自动下载也没有成功。请执行 npm install -g freebuff，或设置 FREEBUFF_CLI 指向 freebuff(.exe)。',
                502,
                'cli_not_found',
              )
            }
            const state = loadState()
            let attempts = 0
            let lastError = ''

            while (attempts < accounts.length) {
              const picked = pickAccount(accounts, state)
              if (!picked) break
              attempts += 1
              const { account, index } = picked
              const result = await enqueue(() =>
                runHelper(
                  { prompt, cwd: workdir, timeout_ms: timeoutMs },
                  {
                    timeoutMs,
                    env: { ...process.env, FREEBUFF_CONFIG_DIR: account.configDir, FREEBUFF_CLI: cliPath },
                    signal: init?.signal,
                  },
                ),
              )

              if (result.ok) {
                state.lastIndex = index
                delete state.cooldowns[account.id]
                saveState(state)
                const id = `chatcmpl-${crypto.randomUUID()}`
                const model = typeof request.model === 'string' && request.model ? request.model : MODEL_ID
                if (request.stream === true) return sseCompletion(id, model, result.text, prompt)
                return Response.json(jsonCompletion(id, model, result.text, prompt))
              }

              if (result.code === 'quota' || result.code === 'auth') {
                state.cooldowns[account.id] =
                  result.code === 'auth' ? Date.now() + 15 * 60 * 1000 : cooldownUntil(result)
                state.lastIndex = index
                saveState(state)
                lastError = `${account.id}: ${result.error || result.code}`
                continue
              }

              if (result.code === 'aborted') {
                return errorResponse('request aborted by the caller', 499, 'aborted')
              }
              if (result.code === 'busy') {
                return errorResponse('Freebuff CLI bridge is busy with another request; try again shortly.', 503, 'cli_busy', {
                  'retry-after': '5',
                })
              }

              return errorResponse(result.error || 'Freebuff CLI bridge failed', 502, result.code || 'cli_bridge_failed')
            }

            const retryAfterMs = minCooldownMs(accounts, state)
            return errorResponse(
              `所有 Freebuff CLI 账号都在冷却或额度已用尽（${accounts.length} 个账号）。${lastError ? `最后一次：${lastError}` : ''}`,
              429,
              'quota_exhausted',
              { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
            )
          },
        }
      },
      async usage(getAuth) {
        const authMap = await getAuth()
        const accounts = collectAccounts(authMap)
        const state = loadState()
        const now = Date.now()
        const windows = accounts.map((account) => {
          const until = Number(state.cooldowns[account.id] || 0)
          const cooling = until > now
          return {
            name: account.label || account.id,
            used: cooling ? 100 : 0,
            amount: cooling ? 1 : 0,
            limit: 1,
            unit: 'account',
            display: cooling ? `冷却中（${Math.ceil((until - now) / 60000)} 分钟后恢复）` : '可用',
            ...(cooling ? { resetsAt: new Date(until).toISOString() } : {}),
          }
        })
        return {
          plan: accounts.length
            ? `Freebuff CLI（${accounts.length} 个账号轮询，官方客户端免费额度）`
            : 'Freebuff CLI（未登录）',
          windows,
        }
      },
    },
    provider: {
      id: PROVIDER,
      async models(providerConfig) {
        const configured = providerConfig?.models ?? {}
        const model = toModel()
        return {
          [model.id]: { ...model, ...(configured[model.id] ?? {}), id: model.id, providerID: PROVIDER, api: model.api },
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  MODEL_ID,
  messagesToPrompt,
  collectAccounts,
  pickAccount,
  cooldownUntil,
  nextPacificMidnight,
  runHelper,
  jsonCompletion,
  sseCompletion,
  estimateTokens,
  accountsDir,
  stateFile,
  startBrowserSignIn,
  findCli,
  ensureCli,
  installCli,
  managedCliPath,
  cliBinDir,
}
