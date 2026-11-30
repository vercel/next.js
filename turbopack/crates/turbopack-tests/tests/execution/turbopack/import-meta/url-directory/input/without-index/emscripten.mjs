var _scriptName = import.meta.url

export let scriptDirectory = ''
try {
  scriptDirectory = new URL('.', _scriptName).href
} catch {}

export const bareDot = new URL('.', _scriptName)

export function dynamicSubdir(name) {
  return new URL(`./${name}/`, _scriptName)
}
