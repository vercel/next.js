// Compacts vendored react-dom production browser builds (react-dom-client.production.js
// and react-dom.production.js) for Next.js's evergreen browser baseline while preserving
// all public React APIs, Cache Components <Activity> behavior, and React DevTools fiber fields.

const acorn = require('acorn')

// Minimal recursive AST walker
function walk(node, visitor, parent = null, key = null) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], visitor, parent, key)
    return
  }
  if (typeof node.type !== 'string') return
  if (visitor(node, parent, key) === false) return
  for (const k of Object.keys(node)) {
    if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    const v = node[k]
    if (v && typeof v === 'object') walk(v, visitor, node, k)
  }
}

function applyEdits(src, edits) {
  if (!edits.length) return src
  // Sort by start desc; drop any edit overlapping an outer/earlier chosen edit.
  // Actually: prefer outer edits or inner edits? Sort by start asc, end desc (outer first) or apply non-overlapping!
  // Let's keep non-overlapping inner-first? No, if an outer edit replaces a whole function header, inner edits inside its body are fine!
  // Simply verify edits have NO overlapping ranges!
  edits.sort((a, b) => a.start - b.start || a.end - b.end)
  const filtered = []
  let lastEnd = -1
  for (const e of edits) {
    if (e.start < lastEnd) continue
    filtered.push(e)
    lastEnd = e.end
  }
  let out = '',
    pos = 0
  for (const e of filtered) {
    out += src.slice(pos, e.start) + e.text
    pos = e.end
  }
  out += src.slice(pos)
  return out
}

function usesThisOrArgs(fnNode) {
  let found = false
  walk(fnNode.body, (n) => {
    if (found) return false
    if (n.type === 'ThisExpression' || n.type === 'MetaProperty') {
      found = true
      return false
    }
    if (n.type === 'Identifier' && n.name === 'arguments') {
      found = true
      return false
    }
    // Don't descend into nested regular functions for `this`/`arguments`, DO descend into arrows
    if (n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration')
      return false
  })
  return found
}

// Track boolean contexts recursively through && / || inside boolean tests or ExpressionStatements
function collectBooleanNodes(ast) {
  const boolSet = new Set()
  function markBool(n) {
    if (!n) return
    boolSet.add(n)
    if (n.type === 'LogicalExpression') {
      markBool(n.left)
      markBool(n.right)
    } else if (n.type === 'UnaryExpression' && n.operator === '!') {
      markBool(n.argument)
    }
  }
  walk(ast, (n) => {
    if (
      n.type === 'IfStatement' ||
      n.type === 'ConditionalExpression' ||
      n.type === 'WhileStatement' ||
      n.type === 'DoWhileStatement' ||
      n.type === 'ForStatement'
    ) {
      markBool(n.test)
    } else if (n.type === 'UnaryExpression' && n.operator === '!') {
      markBool(n.argument)
    } else if (
      n.type === 'LogicalExpression' &&
      (n.operator === '&&' || n.operator === '||')
    ) {
      // Left operand of && or || is ALWAYS evaluated strictly for truthiness!
      markBool(n.left)
    }
  })
  return boolSet
}

// PASS 5A: ES6 method shorthand + anonymous arrow functions (non-overlapping header-only edits!)
function passArrowAndMethodShorthand(src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest' })
  const edits = []
  walk(ast, (node, parent, key) => {
    // 1. Object property method: `foo: function (a, b) { ... }` -> `foo(a, b) { ... }`
    if (
      node.type === 'Property' &&
      !node.method &&
      !node.computed &&
      node.value.type === 'FunctionExpression' &&
      !node.value.id &&
      !node.value.async &&
      !node.value.generator
    ) {
      const fn = node.value
      const paramsStart = src.indexOf('(', fn.start)
      // Replace `key: function (` with `key(`
      edits.push({ start: node.key.end, end: paramsStart, text: '' })
      return
    }
    // 2. Anonymous FunctionExpression (not method, not using this/arguments) -> arrow!
    if (
      node.type === 'FunctionExpression' &&
      !node.id &&
      !node.generator &&
      !(parent && parent.type === 'MethodDefinition') &&
      !(
        parent &&
        parent.type === 'Property' &&
        key === 'value' &&
        parent.method
      ) &&
      !(
        parent &&
        parent.type === 'Property' &&
        key === 'value' &&
        !parent.computed
      ) &&
      !usesThisOrArgs(node)
    ) {
      // Make sure it's not assigned to a constructor variable or `.prototype`
      if (
        parent &&
        parent.type === 'AssignmentExpression' &&
        parent.left.type === 'MemberExpression' &&
        parent.left.property.name === 'prototype'
      )
        return
      const paramsStart = src.indexOf('(', node.start)
      const bodyStart = node.body.start
      // Single return statement: `function (a) { return expr; }` -> `(a) => (expr)`
      if (
        node.body.body.length === 1 &&
        node.body.body[0].type === 'ReturnStatement' &&
        node.body.body[0].argument
      ) {
        const ret = node.body.body[0]
        const arg = ret.argument
        // Wrap object literal or sequence expression in parens
        const needsParen =
          arg.type === 'ObjectExpression' || arg.type === 'SequenceExpression'
        // Replace `function ` before `(` with `(`? Only replace `function` -> `` and `{ return ` -> `=> (` and `; }` -> `)`
        // Check if parent requires parens around arrow (e.g. CallExpression callee or MemberExpression object or BinaryExpression)
        const wrapArrow =
          parent &&
          ((parent.type === 'CallExpression' && key === 'callee') ||
            (parent.type === 'MemberExpression' && key === 'object') ||
            parent.type === 'BinaryExpression' ||
            parent.type === 'LogicalExpression' ||
            parent.type === 'UnaryExpression')
        if (wrapArrow) return
        edits.push({ start: node.start, end: paramsStart, text: '' })
        edits.push({
          start: bodyStart,
          end: arg.start,
          text: needsParen ? '=>(' : '=>',
        })
        edits.push({
          start: arg.end,
          end: node.body.end,
          text: needsParen ? ')' : '',
        })
      } else {
        const wrapArrow =
          parent &&
          ((parent.type === 'CallExpression' && key === 'callee') ||
            (parent.type === 'MemberExpression' && key === 'object') ||
            parent.type === 'BinaryExpression' ||
            parent.type === 'LogicalExpression' ||
            parent.type === 'UnaryExpression')
        if (wrapArrow) return
        edits.push({ start: node.start, end: paramsStart, text: '' })
        edits.push({ start: bodyStart, end: bodyStart, text: '=>' })
      }
    }
  })
  return applyEdits(src, edits)
}

// PASS 5B: Boolean-context bitmask & length simplifications + typeof/hasOwn helpers + trailing void 0
function passExpressionGolf(src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest' })
  const boolSet = collectBooleanNodes(ast)
  const edits = []

  const isBitwiseOrLen = (n) => {
    if (
      n.type === 'BinaryExpression' &&
      ['&', '|', '^', '<<', '>>', '>>>'].includes(n.operator)
    )
      return true
    if (
      n.type === 'MemberExpression' &&
      !n.computed &&
      n.property.name === 'length'
    )
      return true
    return false
  }
  const isZero = (n) => n.type === 'Literal' && n.value === 0

  walk(ast, (node) => {
    // 1. Boolean context: 0 !== (a & b) -> (a & b), 0 === (a & b) -> !(a & b)
    if (node.type === 'BinaryExpression' && boolSet.has(node)) {
      if (
        (node.operator === '!==' || node.operator === '!=') &&
        isZero(node.left) &&
        isBitwiseOrLen(node.right)
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: `(${src.slice(node.right.start, node.right.end)})`,
        })
        return false
      }
      if (
        (node.operator === '!==' || node.operator === '!=') &&
        isZero(node.right) &&
        isBitwiseOrLen(node.left)
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: `(${src.slice(node.left.start, node.left.end)})`,
        })
        return false
      }
      if (
        (node.operator === '===' || node.operator === '==') &&
        isZero(node.left) &&
        isBitwiseOrLen(node.right)
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: `!(${src.slice(node.right.start, node.right.end)})`,
        })
        return false
      }
      if (
        (node.operator === '===' || node.operator === '==') &&
        isZero(node.right) &&
        isBitwiseOrLen(node.left)
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: `!(${src.slice(node.left.start, node.left.end)})`,
        })
        return false
      }
      // 0 < x.length -> x.length
      if (
        node.operator === '<' &&
        isZero(node.left) &&
        node.right.type === 'MemberExpression' &&
        !node.right.computed &&
        node.right.property.name === 'length'
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: src.slice(node.right.start, node.right.end),
        })
        return false
      }
      if (
        node.operator === '>' &&
        isZero(node.right) &&
        node.left.type === 'MemberExpression' &&
        !node.left.computed &&
        node.left.property.name === 'length'
      ) {
        edits.push({
          start: node.start,
          end: node.end,
          text: src.slice(node.left.start, node.left.end),
        })
        return false
      }
    }

    // 2. `null !== x && void 0 !== x` -> `x != null` (same identifier/member)
    if (
      node.type === 'LogicalExpression' &&
      (node.operator === '&&' || node.operator === '||')
    ) {
      const checkPair = (a, b, op) => {
        if (a.type !== 'BinaryExpression' || b.type !== 'BinaryExpression')
          return null
        if (a.operator !== op || b.operator !== op) return null
        const isNull = (x) => x.type === 'Literal' && x.value === null
        const isVoid0 = (x) =>
          x.type === 'UnaryExpression' &&
          x.operator === 'void' &&
          x.argument.type === 'Literal' &&
          x.argument.value === 0
        const otherOf = (bin, pred) =>
          pred(bin.left) ? bin.right : pred(bin.right) ? bin.left : null
        const t1 = otherOf(a, isNull) || otherOf(a, isVoid0)
        const t2 = otherOf(b, isVoid0) || otherOf(b, isNull)
        if (!t1 || !t2) return null
        // Ensure one checked null and one checked void 0, and both are identical simple expressions (no side effects)
        const aNull = Boolean(otherOf(a, isNull))
        const bVoid = Boolean(otherOf(b, isVoid0))
        const aVoid = Boolean(otherOf(a, isVoid0))
        const bNull = Boolean(otherOf(b, isNull))
        if (!((aNull && bVoid) || (aVoid && bNull))) return null
        if (t1.type !== 'Identifier' && t1.type !== 'MemberExpression')
          return null
        const s1 = src.slice(t1.start, t1.end)
        const s2 = src.slice(t2.start, t2.end)
        if (s1 !== s2) return null
        return s1
      }
      if (node.operator === '&&') {
        const expr = checkPair(node.left, node.right, '!==')
        if (expr) {
          edits.push({
            start: node.start,
            end: node.end,
            text: `(null != ${expr})`,
          })
          return false
        }
      } else if (node.operator === '||') {
        const expr = checkPair(node.left, node.right, '===')
        if (expr) {
          edits.push({
            start: node.start,
            end: node.end,
            text: `(null == ${expr})`,
          })
          return false
        }
      }
    }

    // 3. `traverseVisibleInstancesAndTextInstances(a, b, c, d, void 0, void 0)` -> drop trailing void 0 args
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      node.callee.name === 'traverseVisibleInstancesAndTextInstances' &&
      node.arguments.length > 4
    ) {
      let lastNonVoid = node.arguments.length - 1
      while (
        lastNonVoid >= 4 &&
        node.arguments[lastNonVoid].type === 'UnaryExpression' &&
        node.arguments[lastNonVoid].operator === 'void'
      ) {
        lastNonVoid--
      }
      if (lastNonVoid < node.arguments.length - 1) {
        edits.push({
          start: node.arguments[lastNonVoid].end,
          end: node.arguments[node.arguments.length - 1].end,
          text: '',
        })
      }
    }
  })

  return applyEdits(src, edits)
}

// PASS 7 (Upgraded): Per-function AST-verified Object|null AND Int|0 truthiness!
function passProvableNullTruthiness(src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest' })
  const boolSet = collectBooleanNodes(ast)

  const safeObjProps = new Set([
    'child',
    'sibling',
    'return',
    'alternate',
    'deletions',
    'ownerDocument',
    'documentElement',
    'parentNode',
    'parentElement',
    'nextSibling',
    'previousSibling',
    'firstChild',
    'updateQueue',
    'lastEffect',
    'dependencies',
    'callbackNode',
    'cancelPendingCommit',
    'pooledCache',
    'pingCache',
    'dehydrated',
    'retryQueue',
    'stylesheets',
    'unsuspend',
    'preload',
    '_eventListeners',
    '_observers',
    '_internalRoot',
    'effect',
    'containerInfo',
    'head',
    'body',
  ])
  const safeObjFns = new Set([
    'createFiberImplClass',
    'createFiberFromTypeAndProps',
    'createFiberFromFragment',
    'createFiberFromText',
    'createFiberFromDehydratedFragment',
    'createFiberFromPortal',
    'createWorkInProgress',
    'useFiber',
    'getNearestMountedFiber',
    'getSuspenseInstanceFromFiber',
    'getActivityInstanceFromFiber',
    'findCurrentFiberUsingSlowPath',
    'findCurrentHostFiberImpl',
    'getFragmentParentInstanceOrContainerFiber',
    'getInstanceFromHostFiber',
    'getLowestCommonAncestor',
    'getClosestInstanceFromNode',
    'getInstanceFromNode',
    'getNodeFromInstance',
    'getResourcesFromRoot',
    'getOwnerDocumentFromRootContainer',
    'getHoistableRoot',
    'getNextHydratable',
    'getNextHydratableInstanceAfterHydrationBoundary',
    'getParentHydrationBoundary',
    'canHydrateInstance',
    'canHydrateTextInstance',
    'canHydrateHydrationBoundary',
    'resolveSingletonInstance',
    'mountWorkInProgressHook',
    'updateWorkInProgressHook',
    'createFunctionComponentUpdateQueue',
    'createUpdate',
    'createCache',
    'peekCacheFromPool',
    'getSuspendedCache',
    'getRetryCache',
    'getResource',
    'acquireResource',
    'createElement',
    'createElementNS',
    'querySelector',
    'findInstanceBlockingEvent',
    'findInstanceBlockingTarget',
    'enqueueUpdate',
    'enqueueConcurrentRenderForLane',
    'getRootForUpdatedFiber',
    'getHostSibling',
    'createFiberRoot',
  ])
  const safeObjGlobals = new Set([
    'workInProgress',
    'workInProgressRoot',
    'currentlyRenderingFiber',
    'currentHook',
    'workInProgressHook',
    'nextEffect',
    'hydrationParentFiber',
    'nextHydratableInstance',
    'shellBoundary',
    'firstScheduledRoot',
    'lastScheduledRoot',
    'appearingViewTransitions',
    'viewTransitionCancelableChildren',
    'tagCaches',
    'lastScheduledReplayQueue',
    'injectedHook',
    'workInProgressRootConcurrentErrors',
    'workInProgressRootRecoverableErrors',
    'pendingViewTransition',
    'pendingViewTransitionEvents',
    'pendingRecoverableErrors',
    'pendingTransitionTypes',
    'rootWithNestedUpdates',
    'globalDocument',
    'pendingFinishedWork',
    'pendingEffectsRoot',
  ])
  const safeObjParamNames = new Set([
    'current',
    'workInProgress',
    'fiber',
    'parentFiber',
    'finishedWork',
    'finishedRoot',
    'root',
    'alternate',
    'returnFiber',
    'sourceFiber',
    'parentHostFiber',
    'currentFirstChild',
    'oldFiber',
    'newFiber',
    'nextOldFiber',
    'previousNewFiber',
    'resultingFirstChild',
    'nextFiber',
    'parent',
    'targetInst',
    'nearestMounted',
    'blockedOn',
    'domElement',
    'ownerDocument',
    'hoistableRoot',
    'deletedFiber',
    'nearestMountedAncestor',
    'interruptedWork',
    'completedWork',
    'placement',
    'deletion',
    'changedParent',
    'fragmentFiber',
    'fragmentInstance',
    'actionQueue',
    'hook',
    'currentStateHook',
    'stateHook',
    'existingChildren',
    'queuedEvent',
    'queuedTarget',
    'container',
    'targetContainer',
    'rootContainer',
    'rootContainerElement',
    'hydrationInstance',
    'targetInstance',
    'childFiber',
    'hostSiblings',
    'formInst',
  ])
  const safeIntParamNames = new Set([
    'lanes',
    'renderLanes',
    'flags',
    'subtreeFlags',
    'childLanes',
    'committedLanes',
    'retryLane',
    'updateLane',
    'rootRenderLanes',
    'remainingLanes',
    'nextLanes',
    'pendingLanes',
    'suspendedLanes',
    'expiredLanes',
    'entangledLanes',
    'eventSystemFlags',
    'updatePriority',
    'depth',
    'count',
    'baseLanes',
    'nextBaseLanes',
    'remainingChildLanes',
    'pingedLanes',
    'layoutEffectTraversalFlags',
    'treeForkCount',
    'lane',
    'wipLanes',
    'spawnedLane',
    'suspendedRetryLanes',
    'updatedLanes',
    'rootHasPendingCommit',
    'primaryChildLanes',
    'mergedLanes',
    'retryLanes',
    'includedLanes',
    'nonIdleLanes',
  ])
  const safeIntGlobals = new Set([
    'workInProgressRootRenderLanes',
    'workInProgressSuspendedReason',
    'workInProgressRootExitStatus',
    'workInProgressRootSkippedLanes',
    'workInProgressRootUpdatedLanes',
    'workInProgressRootPingedLanes',
    'workInProgressDeferredLane',
    'concurrentlyUpdatedLanes',
    'executionContext',
    'renderLanes',
  ])
  const safeIntProps = new Set([
    'lanes',
    'flags',
    'subtreeFlags',
    'childLanes',
    'length',
    'size',
    'count',
    'priority',
    'index',
    'pendingLanes',
    'suspendedLanes',
    'expiredLanes',
    'entangledLanes',
    'pingedLanes',
    'warmLanes',
    'pooledCacheLanes',
    'errorRecoveryDisabledLanes',
    'callbackPriority',
    'baseLanes',
    'retryLane',
  ])

  function isProvablyObjOrNullExpr(e, provenObjSet) {
    if (!e) return false
    if (e.type === 'Literal' && e.value === null) return true
    if (
      e.type === 'ObjectExpression' ||
      e.type === 'ArrayExpression' ||
      e.type === 'NewExpression'
    )
      return true
    if (e.type === 'Identifier' && provenObjSet.has(e.name)) return true
    if (
      e.type === 'MemberExpression' &&
      !e.computed &&
      safeObjProps.has(e.property.name)
    )
      return true
    if (e.type === 'CallExpression') {
      if (e.callee.type === 'Identifier' && safeObjFns.has(e.callee.name))
        return true
      if (
        e.callee.type === 'MemberExpression' &&
        !e.callee.computed &&
        safeObjFns.has(e.callee.property.name)
      )
        return true
    }
    if (e.type === 'ConditionalExpression') {
      return (
        isProvablyObjOrNullExpr(e.consequent, provenObjSet) &&
        isProvablyObjOrNullExpr(e.alternate, provenObjSet)
      )
    }
    if (e.type === 'LogicalExpression' && e.operator === '||') {
      return (
        isProvablyObjOrNullExpr(e.left, provenObjSet) &&
        isProvablyObjOrNullExpr(e.right, provenObjSet)
      )
    }
    return false
  }

  function isProvablyIntExpr(e, provenIntSet) {
    if (!e) return false
    if (e.type === 'Literal' && typeof e.value === 'number') return true
    if (e.type === 'Identifier' && provenIntSet.has(e.name)) return true
    if (
      e.type === 'MemberExpression' &&
      !e.computed &&
      safeIntProps.has(e.property.name)
    )
      return true
    if (
      e.type === 'BinaryExpression' &&
      ['&', '|', '^', '<<', '>>', '>>>', '+', '-', '*'].includes(e.operator)
    )
      return true
    if (e.type === 'UnaryExpression' && ['~', '-'].includes(e.operator))
      return true
    if (e.type === 'ConditionalExpression') {
      return (
        isProvablyIntExpr(e.consequent, provenIntSet) &&
        isProvablyIntExpr(e.alternate, provenIntSet)
      )
    }
    return false
  }

  // Analyze one function's local vars + params to find which locals are provably Obj|null or provably Int throughout the function!
  function analyzeFunctionLocals(fnNode) {
    const locals = new Set()
    const params = new Set()
    const addPat = (p, targetSet) => {
      if (!p) return
      if (p.type === 'Identifier') {
        locals.add(p.name)
        targetSet?.add(p.name)
      } else if (p.type === 'AssignmentPattern') addPat(p.left, targetSet)
      else if (p.type === 'RestElement') addPat(p.argument, targetSet)
    }
    fnNode.params.forEach((p) => addPat(p, params))

    const assigns = new Map() // varName -> Array<ASTNode | "UNKNOWN">
    const addAssign = (name, rhs) => {
      if (!assigns.has(name)) assigns.set(name, [])
      assigns.get(name).push(rhs)
    }
    walk(fnNode.body, (n) => {
      if (
        n !== fnNode.body &&
        (n.type === 'FunctionDeclaration' ||
          n.type === 'FunctionExpression' ||
          n.type === 'ArrowFunctionExpression')
      )
        return false
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') {
        locals.add(n.id.name)
        if (n.init) addAssign(n.id.name, n.init)
      } else if (
        n.type === 'AssignmentExpression' &&
        n.left.type === 'Identifier'
      ) {
        addAssign(
          n.left.name,
          n.operator === '='
            ? n.right
            : ['|=', '&=', '^=', '+=', '-='].includes(n.operator)
              ? { type: 'Literal', value: 0 }
              : 'UNKNOWN'
        )
      } else if (
        n.type === 'UpdateExpression' &&
        n.argument.type === 'Identifier'
      ) {
        addAssign(n.argument.name, { type: 'Literal', value: 0 })
      } else if (n.type === 'ForInStatement' || n.type === 'ForOfStatement') {
        const left =
          n.left.type === 'VariableDeclaration'
            ? n.left.declarations[0]?.id
            : n.left
        if (left && left.type === 'Identifier') {
          locals.add(left.name)
          addAssign(left.name, 'UNKNOWN')
        }
      } else if (n.type === 'CatchClause' && n.param?.type === 'Identifier') {
        locals.add(n.param.name)
        addAssign(n.param.name, 'UNKNOWN')
      }
    })

    // Fixed-point check: start with candidate Obj|null vars (safeObjParamNames + locals assigned only Obj|null)
    const provenObj = new Set()
    for (const p of params) if (safeObjParamNames.has(p)) provenObj.add(p)
    for (const v of locals)
      if (!params.has(v) && assigns.has(v)) provenObj.add(v)
    let changed = true
    while (changed) {
      changed = false
      for (const v of provenObj) {
        const list = assigns.get(v)
        if (!list) continue // unmutated safe param!
        for (const rhs of list) {
          if (rhs === 'UNKNOWN' || !isProvablyObjOrNullExpr(rhs, provenObj)) {
            provenObj.delete(v)
            changed = true
            break
          }
        }
      }
    }

    const provenInt = new Set()
    for (const p of params) if (safeIntParamNames.has(p)) provenInt.add(p)
    for (const v of locals)
      if (!params.has(v) && assigns.has(v)) provenInt.add(v)
    changed = true
    while (changed) {
      changed = false
      for (const v of provenInt) {
        const list = assigns.get(v)
        if (!list) continue
        for (const rhs of list) {
          if (rhs === 'UNKNOWN' || !isProvablyIntExpr(rhs, provenInt)) {
            provenInt.delete(v)
            changed = true
            break
          }
        }
      }
    }
    return { locals, provenObj, provenInt }
  }

  const edits = []

  function walkScoped(node, shadowed, provenObj, provenInt) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const x of node) walkScoped(x, shadowed, provenObj, provenInt)
      return
    }
    if (typeof node.type !== 'string') return

    let nextShadowed = shadowed,
      nextObj = provenObj,
      nextInt = provenInt
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      const info = analyzeFunctionLocals(node)
      nextShadowed = new Set([...shadowed, ...info.locals])
      nextObj = info.provenObj
      nextInt = info.provenInt
    }

    if (
      node.type === 'BinaryExpression' &&
      (node.operator === '!==' || node.operator === '===') &&
      boolSet.has(node)
    ) {
      const isNull = (x) => x.type === 'Literal' && x.value === null
      const isZero = (x) => x.type === 'Literal' && x.value === 0
      let target = null
      if (isNull(node.left)) target = node.right
      else if (isNull(node.right)) target = node.left

      if (target) {
        let isSafe = false
        if (
          target.type === 'MemberExpression' &&
          !target.computed &&
          safeObjProps.has(target.property.name)
        )
          isSafe = true
        else if (
          target.type === 'Identifier' &&
          (nextObj.has(target.name) ||
            (safeObjGlobals.has(target.name) && !nextShadowed.has(target.name)))
        )
          isSafe = true
        if (isSafe) {
          const expr = src.slice(target.start, target.end)
          edits.push({
            start: node.start,
            end: node.end,
            text: node.operator === '!==' ? `(${expr})` : `!(${expr})`,
          })
          return
        }
      }

      let zTarget = null
      if (isZero(node.left)) zTarget = node.right
      else if (isZero(node.right)) zTarget = node.left
      if (zTarget) {
        let isSafeInt = false
        if (
          zTarget.type === 'Identifier' &&
          (nextInt.has(zTarget.name) ||
            (safeIntGlobals.has(zTarget.name) &&
              !nextShadowed.has(zTarget.name)))
        )
          isSafeInt = true
        else if (
          zTarget.type === 'MemberExpression' &&
          !zTarget.computed &&
          safeIntProps.has(zTarget.property.name)
        )
          isSafeInt = true
        if (isSafeInt) {
          const expr = src.slice(zTarget.start, zTarget.end)
          edits.push({
            start: node.start,
            end: node.end,
            text: node.operator === '!==' ? `(${expr})` : `!(${expr})`,
          })
          return
        }
      }
    }

    for (const k of Object.keys(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
      const v = node[k]
      if (v && typeof v === 'object')
        walkScoped(v, nextShadowed, nextObj, nextInt)
    }
  }

  walkScoped(ast, new Set(), new Set(), new Set())
  return applyEdits(src, edits)
}

function replaceExact(src, target, replacement, label) {
  const idx = src.indexOf(target)
  if (idx === -1)
    throw new Error(
      `replaceExact failed [${label}]: snippet not found:\n${target.slice(0, 160)}`
    )
  if (src.indexOf(target, idx + 1) !== -1)
    throw new Error(`replaceExact ambiguous [${label}]: matched >1 times`)
  return src.slice(0, idx) + replacement + src.slice(idx + target.length)
}

function replaceLines(src, startMatch, endMatch, replacement, label) {
  const i = src.indexOf(startMatch)
  if (i === -1)
    throw new Error(`replaceLines start not found [${label}]: ${startMatch}`)
  const j = src.indexOf(endMatch, i)
  if (j === -1)
    throw new Error(`replaceLines end not found [${label}]: ${endMatch}`)
  return src.slice(0, i) + replacement + src.slice(j + endMatch.length)
}

function renamePrivateProps(src, map) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest' })
  const edits = []
  function w(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const x of node) w(x)
      return
    }
    if (typeof node.type !== 'string') return
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.property.type === 'Identifier' &&
      Object.hasOwn(map, node.property.name)
    ) {
      edits.push({
        start: node.property.start,
        end: node.property.end,
        text: map[node.property.name],
      })
    } else if (
      node.type === 'Property' &&
      !node.computed &&
      !node.shorthand &&
      node.key.type === 'Identifier' &&
      Object.hasOwn(map, node.key.name)
    ) {
      edits.push({
        start: node.key.start,
        end: node.key.end,
        text: map[node.key.name],
      })
    } else if (
      node.type === 'Property' &&
      !node.computed &&
      node.shorthand &&
      node.key.type === 'Identifier' &&
      Object.hasOwn(map, node.key.name)
    ) {
      edits.push({
        start: node.key.start,
        end: node.key.end,
        text: `${map[node.key.name]}:${node.key.name}`,
      })
    }
    for (const k of Object.keys(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
      if (node[k] && typeof node[k] === 'object') w(node[k])
    }
  }
  w(ast)
  edits.sort((a, b) => a.start - b.start)
  let out = '',
    pos = 0
  for (const e of edits) {
    if (e.start < pos) continue
    out += src.slice(pos, e.start) + e.text
    pos = e.end
  }
  return out + src.slice(pos)
}

function buildClientPasses(reactVersion) {
  const passes = [
    // PASS 1: Dead code, unused symbols, unexported SuspenseList & LegacyHidden
    {
      name: '1. Dead code & unexported SuspenseList/LegacyHidden',
      run(c) {
        c = replaceLines(
          c,
          'function defaultOnDefaultTransitionIndicator() {',
          'function ReactDOMRoot(internalRoot) {',
          'function ReactDOMRoot(internalRoot) {',
          'drop defaultOnDefaultTransitionIndicator'
        )
        c = c.replaceAll(
          ',\n    defaultOnDefaultTransitionIndicator\n  );',
          ',\n    null\n  );'
        )
        c = replaceExact(
          c,
          'Symbol.for("react.scope");\n',
          '',
          'drop react.scope'
        )
        c = replaceExact(
          c,
          'Symbol.for("react.tracing_marker");\n',
          '',
          'drop react.tracing_marker'
        )
        c = replaceExact(
          c,
          '  REACT_SUSPENSE_LIST_TYPE = Symbol.for("react.suspense_list"),\n',
          '',
          'drop REACT_SUSPENSE_LIST_TYPE'
        )
        c = replaceExact(
          c,
          'var REACT_ACTIVITY_TYPE = Symbol.for("react.activity"),\n  REACT_LEGACY_HIDDEN_TYPE = Symbol.for("react.legacy_hidden");',
          'var REACT_ACTIVITY_TYPE = Symbol.for("react.activity");',
          'drop REACT_LEGACY_HIDDEN_TYPE'
        )
        c = replaceExact(
          c,
          '    case REACT_SUSPENSE_LIST_TYPE:\n      return "SuspenseList";\n',
          '',
          'getComponentName SuspenseList'
        )
        c = replaceExact(
          c,
          '    case 19:\n      return describeBuiltInComponentFrame("SuspenseList");\n',
          '',
          'describeFiber 19'
        )
        c = replaceLines(
          c,
          '      case REACT_SUSPENSE_LIST_TYPE:',
          '      case REACT_LEGACY_HIDDEN_TYPE:\n',
          '',
          'createFiberFromTypeAndProps 19 & LegacyHidden'
        )
        c = replaceLines(
          c,
          'function pushPrimaryTreeSuspenseHandler(handler) {',
          'var renderLanes = 0,',
          `function pushPrimaryTreeSuspenseHandler(handler) {
  var current = handler.alternate;
  push(suspenseHandlerStackCursor, handler);
  null === shellBoundary &&
    (null === current || null !== currentTreeHiddenStackCursor.current
      ? (shellBoundary = handler)
      : null !== current.memoizedState && (shellBoundary = handler));
}
function pushDehydratedActivitySuspenseHandler(fiber) {
  push(suspenseHandlerStackCursor, fiber);
  null === shellBoundary && (shellBoundary = fiber);
}
function pushOffscreenSuspenseHandler(fiber) {
  22 === fiber.tag
    ? (push(suspenseHandlerStackCursor, fiber),
      null === shellBoundary && (shellBoundary = fiber))
    : reuseSuspenseHandlerOnStack();
}
function reuseSuspenseHandlerOnStack() {
  push(suspenseHandlerStackCursor, suspenseHandlerStackCursor.current);
}
function popSuspenseHandler(fiber) {
  pop(suspenseHandlerStackCursor);
  shellBoundary === fiber && (shellBoundary = null);
}
var renderLanes = 0,`,
          'simplify suspense handlers'
        )
        c = replaceExact(
          c,
          `  (JSCompiler_temp = didSuspend) ||
    (JSCompiler_temp =
      null !== current && null === current.memoizedState
        ? !1
        : 0 !== (suspenseStackCursor.current & 2));
  JSCompiler_temp && ((showFallback = !0), (workInProgress.flags &= -129));`,
          `  didSuspend && ((showFallback = !0), (workInProgress.flags &= -129));`,
          'updateSuspenseComponent no suspenseStackCursor'
        )
        c = replaceLines(
          c,
          'function findLastContentRow(firstChild) {',
          'function updateContextProvider(current, workInProgress, renderLanes) {',
          'function updateContextProvider(current, workInProgress, renderLanes) {',
          'drop SuspenseList update fns'
        )
        c = replaceLines(
          c,
          '    case 19:\n      if (workInProgress.flags & 128)',
          '    case 22:\n      return (',
          '    case 22:\n      return (',
          'drop attemptEarlyBailout case 19'
        )
        c = replaceExact(
          c,
          '    case 19:\n      return updateSuspenseListComponent(current, workInProgress, renderLanes);\n',
          '',
          'drop beginWork case 19'
        )
        c = replaceLines(
          c,
          'function cutOffTailIfNeeded(renderState, hasRenderedATailFallback) {',
          'function bubbleProperties(completedWork) {',
          'function bubbleProperties(completedWork) {',
          'drop cutOffTailIfNeeded'
        )
        c = replaceLines(
          c,
          '    case 19:\n      popSuspenseListContext(workInProgress);',
          '    case 22:\n    case 23:',
          '    case 22:',
          'drop completeWork case 19 & 23'
        )
        c = replaceLines(
          c,
          '    case 19:\n      return (\n        popSuspenseListContext(workInProgress),',
          '    case 4:\n      return popHostContainer(), null;',
          '    case 4:\n      return popHostContainer(), null;',
          'drop unwindWork case 19'
        )
        c = c.replaceAll('    case 25:\n      return null;\n', '')
        c = replaceExact(
          c,
          '    case 19:\n      popSuspenseListContext(interruptedWork);\n      break;\n',
          '',
          'drop unwindInterruptedWork case 19'
        )
        c = replaceExact(
          c,
          '        case 31:\n        case 13:\n        case 19:\n',
          '        case 31:\n        case 13:\n',
          'throwException case 19'
        )
        c = replaceExact(
          c,
          '    case 19:\n      recursivelyTraverseMutationEffects(root, finishedWork, lanes);\n      commitReconciliationEffects(finishedWork);\n      flags & 4 &&\n        ((root = finishedWork.updateQueue),\n        null !== root &&\n          ((finishedWork.updateQueue = null),\n          attachSuspenseRetryListeners(finishedWork, root)));\n      break;\n',
          '',
          'commitMutationEffects case 19'
        )
        c = c
          .replaceAll('    case 19:\n', '')
          .replaceAll('    case 23:\n', '')
          .replaceAll('      case 23:\n', '')
        c = replaceExact(
          c,
          '    case 21:\n      break;\n',
          '',
          'drop dead Scope case 21'
        )
        // 1d. Dead dev-only shouldDoubleInvokeUserFnsInHooksDEV + setIsStrictModeForDevtools + Scheduler.log
        c = replaceExact(
          c,
          '  log$1 = Scheduler.log,\n  unstable_setDisableYieldValue = Scheduler.unstable_setDisableYieldValue,\n',
          '',
          'drop Scheduler.log'
        )
        c = replaceLines(
          c,
          'function setIsStrictModeForDevtools(newIsStrictMode) {',
          'var clz32 =',
          'var clz32 =',
          'drop setIsStrictModeForDevtools'
        )
        c = replaceExact(
          c,
          '  shouldDoubleInvokeUserFnsInHooksDEV = !1,\n',
          '',
          'drop shouldDoubleInvoke var'
        )
        c = replaceExact(
          c,
          '  shouldDoubleInvokeUserFnsInHooksDEV = !1;\n  nextRenderLanes = Component(props, secondArg);\n  shouldDoubleInvokeUserFnsInHooksDEV = !1;\n',
          '  nextRenderLanes = Component(props, secondArg);\n',
          'drop shouldDoubleInvoke in renderWithHooks'
        )
        c = replaceExact(
          c,
          '        shouldDoubleInvokeUserFnsInHooksDEV &&\n          reducer(pendingQueue, updateLane);\n',
          '',
          'drop shouldDoubleInvoke in updateReducerImpl'
        )
        c = replaceLines(
          c,
          '    if (shouldDoubleInvokeUserFnsInHooksDEV) {\n      setIsStrictModeForDevtools(!0);\n      try {\n        initialStateInitializer();',
          '      }\n    }\n  }',
          '  }',
          'drop shouldDoubleInvoke in mountStateImpl'
        )
        c = replaceLines(
          c,
          '  if (shouldDoubleInvokeUserFnsInHooksDEV) {\n    setIsStrictModeForDevtools(!0);\n    try {\n      nextCreate();',
          '    }\n  }\n  hook.memoizedState = [prevState, deps];',
          '  hook.memoizedState = [prevState, deps];',
          'drop shouldDoubleInvoke in updateMemo'
        )
        return c
      },
    },

    // PASS 2: Strip IE8-11 & pre-2016 browser shims
    {
      name: '2. Strip IE8-11 & pre-2016 browser shims',
      run(c) {
        // Compact describeNativeComponentFrame (drop pre-Reflect fallback + ES5 displayName/defineProperty + .findIndex!)
        c = replaceLines(
          c,
          'function describeNativeComponentFrame(fn, construct) {',
          'function describeFiber(fiber, childFiber) {',
          `function describeNativeComponentFrame(fn, construct) {
  if (!fn || reentry) return "";
  reentry = !0;
  var prev = Error.prepareStackTrace;
  Error.prepareStackTrace = void 0;
  try {
    var TAG = "DetermineComponentFrameRoot",
      res = {
        DetermineComponentFrameRoot() {
          try {
            if (construct) {
              var Fake = () => { throw Error(); };
              Object.defineProperty(Fake.prototype, "props", { set() { throw Error(); } });
              try { Reflect.construct(Fake, []); } catch (x) { var control = x; }
              Reflect.construct(fn, [], Fake);
            } else {
              try { throw Error(); } catch (x) { control = x; }
              (Fake = fn()) && "function" === typeof Fake.catch && Fake.catch(() => {});
            }
          } catch (sample) {
            if (sample && control && "string" === typeof sample.stack) return [sample.stack, control.stack];
          }
          return [null, null];
        }
      }.DetermineComponentFrameRoot();
    if (res[0] && res[1]) {
      var sLines = res[0].split("\\n"),
        cLines = res[1].split("\\n"),
        s = sLines.findIndex(l => l.includes(TAG)),
        k = cLines.findIndex(l => l.includes(TAG));
      if (0 > s || 0 > k)
        for (s = sLines.length - 1, k = cLines.length - 1; 1 <= s && 0 <= k && sLines[s] !== cLines[k]; ) k--;
      for (; 1 <= s && 0 <= k; s--, k--)
        if (sLines[s] !== cLines[k]) {
          if (1 !== s || 1 !== k)
            do
              if ((--s, --k, 0 > k || sLines[s] !== cLines[k])) {
                var frame = "\\n" + sLines[s].replace(" at new ", " at ");
                return fn.displayName && frame.includes("<anonymous>") ? frame.replace("<anonymous>", fn.displayName) : frame;
              }
            while (1 <= s && 0 <= k);
          break;
        }
    }
  } finally {
    (reentry = !1), (Error.prepareStackTrace = prev);
  }
  return (prev = fn.displayName || fn.name) ? describeBuiltInComponentFrame(prev) : "";
}
function describeFiber(fiber, childFiber) {`,
          'compact describeNativeComponentFrame'
        )

        c = replaceLines(
          c,
          'var clz32 = Math.clz32 ? Math.clz32 : clz32Fallback,',
          'var nextTransitionUpdateLane = 256,',
          'var clz32 = Math.clz32;\nvar nextTransitionUpdateLane = 256,',
          'native Math.clz32'
        )
        c = replaceLines(
          c,
          '  passiveBrowserEventsSupported = !1;',
          'var root = null,',
          '  passiveBrowserEventsSupported = !0;\nvar root = null,',
          'passive events always supported'
        )
        c = replaceExact(
          c,
          `  listenerWrapper = void 0;
  !passiveBrowserEventsSupported ||
    ("touchstart" !== domEventName &&
      "touchmove" !== domEventName &&
      "wheel" !== domEventName) ||
    (listenerWrapper = !0);
  isCapturePhaseListener
    ? void 0 !== listenerWrapper
      ? targetContainer.addEventListener(domEventName, eventSystemFlags, {
          capture: !0,
          passive: listenerWrapper
        })
      : targetContainer.addEventListener(domEventName, eventSystemFlags, !0)
    : void 0 !== listenerWrapper
      ? targetContainer.addEventListener(domEventName, eventSystemFlags, {
          passive: listenerWrapper
        })
      : targetContainer.addEventListener(domEventName, eventSystemFlags, !1);`,
          `  targetContainer.addEventListener(
    domEventName,
    eventSystemFlags,
    "touchstart" === domEventName || "touchmove" === domEventName || "wheel" === domEventName
      ? { capture: isCapturePhaseListener, passive: !0 }
      : isCapturePhaseListener
  );`,
          'simplify addTrappedEventListener'
        )
        c = replaceExact(
          c,
          `    this.isDefaultPrevented = (
      null != nativeEvent.defaultPrevented
        ? nativeEvent.defaultPrevented
        : !1 === nativeEvent.returnValue
    )
      ? functionThatReturnsTrue
      : functionThatReturnsFalse;`,
          `    this.isDefaultPrevented = nativeEvent.defaultPrevented ? functionThatReturnsTrue : functionThatReturnsFalse;`,
          'SyntheticBaseEvent defaultPrevented'
        )
        c = replaceExact(
          c,
          `      event &&
        (event.preventDefault
          ? event.preventDefault()
          : "unknown" !== typeof event.returnValue && (event.returnValue = !1),
        (this.isDefaultPrevented = functionThatReturnsTrue));`,
          `      event && (event.preventDefault(), (this.isDefaultPrevented = functionThatReturnsTrue));`,
          'SyntheticBaseEvent preventDefault'
        )
        c = replaceExact(
          c,
          `      event &&
        (event.stopPropagation
          ? event.stopPropagation()
          : "unknown" !== typeof event.cancelBubble &&
            (event.cancelBubble = !0),
        (this.isPropagationStopped = functionThatReturnsTrue));`,
          `      event && (event.stopPropagation(), (this.isPropagationStopped = functionThatReturnsTrue));`,
          'SyntheticBaseEvent stopPropagation'
        )
        c = replaceLines(
          c,
          'var root = null,\n  startText = null,\n  fallbackText = null;\nfunction getData() {',
          'function getEventCharCode(nativeEvent) {',
          'function getEventCharCode(nativeEvent) {',
          'drop getData'
        )
        c = replaceLines(
          c,
          '  END_KEYCODES = [9, 13, 27, 32],',
          'var supportedInputTypes = {',
          `  canUseTextInputEvent = canUseDOM && "TextEvent" in window,
  hasSpaceKeypress = !1;
function getDataFromCustomEvent(nativeEvent) {
  nativeEvent = nativeEvent.detail;
  return "object" === typeof nativeEvent && "data" in nativeEvent ? nativeEvent.data : null;
}
function getNativeBeforeInputChars(domEventName, nativeEvent) {
  switch (domEventName) {
    case "compositionend": return getDataFromCustomEvent(nativeEvent);
    case "keypress":
      if (32 !== nativeEvent.which) return null;
      hasSpaceKeypress = !0;
      return " ";
    case "textInput":
      return ((domEventName = nativeEvent.data), " " === domEventName && hasSpaceKeypress ? null : domEventName);
    default: return null;
  }
}
function getFallbackBeforeInputChars(domEventName, nativeEvent) {
  switch (domEventName) {
    case "keypress":
      if (!(nativeEvent.ctrlKey || nativeEvent.altKey || nativeEvent.metaKey) || (nativeEvent.ctrlKey && nativeEvent.altKey)) {
        if (nativeEvent.char && 1 < nativeEvent.char.length) return nativeEvent.char;
        if (nativeEvent.which) return String.fromCharCode(nativeEvent.which);
      }
      return null;
    case "compositionend": return nativeEvent.data;
    default: return null;
  }
}
var supportedInputTypes = {`,
          'drop documentMode + IE composition'
        )
        c = replaceLines(
          c,
          'var activeElement$1 = null,\n  activeElementInst$1 = null;',
          'function shallowEqual(objA, objB) {',
          `function getInstIfValueChanged(targetInst) {
  if (updateValueIfChanged(getNodeFromInstance(targetInst))) return targetInst;
}
function getTargetInstForChangeEvent(domEventName, targetInst) {
  if ("change" === domEventName) return targetInst;
}
function getTargetInstForClickEvent(domEventName, targetInst) {
  if ("click" === domEventName) return getInstIfValueChanged(targetInst);
}
function getTargetInstForInputOrChangeEvent(domEventName, targetInst) {
  if ("input" === domEventName || "change" === domEventName) return getInstIfValueChanged(targetInst);
}
var objectIs = Object.is;
function shallowEqual(objA, objB) {`,
          'drop IE input polyfill & Object.is polyfill'
        )
        c = replaceExact(
          c,
          `        else if (isTextInputElement(reactName))
          if (isInputEventSupported)
            getTargetInstFunc = getTargetInstForInputOrChangeEvent;
          else {
            getTargetInstFunc = getTargetInstForInputEventPolyfill;
            var handleEventFunc = handleEventsForInputEventPolyfill;
          }`,
          `        else if (isTextInputElement(reactName)) getTargetInstFunc = getTargetInstForInputOrChangeEvent;`,
          'drop isInputEventSupported branch'
        )
        c = replaceExact(
          c,
          `        handleEventFunc && handleEventFunc(domEventName, reactName, targetInst);
      }
      handleEventFunc = targetInst ? getNodeFromInstance(targetInst) : window;`,
          `      }
      var handleEventFunc = targetInst ? getNodeFromInstance(targetInst) : window;`,
          'drop handleEventFunc call'
        )
        c = replaceLines(
          c,
          '      var fallbackData;\n      if (canUseCompositionEvent)',
          '      if (\n        (fallbackData = canUseTextInputEvent',
          `      var fallbackData,
        eventType =
          "compositionstart" === domEventName ? "onCompositionStart"
          : "compositionend" === domEventName ? "onCompositionEnd"
          : "compositionupdate" === domEventName ? "onCompositionUpdate" : void 0;
      eventType &&
        ((handleEventFunc = accumulateTwoPhaseListeners(targetInst, eventType)),
        0 < handleEventFunc.length &&
          ((eventType = new SyntheticCompositionEvent(eventType, domEventName, null, nativeEvent, nativeEventTarget)),
          dispatchQueue.push({ event: eventType, listeners: handleEventFunc }),
          (fallbackData = getDataFromCustomEvent(nativeEvent)),
          null !== fallbackData && (eventType.data = fallbackData)));
      if (
        (fallbackData = canUseTextInputEvent`,
          'simplify composition dispatch'
        )
        c = replaceExact(
          c,
          'nativeEvent.relatedTarget || nativeEvent.fromElement',
          'nativeEvent.relatedTarget',
          'drop fromElement'
        )
        c = replaceExact(
          c,
          'nativeEvent.relatedTarget || nativeEvent.toElement',
          'nativeEvent.relatedTarget',
          'drop toElement'
        )
        c = replaceExact(
          c,
          '                ? SyntheticEventCtor.defaultView ||\n                  SyntheticEventCtor.parentWindow',
          '                ? SyntheticEventCtor.defaultView',
          'drop parentWindow'
        )
        c = replaceLines(
          c,
          'function makePrefixMap(styleProp, eventName) {',
          'simpleEventPluginEvents.push("scrollEnd");',
          `var topLevelEventsToReactNames = new Map();`,
          'unprefixed animation/transition events'
        )
        c = replaceExact(
          c,
          `registerSimpleEvent(ANIMATION_CANCEL, "onAnimationCancel");
registerSimpleEvent(ANIMATION_END, "onAnimationEnd");
registerSimpleEvent(ANIMATION_ITERATION, "onAnimationIteration");
registerSimpleEvent(ANIMATION_START, "onAnimationStart");
registerSimpleEvent("dblclick", "onDoubleClick");
registerSimpleEvent("focusin", "onFocus");
registerSimpleEvent("focusout", "onBlur");
registerSimpleEvent(TRANSITION_RUN, "onTransitionRun");
registerSimpleEvent(TRANSITION_START, "onTransitionStart");
registerSimpleEvent(TRANSITION_CANCEL, "onTransitionCancel");
registerSimpleEvent(TRANSITION_END, "onTransitionEnd");`,
          `registerSimpleEvent("dblclick", "onDoubleClick");
registerSimpleEvent("focusin", "onFocus");
registerSimpleEvent("focusout", "onBlur");`,
          'drop dup animation/transition registrations'
        )
        c = replaceLines(
          c,
          'var reportGlobalError =',
          '  concurrentQueues = [],',
          `var reportGlobalError = "function" === typeof reportError ? reportError : console.error,\n  concurrentQueues = [],`,
          'simplify reportGlobalError'
        )
        c = replaceLines(
          c,
          'var AbortControllerLocal =',
          '  scheduleCallback$2 = Scheduler.unstable_scheduleCallback,',
          `var AbortControllerLocal = AbortController,\n  scheduleCallback$2 = Scheduler.unstable_scheduleCallback,`,
          'native AbortController'
        )
        c = replaceExact(
          c,
          '  PossiblyWeakMap = "function" === typeof WeakMap ? WeakMap : Map,',
          '  PossiblyWeakMap = WeakMap,',
          'native WeakMap'
        )
        c = replaceLines(
          c,
          'var scheduleTimeout = "function" === typeof setTimeout ? setTimeout : void 0,',
          'function handleErrorInNextTick(error) {',
          `var scheduleTimeout = setTimeout,\n  cancelTimeout = clearTimeout,\n  localRequestAnimationFrame = requestAnimationFrame,\n  scheduleMicrotask = queueMicrotask;\nfunction handleErrorInNextTick(error) {`,
          'native timers & queueMicrotask'
        )
        c = replaceExact(
          c,
          `function getIteratorFn(maybeIterable) {
  if (null === maybeIterable || "object" !== typeof maybeIterable) return null;
  maybeIterable =
    (MAYBE_ITERATOR_SYMBOL && maybeIterable[MAYBE_ITERATOR_SYMBOL]) ||
    maybeIterable["@@iterator"];
  return "function" === typeof maybeIterable ? maybeIterable : null;
}`,
          `function getIteratorFn(v) {
  return null != v && "object" === typeof v && "function" === typeof v[Symbol.iterator] ? v[Symbol.iterator] : null;
}`,
          'simplify getIteratorFn'
        )
        c = replaceExact(
          c,
          '  REACT_RECOVERABLE_TYPE = Symbol.for("react.recoverable"),\n  MAYBE_ITERATOR_SYMBOL = Symbol.iterator;\n',
          '  REACT_RECOVERABLE_TYPE = Symbol.for("react.recoverable");\n',
          'drop MAYBE_ITERATOR_SYMBOL'
        )
        c = replaceLines(
          c,
          'var EventInterface = {',
          '  canUseTextInputEvent = canUseDOM && "TextEvent" in window,',
          `function mkIface(base, keys, extra) {
  var o = { ...base, ...extra };
  if (keys) for (var a = keys.split(" "), i = 0; i < a.length; i++) o[a[i]] = 0;
  return o;
}
function modifierStateGetter(keyArg) { return this.nativeEvent.getModifierState(keyArg); }
function getEventModifierState() { return modifierStateGetter; }
var EventInterface = mkIface(null, "eventPhase bubbles cancelable defaultPrevented isTrusted", {
    timeStamp(e) { return e.timeStamp || Date.now(); }
  }),
  SyntheticEvent = createSyntheticEvent(EventInterface),
  UIEventInterface = mkIface(EventInterface, "view detail"),
  SyntheticUIEvent = createSyntheticEvent(UIEventInterface),
  MouseEventInterface = mkIface(
    UIEventInterface,
    "screenX screenY clientX clientY pageX pageY ctrlKey shiftKey altKey metaKey button buttons relatedTarget movementX movementY",
    { getModifierState: getEventModifierState }
  ),
  SyntheticMouseEvent = createSyntheticEvent(MouseEventInterface),
  SyntheticDragEvent = createSyntheticEvent(mkIface(MouseEventInterface, "dataTransfer")),
  SyntheticFocusEvent = createSyntheticEvent(mkIface(UIEventInterface, "relatedTarget")),
  SyntheticAnimationEvent = createSyntheticEvent(mkIface(EventInterface, "animationName elapsedTime pseudoElement")),
  SyntheticClipboardEvent = createSyntheticEvent(mkIface(EventInterface, "clipboardData")),
  SyntheticCompositionEvent = createSyntheticEvent(mkIface(EventInterface, "data")),
  SyntheticKeyboardEvent = createSyntheticEvent(
    mkIface(UIEventInterface, "key code location ctrlKey shiftKey altKey metaKey repeat locale", {
      getModifierState: getEventModifierState,
      charCode(e) { return "keypress" === e.type ? getEventCharCode(e) : 0; },
      keyCode(e) { return "keydown" === e.type || "keyup" === e.type ? e.keyCode : 0; },
      which(e) { return "keypress" === e.type ? getEventCharCode(e) : "keydown" === e.type || "keyup" === e.type ? e.keyCode : 0; }
    })
  ),
  SyntheticPointerEvent = createSyntheticEvent(mkIface(MouseEventInterface, "pointerId width height pressure tangentialPressure tiltX tiltY twist pointerType isPrimary")),
  SyntheticSubmitEvent = createSyntheticEvent(mkIface(EventInterface, "submitter")),
  SyntheticTouchEvent = createSyntheticEvent(mkIface(UIEventInterface, "touches targetTouches changedTouches altKey metaKey ctrlKey shiftKey", { getModifierState: getEventModifierState })),
  SyntheticTransitionEvent = createSyntheticEvent(mkIface(EventInterface, "propertyName elapsedTime pseudoElement")),
  SyntheticWheelEvent = createSyntheticEvent(mkIface(MouseEventInterface, "deltaX deltaY deltaZ deltaMode")),
  SyntheticToggleEvent = createSyntheticEvent(mkIface(EventInterface, "newState oldState source")),
  canUseTextInputEvent = canUseDOM && "TextEvent" in window,`,
          'compact modern SyntheticEvent interfaces'
        )
        // Modern Node.prototype.contains, native Promise, native Selection.extend
        c = replaceLines(
          c,
          'function containsNode(outerNode, innerNode) {',
          'function getActiveElementDeep(',
          `function containsNode(a, b) { return !!(a && b && a.contains(b)); }
function getActiveElementDeep(`,
          'native Node.prototype.contains'
        )
        c = replaceLines(
          c,
          'function attachContextPreservingListener(wakeable, listener) {',
          'function pingSuspendedRoot(',
          `function attachContextPreservingListener(wakeable, listener) {
  var resolve = noop$1;
  new Promise(r => { resolve = r; }).then(listener);
  var fn = () => resolve();
  wakeable.then(fn, fn);
}
function pingSuspendedRoot(`,
          'native Promise in attachContextPreservingListener'
        )
        c = replaceExact(
          c,
          `              if (win.getSelection) {
                var selection = win.getSelection(),
                  length = priorFocusedElem.textContent.length,
                  start$jscomp$0 = Math.min(priorSelectionRange.start, length),
                  end$jscomp$0 =
                    void 0 === priorSelectionRange.end
                      ? start$jscomp$0
                      : Math.min(priorSelectionRange.end, length);
                !selection.extend &&
                  start$jscomp$0 > end$jscomp$0 &&
                  ((curFocusedElem = end$jscomp$0),
                  (end$jscomp$0 = start$jscomp$0),
                  (start$jscomp$0 = curFocusedElem));`,
          `              var selection = win.getSelection();
              if (selection) {
                var length = priorFocusedElem.textContent.length,
                  start$jscomp$0 = Math.min(priorSelectionRange.start, length),
                  end$jscomp$0 = void 0 === priorSelectionRange.end ? start$jscomp$0 : Math.min(priorSelectionRange.end, length);`,
          'drop IE11 !selection.extend'
        )
        c = replaceExact(
          c,
          `          doc = [];
          for (
            selection = priorFocusedElem;
            (selection = selection.parentNode);

          )
            1 === selection.nodeType &&
              doc.push({
                element: selection,
                left: selection.scrollLeft,
                top: selection.scrollTop
              });
          "function" === typeof priorFocusedElem.focus &&
            priorFocusedElem.focus();
          for (
            priorFocusedElem = 0;
            priorFocusedElem < doc.length;
            priorFocusedElem++
          ) {
            var info = doc[priorFocusedElem];
            info.element.scrollLeft = info.left;
            info.element.scrollTop = info.top;
          }`,
          `          doc = [];
          for (selection = priorFocusedElem; (selection = selection.parentNode); )
            1 === selection.nodeType && doc.push(selection, selection.scrollLeft, selection.scrollTop);
          "function" === typeof priorFocusedElem.focus && priorFocusedElem.focus();
          for (var _si = 0; _si < doc.length; _si += 3)
            (doc[_si].scrollLeft = doc[_si + 1]), (doc[_si].scrollTop = doc[_si + 2]);`,
          'flat scroll restore array in flushMutationEffects'
        )
        return c
      },
    },

    // PASS 3: Static Table & Metadata Compaction
    {
      name: '3. Static table & metadata compaction',
      run(c) {
        // 3a. Compact unitlessNumbers (100% identical Set via vendor-prefix expansion)
        c = replaceLines(
          c,
          'var unitlessNumbers = new Set(',
          'function setValueForStyle(',
          `var unitlessNumbers = new Set("animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup columnCount columns flex flexGrow flexPositive flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart gridColumn gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight opacity order orphans scale tabSize widows zIndex zoom fillOpacity floodOpacity stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth WebKitBoxFlexGroup".split(" "));
[["Moz", "AnimationIterationCount BoxFlex BoxFlexGroup LineClamp"], ["ms", "AnimationIterationCount Flex Zoom FlexGrow FlexNegative FlexOrder FlexPositive FlexShrink GridColumn GridColumnSpan GridRow GridRowSpan"], ["Webkit", "AnimationIterationCount BoxFlex BoxOrdinalGroup ColumnCount Columns Flex FlexGrow FlexPositive FlexShrink LineClamp"]].forEach(p => {
  for (var a = p[1].split(" "), i = 0; i < a.length; i++) unitlessNumbers.add(p[0] + a[i]);
});
function setValueForStyle(`,
          'compact unitlessNumbers'
        )
        c = replaceLines(
          c,
          'var aliases = new Map([',
          '  ]),\n  isJavaScriptProtocol =',
          `var aliases = new Map([["htmlFor","for"],["crossOrigin","crossorigin"],["xmlnsXlink","xmlns:xlink"]]);
{
  var _as = "acceptCharset httpEquiv accentHeight alignmentBaseline arabicForm baselineShift capHeight clipPath clipRule colorInterpolation colorInterpolationFilters colorProfile colorRendering dominantBaseline enableBackground fillOpacity fillRule floodColor floodOpacity fontFamily fontSize fontSizeAdjust fontStretch fontStyle fontVariant fontWeight glyphName glyphOrientationHorizontal glyphOrientationVertical horizAdvX horizOriginX imageRendering letterSpacing lightingColor markerEnd markerMid markerStart maskType overlinePosition overlineThickness paintOrder panose-1 pointerEvents renderingIntent shapeRendering stopColor stopOpacity strikethroughPosition strikethroughThickness strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit strokeOpacity strokeWidth textAnchor textDecoration textRendering transformOrigin underlinePosition underlineThickness unicodeBidi unicodeRange unitsPerEm vAlphabetic vHanging vIdeographic vMathematical vectorEffect vertAdvY vertOriginX vertOriginY wordSpacing writingMode xHeight",
    _ak = _as.split(" "),
    _av = _as.replace(/[A-Z]/g, ch => "-" + ch.toLowerCase()).split(" ");
  for (var _ai = 0; _ai < _ak.length; _ai++) aliases.set(_ak[_ai], _av[_ai]);
}
var isJavaScriptProtocol =`,
          'compact aliases Map'
        )
        c = replaceLines(
          c,
          'var assign = Object.assign,\n  REACT_LEGACY_ELEMENT_TYPE = Symbol.for("react.element"),',
          'var REACT_CLIENT_REFERENCE = Symbol.for("react.client.reference");',
          `var assign = Object.assign,
  sym = s => Symbol.for("react." + s),
  REACT_LEGACY_ELEMENT_TYPE = sym("element"),
  REACT_ELEMENT_TYPE = sym("transitional.element"),
  REACT_PORTAL_TYPE = sym("portal"),
  REACT_FRAGMENT_TYPE = sym("fragment"),
  REACT_STRICT_MODE_TYPE = sym("strict_mode"),
  REACT_PROFILER_TYPE = sym("profiler"),
  REACT_CONSUMER_TYPE = sym("consumer"),
  REACT_CONTEXT_TYPE = sym("context"),
  REACT_FORWARD_REF_TYPE = sym("forward_ref"),
  REACT_SUSPENSE_TYPE = sym("suspense"),
  REACT_MEMO_TYPE = sym("memo"),
  REACT_LAZY_TYPE = sym("lazy"),
  REACT_ACTIVITY_TYPE = sym("activity"),
  REACT_MEMO_CACHE_SENTINEL = sym("memo_cache_sentinel"),
  REACT_VIEW_TRANSITION_TYPE = sym("view_transition"),
  REACT_RECOVERABLE_TYPE = sym("recoverable"),
  REACT_CLIENT_REFERENCE = sym("client.reference");
function getIteratorFn(v) {
  return null != v && "object" === typeof v && "function" === typeof v[Symbol.iterator] ? v[Symbol.iterator] : null;
}`,
          'compact Symbol.for'
        )
        c = replaceLines(
          c,
          'var ContextOnlyDispatcher = {',
          'function applyDerivedStateFromProps(',
          `function makeEffectEvent(ref) {
  return function () {
    if (0 !== (executionContext & 2)) throw Error(formatProdErrorMessage(440));
    return ref.impl.apply(void 0, arguments);
  };
}
function finishUseTransition(reducerFn) {
  var b = reducerFn(basicStateReducer)[0],
    start = updateWorkInProgressHook().memoizedState;
  return ["boolean" === typeof b ? b : useThenable(b), start];
}
var HooksDispatcherOnMount = {
    readContext,
    use,
    useCallback(callback, deps) {
      mountWorkInProgressHook().memoizedState = [callback, void 0 === deps ? null : deps];
      return callback;
    },
    useContext: readContext,
    useEffect: mountEffect,
    useImperativeHandle(ref, create, deps) {
      mountEffectImpl(4194308, 4, imperativeHandleEffect.bind(null, create, ref), null != deps ? deps.concat([ref]) : null);
    },
    useLayoutEffect(create, deps) {
      return mountEffectImpl(4194308, 4, create, deps);
    },
    useInsertionEffect(create, deps) {
      mountEffectImpl(4, 2, create, deps);
    },
    useMemo(nextCreate, deps) {
      var hook = mountWorkInProgressHook(),
        nextValue = nextCreate();
      hook.memoizedState = [nextValue, void 0 === deps ? null : deps];
      return nextValue;
    },
    useReducer(reducer, initialArg, init) {
      var hook = mountWorkInProgressHook(),
        initialState = void 0 !== init ? init(initialArg) : initialArg;
      hook.memoizedState = hook.baseState = initialState;
      reducer = { pending: null, lanes: 0, dispatch: null, lastRenderedReducer: reducer, lastRenderedState: initialState };
      hook.queue = reducer;
      return [hook.memoizedState, (reducer.dispatch = dispatchReducerAction.bind(null, currentlyRenderingFiber, reducer))];
    },
    useRef(initialValue) {
      return (mountWorkInProgressHook().memoizedState = { current: initialValue });
    },
    useState(initialState) {
      initialState = mountStateImpl(initialState);
      var queue = initialState.queue;
      return [initialState.memoizedState, (queue.dispatch = dispatchSetState.bind(null, currentlyRenderingFiber, queue))];
    },
    useDebugValue: mountDebugValue,
    useDeferredValue(value, initialValue) {
      return mountDeferredValueImpl(mountWorkInProgressHook(), value, initialValue);
    },
    useTransition() {
      var stateHook = startTransition.bind(null, currentlyRenderingFiber, mountStateImpl(!1).queue, !0, !1);
      mountWorkInProgressHook().memoizedState = stateHook;
      return [!1, stateHook];
    },
    useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
      var fiber = currentlyRenderingFiber,
        hook = mountWorkInProgressHook();
      if (isHydrating) {
        if (void 0 === getServerSnapshot) throw Error(formatProdErrorMessage(407));
        getServerSnapshot = getServerSnapshot();
      } else {
        getServerSnapshot = getSnapshot();
        if (null === workInProgressRoot) throw Error(formatProdErrorMessage(349));
        0 !== (workInProgressRootRenderLanes & 127) || pushStoreConsistencyCheck(fiber, getSnapshot, getServerSnapshot);
      }
      hook.memoizedState = getServerSnapshot;
      var inst = { value: getServerSnapshot, getSnapshot };
      hook.queue = inst;
      mountEffect(subscribeToStore.bind(null, fiber, inst, subscribe), [subscribe]);
      fiber.flags |= 2048;
      pushSimpleEffect(9, { destroy: void 0 }, updateStoreInstance.bind(null, fiber, inst, getServerSnapshot, getSnapshot), null);
      return getServerSnapshot;
    },
    useId() {
      var hook = mountWorkInProgressHook(),
        prefix = workInProgressRoot.identifierPrefix,
        c;
      return (hook.memoizedState = isHydrating
        ? "_" + prefix + "R_" + (treeContextId & ~(1 << (31 - clz32(treeContextId)))).toString(32) + treeContextOverflow + (0 < (c = localIdCounter++) ? "H" + c.toString(32) : "") + "_"
        : "_" + prefix + "r_" + (globalClientIdCounter++).toString(32) + "_");
    },
    useHostTransitionStatus,
    useFormState: mountActionState,
    useActionState: mountActionState,
    useOptimistic(passthrough) {
      var hook = mountWorkInProgressHook();
      hook.memoizedState = hook.baseState = passthrough;
      var queue = { pending: null, lanes: 0, dispatch: null, lastRenderedReducer: null, lastRenderedState: null };
      hook.queue = queue;
      return [passthrough, (queue.dispatch = dispatchOptimisticSetState.bind(null, currentlyRenderingFiber, !0, queue))];
    },
    useMemoCache,
    useCacheRefresh() {
      return (mountWorkInProgressHook().memoizedState = refreshCache.bind(null, currentlyRenderingFiber));
    },
    useEffectEvent(callback) {
      var ref = { impl: callback };
      mountWorkInProgressHook().memoizedState = ref;
      return makeEffectEvent(ref);
    }
  },
  ContextOnlyDispatcher = { ...HooksDispatcherOnMount },
  HooksDispatcherOnUpdate = {
    ...HooksDispatcherOnMount,
    useCallback: updateCallback,
    useEffect: updateEffect,
    useImperativeHandle: updateImperativeHandle,
    useInsertionEffect: updateInsertionEffect,
    useLayoutEffect: updateLayoutEffect,
    useMemo: updateMemo,
    useReducer: updateReducer,
    useRef: updateRef,
    useState: () => updateReducer(basicStateReducer),
    useDeferredValue(value, initialValue) {
      var hook = updateWorkInProgressHook(),
        prevState = currentHook.memoizedState;
      return updateDeferredValueImpl(hook, prevState.value, prevState.isInitial, value, initialValue);
    },
    useTransition: () => finishUseTransition(updateReducer),
    useSyncExternalStore: updateSyncExternalStore,
    useId: updateId,
    useFormState: updateActionState,
    useActionState: updateActionState,
    useOptimistic: (passthrough, reducer) => updateOptimisticImpl(updateWorkInProgressHook(), currentHook, passthrough, reducer),
    useCacheRefresh: updateRefresh,
    useEffectEvent: updateEvent
  },
  HooksDispatcherOnRerender = {
    ...HooksDispatcherOnUpdate,
    useReducer: rerenderReducer,
    useState: () => rerenderReducer(basicStateReducer),
    useDeferredValue(value, initialValue) {
      var hook = updateWorkInProgressHook();
      if (null === currentHook) return mountDeferredValueImpl(hook, value, initialValue);
      var prevState = currentHook.memoizedState;
      return updateDeferredValueImpl(hook, prevState.value, prevState.isInitial, value, initialValue);
    },
    useTransition: () => finishUseTransition(rerenderReducer),
    useFormState: rerenderActionState,
    useActionState: rerenderActionState,
    useOptimistic(passthrough, reducer) {
      var hook = updateWorkInProgressHook();
      if (null !== currentHook) return updateOptimisticImpl(hook, currentHook, passthrough, reducer);
      hook.baseState = passthrough;
      return [passthrough, hook.queue.dispatch];
    }
  };
for (var _hk in ContextOnlyDispatcher)
  "readContext" !== _hk && "use" !== _hk && (ContextOnlyDispatcher[_hk] = throwInvalidHookError);
function applyDerivedStateFromProps(`,
          'compact HooksDispatcher tables'
        )
        c = replaceExact(
          c,
          `function updateEvent(callback) {
  var ref = updateWorkInProgressHook().memoizedState;
  useEffectEventImpl({ ref: ref, nextImpl: callback });
  return function () {
    if (0 !== (executionContext & 2)) throw Error(formatProdErrorMessage(440));
    return ref.impl.apply(void 0, arguments);
  };
}`,
          `function updateEvent(callback) {
  var ref = updateWorkInProgressHook().memoizedState;
  useEffectEventImpl({ ref, nextImpl: callback });
  return makeEffectEvent(ref);
}`,
          'dedup updateEvent closure'
        )
        c = c
          .replaceAll('Node.DOCUMENT_POSITION_DISCONNECTED', '1')
          .replaceAll('Node.DOCUMENT_POSITION_PRECEDING', '2')
          .replaceAll('Node.DOCUMENT_POSITION_FOLLOWING', '4')
          .replaceAll('Node.DOCUMENT_POSITION_CONTAINS', '8')
          .replaceAll('Node.DOCUMENT_POSITION_CONTAINED_BY', '16')
          .replaceAll('Node.DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC', '32')
        c = replaceLines(
          c,
          '            switch (error.name) {\n              case "InvalidStateError":',
          '          null !== error && errorCallback(error);',
          `            "InvalidStateError" === error.name &&
              /^(Transition was aborted because of invalid state|Skipp(ed|ing) [Vv]iew ?[Tt]ransition|View transition was skipped)/.test(error.message) &&
              (error = null);
          null !== error && errorCallback(error);`,
          'compact ViewTransition InvalidStateError messages'
        )
        c = replaceLines(
          c,
          '        var SyntheticEventCtor = SyntheticEvent,\n          reactEventType = domEventName;\n        switch (domEventName) {',
          '        var inCapturePhase = 0 !== (eventSystemFlags & 4),',
          `        if (("keypress" === domEventName && 0 === getEventCharCode(nativeEvent)) || ("click" === domEventName && 2 === nativeEvent.button)) break a;
        var SyntheticEventCtor = eventCtorMap[domEventName] || SyntheticEvent,
          reactEventType = "focusin" === domEventName ? "focus" : "focusout" === domEventName ? "blur" : domEventName;
        var inCapturePhase = 0 !== (eventSystemFlags & 4),`,
          'replace 87-line eventCtor switch with O(1) map'
        )
        // Single-occurrence unified Event Table (builds topLevelEventsToReactNames, eventCtorMap, eventPriorityMap, mediaEventTypes, nonDelegatedEvents, discreteReplayableEvents with ZERO duplicated event names!)
        c = replaceLines(
          c,
          'for (\n  var i$jscomp$inline_1657 = 0;',
          'function processDispatchQueue(dispatchQueue, eventSystemFlags) {',
          `var eventCtorMap = Object.create(null),
  eventPriorityMap = Object.create(null),
  mediaEventTypes = [],
  nonDelegatedEvents = new Set(),
  discreteReplayableEvents = [],
  _et = [
    1, 0, 8, "abort canPlay canPlayThrough durationChange emptied encrypted ended error loadedData loadedMetadata loadStart playing progress seeking stalled suspend timeUpdate waiting",
    1, SyntheticAnimationEvent, 0, "animationCancel animationEnd animationIteration animationStart",
    1, SyntheticMouseEvent, 5, "auxClick click contextMenu mouseDown mouseUp",
    1, SyntheticToggleEvent, 17, "beforeToggle toggle",
    1, 0, 17, "cancel close invalid",
    1, SyntheticClipboardEvent, 5, "copy cut paste",
    1, SyntheticDragEvent, 2, "drag dragEnter dragExit dragLeave dragOver",
    1, SyntheticDragEvent, 5, "dragEnd dragStart drop",
    1, 0, 1, "fullscreenChange fullscreenError",
    1, SyntheticPointerEvent, 0, "gotPointerCapture lostPointerCapture",
    1, 0, 5, "input reset",
    1, SyntheticKeyboardEvent, 5, "keyDown keyPress keyUp",
    1, 0, 16, "load",
    1, SyntheticMouseEvent, 2, "mouseMove mouseOut mouseOver",
    1, 0, 9, "pause play rateChange seeked volumeChange",
    1, SyntheticPointerEvent, 5, "pointerCancel pointerDown pointerUp",
    1, SyntheticPointerEvent, 2, "pointerMove pointerOut pointerOver",
    1, 0, 10, "resize",
    1, SyntheticUIEvent, 18, "scroll",
    1, SyntheticUIEvent, 16, "scrollEnd",
    1, SyntheticSubmitEvent, 1, "submit",
    1, SyntheticTouchEvent, 5, "touchCancel touchEnd touchStart",
    1, SyntheticTouchEvent, 2, "touchMove",
    1, SyntheticTransitionEvent, 0, "transitionCancel transitionEnd transitionRun transitionStart",
    1, SyntheticWheelEvent, 2, "wheel",
    0, SyntheticMouseEvent, 5, "dblclick",
    0, SyntheticFocusEvent, 1, "focusin focusout beforeblur afterblur",
    0, 0, 5, "change textInput compositionstart compositionend",
    0, 0, 1, "selectionchange compositionupdate beforeinput blur focus hashchange popstate select selectstart",
    0, 0, 2, "mouseenter mouseleave pointerenter pointerleave"
  ];
for (var _ei = 0; _ei < _et.length; _ei += 4)
  for (var _sf = _et[_ei], _ec = _et[_ei + 1], _fl = _et[_ei + 2], _a = _et[_ei + 3].split(" "), _i = 0; _i < _a.length; _i++) {
    var _ev = _a[_i], _dm = _sf ? _ev.toLowerCase() : _ev;
    _sf && registerSimpleEvent(_dm, "on" + _ev[0].toUpperCase() + _ev.slice(1));
    _ec && (eventCtorMap[_dm] = _ec);
    _fl & 1 ? (eventPriorityMap[_dm] = 2) : _fl & 2 && (eventPriorityMap[_dm] = 8);
    _fl & 4 && discreteReplayableEvents.push(_dm);
    _fl & 8 && (mediaEventTypes.push(_dm), nonDelegatedEvents.add(_dm));
    _fl & 16 && nonDelegatedEvents.add(_dm);
  }
registerSimpleEvent("dblclick", "onDoubleClick");
registerSimpleEvent("focusin", "onFocus");
registerSimpleEvent("focusout", "onBlur");
registerDirectEvent("onMouseEnter", ["mouseout", "mouseover"]);
registerDirectEvent("onMouseLeave", ["mouseout", "mouseover"]);
registerDirectEvent("onPointerEnter", ["pointerout", "pointerover"]);
registerDirectEvent("onPointerLeave", ["pointerout", "pointerover"]);
registerTwoPhaseEvent("onChange", "change click focusin focusout input keydown keyup selectionchange".split(" "));
registerTwoPhaseEvent("onSelect", "focusout contextmenu dragend focusin keydown keyup mousedown mouseup selectionchange".split(" "));
registerTwoPhaseEvent("onBeforeInput", ["compositionend", "keypress", "textInput", "paste"]);
for (var _ce of ["End", "Start", "Update"])
  registerTwoPhaseEvent("onComposition" + _ce, ("composition" + _ce.toLowerCase() + " focusout keydown keypress keyup mousedown").split(" "));
function processDispatchQueue(dispatchQueue, eventSystemFlags) {`,
          'unified single-occurrence event table'
        )
        c = replaceLines(
          c,
          'function getEventPriority(domEventName) {',
          'var hasScheduledReplayAttempt = !1,',
          `function getEventPriority(domEventName) {
  var p = eventPriorityMap[domEventName];
  if (p) return p;
  if ("message" === domEventName) {
    p = getCurrentPriorityLevel();
    return p === ImmediatePriority ? 2 : p === UserBlockingPriority ? 8 : p === IdlePriority ? 268435456 : 32;
  }
  return 32;
}
var hasScheduledReplayAttempt = !1,`,
          'O(1) eventPriorityMap lookup'
        )
        c = replaceLines(
          c,
          'var supportedInputTypes = {',
          'function isTextInputElement(elem) {',
          `var supportedInputTypesRe = /^(color|date(time(-local)?)?|email|month|number|password|range|search|tel|text|time|url|week)$/;\nfunction isTextInputElement(elem) {`,
          'compact supportedInputTypes'
        )
        c = replaceExact(
          c,
          '!!supportedInputTypes[elem.type]',
          'supportedInputTypesRe.test(elem.type)',
          'use supportedInputTypesRe'
        )
        return c
      },
    },

    // PASS 4: Algorithmic & Structural Deduplication + fail()
    {
      name: '4. Structural dedup (iterators, events, setProp, Float, fail)',
      run(c) {
        c = replaceLines(
          c,
          '  function reconcileChildrenIterator(',
          '  function reconcileChildFibersImpl(',
          `  function reconcileChildrenIterator(returnFiber, currentFirstChild, newChildren, lanes) {
    if (null == newChildren) throw Error(formatProdErrorMessage(151));
    for (var arr = [], step; !(step = newChildren.next()).done; ) arr.push(step.value);
    return reconcileChildrenArray(returnFiber, currentFirstChild, arr, lanes);
  }
  function reconcileChildFibersImpl(`,
          'unify reconcileChildrenIterator'
        )
        c = replaceLines(
          c,
          'function processDispatchQueue(dispatchQueue, eventSystemFlags) {',
          'function listenToNonDelegatedEvent(domEventName, targetElement) {',
          `function processDispatchQueue(dispatchQueue, eventSystemFlags) {
  var isCap = 0 !== (eventSystemFlags & 4);
  for (var i = 0; i < dispatchQueue.length; i++) {
    var item = dispatchQueue[i],
      event = item.event,
      listeners = item.listeners,
      prev = void 0,
      len = listeners.length,
      step = isCap ? -1 : 1;
    for (var j = isCap ? len - 1 : 0; 0 <= j && j < len; j += step) {
      var l = listeners[j],
        inst = l.instance;
      if (inst !== prev && event.isPropagationStopped()) break;
      event.currentTarget = l.currentTarget;
      try { l.listener(event); } catch (error) { reportGlobalError(error); }
      event.currentTarget = null;
      prev = inst;
    }
  }
}
function listenToNonDelegatedEvent(domEventName, targetElement) {`,
          'dedup processDispatchQueue'
        )
        c = replaceExact(
          c,
          `      } else
        "function" === typeof prevValue &&
          ("formAction" === key
            ? ("input" !== tag &&
                setProp(domElement, tag, "name", props.name, props, null),
              setProp(
                domElement,
                tag,
                "formEncType",
                props.formEncType,
                props,
                null
              ),
              setProp(
                domElement,
                tag,
                "formMethod",
                props.formMethod,
                props,
                null
              ),
              setProp(
                domElement,
                tag,
                "formTarget",
                props.formTarget,
                props,
                null
              ))
            : (setProp(domElement, tag, "encType", props.encType, props, null),
              setProp(domElement, tag, "method", props.method, props, null),
              setProp(domElement, tag, "target", props.target, props, null)));`,
          `      } else if ("function" === typeof prevValue)
        for (var _fk of "formAction" === key
          ? "input" !== tag ? ["name", "formEncType", "formMethod", "formTarget"] : ["formEncType", "formMethod", "formTarget"]
          : ["encType", "method", "target"])
          setProp(domElement, tag, _fk, props[_fk], props, null);`,
          'compact setProp formAction reset'
        )
        c = replaceLines(
          c,
          '    case "xlinkActuate":',
          '    case "is":',
          `    case "xlinkActuate":
    case "xlinkArcrole":
    case "xlinkRole":
    case "xlinkShow":
    case "xlinkTitle":
    case "xlinkType":
      setValueForNamespacedAttribute(domElement, "http://www.w3.org/1999/xlink", "xlink:" + key.slice(5).toLowerCase(), value);
      break;
    case "xmlBase":
    case "xmlLang":
    case "xmlSpace":
      setValueForNamespacedAttribute(domElement, "http://www.w3.org/XML/1998/namespace", "xml:" + key.slice(3).toLowerCase(), value);
      break;
    case "is":`,
          'compact setProp xlink/xml'
        )
        c = replaceExact(
          c,
          `    case "multiple":
      domElement.multiple =
        value && "function" !== typeof value && "symbol" !== typeof value;
      break;
    case "muted":
      domElement.muted =
        value && "function" !== typeof value && "symbol" !== typeof value;
      break;`,
          `    case "multiple":
    case "muted":
      domElement[key] = value && "function" !== typeof value && "symbol" !== typeof value;
      break;`,
          'merge multiple/muted'
        )
        c = replaceLines(
          c,
          'function setPropOnCustomElement(domElement, tag, key, value, props, prevValue) {',
          'function setInitialProperties(domElement, tag, props) {',
          `function setPropOnCustomElement(domElement, tag, key, value, props, prevValue) {
  switch (key) {
    case "style":
    case "dangerouslySetInnerHTML":
    case "children":
    case "onScroll":
    case "onScrollEnd":
    case "onClick":
    case "suppressContentEditableWarning":
    case "suppressHydrationWarning":
    case "innerHTML":
    case "ref":
    case "innerText":
    case "textContent":
      return setProp(domElement, tag, key, value, props, prevValue);
  }
  if (!registrationNameDependencies.hasOwnProperty(key)) {
    if ("o" === key[0] && "n" === key[1]) {
      var cap = key.endsWith("Capture"),
        evName = key.slice(2, cap ? key.length - 7 : void 0),
        oldProps = domElement[internalPropsKey],
        oldVal = oldProps ? oldProps[key] : null;
      "function" === typeof oldVal && domElement.removeEventListener(evName, oldVal, cap);
      if ("function" === typeof value) {
        "function" !== typeof oldVal && null !== oldVal && (key in domElement ? (domElement[key] = null) : domElement.removeAttribute(key));
        domElement.addEventListener(evName, value, cap);
        return;
      }
    }
    viewTransitionMutationContext = !0;
    key in domElement ? (domElement[key] = value) : !0 === value ? domElement.setAttribute(key, "") : setValueForAttribute(domElement, key, value);
  }
}
function setInitialProperties(domElement, tag, props) {`,
          'dedup setPropOnCustomElement'
        )
        c = replaceLines(
          c,
          'function restoreViewTransitionName(instance, props) {',
          'function createMeasurement(rect, computedStyle, element) {',
          `function getStyleProp(s, a, b) {
  var v = s ? (s.hasOwnProperty(a) ? s[a] : b && s.hasOwnProperty(b) ? s[b] : null) : null;
  return null == v || "boolean" === typeof v ? "" : v;
}
function restoreViewTransitionName(instance, props) {
  instance = instance.style;
  props = props.style;
  instance.viewTransitionName = ("" + getStyleProp(props, "viewTransitionName", "view-transition-name")).trim();
  instance.viewTransitionClass = ("" + getStyleProp(props, "viewTransitionClass", "view-transition-class")).trim();
  if ("inline-block" === instance.display) {
    if (null == props) instance.display = instance.margin = "";
    else {
      instance.display = getStyleProp(props, "display");
      var m = props.margin;
      null != m
        ? (instance.margin = m)
        : ((instance.marginTop = getStyleProp(props, "marginTop", "margin-top")),
          (instance.marginBottom = getStyleProp(props, "marginBottom", "margin-bottom")));
    }
  }
}
function createMeasurement(rect, computedStyle, element) {`,
          'dedup restoreViewTransitionName'
        )
        c = replaceLines(
          c,
          'function preloadModule(href, options) {',
          'function preinitStyle(href, precedence, options) {',
          `function createStylesheetLink(doc, linkProps) {
  var link = doc.createElement("link");
  markNodeAsHoistable(link);
  link._p = new Promise((r, j) => { link.onload = r; link.onerror = j; });
  setInitialProperties(link, "link", linkProps);
  return link;
}
function preloadModule(href, options) {
  previousDispatcher.m(href, options);
  var ownerDocument = globalDocument;
  if (ownerDocument && href) {
    var as = options && "string" === typeof options.as ? options.as : "script",
      preloadSelector = 'link[rel="modulepreload"][as="' + escapeSelectorAttributeValueInsideDoubleQuotes(as) + '"][href="' + escapeSelectorAttributeValueInsideDoubleQuotes(href) + '"]',
      isScriptLike = /^(audio|paint|service|shared)?work(er|let)$|^script$/.test(as),
      key = isScriptLike ? getScriptKey(href) : preloadSelector;
    if (
      !preloadPropsMap.has(key) &&
      ((href = assign({ rel: "modulepreload", href }, options)),
      preloadPropsMap.set(key, href),
      null === ownerDocument.querySelector(preloadSelector) &&
        !(isScriptLike && ownerDocument.querySelector(getScriptSelectorFromKey(key))))
    ) {
      as = ownerDocument.createElement("link");
      setInitialProperties(as, "link", href);
      markNodeAsHoistable(as);
      ownerDocument.head.appendChild(as);
    }
  }
}
function preinitStyle(href, precedence, options) {`,
          'dedup preloadModule + createStylesheetLink'
        )
        // Use createStylesheetLink inside preinitStyle, acquireResource, suspendResource
        c = replaceExact(
          c,
          `        var link = (resource = ownerDocument.createElement("link"));
        markNodeAsHoistable(link);
        setInitialProperties(link, "link", href);
        link._p = new Promise(function (resolve, reject) {
          link.onload = resolve;
          link.onerror = reject;
        });`,
          `        var link = (resource = createStylesheetLink(ownerDocument, href));`,
          'use createStylesheetLink in preinitStyle'
        )
        c = replaceExact(
          c,
          `        instance$274 = (
          hoistableRoot.ownerDocument || hoistableRoot
        ).createElement("link");
        markNodeAsHoistable(instance$274);
        var linkInstance = instance$274;
        linkInstance._p = new Promise(function (resolve, reject) {
          linkInstance.onload = resolve;
          linkInstance.onerror = reject;
        });
        setInitialProperties(instance$274, "link", instance);`,
          `        instance$274 = createStylesheetLink(hoistableRoot.ownerDocument || hoistableRoot, instance);`,
          'use createStylesheetLink in acquireResource'
        )
        c = replaceExact(
          c,
          `      instance = instance.createElement("link");
      markNodeAsHoistable(instance);
      var linkInstance = instance;
      linkInstance._p = new Promise(function (resolve, reject) {
        linkInstance.onload = resolve;
        linkInstance.onerror = reject;
      });
      setInitialProperties(instance, "link", props);`,
          `      instance = createStylesheetLink(instance, props);`,
          'use createStylesheetLink in suspendResource'
        )
        c = replaceLines(
          c,
          'function preinitScript(src, options) {',
          'function getResource(type, currentProps, pendingProps, currentResource) {',
          `function preinitScriptImpl(src, options, isModule) {
  var ownerDocument = globalDocument;
  if (ownerDocument && src) {
    var scripts = getResourcesFromRoot(ownerDocument).hoistableScripts,
      key = getScriptKey(src);
    if (!scripts.get(key)) {
      var resource = ownerDocument.querySelector(getScriptSelectorFromKey(key));
      if (!resource) {
        src = assign(isModule ? { src, async: !0, type: "module" } : { src, async: !0 }, options);
        (options = preloadPropsMap.get(key)) && adoptPreloadPropsForScript(src, options);
        resource = ownerDocument.createElement("script");
        markNodeAsHoistable(resource);
        setInitialProperties(resource, "link", src);
        ownerDocument.head.appendChild(resource);
      }
      scripts.set(key, { type: "script", instance: resource, count: 1, state: null });
    }
  }
}
function preinitScript(src, options) { previousDispatcher.X(src, options); preinitScriptImpl(src, options, !1); }
function preinitModuleScript(src, options) { previousDispatcher.M(src, options); preinitScriptImpl(src, options, !0); }
function getResource(type, currentProps, pendingProps, currentResource) {`,
          'dedup preinitScript & preinitModuleScript'
        )
        c = replaceLines(
          c,
          'function adoptPreloadPropsForStylesheet(stylesheetProps, preloadProps) {',
          'var tagCaches = null;',
          `function adoptCommonPreload(a, b, k) { a.crossOrigin ??= b.crossOrigin; a.referrerPolicy ??= b.referrerPolicy; a[k] ??= b[k]; }
function adoptPreloadPropsForStylesheet(a, b) { adoptCommonPreload(a, b, "title"); }
function adoptPreloadPropsForScript(a, b) { adoptCommonPreload(a, b, "integrity"); }
var tagCaches = null;`,
          'dedup adoptPreloadProps*'
        )
        c = replaceLines(
          c,
          'function ViewTransitionPseudoElement(pseudo, name) {',
          'function createViewTransitionInstance(name) {',
          `class ViewTransitionPseudoElement {
  constructor(pseudo, name) {
    this._scope = document.documentElement;
    this._selector = "::view-transition-" + pseudo + "(" + name + ")";
  }
  animate(keyframes, options) {
    options = "number" === typeof options ? { duration: options } : assign({}, options);
    options.pseudoElement = this._selector;
    return this._scope.animate(keyframes, options);
  }
  getAnimations() {
    return this._scope.getAnimations({ subtree: !0 }).filter(a => {
      var e = a.effect;
      return null !== e && e.target === this._scope && e.pseudoElement === this._selector;
    });
  }
  getComputedStyle() { return getComputedStyle(this._scope, this._selector); }
}
function createViewTransitionInstance(name) {`,
          'ViewTransitionPseudoElement ES6 class'
        )
        c = replaceExact(
          c,
          `function formatProdErrorMessage(code) {
  var url = "https://react.dev/errors/" + code;
  if (1 < arguments.length) {
    url += "?args[]=" + encodeURIComponent(arguments[1]);
    for (var i = 2; i < arguments.length; i++)
      url += "&args[]=" + encodeURIComponent(arguments[i]);
  }
  return (
    "Minified React error #" +
    code +
    "; visit " +
    url +
    " for the full message or use the non-minified dev environment for full errors and additional helpful warnings."
  );
}`,
          `function formatProdErrorMessage(code, ...args) {
  return "Minified React error #" + code + "; visit https://react.dev/errors/" + code + (args.length ? "?args[]=" + args.map(encodeURIComponent).join("&args[]=") : "") + " for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";
}
function fail(code, ...args) { throw Error(formatProdErrorMessage(code, ...args)); }`,
          'compact formatProdErrorMessage & fail()'
        )
        {
          const marker = 'throw Error(formatProdErrorMessage('
          let out = '',
            pos = 0
          while (true) {
            const i = c.indexOf(marker, pos)
            if (i === -1) {
              out += c.slice(pos)
              break
            }
            if (c.slice(i - 40, i).includes('function fail(')) {
              out += c.slice(pos, i + marker.length)
              pos = i + marker.length
              continue
            }
            let depth = 1,
              k = i + marker.length
            while (k < c.length && depth > 0) {
              if (c[k] === '(') depth++
              else if (c[k] === ')') depth--
              k++
            }
            if (c[k] !== ')') throw new Error("Expected ')' at " + k)
            out += c.slice(pos, i) + 'fail(' + c.slice(i + marker.length, k)
            pos = k + 1
          }
          c = out
        }

        return c
      },
    },

    // PASS 5: Deep structural dedup (ClassComp, Root API, FragmentInstance, setInitialProperties/updateProperties, Hydration replay queue, Commit helpers)
    {
      name: '5. Deep dedup (Class, Props, Hydration queue, Commit, Frag)',
      run(c) {
        // 5a. Deduplicate updateClassComponent
        c = replaceLines(
          c,
          'function updateClassComponent(',
          'function mountHostRootWithoutHydrating(',
          `function readClassContext(Component) {
  var ct = Component.contextType;
  return "object" === typeof ct && null !== ct ? readContext(ct) : emptyContextObject;
}
function updateClassComponent(current, workInProgress, Component, nextProps, renderLanes) {
  prepareToReadContext(workInProgress);
  var instance = workInProgress.stateNode,
    shouldUpdate;
  if (null === instance) {
    var ctx = readClassContext(Component);
    instance = new Component(nextProps, ctx);
    workInProgress.memoizedState = null != instance.state ? instance.state : null;
    instance.updater = classComponentUpdater;
    workInProgress.stateNode = instance;
    instance._reactInternals = workInProgress;
    instance.props = nextProps;
    instance.state = workInProgress.memoizedState;
    instance.refs = {};
    initializeUpdateQueue(workInProgress);
    instance.context = readClassContext(Component);
    instance.state = workInProgress.memoizedState;
    var gdsfp = Component.getDerivedStateFromProps;
    "function" === typeof gdsfp && (applyDerivedStateFromProps(workInProgress, Component, gdsfp, nextProps), (instance.state = workInProgress.memoizedState));
    "function" === typeof gdsfp ||
      "function" === typeof instance.getSnapshotBeforeUpdate ||
      ("function" !== typeof instance.UNSAFE_componentWillMount && "function" !== typeof instance.componentWillMount) ||
      ((ctx = instance.state),
      "function" === typeof instance.componentWillMount && instance.componentWillMount(),
      "function" === typeof instance.UNSAFE_componentWillMount && instance.UNSAFE_componentWillMount(),
      ctx !== instance.state && classComponentUpdater.enqueueReplaceState(instance, instance.state, null),
      processUpdateQueue(workInProgress, nextProps, instance, renderLanes),
      suspendIfUpdateReadFromEntangledAsyncAction(),
      (instance.state = workInProgress.memoizedState));
    "function" === typeof instance.componentDidMount && (workInProgress.flags |= 4194308);
    shouldUpdate = !0;
  } else {
    var isUpdate = null !== current;
    isUpdate && cloneUpdateQueue(current, workInProgress);
    var unresolvedOldProps = workInProgress.memoizedProps,
      oldProps = resolveClassComponentProps(Component, unresolvedOldProps);
    instance.props = oldProps;
    var oldCtx = instance.context,
      nextCtx = readClassContext(Component),
      gdsfp2 = Component.getDerivedStateFromProps,
      hasNewLifecycles = "function" === typeof gdsfp2 || "function" === typeof instance.getSnapshotBeforeUpdate,
      propsChanged = workInProgress.pendingProps !== unresolvedOldProps;
    hasNewLifecycles ||
      ("function" !== typeof instance.UNSAFE_componentWillReceiveProps && "function" !== typeof instance.componentWillReceiveProps) ||
      ((propsChanged || oldCtx !== nextCtx) && callComponentWillReceiveProps(workInProgress, instance, nextProps, nextCtx));
    hasForceUpdate = !1;
    var oldState = workInProgress.memoizedState;
    instance.state = oldState;
    processUpdateQueue(workInProgress, nextProps, instance, renderLanes);
    suspendIfUpdateReadFromEntangledAsyncAction();
    var newState = workInProgress.memoizedState,
      ctxChanged = isUpdate && null !== current.dependencies && checkIfContextChanged(current.dependencies),
      markBailoutFlags = () => {
        if (isUpdate) {
          if (unresolvedOldProps !== current.memoizedProps || oldState !== current.memoizedState) {
            "function" === typeof instance.componentDidUpdate && (workInProgress.flags |= 4);
            "function" === typeof instance.getSnapshotBeforeUpdate && (workInProgress.flags |= 1024);
          }
        } else "function" === typeof instance.componentDidMount && (workInProgress.flags |= 4194308);
      };
    if (propsChanged || oldState !== newState || hasForceUpdate || ctxChanged) {
      "function" === typeof gdsfp2 && (applyDerivedStateFromProps(workInProgress, Component, gdsfp2, nextProps), (newState = workInProgress.memoizedState));
      shouldUpdate = hasForceUpdate || checkShouldComponentUpdate(workInProgress, Component, oldProps, nextProps, oldState, newState, nextCtx) || ctxChanged;
      if (shouldUpdate) {
        if (isUpdate) {
          hasNewLifecycles || (
            "function" === typeof instance.componentWillUpdate && instance.componentWillUpdate(nextProps, newState, nextCtx),
            "function" === typeof instance.UNSAFE_componentWillUpdate && instance.UNSAFE_componentWillUpdate(nextProps, newState, nextCtx)
          );
          "function" === typeof instance.componentDidUpdate && (workInProgress.flags |= 4);
          "function" === typeof instance.getSnapshotBeforeUpdate && (workInProgress.flags |= 1024);
        } else {
          hasNewLifecycles || (
            "function" === typeof instance.componentWillMount && instance.componentWillMount(),
            "function" === typeof instance.UNSAFE_componentWillMount && instance.UNSAFE_componentWillMount()
          );
          "function" === typeof instance.componentDidMount && (workInProgress.flags |= 4194308);
        }
      } else {
        markBailoutFlags();
        workInProgress.memoizedProps = nextProps;
        workInProgress.memoizedState = newState;
      }
      instance.props = nextProps;
      instance.state = newState;
      instance.context = nextCtx;
    } else {
      markBailoutFlags();
      shouldUpdate = !1;
    }
  }
  markRef(current, workInProgress);
  var didCaptureError = 0 !== (workInProgress.flags & 128);
  if (shouldUpdate || didCaptureError) {
    instance = workInProgress.stateNode;
    var nextChildren = didCaptureError && "function" !== typeof Component.getDerivedStateFromError ? null : instance.render();
    workInProgress.flags |= 1;
    null !== current && didCaptureError
      ? ((workInProgress.child = reconcileChildFibers(workInProgress, current.child, null, renderLanes)),
        (workInProgress.child = reconcileChildFibers(workInProgress, null, nextChildren, renderLanes)))
      : reconcileChildren(current, workInProgress, nextChildren, renderLanes);
    workInProgress.memoizedState = instance.state;
    return workInProgress.child;
  }
  return bailoutOnAlreadyFinishedWork(current, workInProgress, renderLanes);
}
function mountHostRootWithoutHydrating(`,
          'dedup updateClassComponent'
        )

        // 5b. Deduplicate insertOrAppendPlacementNode* + getBodyParent + commitDeletionEffectsOnFiber
        c = replaceLines(
          c,
          'function insertOrAppendPlacementNodeIntoContainer(',
          'function commitHostSingletonAcquisition(finishedWork) {',
          `function getBodyParent(p) {
  return 9 === p.nodeType ? p.body : "HTML" === p.nodeName ? p.ownerDocument.body : p;
}
function insertOrAppendImpl(node, before, parent, parentFragmentInstances, isContainer) {
  var tag = node.tag;
  if (5 === tag || 6 === tag) {
    var inst = node.stateNode;
    if (isContainer) {
      if (before) {
        if (8 === parent.nodeType) parent.parentNode.insertBefore(inst, before);
        else parent.insertBefore(inst, before);
      } else if (8 === parent.nodeType) {
        var pn = parent.parentNode;
        pn.insertBefore(inst, parent);
        null != parent._reactRootContainer || null !== pn.onclick || (pn.onclick = noop$1);
      } else {
        var bp = getBodyParent(parent);
        bp.appendChild(inst);
        null != parent._reactRootContainer || null !== bp.onclick || (bp.onclick = noop$1);
      }
    } else before ? parent.insertBefore(inst, before) : parent.appendChild(inst);
    commitNewChildToFragmentInstances(node, parentFragmentInstances);
    viewTransitionMutationContext = !0;
  } else if (4 !== tag) {
    if (27 === tag) {
      commitNewChildToFragmentInstances(node, parentFragmentInstances);
      parentFragmentInstances = null;
      if (isSingletonScope(node.type)) { parent = node.stateNode; if (isContainer) before = null; }
    }
    for (node = node.child; null !== node; node = node.sibling)
      insertOrAppendImpl(node, before, parent, parentFragmentInstances, isContainer);
  }
}
function insertOrAppendPlacementNodeIntoContainer(n, b, p, f) { insertOrAppendImpl(n, b, p, f, !0); }
function insertOrAppendPlacementNode(n, b, p, f) { insertOrAppendImpl(n, b, p, f, !1); }
function commitHostSingletonAcquisition(finishedWork) {`,
          'unify insertOrAppendPlacementNode*'
        )
        c = replaceLines(
          c,
          '    case 5:\n      offscreenSubtreeWasHidden ||\n        safelyDetachRef(deletedFiber, nearestMountedAncestor),',
          '    case 4:\n      prevHostParent = hostParent;',
          `    case 5:
      offscreenSubtreeWasHidden || safelyDetachRef(deletedFiber, nearestMountedAncestor);
    case 6:
      commitFragmentInstanceDeletionEffects(deletedFiber);
      prevHostParent = hostParent;
      prevHostParentIsContainer = hostParentIsContainer;
      hostParent = null;
      recursivelyTraverseDeletionEffects(finishedRoot, nearestMountedAncestor, deletedFiber);
      hostParent = prevHostParent;
      hostParentIsContainer = prevHostParentIsContainer;
      if (null !== hostParent)
        try {
          (hostParentIsContainer ? getBodyParent(hostParent) : hostParent).removeChild(deletedFiber.stateNode);
          viewTransitionMutationContext = !0;
        } catch (error) {
          captureCommitPhaseError(deletedFiber, nearestMountedAncestor, error);
        }
      break;
    case 18:
      if (null !== hostParent) {
        clearHydrationBoundary(hostParentIsContainer ? getBodyParent(hostParent) : hostParent, deletedFiber.stateNode);
        hostParentIsContainer && retryIfBlockedOn(hostParent);
      }
      break;
    case 4:
      prevHostParent = hostParent;`,
          'dedup commitDeletionEffectsOnFiber case 5/6/18'
        )

        // 5c. Compact setInitialProperties & updateProperties (preserving fast path for div/span/svg/path/a/g/p/li!)
        c = replaceLines(
          c,
          'function setInitialProperties(domElement, tag, props) {',
          'function isLikelyStaticResource(initiatorType) {',
          `function listenNonDel(el, evs) {
  for (var e of evs) listenToNonDelegatedEvent(e, el);
}
function setInitialProperties(domElement, tag, props) {
  var k, v;
  switch (tag) {
    case "div": case "span": case "svg": case "path": case "a": case "g": case "p": case "li":
      break;
    case "img":
      listenNonDel(domElement, ["error", "load"]);
      var hasSrc = !1, hasSrcSet = !1;
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "src" === k ? (hasSrc = !0) : "srcSet" === k ? (hasSrcSet = !0) : "children" === k || "dangerouslySetInnerHTML" === k ? fail(137, tag) : setProp(domElement, tag, k, v, props, null);
      hasSrcSet && setProp(domElement, tag, "srcSet", props.srcSet, props, null);
      hasSrc && setProp(domElement, tag, "src", props.src, props, null);
      return;
    case "input":
      listenToNonDelegatedEvent("invalid", domElement);
      var iName = null, iType = null, iVal = null, iDefVal = null, iChk = null, iDefChk = null;
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          switch (k) {
            case "name": iName = v; break;
            case "type": iType = v; break;
            case "checked": iChk = v; break;
            case "defaultChecked": iDefChk = v; break;
            case "value": iVal = v; break;
            case "defaultValue": iDefVal = v; break;
            case "children": case "dangerouslySetInnerHTML": fail(137, tag); break;
            default: setProp(domElement, tag, k, v, props, null);
          }
      initInput(domElement, iVal, iDefVal, iChk, iDefChk, iType, iName, !1);
      return;
    case "select":
      listenToNonDelegatedEvent("invalid", domElement);
      var sVal = null, sDefVal = null, sMult = null;
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "value" === k ? (sVal = v) : "defaultValue" === k ? (sDefVal = v) : ("multiple" === k && (sMult = v), setProp(domElement, tag, k, v, props, null));
      domElement.multiple = !!sMult;
      null != sVal ? updateOptions(domElement, !!sMult, sVal, !1) : null != sDefVal && updateOptions(domElement, !!sMult, sDefVal, !0);
      return;
    case "textarea":
      listenToNonDelegatedEvent("invalid", domElement);
      var tVal = null, tDefVal = null, tCh = null;
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "value" === k ? (tVal = v) : "defaultValue" === k ? (tDefVal = v) : "children" === k ? (tCh = v) : "dangerouslySetInnerHTML" === k ? fail(91) : setProp(domElement, tag, k, v, props, null);
      initTextarea(domElement, tVal, tDefVal, tCh);
      return;
    case "option":
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "selected" === k ? (domElement.selected = v && "function" !== typeof v && "symbol" !== typeof v) : setProp(domElement, tag, k, v, props, null);
      return;
    case "dialog": listenNonDel(domElement, ["beforetoggle", "toggle", "cancel", "close"]); break;
    case "iframe": case "object": listenToNonDelegatedEvent("load", domElement); break;
    case "video": case "audio": listenNonDel(domElement, mediaEventTypes); break;
    case "image": listenNonDel(domElement, ["error", "load"]); break;
    case "details": listenToNonDelegatedEvent("toggle", domElement); break;
    case "embed": case "source": case "link": listenNonDel(domElement, ["error", "load"]);
    case "area": case "base": case "br": case "col": case "hr": case "keygen": case "meta": case "param": case "track": case "wbr": case "menuitem":
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "children" === k || "dangerouslySetInnerHTML" === k ? fail(137, tag) : setProp(domElement, tag, k, v, props, null);
      return;
    default:
      if (isCustomElement(tag)) {
        for (k in props) props.hasOwnProperty(k) && void 0 !== (v = props[k]) && setPropOnCustomElement(domElement, tag, k, v, props, void 0);
        return;
      }
  }
  for (k in props) props.hasOwnProperty(k) && null != (v = props[k]) && setProp(domElement, tag, k, v, props, null);
}
var emptyProps = {};
function updateProperties(domElement, tag, lastProps, nextProps) {
  var k, v, lv;
  switch (tag) {
    case "div": case "span": case "svg": case "path": case "a": case "g": case "p": case "li":
      break;
    case "input":
      var name = null, type = null, value = null, defaultValue = null, lastDefaultValue = null, checked = null, defaultChecked = null;
      for (k in lastProps)
        if (lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]))
          "checked" === k || "value" === k || ("defaultValue" === k && (lastDefaultValue = lv), nextProps.hasOwnProperty(k) || setProp(domElement, tag, k, null, nextProps, lv));
      for (k in nextProps)
        if (nextProps.hasOwnProperty(k) && (null != (v = nextProps[k]) || null != (lv = lastProps[k]))) {
          lv = lastProps[k];
          switch (k) {
            case "type": v !== lv && (viewTransitionMutationContext = !0); type = v; break;
            case "name": v !== lv && (viewTransitionMutationContext = !0); name = v; break;
            case "checked": v !== lv && (viewTransitionMutationContext = !0); checked = v; break;
            case "defaultChecked": v !== lv && (viewTransitionMutationContext = !0); defaultChecked = v; break;
            case "value": v !== lv && (viewTransitionMutationContext = !0); value = v; break;
            case "defaultValue": v !== lv && (viewTransitionMutationContext = !0); defaultValue = v; break;
            case "children": case "dangerouslySetInnerHTML": null != v && fail(137, tag); break;
            default: v !== lv && setProp(domElement, tag, k, v, nextProps, lv);
          }
        }
      updateInput(domElement, value, defaultValue, lastDefaultValue, checked, defaultChecked, type, name);
      return;
    case "select":
      var sVal = null, sDefVal = null, sMult = null, sLastMult = null;
      for (k in lastProps)
        if (lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]))
          "value" === k || ("multiple" === k && (sLastMult = lv), nextProps.hasOwnProperty(k) || setProp(domElement, tag, k, null, nextProps, lv));
      for (k in nextProps)
        if (nextProps.hasOwnProperty(k) && (null != (v = nextProps[k]) || null != (lv = lastProps[k]))) {
          lv = lastProps[k];
          var chg = v !== lv;
          if ("value" === k) chg && (viewTransitionMutationContext = !0), (sVal = v);
          else if ("defaultValue" === k) chg && (viewTransitionMutationContext = !0), (sDefVal = v);
          else {
            if ("multiple" === k) chg && (viewTransitionMutationContext = !0), (sMult = v);
            chg && setProp(domElement, tag, k, v, nextProps, lv);
          }
        }
      null != sVal ? updateOptions(domElement, !!sMult, sVal, !1) : !!sLastMult !== !!sMult && updateOptions(domElement, !!sMult, null != sDefVal ? sDefVal : sMult ? [] : "", null != sDefVal);
      return;
    case "textarea":
      var tVal = null, tDefVal = null;
      for (k in lastProps)
        lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && "value" !== k && "children" !== k && setProp(domElement, tag, k, null, nextProps, lv);
      for (k in nextProps)
        if (nextProps.hasOwnProperty(k) && (null != (v = nextProps[k]) || null != (lv = lastProps[k]))) {
          lv = lastProps[k];
          if ("value" === k) v !== lv && (viewTransitionMutationContext = !0), (tVal = v);
          else if ("defaultValue" === k) v !== lv && (viewTransitionMutationContext = !0), (tDefVal = v);
          else if ("dangerouslySetInnerHTML" === k) null != v && fail(91);
          else "children" !== k && v !== lv && setProp(domElement, tag, k, v, nextProps, lv);
        }
      updateTextarea(domElement, tVal, tDefVal);
      return;
    case "option":
      for (k in lastProps)
        lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && ("selected" === k ? (domElement.selected = !1) : setProp(domElement, tag, k, null, nextProps, lv));
      for (k in nextProps)
        nextProps.hasOwnProperty(k) && (v = nextProps[k]) !== (lv = lastProps[k]) && (null != v || null != lv) && ("selected" === k ? ((viewTransitionMutationContext = !0), (domElement.selected = v && "function" !== typeof v && "symbol" !== typeof v)) : setProp(domElement, tag, k, v, nextProps, lv));
      return;
    case "img": case "link": case "area": case "base": case "br": case "col": case "embed": case "hr": case "keygen": case "meta": case "param": case "source": case "track": case "wbr": case "menuitem":
      for (k in lastProps) lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && setProp(domElement, tag, k, null, nextProps, lv);
      for (k in nextProps)
        nextProps.hasOwnProperty(k) && (v = nextProps[k]) !== (lv = lastProps[k]) && (null != v || null != lv) && ("children" === k || "dangerouslySetInnerHTML" === k ? null != v && fail(137, tag) : setProp(domElement, tag, k, v, nextProps, lv));
      return;
    default:
      if (isCustomElement(tag)) {
        for (k in lastProps) lastProps.hasOwnProperty(k) && void 0 !== (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && setPropOnCustomElement(domElement, tag, k, void 0, nextProps, lv);
        for (k in nextProps) nextProps.hasOwnProperty(k) && (v = nextProps[k]) !== (lv = lastProps[k]) && (void 0 !== v || void 0 !== lv) && setPropOnCustomElement(domElement, tag, k, v, nextProps, lv);
        return;
      }
  }
  for (k in lastProps) lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && setProp(domElement, tag, k, null, nextProps, lv);
  for (k in nextProps) nextProps.hasOwnProperty(k) && (v = nextProps[k]) !== (lv = lastProps[k]) && (null != v || null != lv) && setProp(domElement, tag, k, v, nextProps, lv);
}
function isLikelyStaticResource(initiatorType) {`,
          'compact setInitialProperties & updateProperties'
        )

        // 5d. Deduplicate selective-hydration continuous event queue (5 globals -> 1 Map!)
        c = replaceLines(
          c,
          'var hasScheduledReplayAttempt = !1,',
          'var lastScheduledReplayQueue = null;',
          `var hasScheduledReplayAttempt = !1,
  queuedContinuous = new Map(),
  queuedExplicitHydrationTargets = [],
  contKey = (n, e) =>
    "focusin" === n || "focusout" === n ? "f"
    : "dragenter" === n || "dragleave" === n ? "d"
    : "mouseover" === n || "mouseout" === n ? "m"
    : "pointerover" === n || "pointerout" === n ? "p" + e.pointerId
    : "gotpointercapture" === n || "lostpointercapture" === n ? "c" + e.pointerId
    : null;
function clearIfContinuousEvent(domEventName, nativeEvent) {
  var k = contKey(domEventName, nativeEvent);
  k && queuedContinuous.delete(k);
}
function queueIfContinuousEvent(blockedOn, domEventName, eventSystemFlags, targetContainer, nativeEvent) {
  if ("focusin" !== domEventName && "dragenter" !== domEventName && "mouseover" !== domEventName && "pointerover" !== domEventName && "gotpointercapture" !== domEventName) return !1;
  var k = contKey(domEventName, nativeEvent),
    q = queuedContinuous.get(k) || null;
  if (null === q || q.nativeEvent !== nativeEvent) {
    q = { blockedOn, domEventName, eventSystemFlags, nativeEvent, targetContainers: [targetContainer] };
    if (null !== blockedOn) {
      var inst = getInstanceFromNode(blockedOn);
      null !== inst && attemptContinuousHydration(inst);
    }
    queuedContinuous.set(k, q);
  } else {
    q.eventSystemFlags |= eventSystemFlags;
    var tc = q.targetContainers;
    null !== targetContainer && -1 === tc.indexOf(targetContainer) && tc.push(targetContainer);
  }
  return !0;
}
function attemptExplicitHydrationTarget(queuedTarget) {
  var targetInst = getClosestInstanceFromNode(queuedTarget.target);
  if (null !== targetInst) {
    var nm = getNearestMountedFiber(targetInst);
    if (null !== nm) {
      var tag = nm.tag;
      if (13 === tag || 31 === tag) {
        var inst = 13 === tag ? getSuspenseInstanceFromFiber(nm) : getActivityInstanceFromFiber(nm);
        if (null !== inst) {
          queuedTarget.blockedOn = inst;
          runWithPriority(queuedTarget.priority, () => attemptHydrationAtCurrentPriority(nm));
          return;
        }
      } else if (3 === tag && nm.stateNode.current.memoizedState.isDehydrated) {
        queuedTarget.blockedOn = nm.stateNode.containerInfo;
        return;
      }
    }
  }
  queuedTarget.blockedOn = null;
}
function attemptReplayContinuousQueuedEvent(queuedEvent) {
  if (null !== queuedEvent.blockedOn) return !1;
  for (var tc = queuedEvent.targetContainers; 0 < tc.length; ) {
    var nextBlocked = findInstanceBlockingEvent(queuedEvent.nativeEvent);
    if (null === nextBlocked) {
      var ev = queuedEvent.nativeEvent,
        clone = new ev.constructor(ev.type, ev);
      currentReplayingEvent = clone;
      ev.target.dispatchEvent(clone);
      currentReplayingEvent = null;
    } else {
      var inst = getInstanceFromNode(nextBlocked);
      null !== inst && attemptContinuousHydration(inst);
      queuedEvent.blockedOn = nextBlocked;
      return !1;
    }
    tc.shift();
  }
  return !0;
}
function replayUnblockedEvents() {
  hasScheduledReplayAttempt = !1;
  queuedContinuous.forEach((q, k) => attemptReplayContinuousQueuedEvent(q) && queuedContinuous.delete(k));
}
function scheduleCallbackIfUnblocked(queuedEvent, unblocked) {
  queuedEvent.blockedOn === unblocked &&
    ((queuedEvent.blockedOn = null),
    hasScheduledReplayAttempt ||
      ((hasScheduledReplayAttempt = !0),
      Scheduler.unstable_scheduleCallback(Scheduler.unstable_NormalPriority, replayUnblockedEvents)));
}
var lastScheduledReplayQueue = null;`,
          'unify selective-hydration continuous event queue'
        )
        c = replaceExact(
          c,
          `  function unblock(queuedEvent) {
    return scheduleCallbackIfUnblocked(queuedEvent, unblocked);
  }
  null !== queuedFocus && scheduleCallbackIfUnblocked(queuedFocus, unblocked);
  null !== queuedDrag && scheduleCallbackIfUnblocked(queuedDrag, unblocked);
  null !== queuedMouse && scheduleCallbackIfUnblocked(queuedMouse, unblocked);
  queuedPointers.forEach(unblock);
  queuedPointerCaptures.forEach(unblock);`,
          `  queuedContinuous.forEach(q => scheduleCallbackIfUnblocked(q, unblocked));`,
          'use queuedContinuous in retryIfBlockedOn'
        )

        // 5e. Deduplicate validateDocumentPositionWithFiberTree PRECEDING & FOLLOWING
        c = replaceLines(
          c,
          '  return documentPosition & 2\n    ? ((fragmentFiber = !!otherFiber) &&',
          'function scrollTextNodeIntoView(textNode, resolvedAlignToTop) {',
          `  if (documentPosition & 6) {
    var boundary = documentPosition & 2 ? precedingBoundaryFiber : followingBoundaryFiber;
    if (!otherFiber) return !1;
    if (otherFiber === boundary) return !0;
    var lca = getLowestCommonAncestor(boundary, otherFiber, getParentForFragmentAncestors);
    if (null === lca) return !1;
    traverseVisibleInstancesAndTextInstances(lca, !0, documentPosition & 2 ? isFiberPrecedingCheck : isFiberFollowingCheck, otherFiber, boundary);
    var hit = null !== searchTarget;
    searchBoundary = searchTarget = null;
    return hit;
  }
  return !1;
}
function scrollTextNodeIntoView(textNode, resolvedAlignToTop) {`,
          'dedup validateDocumentPositionWithFiberTree'
        )

        // 5f. Deduplicate ReactDOMRoot / ReactDOMHydrationRoot / createRoot / hydrateRoot / VERSION
        c = replaceLines(
          c,
          'function ReactDOMRoot(internalRoot) {',
          `exports.version = "${reactVersion}";`,
          `var VERSION = "__REACT_VERSION__";
class ReactDOMRoot {
  constructor(internalRoot) { this._internalRoot = internalRoot; }
  render(children) {
    var root = this._internalRoot;
    if (null === root) fail(409);
    updateContainerImpl(root.current, requestUpdateLane(), children, root, null, null);
  }
  unmount() {
    var root = this._internalRoot;
    if (null !== root) {
      this._internalRoot = null;
      var container = root.containerInfo;
      updateContainerImpl(root.current, 2, null, root, null, null);
      flushSyncWork$1();
      container[internalContainerInstanceKey] = null;
    }
  }
}
class ReactDOMHydrationRoot extends ReactDOMRoot {
  unstable_scheduleHydration(target) {
    if (target) {
      var updatePriority = resolveUpdatePriority();
      target = { blockedOn: null, target, priority: updatePriority };
      for (var i = 0; i < queuedExplicitHydrationTargets.length && 0 !== updatePriority && updatePriority < queuedExplicitHydrationTargets[i].priority; i++);
      queuedExplicitHydrationTargets.splice(i, 0, target);
      0 === i && attemptExplicitHydrationTarget(target);
    }
  }
}
if (VERSION !== React.version) fail(527, React.version, VERSION);
ReactDOMSharedInternals.findDOMNode = function (componentOrElement) {
  var fiber = componentOrElement._reactInternals;
  if (void 0 === fiber) {
    if ("function" === typeof componentOrElement.render) fail(188);
    fail(268, Object.keys(componentOrElement).join(","));
  }
  componentOrElement = findCurrentFiberUsingSlowPath(fiber);
  componentOrElement = null !== componentOrElement ? findCurrentHostFiberImpl(componentOrElement) : null;
  return null === componentOrElement ? null : componentOrElement.stateNode;
};
if ("undefined" !== typeof __REACT_DEVTOOLS_GLOBAL_HOOK__) {
  var hook$dev = __REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook$dev.isDisabled && hook$dev.supportsFiber)
    try {
      rendererID = hook$dev.inject({ bundleType: 0, version: VERSION, rendererPackageName: "react-dom", currentDispatcherRef: ReactSharedInternals, reconcilerVersion: VERSION });
      injectedHook = hook$dev;
    } catch (err) {}
}
function initFiberRoot(container, hydrate, initialChildren, options) {
  if (!isValidContainer(container)) fail(299);
  var o = options || emptyProps;
  return createFiberRoot(
    container,
    hydrate,
    initialChildren,
    hydrate && null != options ? options : null,
    !0 === o.unstable_strictMode,
    void 0 !== o.identifierPrefix ? o.identifierPrefix : "",
    hydrate && void 0 !== o.formState ? o.formState : null,
    void 0 !== o.onUncaughtError ? o.onUncaughtError : defaultOnUncaughtError,
    void 0 !== o.onCaughtError ? o.onCaughtError : defaultOnCaughtError,
    void 0 !== o.onRecoverableError ? o.onRecoverableError : defaultOnRecoverableError,
    null
  );
}
exports.createRoot = function (container, options) {
  var root = initFiberRoot(container, !1, null, options);
  container[internalContainerInstanceKey] = root.current;
  listenToAllSupportedEvents(container);
  return new ReactDOMRoot(root);
};
exports.hydrateRoot = function (container, initialChildren, options) {
  var root = initFiberRoot(container, !0, initialChildren, options);
  root.context = getContextForSubtree(null);
  var current = root.current,
    lane = getBumpedLaneForHydrationByLane(requestUpdateLane()),
    update = createUpdate(lane);
  update.callback = null;
  enqueueUpdate(current, update, lane);
  current.lanes = lane;
  markRootUpdated$1(root, lane);
  ensureRootIsScheduled(root);
  container[internalContainerInstanceKey] = current;
  listenToAllSupportedEvents(container);
  return new ReactDOMHydrationRoot(root);
};
exports.version = VERSION;`,
          'dedup ReactDOMRoot/createRoot/hydrateRoot'
        )

        // 5h. Compact completeWork (case 1, case 26 single bubbleProperties, case 5 single createElement/NS)
        c = replaceExact(
          c,
          `    case 14:
      return bubbleProperties(workInProgress), null;
    case 1:
      return bubbleProperties(workInProgress), null;`,
          `    case 14:
    case 1:
      return bubbleProperties(workInProgress), null;`,
          'completeWork merge case 1'
        )
        c = replaceLines(
          c,
          '    case 26:\n      var type = workInProgress.type,',
          '    case 27:\n      popHostContext(workInProgress);',
          `    case 26:
      var type = workInProgress.type,
        nextResource = workInProgress.memoizedState;
      bubbleProperties(workInProgress);
      if (null === current) {
        markUpdate(workInProgress);
        null !== nextResource ? preloadResourceAndSuspendIfNeeded(workInProgress, nextResource) : preloadInstanceAndSuspendIfNeeded(workInProgress, type, null, newProps, renderLanes);
      } else if (nextResource) {
        nextResource !== current.memoizedState ? (markUpdate(workInProgress), preloadResourceAndSuspendIfNeeded(workInProgress, nextResource)) : (workInProgress.flags &= -16777217);
      } else {
        current = current.memoizedProps;
        current !== newProps && markUpdate(workInProgress);
        preloadInstanceAndSuspendIfNeeded(workInProgress, type, current, newProps, renderLanes);
      }
      return null;
    case 27:
      popHostContext(workInProgress);`,
          'completeWork compact case 26'
        )
        c = replaceLines(
          c,
          '          switch (nextResource) {\n            case 1:\n              nextResource = ownerDocument.createElementNS(',
          '          nextResource[internalInstanceKey] = workInProgress;',
          `          if (1 === nextResource || "svg" === type) nextResource = ownerDocument.createElementNS("http://www.w3.org/2000/svg", type);
          else if (2 === nextResource || "math" === type) nextResource = ownerDocument.createElementNS("http://www.w3.org/1998/Math/MathML", type);
          else if ("script" === type) {
            nextResource = ownerDocument.createElement("div");
            nextResource.innerHTML = "<script>\\x3c/script>";
            nextResource = nextResource.removeChild(nextResource.firstChild);
          } else {
            nextResource = "string" === typeof newProps.is ? ownerDocument.createElement(type, { is: newProps.is }) : ownerDocument.createElement(type);
            "select" === type && (newProps.multiple ? (nextResource.multiple = !0) : newProps.size && (nextResource.size = newProps.size));
          }
          nextResource[internalInstanceKey] = workInProgress;`,
          'completeWork compact case 5 createElement'
        )

        // 5i. Compact FragmentInstance normalizeListenerOptions (boolean instead of string concat!) + shared applyFragListeners helper
        c = replaceExact(
          c,
          `function normalizeListenerOptions(opts) {
  return null == opts
    ? "c=0"
    : "boolean" === typeof opts
      ? "c=" + (opts ? "1" : "0")
      : "c=" + (opts.capture ? "1" : "0");
}`,
          `function normalizeListenerOptions(opts) {
  return !!(opts && ("boolean" === typeof opts ? opts : opts.capture));
}
function applyFragListeners(el, list, rem) {
  if (list)
    for (var i = 0; i < list.length; i++) {
      var l = list[i], o = getAttachOptions(l.optionsOrUseCapture);
      rem ? el.removeEventListener(l.type, l.attachedListener, o) : el.addEventListener(l.type, l.attachedListener, o);
    }
}`,
          'boolean normalizeListenerOptions & applyFragListeners'
        )
        c = replaceExact(
          c,
          `    if (eventListeners)
      for (var i = 0; i < eventListeners.length; i++) {
        var _eventListeners$i = eventListeners[i];
        temp.addEventListener(
          _eventListeners$i.type,
          _eventListeners$i.attachedListener,
          getAttachOptions(_eventListeners$i.optionsOrUseCapture)
        );
      }
    parentHostFiber.appendChild(temp);
    event = temp.dispatchEvent(event);
    if (eventListeners)
      for (i = 0; i < eventListeners.length; i++)
        (_eventListeners$i = eventListeners[i]),
          temp.removeEventListener(
            _eventListeners$i.type,
            _eventListeners$i.attachedListener,
            getAttachOptions(_eventListeners$i.optionsOrUseCapture)
          );`,
          `    applyFragListeners(temp, eventListeners, !1);
    parentHostFiber.appendChild(temp);
    event = temp.dispatchEvent(event);
    applyFragListeners(temp, eventListeners, !0);`,
          'use applyFragListeners in dispatchEvent'
        )
        c = replaceExact(
          c,
          `  var eventListeners = fragmentInstance._eventListeners;
  if (null !== eventListeners)
    for (var i$jscomp$0 = 0; i$jscomp$0 < eventListeners.length; i$jscomp$0++) {
      var _eventListeners$i3 = eventListeners[i$jscomp$0];
      childInstance.addEventListener(
        _eventListeners$i3.type,
        _eventListeners$i3.attachedListener,
        getAttachOptions(_eventListeners$i3.optionsOrUseCapture)
      );
    }`,
          `  var eventListeners;
  applyFragListeners(childInstance, fragmentInstance._eventListeners, !1);`,
          'use applyFragListeners in commitNewChildToFragmentInstance'
        )
        c = replaceExact(
          c,
          `  var eventListeners = fragmentInstance._eventListeners;
  if (null !== eventListeners)
    for (var i = 0; i < eventListeners.length; i++) {
      var _eventListeners$i4 = eventListeners[i];
      childInstance.removeEventListener(
        _eventListeners$i4.type,
        _eventListeners$i4.attachedListener,
        getAttachOptions(_eventListeners$i4.optionsOrUseCapture)
      );
    }`,
          `  var eventListeners;
  applyFragListeners(childInstance, fragmentInstance._eventListeners, !0);`,
          'use applyFragListeners in deleteChildFromFragmentInstance'
        )

        // Simplify hideOrUnhideAllChildrenOnFiber (every modern CSSStyleDeclaration has setProperty)
        c = replaceExact(
          c,
          `          "function" === typeof style.setProperty
            ? style.setProperty("display", "none", "important")
            : (style.display = "none");`,
          `          style.setProperty("display", "none", "important");`,
          'modern CSSStyleDeclaration.setProperty'
        )

        // 5j. Reuse getBodyParent in beginWork case 3 + compact commitMutationEffectsOnFiber case 26 link/meta & case 12/13/31
        c = replaceExact(
          c,
          `            current = workInProgress.stateNode.containerInfo;
            switch (current.nodeType) {
              case 9:
                current = current.body;
                break;
              default:
                current =
                  "HTML" === current.nodeName
                    ? current.ownerDocument.body
                    : current;
            }`,
          `            current = getBodyParent(workInProgress.stateNode.containerInfo);`,
          'use getBodyParent in beginWork case 3'
        )
        c = replaceLines(
          c,
          '                    case "link":\n                      if (',
          '                    default:\n                      fail(468, root);',
          `                    case "link":
                    case "meta":
                      var isLink = "link" === root,
                        hKey = isLink ? "href" : "content",
                        list = getHydratableHoistableCache(root, hKey, flags).get(root + (lanes[hKey] || ""));
                      if (list)
                        for (var _hi = 0; _hi < list.length; _hi++) {
                          current = list[_hi];
                          var match = isLink
                            ? current.getAttribute("href") === (lanes.href || null) &&
                              current.getAttribute("rel") === (lanes.rel ?? null) &&
                              current.getAttribute("title") === (lanes.title ?? null) &&
                              current.getAttribute("crossorigin") === (lanes.crossOrigin ?? null)
                            : current.getAttribute("content") === (null == lanes.content ? null : "" + lanes.content) &&
                              current.getAttribute("name") === (lanes.name ?? null) &&
                              current.getAttribute("property") === (lanes.property ?? null) &&
                              current.getAttribute("http-equiv") === (lanes.httpEquiv ?? null) &&
                              current.getAttribute("charset") === (lanes.charSet ?? null);
                          if (match) { list.splice(_hi, 1); break b; }
                        }
                      current = flags.createElement(root);
                      setInitialProperties(current, root, lanes);
                      flags.head.appendChild(current);
                      break;
                    default:
                      fail(468, root);`,
          'compact commitMutationEffects case 26 link/meta'
        )
        c = replaceExact(
          c,
          `    case 12:
      recursivelyTraverseMutationEffects(root, finishedWork, lanes);
      commitReconciliationEffects(finishedWork);
      break;
    case 31:
      recursivelyTraverseMutationEffects(root, finishedWork, lanes);
      commitReconciliationEffects(finishedWork);
      flags & 4 &&
        ((root = finishedWork.updateQueue),
        null !== root &&
          ((finishedWork.updateQueue = null),
          attachSuspenseRetryListeners(finishedWork, root)));
      break;
    case 13:
      recursivelyTraverseMutationEffects(root, finishedWork, lanes);
      commitReconciliationEffects(finishedWork);
      finishedWork.child.flags & 8192 &&
        (null !== finishedWork.memoizedState) !==
          (null !== current && null !== current.memoizedState) &&
        (globalMostRecentFallbackTime = now());
      flags & 4 &&
        ((root = finishedWork.updateQueue),
        null !== root &&
          ((finishedWork.updateQueue = null),
          attachSuspenseRetryListeners(finishedWork, root)));
      break;`,
          `    case 31:
    case 13:
      recursivelyTraverseMutationEffects(root, finishedWork, lanes);
      commitReconciliationEffects(finishedWork);
      13 === finishedWork.tag &&
        finishedWork.child.flags & 8192 &&
        (null !== finishedWork.memoizedState) !== (null !== current && null !== current.memoizedState) &&
        (globalMostRecentFallbackTime = now());
      flags & 4 && ((root = finishedWork.updateQueue), null !== root && ((finishedWork.updateQueue = null), attachSuspenseRetryListeners(finishedWork, root)));
      break;`,
          'merge commitMutationEffects case 12/13/31'
        )

        // 5g. Convert FragmentInstance.prototype.* -> ES6 class
        {
          const ast = acorn.parse(c, { ecmaVersion: 'latest' })
          const methods = []
          const edits = []
          let ctorNode = null
          for (const stmt of ast.body) {
            if (
              stmt.type === 'FunctionDeclaration' &&
              stmt.id.name === 'FragmentInstance'
            ) {
              ctorNode = stmt
            } else if (
              stmt.type === 'ExpressionStatement' &&
              stmt.expression.type === 'AssignmentExpression' &&
              stmt.expression.left.type === 'MemberExpression' &&
              stmt.expression.left.object.type === 'MemberExpression' &&
              stmt.expression.left.object.object.type === 'Identifier' &&
              stmt.expression.left.object.object.name === 'FragmentInstance' &&
              stmt.expression.left.object.property.name === 'prototype' &&
              stmt.expression.right.type === 'FunctionExpression'
            ) {
              const mName = stmt.expression.left.property.name
              const fn = stmt.expression.right
              const pStart = c.indexOf('(', fn.start)
              methods.push(`${mName}${c.slice(pStart, fn.end)}`)
              edits.push({ start: stmt.start, end: stmt.end, text: '' })
            }
          }
          if (ctorNode && methods.length) {
            const pStart = c.indexOf('(', ctorNode.id.end)
            const classText = `class FragmentInstance {\nconstructor${c.slice(pStart, ctorNode.end)}\n${methods.join('\n')}\n}`
            edits.push({
              start: ctorNode.start,
              end: ctorNode.end,
              text: classText,
            })
            edits.sort((a, b) => a.start - b.start)
            let out = '',
              pos = 0
            for (const e of edits) {
              out += c.slice(pos, e.start) + e.text
              pos = e.end
            }
            c = out + c.slice(pos)
          }
        }

        return c
      },
    },

    // PASS 5b: Wave 5-6 deep golf (strictly cold/setup/per-render paths — hot setProp/createChild/commitMutation loops stay 100% monomorphic!)
    {
      name: '5b. Wave 5-6 deep golf (RenderRoot, Commit, Hydration, Float, Frag)',
      run(c) {
        // 1. Deduplicate renderRootSync & renderRootConcurrent shared teardown + unwindSuspended (runs once per render!)
        c = replaceLines(
          c,
          'function renderRootSync(root, lanes, shouldYieldForPrerendering) {',
          'function workLoopConcurrentByScheduler() {',
          `function unwindSuspended(root, unit, thrown, reason) {
  workInProgressSuspendedReason = 0;
  workInProgressThrownValue = null;
  throwAndUnwindWorkLoop(root, unit, thrown, reason);
}
function finishRenderRoot(prevCtx, prevH, prevA) {
  lastContextDependency = currentlyRenderingFiber$1 = null;
  executionContext = prevCtx;
  ReactSharedInternals.H = prevH;
  ReactSharedInternals.A = prevA;
  null === workInProgress && ((workInProgressRoot = null), (workInProgressRootRenderLanes = 0), finishQueueingConcurrentUpdates());
}
function renderRootSync(root, lanes, shouldYieldForPrerendering) {
  var prevCtx = executionContext;
  executionContext |= 2;
  var prevH = pushDispatcher(), prevA = pushAsyncDispatcher();
  if (workInProgressRoot !== root || workInProgressRootRenderLanes !== lanes)
    (workInProgressTransitions = null), prepareFreshStack(root, lanes);
  var shellSuspended = !1, exitStatus = workInProgressRootExitStatus;
  a: do
    try {
      if (0 !== workInProgressSuspendedReason && null !== workInProgress) {
        var unit = workInProgress, thrown = workInProgressThrownValue, reason = workInProgressSuspendedReason;
        if (8 === reason) { resetWorkInProgressStack(); exitStatus = 6; break a; }
        var isWait = 3 === reason || 2 === reason || 9 === reason || 6 === reason;
        isWait && null === suspenseHandlerStackCursor.current && (shellSuspended = !0);
        unwindSuspended(root, unit, thrown, reason);
        if (isWait && shouldYieldForPrerendering && workInProgressRootIsPrerendering) { exitStatus = 0; break a; }
      }
      workLoopSync();
      exitStatus = workInProgressRootExitStatus;
      break;
    } catch (e) { handleThrow(root, e); }
  while (1);
  shellSuspended && root.shellSuspendCounter++;
  finishRenderRoot(prevCtx, prevH, prevA);
  return exitStatus;
}
function workLoopSync() { for (; null !== workInProgress; ) performUnitOfWork(workInProgress); }
function renderRootConcurrent(root, lanes) {
  var prevCtx = executionContext;
  executionContext |= 2;
  var prevH = pushDispatcher(), prevA = pushAsyncDispatcher();
  workInProgressRoot !== root || workInProgressRootRenderLanes !== lanes
    ? ((workInProgressTransitions = null), (workInProgressRootRenderTargetTime = now() + 500), prepareFreshStack(root, lanes))
    : (workInProgressRootIsPrerendering = checkIfRootIsPrerendering(root, lanes));
  a: do
    try {
      if (0 !== workInProgressSuspendedReason && null !== workInProgress) {
        var unit = workInProgress, thrown = workInProgressThrownValue, reason = workInProgressSuspendedReason;
        b: switch (reason) {
          case 2:
          case 9:
            if (isThenableResolved(thrown)) {
              workInProgressSuspendedReason = 0; workInProgressThrownValue = null; replaySuspendedUnitOfWork(unit); break;
            }
            var wake = () => {
              (2 !== workInProgressSuspendedReason && 9 !== workInProgressSuspendedReason) || workInProgressRoot !== root || (workInProgressSuspendedReason = 7);
              ensureRootIsScheduled(root);
            };
            thrown.then(wake, wake);
            break a;
          case 3: workInProgressSuspendedReason = 7; break a;
          case 4: workInProgressSuspendedReason = 5; break a;
          case 7:
            if (isThenableResolved(thrown)) {
              workInProgressSuspendedReason = 0; workInProgressThrownValue = null; replaySuspendedUnitOfWork(unit); break;
            }
            unwindSuspended(root, unit, thrown, 7);
            break;
          case 5:
            var resource = 26 === unit.tag ? unit.memoizedState : null;
            if ((26 === unit.tag || 5 === unit.tag || 27 === unit.tag) && (resource ? preloadResource(resource) : unit.stateNode.complete)) {
              workInProgressSuspendedReason = 0; workInProgressThrownValue = null;
              if (null !== unit.sibling) workInProgress = unit.sibling;
              else {
                var rf = unit.return;
                null !== rf ? ((workInProgress = rf), completeUnitOfWork(rf)) : (workInProgress = null);
              }
              break b;
            }
            unwindSuspended(root, unit, thrown, 5);
            break;
          case 8:
            resetWorkInProgressStack(); workInProgressRootExitStatus = 6; break a;
          default:
            unwindSuspended(root, unit, thrown, reason);
        }
      }
      workLoopConcurrentByScheduler();
      break;
    } catch (e) { handleThrow(root, e); }
  while (1);
  finishRenderRoot(prevCtx, prevH, prevA);
  return null !== workInProgress ? 0 : workInProgressRootExitStatus;
}
function workLoopConcurrentByScheduler() {`,
          'dedup renderRootSync & renderRootConcurrent'
        )

        // 3. Compact setInitialProperties & updateProperties (dedup void-tags fallthrough; hot div/span/svg/a/p/li path stays 100% untouched!)
        c = replaceExact(
          c,
          `    case "area": case "base": case "br": case "col": case "hr": case "keygen": case "meta": case "param": case "track": case "wbr": case "menuitem":
      for (k in props)
        if (props.hasOwnProperty(k) && null != (v = props[k]))
          "children" === k || "dangerouslySetInnerHTML" === k ? fail(137, tag) : setProp(domElement, tag, k, v, props, null);
      return;`,
          `    case "area": case "base": case "br": case "col": case "hr": case "keygen": case "meta": case "param": case "track": case "wbr": case "menuitem":
      (null != props.children || null != props.dangerouslySetInnerHTML) && fail(137, tag);
      break;`,
          'setInitialProperties void-tag fallthrough'
        )
        c = replaceExact(
          c,
          `    case "img": case "link": case "area": case "base": case "br": case "col": case "embed": case "hr": case "keygen": case "meta": case "param": case "source": case "track": case "wbr": case "menuitem":
      for (k in lastProps) lastProps.hasOwnProperty(k) && null != (lv = lastProps[k]) && !nextProps.hasOwnProperty(k) && setProp(domElement, tag, k, null, nextProps, lv);
      for (k in nextProps)
        nextProps.hasOwnProperty(k) && (v = nextProps[k]) !== (lv = lastProps[k]) && (null != v || null != lv) && ("children" === k || "dangerouslySetInnerHTML" === k ? null != v && fail(137, tag) : setProp(domElement, tag, k, v, nextProps, lv));
      return;`,
          `    case "img": case "link": case "area": case "base": case "br": case "col": case "embed": case "hr": case "keygen": case "meta": case "param": case "source": case "track": case "wbr": case "menuitem":
      (null != nextProps.children || null != nextProps.dangerouslySetInnerHTML) && fail(137, tag);
      break;`,
          'updateProperties void-tag fallthrough'
        )

        // 5. Compact commitMutationEffectsOnFiber (detachRefIf on cold ref detach + simplify case 22 Activity disappear; keep per-fiber traverse inline!)
        c = replaceExact(
          c,
          `function commitMutationEffectsOnFiber(finishedWork, root, lanes) {`,
          `function detachRefIf(flags, current) {
  flags & 512 && (offscreenSubtreeWasHidden || null === current || safelyDetachRef(current, current.return));
}
function commitMutationEffectsOnFiber(finishedWork, root, lanes) {`,
          'add detachRefIf'
        )
        c = c.replaceAll(
          `flags & 512 &&
        (offscreenSubtreeWasHidden ||
          null === current ||
          safelyDetachRef(current, current.return))`,
          'detachRefIf(flags, current)'
        )
        c = replaceExact(
          c,
          `        !ii ||
          null === current ||
          _eventPayloads$ii ||
          offscreenSubtreeIsHidden ||
          offscreenSubtreeWasHidden ||
          ((root = _eventPayloads$ii || offscreenSubtreeWasHidden),
          (lanes = offscreenSubtreeIsHidden),
          (current = offscreenSubtreeWasHidden),
          (offscreenSubtreeIsHidden = ii || offscreenSubtreeIsHidden),
          (offscreenSubtreeWasHidden = root),
          recursivelyTraverseDisappearLayoutEffects(finishedWork, 2),
          (offscreenSubtreeIsHidden = lanes),
          (offscreenSubtreeWasHidden = current)),`,
          `        ii &&
          null !== current &&
          !_eventPayloads$ii &&
          !offscreenSubtreeIsHidden &&
          !offscreenSubtreeWasHidden &&
          ((offscreenSubtreeIsHidden = !0),
          recursivelyTraverseDisappearLayoutEffects(finishedWork, 2),
          (offscreenSubtreeIsHidden = !1)),`,
          'simplify case 22 Activity disappear'
        )

        // 6. Compact commitAfterMutationEffectsOnFiber (zeroAnim helper + drop redundant case 5)
        c = replaceExact(
          c,
          `              current = current.ownerDocument.documentElement;
              null !== current &&
                current.animate(
                  { opacity: [0, 0], pointerEvents: ["none", "none"] },
                  {
                    duration: 0,
                    fill: "forwards",
                    pseudoElement: "::view-transition-group(" + oldName + ")"
                  }
                );
            }
          finishedWork = root.containerInfo;
          finishedWork =
            9 === finishedWork.nodeType
              ? finishedWork.documentElement
              : finishedWork.ownerDocument.documentElement;
          null !== finishedWork &&
            "" === finishedWork.style.viewTransitionName &&
            ((finishedWork.style.viewTransitionName = "none"),
            finishedWork.animate(
              { opacity: [0, 0], pointerEvents: ["none", "none"] },
              {
                duration: 0,
                fill: "forwards",
                pseudoElement: "::view-transition-group(root)"
              }
            ),
            finishedWork.animate(
              { width: [0, 0], height: [0, 0] },
              {
                duration: 0,
                fill: "forwards",
                pseudoElement: "::view-transition"
              }
            ));`,
          `              var z = (el, kf, pe) => el.animate(kf, { duration: 0, fill: "forwards", pseudoElement: "::view-transition" + pe });
              current = current.ownerDocument.documentElement;
              null !== current && z(current, { opacity: [0, 0], pointerEvents: ["none", "none"] }, "-group(" + oldName + ")");
            }
          finishedWork = root.containerInfo;
          finishedWork = (9 === finishedWork.nodeType ? finishedWork : finishedWork.ownerDocument).documentElement;
          null !== finishedWork &&
            "" === finishedWork.style.viewTransitionName &&
            ((finishedWork.style.viewTransitionName = "none"),
            finishedWork.animate({ opacity: [0, 0], pointerEvents: ["none", "none"] }, { duration: 0, fill: "forwards", pseudoElement: "::view-transition-group(root)" }),
            finishedWork.animate({ width: [0, 0], height: [0, 0] }, { duration: 0, fill: "forwards", pseudoElement: "::view-transition" }));`,
          'compact commitAfterMutationEffectsOnFiber animations'
        )
        c = replaceExact(
          c,
          `      case 5:
        recursivelyTraverseAfterMutationEffects(root, finishedWork);
        break;\n`,
          '',
          'drop redundant case 5 in commitAfterMutationEffectsOnFiber'
        )

        // 7. Compact prepareToHydrateHostInstance & canHydrateInstance
        c = replaceLines(
          c,
          'function prepareToHydrateHostInstance(fiber) {',
          'function popToNextHostParent(fiber) {',
          `function prepareToHydrateHostInstance(fiber) {
  var instance = fiber.stateNode, type = fiber.type, props = fiber.memoizedProps;
  instance[internalInstanceKey] = fiber;
  instance[internalPropsKey] = props;
  switch (type) {
    case "dialog": listenNonDel(instance, ["cancel", "close"]); break;
    case "iframe": case "object": case "embed": listenToNonDelegatedEvent("load", instance); break;
    case "video": case "audio": listenNonDel(instance, mediaEventTypes); break;
    case "source": listenToNonDelegatedEvent("error", instance); break;
    case "img": case "image": case "link": listenNonDel(instance, ["error", "load"]); break;
    case "details": listenToNonDelegatedEvent("toggle", instance); break;
    case "input":
      listenToNonDelegatedEvent("invalid", instance);
      initInput(instance, props.value, props.defaultValue, props.checked, props.defaultChecked, props.type, props.name, !0);
      break;
    case "select": listenToNonDelegatedEvent("invalid", instance); break;
    case "textarea":
      listenToNonDelegatedEvent("invalid", instance);
      initTextarea(instance, props.value, props.defaultValue, props.children);
  }
  type = props.children;
  if (("string" === typeof type || "number" === typeof type || "bigint" === typeof type) && instance.textContent !== "" + type && !0 !== props.suppressHydrationWarning && !checkForUnmatchedText(instance.textContent, type)) {
    throwOnHydrationMismatch(fiber, !0);
    return;
  }
  null != props.popover && listenNonDel(instance, ["beforetoggle", "toggle"]);
  null != props.onScroll && listenToNonDelegatedEvent("scroll", instance);
  null != props.onScrollEnd && listenToNonDelegatedEvent("scrollend", instance);
  null != props.onClick && (instance.onclick = noop$1);
}
function popToNextHostParent(fiber) {`,
          'compact prepareToHydrateHostInstance'
        )
        c = replaceLines(
          c,
          '        case "link":\n          name = instance.getAttribute("rel");',
          '        default:\n          return instance;',
          `        case "link":
          name = instance.getAttribute("rel");
          if (("stylesheet" === name && instance.hasAttribute("data-precedence")) || name !== anyProps.rel || instance.getAttribute("href") !== (anyProps.href || null) || instance.getAttribute("crossorigin") !== (anyProps.crossOrigin ?? null) || instance.getAttribute("title") !== (anyProps.title ?? null)) break;
          return instance;
        case "style":
          if (instance.hasAttribute("data-precedence")) break;
          return instance;
        case "script":
          name = instance.getAttribute("src");
          if ((name !== (anyProps.src ?? null) || instance.getAttribute("type") !== (anyProps.type ?? null) || instance.getAttribute("crossorigin") !== (anyProps.crossOrigin ?? null)) && name && instance.hasAttribute("async") && !instance.hasAttribute("itemprop")) break;
          return instance;
        default:
          return instance;`,
          'compact canHydrateInstance'
        )

        // 8. Compact Float getResource (getOrCreateRes helper)
        c = replaceLines(
          c,
          'function getResource(type, currentProps, pendingProps, currentResource) {',
          'function getStyleKey(href) {',
          `function getOrCreateRes(map, key, type, state) {
  var r = map.get(key);
  r || ((r = { type, instance: null, count: 0, state }), map.set(key, r));
  return r;
}
function getResource(type, currentProps, pendingProps, currentResource) {
  var root = rootInstanceStackCursor.current;
  root = root ? getHoistableRoot(root) : null;
  if (!root) fail(446);
  switch (type) {
    case "meta":
    case "title":
      return null;
    case "style":
      return "string" === typeof pendingProps.precedence && "string" === typeof pendingProps.href
        ? getOrCreateRes(getResourcesFromRoot(root).hoistableStyles, getStyleKey(pendingProps.href), "style", null)
        : { type: "void", instance: null, count: 0, state: null };
    case "link":
      if ("stylesheet" === pendingProps.rel && "string" === typeof pendingProps.href && "string" === typeof pendingProps.precedence) {
        var key = getStyleKey(pendingProps.href),
          styles = getResourcesFromRoot(root).hoistableStyles,
          res = styles.get(key);
        if (!res) {
          var doc = root.ownerDocument || root;
          res = { type: "stylesheet", instance: null, count: 0, state: { loading: 0, preload: null } };
          styles.set(key, res);
          var existing = doc.querySelector(getStylesheetSelectorFromKey(key));
          if (existing) existing._p || ((res.instance = existing), (res.state.loading = 5));
          else {
            var p = preloadPropsMap.get(key);
            p || ((p = { rel: "preload", as: "style", href: pendingProps.href, crossOrigin: pendingProps.crossOrigin, integrity: pendingProps.integrity, media: pendingProps.media, hrefLang: pendingProps.hrefLang, referrerPolicy: pendingProps.referrerPolicy }), preloadPropsMap.set(key, p));
            preloadStylesheet(doc, key, p, res.state);
          }
        }
        if (currentProps && null === currentResource) fail(528, "");
        return res;
      }
      if (currentProps && null !== currentResource) fail(529, "");
      return null;
    case "script":
      var asy = pendingProps.async, src = pendingProps.src;
      return "string" === typeof src && asy && "function" !== typeof asy && "symbol" !== typeof asy
        ? getOrCreateRes(getResourcesFromRoot(root).hoistableScripts, getScriptKey(src), "script", null)
        : { type: "void", instance: null, count: 0, state: null };
    default:
      fail(444, type);
  }
}
function getStyleKey(href) {`,
          'compact getResource with getOrCreateRes'
        )

        // 9. Compact FragmentInstance: helper _t() for 9 traverseVisibleInstancesAndTextInstances calls + prunePendingUnobserves
        c = replaceExact(
          c,
          `class FragmentInstance {
constructor(fragmentFiber) {`,
          `function prunePendingUnobserves(fi, obs, inst) {
  for (var w = 0, i = 0; i < pendingIntersectionUnobserves.length; i++) {
    var p = pendingIntersectionUnobserves[i];
    if (p.fragmentInstance === fi && p.observer === obs && (null === inst || p.instance === inst)) {
      null === inst && obs.unobserve(p.instance);
    } else pendingIntersectionUnobserves[w++] = p;
  }
  pendingIntersectionUnobserves.length = w;
}
class FragmentInstance {
constructor(fragmentFiber) {`,
          'add prunePendingUnobserves'
        )
        c = replaceExact(
          c,
          `    for (
      var i = (observers = 0);
      i < pendingIntersectionUnobserves.length;
      i++
    ) {
      var pending = pendingIntersectionUnobserves[i];
      pending.fragmentInstance === this && pending.observer === observer
        ? observer.unobserve(pending.instance)
        : (pendingIntersectionUnobserves[observers++] = pending);
    }
    pendingIntersectionUnobserves.length = observers;`,
          `    prunePendingUnobserves(this, observer, null);`,
          'use prunePendingUnobserves in unobserveUsing'
        )
        c = replaceExact(
          c,
          `        for (
          var writeIdx = 0, i = 0;
          i < pendingIntersectionUnobserves.length;
          i++
        ) {
          var pending = pendingIntersectionUnobserves[i];
          if (
            pending.fragmentInstance !== fragmentInstance ||
            pending.observer !== observer ||
            pending.instance !== childInstance
          )
            pendingIntersectionUnobserves[writeIdx++] = pending;
        }
        pendingIntersectionUnobserves.length = writeIdx;`,
          `        prunePendingUnobserves(fragmentInstance, observer, childInstance);`,
          'use prunePendingUnobserves in commitNewChildToFragmentInstance'
        )

        // 10. Wave 6: commitPassiveMountOnFiber, performWorkOnRoot/flushSpawnedWork dead code, W3 NS const, setProp cold attrs, FragmentInstance _t
        c = replaceExact(
          c,
          `    case 1:
      recursivelyTraversePassiveMountEffects(
        finishedRoot,
        finishedWork,
        committedLanes,
        committedTransitions
      );
      break;
    case 3:
      recursivelyTraversePassiveMountEffects(
        finishedRoot,
        finishedWork,
        committedLanes,
        committedTransitions
      );
      isViewTransitionEligible &&
        rootViewTransitionNameCanceled &&
        ((finishedRoot = finishedRoot.containerInfo),
        (finishedRoot =
          9 === finishedRoot.nodeType
            ? finishedRoot.body
            : "HTML" === finishedRoot.nodeName
              ? finishedRoot.ownerDocument.body
              : finishedRoot),
        "root" === finishedRoot.style.viewTransitionName &&
          (finishedRoot.style.viewTransitionName = ""),
        (finishedRoot = finishedRoot.ownerDocument.documentElement),
        null !== finishedRoot &&
          "none" === finishedRoot.style.viewTransitionName &&
          (finishedRoot.style.viewTransitionName = ""));
      flags & 2048 &&
        ((flags = null),
        null !== finishedWork.alternate &&
          (flags = finishedWork.alternate.memoizedState.cache),
        (finishedWork = finishedWork.memoizedState.cache),
        finishedWork !== flags &&
          (finishedWork.refCount++, null != flags && releaseCache(flags)));
      break;
    case 12:
      if (flags & 2048) {
        recursivelyTraversePassiveMountEffects(
          finishedRoot,
          finishedWork,
          committedLanes,
          committedTransitions
        );
        flags = finishedWork.stateNode;
        try {
          var _finishedWork$memoize2 = finishedWork.memoizedProps,
            id = _finishedWork$memoize2.id,
            onPostCommit = _finishedWork$memoize2.onPostCommit;
          "function" === typeof onPostCommit &&
            onPostCommit(
              id,
              null === finishedWork.alternate ? "mount" : "update",
              flags.passiveEffectDuration,
              -0
            );
        } catch (error) {
          captureCommitPhaseError(finishedWork, finishedWork.return, error);
        }
      } else
        recursivelyTraversePassiveMountEffects(
          finishedRoot,
          finishedWork,
          committedLanes,
          committedTransitions
        );
      break;
    case 31:
      recursivelyTraversePassiveMountEffects(
        finishedRoot,
        finishedWork,
        committedLanes,
        committedTransitions
      );
      break;
    case 13:
      recursivelyTraversePassiveMountEffects(
        finishedRoot,
        finishedWork,
        committedLanes,
        committedTransitions
      );
      break;`,
          `    case 3:
      recursivelyTraversePassiveMountEffects(finishedRoot, finishedWork, committedLanes, committedTransitions);
      if (isViewTransitionEligible && rootViewTransitionNameCanceled) {
        var bp = getBodyParent(finishedRoot.containerInfo);
        "root" === bp.style.viewTransitionName && (bp.style.viewTransitionName = "");
        var de = bp.ownerDocument.documentElement;
        null !== de && "none" === de.style.viewTransitionName && (de.style.viewTransitionName = "");
      }
      if (flags & 2048) {
        var prevC = null !== finishedWork.alternate ? finishedWork.alternate.memoizedState.cache : null,
          nextC = finishedWork.memoizedState.cache;
        nextC !== prevC && (nextC.refCount++, null != prevC && releaseCache(prevC));
      }
      break;
    case 12:
      recursivelyTraversePassiveMountEffects(finishedRoot, finishedWork, committedLanes, committedTransitions);
      if (flags & 2048) {
        try {
          var _finishedWork$memoize2 = finishedWork.memoizedProps,
            id = _finishedWork$memoize2.id,
            onPostCommit = _finishedWork$memoize2.onPostCommit;
          "function" === typeof onPostCommit && onPostCommit(id, null === finishedWork.alternate ? "mount" : "update", finishedWork.stateNode.passiveEffectDuration, -0);
        } catch (error) {
          captureCommitPhaseError(finishedWork, finishedWork.return, error);
        }
      }
      break;`,
          'compact commitPassiveMountOnFiber'
        )
        c = replaceExact(
          c,
          `        else
          (JSCompiler_inline_result = root$jscomp$0.pendingLanes & -536870913),
            (JSCompiler_inline_result =
              0 !== JSCompiler_inline_result
                ? JSCompiler_inline_result
                : JSCompiler_inline_result & 536870912
                  ? 536870912
                  : 0);`,
          `        else JSCompiler_inline_result = root$jscomp$0.pendingLanes & -536870913;`,
          'drop dead OffscreenLane check in performWorkOnRoot'
        )
        c = replaceExact(
          c,
          '    lanesToEventPriority(lanes);\n',
          '',
          'drop unused pure lanesToEventPriority call in flushSpawnedWork'
        )

        // Share W3C XML/SVG/XLink/MathML namespace URL prefix
        c = replaceExact(
          c,
          '"use strict";\n',
          '"use strict";\nvar W3 = "http://www.w3.org/", SVG_NS = W3 + "2000/svg", XLINK_NS = W3 + "1999/xlink";\n',
          'add W3 namespace constants'
        )
        c = c
          .replaceAll('"http://www.w3.org/2000/svg"', 'SVG_NS')
          .replaceAll('"http://www.w3.org/1999/xlink"', 'XLINK_NS')
          .replaceAll(
            '"http://www.w3.org/1998/Math/MathML"',
            'W3 + "1998/Math/MathML"'
          )
          .replaceAll(
            '"http://www.w3.org/XML/1998/namespace"',
            'W3 + "XML/1998/namespace"'
          )

        // Compact FragmentInstance: _t() helper (replace BEFORE adding _t body!)
        c = c.replace(
          /traverseVisibleInstancesAndTextInstances\(\s*this\._fragmentFiber\.child,\s*/g,
          'this._t('
        )
        c = replaceExact(
          c,
          `class FragmentInstance {
constructor(fragmentFiber) {
  this._fragmentFiber = fragmentFiber;
  this._observers = this._eventListeners = null;
}`,
          `class FragmentInstance {
constructor(fragmentFiber) {
  this._fragmentFiber = fragmentFiber;
  this._observers = this._eventListeners = null;
}
_t(s, f, a, b, c) { traverseVisibleInstancesAndTextInstances(this._fragmentFiber.child, s, f, a, b, c); }`,
          'add FragmentInstance._t'
        )

        // Compact recursivelyTraverseDisappearLayoutEffects (single recursion point + merge case 30/7 + drop redundant tag check in case 5!)
        c = replaceLines(
          c,
          'function recursivelyTraverseDisappearLayoutEffects(',
          'function recursivelyTraverseReappearLayoutEffects(',
          `function recursivelyTraverseDisappearLayoutEffects(parentFiber, layoutEffectTraversalFlags) {
  for (parentFiber = parentFiber.child; null !== parentFiber; parentFiber = parentFiber.sibling) {
    var w = parentFiber;
    switch (w.tag) {
      case 0: case 11: case 14: case 15:
        commitHookEffectListUnmount(4, w, w.return);
        break;
      case 1:
        safelyDetachRef(w, w.return);
        var inst = w.stateNode;
        "function" === typeof inst.componentWillUnmount && safelyCallComponentWillUnmount(w, w.return, inst);
        break;
      case 27:
        0 !== (layoutEffectTraversalFlags & 2) && releaseSingletonInstance(w.stateNode, w.type, w.memoizedProps);
      case 5:
        safelyDetachRef(w, w.return);
        commitFragmentInstanceDeletionEffects(w);
        break;
      case 6:
        commitFragmentInstanceDeletionEffects(w);
        continue;
      case 26:
        safelyDetachRef(w, w.return);
        inst = w.stateNode;
        null !== w.memoizedState || null === inst || offscreenSubtreeWasHidden || inst.parentNode.removeChild(inst);
        break;
      case 22:
        if (null !== w.memoizedState) continue;
        break;
      case 30:
      case 7:
        safelyDetachRef(w, w.return);
    }
    recursivelyTraverseDisappearLayoutEffects(w, layoutEffectTraversalFlags);
  }
}
function recursivelyTraverseReappearLayoutEffects(`,
          'compact recursivelyTraverseDisappearLayoutEffects'
        )

        // Compact commitLayoutEffectOnFiber, recursivelyTraverseReappearLayoutEffects, commitPassiveUnmountOnFiber redundant cases
        c = replaceExact(
          c,
          `    case 12:
      recursivelyTraverseLayoutEffects(finishedRoot, finishedWork);
      break;\n`,
          '',
          'drop redundant case 12 in commitLayoutEffectOnFiber'
        )
        c = replaceExact(
          c,
          `      case 12:
        recursivelyTraverseReappearLayoutEffects(
          finishedRoot,
          finishedWork,
          layoutEffectTraversalFlags
        );
        break;\n`,
          '',
          'drop redundant case 12 in recursivelyTraverseReappearLayoutEffects'
        )
        c = replaceExact(
          c,
          `        (5 !== finishedWork.tag && 27 !== finishedWork.tag) ||
          commitFragmentInstanceInsertionEffects(finishedWork);`,
          `        commitFragmentInstanceInsertionEffects(finishedWork);`,
          'drop always-true tag check in reappear case 5/27'
        )
        c = replaceExact(
          c,
          `    case 3:
      recursivelyTraversePassiveUnmountEffects(finishedWork);
      break;
    case 12:
      recursivelyTraversePassiveUnmountEffects(finishedWork);
      break;\n`,
          '',
          'drop redundant case 3/12 in commitPassiveUnmountOnFiber'
        )

        // Share initDehydratedBoundary between updateActivityComponent and updateSuspenseComponent
        c = c.replaceAll(
          `          null !== current &&
            ((workInProgress.memoizedState = {
              dehydrated: current,
              treeContext:
                null !== treeContextProvider
                  ? { id: treeContextId, overflow: treeContextOverflow }
                  : null,
              retryLane: 536870912,
              hydrationErrors: null
            }),
            (renderLanes = createFiberFromDehydratedFragment(current)),
            (renderLanes.return = workInProgress),
            (workInProgress.child = renderLanes),
            (hydrationParentFiber = workInProgress),
            (nextHydratableInstance = null)))`,
          `          null !== current && initDehydratedBoundary(workInProgress, current))`
        )
        c = replaceExact(
          c,
          'function mountActivityChildren(',
          `function initDehydratedBoundary(wip, boundary) {
  wip.memoizedState = {
    dehydrated: boundary,
    treeContext: null !== treeContextProvider ? { id: treeContextId, overflow: treeContextOverflow } : null,
    retryLane: 536870912,
    hydrationErrors: null
  };
  var child = createFiberFromDehydratedFragment(boundary);
  child.return = wip;
  wip.child = child;
  hydrationParentFiber = wip;
  nextHydratableInstance = null;
}
function mountActivityChildren(`,
          'define initDehydratedBoundary'
        )

        // Merge identical beginWork case 8 (StrictMode) & case 12 (Profiler) + startsWith("--")
        c = replaceExact(
          c,
          `    case 8:
      return (
        reconcileChildren(
          current,
          workInProgress,
          workInProgress.pendingProps.children,
          renderLanes
        ),
        workInProgress.child
      );
    case 12:
      return (
        reconcileChildren(
          current,
          workInProgress,
          workInProgress.pendingProps.children,
          renderLanes
        ),
        workInProgress.child
      );`,
          `    case 8:
    case 12:
      return reconcileChildren(current, workInProgress, workInProgress.pendingProps.children, renderLanes), workInProgress.child;`,
          'merge beginWork case 8 & 12'
        )
        c = c.replaceAll(
          '0 === styleName.indexOf("--")',
          'styleName.startsWith("--")'
        )

        return c
      },
    },

    // PASS 6a/6b: AST ES6 arrows/methods + boolean expression golf (every pass wins on min + gz + br!)
    {
      name: '6a. AST ES6 arrows & method shorthand',
      run(c) {
        return passArrowAndMethodShorthand(c)
      },
    },
    {
      name: '6b. AST boolean bitmask/length/void0 expression golf',
      run(c) {
        return passExpressionGolf(c)
      },
    },

    // PASS 7: AST provably Object|null truthiness
    {
      name: '7. AST provable Object|null truthiness',
      run(c) {
        return passProvableNullTruthiness(c)
      },
    },

    // PASS 8: Strictly private internal field shortening (100% DevTools-safe!)
    {
      name: '8. Strictly private internal field shortening',
      run(c) {
        c = renamePrivateProps(c, {
          // FiberRootNode internal lane/scheduler fields
          errorRecoveryDisabledLanes: '_er',
          shellSuspendCounter: '_sc',
          cancelPendingCommit: '_cc',
          incompleteTransitions: '_it',
          pooledCacheLanes: '_pl',
          callbackPriority: '_cp',
          expirationTimes: '_et',
          transitionTypes: '_tt',
          entangledLanes: '_el',
          suspendedLanes: '_sl',
          entanglements: '_em',
          hiddenUpdates: '_hu',
          timeoutHandle: '_th',
          callbackNode: '_cn',
          pendingLanes: '_pn',
          expiredLanes: '_xl',
          pingedLanes: '_gl',
          pooledCache: '_pc',
          warmLanes: '_wl',
          pingCache: '_pg',
          pendingChildren: '_pd',
          // FragmentInstance private fields
          _fragmentFiber: '_ff',
          _eventListeners: '_ev',
          _observers: '_ob',
          attachedListener: '_al',
          optionsOrUseCapture: '_ou',
          // ViewTransition private fields
          _scope: '_s',
          _selector: '_q',
          __reactViewTransition: '_vt',
          autoName: '_an',
          paired: '_pr',
          clones: '_cl',
          // Offscreen internal fields
          _visibility: '_v',
          _pendingMarkers: '_pm',
          _retryCache: '_rc',
          cachePool: '_c2',
          baseLanes: '_bl',
          markerInstances: '_mi',
          // Float internal fields
          hoistableStyles: '_hs',
          hoistableScripts: '_hc',
          stylesheets: '_ss',
          suspenseyImages: '_si',
          waitingForImages: '_wi',
          imgBytes: '_ib',
          imgCount: '_ic',
          unsuspend: '_us',
          // UpdateQueue / Suspense / Hydration internal fields
          firstBaseUpdate: '_fb',
          lastBaseUpdate: '_lb',
          lastRenderedReducer: '_lr',
          lastRenderedState: '_ls',
          retryQueue: '_rq',
          retryLane: '_rl',
          treeContext: '_tx',
          isDehydrated: '_id',
          isInitial: '_ii',
          // Continuous event replay internal fields
          targetContainers: '_tc',
          eventSystemFlags: '_ef',
          domEventName: '_dn',
          blockedOn: '_bo',
          // Wave 5 additional strictly private internal fields
          refCount: '_rf',
          refCleanup: '_ru',
          reactFragments: '_fr',
          hasEagerState: '_he',
          eagerState: '_es',
          hiddenCallbacks: '_hb',
          callbacks: '_cb',
          firstContext: '_fc',
          revertLane: '_rv',
          stores: '_st',
          fragmentInstance: '_fi',
          hydrationErrors: '_hy',
          getSnapshot: '_gs',
        })
        return c
      },
    },
  ]
  return passes
}

function compactReactDomClient(source) {
  const vm = source.match(/exports\.version\s*=\s*"([^"]+)"/)
  const reactVersion = vm ? vm[1] : '19.3.0-canary-a1612768-20261130'
  let client = source
  for (const pass of buildClientPasses(reactVersion)) {
    client = pass.run(client)
  }
  return client.replace('__REACT_VERSION__', reactVersion)
}

function compactReactDom(source) {
  // Golf react-dom.production.js
  source = replaceLines(
    source,
    'function formatProdErrorMessage(code) {',
    'exports.version =',
    `function formatProdErrorMessage(code, ...args) {
  return "Minified React error #" + code + "; visit https://react.dev/errors/" + code + (args.length ? "?args[]=" + args.map(encodeURIComponent).join("&args[]=") : "") + " for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";
}
function noop() {}
var str = v => ("string" === typeof v ? v : void 0),
  Internals = { d: { f: noop, r() { throw Error(formatProdErrorMessage(522)); }, D: noop, C: noop, L: noop, m: noop, X: noop, S: noop, M: noop }, p: 0, findDOMNode: null },
  REACT_PORTAL_TYPE = Symbol.for("react.portal"),
  REACT_RECOVERABLE_TYPE = Symbol.for("react.recoverable"),
  REACT_OPTIMISTIC_KEY = Symbol.for("react.optimistic_key"),
  ReactSharedInternals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
var getCrossOriginStringAs = (as, input) => "font" === as ? "" : "string" === typeof input ? ("use-credentials" === input ? input : "") : void 0;
exports.__DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE = Internals;
exports.browser = reason => ({ $$typeof: REACT_RECOVERABLE_TYPE, _reason: reason });
exports.createPortal = (children, container, key = null) => {
  if (!container || (1 !== container.nodeType && 9 !== container.nodeType && 11 !== container.nodeType))
    throw Error(formatProdErrorMessage(299));
  return { $$typeof: REACT_PORTAL_TYPE, key: null == key ? null : key === REACT_OPTIMISTIC_KEY ? REACT_OPTIMISTIC_KEY : "" + key, children, containerInfo: container, implementation: null };
};
exports.flushSync = fn => {
  var prevT = ReactSharedInternals.T, prevP = Internals.p;
  try {
    if (((ReactSharedInternals.T = null), (Internals.p = 2), fn)) return fn();
  } finally {
    (ReactSharedInternals.T = prevT), (Internals.p = prevP), Internals.d.f();
  }
};
exports.preconnect = (href, options) => {
  "string" === typeof href && Internals.d.C(href, options ? ("string" === typeof options.crossOrigin ? ("use-credentials" === options.crossOrigin ? options.crossOrigin : "") : void 0) : null);
};
exports.prefetchDNS = href => { "string" === typeof href && Internals.d.D(href); };
exports.preinit = (href, options) => {
  if ("string" === typeof href && options && "string" === typeof options.as) {
    var as = options.as, opts = { crossOrigin: getCrossOriginStringAs(as, options.crossOrigin), integrity: str(options.integrity), fetchPriority: str(options.fetchPriority) };
    "style" === as ? Internals.d.S(href, str(options.precedence), opts) : "script" === as && ((opts.nonce = str(options.nonce)), Internals.d.X(href, opts));
  }
};
exports.preinitModule = (href, options) => {
  if ("string" === typeof href)
    if ("object" === typeof options && null !== options)
      (null == options.as || "script" === options.as) && Internals.d.M(href, { crossOrigin: getCrossOriginStringAs(options.as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), fetchPriority: str(options.fetchPriority) });
    else null == options && Internals.d.M(href);
};
exports.preload = (href, options) => {
  if ("string" === typeof href && "object" === typeof options && null !== options && "string" === typeof options.as) {
    var as = options.as;
    Internals.d.L(href, as, { crossOrigin: getCrossOriginStringAs(as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), type: str(options.type), fetchPriority: str(options.fetchPriority), referrerPolicy: str(options.referrerPolicy), imageSrcSet: str(options.imageSrcSet), imageSizes: str(options.imageSizes), media: str(options.media) });
  }
};
exports.preloadModule = (href, options) => {
  if ("string" === typeof href)
    options
      ? Internals.d.m(href, { as: str(options.as) && "script" !== options.as ? options.as : void 0, crossOrigin: getCrossOriginStringAs(options.as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), fetchPriority: str(options.fetchPriority) })
      : Internals.d.m(href);
};
exports.requestFormReset = form => Internals.d.r(form);
exports.unstable_batchedUpdates = (fn, a) => fn(a);
exports.useFormState = (action, initialState, permalink) => ReactSharedInternals.H.useFormState(action, initialState, permalink);
exports.useFormStatus = () => ReactSharedInternals.H.useHostTransitionStatus();
exports.version =`,
    'golf react-dom.production.js'
  )

  return source
}

module.exports = {
  compactReactDom,
  compactReactDomClient,
}
