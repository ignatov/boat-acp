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

  all() {
    return Object.entries(this.sessions).map(([id, rec]) => ({ sessionId: id, ...rec }))
  }
}

/** Curated default model options if live fetch fails; augmented with live /api/provider-models. */
export const FALLBACK_MODELS = [
  { value: 'default', name: 'Dashboard Default' },
  { value: 'claude/opus-5-5', name: 'Claude Code · Opus 5.5' },
  { value: 'claude/sonnet', name: 'Claude Code · Sonnet' },
  { value: 'claude/claude-fable-5-2', name: 'Claude Code · Fable 5.2' },
  { value: 'codex/gpt-5.6-terra', name: 'Codex · GPT-5.6 Terra' },
  { value: 'codex/gpt-6.1-sol', name: 'Codex · GPT-6.1 Sol' },
  { value: 'pi/claude-sonnet-5', name: 'pi · Claude Sonnet 5' },
  { value: 'pi/claude-opus-5-5', name: 'pi · Claude Opus 5.5' },
  { value: 'opencode/claude-sonnet-5', name: 'OpenCode · Claude Sonnet 5' },
]

export const SANDBOX_SIZES = [
  { value: 'small', name: 'small (2 vCPU · 4 GB · $0.018/h)' },
  { value: 'default', name: 'default (4 vCPU · 8 GB · $0.036/h)' },
  { value: 'large', name: 'large (8 vCPU · 16 GB · $0.072/h)' },
  { value: 'xlarge', name: 'xlarge (16 vCPU · 32 GB · $0.20/h)' },
]

export const THINKING_LEVELS = [
  { value: 'default', name: 'Default' },
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra High' },
  { value: 'max', name: 'Max' },
]

/** Fetches live provider/model list from Boat (cached for 10 min). */
export async function fetchModelOptions(apiUrl = DEFAULT_API_URL) {
  try {
    const res = await fetch(`${apiUrl}/api/provider-models`, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) return FALLBACK_MODELS
    const data = await res.json()
    const options = [{ value: 'default', name: 'Dashboard Default' }]
    const entries = Object.entries(data).sort((a, b) => (a[1]?.cli?.order ?? 99) - (b[1]?.cli?.order ?? 99))
    for (const [providerKey, info] of entries) {
      const cliName = info?.cli?.name || providerKey
      const rawDesc = info?.cli?.description || cliName
      const desc = rawDesc.split('—')[0].trim() || cliName
      const models = Array.isArray(info?.models) ? info.models : []
      // Keep native (non-proxied) models so pi/opencode Mistral, Claude, GPT, Grok models all show up cleanly
      const native = models.filter(
        m => m?.id && !m.id.includes(':') && !m.id.startsWith('us.anthropic.') && !m.id.startsWith('openai.'),
      )
      for (const m of native) {
        options.push({
          value: `${cliName}/${m.id}`,
          name: `${desc} · ${m.label || m.id}`,
        })
      }
    }
    return options.length > 1 ? options : FALLBACK_MODELS
  } catch {
    return FALLBACK_MODELS
  }
}

/** Fetches saved snapshots from Boat for the snapshot dropdown. */
export async function fetchSnapshotOptions(api) {
  const base = [{ value: 'none', name: 'Fresh Ubuntu (no snapshot)' }]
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
