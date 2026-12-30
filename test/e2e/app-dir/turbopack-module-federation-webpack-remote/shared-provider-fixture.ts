type Fixture = {
  patchFile(path: string, content: string): Promise<unknown>
}

// Install the packages used by the common Turbopack host's federation config.
export async function writeHostSharePackages(next: Fixture) {
  for (const [name, version, filename, source] of [
    [
      'shared-value',
      '1.2.0',
      'index.js',
      `exports.value = 'Turbopack host sharing'
       exports.default = 'an own property, not the CommonJS default import'
       exports.self = () => module.exports`,
    ],
    [
      'federation-shared-class',
      '1.0.0',
      'index.cjs',
      `module.exports = class SharedClass {
         message = 'class from Turbopack host sharing'
         static self() { return module.exports }
       }`,
    ],
    [
      'federation-shared-marked',
      '1.0.0',
      'index.cjs',
      `Object.defineProperty(exports, '__esModule', { value: true })
       exports.default = 'marked CommonJS'
       exports.self = () => module.exports`,
    ],
    [
      'federation-shared-esm',
      '1.0.0',
      'index.mjs',
      `export let value = await Promise.resolve('before')
       export function update() { value = 'after' }
       export function reset() { value = 'before' }
       export default 'live ESM'`,
    ],
  ]) {
    await next.patchFile(
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, version, main: filename })
    )
    await next.patchFile(`node_modules/${name}/${filename}`, source)
  }
}
