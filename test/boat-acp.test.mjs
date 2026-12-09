import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import {
  BoatAcpServer,
  extractPromptText,
  formatToolTitle,
  inferToolKind,
  isCredentialOrQuotaError,
  isGoneSandboxError,
  isRecoverableSandboxError,
  parseModelChoice,
} from '../src/boat-acp.mjs'
import { SessionStore } from '../src/config.mjs'

test('helper functions parse models, prompt blocks, tool metadata and error classes', () => {
  assert.deepEqual(parseModelChoice('default'), { provider: 'default', model: 'default' })
  assert.deepEqual(parseModelChoice('claude/opus-5-5'), { provider: 'claude', model: 'opus-5-5' })
  assert.deepEqual(parseModelChoice('pi/openrouter:anthropic/claude-sonnet-5.5'), {
    provider: 'pi',
    model: 'openrouter:anthropic/claude-sonnet-5.5',
  })
  assert.equal(inferToolKind('Bash'), 'execute')
  assert.equal(inferToolKind('ReadFile'), 'read')
  assert.equal(inferToolKind('Edit'), 'edit')
  assert.equal(inferToolKind('WebFetch'), 'fetch')
  assert.equal(formatToolTitle({ name: 'Bash', input: { command: './gradlew test' } }), 'Bash: ./gradlew test')
  assert.equal(
    extractPromptText([
      { type: 'text', text: 'Fix #2051' },
      { type: 'resource_link', name: 'AGENTS.md', uri: 'file:///AGENTS.md' },
    ]),
    'Fix #2051\n[AGENTS.md](file:///AGENTS.md)',
  )
  assert.equal(isCredentialOrQuotaError('Prompting is locked until Codex is configured (provider_not_configured)'), true)
  assert.equal(isCredentialOrQuotaError('Status 429 Rate limit exceeded'), true)
  assert.equal(isCredentialOrQuotaError('ACP connection closed'), false)
  assert.equal(isCredentialOrQuotaError('claude session not found'), false)
  assert.equal(isRecoverableSandboxError('HTTP 502 Bad Gateway'), true)
  assert.equal(isRecoverableSandboxError('sandbox_direct_failed'), true)
  assert.equal(isGoneSandboxError('404 sandbox_not_found'), true)
  assert.equal(isGoneSandboxError('409 snapshot_data_expired'), true)
})

test('ensureSandboxRunning auto-recovers degraded sandbox and replaces deleted sandbox', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'boat-acp-recover-'))
  try {
    const store = new SessionStore(join(tempHome, 'sessions.json'))
    let recovered = 0
    let getCalls = 0
    const mockApi = {
      async get({ sandboxId }) {
        getCalls++
        if (sandboxId === 'bx_degraded') {
          return { sandbox: { id: sandboxId, state: recovered > 0 ? 'ready' : 'degraded', health: recovered > 0 ? 'ok' : 'degraded' } }
        }
        if (sandboxId === 'bx_deleted1') {
          throw new Error('404 sandbox_not_found')
        }
        return { sandbox: { id: sandboxId, state: 'ready', health: 'ok' } }
      },
      async recover({ sandboxId }) {
        assert.equal(sandboxId, 'bx_degraded')
        recovered++
        return { ok: true }
      },
      async create() {
        return { id: 'bx_newfresh' }
      },
    }
    const server = new BoatAcpServer({ api: mockApi, auth: { apiUrl: 'https://boat.dev' }, store })
    const sent = []
    server.sendAgentText = async (_sid, text) => { sent.push(text) }
    server.notify = async () => {}

    // 1. Degraded sandbox gets recovered and conversationId reset
    const s1 = store.set('s1', { sandboxId: 'bx_degraded', conversationId: 'old-convo', size: 'large', snapshot: 'none' })
    const r1 = await server.ensureSandboxRunning('s1', s1, 'test')
    assert.equal(recovered, 1)
    assert.equal(r1.sandboxId, 'bx_degraded')
    assert.equal(r1.conversationId, null)
    assert.ok(getCalls >= 2)

    // 2. Deleted/expired sandbox gets replaced with a new sandbox automatically
    const s2 = store.set('s2', { sandboxId: 'bx_deleted1', conversationId: 'old-convo', size: 'large', snapshot: 'none' })
    const r2 = await server.ensureSandboxRunning('s2', s2, 'test')
    assert.equal(r2.sandboxId, 'bx_newfresh')
    assert.equal(r2.conversationId, null)
    assert.ok(sent.some(t => t.includes('bx_deleted1')))
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('offline ACP protocol handshake, configOptions, slash commands and session/load', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'boat-acp-offline-'))
  const store = new SessionStore(join(tempHome, 'sessions.json'))
  const mockApi = {
    async listSavedSnapshots() {
      return { snapshots: [{ name: 'dev-warm' }] }
    },
    async sandboxes() {
      return { sandboxes: [{ id: 'bx_abcd1234', name: 'demo', state: 'idle', type: 'large' }] }
    },
  }
  const server = new BoatAcpServer({
    api: mockApi,
    auth: { apiUrl: 'http://127.0.0.1:1' }, // unreachable on purpose -> tests fallback catalog offline
    store,
    defaults: { snapshot: 'dev-warm', size: 'large', model: 'default' },
  })

  const c2s = new TransformStream()
  const s2c = new TransformStream()
  const serverConn = server.app().connect(ndJsonStream(s2c.writable, c2s.readable))

  const updates = []
  const clientConn = client({ name: 'test-air' })
    .onNotification(methods.client.session.update, async ctx => {
      updates.push(ctx.params)
    })
    .connect(ndJsonStream(c2s.writable, s2c.readable))

  try {
    const init = await clientConn.agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-air', version: '1.0.0' },
    })
    assert.equal(init.protocolVersion, 1)
    assert.equal(init.agentInfo.name, 'boat-acp')
    assert.equal(init.agentCapabilities.loadSession, true)

    const created = await clientConn.agent.request(methods.agent.session.new, {
      cwd: '/tmp/my-project',
      mcpServers: [],
    })
    assert.match(created.sessionId, /^boat-/)
    const snapOpt = created.configOptions.find(o => o.id === 'snapshot')
    assert.equal(snapOpt.currentValue, 'dev-warm')
    assert.ok(snapOpt.options.some(o => o.value === 'dev-warm'))

    // Switch Agent -> mistral, then pick mistral-small-4
    const afterAgent = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'mistral',
    })
    assert.equal(afterAgent.configOptions.find(o => o.id === 'agent').currentValue, 'mistral')
    assert.ok(afterAgent.configOptions.find(o => o.id === 'model').options.some(o => o.value === 'mistral-small-4'))

    const afterModel = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'model',
      value: 'mistral-small-4',
    })
    assert.equal(afterModel.configOptions.find(o => o.id === 'model').currentValue, 'mistral-small-4')

    // Switch Agent mistral -> pi: keeps mistral-small-4 because pi supports it!
    const afterPi = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'pi',
    })
    assert.equal(afterPi.configOptions.find(o => o.id === 'agent').currentValue, 'pi')
    assert.equal(afterPi.configOptions.find(o => o.id === 'model').currentValue, 'mistral-small-4')

    // Switch Agent pi -> claude: resets model to default because claude does not have mistral-small-4
    const afterClaude = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'claude',
    })
    assert.equal(afterClaude.configOptions.find(o => o.id === 'agent').currentValue, 'claude')
    assert.equal(afterClaude.configOptions.find(o => o.id === 'model').currentValue, 'default')

    // Switch via /agent slash command
    const agentCmd = await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/agent pi mistral-small-4' }],
    })
    assert.equal(agentCmd.stopReason, 'end_turn')

    const statusRes = await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/status' }],
    })
    assert.equal(statusRes.stopReason, 'end_turn')

    const listRes = await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/list' }],
    })
    assert.equal(listRes.stopReason, 'end_turn')

    const textOut = updates
      .filter(u => u.sessionId === created.sessionId && u.update.sessionUpdate === 'agent_message_chunk')
      .map(u => u.update.content.text)
      .join('')
    assert.match(textOut, /dev-warm/)
    assert.match(textOut, /Agent: `pi` · Model: `mistral-small-4`/)
    assert.match(textOut, /bx_abcd1234/)

    const loaded = await clientConn.agent.request(methods.agent.session.load, {
      sessionId: created.sessionId,
      cwd: '/tmp/my-project',
      mcpServers: [],
    })
    assert.equal(loaded.configOptions.find(o => o.id === 'agent').currentValue, 'pi')
    assert.equal(loaded.configOptions.find(o => o.id === 'model').currentValue, 'mistral-small-4')
  } finally {
    try { clientConn.close() } catch {}
    try { serverConn.close() } catch {}
    server.close()
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('live Boat stdio smoke test (opt-in via BOAT_LIVE_TEST=1)', { skip: !process.env.BOAT_LIVE_TEST }, async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'boat-acp-live-'))
  const child = spawn(process.execPath, ['src/index.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      BOAT_ACP_STATE_FILE: join(tempHome, 'sessions.json'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.on('data', d => { stderr += d.toString() })

  const acpClient = client({ name: 'test-air-live' })
    .onNotification(methods.client.session.update, async () => {})
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))

  try {
    const init = await acpClient.agent.request(methods.agent.initialize, {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-air-live', version: '1.0.0' },
    })
    assert.equal(init.agentInfo.name, 'boat-acp')
    const created = await acpClient.agent.request(methods.agent.session.new, {
      cwd: tempHome,
      mcpServers: [],
    })
    const res = await acpClient.agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/list' }],
    })
    assert.equal(res.stopReason, 'end_turn')
  } finally {
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    child.kill('SIGKILL')
    rmSync(tempHome, { recursive: true, force: true })
  }
  assert.equal(stderr, '', `unexpected stderr: ${stderr}`)
})
