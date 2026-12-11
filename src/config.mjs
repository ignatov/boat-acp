import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { BoatApi, Configuration } from '@boatdev/sdk'

const DEFAULT_API_URL = 'https://boat.dev'

/** Default path where the `boat` CLI stores its session config. */
export function defaultBoatConfigPath() {
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'ascii', 'boat', 'config.json')
  }
  if (platform() === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'ascii', 'boat', 'config.json')
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ascii', 'boat', 'config.json')
}

/** Loads Boat API URL and bearer token from env vars or the `boat` CLI config file. */
export function loadBoatAuth() {
  const envToken = process.env.BOAT_API_KEY || process.env.BOAT_TOKEN
  const envUrl = process.env.BOAT_API_URL
  let fileCfg = {}
  const cfgPath = defaultBoatConfigPath()
  if (existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    } catch {
      // ignore unreadable file; envToken may still work
    }
  }
  const apiUrl = (envUrl || fileCfg.api_url || DEFAULT_API_URL).replace(/\/+$/, '')
  const token = envToken || fileCfg.token
  if (!token) {
    throw new Error(
      `Boat credentials not found. Run \`boat login\` or set BOAT_API_KEY (checked ${cfgPath}).`,
    )
  }
  return { apiUrl, token, org: process.env.BOAT_ORG || fileCfg.org || undefined }
}

/** Creates an authenticated BoatApi SDK client. */
export function createBoatClient(auth = loadBoatAuth()) {
  const headers = {}
  if (auth.org) headers['X-Boat-Org'] = String(auth.org)
  const api = new BoatApi(new Configuration({
    basePath: `${auth.apiUrl}/api/v1`,
    accessToken: auth.token,
    headers,
  }))
  return { api, auth }
}

/** Persistent store for ACP sessionId -> Boat sandbox/conversation mapping. */
export class SessionStore {
  constructor(filePath = process.env.BOAT_ACP_STATE_FILE || join(homedir(), '.boat-acp', 'sessions.json')) {
    this.filePath = filePath
    this.sessions = this.#load()
  }

  #load() {
    if (!existsSync(this.filePath)) return {}
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  #save() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, `${JSON.stringify(this.sessions, null, 2)}\n`, { mode: 0o600 })
  }

  get(sessionId) {
    return this.sessions[sessionId] ?? null
  }

  set(sessionId, record) {
    this.sessions[sessionId] = { ...record, updatedAt: new Date().toISOString() }
    this.#save()
    return this.sessions[sessionId]
  }

  update(sessionId, patch) {
    const existing = this.sessions[sessionId] ?? {}
    return this.set(sessionId, { ...existing, ...patch })
  }

  delete(sessionId) {
    if (!(sessionId in this.sessions)) return false
    delete this.sessions[sessionId]
    this.#save()
    return true
  }

  all() {
    return Object.entries(this.sessions).map(([id, rec]) => ({ sessionId: id, ...rec }))
  }
}

export const SANDBOX_SIZES = [
  { value: 'small', name: 'small (2 vCPU · 4 GB · $0.018/h)' },
  { value: 'default', name: 'default (4 vCPU · 8 GB · $0.036/h)' },
  { value: 'large', name: 'large (8 vCPU · 16 GB · $0.072/h)' },
  { value: 'xlarge', name: 'xlarge (16 vCPU · 32 GB · $0.20/h)' },
]

export const THINKING_LABELS = {
  default: 'Default',
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

export const DEFAULT_THINKING_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max']

/** Fallback structured agent/model catalog used when offline. */
export const FALLBACK_CATALOG = {
  connectedCreds: new Set(),
  agents: [
    {
      id: 'default',
      name: 'Dashboard Default',
      connected: false,
      models: [{ id: 'default', label: 'Default', reasoning: null, connected: false }],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      connected: false,
      models: [
        { id: 'default', label: 'Default', reasoning: null, connected: false },
        { id: 'opus-5-5', label: 'Opus 5.5', reasoning: ['low', 'medium', 'high', 'xhigh', 'max'], connected: false },
        { id: 'sonnet', label: 'Sonnet', reasoning: ['low', 'medium', 'high', 'xhigh'], connected: false },
        { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', reasoning: ['low', 'medium', 'high', 'xhigh', 'max'], connected: false },
      ],
    },
    {
      id: 'codex',
      name: 'Codex',
      connected: false,
      models: [
        { id: 'default', label: 'Default', reasoning: null, connected: false },
        { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', reasoning: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], connected: false },
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', reasoning: ['low', 'medium', 'high', 'xhigh', 'max'], connected: false },
      ],
    },
    {
      id: 'pi',
      name: 'pi',
      connected: false,
      models: [
        { id: 'default', label: 'Default', reasoning: null, connected: false },
        { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', reasoning: ['low', 'medium', 'high', 'xhigh', 'max'], connected: false },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', reasoning: ['low', 'medium', 'high', 'xhigh', 'max'], connected: false },
        { id: 'mistral-small-4', label: 'Mistral Small 4', reasoning: ['high'], connected: false },
        { id: 'mistral-large-4', label: 'Mistral Large 4', reasoning: ['high'], connected: false },
      ],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      connected: false,
      models: [
        { id: 'default', label: 'Default', reasoning: null, connected: false },
        { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', reasoning: null, connected: false },
        { id: 'mistral-small-4', label: 'Mistral Small 4', reasoning: null, connected: false },
      ],
    },
    {
      id: 'mistral',
      name: 'Mistral Vibe',
      connected: false,
      models: [
        { id: 'default', label: 'Default', reasoning: null, connected: false },
        { id: 'mistral-large-4', label: 'Mistral Large 4', reasoning: ['none', 'high'], connected: false },
        { id: 'mistral-medium-3.5', label: 'Mistral Medium 3.5', reasoning: ['none', 'high'], connected: false },
        { id: 'mistral-small-4', label: 'Mistral Small 4', reasoning: ['none', 'high'], connected: false },
      ],
    },
  ],
}

/** Fetches the user's connected AI credential IDs from Boat (best-effort). */
export async function fetchConnectedCredentials(api) {
  const connected = new Set()
  if (!api?.listCredentialProfiles) return connected
  try {
    const res = await api.listCredentialProfiles()
    const profiles = res?.profiles || []
    const active = profiles.find(p => p.isDefault) || profiles[0]
    for (const id of active?.connected || []) {
      if (typeof id === 'string') connected.add(id)
    }
  } catch {
    // ignore if unavailable or scoped key lacks account.read
  }
  return connected
}

/**
 * Fetches live agent/model catalog from Boat.
 * When Boat reports connected credentials (unless BOAT_SHOW_ALL_MODELS=1), filters agents and models
 * down to only those actually usable with the user's configured Boat keys/subscriptions.
 */
export async function fetchAgentCatalog(apiUrl = DEFAULT_API_URL, api = null, { showAll = process.env.BOAT_SHOW_ALL_MODELS === '1' } = {}) {
  const connectedCreds = await fetchConnectedCredentials(api)
  const filterToConnected = !showAll && connectedCreds.size > 0
  try {
    const res = await fetch(`${apiUrl}/api/provider-models`, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return { ...FALLBACK_CATALOG, connectedCreds }
    const data = await res.json()
    const agents = []
    const entries = Object.entries(data).sort((a, b) => (a[1]?.cli?.order ?? 99) - (b[1]?.cli?.order ?? 99))

    for (const [providerKey, info] of entries) {
      const cliName = info?.cli?.name || providerKey
      const rawDesc = info?.cli?.description || cliName
      const name = rawDesc.split('—')[0].trim() || cliName
      const rawModels = Array.isArray(info?.models) ? info.models : []
      const native = rawModels.filter(
        m => m?.id && !m.id.includes(':') && !m.id.startsWith('us.anthropic.') && !m.id.startsWith('openai.'),
      )
      let models = native.map(m => {
        const creds = Array.isArray(m.credentialIds) ? m.credentialIds : []
        const isConnected = creds.some(c => connectedCreds.has(c))
        const supported = Array.isArray(m.reasoningEffort?.supported) && m.reasoningEffort.supported.length > 0
          ? m.reasoningEffort.supported
          : null
        return {
          id: m.id,
          label: m.label || m.id,
          reasoning: supported,
          connected: isConnected,
        }
      })
      if (filterToConnected) {
        models = models.filter(m => m.connected)
        if (models.length === 0) continue
      } else {
        models.sort((a, b) => Number(b.connected) - Number(a.connected))
      }
      const agentConnected = models.some(m => m.connected)
      agents.push({
        id: cliName,
        name,
        connected: agentConnected,
        models: filterToConnected
          ? models
          : [{ id: 'default', label: 'Default', reasoning: null, connected: agentConnected }, ...models],
      })
    }

    if (!filterToConnected) {
      agents.sort((a, b) => Number(b.connected) - Number(a.connected))
      agents.unshift({
        id: 'default',
        name: 'Dashboard Default',
        connected: connectedCreds.size > 0,
        models: [{ id: 'default', label: 'Default', reasoning: null, connected: connectedCreds.size > 0 }],
      })
    }

    return agents.length > 0 ? { connectedCreds, agents, filtered: filterToConnected } : { ...FALLBACK_CATALOG, connectedCreds }
  } catch {
    return { ...FALLBACK_CATALOG, connectedCreds }
  }
}

/** Fetches saved snapshots from Boat for the snapshot dropdown. */
export async function fetchSnapshotOptions(api) {
  const base = [{ value: 'none', name: 'Fresh Ubuntu (no snapshot)' }]
  if (!api?.listSavedSnapshots) return base
  try {
    const res = await api.listSavedSnapshots()
    const list = res?.snapshots || res?.named || res?.saved || []
    const names = new Set()
    for (const item of list) {
      const name = typeof item === 'string' ? item : item?.name
      if (name && !names.has(name)) {
        names.add(name)
        base.push({ value: name, name: `Snapshot: ${name}` })
      }
    }
  } catch {
    // ignore snapshot listing failure
  }
  return base
}
