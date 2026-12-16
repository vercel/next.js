import {
  readParen,
  readSelfMutTag,
  loadPluginB,
  swapLiveFn,
  callLiveVariants,
  loadDynB,
  getHoistedB,
  pureB,
  'a' as aStr,
  'b,c' as bcStr,
} from './lib'
import { b, inspectExportsInfo } from './exports-info-lib'

export async function runB() {
  swapLiveFn()
  const dyn = await loadDynB()
  return {
    parenRead: readParen(),
    selfMutTag: readSelfMutTag(),
    pluginLoadedAfterB: loadPluginB(),
    strExports: [aStr, bcStr],
    liveAfter: callLiveVariants(),
    dyn: dyn.dynVal,
    hoisted: getHoistedB(),
    pure: pureB(),
    info: inspectExportsInfo(),
    b,
  }
}
