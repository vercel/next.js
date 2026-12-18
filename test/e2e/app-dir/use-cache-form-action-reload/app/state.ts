import fs from 'node:fs'
import path from 'node:path'

export type ActionState = {
  executionCount: number
  result: string
  entries: Array<[string, string]>
}

const DEFAULT_STATE: ActionState = {
  executionCount: 0,
  result: 'not called',
  entries: [],
}

function getStateFile(kind: 'inline' | 'file') {
  return path.join(process.cwd(), '.tmp', `${kind}-state.json`)
}

export function readState(kind: 'inline' | 'file'): ActionState {
  const file = getStateFile(kind)
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ActionState
  } catch {
    return { ...DEFAULT_STATE, entries: [] }
  }
}

export function writeState(kind: 'inline' | 'file', state: ActionState) {
  const file = getStateFile(kind)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(state))
}

export function resetState(kind: 'inline' | 'file') {
  writeState(kind, { ...DEFAULT_STATE, entries: [] })
}
