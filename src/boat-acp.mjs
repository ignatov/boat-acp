import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import {
  ResponseError,
  execCommand,
  streamCommand,
  streamEvents,
  streamPrompt,
  waitForDesktop,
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
import { detectGitContext, exportLocalPatch, handlePulledPatch } from './git.mjs'
import { extractToolLocations, formatToolResultText, formatToolTitle, inferToolKind } from './tools.mjs'

export { extractToolLocations, formatToolResultText, formatToolTitle, inferToolKind }

const VERSION = '0.6.0'

const VALID_ARCHIVE_FILTERS = new Set(['exclude', 'include', 'only'])

const AVAILABLE_COMMANDS = [
  { name: 'setup', description: 'Check Boat auth, AI providers, and GitHub repository connection (with 1-click repo attach)' },
  { name: 'agent', description: 'Switch coding agent harness and optional model (keeps thread)', input: { hint: '<claude|codex|pi|opencode|prime|kimi|mistral|antigravity> [model]' } },
  { name: 'status', description: 'Show Boat sandbox status, active agent, repo, SSH command, and cost' },
  { name: 'exec', description: 'Run a shell command in the cloud sandbox', input: { hint: '<command>' } },
  { name: 'desktop', description: 'Get a browser link to the cloud sandbox Linux desktop' },
  { name: 'push', description: 'Push local uncommitted git changes into the sandbox repository' },
  { name: 'pull', description: 'Pull git changes from the sandbox as a local patch (pass "apply" to apply)', input: { hint: '[apply]' } },
  { name: 'fork', description: 'Fork the current Boat sandbox into an independent parallel copy (disk + memory)' },
  { name: 'new', description: 'Start a fresh agent conversation in the same sandbox' },
  { name: 'attach', description: 'Attach this chat to an existing Boat sandbox ID', input: { hint: '<bx_xxxxxxxx>' } },
  { name: 'stop', description: 'Stop and snapshot the current Boat sandbox' },
  { name: 'archive', description: 'Stop & snapshot the Boat sandbox and archive this session' },
  { name: 'delete', description: 'Permanently delete the Boat sandbox and remove this session' },
  { name: 'recover', description: 'Recover an unresponsive Boat sandbox (restarts agent/machine, keeps disk)' },
  { name: 'snapshot', description: 'Save the current sandbox as a named snapshot', input: { hint: '<name>' } },
  { name: 'list', description: 'List your Boat sandboxes' },
]

/** Extracts plain text and image attachments from an ACP prompt content array. */
export function extractPromptParts(prompt) {
  if (!Array.isArray(prompt)) return { text: '', images: [] }
  const textParts = []
  const images = []
  for (const block of prompt) {
    if (block?.type === 'text' && block.text) {
      textParts.push(block.text)
    } else if (block?.type === 'resource_link') {
      textParts.push(`[${block.name ?? block.uri}](${block.uri ?? ''})`)
    } else if (block?.type === 'resource' && block.resource?.text) {
      textParts.push(block.resource.text)
    } else if (block?.type === 'image' && typeof block.data === 'string' && block.data.length > 0) {
      images.push({ data: block.data, mimeType: block.mimeType || 'image/png' })
    }
  }
  return { text: textParts.join('\n').trim(), images }
}

/** Backwards-compatible text-only helper. */
export function extractPromptText(prompt) {
  return extractPromptParts(prompt).text
}

function extensionForMime(mimeType = '') {
  const m = String(mimeType).toLowerCase()
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg'
  if (m.includes('webp')) return 'webp'
  if (m.includes('gif')) return 'gif'
  if (m.includes('svg')) return 'svg'
  return 'png'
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

/** Extracts sandbox ID from a synthetic `boat-sandbox-bx_xxxxxxxx` session ID, else null. */
export function sandboxIdFromSessionId(sessionId) {
  const m = typeof sessionId === 'string' && /^boat-sandbox-(bx_[a-z0-9]{8})$/.exec(sessionId)
  return m ? m[1] : null
}

/** Safely quotes a string for POSIX single-quoted shell usage. */
function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`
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
      ttlSeconds: Number(defaults.ttlSeconds ?? process.env.BOAT_TTL ?? 3600),
      idleTtlSeconds: Number(defaults.idleTtlSeconds ?? process.env.BOAT_IDLE_TTL ?? 900),
      autoClone: defaults.autoClone ?? process.env.BOAT_AUTO_CLONE !== '0',
      environment: defaults.environment || process.env.BOAT_ENVIRONMENT || undefined,
    }
    this.catalog = FALLBACK_CATALOG
    this.snapshotOptions = [{ value: 'none', name: 'Fresh Ubuntu (no snapshot)' }]
    this.openSessions = new Set() // sessionIds currently active on this ACP connection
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
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {}, close: {}, archive: {}, delete: {}, fork: {}, setTitle: {}, resume: {}, status: {} },
          },
          authMethods: [],
        }
      })
      .onRequest(methods.agent.session.list, async ctx => {
        if (ctx.params?.cursor != null && ctx.params.cursor !== '') {
          throw RequestError.invalidParams(`Unknown cursor: ${ctx.params.cursor}`)
        }
        const archivedFilter = ctx.params?.archived == null ? 'exclude' : ctx.params.archived
        if (typeof archivedFilter !== 'string' || !VALID_ARCHIVE_FILTERS.has(archivedFilter)) {
          throw RequestError.invalidParams(`Unsupported archived filter: ${archivedFilter}`)
        }
        const filterCwd = ctx.params?.cwd || null
        return { sessions: await this.listSessions(filterCwd, archivedFilter) }
      })
      .onRequest(methods.agent.session.new, async ctx => {
        await this.refreshCatalog()
        const sessionId = `boat-${randomUUID()}`
        const cwd = ctx.params?.cwd || process.cwd()
        const gitContext = await detectGitContext(cwd)
        const defaultSnap = this.resolveDefaultSnapshot()
        const initialChoice = this.resolveDefaultAgentModel()
        const label = gitContext?.repoName || (cwd ? basename(cwd) : '')
        const session = this.store.set(sessionId, {
          sandboxId: null,
          conversationId: null,
          archived: false,
          provider: initialChoice.provider,
          model: initialChoice.model,
          thinking: this.defaults.thinking,
          size: this.defaults.size,
          snapshot: defaultSnap,
          cwd,
          gitContext,
          contextHintSent: false,
          title: label ? `Boat · ${label}` : 'Boat Cloud',
          createdAt: new Date().toISOString(),
        })
        this.openSessions.add(sessionId)
        queueMicrotask(() => {
          this.sendAvailableCommands(sessionId).catch(() => {})
          this.notify(sessionId, { sessionUpdate: 'session_info_update', title: session.title }).catch(() => {})
        })
        return { sessionId, configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.archive, async ctx => {
        const sessionId = ctx.params?.sessionId
        await this.archiveSession(sessionId)
        return {}
      })
      .onRequest(methods.agent.session.unarchive, async ctx => {
        const sessionId = ctx.params?.sessionId
        await this.unarchiveSession(sessionId)
        return {}
      })
      .onRequest(methods.agent.session.delete, async ctx => {
        const sessionId = ctx.params?.sessionId
        await this.deleteSession(sessionId)
        return {}
      })
      .onRequest(methods.agent.session.fork, async ctx => {
        await this.refreshCatalog()
        return await this.forkSession(ctx.params)
      })
      .onRequest(methods.agent.session.setTitle, async ctx => {
        return await this.setSessionTitle(ctx.params)
      })
      .onRequest(methods.agent.session.resume, async ctx => {
        await this.refreshCatalog()
        return await this.resumeSession(ctx.params)
      })
      .onRequest(methods.agent.session.status, async ctx => {
        return this.getSessionStatus(ctx.params?.sessionId)
      })
      .onRequest(methods.agent.session.load, async ctx => {
        await this.refreshCatalog()
        const sessionId = ctx.params?.sessionId
        let session = normalizeSession(this.store.get(sessionId))
        if (!session) {
          // Allow loading any cloud Boat sandbox exposed via session/list (`boat-sandbox-bx_xxxxxxxx`)
          const syntheticSandboxId = sandboxIdFromSessionId(sessionId)
          if (!syntheticSandboxId) {
            throw RequestError.sessionNotFound(sessionId)
          }
          const cwd = ctx.params?.cwd || process.cwd()
          const gitContext = await detectGitContext(cwd)
          let title = `Boat · ${syntheticSandboxId}`
          let size = this.defaults.size
          try {
            const info = await this.api.get({ sandboxId: syntheticSandboxId })
            const sb = info?.sandbox || info
            if (sb?.name) title = `${sb.name} (${syntheticSandboxId})`
            if (sb?.type) size = sb.type
          } catch {
            throw RequestError.sessionNotFound(sessionId)
          }
          session = this.store.set(sessionId, {
            sandboxId: syntheticSandboxId,
            conversationId: null,
            provider: this.defaults.provider,
            model: this.defaults.model,
            thinking: this.defaults.thinking,
            size,
            snapshot: this.resolveDefaultSnapshot(),
            cwd,
            gitContext,
            contextHintSent: true,
            title,
            createdAt: new Date().toISOString(),
          })
        } else {
          this.store.set(sessionId, session)
        }
        this.openSessions.add(sessionId)
        if (session.sandboxId) {
          await this.replayHistory(sessionId, session)
          this.emitUsageUpdate(sessionId, session.sandboxId).catch(() => {})
          this.attachBackgroundIfRunning(sessionId, session).catch(() => {})
        }
        queueMicrotask(() => {
          this.sendAvailableCommands(sessionId).catch(() => {})
        })
        return { configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.setConfigOption, async ctx => {
        const { sessionId, configId, value } = ctx.params || {}
        let session = this.openSessions.has(sessionId) ? normalizeSession(this.store.get(sessionId)) : null
        if (!session) throw RequestError.sessionNotFound(sessionId)
        session = this.applyConfigChange(sessionId, session, configId, value, { strict: true })
        return { configOptions: this.configOptionsFor(session) }
      })
      .onRequest(methods.agent.session.prompt, async ctx => {
        const sessionId = ctx.params?.sessionId
        const session = this.openSessions.has(sessionId) ? normalizeSession(this.store.get(sessionId)) : null
        if (!session) throw RequestError.sessionNotFound(sessionId)
        const parts = extractPromptParts(ctx.params?.prompt)
        if (!parts.text && parts.images.length === 0) return { stopReason: 'end_turn' }
        return await this.handlePrompt(sessionId, session, parts)
      })
      .onNotification(methods.agent.session.cancel, async ctx => {
        const sessionId = ctx.params?.sessionId
        await this.cancelSession(sessionId)
      })
      .onRequest(methods.agent.session.close, async ctx => {
        const sessionId = ctx.params?.sessionId
        this.openSessions.delete(sessionId)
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

  /** Combines locally tracked ACP sessions and live Boat cloud sandboxes for `session/list`. */
  async listSessions(filterCwd = null, archivedFilter = 'exclude') {
    const result = []
    const knownSandboxIds = new Set()

    const matchesArchive = isArchived => {
      if (archivedFilter === 'include') return true
      if (archivedFilter === 'only') return isArchived
      return !isArchived
    }

    for (const rec of this.store.all()) {
      const cwd = rec.cwd || process.cwd()
      const isArchived = Boolean(rec.archived)
      if (rec.sandboxId) knownSandboxIds.add(rec.sandboxId)
      if (filterCwd && cwd !== filterCwd) continue
      if (!matchesArchive(isArchived)) continue
      result.push({
        sessionId: rec.sessionId,
        cwd,
        title: rec.title || (rec.sandboxId ? `Boat (${rec.sandboxId})` : 'Boat Cloud'),
        updatedAt: rec.updatedAt || rec.createdAt || new Date().toISOString(),
        archived: isArchived,
      })
    }

    if (!filterCwd && this.api?.sandboxes) {
      try {
        const res = await this.api.sandboxes({ limit: 50 })
        for (const sb of res?.sandboxes || []) {
          if (!sb?.id || knownSandboxIds.has(sb.id)) continue
          const isArchived = sb.state === 'stopped' || sb.state === 'archived'
          if (!matchesArchive(isArchived)) continue
          result.push({
            sessionId: `boat-sandbox-${sb.id}`,
            cwd: process.cwd(),
            title: `${sb.name || sb.id} (${sb.id} · ${sb.state || 'cloud'})`,
            updatedAt: sb.updatedAt || sb.createdAt || new Date().toISOString(),
            archived: isArchived,
          })
        }
      } catch {
        // ignore listing errors
      }
    }

    result.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return result
  }

  /**
   * Archives a session: stops & snapshots the attached Boat sandbox immediately (stopping billing while keeping
   * the 14-day disk snapshot) and hides the session from default `session/list`. Idempotent per ACP-ARCHIVE-005.
   */
  async archiveSession(sessionId) {
    let session = this.store.get(sessionId)
    if (!session) {
      const syntheticSandboxId = sandboxIdFromSessionId(sessionId)
      if (!syntheticSandboxId) throw RequestError.sessionNotFound(sessionId)
      try {
        const info = await this.api.get({ sandboxId: syntheticSandboxId })
        const sb = info?.sandbox || info
        session = this.store.set(sessionId, {
          sandboxId: syntheticSandboxId,
          conversationId: null,
          archived: false,
          provider: this.defaults.provider,
          model: this.defaults.model,
          thinking: this.defaults.thinking,
          size: sb?.type || this.defaults.size,
          snapshot: this.resolveDefaultSnapshot(),
          cwd: process.cwd(),
          title: sb?.name ? `${sb.name} (${syntheticSandboxId})` : `Boat · ${syntheticSandboxId}`,
          createdAt: new Date().toISOString(),
        })
      } catch {
        throw RequestError.sessionNotFound(sessionId)
      }
    }
    this.stopBackgroundStream(sessionId)
    const active = this.activeTurns.get(sessionId)
    if (active) {
      active.abort.abort()
      this.activeTurns.delete(sessionId)
    }
    if (session.sandboxId && this.api?.stop) {
      try {
        await this.api.stop({ sandboxId: session.sandboxId })
      } catch {
        // already stopped or gone — still archive cleanly
      }
    }
    this.store.update(sessionId, { archived: true })
  }

  /** Unarchives a previously archived session so it reappears in default `session/list`. Idempotent per ACP-ARCHIVE-005. */
  async unarchiveSession(sessionId) {
    const session = this.store.get(sessionId)
    if (!session) throw RequestError.sessionNotFound(sessionId)
    this.store.update(sessionId, { archived: false })
  }

  /**
   * Permanently deletes a session and its attached Boat sandbox (`deleteSandbox`).
   * Succeeds silently for unknown session IDs per ACP-DELETE-002.
   */
  async deleteSession(sessionId) {
    const session = this.store.get(sessionId)
    const sandboxId = session?.sandboxId || sandboxIdFromSessionId(sessionId)
    this.openSessions.delete(sessionId)
    this.stopBackgroundStream(sessionId)
    const active = this.activeTurns.get(sessionId)
    if (active) {
      active.abort.abort()
      this.activeTurns.delete(sessionId)
    }
    if (sandboxId && this.api?.deleteSandbox) {
      try {
        await this.api.deleteSandbox({ sandboxId })
      } catch {
        // already deleted or missing
      }
    }
    this.store.delete(sessionId)
  }

  /**
   * Forks an existing session into a brand-new independent session (and Boat sandbox via `api.fork()` when one
   * exists, copying both disk state and native harness conversation memory).
   * Rejects any fabricated `cursorId` with `-32602` per ACP-CURSOR-003.
   */
  async forkSession(params) {
    if (params?.cursorId != null && params.cursorId !== '') {
      throw RequestError.invalidParams(`Unknown cursorId: ${params.cursorId}`)
    }
    const sourceId = params?.sessionId
    const source = normalizeSession(this.store.get(sourceId))
    if (!source) {
      throw RequestError.sessionNotFound(sourceId)
    }

    const newSessionId = `boat-${randomUUID()}`
    const cwd = params?.cwd || source.cwd || process.cwd()
    const gitContext = cwd === source.cwd ? source.gitContext : await detectGitContext(cwd)
    let forkedSandboxId = null
    let title = source.title ? `${source.title} (fork)` : 'Boat Cloud (fork)'

    if (source.sandboxId && this.api?.fork) {
      const forkName = `${(source.title || source.sandboxId).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48)}-fork`
      const forked = await this.api.fork({
        sandboxId: source.sandboxId,
        forkRequest: {
          type: source.size || this.defaults.size,
          ttlSeconds: this.defaults.ttlSeconds,
          name: forkName,
          labels: {
            source: 'boat-acp',
            session: newSessionId.slice(0, 48),
            forked_from: source.sandboxId,
          },
        },
      })
      forkedSandboxId = forked?.id || forked?.sandbox?.id || null
      if (forkedSandboxId) {
        await waitUntilReady(this.api, forkedSandboxId, { timeoutMs: 180000 })
        title = `${forkName} (${forkedSandboxId})`
      }
    }

    const record = this.store.set(newSessionId, {
      sandboxId: forkedSandboxId,
      conversationId: forkedSandboxId ? source.conversationId || null : null,
      archived: false,
      provider: source.provider,
      model: source.model,
      thinking: source.thinking,
      size: source.size || this.defaults.size,
      snapshot: source.snapshot || this.resolveDefaultSnapshot(),
      cwd,
      gitContext,
      contextHintSent: Boolean(forkedSandboxId),
      title,
      forkedFrom: sourceId,
      createdAt: new Date().toISOString(),
    })
    this.openSessions.add(newSessionId)
    queueMicrotask(() => {
      this.sendAvailableCommands(newSessionId).catch(() => {})
      this.notify(newSessionId, { sessionUpdate: 'session_info_update', title: record.title }).catch(() => {})
    })
    return { sessionId: newSessionId, configOptions: this.configOptionsFor(record) }
  }

  /**
   * Renames a session and synchronously renames its attached Boat sandbox (`PATCH /sandboxes/{id}`).
   */
  async setSessionTitle(params) {
    const sessionId = params?.sessionId
    const session = this.store.get(sessionId)
    if (!session) throw RequestError.sessionNotFound(sessionId)
    if (typeof params?.title !== 'string') {
      throw RequestError.invalidParams('title must be a non-empty string')
    }
    const normalized = params.title.trim().replace(/\s+/g, ' ').slice(0, 120)
    if (!normalized) {
      throw RequestError.invalidParams('title must not be empty')
    }
    this.store.update(sessionId, { title: normalized })
    if (session.sandboxId && this.api?.update) {
      try {
        await this.api.update({
          sandboxId: session.sandboxId,
          updateSandboxRequest: { name: normalized },
        })
      } catch {
        // best-effort remote rename
      }
    }
    await this.notify(sessionId, { sessionUpdate: 'session_info_update', title: normalized }).catch(() => {})
    return { title: normalized }
  }

  /**
   * Resumes a previously created session without replaying historical chat turns (ACP-RESUME-001/002).
   * If a cloud turn is still active, subscribes in the background after responding.
   */
  async resumeSession(params) {
    const sessionId = params?.sessionId
    let session = normalizeSession(this.store.get(sessionId))
    if (!session) {
      const syntheticSandboxId = sandboxIdFromSessionId(sessionId)
      if (!syntheticSandboxId) throw RequestError.sessionNotFound(sessionId)
      let title = `Boat · ${syntheticSandboxId}`
      let size = this.defaults.size
      try {
        const info = await this.api.get({ sandboxId: syntheticSandboxId })
        const sb = info?.sandbox || info
        if (sb?.name) title = `${sb.name} (${syntheticSandboxId})`
        if (sb?.type) size = sb.type
      } catch {
        throw RequestError.sessionNotFound(sessionId)
      }
      const cwd = params?.cwd || process.cwd()
      const gitContext = await detectGitContext(cwd)
      session = this.store.set(sessionId, {
        sandboxId: syntheticSandboxId,
        conversationId: null,
        archived: false,
        provider: this.defaults.provider,
        model: this.defaults.model,
        thinking: this.defaults.thinking,
        size,
        snapshot: this.resolveDefaultSnapshot(),
        cwd,
        gitContext,
        contextHintSent: true,
        preflightDone: true,
        title,
        createdAt: new Date().toISOString(),
      })
    } else {
      this.store.set(sessionId, session)
    }
    this.openSessions.add(sessionId)
    queueMicrotask(() => {
      this.sendAvailableCommands(sessionId).catch(() => {})
      if (session.sandboxId) {
        this.emitUsageUpdate(sessionId, session.sandboxId).catch(() => {})
        this.attachBackgroundIfRunning(sessionId, session).catch(() => {})
      }
    })
    return { configOptions: this.configOptionsFor(session) }
  }

  /** Side-effect-free ACP `session/status` check (`open` | `saved`, or `-32002` if unknown). */
  getSessionStatus(sessionId) {
    if (this.openSessions.has(sessionId) && this.store.get(sessionId)) {
      return { status: 'open' }
    }
    if (this.store.get(sessionId)) {
      return { status: 'saved' }
    }
    throw RequestError.sessionNotFound(sessionId)
  }

  /**
   * Checks Boat account/environment readiness (AI credentials + GitHub repo attachment).
   * When GitHub is installed on Boat and the current local `owner/repo` is not yet attached to the
   * active Boat environment, offers a 1-click ACP permission dialog to attach it automatically.
   */
  async runSetupPreflight(sessionId, session, { explicit = false } = {}) {
    const lines = []
    const creds = [...(this.catalog.connectedCreds || [])]
    if (explicit) {
      lines.push(`**Boat Cloud setup check**`)
      lines.push(`- API: \`${this.auth.apiUrl}\``)
      lines.push(`- Connected AI credentials: ${creds.length > 0 ? creds.map(c => `\`${c}\``).join(', ') : `none — connect on [Boat Dashboard → Agents](${this.auth.apiUrl}/dashboard?tab=agents)`}`)
    } else if (creds.length === 0) {
      lines.push(`*(No AI provider connected in Boat yet — connect one on [Boat Dashboard → Agents](${this.auth.apiUrl}/dashboard?tab=agents).)*`)
    }

    const githubRepo = session.gitContext?.githubRepo
    if ((githubRepo || explicit) && this.api?.repos) {
      try {
        const reposRes = await this.api.repos()
        const selected = Array.isArray(reposRes?.selectedRepositories) ? reposRes.selectedRepositories : []
        const installations = Array.isArray(reposRes?.installations) ? reposRes.installations : []
        const envId = reposRes?.subenvironmentId || reposRes?.environmentId

        const isSelected = githubRepo && selected.some(r => {
          const full = typeof r === 'string' ? r : r?.fullName || r?.nameWithOwner || (r?.owner && r?.name ? `${r.owner}/${r.name}` : '')
          return full.toLowerCase() === githubRepo.toLowerCase()
        })

        if (explicit) {
          lines.push(`- GitHub App installations: \`${installations.length}\``)
          if (githubRepo) {
            lines.push(`- Current repo \`${githubRepo}\`: ${isSelected ? 'connected ✓' : 'not attached to Boat environment'}`)
          }
        }

        if (githubRepo && !isSelected) {
          // Look for matching repository across Boat's GitHub App installations so we can attach it in 1 click
          let matchedRepo = null
          for (const inst of installations) {
            for (const r of inst?.repositories || []) {
              const full = r?.fullName || r?.nameWithOwner || (r?.owner && r?.name ? `${r.owner}/${r.name}` : '')
              if (full.toLowerCase() === githubRepo.toLowerCase()) {
                matchedRepo = r
                break
              }
            }
            if (matchedRepo) break
          }

          if (matchedRepo && envId && this.api?.addEnvironmentRepo && this.connection && !this.connection.signal.aborted) {
            const toolCallId = `boat-setup-repo-${randomUUID()}`
            try {
              const perm = await this.connection.client.request(methods.client.session.requestPermission, {
                sessionId,
                toolCall: {
                  toolCallId,
                  title: `Connect GitHub repo ${githubRepo} to Boat Environment`,
                  kind: 'edit',
                  status: 'pending',
                  rawInput: { repository: githubRepo, branch: session.gitContext?.branch || undefined },
                },
                options: [
                  { optionId: 'connect', kind: 'allow_once', name: `Add ${githubRepo} to Boat` },
                  { optionId: 'skip', kind: 'reject_once', name: 'Skip for now' },
                ],
              })
              const choice = perm?.outcome?.outcome === 'selected' ? perm.outcome.optionId : 'skip'
              if (choice === 'connect') {
                await this.api.addEnvironmentRepo({
                  environmentId: envId,
                  addEnvironmentRepoRequest: {
                    repositoryId: String(matchedRepo.databaseId ?? matchedRepo.id),
                    ...(session.gitContext?.branch && session.gitContext.branch !== 'HEAD' ? { baseBranch: session.gitContext.branch } : {}),
                  },
                })
                await this.notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' }).catch(() => {})
                lines.push(`Connected \`${githubRepo}\` to your Boat environment — cloud agents can now push branches and open PRs.`)
              } else {
                await this.notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }).catch(() => {})
              }
            } catch {
              // client does not support requestPermission or user cancelled
            }
          } else if (installations.length === 0) {
            lines.push(
              `*(Tip: GitHub is not connected in Boat yet — connect \`${githubRepo}\` on [Boat Dashboard → Environment](${this.auth.apiUrl}/dashboard?tab=environment) so cloud agents can \`git push\` and open PRs.)*`,
            )
          } else {
            lines.push(
              `*(Tip: \`${githubRepo}\` is not in your Boat GitHub App selection yet — add it on [Boat Dashboard → Environment](${this.auth.apiUrl}/dashboard?tab=environment) or via \`boat env add-repo base ${githubRepo}\`.)*`,
            )
          }
        }
      } catch {
        // best-effort preflight
      }
    }

    if (!explicit) {
      this.store.update(sessionId, { preflightDone: true })
    }
    if (lines.length > 0) {
      await this.sendAgentText(sessionId, `${lines.join('\n')}\n\n`)
    }
  }

  /**
   * When starting a fresh sandbox without a saved snapshot (`snapshot: none`), automatically clones the local
   * git `origin` repository and checks out the local branch into `/home/user/<repoName>` if not already present.
   */
  async autoCloneRepoIfNeeded(sessionId, sandboxId, session) {
    if (!this.defaults.autoClone) return
    if (session.snapshot && session.snapshot !== 'none') return
    const git = session.gitContext
    if (!git?.remoteUrl || !git?.repoName || !this.api?.command) return

    const remoteDir = `/home/user/${git.repoName}`
    const branchPart = git.branch && git.branch !== 'HEAD'
      ? ` && (git -C ${shQuote(remoteDir)} checkout ${shQuote(git.branch)} 2>/dev/null || git -C ${shQuote(remoteDir)} checkout -b ${shQuote(git.branch)} 2>/dev/null || true)`
      : ''
    const cmd =
      `if [ -d ${shQuote(remoteDir)}/.git ]; then echo "ALREADY_PRESENT"; ` +
      `else git clone --depth 50 ${shQuote(git.remoteUrl)} ${shQuote(remoteDir)}${branchPart}; fi`
    try {
      const res = await execCommand(this.api, sandboxId, cmd, undefined, 120)
      if (res.exitCode === 0) {
        if (!(res.stdout || '').includes('ALREADY_PRESENT')) {
          await this.sendAgentText(
            sessionId,
            `Cloned \`${git.repoName}\`${git.branch ? ` (branch \`${git.branch}\`)` : ''} into \`~/${git.repoName}\`.\n`,
          )
        }
      } else {
        await this.sendAgentText(
          sessionId,
          `*(Could not auto-clone \`${git.remoteUrl}\` — connect GitHub on [Boat Dashboard → Environment](${this.auth.apiUrl}/dashboard?tab=environment) or pick a saved snapshot.)*\n`,
        )
      }
    } catch {
      // non-fatal; continue with the user's prompt
    }
  }

  /** Extends the sandbox's server-side TTL before an active turn so long work is never interrupted. */
  async extendActiveAutoStop(sandboxId) {
    if (!sandboxId || !this.api?.update || !this.defaults.ttlSeconds || this.defaults.ttlSeconds <= 0) return
    try {
      await this.api.update({
        sandboxId,
        updateSandboxRequest: { ttlSeconds: this.defaults.ttlSeconds, extendOnly: true },
      })
    } catch {
      // best-effort TTL extend
    }
  }

  /**
   * Sets a shorter server-side auto-stop deadline (`BOAT_IDLE_TTL`, default 15 min) once a turn finishes,
   * so Boat stops & snapshots the container automatically even if Air is closed or the laptop sleeps.
   */
  async scheduleIdleAutoStop(sandboxId) {
    if (!sandboxId || !this.api?.update || !this.defaults.idleTtlSeconds || this.defaults.idleTtlSeconds <= 0) return
    try {
      await this.api.update({
        sandboxId,
        updateSandboxRequest: { ttlSeconds: this.defaults.idleTtlSeconds },
      })
    } catch {
      // best-effort idle TTL update
    }
  }

  findAgent(providerId) {
    return this.catalog.agents.find(a => a.id === providerId) || this.catalog.agents[0]
  }

  /** Picks initial (provider, model) for a new session: honors explicit env vars, else prefers a connected agent/model. */
  resolveDefaultAgentModel() {
    if (this.defaults.provider && this.defaults.provider !== 'default') {
      return { provider: this.defaults.provider, model: this.defaults.model || 'default' }
    }
    const connectedAgent = this.catalog.agents.find(a => a.id !== 'default' && a.connected)
    if (connectedAgent) {
      const connectedModel = connectedAgent.models.find(m => m.id !== 'default' && m.connected)
      return { provider: connectedAgent.id, model: connectedModel?.id || 'default' }
    }
    return { provider: 'default', model: 'default' }
  }

  /** Returns the combined `provider/model` value used in the grouped Model picker. */
  combinedModelValue(provider, model) {
    if (!provider || provider === 'default') return 'default'
    return `${provider}/${model || 'default'}`
  }

  /** Applies a single config option change, keeping Agent, Model and Reasoning synchronized. */
  applyConfigChange(sessionId, session, configId, value, { strict = false } = {}) {
    if (strict) {
      const currentOptions = this.configOptionsFor(session)
      const opt = currentOptions.find(o => o.id === configId)
      if (!opt) throw RequestError.invalidParams(`Unknown config option: ${configId}`)
      const flat = (opt.options || []).flatMap(entry => (Array.isArray(entry.options) ? entry.options : [entry]))
      const allowed = new Set(flat.map(o => o.value))
      if (!allowed.has(value)) {
        throw RequestError.invalidParams(`Unsupported value '${value}' for config option '${configId}'`)
      }
    }
    if (configId === 'agent') {
      const nextAgent = this.findAgent(value)
      const nextProvider = nextAgent ? nextAgent.id : value
      const models = nextAgent?.models || [{ id: 'default' }]
      // Preserve current model ID if the new agent also supports it (e.g. mistral -> pi on mistral-small-4)
      let nextModel = models.some(m => m.id === session.model) ? session.model : null
      if (!nextModel) {
        const firstConnected = models.find(m => m.id !== 'default' && m.connected)
        nextModel = firstConnected?.id || models[0]?.id || 'default'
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
      let nextProvider = session.provider || 'default'
      let nextModel = value
      if (value === 'default') {
        nextProvider = 'default'
        nextModel = 'default'
      } else if (typeof value === 'string' && value.includes('/') && !value.includes(':')) {
        const parsed = parseModelChoice(value)
        nextProvider = parsed.provider
        nextModel = parsed.model
      }
      const curAgent = this.findAgent(nextProvider)
      const modelEntry = curAgent?.models?.find(m => m.id === nextModel)
      const supportedThinking = modelEntry?.reasoning || null
      const nextThinking =
        session.thinking && session.thinking !== 'default' && supportedThinking && !supportedThinking.includes(session.thinking)
          ? 'default'
          : session.thinking
      return this.store.update(sessionId, { provider: nextProvider, model: nextModel, thinking: nextThinking })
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
    const currentModelVal = this.combinedModelValue(provider, model)

    const showChecks = !this.catalog.filtered
    const agentOpts = this.catalog.agents.map(a => ({
      value: a.id,
      name: showChecks && a.id !== 'default' && a.connected ? `${a.name} ✓` : a.name,
    }))
    if (!agentOpts.some(o => o.value === provider)) {
      agentOpts.push({ value: provider, name: provider })
    }

    // Group ALL available agents & models inside the Model picker so every agent+model is 1-click reachable from Air's Model menu
    const modelGroups = []
    let hasCurrentModel = false
    for (const ag of this.catalog.agents) {
      if (ag.id === 'default') {
        modelGroups.push({
          group: 'default',
          name: 'Dashboard Default',
          options: [{ value: 'default', name: 'Dashboard Default' }],
        })
        if (currentModelVal === 'default') hasCurrentModel = true
        continue
      }
      const groupName = showChecks && ag.connected ? `${ag.name} ✓` : ag.name
      const opts = (ag.models || []).map(m => {
        const val = `${ag.id}/${m.id}`
        if (val === currentModelVal) hasCurrentModel = true
        const label = m.id === 'default'
          ? `${ag.name} · Default`
          : `${ag.name} · ${m.label}${showChecks && m.connected ? ' ✓' : ''}`
        return { value: val, name: label }
      })
      if (opts.length > 0) {
        modelGroups.push({ group: ag.id, name: groupName, options: opts })
      }
    }
    if (!hasCurrentModel) {
      modelGroups.push({
        group: 'custom',
        name: 'Current',
        options: [{ value: currentModelVal, name: currentModelVal }],
      })
    }

    const activeAgent = this.findAgent(provider)
    const activeModel = (activeAgent?.models || []).find(m => m.id === model)
    const thinkingIds = activeModel?.reasoning ? ['default', ...activeModel.reasoning] : DEFAULT_THINKING_LEVELS
    const thinkingOpts = thinkingIds.map(id => ({ value: id, name: THINKING_LABELS[id] || id }))
    const currentThinking = thinkingIds.includes(session.thinking) ? session.thinking : 'default'

    const snapOpts = this.snapshotOptions.some(o => o.value === session.snapshot)
      ? this.snapshotOptions
      : [...this.snapshotOptions, { value: session.snapshot, name: `Snapshot: ${session.snapshot}` }]

    return [
      {
        id: 'model',
        name: 'Model',
        description: 'Coding agent harness and model inside the Boat cloud VM (grouped by agent)',
        category: 'model',
        type: 'select',
        currentValue: currentModelVal,
        options: modelGroups,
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
        id: 'agent',
        name: 'Agent',
        description: 'Quickly switch coding agent harness while keeping the current model/thread',
        category: 'mode',
        type: 'select',
        currentValue: provider,
        options: agentOpts,
      },
      {
        id: 'sandbox_size',
        name: 'Machine Size',
        description: 'Boat cloud VM size (used when creating or resuming the sandbox)',
        category: 'model_config',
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

  /** Fetches VM + AI cost from Boat and emits ACP `usage_update` so Air shows live cost in the sidebar. */
  async emitUsageUpdate(sessionId, sandboxId) {
    if (!sandboxId || !this.api) return
    try {
      const [vmUsage, aiUsage] = await Promise.all([
        this.api.usage ? this.api.usage({ sandboxId }).catch(() => null) : null,
        this.api.getSandboxAiUsage ? this.api.getSandboxAiUsage({ sandboxId }).catch(() => null) : null,
      ])
      const vmDollars = Number(vmUsage?.dollars ?? 0) || 0
      const aiDollars = Number(aiUsage?.totalCostUsd ?? aiUsage?.dollars ?? aiUsage?.costUsd ?? 0) || 0
      const totalDollars = Number((vmDollars + aiDollars).toFixed(4))
      const tokensUsed = Number(aiUsage?.totalTokens ?? aiUsage?.inputTokens ?? 0) || 0
      if (totalDollars > 0 || tokensUsed > 0) {
        await this.notify(sessionId, {
          sessionUpdate: 'usage_update',
          used: tokensUsed,
          size: 200000,
          cost: { amount: totalDollars, currency: 'USD' },
        })
      }
    } catch {
      // best-effort usage reporting
    }
  }

  /** Uploads ACP image attachments into `/home/user/attachments/` inside the sandbox. */
  async uploadPromptImages(sessionId, sandboxId, images) {
    if (!images?.length || !this.api?.writeFile) return []
    const uploadedPaths = []
    const stamp = Date.now()
    for (let i = 0; i < images.length; i++) {
      const img = images[i]
      const ext = extensionForMime(img.mimeType)
      const relPath = `attachments/air-${stamp}-${i + 1}.${ext}`
      try {
        await this.api.writeFile({
          sandboxId,
          fileWriteRequest: { path: relPath, content: img.data, encoding: 'base64' },
        })
        uploadedPaths.push(`/home/user/${relPath}`)
      } catch (err) {
        await this.sendAgentText(sessionId, `*(Failed to upload image #${i + 1}: ${await formatBoatError(err)})*\n`)
      }
    }
    return uploadedPaths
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
          session = this.store.update(sessionId, { sandboxId: null, conversationId: null, contextHintSent: false })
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

    const baseName = session.gitContext?.repoName || (session.cwd ? basename(session.cwd) : 'air')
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
    await this.autoCloneRepoIfNeeded(sessionId, sandboxId, updated)
    return updated
  }

  async handlePrompt(sessionId, session, parts) {
    const rawText = parts.text
    const images = parts.images || []

    // Handle built-in slash commands first
    if (rawText.startsWith('/') && images.length === 0) {
      const handled = await this.handleSlashCommand(sessionId, session, rawText)
      if (handled) return { stopReason: 'end_turn' }
    }

    // If a turn is already active in this session, steer it instead of blocking!
    const active = this.activeTurns.get(sessionId)
    if (active && session.sandboxId) {
      try {
        const uploaded = await this.uploadPromptImages(sessionId, session.sandboxId, images)
        const steerMessage = [
          rawText,
          ...uploaded.map(p => `[Attached image saved at ${p}]`),
        ].filter(Boolean).join('\n')
        await this.api.steer({
          sandboxId: session.sandboxId,
          conversation: session.conversationId || undefined,
          steerRequest: { message: steerMessage },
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
      if (session.archived) {
        session = this.store.update(sessionId, { archived: false })
      }
      if (!session.preflightDone && session.gitContext?.githubRepo) {
        await this.runSetupPreflight(sessionId, session, { explicit: false })
        session = normalizeSession(this.store.get(sessionId)) || session
      }
      session = await this.ensureSandboxRunning(sessionId, session, rawText)
      await this.extendActiveAutoStop(session.sandboxId)
      this.activeTurns.set(sessionId, { abort, sandboxId: session.sandboxId, conversationId: session.conversationId })

      const uploadedPaths = await this.uploadPromptImages(sessionId, session.sandboxId, images)
      if (uploadedPaths.length > 0) {
        await this.sendAgentText(sessionId, `*(Uploaded ${uploadedPaths.length} attachment(s) to \`~/attachments/\`)*\n\n`)
      }

      // On the first prompt of a new session, include a brief non-intrusive git context hint if detected from cwd
      const promptChunks = []
      if (!session.contextHintSent && session.gitContext?.repoName) {
        const g = session.gitContext
        promptChunks.push(
          `[Local workspace context: repository \`${g.repoName}\`${g.branch ? ` (branch \`${g.branch}\`)` : ''}${g.remoteUrl ? `, remote \`${g.remoteUrl}\`` : ''}. Check \`~/${g.repoName}\` inside this sandbox first.]`,
        )
        session = this.store.update(sessionId, { contextHintSent: true })
      }
      if (rawText) promptChunks.push(rawText)
      for (const p of uploadedPaths) {
        promptChunks.push(`[Attached image saved at ${p} — inspect it if relevant to the request]`)
      }
      const finalPromptText = promptChunks.join('\n\n')

      const provider = session.provider && session.provider !== 'default' ? session.provider : undefined
      const model = session.model && session.model !== 'default' ? session.model : undefined
      const reasoningEffort = session.thinking && session.thinking !== 'default' ? session.thinking : undefined

      const runTurn = async useNewConversation => {
        const promptReq = {
          prompt: finalPromptText,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(!useNewConversation && session.conversationId ? { conversationId: session.conversationId } : { _new: true }),
        }
        const toolStates = new Map()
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
            session = await this.ensureSandboxRunning(sessionId, session, rawText)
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

      await this.emitUsageUpdate(sessionId, session.sandboxId)
      await this.scheduleIdleAutoStop(session.sandboxId)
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

  /** Emits ACP tool_call / tool_call_update notifications with unpacked content & file locations. */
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
      const locations = extractToolLocations(use, result)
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
          ...(locations.length > 0 ? { locations } : {}),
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
          ...(locations.length > 0 ? { locations } : {}),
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
          await this.emitUsageUpdate(sessionId, session.sandboxId)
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

    if (cmd === '/setup') {
      await this.refreshCatalog()
      await this.runSetupPreflight(sessionId, session, { explicit: true })
      return true
    }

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
      const repoLine = session.gitContext?.repoName
        ? `- Local repo: \`${session.gitContext.repoName}\`${session.gitContext.branch ? ` (\`${session.gitContext.branch}\`)` : ''}\n`
        : ''
      if (!session.sandboxId) {
        await this.sendAgentText(
          sessionId,
          `No sandbox started yet for this chat.\n` +
          `- Agent: \`${session.provider}\` · Model: \`${session.model}\`\n` +
          `- Size: \`${session.size}\`\n` +
          `- Snapshot: \`${session.snapshot}\`\n` +
          repoLine +
          `\nSend any prompt or \`/exec <cmd>\` to start one, or \`/attach <bx_id>\` to connect to an existing sandbox.\n`,
        )
        return true
      }
      try {
        const [info, usage, aiUsage] = await Promise.all([
          this.api.get({ sandboxId: session.sandboxId }),
          this.api.usage ? this.api.usage({ sandboxId: session.sandboxId }).catch(() => null) : null,
          this.api.getSandboxAiUsage ? this.api.getSandboxAiUsage({ sandboxId: session.sandboxId }).catch(() => null) : null,
        ])
        const sb = info?.sandbox || info
        const vmDollars = usage?.dollars != null ? `$${Number(usage.dollars).toFixed(4)}` : 'n/a'
        const aiDollars = aiUsage?.totalCostUsd != null ? ` · AI: $${Number(aiUsage.totalCostUsd).toFixed(4)}` : ''
        await this.emitUsageUpdate(sessionId, session.sandboxId)
        await this.sendAgentText(
          sessionId,
          `**Boat sandbox \`${session.sandboxId}\`**\n` +
          `- Agent: \`${session.provider}\` · Model: \`${session.model}\`\n` +
          `- State: \`${sb?.state}\`\n` +
          `- Machine: \`${sb?.type}\` (${sb?.vcpu ?? '?'} vCPU, ${sb?.memoryGB ?? '?'} GB RAM)\n` +
          repoLine +
          `- Conversation: \`${session.conversationId || 'none yet'}\`\n` +
          `- Cost: VM \`${vmDollars}\`${aiDollars}\n` +
          `- SSH: \`boat ssh ${session.sandboxId}\`\n` +
          `- Dashboard: ${this.auth.apiUrl}/dashboard\n`,
        )
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to get status: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/desktop') {
      try {
        session = await this.ensureSandboxRunning(sessionId, session, 'desktop')
        await this.sendAgentText(sessionId, `Opening desktop stream for \`${session.sandboxId}\`…\n`)
        const desk = await waitForDesktop(this.api, session.sandboxId, { timeoutMs: 60000 })
        const url = desk?.url || desk?.desktopUrl || desk?.desktop?.url
        if (url) {
          await this.sendAgentText(sessionId, `**Desktop URL:** ${url}\n`)
        } else {
          await this.sendAgentText(sessionId, `Desktop is ready — open it on [Boat Dashboard](${this.auth.apiUrl}/dashboard).\n`)
        }
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to open desktop: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/push') {
      const exported = await exportLocalPatch(session.cwd)
      if (exported.error) {
        await this.sendAgentText(sessionId, `Cannot push: ${exported.error}\n`)
        return true
      }
      if (!exported.diff.trim()) {
        await this.sendAgentText(sessionId, `No uncommitted tracked changes in \`${exported.ctx.repoName}\` to push.\n`)
        return true
      }
      try {
        session = await this.ensureSandboxRunning(sessionId, session, 'push')
        const patchPath = '/tmp/boat-acp-push.patch'
        await this.api.writeFile({
          sandboxId: session.sandboxId,
          fileWriteRequest: { path: patchPath, content: exported.diff, encoding: 'utf8' },
        })
        const remoteDir = `/home/user/${exported.ctx.repoName}`
        const res = await execCommand(
          this.api,
          session.sandboxId,
          `if [ -d ${shQuote(remoteDir)}/.git ]; then cd ${shQuote(remoteDir)} && git apply --3way ${patchPath} && rm -f ${patchPath}; else echo "MISSING_REPO:${remoteDir}" >&2; exit 2; fi`,
          undefined,
          60,
        )
        if (res.exitCode === 0) {
          await this.sendAgentText(
            sessionId,
            `Pushed local diff into \`${session.sandboxId}:${remoteDir}\`:\n\`\`\`\n${exported.stat}\n\`\`\`\n`,
          )
        } else {
          await this.sendAgentText(
            sessionId,
            `Failed to apply patch in \`${session.sandboxId}:${remoteDir}\` (exit ${res.exitCode}):\n\`\`\`\n${res.stderr || res.stdout}\n\`\`\`\n`,
          )
        }
      } catch (err) {
        await this.sendAgentText(sessionId, `Push failed: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/pull') {
      if (!session.sandboxId) {
        await this.sendAgentText(sessionId, 'No sandbox is attached to this chat.\n')
        return true
      }
      const apply = arg.toLowerCase() === 'apply'
      const repoName = session.gitContext?.repoName || (session.cwd ? basename(session.cwd) : '')
      if (!repoName) {
        await this.sendAgentText(sessionId, 'Cannot determine repository folder name from session `cwd`.\n')
        return true
      }
      try {
        session = await this.ensureSandboxRunning(sessionId, session, 'pull')
        const remoteDir = `/home/user/${repoName}`
        const statRes = await execCommand(
          this.api,
          session.sandboxId,
          `cd ${shQuote(remoteDir)} && (git diff HEAD --stat; echo "---AHEAD---"; git log --oneline @{u}..HEAD 2>/dev/null || true)`,
          undefined,
          60,
        )
        const patchRes = await execCommand(
          this.api,
          session.sandboxId,
          `cd ${shQuote(remoteDir)} && if [ -n "$(git diff HEAD)" ]; then git diff HEAD --binary; else git diff @{u}..HEAD --binary 2>/dev/null || true; fi`,
          undefined,
          60,
        )
        const patchText = patchRes.stdout || ''
        if (!patchText.trim()) {
          await this.sendAgentText(sessionId, `No uncommitted or unpushed git changes found in \`${session.sandboxId}:${remoteDir}\`.\n`)
          return true
        }
        const saved = await handlePulledPatch(session.cwd, session.sandboxId, patchText, { apply })
        if (saved.error) {
          await this.sendAgentText(sessionId, `${saved.error}\n`)
        } else if (saved.applied) {
          await this.sendAgentText(
            sessionId,
            `Applied patch from \`${session.sandboxId}:${remoteDir}\` to \`${saved.root}\` (backup: \`${saved.patchPath}\`):\n\`\`\`\n${statRes.stdout.trim()}\n\`\`\`\n`,
          )
        } else {
          await this.sendAgentText(
            sessionId,
            `Saved patch from \`${session.sandboxId}:${remoteDir}\` to \`${saved.patchPath}\`.\nRun \`/pull apply\` or \`git apply ${saved.patchPath}\` to apply locally.\n\`\`\`\n${statRes.stdout.trim()}\n\`\`\`\n`,
          )
        }
      } catch (err) {
        await this.sendAgentText(sessionId, `Pull failed: ${await formatBoatError(err)}\n`)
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
          contextHintSent: true,
          title: `${sb?.name || arg} (${arg})`,
        })
        await this.notify(sessionId, { sessionUpdate: 'session_info_update', title: updated.title }).catch(() => {})
        await this.sendAgentText(sessionId, `Attached to Boat sandbox \`${arg}\` (\`${sb?.state}\`, \`${sb?.type}\`).\n\n`)
        await this.replayHistory(sessionId, updated)
        await this.emitUsageUpdate(sessionId, arg)
        this.attachBackgroundIfRunning(sessionId, updated).catch(() => {})
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to attach to \`${arg}\`: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/fork') {
      if (!session.sandboxId) {
        await this.sendAgentText(sessionId, 'No sandbox is attached to this chat yet — send a prompt first before forking.\n')
        return true
      }
      try {
        await this.sendAgentText(sessionId, `Forking sandbox \`${session.sandboxId}\` (disk + conversation memory)…\n`)
        const forked = await this.forkSession({ sessionId, cwd: session.cwd })
        const rec = this.store.get(forked.sessionId)
        await this.sendAgentText(
          sessionId,
          `Forked into new session \`${forked.sessionId}\` · sandbox \`${rec?.sandboxId}\` — \`boat ssh ${rec?.sandboxId}\`.\n` +
          `Open it from Air's session list or attach with \`/attach ${rec?.sandboxId}\`.\n`,
        )
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to fork: ${await formatBoatError(err)}\n`)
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

    if (cmd === '/archive') {
      const sbId = session.sandboxId
      try {
        await this.archiveSession(sessionId)
        await this.sendAgentText(
          sessionId,
          sbId
            ? `Stopped & snapshotted sandbox \`${sbId}\` and archived this session (snapshot kept 14 days).\n`
            : 'Archived this session.\n',
        )
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to archive: ${await formatBoatError(err)}\n`)
      }
      return true
    }

    if (cmd === '/delete') {
      const sbId = session.sandboxId
      try {
        await this.sendAgentText(
          sessionId,
          sbId
            ? `Permanently deleting sandbox \`${sbId}\` and removing this session…\n`
            : 'Removing this session…\n',
        )
        await this.deleteSession(sessionId)
      } catch (err) {
        await this.sendAgentText(sessionId, `Failed to delete: ${await formatBoatError(err)}\n`)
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
        await this.emitUsageUpdate(sessionId, session.sandboxId)
        await this.scheduleIdleAutoStop(session.sandboxId)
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
