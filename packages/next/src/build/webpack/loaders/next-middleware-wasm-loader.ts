import type { webpack } from 'next/dist/compiled/webpack/webpack'
import { getModuleBuildInfo } from './get-module-build-info'
import crypto from 'crypto'

function sha1(source: string | Buffer) {
  return crypto.createHash('sha1').update(source).digest('hex')
}

export default function MiddlewareWasmLoader(
  this: webpack.LoaderContext<{}>,
  source: Buffer
) {
  const name = `wasm_${sha1(source)}`
  const filePath = `edge-chunks/${name}.wasm`
  const buildInfo = getModuleBuildInfo(this._module!)
  buildInfo.nextWasmMiddlewareBinding = { filePath: `server/${filePath}`, name }
  this.emitFile(`/${filePath}`, source)
  return `module.exports = ${name};`
}

export const raw = true
