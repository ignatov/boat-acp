import { execFile } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

async function runGit(cwd, args, timeoutMs = 10000) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
}

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or returns null. */
export function parseGithubRepo(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null
  const m = /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim())
  return m ? m[1] : null
}

/**
 * Detects local git metadata for `cwd` (best-effort; returns null if `cwd` is not a git repository).
 */
export async function detectGitContext(cwd) {
  if (!cwd || !existsSync(cwd)) return null
  try {
    const root = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim()
    if (!root) return null
    const repoName = basename(root)
    let remoteUrl = null
    try {
      remoteUrl = (await runGit(root, ['remote', 'get-url', 'origin'])).trim() || null
    } catch {
      // no origin remote
    }
    let branch = null
    try {
      branch = (await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || null
    } catch {
      // unborn HEAD
    }
    return { root, repoName, remoteUrl, githubRepo: parseGithubRepo(remoteUrl), branch }
  } catch {
    return null
  }
}

/**
 * Produces a unified git diff of local tracked uncommitted changes against HEAD.
 */
export async function exportLocalPatch(cwd) {
  const ctx = await detectGitContext(cwd)
  if (!ctx) return { error: `Not a git repository: ${cwd || '(none)'}` }
  try {
    const diff = await runGit(ctx.root, ['diff', 'HEAD', '--binary'])
    const stat = (await runGit(ctx.root, ['diff', 'HEAD', '--stat'])).trim()
    return { ctx, diff, stat }
  } catch (err) {
    return { error: err?.message || String(err) }
  }
}

/**
 * Saves a patch returned from the sandbox into a local temp file and optionally applies it to `cwd`.
 */
export async function handlePulledPatch(cwd, sandboxId, patchText, { apply = false } = {}) {
  const patchPath = join(tmpdir(), `boat-${sandboxId}-${Date.now()}.patch`)
  writeFileSync(patchPath, patchText, 'utf8')
  if (!apply) {
    return { patchPath, applied: false }
  }
  const ctx = await detectGitContext(cwd)
  if (!ctx) {
    return { patchPath, applied: false, error: `Local cwd is not a git repo (${cwd || 'unset'}). Patch saved at ${patchPath}.` }
  }
  try {
    await runGit(ctx.root, ['apply', '--check', patchPath])
    await runGit(ctx.root, ['apply', patchPath])
    return { patchPath, applied: true, root: ctx.root }
  } catch (err) {
    return {
      patchPath,
      applied: false,
      error: `git apply failed (${err?.stderr?.trim() || err?.message || err}). Patch saved at ${patchPath}.`,
    }
  }
}
