import http from 'node:http'
import { randomUUID } from 'node:crypto'

/**
 * Lightweight local mock of the Boat Public API v1 for offline ACP TCK & integration testing.
 * Supports sandbox create/get/list, prompt + NDJSON event streaming, slow turns for cancel tests,
 * interrupt, event history replay, snapshots, credentials, files, and usage.
 */
export function startMockBoatServer({ port = 0, slowDelayMs = 2500 } = {}) {
  const sandboxes = new Map()
  const eventsBySandbox = new Map() // sandboxId -> Array<event>
  const activeRuns = new Map() // `${sandboxId}:${promptId}` -> { aborted, finish }

  const makeId = () => `bx_${Math.random().toString(36).replace(/[^a-z0-9]/g, '').padEnd(8, 'a').slice(0, 8)}`

  const readJson = req => new Promise((resolve, reject) => {
    let body = ''
    req.on('data', c => { body += c.toString() })
    req.on('end', () => {
      if (!body.trim()) return resolve({})
      try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })

  const sendJson = (res, status, obj) => {
    const data = JSON.stringify(obj)
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
    res.end(data)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = req.method || 'GET'

    try {
      if (method === 'GET' && path === '/api/provider-models') {
        return sendJson(res, 200, {
          'claude-code': {
            cli: { name: 'claude', description: 'Claude Code', order: 1 },
            models: [
              { id: 'sonnet', label: 'Sonnet', credentialIds: ['anthropic-api-key'], reasoningEffort: { supported: ['low', 'medium', 'high'], default: 'high' } },
            ],
          },
          pi: {
            cli: { name: 'pi', description: 'pi', order: 2 },
            models: [
              { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', credentialIds: ['anthropic-api-key'], reasoningEffort: { supported: ['low', 'medium', 'high'], default: 'high' } },
            ],
          },
        })
      }

      if (method === 'GET' && path === '/api/v1/credential-profiles') {
        return sendJson(res, 200, {
          profiles: [{ id: 'default', name: 'default', isDefault: true, connected: ['anthropic-api-key'] }],
        })
      }

      if (method === 'GET' && path === '/api/v1/saved-snapshots') {
        return sendJson(res, 200, { snapshots: [{ name: 'dev-warm' }] })
      }

      if (method === 'GET' && path === '/api/v1/sandboxes') {
        return sendJson(res, 200, {
          sandboxes: Array.from(sandboxes.values()),
          pageInfo: { hasMore: false, nextCursor: null, limit: 50 },
        })
      }

      if (method === 'POST' && path === '/api/v1/sandboxes') {
        const body = await readJson(req)
        const id = makeId()
        const sb = {
          id,
          name: body.name || id,
          state: 'ready',
          health: 'ok',
          type: body.type || 'large',
          vcpu: 8,
          memoryGB: 16,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        sandboxes.set(id, sb)
        eventsBySandbox.set(id, [])
        return sendJson(res, 202, { ok: true, type: 'sandbox.created', id, sandbox: sb, status: 'ready' })
      }

      const sbMatch = /^\/api\/v1\/sandboxes\/(bx_[a-z0-9]{8})(\/.*)?$/.exec(path)
      if (!sbMatch) return sendJson(res, 404, { ok: false, code: 'not_found', message: `Unknown path ${path}` })
      const sandboxId = sbMatch[1]
      const sub = sbMatch[2] || ''
      const sb = sandboxes.get(sandboxId)
      if (!sb) return sendJson(res, 404, { ok: false, code: 'sandbox_not_found', message: 'Sandbox not found' })

      if (method === 'GET' && sub === '') {
        return sendJson(res, 200, { ok: true, sandbox: sb })
      }

      if (method === 'PATCH' && sub === '') {
        const body = await readJson(req)
        if (body.ttlSeconds !== undefined) sb.ttlSeconds = body.ttlSeconds
        if (body.name) sb.name = body.name
        sb.updatedAt = new Date().toISOString()
        return sendJson(res, 200, { ok: true, sandbox: sb })
      }

      if (method === 'DELETE' && sub === '') {
        sandboxes.delete(sandboxId)
        eventsBySandbox.delete(sandboxId)
        return sendJson(res, 200, { ok: true, id: sandboxId })
      }

      if (method === 'POST' && sub === '/stop') {
        sb.state = 'stopped'
        sb.updatedAt = new Date().toISOString()
        return sendJson(res, 200, { ok: true, id: sandboxId, sandbox: sb })
      }

      if (method === 'POST' && sub === '/resume') {
        sb.state = 'ready'
        sb.updatedAt = new Date().toISOString()
        return sendJson(res, 200, { ok: true, id: sandboxId, sandbox: sb })
      }

      if (method === 'POST' && sub === '/fork') {
        const body = await readJson(req)
        const forkId = makeId()
        const forkedSb = {
          ...sb,
          id: forkId,
          name: body.name || `${sb.name}-fork`,
          state: 'ready',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        sandboxes.set(forkId, forkedSb)
        eventsBySandbox.set(forkId, [...(eventsBySandbox.get(sandboxId) || [])])
        return sendJson(res, 202, { ok: true, type: 'sandbox.forked', id: forkId, sandbox: forkedSb, status: 'ready' })
      }

      if (method === 'POST' && sub === '/commands') {
        return sendJson(res, 200, { ok: true, exitCode: 0, stdout: '', stderr: '' })
      }

      if (method === 'GET' && sub === '/usage') {
        return sendJson(res, 200, { sandboxId, dollars: 0.001, seconds: 10 })
      }

      if (method === 'GET' && sub === '/ai-usage') {
        return sendJson(res, 200, { totalCostUsd: 0.002, totalTokens: 120 })
      }

      if (method === 'GET' && sub === '/conversations') {
        return sendJson(res, 200, { conversations: [] })
      }

      if (method === 'PUT' && sub === '/files') {
        await readJson(req)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && sub === '/interrupt') {
        for (const [key, run] of activeRuns.entries()) {
          if (key.startsWith(`${sandboxId}:`)) {
            run.aborted = true
            run.onInterrupt?.()
          }
        }
        return sendJson(res, 200, { ok: true, id: sandboxId })
      }

      if (method === 'POST' && sub === '/prompt') {
        const body = await readJson(req)
        const promptId = `prompt_${randomUUID().slice(0, 8)}`
        const conversationId = body.conversationId || randomUUID()
        const promptText = String(body.prompt || '')
        const isSlow = /cancel|long|essay|story|count|poem|slow|1000|write a/i.test(promptText)
        const list = eventsBySandbox.get(sandboxId) || []
        const ts = Date.now()
        list.push({
          id: promptId,
          type: 'prompt',
          timestamp: ts,
          taskId: promptId,
          conversationId,
          data: { prompt: promptText, status: 'running' },
        })
        eventsBySandbox.set(sandboxId, list)
        activeRuns.set(`${sandboxId}:${promptId}`, {
          aborted: false,
          promptId,
          conversationId,
          promptText,
          isSlow,
        })
        return sendJson(res, 202, {
          ok: true,
          type: 'prompt.queued',
          id: sandboxId,
          promptId,
          conversationId,
          status: 'queued',
          provider: body.provider || 'claude',
          model: body.model || 'sonnet',
          promptRun: {
            id: promptId,
            promptId,
            sandboxId,
            conversationId,
            status: 'queued',
            done: false,
          },
        })
      }

      if (method === 'GET' && sub === '/events') {
        const convo = url.searchParams.get('conversation')
        const all = eventsBySandbox.get(sandboxId) || []
        const filtered = convo ? all.filter(e => e.conversationId === convo) : all
        return sendJson(res, 200, {
          ok: true,
          type: 'events.list',
          id: sandboxId,
          events: filtered,
          pageInfo: { nextCursor: null, hasMore: false, limit: 100 },
        })
      }

      if (method === 'GET' && sub === '/events/stream') {
        const promptId = url.searchParams.get('promptId')
        const key = `${sandboxId}:${promptId}`
        const run = activeRuns.get(key)
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' })
        const writeFrame = obj => {
          if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`)
        }
        if (!run) {
          writeFrame({ type: 'done', promptRun: { id: promptId, promptId, sandboxId, status: 'finished', done: true } })
          return res.end()
        }

        const msgId = `msg_${promptId}`
        const reply = `Mock reply from ${sandboxId}: received "${run.promptText.slice(0, 60)}"`
        const finish = status => {
          if (res.writableEnded) return
          activeRuns.delete(key)
          if (status === 'finished') {
            const list = eventsBySandbox.get(sandboxId) || []
            list.push({
              id: `resp_${promptId}`,
              type: 'response',
              timestamp: Date.now(),
              taskId: promptId,
              conversationId: run.conversationId,
              data: { content: reply, model: 'sonnet' },
            })
            eventsBySandbox.set(sandboxId, list)
          }
          writeFrame({
            type: 'done',
            promptRun: {
              id: promptId,
              promptId,
              sandboxId,
              conversationId: run.conversationId,
              status,
              done: true,
            },
          })
          res.end()
        }

        if (run.isSlow) {
          let step = 0
          const timer = setInterval(() => {
            if (run.aborted || res.writableEnded) {
              clearInterval(timer)
              finish('interrupted')
              return
            }
            step++
            writeFrame({
              type: 'text_delta',
              text: `Part ${step}. `,
              messageId: msgId,
              conversationId: run.conversationId,
              promptId,
              offset: (step - 1) * 8,
            })
            if (step >= Math.max(3, Math.ceil(slowDelayMs / 250))) {
              clearInterval(timer)
              finish('finished')
            }
          }, 250)
          run.onInterrupt = () => {
            clearInterval(timer)
            finish('interrupted')
          }
          req.on('close', () => clearInterval(timer))
        } else {
          writeFrame({
            type: 'text_delta',
            text: reply,
            messageId: msgId,
            conversationId: run.conversationId,
            promptId,
            offset: 0,
          })
          finish('finished')
        }
        return
      }

      return sendJson(res, 404, { ok: false, code: 'not_found', message: `Unhandled ${method} ${path}` })
    } catch (err) {
      return sendJson(res, 500, { ok: false, code: 'internal_error', message: err?.message || String(err) })
    }
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(() => r())),
      })
    })
  })
}

// Standalone runner for running `acp-tck` directly from CLI/CI:
if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = await startMockBoatServer({ port: Number(process.env.MOCK_BOAT_PORT || 0) })
  process.stdout.write(`${srv.url}\n`)
  process.on('SIGTERM', async () => { await srv.close(); process.exit(0) })
  process.on('SIGINT', async () => { await srv.close(); process.exit(0) })
}
