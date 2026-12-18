import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FreebuffCliBridgePlugin, _internal } from './index.mjs'

const { messagesToPrompt, jsonCompletion, sseCompletion, collectAccounts, pickAccount, startBrowserSignIn, findCli, managedCliPath } = _internal

test('messagesToPrompt: single user message is passed through with system text', () => {
  assert.equal(messagesToPrompt([{ role: 'user', content: 'hi' }]), 'hi')
  assert.equal(
    messagesToPrompt([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ]),
    'be brief\n\nhi',
  )
})

test('messagesToPrompt: multi-turn conversation is flattened', () => {
  const prompt = messagesToPrompt([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: [{ type: 'text', text: 'c' }, { type: 'image_url', image_url: { url: 'x' } }] },
  ])
  assert.match(prompt, /^sys/)
  assert.match(prompt, /User: a/)
  assert.match(prompt, /Assistant: b/)
  assert.match(prompt, /User: c\n\[image omitted: text-only bridge\]/)
})

test('completion payloads have OpenAI chat shapes', async () => {
  const json = jsonCompletion('id-1', 'freebuff', 'OK', 'hello')
  assert.equal(json.object, 'chat.completion')
  assert.equal(json.choices[0].message.content, 'OK')
  assert.equal(json.choices[0].finish_reason, 'stop')
  assert.ok(json.usage.total_tokens > 0)

  const res = sseCompletion('id-2', 'freebuff', 'hello world', 'hi')
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /chat\.completion\.chunk/)
  assert.match(text, /data: \[DONE\]/)
})

test('plugin fetch drives the helper and returns a chat completion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cli-test-'))
  const cfg = path.join(tmp, 'manicode')
  fs.mkdirSync(cfg, { recursive: true })
  fs.writeFileSync(path.join(cfg, 'credentials.json'), JSON.stringify({ default: { authToken: 'tok' } }))
  const helper = path.join(tmp, 'fake_helper.mjs')
  fs.writeFileSync(
    helper,
    `let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const a=JSON.parse(input);console.log(JSON.stringify({type:'content',text:'O'}));console.log(JSON.stringify({type:'result',ok:true,text:'OK:'+a.prompt.slice(0,10),conversationId:'c1'}));});`,
  )
  process.env.FREEBUFF_CONFIG_DIR = cfg
  process.env.FREEBUFF_CLI_HELPER = helper
  process.env.FREEBUFF_CLI_PYTHON = process.execPath
  process.env.FREEBUFF_CLI_STATE = path.join(tmp, 'state.json')
  try {
    const hooks = await FreebuffCliBridgePlugin()
    const models = await hooks.provider.models({})
    assert.ok(models.freebuff)
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'cli' }))
    const res = await loader.fetch('http://freebuff-cli-bridge.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'freebuff', stream: false, messages: [{ role: 'user', content: 'hello there' }] }),
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.choices[0].message.content, 'OK:hello ther')
  } finally {
    delete process.env.FREEBUFF_CONFIG_DIR
    delete process.env.FREEBUFF_CLI_HELPER
    delete process.env.FREEBUFF_CLI_PYTHON
    delete process.env.FREEBUFF_CLI_STATE
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('collectAccounts reads the Magpie account map and single records', () => {
  const accounts = collectAccounts({
    'freebuff-cli': { type: 'api', key: 'tok-a', metadata: { accountId: 'a@example.com', configDir: '/tmp/a' } },
    'freebuff-cli#qdu63n': { type: 'api', key: 'tok-b', metadata: { accountId: 'b@example.com', configDir: '/tmp/b' } },
  })
  assert.equal(accounts.length, 2)
  assert.deepEqual(
    accounts.map((a) => a.id),
    ['a@example.com', 'b@example.com'],
  )
  assert.equal(accounts[1].configDir, '/tmp/b')

  const single = collectAccounts({ type: 'api', key: 'cli' })
  assert.equal(single.length, 1)
  assert.equal(single[0].id, 'default')
})

test('pickAccount round-robins and skips cooling accounts', () => {
  const accounts = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const state = { lastIndex: -1, cooldowns: {} }
  assert.equal(pickAccount(accounts, state).index, 0)
  state.lastIndex = 0
  assert.equal(pickAccount(accounts, state).index, 1)
  state.lastIndex = 1
  state.cooldowns.b = Date.now() + 60000
  const picked = pickAccount(accounts, state)
  assert.equal(picked.account.id, 'c')
  state.cooldowns.a = Date.now() + 60000
  state.cooldowns.c = Date.now() + 60000
  assert.equal(pickAccount(accounts, state), null)
})

test('multi-account fetch rotates to the next account when one is out of quota', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cli-multi-'))
  const helper = path.join(tmp, 'fake_helper.mjs')
  fs.writeFileSync(
    helper,
    `let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const a=JSON.parse(input);const dir=process.env.FREEBUFF_CONFIG_DIR||'';if(dir.endsWith('acct-a')){console.log(JSON.stringify({type:'result',ok:false,error:'Freebuff CLI reported a quota/limit error: out of credits',code:'quota'}));}else{console.log(JSON.stringify({type:'result',ok:true,text:'FROM_B',conversationId:'c1'}));}});`,
  )
  process.env.FREEBUFF_CLI_HELPER = helper
  process.env.FREEBUFF_CLI_PYTHON = process.execPath
  process.env.FREEBUFF_CLI_STATE = path.join(tmp, 'state.json')
  process.env.FREEBUFF_CLI_ACCOUNTS_DIR = tmp
  try {
    const hooks = await FreebuffCliBridgePlugin()
    const authMap = {
      'freebuff-cli': { type: 'api', key: 'tok-a', metadata: { accountId: 'a@example.com', configDir: path.join(tmp, 'acct-a') } },
      'freebuff-cli#x': { type: 'api', key: 'tok-b', metadata: { accountId: 'b@example.com', configDir: path.join(tmp, 'acct-b') } },
    }
    const loader = await hooks.auth.loader(async () => authMap)
    const res = await loader.fetch('http://freebuff-cli-bridge.invalid/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'freebuff', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.choices[0].message.content, 'FROM_B')
    const state = JSON.parse(fs.readFileSync(process.env.FREEBUFF_CLI_STATE, 'utf8'))
    assert.ok(state.cooldowns['a@example.com'] > Date.now())
    assert.equal(state.cooldowns['b@example.com'], undefined)
  } finally {
    delete process.env.FREEBUFF_CLI_HELPER
    delete process.env.FREEBUFF_CLI_PYTHON
    delete process.env.FREEBUFF_CLI_STATE
    delete process.env.FREEBUFF_CLI_ACCOUNTS_DIR
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('browser sign-in creates an isolated CLI account directory', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cli-browser-'))
  const realFetch = globalThis.fetch
  process.env.FREEBUFF_CLI_ACCOUNTS_DIR = tmp
  process.env.FREEBUFF_LOGIN_POLL_MS = '5'
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/auth/cli/code') {
      const body = JSON.parse(init.body)
      assert.match(body.fingerprintId, /^[0-9a-f-]{36}$/)
      return new Response(
        JSON.stringify({
          fingerprintId: body.fingerprintId,
          fingerprintHash: 'hash-1',
          loginUrl: 'https://www.codebuff.com/login?auth_code=abc',
          expiresAt: Date.now() + 3600000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.pathname === '/api/auth/cli/status') {
      return new Response(
        JSON.stringify({ user: { id: 'u-1', email: 'new@example.com', name: 'New', authToken: 'tok-new' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }
  try {
    const flow = await startBrowserSignIn()
    assert.equal(flow.url, 'https://freebuff.com/login?auth_code=abc')
    const result = await flow.callback()
    assert.equal(result.type, 'success')
    assert.equal(result.key, 'tok-new')
    assert.equal(result.metadata.accountId, 'new@example.com')
    const creds = JSON.parse(fs.readFileSync(path.join(result.metadata.configDir, 'credentials.json'), 'utf8'))
    assert.equal(creds.default.authToken, 'tok-new')
  } finally {
    globalThis.fetch = realFetch
    delete process.env.FREEBUFF_CLI_ACCOUNTS_DIR
    delete process.env.FREEBUFF_LOGIN_POLL_MS
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
test('findCli prefers FREEBUFF_CLI and managedCliPath follows the bin dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cli-find-'))
  const oldCli = process.env.FREEBUFF_CLI
  const oldBin = process.env.FREEBUFF_CLI_BIN_DIR
  try {
    const fake = path.join(tmp, process.platform === 'win32' ? 'freebuff.exe' : 'freebuff')
    fs.writeFileSync(fake, '')
    process.env.FREEBUFF_CLI_BIN_DIR = tmp
    assert.equal(managedCliPath(), fake)
    process.env.FREEBUFF_CLI = fake
    assert.equal(findCli(), fake)
  } finally {
    if (oldCli === undefined) delete process.env.FREEBUFF_CLI
    else process.env.FREEBUFF_CLI = oldCli
    if (oldBin === undefined) delete process.env.FREEBUFF_CLI_BIN_DIR
    else process.env.FREEBUFF_CLI_BIN_DIR = oldBin
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})