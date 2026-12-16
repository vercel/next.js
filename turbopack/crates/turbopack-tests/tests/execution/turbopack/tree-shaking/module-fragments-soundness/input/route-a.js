import {
  snapDirect,
  snapPureArg,
  typeofBeforeInit,
  pureTypeofSnap,
  snapMutObj,
  snapMutArr,
  snapClosedObj,
  snapAliasObj,
  triggerSelfMut,
  bumpParen,
  callLiveVariants,
  loadDynA,
  getHoistedA,
  pureA,
  'a,b' as ab,
  'c' as c,
} from './lib'
import { a, inspectExportsInfo } from './exports-info-lib'

export async function runA() {
  const dyn = await loadDynA()
  return {
    snapDirect,
    snapPureArg,
    typeofBeforeInit,
    pureTypeofSnap,
    snapMutObj,
    snapMutArr,
    snapClosedObj,
    snapAliasObj,
    selfMutTag: triggerSelfMut(),
    pluginLoadedBeforeB: globalThis.__sound_plugin_loaded || 0,
    strExports: [ab, c],
    parenAfterBump: bumpParen(),
    liveBefore: callLiveVariants(),
    dyn: dyn.dynVal,
    hoisted: getHoistedA(),
    pure: pureA(),
    info: inspectExportsInfo(),
    a,
  }
}
