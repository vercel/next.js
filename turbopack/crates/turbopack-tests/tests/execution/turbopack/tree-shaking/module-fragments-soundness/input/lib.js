globalThis.__sound_log = globalThis.__sound_log || []

function id(v) {
  return v
}

// 1. Mutated local snapshot (direct read + PURE call arg)
let x = 1
export const snapDirect = x
export const snapPureArg = /*#__PURE__*/ id(x)
x = 2

// 2. typeof on global set during init
export const typeofBeforeInit = typeof __mf_sound_late_global
globalThis.__mf_sound_late_global = 42

// 3. Parenthesized assignment target `(p) = ...` and destructuring `[(p)] = ...`
let p = 10
export function bumpParen() {
  p = 20
  ;[p] = [30]
  return p
}
export function readParen() {
  return p
}

// 4. Static class setter with property assignment must stay in init (both exported & local decl)
export class SetterClass {
  static set prop(v) {
    globalThis.__sound_log.push('static-setter:' + v)
  }
}
SetterClass.prop = 'ok'

class LocalSetterClass {
  static set prop(v) {
    globalThis.__sound_log.push('local-static-setter:' + v)
  }
}
LocalSetterClass.prop = 'local-ok'
export { LocalSetterClass }

// 4b. `/*#__PURE__*/` local callee reading `typeof __lateGlobal2` must stay in init
function checkLateTypeof() {
  return typeof __mf_sound_late_global_2
}
export const pureTypeofSnap = /*#__PURE__*/ checkLateTypeof()
globalThis.__mf_sound_late_global_2 = 123

// 4c. `/*#__PURE__*/` cloning a local object, array, closure-captured object, and alias before mutations
function cloneCount(o) {
  return o.count
}
const mutObj = { count: 1 }
export const snapMutObj = /*#__PURE__*/ cloneCount(mutObj)
mutObj.count = 2

function copyArr(a) {
  return a.slice()
}
const mutArr = [1, 2, 3]
export const snapMutArr = /*#__PURE__*/ copyArr(mutArr)
mutArr.push(4)

export const closedObj = { k: 1 }
function getClosedK() {
  return closedObj.k
}
export const snapClosedObj = /*#__PURE__*/ getClosedK()
closedObj.k = 2

function readK(o) {
  return o.k
}
const aliasTarget = { k: 10 }
const aliasRef = aliasTarget
export const snapAliasObj = /*#__PURE__*/ readK(aliasRef)
aliasTarget.k = 20

// 4d. Non-static class field mutating the class binding itself
let SelfMutClass = class {
  f = (SelfMutClass = class {
    static tag = 'replaced'
  })
}
export function triggerSelfMut() {
  new SelfMutClass()
  return SelfMutClass.tag
}
export function readSelfMutTag() {
  return SelfMutClass.tag
}

// 4e. Localized bare require() inside export B must NOT hijack into init when only route-a runs
export function loadPluginB() {
  require('./plugin-b')
  return globalThis.__sound_plugin_loaded
}

// 4f. ES2022 string export names with commas must not collide in part_key / AssetIdent
const str1 = 'STR_AB'
const str2 = 'STR_C'
const str3 = 'STR_A'
const str4 = 'STR_BC'
export { str1 as 'a,b', str2 as 'c', str3 as 'a', str4 as 'b,c' }

// 5. Live mutable function binding called via fn?.(), fn`...`, (fn)() -> `this` must be undefined
let liveFn = function (arg) {
  return { thisType: typeof this, arg: Array.isArray(arg) ? arg[0] : arg }
}
export function swapLiveFn() {
  liveFn = function (arg) {
    return {
      thisType: typeof this,
      arg: 'swapped:' + (Array.isArray(arg) ? arg[0] : arg),
    }
  }
}
export function callLiveVariants() {
  return [liveFn?.('opt'), liveFn`tpl`, liveFn('paren')]
}

// 6. Multi-declarator VarDecl with dynamic import() split across parts
export const loadDynA = () => import('./dyn-a'),
  loadDynB = () => import('./dyn-b')

// 7. Block-scoped function + getter var alongside hoisted var in an if block
if (globalThis.__sound_log) {
  var hoistedFromIf = 'HOISTED_OK'
  function blockScopedFn() {
    return 'block'
  }
  const objWithGetter = {
    get g() {
      var getterLocal = 99
      return getterLocal
    },
  }
  globalThis.__sound_log.push(blockScopedFn() + ':' + objWithGetter.g)
}
export function getHoistedA() {
  return hoistedFromIf + ':A'
}
export function getHoistedB() {
  return hoistedFromIf + ':B'
}

// 8. Independent pure exports so the module genuinely splits across route-a and route-b
export function pureA() {
  return 'PURE_A_MARKER'
}
export function pureB() {
  return 'PURE_B_MARKER'
}
