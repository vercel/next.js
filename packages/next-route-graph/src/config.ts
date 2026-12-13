import fs from 'node:fs'
import path from 'node:path'
import type { Settings, Setting } from './analysis'

type Config = { rules: Settings; plugins: Set<string> }

export function readConfig(dir: string): Config {
  const seen = new Set<string>()
  const empty = (): Config => ({ rules: {}, plugins: new Set() })

  function read(file: string): Config {
    const real = fs.realpathSync(file)
    if (seen.has(real))
      throw new Error('Circular graph configuration at ' + file)
    seen.add(real)
    const raw = JSON.parse(fs.readFileSync(real, 'utf8'))
    const config: Config = raw.extends
      ? read(path.resolve(path.dirname(real), raw.extends))
      : empty()
    for (const name of raw.plugins ?? []) {
      if (typeof name !== 'string')
        throw new Error('Invalid graph plugin in ' + file)
      config.plugins.add(name.split('@')[0])
    }
    for (const [id, value] of Object.entries(raw.rules ?? {})) {
      const current = config.rules[id]
      const before =
        typeof current === 'string' ? { severity: current } : current
      const update = typeof value === 'string' ? { severity: value } : value
      if (
        !update ||
        typeof update !== 'object' ||
        Array.isArray(update) ||
        ('severity' in update &&
          !['warn', 'off', 'error'].includes(String(update.severity)))
      ) {
        throw new Error('Invalid graph rule setting for ' + id + ' in ' + file)
      }
      config.rules[id] = { ...before, ...update } as Setting
    }
    return config
  }

  for (const name of [
    'next-route-graph.config.json',
    'turbograph.config.json',
  ]) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) return read(file)
  }
  return empty()
}
