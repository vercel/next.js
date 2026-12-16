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
import { snapExt } from './ext-snap-lib'
import { pureForwardB } from './pure-forward-lib'
import { protoInst } from './pure-proto-lib'
import { snapClosure } from './attached-closure-lib'
import { getMetaB } from './meta-lib'
import { featB } from './ns-lib'
import { targetOnlyB } from './scc-target'
import { noSplitCommentB } from './no-split-comment-lib'
import { noSplitDirectiveB } from './no-split-directive-lib'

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
    snapExt,
    pureForwardB,
    protoInstTagAtCtor: protoInst.tagAtCtor,
    snapClosure,
    metaB: getMetaB(),
    featB: featB(),
    targetOnlyB: targetOnlyB(),
    noSplitCommentB: noSplitCommentB(),
    noSplitDirectiveB: noSplitDirectiveB(),
  }
}
