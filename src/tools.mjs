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
  const detail = input.command || input.cmd || input.path || input.file_path || input.filePath || input.pattern || input.query || input.url
  if (typeof detail === 'string' && detail.trim()) {
    const line = detail.trim().split('\n')[0]
    const short = line.length > 72 ? `${line.slice(0, 71)}…` : line
    return `${name}: ${short}`
  }
  return name
}

/** Tries to parse a JSON string; returns null if not valid JSON object/array. */
function tryParseJson(value) {
  if (value && typeof value === 'object') return value
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/** Extracts ACP ToolCallLocation entries (`{ path, line? }`) from tool input/result. */
export function extractToolLocations(use, result) {
  const locations = []
  const seen = new Set()
  const add = (rawPath, rawLine) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return
    const p = rawPath.trim()
    // ACP ToolCallLocation expects an absolute path; normalize sandbox-relative paths to /home/user/...
    const absPath = p.startsWith('/') ? p : `/home/user/${p.replace(/^\.\//, '')}`
    const line = typeof rawLine === 'number' && Number.isInteger(rawLine) && rawLine > 0 ? rawLine : undefined
    const key = `${absPath}:${line ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    locations.push(line ? { path: absPath, line } : { path: absPath })
  }

  const input = use?.input && typeof use.input === 'object' ? use.input : null
  if (input) {
    add(input.file_path || input.filePath || input.path, input.offset || input.line || input.start_line)
  }

  const parsed = tryParseJson(result?.content ?? result?.output ?? result)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    add(parsed.filePath || parsed.file_path || parsed.path, parsed.line || parsed.startLine)
  }

  return locations
}

/**
 * Unpacks Boat's structured tool result envelopes (`bash_output`, `file_content`, `file_write`, etc.)
 * into clean human-readable text for ACP `tool_call_update` content.
 */
export function formatToolResultText(result) {
  if (!result) return ''
  const raw = result.content ?? result.output ?? result
  const parsed = tryParseJson(raw)

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const type = parsed.type

    if (type === 'bash_output') {
      const body = typeof parsed.content === 'string' ? parsed.content : ''
      if (body.trim()) return body
      if (typeof parsed.stderr === 'string' && parsed.stderr.trim()) return parsed.stderr
      if (typeof parsed.exitCode === 'number') return `(exit ${parsed.exitCode})`
      return parsed.error ? '(command failed)' : '(no output)'
    }

    if (type === 'file_content') {
      const header = parsed.filePath ? `${parsed.filePath}` : ''
      if (typeof parsed.content === 'string' && parsed.content.length > 0) {
        return header ? `${header}\n${parsed.content}` : parsed.content
      }
      if (Array.isArray(parsed.lines)) {
        const textLines = parsed.lines
          .filter(l => l && typeof l.content === 'string')
          .map(l => (l.number != null ? `${l.number}: ${l.content}` : l.content))
        if (textLines.length > 0) return textLines.join('\n')
        const count = parsed.totalLines > 0 ? parsed.totalLines : parsed.lines.length
        return header ? `Read ${header} (${count} lines)` : `Read ${count} lines`
      }
      return header ? `Read ${header}` : ''
    }

    if (type === 'file_write' || type === 'file_edit' || type === 'diff') {
      const path = parsed.filePath || parsed.file_path || parsed.path || ''
      const body = typeof parsed.diff === 'string' && parsed.diff
        ? parsed.diff
        : typeof parsed.content === 'string' && parsed.content
          ? parsed.content
          : ''
      if (path && body) return `${path}\n${body}`
      if (path) return `Updated ${path}`
      if (body) return body
      return 'File updated'
    }

    if (typeof parsed.stdout === 'string' || typeof parsed.stderr === 'string') {
      return [parsed.stdout, parsed.stderr].filter(Boolean).join('\n') || (
        typeof parsed.exitCode === 'number' ? `(exit ${parsed.exitCode})` : ''
      )
    }

    if (typeof parsed.content === 'string') return parsed.content
    if (typeof parsed.output === 'string') return parsed.output
  }

  if (typeof raw === 'string') return raw
  try {
    return JSON.stringify(raw, null, 2)
  } catch {
    return String(raw)
  }
}
