import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import {
  ResponseError,
  streamCommand,
  streamEvents,
  streamPrompt,
  waitUntilReady,
} from '@boatdev/sdk'
import {
  DEFAULT_THINKING_LEVELS,
  FALLBACK_CATALOG,
  SANDBOX_SIZES,
  SessionStore,
  THINKING_LABELS,
  createBoatClient,
  fetchAgentCatalog,
  fetchSnapshotOptions,
} from './config.mjs'

const VERSION = '0.2.0'

const AVAILABLE_COMMANDS = [
  { name: 'agent', description: 'Switch coding agent harness and optional model (keeps thread)', input: { hint: '<claude|codex|pi|opencode|prime|kimi|mistral|antigravity> [model]' } },
  { name: 'status', description: 'Show Boat sandbox status, active agent, SSH command, and cost' },
  { name: 'exec', description: 'Run a shell command in the cloud sandbox', input: { hint: '<command>' } },
  { name: 'new', description: 'Start a fresh agent conversation in the same sandbox' },
  { name: 'attach', description: 'Attach this chat to an existing Boat sandbox ID', input: { hint: '<bx_xxxxxxxx>' } },
  { name: 'stop', description: 'Stop and snapshot the current Boat sandbox' },
  { name: 'recover', description: 'Recover an unresponsive Boat sandbox (restarts agent/machine, keeps disk)' },
  { name: 'snapshot', description: 'Save the current sandbox as a named snapshot', input: { hint: '<name>' } },
  { name: 'list', description: 'List your Boat sandboxes' },
]

/** Maps a Boat tool name to an ACP ToolKind. */
export function inferToolKind(name = '') {
  const n = String(name).toLowerCase()
  if (/(bash|shell|exec|terminal|command|run)/.test(n)) return 'execute'
  if (/(read|view|cat|glob|find|grep|search|list|ls)/.test(n)) return 'read'
  if (/(edit|write|patch|replace|create|delete|mv|rm)/.test(n)) return 'edit'
  if (/(fetch|http|web|browse|url|curl)/.test(n)) return 'fetch'
  return 'other'
}

/** Builds a short human-readable title for a Boat tool_use entry. */
export function formatToolTitle(use) {
  const name = use?.name || 'Tool'
  const input = use?.input && typeof use.input === 'object' ? use.input : null
  if (!input) return name
  const detail = input.command || input.cmd || input.path || input.file_path || input.pattern || input.query || input.url
  if (typeof detail === 'string' && detail.trim()) {
    const line = detail.trim().split('\n')[0]
    const short = line.length > 72 ? `${line.slice(0, 71)}…` : line
    return `${name}: ${short}`
  }
  return name
}

/** Extracts plain text from an ACP prompt content array. */
export function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return ''
  return prompt
    .map(block => {
      if (block?.type === 'text') return block.text ?? ''
      if (block?.type === 'resource_link') return `[${block.name ?? block.uri}](${block.uri ?? ''})`
      if (block?.type === 'resource' && block.resource?.text) return block.resource.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
    .trim()
}

/** Parses legacy `provider/model` string into `{ provider, model }`. */
export function parseModelChoice(value) {
  if (!value || value === 'default') return { provider: 'default', model: 'default' }
  const slash = value.indexOf('/')
  if (slash <= 0) return { provider: value, model: 'default' }
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) || 'default' }
}

/** Normalizes a stored session record (migrates legacy `modelChoice` -> `provider` + `model`). */
export function normalizeSession(session) {
  if (!session) return null
  if (session.provider !== undefined) {
    return {
      ...session,
      provider: session.provider || 'default',
      model: session.model || 'default',
    }
  }
  const parsed = parseModelChoice(session.modelChoice)
  return {
    ...session,
    provider: parsed.provider,
    model: parsed.model,
  }
}

/** Returns true for auth/billing/rate-limit errors that retrying a conversation or recovering a VM will not fix. */
export function isCredentialOrQuotaError(msg = '') {
  return /provider_not_configured|locked until|unauthorized|forbidden|invalid_api_key|api[ _-]?key|authentication|rate[ _-]?limit|tier_not_allowed|429|401|402|403|payment_required|billing|quota|insufficient|plan_required|fast_mode_not_supported|ultrafast_not_supported|invalid_model|model_not_found/i.test(
    String(msg),
  )
}

/** Returns true when the sandbox/agent server itself is unreachable or unhealthy and `recover()` can bring it back. */
export function isRecoverableSandboxError(msg = '') {
  return /sandbox_direct_failed|sandbox_unreachable|sandbox_not_ready|agent_unreachable|degraded|unhealthy|bad gateway|service unavailable|gateway timeout|\b502\b|\b503\b|\b504\b|econnrefused|econnreset|socket hang up|fetch failed/i.test(
    String(msg),
  )
}

/** Returns true when a sandbox no longer exists or its snapshot expired and a new sandbox must be created. */
export function isGoneSandboxError(msg = '') {
  return /sandbox_not_found|snapshot_data_expired|not_found|\b404\b|deleted/i.test(String(msg))
}

/** Formats a Boat SDK / HTTP error cleanly. */
export async function formatBoatError(error) {
  if (error instanceof ResponseError && error.response) {
    try {
      const body = await error.response.clone().json()
      const code = body?.code || body?.error?.code || `HTTP ${error.response.status}`
      const msg = body?.message || body?.error?.message || error.message
      return `${msg} (${code})`
    } catch {
      return `Boat API HTTP ${error.response.status}: ${error.message}`
    }
  }
  return error?.message || String(error)
}

/** Normalizes a Boat tool result into plain text for ACP tool_call_update content. */
function formatToolResultText(result) {
  if (!result) return ''
  const raw = result.content ?? result.output ?? result
  if (typeof raw === 'string') return raw
  try {
    return JSON.stringify(raw, null, 2)
  } catch {
    return String(raw)
  }
}

export class BoatAcpServer {
  constructor({ api, auth, store, defaults = {} } = {}) {
    if (api) {
      this.api = api
      this.auth = auth || { apiUrl: 'https://boat.dev' }
    } else {
      const client = createBoatClient()
      this.api = client.api
      this.auth = client.auth
    }
    this.store = store || new SessionStore()
    const legacy = defaults.modelChoice || process.env.BOAT_MODEL_CHOICE
    const parsedLegacy = legacy ? parseModelChoice(legacy) : null
    this.defaults = {
      provider: defaults.provider || process.env.BOAT_PROVIDER || parsedLegacy?.provider || 'default',
      model: defaults.model || process.env.BOAT_MODEL || parsedLegacy?.model || 'default',
      thinking: defaults.thinking || process.env.BOAT_REASONING_EFFORT || 'default',
      size: defaults.size || process.env.BOAT_TYPE || 'large',
      snapshot: defaults.snapshot || process.env.BOAT_SNAPSHOT || 'none',
      ttlSeconds: Number(defaults.ttlSeconds || process.env.BOAT_TTL || 3600),
      environment: defaults.environment || process.env.BOAT_ENVIRONMENT || undefined,
    }
    this.catalog = FALLBACK_CATALOG
    this.snapshotOptions = [{ value: 'none', name: 'Fresh Ubuntu (no snapshot)' }]
    this.activeTurns = new Map() // sessionId -> { abort: AbortController, sandboxId, conversationId }
    this.backgroundStreams = new Map() // sessionId -> AbortController
    this.connection = null
  }

  app() {
    return agent({ name: 'boat-acp' })
      .onConnect(connection => {
        this.connection = connection
        connection.signal.addEventListener('abort', () => this.close(), { once: true })
      })
      .onRequest(methods.agent.initialize, async () => {
        await this.refreshCatalog()
        return {
          protocolVersion: 1,
          agentInfo: { name: 'boat-acp', title: 'Boat Cloud', version: VERSION },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false },
            sessionCapabilities: { close: {} },
          },
          authMethods: [],
        }
      })
      .onRequest(methods.agent.session.new, async ctx => {
        await this.refreshCatalog()
        const sessionId = `boat-${randomUUID()}`
        const cwd = ctx.params?.cwd || ''
        const defaultSnap = this.resolveDefaultSnapshot()
        const session = this.store.set(sessionId, {
          sandboxId: null,
          conversationId: null,
          provider: this.defaults.provider,
          model: this.defaults.model,
          thinking: this.defaults.thinking,
          size: this.defaults.size,
          snapshot: defaultSnap,
          cwd,
          title: cwd ? `Boat · ${basename(cwd)}` : 'Boat Cloud',
          createdAt: new Date().toISOString(),
        })
        queueMicrotask(() => {
          this.sendAvailableCommands(sessionId).catch(() => {})
          this.notify(sessionId, { sessionUpdate: 'session_info_update', title: session.title }).catch(() => {})
        })
        return { sessionId, configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.load, async ctx => {
        await this.refreshCatalog()
        const sessionId = ctx.params?.sessionId
        const session = normalizeSession(this.store.get(sessionId))
        if (!session) {
          throw RequestError.invalidParams(`Unknown Boat session: ${sessionId}`)
        }
        this.store.set(sessionId, session)
        if (session.sandboxId) {
          await this.replayHistory(sessionId, session)
          this.attachBackgroundIfRunning(sessionId, session).catch(() => {})
        }
        queueMicrotask(() => {
          this.sendAvailableCommands(sessionId).catch(() => {})
        })
        return { configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.setConfigOption, async ctx => {
        const { sessionId, configId, value } = ctx.params || {}
        let session = normalizeSession(this.store.get(sessionId))
        if (!session) throw RequestError.invalidParams(`Unknown Boat session: ${sessionId}`)
        session = this.applyConfigChange(sessionId, session, configId, value)
        return { configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.prompt, async ctx => {
        const sessionId = ctx.params?.sessionId
        const session = normalizeSession(this.store.get(sessionId))
        if (!session) throw RequestError.invalidParams(`Unknown Boat session: ${sessionId}`)
        const text = extractPromptText(ctx.params?.prompt)
        if (!text) return { stopReason: 'end_turn' }
        return await this.handlePrompt(sessionId, session, text)
      })
      .onNotification(methods.agent.session.cancel, async ctx => {
        const sessionId = ctx.params?.sessionId
        await this.cancelSession(sessionId)
      })
      .onRequest(methods.agent.session.close, async ctx => {
        const sessionId = ctx.params?.sessionId
        this.stopBackgroundStream(sessionId)
        // Closing the Air view intentionally leaves the cloud sandbox running!
        const active = this.activeTurns.get(sessionId)
        if (active) {
          active.abort.abort()
          this.activeTurns.delete(sessionId)
        }
        return {}
      })
  }

  findAgent(providerId) {
    return this.catalog.agents.find(a => a.id === providerId) || this.catalog.agents[0]
  }

  /** Applies a single config option change, cascading model & reasoning when agent changes. */
  applyConfigChange(sessionId, session, configId, value) {
    if (configId === 'agent') {
      const nextAgent = this.findAgent(value)
      const nextProvider = nextAgent ? nextAgent.id : value
      const models = nextAgent?.models || [{ id: 'default' }]
      // Preserve current model ID if the new agent also supports it (e.g. mistral -> pi on mistral-small-4)
      let nextModel = models.some(m => m.id === session.model) ? session.model : null
      if (!nextModel) {
        const firstConnected = models.find(m => m.id !== 'default' && m.connected)
        nextModel = firstConnected?.id || 'default'
      }
      const modelEntry = models.find(m => m.id === nextModel)
      const supportedThinking = modelEntry?.reasoning || null
      const nextThinking =
        session.thinking && session.thinking !== 'default' && supportedThinking && !supportedThinking.includes(session.thinking)
          ? 'default'
          : session.thinking
      return this.store.update(sessionId, {
        provider: nextProvider,
        model: nextModel,
        thinking: nextThinking,
      })
    }
    if (configId === 'model') {
      // Support both bare model id and legacy `provider/model` values
      if (typeof value === 'string' && value.includes('/') && !value.includes(':')) {
        const parsed = parseModelChoice(value)
        return this.store.update(sessionId, { provider: parsed.provider, model: parsed.model })
      }
      const curAgent = this.findAgent(session.provider)
      const modelEntry = curAgent?.models?.find(m => m.id === value)
      const supportedThinking = modelEntry?.reasoning || null
      const nextThinking =
        session.thinking && session.thinking !== 'default' && supportedThinking && !supportedThinking.includes(session.thinking)
          ? 'default'
          : session.thinking
      return this.store.update(sessionId, { model: value, thinking: nextThinking })
    }
    if (configId === 'thought_level') {
      return this.store.update(sessionId, { thinking: value })
    }
    if (configId === 'sandbox_size') {
      return this.store.update(sessionId, { size: value })
    }
    if (configId === 'snapshot') {
      return this.store.update(sessionId, { snapshot: value })
    }
    throw RequestError.invalidParams(`Unknown config option: ${configId}`)
  }

  resolveDefaultSnapshot() {
    if (this.defaults.snapshot && this.defaults.snapshot !== 'none') {
      const exists = this.snapshotOptions.some(o => o.value === this.defaults.snapshot)
      if (exists) return this.defaults.snapshot
    }
    return 'none'
  }

  async refreshCatalog() {
    const [catalog, snaps] = await Promise.all([
      fetchAgentCatalog(this.auth.apiUrl, this.api),
      fetchSnapshotOptions(this.api),
    ])
    this.catalog = catalog
    this.snapshotOptions = snaps
  }

  async refreshSnapshots() {
    this.snapshotOptions = await fetchSnapshotOptions(this.api)
  }

  configOptionsFor(rawSession) {
    const session = normalizeSession(rawSession)
    const provider = session.provider || 'default'
    const model = session.model || 'default'

    const agentOpts = this.catalog.agents.map(a => ({
      value: a.id,
      name: a.id !== 'default' && a.connected ? `${a.name} ✓` : a.name,
    }))
    if (!agentOpts.some(o => o.value === provider)) {
      agentOpts.push({ value: provider, name: provider })
    }

    const activeAgent = this.findAgent(provider)
    const rawModels = activeAgent?.models || [{ id: 'default', label: 'Default', reasoning: null, connected: false }]
    const modelOpts = rawModels.map(m => ({
      value: m.id,
      name: m.id !== 'default' && m.connected ? `${m.label} ✓` : m.label,
    }))
    if (!modelOpts.some(o => o.value === model)) {
      modelOpts.push({ value: model, name: model })
    }

    const activeModel = rawModels.find(m => m.id === model)
    const thinkingIds = activeModel?.reasoning ? ['default', ...activeModel.reasoning] : DEFAULT_THINKING_LEVELS
    const thinkingOpts = thinkingIds.map(id => ({ value: id, name: THINKING_LABELS[id] || id }))
    const currentThinking = thinkingIds.includes(session.thinking) ? session.thinking : 'default'

    const snapOpts = this.snapshotOptions.some(o => o.value === session.snapshot)
      ? this.snapshotOptions
      : [...this.snapshotOptions, { value: session.snapshot, name: `Snapshot: ${session.snapshot}` }]

    return [
      {
        id: 'agent',
        name: 'Agent',
        description: 'Coding agent harness inside the Boat cloud VM (switching keeps conversation memory)',
        category: 'mode',
        type: 'select',
        currentValue: provider,
        options: agentOpts,
      },
      {
        id: 'model',
        name: 'Model',
        description: 'Model for the selected Boat agent harness',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: modelOpts,
      },
      {
        id: 'thought_level',
        name: 'Reasoning',
        description: 'Reasoning effort level passed to Boat prompt',
        category: 'thought_level',
        type: 'select',
        currentValue: currentThinking,
        options: thinkingOpts,
      },
      {
        id: 'sandbox_size',
        name: 'Machine Size',
        description: 'Boat cloud VM size (used when creating or resuming the sandbox)',
        type: 'select',
        currentValue: session.size || 'large',
        options: SANDBOX_SIZES,
      },
      {
        id: 'snapshot',
        name: 'Snapshot',
        description: 'Saved Boat snapshot to boot from when creating the sandbox',
        type: 'select',
        currentValue: session.snapshot || 'none',
        options: snapOpts,
      },
    ]
  }

  async notify(sessionId, update) {
    if (!this.connection || this.connection.signal.aborted) return
    await this.connection.client.notify(methods.client.session.update, { sessionId, update })
  }

  async sendAgentText(sessionId, text) {
    if (!text) return
    await this.notify(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    })
  }

  async sendAvailableCommands(sessionId) {
    await this.notify(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: AVAILABLE_COMMANDS,
    })
  }

  /** Ensures the session has a running Boat sandbox (creates, resumes, recovers, or replaces if gone). */
  async ensureSandboxRunning(sessionId, session, firstPromptHint = '') {
    if (session.sandboxId) {
      const oldId = session.sandboxId
      try {
        const info = await this.api.get({ sandboxId: oldId })
        const state = info?.sandbox?.state || info?.state
        const health = info?.sandbox?.health || info?.health
        if ((state === 'ready' || state === 'idle' || state === 'running') && health !== 'degraded' && health !== 'error') {
          return session
        }
        if (state === 'degraded' || state === 'error' || health === 'degraded' || health === 'error') {
          await this.sendAgentText(sessionId, `Recovering unresponsive Boat sandbox \`${oldId}\` (keeping disk)…\n`)
          await this.api.recover({ sandboxId: oldId })
          await waitUntilReady(this.api, oldId, { timeoutMs: 180000 })
          session = this.store.update(sessionId, { conversationId: null })
          await this.sendAgentText(sessionId, `Sandbox \`${oldId}\` recovered and ready.\n\n`)
          return session
        }
        if (state === 'stopped' || state === 'archived') {
          await this.sendAgentText(sessionId, `Resuming Boat sandbox \`${oldId}\`…\n`)
          await this.api.resume({
            sandboxId: oldId,
            resumeRequest: { type: session.size || undefined },
          })
          await waitUntilReady(this.api, oldId, { timeoutMs: 180000 })
          await this.sendAgentText(sessionId, `Sandbox \`${oldId}\` is ready.\n\n`)
          return session
        }
        if (state === 'starting' || state === 'provisioned' || state === 'cloning') {
          await waitUntilReady(this.api, oldId, { timeoutMs: 180000 })
          return session
        }
      } catch (err) {
        const msg = await formatBoatError(err)
        if (isGoneSandboxError(msg)) {
          await this.sendAgentText(sessionId, `Previous sandbox \`${oldId}\` is no longer available (${msg}) — creating a fresh one…\n`)
          session = this.store.update(sessionId, { sandboxId: null, conversationId: null })
        } else if (isRecoverableSandboxError(msg)) {
          await this.sendAgentText(sessionId, `Sandbox \`${oldId}\` did not answer (${msg}) — recovering…\n`)
          await this.api.recover({ sandboxId: oldId })
          await waitUntilReady(this.api, oldId, { timeoutMs: 180000 })
          session = this.store.update(sessionId, { conversationId: null })
          await this.sendAgentText(sessionId, `Sandbox \`${oldId}\` recovered and ready.\n\n`)
          return session
        } else {
          throw err
        }
      }
    }

    const baseName = session.cwd ? basename(session.cwd) : 'air'
    const shortHint = firstPromptHint
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
    const sandboxName = `air-${baseName}${shortHint ? `-${shortHint}` : ''}`.slice(0, 64)
    const fromSnap = session.snapshot && session.snapshot !== 'none' ? session.snapshot : undefined

    await this.sendAgentText(
      sessionId,
      `Starting Boat sandbox (\`${session.size || 'large'}\`${fromSnap ? `, from snapshot \`${fromSnap}\`` : ''})…\n`,
    )

    const createReq = {
      type: session.size || 'large',
      ttlSeconds: this.defaults.ttlSeconds,
      name: sandboxName,
      labels: { source: 'boat-acp', session: sessionId.slice(0, 48) },
      ...(fromSnap ? { from: fromSnap } : {}),
      ...(this.defaults.environment ? { environment: this.defaults.environment } : {}),
    }
    const created = await this.api.create({ createSandboxRequest: createReq })
    const sandboxId = created?.id || created?.sandbox?.id
    if (!sandboxId) throw new Error('Boat create did not return a sandbox ID')

    await waitUntilReady(this.api, sandboxId, { timeoutMs: 180000 })
    const title = `${sandboxName} (${sandboxId})`
    const updated = this.store.update(sessionId, { sandboxId, title })
    await this.notify(sessionId, { sessionUpdate: 'session_info_update', title }).catch(() => {})
    await this.sendAgentText(
      sessionId,
      `Sandbox \`${sandboxId}\` ready — \`boat ssh ${sandboxId}\` · [dashboard](${this.auth.apiUrl}/dashboard)\n\n`,
    )
    return updated
  }

  async handlePrompt(sessionId, session, text) {
    // Handle built-in slash commands first
    if (text.startsWith('/')) {
      const handled = await this.handleSlashCommand(sessionId, session, text)
      if (handled) return { stopReason: 'end_turn' }
    }

    // If a turn is already active in this session, steer it instead of blocking!
    const active = this.activeTurns.get(sessionId)
    if (active && session.sandboxId) {
      try {
        await this.api.steer({
          sandboxId: session.sandboxId,
          conversation: session.conversationId || undefined,
          steerRequest: { message: text },
        })
        await this.sendAgentText(sessionId, `\n*(Steered running turn in \`${session.sandboxId}\`)*\n`)
        return { stopReason: 'end_turn' }
      } catch (err) {
        const msg = await formatBoatError(err)
        await this.sendAgentText(sessionId, `\nSteer failed: ${msg}\n`)
        return { stopReason: 'end_turn' }
      }
    }

    this.stopBackgroundStream(sessionId)
    const abort = new AbortController()
    this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: session.conversationId })

    try {
      session = await this.ensureSandboxRunning(sessionId, session, text)
      this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: session.conversationId })

      const provider = session.provider && session.provider !== 'default' ? session.provider : undefined
      const model = session.model && session.model !== 'default' ? session.model : undefined
      const reasoningEffort = session.thinking && session.thinking !== 'default' ? session.thinking : undefined
      const runTurn = async useNewConversation => {
        const promptReq = {
          prompt: text,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(!useNewConversation && session.conversationId ? { conversationId: session.conversationId } : { _new: true }),
        }
        const toolStates = new Map() // toolCallId -> { started: boolean, completed: boolean }
        let finalStatus = 'finished'
        let failedError = null
        let sawOutput = false

        for await (const chunk of streamPrompt(this.api, session.sandboxId, promptReq, { signal: abort.signal, timeoutMs: 0 })) {
          if (chunk.type === 'text') {
            sawOutput = true
            if (chunk.conversationId && chunk.conversationId !== session.conversationId) {
              session = this.store.update(sessionId, { conversationId: chunk.conversationId })
              const turn = this.activeTurns.get(sessionId)
              if (turn) turn.conversationId = chunk.conversationId
            }
            await this.sendAgentText(sessionId, chunk.text)
          } else if (chunk.type === 'event' && chunk.event) {
            const ev = chunk.event
            if (ev.conversationId && ev.conversationId !== session.conversationId) {
              session = this.store.update(sessionId, { conversationId: ev.conversationId })
              const turn = this.activeTurns.get(sessionId)
              if (turn) turn.conversationId = ev.conversationId
            }
            if (ev.type === 'response' && (ev.data?.content || ev.data?.tools?.length)) sawOutput = true
            await this.emitEventTools(sessionId, ev, toolStates)
            if (ev.type === 'prompt' && ev.data?.status === 'failed' && ev.data?.error) {
              failedError = String(ev.data.error)
            }
          } else if (chunk.type === 'done' && chunk.promptRun) {
            finalStatus = chunk.promptRun.status || 'finished'
            if (finalStatus === 'failed' && !failedError) {
              failedError = String(chunk.promptRun.error || 'Agent turn failed')
            }
            if (chunk.promptRun.conversationId && chunk.promptRun.conversationId !== session.conversationId) {
              session = this.store.update(sessionId, { conversationId: chunk.promptRun.conversationId })
            }
          }
        }
        return { finalStatus, failedError, sawOutput }
      }

      const runWithRecovery = async () => {
        const hadConvo = Boolean(session.conversationId)
        let result
        try {
          result = await runTurn(false)
        } catch (err) {
          if (abort.signal.aborted) throw err
          const msg = await formatBoatError(err)
          if (isGoneSandboxError(msg)) {
            await this.sendAgentText(sessionId, `*(Sandbox \`${session.sandboxId}\` is gone — creating a fresh one…)*\n\n`)
            session = this.store.update(sessionId, { sandboxId: null, conversationId: null })
            session = await this.ensureSandboxRunning(sessionId, session, text)
            this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: null })
            return await runTurn(true)
          }
          if (isRecoverableSandboxError(msg)) {
            await this.sendAgentText(sessionId, `*(Sandbox \`${session.sandboxId}\` was unreachable — recovering and retrying…)*\n\n`)
            await this.api.recover({ sandboxId: session.sandboxId })
            await waitUntilReady(this.api, session.sandboxId, { timeoutMs: 180000 })
            session = this.store.update(sessionId, { conversationId: null })
            this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: null })
            return await runTurn(true)
          }
          throw err
        }

        // Universal harness recovery (works for Claude, Codex, pi, OpenCode, Prime, Kimi, Mistral Vibe, Antigravity):
        // if continuing an existing conversation failed before producing output for a non-auth/non-quota reason,
        // start a fresh conversation in the SAME sandbox (keeping all files on disk).
        if (
          hadConvo &&
          !result.sawOutput &&
          (result.finalStatus === 'failed' || result.failedError) &&
          !isCredentialOrQuotaError(result.failedError || '')
        ) {
          const reason = result.failedError || 'harness session ended'
          session = this.store.update(sessionId, { conversationId: null })
          this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: null })
          await this.sendAgentText(
            sessionId,
            `*(Agent session in \`${session.sandboxId}\` could not continue: ${reason} — starting a fresh conversation in the same sandbox…)*\n\n`,
          )
          result = await runTurn(true)
        }

        // If even a fresh conversation failed with a sandbox/agent-server error before output, recover the sandbox once.
        if (
          !result.sawOutput &&
          result.failedError &&
          isRecoverableSandboxError(result.failedError) &&
          !isCredentialOrQuotaError(result.failedError)
        ) {
          await this.sendAgentText(
            sessionId,
            `*(Sandbox \`${session.sandboxId}\` agent failed: ${result.failedError} — recovering sandbox and retrying…)*\n\n`,
          )
          await this.api.recover({ sandboxId: session.sandboxId })
          await waitUntilReady(this.api, session.sandboxId, { timeoutMs: 180000 })
          session = this.store.update(sessionId, { conversationId: null })
          this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: null })
          result = await runTurn(true)
        }

        return result
      }

      const result = await runWithRecovery()

      if (result.failedError) {
        await this.sendAgentText(sessionId, `\nError: ${result.failedError}\n`)
      }

      return { stopReason: result.finalStatus === 'interrupted' ? 'cancelled' : 'end_turn' }
    } catch (error) {
      if (abort.signal.aborted) {
        return { stopReason: 'cancelled' }
      }
      const msg = await formatBoatError(error)
      await this.sendAgentText(
        sessionId,
        `\n**Boat error:** ${msg}\n\n` +
        (msg.includes('provider_not_configured') || msg.includes('locked until')
          ? `Configure an AI provider on [Boat Dashboard → Agents](${this.auth.apiUrl}/dashboard?tab=agents), switch agents with the **Agent** picker or \`/agent <name>\`, or test the sandbox with \`/exec uname -a\`.\n`
          : ''),
      )
      return { stopReason: 'end_turn' }
    } finally {
      this.activeTurns.delete(sessionId)
    }
  }

  /** Emits ACP tool_call / tool_call_update notifications for Boat response event tools. */
  async emitEventTools(sessionId, ev, toolStates) {
    const tools = ev?.data?.tools
    if (!Array.isArray(tools) || tools.length === 0) return
    for (const entry of tools) {
      const use = entry?.use
      const result = entry?.result
      const toolCallId = use?.id || result?.tool_use_id
      if (!toolCallId) continue
      let state = toolStates.get(toolCallId)
      if (!state) {
        state = { started: false, completed: false }
        toolStates.set(toolCallId, state)
      }
      if (!state.started) {
        state.started = true
        await this.notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: formatToolTitle(use),
          name: use?.name || undefined,
          kind: inferToolKind(use?.name),
          status: result ? (result.is_error ? 'failed' : 'completed') : 'in_progress',
          rawInput: use?.input ?? undefined,
        })
      }
      if (result && !state.completed) {
        state.completed = true
        const text = formatToolResultText(result)
        await this.notify(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: result.is_error ? 'failed' : 'completed',
          rawOutput: result,
          ...(text ? { content: [{ type: 'content', content: { type: 'text', text: text.slice(0, 16000) } }] } : {}),
        })
      }
    }
  }

  /** Replays historical events from Boat when Air loads a persisted session or attaches to a sandbox. */
  async replayHistory(sessionId, session) {
    try {
      const res = await this.api.events({
        sandboxId: session.sandboxId,
        conversation: session.conversationId || undefined,
        sort: 'asc',
        limit: 200,
      })
      const events = res?.events || []
      const toolStates = new Map()
      for (const ev of events) {
        if (ev.type === 'prompt' && ev.data?.prompt) {
          await this.notify(sessionId, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: String(ev.data.prompt) },
          })
        } else if (ev.type === 'steer' && ev.data?.message) {
          await this.notify(sessionId, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: String(ev.data.message) },
          })
        } else if (ev.type === 'response') {
          await this.emitEventTools(sessionId, ev, toolStates)
          if (ev.data?.content) {
            await this.sendAgentText(sessionId, String(ev.data.content))
          }
        }
      }
    } catch (err) {
      process.stderr.write(`[boat-acp] replayHistory failed: ${err?.message || err}\n`)
    }
  }

  /** If a cloud conversation is still running on load/attach, stream its live updates into Air. */
  async attachBackgroundIfRunning(sessionId, session) {
    if (!session.sandboxId) return
    try {
      const convos = await this.api.conversations({ sandboxId: session.sandboxId })
      const list = convos?.conversations || []
      const match = session.conversationId
        ? list.find(c => c.id === session.conversationId)
        : list[0]
      if (!match?.running) return

      this.stopBackgroundStream(sessionId)
      const abort = new AbortController()
      this.backgroundStreams.set(sessionId, abort)
      const toolStates = new Map()

      for await (const frame of streamEvents(this.api, session.sandboxId, {
        conversation: session.conversationId || match.id,
        signal: abort.signal,
      })) {
        if (frame.type === 'text_delta' && frame.text) {
          await this.sendAgentText(sessionId, String(frame.text))
        } else if (frame.type === 'event' && frame.event) {
          await this.emitEventTools(sessionId, frame.event, toolStates)
        } else if (frame.type === 'done') {
          break
        }
      }
    } catch {
      // ignore abort or disconnect
    } finally {
      this.backgroundStreams.delete(sessionId)
    }
  }

  stopBackgroundStream(sessionId) {
    const bg = this.backgroundStreams.get(sessionId)
    if (bg) {
      bg.abort()
      this.backgroundStreams.delete(sessionId)
    }
  }

  async cancelSession(sessionId) {
    const active = this.activeTurns.get(sessionId)
    const session = this.store.get(sessionId)
    const sandboxId = active?.sandboxId || session?.sandboxId
    const conversationId = active?.conversationId || session?.conversationId
    if (active) active.abort.abort()
    if (sandboxId) {
      try {
        await this.api.interrupt({
          sandboxId,
          conversation: conversationId || undefined,
        })
      } catch (err) {
        process.stderr.write(`[boat-acp] interrupt failed: ${err?.message || err}\n`)
      }
    }
  }

  async handleSlashCommand(sessionId, session, text) {
    const [rawCmd, ...rest] = text.trim().split(/\s+/)
    const cmd = rawCmd.toLowerCase()
    const arg = rest.join(' ').trim()

    if (cmd === '/agent') {
      if (!arg) {
        const list = this.catalog.agents
          .map(a => `- \`${a.id}\` — ${a.name}${a.connected ? ' ✓' : ''}`)
          .join('\n')
        await this.sendAgentText(
          sessionId,
          `Current agent: \`${session.provider}\` · model: \`${session.model}\`\n\n**Available agents:**\n${list}\n\nUsage: \`/agent <id> [model]\` (e.g. \`/agent pi mistral-small-4\`).\n`,
        )
        return true
      }
      const [providerArg, modelArg] = rest
      let updated = this.applyConfigChange(sessionId, session, 'agent', providerArg)
      if (modelArg) {
        updated = this.applyConfigChange(sessionId, updated, 'model', modelArg)
      }
      await this.notify(sessionId, {
        sessionUpdate: 'config_option_update',
        configOptions: this.configOptionsFor(updated),
      }).catch(() => {})
      await this.sendAgentText(
        sessionId,
        `Switched agent to \`${updated.provider}\` · model \`${updated.model}\` (conversation memory is preserved across harnesses).\n`,
      )
      return true
    }

    if (cmd === '/status') {
      if (!session.sandboxId) {
        await this.sendAgentText(
          sessionId,
          `No sandbox started yet for this chat.\n` +
          `- Agent: \`${session.provider}\` · Model: \`${session.model}\`\n` +
          `- Size: \`${session.size}\`\n` +
          `- Snapshot: \`${session.snapshot}\`\n\n` +
          `Send any prompt or \`/exec <cmd>\` to start one, or \`/attach <bx_id>\` to connect to an existing sandbox.\n`,
        )
        return true
      }
      try {
        const [info, usage] = await Promise.all([
          this.api.get({ sandboxId: session.sandboxId }),
          this.api.usage({ sandboxId: session.sandboxId }).catch(() => null),
        ])
        const sb = info?.sandbox || info
        const dollars = usage?.dollars != null ? `$${Number(usage.dollars).toFixed(4)}` : 'n/a'
        await this.sendAgentText(
          sessionId,
          `**Boat sandbox \`${session.sandboxId}\`**\n` +
          `- Agent: \`${session.provider}\` · Model: \`${session.model}\`\n` +
          `- State: \`${sb?.state}\`\n` +
          `- Machine: \`${sb?.type}\` (${sb?.vcpu ?? '?'} vCPU, ${sb?.memoryGB ?? '?'} GB RAM)\n` +
          `- Conversation: \`${session.conversationId || 'none yet'}\`\n` +
          `- Cost so far: \`${dollars}\`\n` +
          `- SSH: \`boat ssh ${session.sandboxId}\`\n` +
          `- Dashboard: ${this.auth.apiUrl}/dashboard\n`,
        )
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to get status: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/list') {
      try {
        const res = await this.api.sandboxes({ limit: 20 })
        const list = res?.sandboxes || []
        if (list.length === 0) {
          await this.sendAgentText(sessionId, 'No active Boat sandboxes.\n')
        } else {
          const rows = list.map(s => `- \`${s.id}\` **${s.name || '(unnamed)'}** — \`${s.state}\` (${s.type})`).join('\n')
          await this.sendAgentText(sessionId, `**Boat sandboxes:**\n${rows}\n\nUse \`/attach <bx_id>\` to connect this chat.\n`)
        }
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to list sandboxes: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/attach') {
      if (!/^bx_[a-z0-9]{8}$/.test(arg)) {
        await this.sendAgentText(sessionId, 'Usage: `/attach bx_xxxxxxxx`\n')
        return true
      }
      try {
        const info = await this.api.get({ sandboxId: arg })
        const sb = info?.sandbox || info
        const updated = this.store.update(sessionId, {
          sandboxId: arg,
          conversationId: null,
          title: `${sb?.name || arg} (${arg})`,
        })
        await this.notify(sessionId, { sessionUpdate: 'session_info_update', title: updated.title }).catch(() => {})
        await this.sendAgentText(sessionId, `Attached to Boat sandbox \`${arg}\` (\`${sb?.state}\`, \`${sb?.type}\`).\n\n`)
        await this.replayHistory(sessionId, updated)
        this.attachBackgroundIfRunning(sessionId, updated).catch(() => {})
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to attach to \`${arg}\`: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/new') {
      this.store.update(sessionId, { conversationId: null })
      await this.sendAgentText(
        sessionId,
        session.sandboxId
          ? `Next prompt will start a fresh conversation in sandbox \`${session.sandboxId}\` (keeping all files on disk).\n`
          : 'Next prompt will start a fresh conversation.\n',
      )
      return true
    }

    if (cmd === '/recover') {
      if (!session.sandboxId) {
        await this.sendAgentText(sessionId, 'No sandbox is attached to this chat.\n')
        return true
      }
      try {
        await this.sendAgentText(sessionId, `Recovering sandbox \`${session.sandboxId}\`…\n`)
        await this.api.recover({ sandboxId: session.sandboxId })
        await waitUntilReady(this.api, session.sandboxId, { timeoutMs: 180000 })
        this.store.update(sessionId, { conversationId: null })
        await this.sendAgentText(sessionId, `Sandbox \`${session.sandboxId}\` recovered and ready.\n`)
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to recover: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/stop') {
      if (!session.sandboxId) {
        await this.sendAgentText(sessionId, 'No sandbox is attached to this chat.\n')
        return true
      }
      try {
        await this.api.stop({ sandboxId: session.sandboxId })
        await this.sendAgentText(sessionId, `Stopping & snapshotting sandbox \`${session.sandboxId}\`.\n`)
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to stop: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/snapshot') {
      if (!session.sandboxId) {
        await this.sendAgentText(sessionId, 'No sandbox is attached to this chat.\n')
        return true
      }
      if (!arg) {
        await this.sendAgentText(sessionId, 'Usage: `/snapshot <name>`\n')
        return true
      }
      try {
        await this.api.saveSavedSnapshot({
          savedSnapshotSaveRequest: { sandboxId: session.sandboxId, name: arg },
        })
        await this.refreshSnapshots()
        await this.notify(sessionId, {
          sessionUpdate: 'config_option_update',
          configOptions: this.configOptionsFor(session),
        }).catch(() => {})
        await this.sendAgentText(sessionId, `Saved snapshot \`${arg}\` from \`${session.sandboxId}\`.\n`)
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to save snapshot: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/exec') {
      if (!arg) {
        await this.sendAgentText(sessionId, 'Usage: `/exec <shell command>`\n')
        return true
      }
      const abort = new AbortController()
      this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: null })
      const toolCallId = `boat-exec-${randomUUID()}`
      try {
        session = await this.ensureSandboxRunning(sessionId, session, arg)
        await this.notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: `Bash: ${arg.length > 72 ? `${arg.slice(0, 71)}…` : arg}`,
          name: 'Bash',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: arg },
        })
        let output = ''
        let exitCode = 0
        for await (const frame of streamCommand(this.api, session.sandboxId, arg, { signal: abort.signal, timeoutSeconds: 600 })) {
          if ((frame.type === 'stdout' || frame.type === 'stderr') && frame.data) {
            output += frame.data
            await this.notify(sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: output.slice(-16000) } }],
            })
          } else if (frame.type === 'exit') {
            exitCode = frame.exitCode ?? 0
          }
        }
        await this.notify(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: exitCode === 0 ? 'completed' : 'failed',
          rawOutput: { exitCode, output },
          content: [{ type: 'content', content: { type: 'text', text: output.slice(-16000) || `(exit ${exitCode})` } }],
        })
        await this.sendAgentText(sessionId, `Command exited with code \`${exitCode}\` in \`${session.sandboxId}\`.\n`)
      } catch (err) {
        await this.notify(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: await formatBoatError(err) } }],
        }).catch(() => {})
        await this.sendAgentText(sessionId, `Command failed: ${await formatBoatError(err)}\n`)
      } finally {
        this.activeTurns.delete(sessionId)
      }
      return true
    }

    return false
  }

  close() {
    for (const active of this.activeTurns.values()) active.abort.abort()
    this.activeTurns.clear()
    for (const bg of this.backgroundStreams.values()) bg.abort()
    this.backgroundStreams.clear()
  }
}
