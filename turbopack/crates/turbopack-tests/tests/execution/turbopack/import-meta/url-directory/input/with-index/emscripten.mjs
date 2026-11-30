var _scriptName = import.meta.url

export const dotFromVar = new URL('.', _scriptName)
export const assetFromVar = new URL('./asset.txt', _scriptName)
export const hiddenFile = new URL('./.hidden', import.meta.url)
export const doubleDotFile = new URL('./foo..bar', import.meta.url)

export const directDot = new URL('.', import.meta.url)
export const directDotSlash = new URL('./', import.meta.url)
export const directParent = new URL('..', import.meta.url)
export const directParentSlash = new URL('../', import.meta.url)
export const directSubdir = new URL('./sub/', import.meta.url)
export const directSubdirDot = new URL('./sub/.', import.meta.url)
export const directSubdirParent = new URL('./sub/..', import.meta.url)
export const bareSubdir = new URL('sub/', import.meta.url)
export const rootDir = new URL('/', import.meta.url)
export const dotQuery = new URL('.?foo=1', import.meta.url)
export const dotSlashHash = new URL('./#bar', import.meta.url)
export const externalDirUrl = new URL(
  'https://example.com/dir/',
  import.meta.url
)

export function mixedAlternative(cond) {
  let target = '.'
  if (cond) {
    target = './asset.txt'
  }
  return new URL(target, import.meta.url)
}

export function directoryAlternatives(cond) {
  let target = '.'
  if (cond) {
    target = './sub/'
  }
  return new URL(target, import.meta.url)
}

export function directoryTernary(cond) {
  return new URL(cond ? '.' : './sub/', import.meta.url)
}

export function nestedDirectoryTernary(cond, other) {
  let target = cond ? '.' : './sub/'
  if (other) {
    target = '../'
  }
  return new URL(target, import.meta.url)
}

export function mixedTernary(cond) {
  return new URL(cond ? '.' : './asset.txt', import.meta.url)
}
