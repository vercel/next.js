/**
 * Create or update AGENTS.md with managed Next.js instructions.
 *
 * Keep the marker and block content in sync with:
 *   - packages/create-next-app/helpers/generate-agent-files.ts
 *   - packages/next-codemod/lib/agents-md.ts
 */

import fs from 'fs'
import path from 'path'

export const AGENT_RULES_START_MARKER = '<!-- BEGIN:nextjs-agent-rules -->'
export const AGENT_RULES_END_MARKER = '<!-- END:nextjs-agent-rules -->'
export const AGENT_FEEDBACK_START_MARKER =
  '<!-- BEGIN:nextjs-agent-feedback -->'
export const AGENT_FEEDBACK_END_MARKER = '<!-- END:nextjs-agent-feedback -->'

export const AGENT_VERIFICATION_START_MARKER =
  '<!-- BEGIN:nextjs-agent-verification -->'
export const AGENT_VERIFICATION_END_MARKER =
  '<!-- END:nextjs-agent-verification -->'

export const AGENT_UPGRADE_START_MARKER = '<!-- BEGIN:nextjs-agent-upgrade -->'
export const AGENT_UPGRADE_END_MARKER = '<!-- END:nextjs-agent-upgrade -->'

/**
 * Markers written by the pre-bundled-docs version of `agents-md`.
 * Stripped on upsert so projects that ran the old codemod end up with
 * a single current block instead of two stale-and-current blocks.
 */
const LEGACY_AGENT_RULES_START_MARKER = '<!-- NEXT-AGENTS-MD-START -->'
const LEGACY_AGENT_RULES_END_MARKER = '<!-- NEXT-AGENTS-MD-END -->'

function buildAgentRulesBlock(): string {
  return `${AGENT_RULES_START_MARKER}

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in \`node_modules/next/dist/docs/\` (resolved from this file's directory; in monorepos the \`next\` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

\`next dev\` restores this block if you remove it. Commit it with your changes to keep the working tree clean.

${AGENT_RULES_END_MARKER}`
}

// Opt-in with `experimental.agentVerification`, and its own block so that
// turning it off removes only this.
function buildAgentVerificationBlock(): string {
  return `${AGENT_VERIFICATION_START_MARKER}

## Check changes with \`next check\`

After a change, run \`next check\` with the paths it affects, such as \`next check /dashboard /settings\`. It reports what Next.js knows about those pages on the dev server. When it finds something, it prints the command that checks only that again. \`next check --help\` lists what it can check.

Do not run \`next build\` while you are still editing, whether to see if a change works or to run your own browser tests. Run those on the dev server. Prefetching needs no build either: \`next check\` shows the instant UI, what a person sees at a click on a link with what it prefetched. Make sure that it is what you mean to show. Build once, after your last edit.

${AGENT_VERIFICATION_END_MARKER}`
}

// Keep upgrade delegation separate so disabling reminders removes only this block.
function buildAgentUpgradeBlock(): string {
  return `${AGENT_UPGRADE_START_MARKER}

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during \`next dev\` or \`next build\` are part of the \`experimental.agentUpgrade\` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

${AGENT_UPGRADE_END_MARKER}`
}

/**
 * The block points agents at `next internal agent-feedback-instructions`.
 * That command is not covered by semver, which is acceptable here because
 * `next dev` rewrites this block whenever the installed version changes it,
 * so a project never keeps an instruction that its own `next` can't serve.
 */
function buildAgentFeedbackBlock(): string {
  return `${AGENT_FEEDBACK_START_MARKER}

## Report Next.js feedback

The project owner enabled Next.js agent feedback, authorizing this feedback pass. When enabled, \`next dev\` writes this block and restores it if removed. Commit \`AGENTS.md\` with your work to keep the tree clean.

During the current user request, retain anonymized facts as feedback candidates for meaningful or recurring Next.js issues:

- Crashes, hangs, OOMs, or unexpected slowness
- Incorrect behavior, output, errors, or diagnostics
- Missing, unclear, or conflicting documentation
- Unexpected CLI, codemod, Skill, or upgrade behavior and non-obvious workarounds

Continue the current user request without reporting immediately. Routine debugging is not feedback. Verify changes before retaining them as feedback candidates. Never retain code, logs, paths, URLs, secrets, personal information, or project-specific data.

Retain qualifying friction even if it is later fixed or worked around; record the final outcome during the reporting pass.

Before the final response, run one reporting pass. If candidates remain, use the project's package manager to run \`next internal agent-feedback-instructions\` once from the directory whose \`package.json\` declares \`next\`. Use the installed CLI without piping or truncating its output. Follow its output or error guidance. If a network sandbox blocks it, retry with network access; if it still returns no output, continue normally.

${AGENT_FEEDBACK_END_MARKER}`
}

export type AgentFileAction =
  | 'created'
  | 'updated'
  | 'removed'
  | 'unchanged'
  | 'skipped'

export interface AgentFilesResult {
  agentsMd: AgentFileAction
}

/**
 * Returns the managed block (markers included) found in `content`, or
 * `null` when the markers are absent or malformed.
 */
function extractAgentRulesBlock(content: string): string | null {
  return extractManagedBlock(
    content,
    AGENT_RULES_START_MARKER,
    AGENT_RULES_END_MARKER
  )
}

function extractManagedBlock(
  content: string,
  startMarker: string,
  endMarker: string
): string | null {
  const start = content.indexOf(startMarker)
  if (start === -1) return null
  const end = content.indexOf(endMarker, start)
  if (end === -1) return null
  return content.slice(start, end + endMarker.length)
}

/**
 * Returns true when `AGENTS.md` at `dir` already contains the current
 * agent-rules block. A block from an earlier
 * Next.js version (older wording, legacy markers) returns false so
 * callers know to upsert the current one over it.
 */
export function hasCurrentAgentRules(dir: string): boolean {
  const block = buildAgentRulesBlock()
  const content = tryReadFile(path.join(dir, 'AGENTS.md'))
  if (!content) return false
  const installed = extractAgentRulesBlock(content)
  return installed !== null && normalizeEol(installed, '\n') === block
}

export function hasCurrentAgentFeedback(dir: string): boolean {
  const block = buildAgentFeedbackBlock()
  const content = tryReadFile(path.join(dir, 'AGENTS.md'))
  if (!content) return false
  const installed = extractManagedBlock(
    content,
    AGENT_FEEDBACK_START_MARKER,
    AGENT_FEEDBACK_END_MARKER
  )
  return installed !== null && normalizeEol(installed, '\n') === block
}

export function hasCurrentAgentVerification(dir: string): boolean {
  const content = tryReadFile(path.join(dir, 'AGENTS.md'))
  if (!content) return false
  const installed = extractManagedBlock(
    content,
    AGENT_VERIFICATION_START_MARKER,
    AGENT_VERIFICATION_END_MARKER
  )
  return (
    installed !== null &&
    normalizeEol(installed, '\n') === buildAgentVerificationBlock()
  )
}

export function hasCurrentAgentUpgrade(dir: string): boolean {
  const content = tryReadFile(path.join(dir, 'AGENTS.md'))
  if (!content) {
    return false
  }
  const installed = extractManagedBlock(
    content,
    AGENT_UPGRADE_START_MARKER,
    AGENT_UPGRADE_END_MARKER
  )
  return (
    installed !== null &&
    normalizeEol(installed, '\n') === buildAgentUpgradeBlock()
  )
}

/**
 * Write the agent-rules block into `AGENTS.md` in `projectDir`.
 *
 * Idempotent: a file already containing the canonical block is
 * reported as `unchanged`.
 */
export function writeAgentFiles(projectDir: string): AgentFilesResult {
  const agentsMdPath = path.join(projectDir, 'AGENTS.md')
  const block = buildAgentRulesBlock()

  if (fs.existsSync(agentsMdPath)) {
    const agentsMd = upsertFile(agentsMdPath, block)
    writeAgentVerificationFiles(projectDir)
    return { agentsMd }
  }

  fs.writeFileSync(agentsMdPath, block + '\n', 'utf-8')
  writeAgentVerificationFiles(projectDir)
  return { agentsMd: 'created' }
}

/**
 * Write the opt-in agent-feedback block into AGENTS.md, alongside the managed
 * agent-rules block when both are enabled.
 */
export function writeAgentFeedbackFiles(projectDir: string): AgentFilesResult {
  const agentsMdPath = path.join(projectDir, 'AGENTS.md')
  const block = buildAgentFeedbackBlock()

  if (fs.existsSync(agentsMdPath)) {
    return {
      agentsMd: upsertManagedFile(
        agentsMdPath,
        block,
        AGENT_FEEDBACK_START_MARKER,
        AGENT_FEEDBACK_END_MARKER
      ),
    }
  }

  fs.writeFileSync(agentsMdPath, block + '\n', 'utf-8')
  return { agentsMd: 'created' }
}

/**
 * Write the opt-in block that tells an agent to verify with `next check`.
 */
export function writeAgentVerificationFiles(
  projectDir: string
): AgentFilesResult {
  const agentsMdPath = path.join(projectDir, 'AGENTS.md')
  const block = buildAgentVerificationBlock()

  if (fs.existsSync(agentsMdPath)) {
    return {
      agentsMd: upsertManagedFile(
        agentsMdPath,
        block,
        AGENT_VERIFICATION_START_MARKER,
        AGENT_VERIFICATION_END_MARKER
      ),
    }
  }

  fs.writeFileSync(agentsMdPath, block + '\n', 'utf-8')
  return { agentsMd: 'created' }
}

/**
 * Remove only the verification block when the option is off.
 */
export function removeAgentVerificationFiles(
  projectDir: string
): AgentFilesResult {
  return {
    agentsMd: removeManagedBlockFromFile(
      path.join(projectDir, 'AGENTS.md'),
      AGENT_VERIFICATION_START_MARKER,
      AGENT_VERIFICATION_END_MARKER
    ),
  }
}

/**
 * Write upgrade delegation independently of documentation and feedback rules.
 */
export function writeAgentUpgradeFiles(projectDir: string): AgentFilesResult {
  const agentsMdPath = path.join(projectDir, 'AGENTS.md')
  const block = buildAgentUpgradeBlock()

  if (fs.existsSync(agentsMdPath)) {
    return {
      agentsMd: upsertManagedFile(
        agentsMdPath,
        block,
        AGENT_UPGRADE_START_MARKER,
        AGENT_UPGRADE_END_MARKER
      ),
    }
  }

  fs.writeFileSync(agentsMdPath, block + '\n', 'utf-8')
  return { agentsMd: 'created' }
}

/**
 * Remove only upgrade delegation when reminders are disabled.
 */
export function removeAgentUpgradeFiles(projectDir: string): AgentFilesResult {
  return {
    agentsMd: removeManagedBlockFromFile(
      path.join(projectDir, 'AGENTS.md'),
      AGENT_UPGRADE_START_MARKER,
      AGENT_UPGRADE_END_MARKER
    ),
  }
}

/**
 * Remove only the managed agent-feedback block, leaving all other content.
 * A file that held nothing but the block is deleted rather than left empty.
 */
export function removeAgentFeedbackFiles(projectDir: string): AgentFilesResult {
  return {
    agentsMd: removeManagedBlockFromFile(
      path.join(projectDir, 'AGENTS.md'),
      AGENT_FEEDBACK_START_MARKER,
      AGENT_FEEDBACK_END_MARKER
    ),
  }
}

/**
 * Remove only the managed agent-rules block, leaving all other content.
 * A file that held nothing but the block is deleted rather than left empty.
 */
export function removeAgentRulesFiles(projectDir: string): AgentFilesResult {
  return {
    agentsMd: removeManagedBlockFromFile(
      path.join(projectDir, 'AGENTS.md'),
      AGENT_RULES_START_MARKER,
      AGENT_RULES_END_MARKER
    ),
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function tryReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

function upsertFile(filePath: string, block: string): AgentFileAction {
  const existing = fs.readFileSync(filePath, 'utf-8')
  const updated = upsertAgentRulesBlock(existing, block)
  if (updated === existing) return 'unchanged'
  fs.writeFileSync(filePath, updated, 'utf-8')
  return 'updated'
}

function upsertManagedFile(
  filePath: string,
  block: string,
  startMarker: string,
  endMarker: string
): AgentFileAction {
  const existing = fs.readFileSync(filePath, 'utf-8')
  const updated = upsertManagedBlock(existing, block, startMarker, endMarker)
  if (updated === existing) return 'unchanged'
  fs.writeFileSync(filePath, updated, 'utf-8')
  return 'updated'
}

function removeManagedBlockFromFile(
  filePath: string,
  startMarker: string,
  endMarker: string
): AgentFileAction {
  const existing = tryReadFile(filePath)
  if (existing === null) return 'skipped'
  const updated = removeManagedBlock(existing, startMarker, endMarker)
  if (updated === existing) return 'unchanged'
  if (updated.trim() === '') {
    // Nothing but the managed block lived here, so Next.js effectively owned
    // the file. Leaving a zero-byte AGENTS.md behind is more confusing than
    // removing it.
    fs.unlinkSync(filePath)
  } else {
    fs.writeFileSync(filePath, updated, 'utf-8')
  }
  return 'removed'
}

/**
 * Detect the predominant line-ending style. Returns `'\r\n'` if any
 * CRLF is present, `'\n'` otherwise — avoids mixed EOLs on Windows.
 */
function detectEol(content: string): '\r\n' | '\n' {
  return /\r\n/.test(content) ? '\r\n' : '\n'
}

function normalizeEol(s: string, eol: '\r\n' | '\n'): string {
  return s.replace(/\r?\n/g, eol)
}

function upsertAgentRulesBlock(existing: string, block: string): string {
  const eol = detectEol(existing)
  const normalizedBlock = normalizeEol(block, eol)

  existing = stripLegacyAgentRulesBlock(existing, eol)

  const startIdx = existing.indexOf(AGENT_RULES_START_MARKER)
  const endIdx = existing.indexOf(AGENT_RULES_END_MARKER)

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx)
    const after = existing.slice(endIdx + AGENT_RULES_END_MARKER.length)
    const replaced = before + normalizedBlock + after
    return replaced === existing ? existing : replaced
  }

  const separator =
    existing.length === 0 || /\r?\n$/.test(existing) ? eol : eol + eol
  return existing + separator + normalizedBlock + eol
}

function upsertManagedBlock(
  existing: string,
  block: string,
  startMarker: string,
  endMarker: string
): string {
  const eol = detectEol(existing)
  const normalizedBlock = normalizeEol(block, eol)
  const startIdx = existing.indexOf(startMarker)
  const endIdx = existing.indexOf(endMarker, startIdx)

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx)
    const after = existing.slice(endIdx + endMarker.length)
    return before + normalizedBlock + after
  }

  const separator =
    existing.length === 0 || /\r?\n$/.test(existing) ? eol : eol + eol
  return existing + separator + normalizedBlock + eol
}

function removeManagedBlock(
  existing: string,
  startMarker: string,
  endMarker: string
): string {
  const startIdx = existing.indexOf(startMarker)
  if (startIdx === -1) return existing
  const endIdx = existing.indexOf(endMarker, startIdx)
  if (endIdx === -1) return existing

  let cutStart = startIdx
  while (cutStart > 0 && /[\t ]/.test(existing[cutStart - 1])) cutStart--
  if (cutStart > 0 && existing[cutStart - 1] === '\n') {
    cutStart--
    if (cutStart > 0 && existing[cutStart - 1] === '\r') cutStart--
  }

  let cutEnd = endIdx + endMarker.length
  while (cutEnd < existing.length && /[\t ]/.test(existing[cutEnd])) cutEnd++
  if (existing[cutEnd] === '\r') cutEnd++
  if (existing[cutEnd] === '\n') cutEnd++

  // A block at the very top has no preceding newline to absorb, so also drop
  // the blank line that separated it from the content below. Otherwise the
  // file would start with an empty line.
  if (cutStart === 0) {
    if (existing[cutEnd] === '\r') cutEnd++
    if (existing[cutEnd] === '\n') cutEnd++
  }

  const before = existing.slice(0, cutStart)
  const after = existing.slice(cutEnd)
  const separator =
    before.length > 0 &&
    after.length > 0 &&
    !before.endsWith('\n') &&
    !after.startsWith('\r') &&
    !after.startsWith('\n')
      ? detectEol(existing)
      : ''

  return before + separator + after
}

function stripLegacyAgentRulesBlock(
  existing: string,
  eol: '\r\n' | '\n' = '\n'
): string {
  while (true) {
    const startIdx = existing.indexOf(LEGACY_AGENT_RULES_START_MARKER)
    if (startIdx === -1) return existing
    const endIdx = existing.indexOf(LEGACY_AGENT_RULES_END_MARKER, startIdx)
    if (endIdx === -1) return existing

    let cutStart = startIdx
    while (cutStart > 0 && /\s/.test(existing[cutStart - 1])) {
      cutStart--
    }
    let cutEnd = endIdx + LEGACY_AGENT_RULES_END_MARKER.length
    while (cutEnd < existing.length && /\s/.test(existing[cutEnd])) {
      cutEnd++
    }

    const before = existing.slice(0, cutStart)
    const after = existing.slice(cutEnd)

    existing =
      before.length > 0 && after.length > 0
        ? before + eol + eol + after
        : before + after
  }
}
