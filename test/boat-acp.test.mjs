import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import {
  BoatAcpServer,
  extractPromptParts,
  extractPromptText,
  extractToolLocations,
  formatToolResultText,
  formatToolTitle,
  inferToolKind,
  isCredentialOrQuotaError,
  isGoneSandboxError,
  isRecoverableSandboxError,
  parseModelChoice,
  sandboxIdFromSessionId,
} from '../src/boat-acp.mjs'
import { SessionStore, fetchAgentCatalog } from '../src/config.mjs'
import { startMockBoatServer } from './mock-boat-server.mjs'
import { detectGitContext, exportLocalPatch, parseGithubRepo } from '../src/git.mjs'

test('helper functions parse models, prompt blocks, tool envelopes, locations and error classes', () => {
  assert.deepEqual(parseModelChoice('default'), { provider: 'default', model: 'default' })
  assert.deepEqual(parseModelChoice('claude/opus-5-5'), { provider: 'claude', model: 'opus-5-5' })
  assert.deepEqual(parseModelChoice('pi/openrouter:anthropic/claude-sonnet-5.5'), {
    provider: 'pi',
    model: 'openrouter:anthropic/claude-sonnet-5.5',
  })
  assert.equal(sandboxIdFromSessionId('boat-sandbox-bx_abcd1234'), 'bx_abcd1234')
  assert.equal(sandboxIdFromSessionId('boat-1234'), null)

  assert.equal(inferToolKind('Bash'), 'execute')
  assert.equal(inferToolKind('ReadFile'), 'read')
  assert.equal(inferToolKind('Edit'), 'edit')
  assert.equal(inferToolKind('WebFetch'), 'fetch')
  assert.equal(formatToolTitle({ name: 'Bash', input: { command: './gradlew test' } }), 'Bash: ./gradlew test')

  // Unpacking Boat JSON tool envelopes
  assert.equal(
    formatToolResultText({
      content: JSON.stringify({ type: 'bash_output', command: 'uname -a', content: 'Linux boat 6.8\n', error: false }),
    }),
    'Linux boat 6.8\n',
  )
  assert.equal(
    formatToolResultText({
      content: JSON.stringify({
        type: 'file_content',
        filePath: 'intellij-erlang/README.md',
        lines: [{ number: 1, content: '# Erlang' }, { number: 2, content: 'Hello' }],
      }),
    }),
    '1: # Erlang\n2: Hello',
  )
  assert.equal(
    formatToolResultText({
      content: JSON.stringify({ type: 'file_write', filePath: 'src/a.erl', content: '' }),
    }),
    'Updated src/a.erl',
  )

  // File locations extraction
  assert.deepEqual(
    extractToolLocations(
      { name: 'Read', input: { file_path: 'intellij-erlang/src/Foo.java', offset: 42 } },
      { content: JSON.stringify({ type: 'file_content', filePath: 'intellij-erlang/src/Foo.java' }) },
    ),
    [
      { path: '/home/user/intellij-erlang/src/Foo.java', line: 42 },
      { path: '/home/user/intellij-erlang/src/Foo.java' },
    ],
  )

  // Prompt text + image extraction
  const parts = extractPromptParts([
    { type: 'text', text: 'Fix #2051' },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    { type: 'resource_link', name: 'AGENTS.md', uri: 'file:///AGENTS.md' },
  ])
  assert.equal(parts.text, 'Fix #2051\n[AGENTS.md](file:///AGENTS.md)')
  assert.deepEqual(parts.images, [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }])
  assert.equal(extractPromptText([{ type: 'text', text: 'hi' }]), 'hi')

  assert.equal(isCredentialOrQuotaError('Prompting is locked until Codex is configured (provider_not_configured)'), true)
  assert.equal(isCredentialOrQuotaError('Status 429 Rate limit exceeded'), true)
  assert.equal(isCredentialOrQuotaError('Mistral API error (403): tier_not_allowed'), true)
  assert.equal(isCredentialOrQuotaError('ACP connection closed'), false)
  assert.equal(isCredentialOrQuotaError('claude session not found'), false)
  assert.equal(isRecoverableSandboxError('HTTP 502 Bad Gateway'), true)
  assert.equal(isRecoverableSandboxError('sandbox_direct_failed'), true)
  assert.equal(isGoneSandboxError('404 sandbox_not_found'), true)
  assert.equal(isGoneSandboxError('409 snapshot_data_expired'), true)
})

test('fetchAgentCatalog filters agents and models to only connected Boat credentials', async () => {
  const srv = await startMockBoatServer()
  try {
    const onlyAnthropicApi = {
      async listCredentialProfiles() {
        return { profiles: [{ isDefault: true, connected: ['anthropic-api-key'] }] }
      },
    }
    const cat = await fetchAgentCatalog(srv.url, onlyAnthropicApi)
    assert.equal(cat.filtered, true)
    assert.deepEqual(cat.agents.map(a => a.id), ['claude', 'pi'])
    assert.ok(cat.agents.every(a => a.models.every(m => m.connected)))

    const noMatchingCredApi = {
      async listCredentialProfiles() {
        return { profiles: [{ isDefault: true, connected: ['mistral-api-key'] }] }
      },
    }
    const emptyFallback = await fetchAgentCatalog(srv.url, noMatchingCredApi)
    assert.ok(emptyFallback.agents.length > 0)

    const showAllCat = await fetchAgentCatalog(srv.url, onlyAnthropicApi, { showAll: true })
    assert.equal(showAllCat.filtered, false)
    assert.equal(showAllCat.agents[0].id, 'default')
  } finally {
    await srv.close()
  }
})

test('git context detection and local patch export', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'boat-acp-git-'))
  try {
    execFileSync('git', ['init', '-b', 'feat-demo'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/example/demo.git'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'a.txt'), 'hello\n')
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const ctx = await detectGitContext(repoDir)
    assert.equal(ctx.branch, 'feat-demo')
    assert.equal(ctx.remoteUrl, 'https://github.com/example/demo.git')
    assert.equal(ctx.githubRepo, 'example/demo')
    assert.equal(parseGithubRepo('git@github.com:ignatov/boat-acp.git'), 'ignatov/boat-acp')
    assert.equal(parseGithubRepo('https://github.com/ignatov/intellij-erlang'), 'ignatov/intellij-erlang')
    assert.equal(parseGithubRepo('https://gitlab.com/foo/bar.git'), null)

    writeFileSync(join(repoDir, 'a.txt'), 'hello world\n')
    const exported = await exportLocalPatch(repoDir)
    assert.match(exported.diff, /\+hello world/)
    assert.match(exported.stat, /a\.txt/)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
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

    const s1 = store.set('s1', { sandboxId: 'bx_degraded', conversationId: 'old-convo', size: 'large', snapshot: 'none' })
    const r1 = await server.ensureSandboxRunning('s1', s1, 'test')
    assert.equal(recovered, 1)
    assert.equal(r1.sandboxId, 'bx_degraded')
    assert.equal(r1.conversationId, null)
    assert.ok(getCalls >= 2)

    const s2 = store.set('s2', { sandboxId: 'bx_deleted1', conversationId: 'old-convo', size: 'large', snapshot: 'none' })
    const r2 = await server.ensureSandboxRunning('s2', s2, 'test')
    assert.equal(r2.sandboxId, 'bx_newfresh')
    assert.equal(r2.conversationId, null)
    assert.ok(sent.some(t => t.includes('bx_deleted1')))
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('offline ACP protocol: capabilities, linked Agent/Model, session/list, synthetic load, usage_update, images, /desktop', async () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'boat-acp-offline-'))
  const store = new SessionStore(join(tempHome, 'sessions.json'))
  const writtenFiles = []
  const stoppedIds = []
  const deletedIds = []
  const updatedTtls = []
  const forkedFrom = []
  const commandsRun = []
  const addedRepos = []
  const mockApi = {
    async listSavedSnapshots() {
      return { snapshots: [{ name: 'dev-warm' }] }
    },
    async repos() {
      return {
        subenvironmentId: 'env-base-1',
        selectedRepositories: [],
        installations: [
          { repositories: [{ databaseId: '98765', fullName: 'example/demo' }] },
        ],
      }
    },
    async addEnvironmentRepo({ environmentId, addEnvironmentRepoRequest }) {
      addedRepos.push({ environmentId, ...addEnvironmentRepoRequest })
      return { ok: true }
    },
    async sandboxes() {
      return {
        sandboxes: [
          { id: 'bx_abcd1234', name: 'ci-worker', state: 'idle', type: 'large', updatedAt: '2026-12-09T12:00:00Z' },
        ],
      }
    },
    async get({ sandboxId }) {
      return { sandbox: { id: sandboxId, name: 'ci-worker', state: 'ready', health: 'ok', type: 'large', vcpu: 8, memoryGB: 16 } }
    },
    async fork({ sandboxId, forkRequest }) {
      forkedFrom.push({ sandboxId, ...forkRequest })
      return { id: 'bx_fork9999', sandbox: { id: 'bx_fork9999', state: 'ready' } }
    },
    async command({ sandboxId, command, commandRequest }) {
      commandsRun.push({ sandboxId, command: command || commandRequest?.command })
      return { exitCode: 0, stdout: 'Cloning...', stderr: '' }
    },
    async stop({ sandboxId }) {
      stoppedIds.push(sandboxId)
      return { ok: true }
    },
    async deleteSandbox({ sandboxId }) {
      deletedIds.push(sandboxId)
      return { ok: true }
    },
    async update({ sandboxId, updateSandboxRequest }) {
      updatedTtls.push({ sandboxId, ...updateSandboxRequest })
      return { ok: true }
    },
    async events() {
      return {
        events: [
          { id: 'e1', type: 'prompt', data: { prompt: 'run check' } },
          {
            id: 'e2',
            type: 'response',
            data: {
              content: 'All green.',
              tools: [
                {
                  use: { id: 't1', name: 'Bash', input: { command: 'npm test' } },
                  result: {
                    tool_use_id: 't1',
                    is_error: false,
                    content: JSON.stringify({ type: 'bash_output', content: '3 passed\n' }),
                  },
                },
              ],
            },
          },
        ],
      }
    },
    async conversations() {
      return { conversations: [] }
    },
    async usage() {
      return { dollars: 0.0425 }
    },
    async getSandboxAiUsage() {
      return { totalCostUsd: 0.12, totalTokens: 4200 }
    },
    async desktop() {
      return { desktopUrl: 'https://desktop.boat.dev/bx_abcd1234', provisioning: false }
    },
    async writeFile({ sandboxId, fileWriteRequest }) {
      writtenFiles.push({ sandboxId, ...fileWriteRequest })
      return { ok: true }
    },
  }
  const server = new BoatAcpServer({
    api: mockApi,
    auth: { apiUrl: 'http://127.0.0.1:1' },
    store,
    defaults: { snapshot: 'dev-warm', size: 'large', provider: 'default', model: 'default' },
  })

  const c2s = new TransformStream()
  const s2c = new TransformStream()
  const serverConn = server.app().connect(ndJsonStream(s2c.writable, c2s.readable))

  const updates = []
  const clientConn = client({ name: 'test-air' })
    .onNotification(methods.client.session.update, async ctx => {
      updates.push(ctx.params)
    })
    .onRequest(methods.client.session.requestPermission, async () => {
      return { outcome: { outcome: 'selected', optionId: 'connect' } }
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
    assert.equal(init.agentCapabilities.promptCapabilities.image, true)
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.list, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.archive, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.delete, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.fork, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.setTitle, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.resume, {})
    assert.deepEqual(init.agentCapabilities.sessionCapabilities.status, {})

    // session/list includes unattached cloud sandboxes
    const listed = await clientConn.agent.request(methods.agent.session.list, {})
    assert.ok(listed.sessions.some(s => s.sessionId === 'boat-sandbox-bx_abcd1234'))

    // session/load on a cloud-only sandbox auto-attaches, replays unpacked tool output, and emits usage_update
    await clientConn.agent.request(methods.agent.session.load, {
      sessionId: 'boat-sandbox-bx_abcd1234',
      cwd: tempHome,
      mcpServers: [],
    })
    const toolUpdate = updates.find(
      u => u.sessionId === 'boat-sandbox-bx_abcd1234' && u.update.sessionUpdate === 'tool_call_update',
    )
    assert.equal(toolUpdate.update.content[0].content.text, '3 passed\n')

    // Wait a tick for async usage_update
    await new Promise(r => setTimeout(r, 30))
    const usageUpdate = updates.find(
      u => u.sessionId === 'boat-sandbox-bx_abcd1234' && u.update.sessionUpdate === 'usage_update',
    )
    assert.ok(usageUpdate, 'usage_update emitted')
    assert.equal(usageUpdate.update.cost.currency, 'USD')
    assert.equal(usageUpdate.update.cost.amount, 0.1625)

    // /desktop returns browser URL
    const deskRes = await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: 'boat-sandbox-bx_abcd1234',
      prompt: [{ type: 'text', text: '/desktop' }],
    })
    assert.equal(deskRes.stopReason, 'end_turn')
    assert.ok(
      updates.some(
        u => u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.text.includes('https://desktop.boat.dev/bx_abcd1234'),
      ),
    )

    // Image upload helper writes base64 file into attachments/
    const uploaded = await server.uploadPromptImages('boat-sandbox-bx_abcd1234', 'bx_abcd1234', [
      { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ])
    assert.equal(uploaded.length, 1)
    assert.match(uploaded[0], /^\/home\/user\/attachments\/air-\d+-1\.png$/)
    assert.equal(writtenFiles[0].encoding, 'base64')

    // session/new + linked Agent/Model switching
    const created = await clientConn.agent.request(methods.agent.session.new, {
      cwd: tempHome,
      mcpServers: [],
    })
    assert.match(created.sessionId, /^boat-/)
    const snapOpt = created.configOptions.find(o => o.id === 'snapshot')
    assert.equal(snapOpt.currentValue, 'dev-warm')

    const afterAgent = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'mistral',
    })
    assert.equal(afterAgent.configOptions.find(o => o.id === 'agent').currentValue, 'mistral')
    assert.equal(afterAgent.configOptions.find(o => o.id === 'model').currentValue, 'mistral/default')

    // Model dropdown has grouped options across ALL agents (e.g. mistral/mistral-small-4, pi/mistral-small-4, claude/opus-5-5)
    const modelOpt = afterAgent.configOptions.find(o => o.id === 'model')
    const allModelValues = modelOpt.options.flatMap(g => g.options.map(o => o.value))
    assert.ok(allModelValues.includes('mistral/mistral-small-4'))
    assert.ok(allModelValues.includes('pi/mistral-small-4'))
    assert.ok(allModelValues.includes('claude/opus-5-5'))

    const pickedModel = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'model',
      value: 'mistral/mistral-small-4',
    })
    assert.equal(pickedModel.configOptions.find(o => o.id === 'model').currentValue, 'mistral/mistral-small-4')
    assert.equal(pickedModel.configOptions.find(o => o.id === 'agent').currentValue, 'mistral')

    // Switch Agent mistral -> pi: keeps mistral-small-4 because pi supports it!
    const afterPi = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'pi',
    })
    assert.equal(afterPi.configOptions.find(o => o.id === 'agent').currentValue, 'pi')
    assert.equal(afterPi.configOptions.find(o => o.id === 'model').currentValue, 'pi/mistral-small-4')

    // Switch Agent pi -> claude: resets model to claude/default
    const afterClaude = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'agent',
      value: 'claude',
    })
    assert.equal(afterClaude.configOptions.find(o => o.id === 'agent').currentValue, 'claude')
    assert.equal(afterClaude.configOptions.find(o => o.id === 'model').currentValue, 'claude/default')

    // Picking a model from another agent directly in Model switches BOTH Agent and Model in one click!
    const directSwitch = await clientConn.agent.request(methods.agent.session.setConfigOption, {
      sessionId: created.sessionId,
      configId: 'model',
      value: 'pi/mistral-small-4',
    })
    assert.equal(directSwitch.configOptions.find(o => o.id === 'agent').currentValue, 'pi')
    assert.equal(directSwitch.configOptions.find(o => o.id === 'model').currentValue, 'pi/mistral-small-4')

    await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: '/agent pi mistral-small-4' }],
    })
    const loaded = await clientConn.agent.request(methods.agent.session.load, {
      sessionId: created.sessionId,
      cwd: tempHome,
      mcpServers: [],
    })
    assert.equal(loaded.configOptions.find(o => o.id === 'agent').currentValue, 'pi')
    assert.equal(loaded.configOptions.find(o => o.id === 'model').currentValue, 'pi/mistral-small-4')

    // ACP TCK conformance checks:
    // 1. session/list with unmatched cwd returns []
    const unmatched = await clientConn.agent.request(methods.agent.session.list, { cwd: '/no/such/dir' })
    assert.deepEqual(unmatched.sessions, [])

    // 2. session/list with unknown cursor fails with -32602
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.list, { cursor: 'never-issued' }),
      err => err?.code === -32602,
    )

    // 3. setConfigOption with unsupported value fails with -32602
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: 'agent',
        value: '_unknown_agent',
      }),
      err => err?.code === -32602,
    )

    // 4. Unknown session and closed session fail with -32002 and data.sessionId
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.prompt, {
        sessionId: 'never-created-session',
        prompt: [{ type: 'text', text: 'hi' }],
      }),
      err => err?.code === -32002 && err?.data?.sessionId === 'never-created-session',
    )

    // 5. Archive stops VM & moves session to archived=only; unarchive brings it back; invalid filter -> -32602
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.list, { archived: '_invalid_filter' }),
      err => err?.code === -32602,
    )
    await clientConn.agent.request(methods.agent.session.archive, { sessionId: 'boat-sandbox-bx_abcd1234' })
    assert.ok(stoppedIds.includes('bx_abcd1234'), 'archiving stopped the attached Boat sandbox')
    const defaultAfterArchive = await clientConn.agent.request(methods.agent.session.list, { cwd: tempHome })
    assert.ok(!defaultAfterArchive.sessions.some(s => s.sessionId === 'boat-sandbox-bx_abcd1234'))
    const onlyArchived = await clientConn.agent.request(methods.agent.session.list, { cwd: tempHome, archived: 'only' })
    assert.ok(onlyArchived.sessions.some(s => s.sessionId === 'boat-sandbox-bx_abcd1234' && s.archived === true))
    await clientConn.agent.request(methods.agent.session.unarchive, { sessionId: 'boat-sandbox-bx_abcd1234' })
    const defaultAfterUnarchive = await clientConn.agent.request(methods.agent.session.list, { cwd: tempHome })
    assert.ok(defaultAfterUnarchive.sessions.some(s => s.sessionId === 'boat-sandbox-bx_abcd1234' && s.archived === false))

    // 6. Idle auto-stop helper updates server-side TTL to idleTtlSeconds (900s default)
    await server.scheduleIdleAutoStop('bx_abcd1234')
    assert.ok(updatedTtls.some(u => u.sandboxId === 'bx_abcd1234' && u.ttlSeconds === 900))

    // 6b. session/set_title normalizes title & renames Boat sandbox synchronously; empty title -> -32602
    const renamed = await clientConn.agent.request(methods.agent.session.setTitle, {
      sessionId: 'boat-sandbox-bx_abcd1234',
      title: '  Fix   issue  #2051  ',
    })
    assert.equal(renamed.title, 'Fix issue #2051')
    assert.ok(updatedTtls.some(u => u.sandboxId === 'bx_abcd1234' && u.name === 'Fix issue #2051'))
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.setTitle, { sessionId: 'boat-sandbox-bx_abcd1234', title: '   ' }),
      err => err?.code === -32602,
    )

    // 6c. session/fork forks attached Boat sandbox into a parallel VM & rejects unissued cursorId with -32602
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.fork, {
        sessionId: 'boat-sandbox-bx_abcd1234',
        cwd: tempHome,
        cursorId: '_tck_fake_cursor',
      }),
      err => err?.code === -32602,
    )
    const forkedRes = await clientConn.agent.request(methods.agent.session.fork, {
      sessionId: 'boat-sandbox-bx_abcd1234',
      cwd: tempHome,
    })
    assert.match(forkedRes.sessionId, /^boat-/)
    assert.equal(forkedFrom.length, 1)
    assert.equal(forkedFrom[0].sandboxId, 'bx_abcd1234')
    assert.equal(store.get(forkedRes.sessionId).sandboxId, 'bx_fork9999')

    // 6d. autoCloneRepoIfNeeded clones origin + branch when snapshot is 'none', skips when snapshot is set
    await server.autoCloneRepoIfNeeded(created.sessionId, 'bx_fork9999', {
      snapshot: 'none',
      gitContext: { repoName: 'demo', remoteUrl: 'https://github.com/example/demo.git', branch: 'feat-x' },
    })
    assert.equal(commandsRun.length, 1)
    assert.match(commandsRun[0].command, /git clone --depth 50 'https:\/\/github\.com\/example\/demo\.git' '\/home\/user\/demo'/)
    assert.match(commandsRun[0].command, /checkout 'feat-x'/)
    await server.autoCloneRepoIfNeeded(created.sessionId, 'bx_fork9999', {
      snapshot: 'dev-warm',
      gitContext: { repoName: 'demo', remoteUrl: 'https://github.com/example/demo.git', branch: 'feat-x' },
    })
    assert.equal(commandsRun.length, 1, 'skipped auto-clone when booting from saved snapshot')

    // 6e. session/status reports open -> close -> saved -> session/resume -> open (without replaying history!)
    const stOpen = await clientConn.agent.request(methods.agent.session.status, { sessionId: forkedRes.sessionId })
    assert.equal(stOpen.status, 'open')
    await clientConn.agent.request(methods.agent.session.close, { sessionId: forkedRes.sessionId })
    const stSaved = await clientConn.agent.request(methods.agent.session.status, { sessionId: forkedRes.sessionId })
    assert.equal(stSaved.status, 'saved')
    const beforeResumeCount = updates.length
    const resumed = await clientConn.agent.request(methods.agent.session.resume, {
      sessionId: forkedRes.sessionId,
      cwd: tempHome,
      mcpServers: [],
    })
    assert.ok(Array.isArray(resumed.configOptions))
    const replayedHistory = updates
      .slice(beforeResumeCount)
      .filter(u => u.sessionId === forkedRes.sessionId && ['user_message_chunk', 'agent_message_chunk'].includes(u.update.sessionUpdate))
    assert.equal(replayedHistory.length, 0, 'session/resume must not replay history')
    const stReopened = await clientConn.agent.request(methods.agent.session.status, { sessionId: forkedRes.sessionId })
    assert.equal(stReopened.status, 'open')

    // 6f. /setup triggers 1-click GitHub repo attach via requestPermission -> addEnvironmentRepo
    store.update(forkedRes.sessionId, {
      gitContext: { repoName: 'demo', githubRepo: 'example/demo', branch: 'main', remoteUrl: 'https://github.com/example/demo.git' },
    })
    await clientConn.agent.request(methods.agent.session.prompt, {
      sessionId: forkedRes.sessionId,
      prompt: [{ type: 'text', text: '/setup' }],
    })
    assert.equal(addedRepos.length, 1)
    assert.equal(addedRepos[0].environmentId, 'env-base-1')
    assert.equal(addedRepos[0].repositoryId, '98765')

    // 7. session/delete permanently deletes the Boat sandbox and hides session under all archive filters
    await clientConn.agent.request(methods.agent.session.delete, { sessionId: 'boat-sandbox-bx_abcd1234' })
    assert.ok(deletedIds.includes('bx_abcd1234'), 'deleting removed the attached Boat sandbox')
    const includeAfterDelete = await clientConn.agent.request(methods.agent.session.list, { cwd: tempHome, archived: 'include' })
    assert.ok(!includeAfterDelete.sessions.some(s => s.sessionId === 'boat-sandbox-bx_abcd1234'))
    // Deleting unknown session succeeds silently (ACP-DELETE-002)
    await clientConn.agent.request(methods.agent.session.delete, { sessionId: 'never-created-session' })

    await clientConn.agent.request(methods.agent.session.close, { sessionId: created.sessionId })
    await assert.rejects(
      clientConn.agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'hi' }],
      }),
      err => err?.code === -32002 && err?.data?.sessionId === created.sessionId,
    )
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
