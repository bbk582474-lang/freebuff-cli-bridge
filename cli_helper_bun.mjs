#!/usr/bin/env bun
/**
 * Windows / Bun PTY driver for the official Freebuff CLI.
 *
 * Same stdin/stdout contract as cli_helper.py:
 *   stdin : {"prompt": "...", "cwd": "...", "conversation_id": "", "model_key": "", "timeout_ms": 180000}
 *   stdout: {"type":"reasoning"|"content","text":"..."}
 *           {"type":"result","ok":true,"text":"...","conversationId":"...","error":"","code":""}
 *
 * Uses Bun.spawn's built-in `terminal` option (ConPTY on Windows, PTY on POSIX), so no Python or
 * native module is needed. Works on Windows, Linux and macOS wherever Magpie's Bun runs.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEBUG = process.env.FREEBUFF_CLI_DEBUG === '1'
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const QUOTA_HINTS = [
  'out of credits',
  'out of freebucks',
  'not enough freebucks',
  'session limit',
  'rate limit',
  'rate_limited',
  'limit reached',
  'daily limit',
  'ip_capped',
  'quota',
  'freebucks',
  'try again in',
  'resets at',
  'too many sessions',
  '429',
]
const AUTH_HINTS = [
  'not logged in',
  'please log in',
  'please sign in',
  'sign in to continue',
  'unauthorized',
  'invalid api key',
  'invalid token',
  'session expired',
  '401',
]

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

function debug(message) {
  if (DEBUG) process.stderr.write(`[freebuff-cli-bun] ${message}\n`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function stripAnsi(text) {
  return String(text).replace(ANSI_RE, '')
}

function classifyFailure(rawText) {
  const clean = stripAnsi(rawText)
  const lower = clean.toLowerCase()
  if (AUTH_HINTS.some((hint) => lower.includes(hint))) return ['auth', clean.slice(-500).trim()]
  if (QUOTA_HINTS.some((hint) => lower.includes(hint))) return ['quota', clean.slice(-500).trim()]
  return ['error', clean.slice(-500).trim()]
}

async function readStdin() {
  let text = ''
  const decoder = new TextDecoder()
  for await (const chunk of Bun.stdin.stream()) text += decoder.decode(chunk, { stream: true })
  return text
}

function listChatFiles(projectsDir) {
  const out = []
  if (!fs.existsSync(projectsDir)) return out
  for (const project of fs.readdirSync(projectsDir)) {
    const chatsDir = path.join(projectsDir, project, 'chats')
    if (!fs.existsSync(chatsDir)) continue
    for (const chat of fs.readdirSync(chatsDir)) {
      const file = path.join(chatsDir, chat, 'chat-messages.json')
      if (fs.existsSync(file)) out.push(file)
    }
  }
  return out.sort()
}

function acquireLock(lockPath, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      return () => {
        try {
          fs.unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }
    } catch (err) {
      if (err?.code !== 'EEXIST') return null
      try {
        const stat = fs.statSync(lockPath)
        if (Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
          fs.unlinkSync(lockPath)
          continue
        }
      } catch {
        // ignore
      }
      if (Date.now() > deadline) return null
      Bun.sleepSync(200)
    }
  }
}

async function main() {
  let args
  try {
    args = JSON.parse((await readStdin()) || '{}')
  } catch (err) {
    emit({ type: 'result', ok: false, text: '', error: `bad helper input: ${err?.message ?? err}`, code: 'error' })
    return
  }

  const prompt = String(args.prompt || '').trim()
  if (!prompt) {
    emit({ type: 'result', ok: false, text: '', error: 'empty prompt', code: 'error' })
    return
  }

  const cwd = String(args.cwd || process.env.FREEBUFF_CLI_WORKDIR || path.join(os.homedir(), '.freebuff-cli-work'))
  const timeoutMs = Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 180000
  let conversationId = String(args.conversation_id || '')
  const modelKey = String(args.model_key || '')

  const config = process.env.FREEBUFF_CONFIG_DIR || path.join(os.homedir(), '.config', 'manicode')
  const projects = path.join(config, 'projects')
  const settings = path.join(config, 'settings.json')
  const cliCandidates =
    process.platform === 'win32'
      ? [
          process.env.FREEBUFF_CLI,
          'freebuff.exe',
          'freebuff.cmd',
          'freebuff.bat',
          path.join(process.env.APPDATA || '', 'npm', 'freebuff.cmd'),
          path.join(process.env.APPDATA || '', 'npm', 'freebuff.exe'),
          path.join(os.homedir(), '.bun', 'bin', 'freebuff.exe'),
          path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'freebuff', 'freebuff.exe'),
        ]
      : [process.env.FREEBUFF_CLI, 'freebuff']
  let cli = ''
  for (const candidate of cliCandidates) {
    if (!candidate) continue
    if (fs.existsSync(candidate)) {
      cli = candidate
      break
    }
    const found = Bun.which(candidate)
    if (found) {
      cli = found
      break
    }
  }

  if (!cli) {
    emit({ type: 'result', ok: false, text: '', error: `freebuff CLI not found. Install it (npm install -g freebuff) or set FREEBUFF_CLI to freebuff.exe`, code: 'error' })
    return
  }
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(config, { recursive: true })

  const lockTimeoutMs = Number(process.env.FREEBUFF_CLI_LOCK_TIMEOUT_MS) > 0 ? Number(process.env.FREEBUFF_CLI_LOCK_TIMEOUT_MS) : 30000
  const releaseLock = acquireLock(path.join(config, '.freebuff-bridge.lock'), lockTimeoutMs)
  if (!releaseLock) {
    emit({ type: 'result', ok: false, text: '', error: 'Freebuff CLI bridge is busy with another request', code: 'busy' })
    return
  }
  let restoreSettings = () => {}
  try {
    const originalRaw = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null
    if (modelKey) {
      try {
        const original = originalRaw ? JSON.parse(originalRaw) : {}
        fs.writeFileSync(settings, `${JSON.stringify({ ...original, freebuffModelKey: modelKey }, null, 2)}\n`)
      } catch (err) {
        debug(`could not set model: ${err?.message ?? err}`)
      }
    }
    restoreSettings = () => {
      try {
        if (originalRaw === null) fs.rmSync(settings, { force: true })
        else fs.writeFileSync(settings, originalRaw)
      } catch {
        // ignore
      }
    }

    const baseline = new Set(listChatFiles(projects))
    let target = null
    if (conversationId) {
      const matches = listChatFiles(projects).filter((file) => path.basename(path.dirname(file)) === conversationId)
      if (matches.length) {
        target = matches[0]
        baseline.delete(target)
        debug(`continuing chat ${conversationId}`)
      } else {
        conversationId = ''
      }
    }

    let raw = ''
    let answer = ''
    let error = ''
    let errorCode = ''
    let terminalRef = null
    let wrote = false
    const started = Date.now()
    const deadline = started + Math.max(15000, timeoutMs)

    const command = [cli, '--cwd', cwd, '--trust-agents']
    if (conversationId) command.push('--continue', conversationId)
    const answeredQueries = new Set()

    const proc = Bun.spawn(command, {
      cwd,
      env: (() => {
        const childEnv = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', COLUMNS: '120', LINES: '40' }
        delete childEnv.CODEBUFF_LAUNCHER_PID
        delete childEnv.CODEBUFF_LAUNCHER_VERSION
        return childEnv
      })(),
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      terminal: {
        cols: 120,
        rows: 40,
        data(terminal, data) {
          terminalRef = terminal
          const chunk = new TextDecoder().decode(data)
          raw += chunk
          if (raw.length > 400000) raw = raw.slice(-200000)
          // Answer terminal capability probes the way a real terminal emulator would.
          const tail = raw.slice(-256)
          if (tail.includes('\x1b]11;?') && !answeredQueries.has('osc11')) {
            answeredQueries.add('osc11')
            try {
              terminal.write('\x1b]11;rgb:1e1e/1e1e/1e1e\x07')
            } catch {
              // ignore
            }
          }
          if (tail.includes('\x1b]10;?') && !answeredQueries.has('osc10')) {
            answeredQueries.add('osc10')
            try {
              terminal.write('\x1b]10;rgb:ffff/ffff/ffff\x07')
            } catch {
              // ignore
            }
          }
          if (tail.includes('\x1b[6n') && !answeredQueries.has('dsr')) {
            answeredQueries.add('dsr')
            try {
              terminal.write('\x1b[1;1R')
            } catch {
              // ignore
            }
          }
          if (!wrote && /coding task|current task|enter a|session active/i.test(raw.slice(-200000))) {
            wrote = true
            setTimeout(() => {
              try {
                terminal.write(`${prompt}\r`)
              } catch (err) {
                debug(`write failed: ${err?.message ?? err}`)
              }
            }, 300)
          }
        },
      },
    })

    const killProcTree = () => {
      try {
        proc.kill()
      } catch {
        // ignore
      }
      if (process.platform === 'win32') {
        try {
          Bun.spawnSync(['taskkill', '/PID', String(proc.pid), '/T', '/F'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        } catch {
          // ignore
        }
      }
    }
    process.on('SIGTERM', () => {
      killProcTree()
      process.exit(143)
    })
    process.on('SIGINT', () => {
      killProcTree()
      process.exit(143)
    })

    const emitted = new Map()
    const waitUntil = Math.min(started + 30000, deadline)
    while (!wrote && Date.now() < waitUntil) {
      await sleep(200)
    }
    if (!wrote && terminalRef) {
      // UI text not recognised: give the CLI a moment, then type anyway.
      await sleep(1000)
      try {
        terminalRef.write(`${prompt}\r`)
      } catch {
        // ignore
      }
    }
    debug(`ready after ${Date.now() - started}ms (wrote=${wrote})`)

    while (Date.now() < deadline && !answer) {
      await sleep(250)
      const files = target ? [target] : listChatFiles(projects).filter((file) => !baseline.has(file))
      for (const file of files) {
        let messages
        try {
          messages = JSON.parse(fs.readFileSync(file, 'utf8'))
        } catch {
          continue
        }
        if (!Array.isArray(messages)) continue
        let userIndex = -1
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const m = messages[i]
          if (m?.variant === 'user' && m?.content === prompt) {
            userIndex = i
            break
          }
        }
        if (userIndex < 0) continue
        for (const message of messages.slice(userIndex + 1)) {
          if (message?.variant !== 'ai') continue
          const identifier = String(message.id || path.basename(file))
          const blocks = Array.isArray(message.blocks) ? message.blocks : []
          blocks.forEach((block, position) => {
            if (!block || block.type !== 'text') return
            const key = `${identifier}|${position}|${block.textType || ''}`
            const text = String(block.content || '')
            const sent = emitted.get(key) || 0
            if (text.length > sent) {
              emitted.set(key, text.length)
              emit({ type: block.textType === 'reasoning' ? 'reasoning' : 'content', text: text.slice(sent) })
            }
          })
          if (!message.isComplete) continue
          const visible = blocks
            .filter((b) => b && b.type === 'text' && b.textType !== 'reasoning' && String(b.content || '').trim())
            .map((b) => String(b.content || ''))
            .join('')
            .trim()
          const fallback = blocks
            .filter((b) => b && b.type === 'text')
            .map((b) => String(b.content || ''))
            .join('')
            .trim()
          answer = visible || fallback
          if (answer) {
            conversationId = conversationId || path.basename(path.dirname(file))
            debug(`answer found in ${file}`)
            break
          }
        }
        if (answer) break
      }
      if (!answer && proc.exitCode !== null) {
        await sleep(400)
        break
      }
    }

    if (!answer) {
      const [kind, tail] = classifyFailure(raw)
      errorCode = kind
      if (kind === 'quota') error = `Freebuff CLI reported a quota/limit error: ${tail}`
      else if (kind === 'auth') error = `Freebuff CLI reported a sign-in error: ${tail}`
      else error = `official Freebuff CLI did not return an answer before the timeout${tail ? ` (screen: ${tail.slice(-200)})` : ''}`
    }

    try {
      terminalRef?.write('/exit\r')
    } catch {
      // ignore
    }
    await sleep(600)
    killProcTree()
    emit({ type: 'result', ok: Boolean(answer), text: answer, error, code: answer ? '' : errorCode, conversationId })
  } catch (err) {
    emit({ type: 'result', ok: false, text: '', error: `official Freebuff CLI helper failed: ${err?.message ?? err}`, code: 'error' })
  } finally {
    restoreSettings()
    releaseLock()
  }
}

await main()
process.exit(0)
