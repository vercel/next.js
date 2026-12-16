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
import { setExtVal } from './ext-state'
import { extOnlyA } from './ext-snap-lib'
import { forwardOnlyA, laterB } from './pure-forward-lib'
import { protoOnlyA, ProtoClass } from './pure-proto-lib'
import { closureOnlyA, getObj } from './attached-closure-lib'
import { getMetaA } from './meta-lib'
import { featA } from './ns-lib'
import { targetOnlyA } from './scc-target'
import { noSplitCommentA } from './no-split-comment-lib'
import { noSplitDirectiveA } from './no-split-directive-lib'

export async function runA() {
  // Mutate extVal AFTER ext-snap-lib was evaluated on route-a and BEFORE route-b loads snapExt.
  setExtVal('mutated')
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
    extOnlyA: extOnlyA(),
    forwardOnlyA: forwardOnlyA(),
    laterB,
    protoOnlyA: protoOnlyA(),
    protoTagAfterInit: ProtoClass.prototype.tag,
    closureOnlyA: closureOnlyA(),
    objK: getObj().k,
    metaA: getMetaA(),
    featA: featA(),
    targetOnlyA: targetOnlyA(),
    noSplitCommentA: noSplitCommentA(),
    noSplitDirectiveA: noSplitDirectiveA(),
  }
}
