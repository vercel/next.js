import fs from 'fs'
import os from 'os'
import path from 'path'
import { writeAgentFiles } from 'next/dist/server/lib/generate-agent-files'

export const AGENT_RULES_MARKER = '<!-- BEGIN:nextjs-agent-rules -->'
export const AGENT_FEEDBACK_MARKER = '<!-- BEGIN:nextjs-agent-feedback -->'
export const AGENT_VERIFICATION_MARKER =
  '<!-- BEGIN:nextjs-agent-verification -->'
export const AGENT_UPGRADE_MARKER = '<!-- BEGIN:nextjs-agent-upgrade -->'

/** Clears every variable `@vercel/detect-agent` inspects so no agent is detected. */
export const NO_AGENT_ENV = {
  AI_AGENT: '',
  CURSOR_TRACE_ID: '',
  CURSOR_AGENT: '',
  GEMINI_CLI: '',
  CODEX_SANDBOX: '',
  CODEX_CI: '',
  CODEX_THREAD_ID: '',
  ANTIGRAVITY_AGENT: '',
  AUGMENT_AGENT: '',
  OPENCODE_CLIENT: '',
  CLAUDECODE: '',
  CLAUDE_CODE: '',
  REPL_ID: '',
  COPILOT_MODEL: '',
  COPILOT_ALLOW_ALL: '',
  COPILOT_GITHUB_TOKEN: '',
}

export const NON_CI_ENV = {
  CI: '',
  CONTINUOUS_INTEGRATION: '',
  BUILD_NUMBER: '',
  RUN_ID: '',
  GITHUB_ACTIONS: '',
  NOW_BUILDER: '',
  STACK: '',
  NEXT_TELEMETRY_DISABLED: '',
}

/**
 * The canonical block as the version under test generates it,
 * obtained by running the real generator into a temp dir — the test
 * never hardcodes the wording.
 */
export function currentAgentRulesBlock(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rules-'))
  writeAgentFiles(dir)
  return fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8').trimEnd()
}

/** A feedback block from an older version, used to check refresh and removal. */
export function staleAgentFeedbackBlock(): string {
  return `${AGENT_FEEDBACK_MARKER}
stale feedback instructions
<!-- END:nextjs-agent-feedback -->`
}
