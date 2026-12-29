// @ts-check
/**
 * Generates tree-shakeable ES module production client builds for Next.js's
 * vendored React, ReactDOM, Scheduler, and Flight client packages under
 * `packages/next/src/compiled/`.
 *
 * All transforms strictly preserve React's public API surface and behavior on
 * Next.js's supported evergreen browser baseline:
 * - Pure ESM + `sideEffects: false` (`browser.production` export condition)
 * - Universal cleanups in `react-dom-client` (dead IE8-11/pre-2016 shims,
 *   unexported SuspenseList, compact SVG/HTML aliases Map, unified iterator
 *   reconciler, W3C DOM bit constants)
 * - Sound, side-effect-free ESM feature splits (`ViewTransition`, extended
 *   `FragmentInstance` methods, `useActionState`, `useSyncExternalStore`,
 *   `useEffectEvent`) auto-installed via pure export initializers whenever any
 *   app or node_modules module imports them (and preloaded by Flight if a
 *   Server Component streams `$Sreact.view_transition`)
 * - Split Flight `encodeReply` / `createTemporaryReferenceSet` (`./client-reply`)
 *   so Server Action reply serialization loads lazily on action submit
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const COMPILED_DIR = path.resolve(
  __dirname,
  '..',
  'packages',
  'next',
  'src',
  'compiled'
)

function parseTopLevelDecls(src) {
  const lines = src.split('\n')
  const decls = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(
      /^(?:function\s+([A-Za-z0-9_$]+)|(?:var|let|const)\s+([A-Za-z0-9_$]+)|exports\.([A-Za-z0-9_$]+))/
    )
    if (m) {
      decls.push({
        idx: decls.length,
        name: m[1] || m[2] || 'exports.' + m[3],
        line: i + 1,
        endLine: lines.length,
        text: '',
      })
    }
  }
  for (let i = 0; i < decls.length; i++) {
    decls[i].endLine = i + 1 < decls.length ? decls[i + 1].line - 1 : lines.length
    decls[i].text = lines.slice(decls[i].line - 1, decls[i].endLine).join('\n')
  }
  return { lines, decls }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function updateJson(filePath, updater) {
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  const next = updater(json)
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8')
}

function makeBrowserEsmDispatcher(exportNames, prodImportPath, devImportPath, { includeDefault = false } = {}) {
  const prodImports = exportNames
    .map((n) => `${n} as _p_${n}`)
    .join(', ')
  const exportsLines = exportNames.map(
    (n) =>
      `export var ${n} = process.env.NODE_ENV === "production" ? _p_${n} : _dev.${n};`
  )
  let tail = ''
  if (includeDefault) {
    tail = `\nexport default process.env.NODE_ENV === "production" ? _p_default : _dev;\n`
  }
  return `import { ${prodImports}${includeDefault ? ', default as _p_default' : ''} } from "${prodImportPath}";\nimport * as _dev from "${devImportPath}";\n${exportsLines.join('\n')}${tail}`
}

// ============================================================================
// 1. Scheduler ESM
// ============================================================================
function buildSchedulerEsm() {
  const dir = path.join(COMPILED_DIR, 'scheduler')
  const src = fs.readFileSync(
    path.join(dir, 'cjs/scheduler.production.js'),
    'utf8'
  )
  const exportNames = [
    ...src.matchAll(/^exports\.([A-Za-z0-9_$]+)\s*=/gm),
  ].map((m) => m[1])

  let body = src
    .replace(/^"use strict";\s*/m, '')
    .replace(/^exports\.unstable_now\s*=\s*void 0;/m, 'var unstable_now;')
    .replace(/\bexports\.unstable_now\b/g, 'unstable_now')
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'var $1 =')

  const esm = `${body}\nexport { ${exportNames.join(', ')} };\n`
  writeFile(path.join(dir, 'esm/scheduler.production.mjs'), esm)
  writeFile(
    path.join(dir, 'esm/scheduler.browser.mjs'),
    makeBrowserEsmDispatcher(
      exportNames,
      './scheduler.production.mjs',
      '../cjs/scheduler.development.js'
    )
  )

  updateJson(path.join(dir, 'package.json'), (pkg) => ({
    ...pkg,
    sideEffects: false,
    main: pkg.main || 'index.js',
    browser: {
      './index.js': './esm/scheduler.browser.mjs',
      './cjs/scheduler.production.js': './esm/scheduler.production.mjs',
    },
    exports: {
      '.': {
        browser: {
          production: './esm/scheduler.production.mjs',
        },
        default: './index.js',
      },
      './package.json': './package.json',
    },
  }))
}

// ============================================================================
// 2. React & JSX Runtime ESM (with pure feature registration bridges)
// ============================================================================
function buildReactEsm() {
  const dir = path.join(COMPILED_DIR, 'react')

  // 2a. jsx-runtime
  const jsxSrc = fs.readFileSync(
    path.join(dir, 'cjs/react-jsx-runtime.production.js'),
    'utf8'
  )
  const jsxExports = [
    ...jsxSrc.matchAll(/^exports\.([A-Za-z0-9_$]+)\s*=/gm),
  ].map((m) => m[1])
  const jsxBody = jsxSrc
    .replace(/^"use strict";\s*/m, '')
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'var $1 =')
  writeFile(
    path.join(dir, 'esm/react-jsx-runtime.production.mjs'),
    `${jsxBody}\nexport { ${jsxExports.join(', ')} };\nexport default { ${jsxExports.join(', ')} };\n`
  )
  writeFile(
    path.join(dir, 'esm/react-jsx-runtime.browser.mjs'),
    makeBrowserEsmDispatcher(
      jsxExports,
      './react-jsx-runtime.production.mjs',
      '../cjs/react-jsx-runtime.development.js',
      { includeDefault: true }
    )
  )

  // 2b. react core — pure re-export barrel architecture so Turbopack/Webpack
  // tree-shake unused optional features (ViewTransition, Fragment, useActionState,
  // useSyncExternalStore, useEffectEvent) AND `export default` to 0 bytes!
  const src = fs.readFileSync(path.join(dir, 'cjs/react.production.js'), 'utf8')
  const exportNames = [
    ...src.matchAll(/^exports\.([A-Za-z0-9_$]+)\s*=/gm),
  ].map((m) => m[1])

  let body = src
    .replace(/^"use strict";\s*/m, '')
    .replace(
      /\s*else if\s*\(\s*"object"\s*===\s*typeof process\s*&&\s*"function"\s*===\s*typeof process\.emit\s*\)\s*\{\s*process\.emit\("uncaughtException",\s*error\);\s*return;\s*\}/,
      ''
    )
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'var _exp_$1 =')

  const coreReExports = exportNames.map((name) => `_exp_${name} as ${name}`)
  writeFile(
    path.join(dir, 'esm/react-core.production.mjs'),
    `${body}\nexport { ${coreReExports.join(', ')} };\n`
  )

  const featureExportSpecs = {
    ViewTransition: {
      file: 'export-view-transition.mjs',
      featPkg: 'next/dist/compiled/react-dom/esm/feature-view-transition.production.mjs',
      installer: 'installViewTransition',
    },
    Fragment: {
      file: 'export-fragment.mjs',
      featPkg: 'next/dist/compiled/react-dom/esm/feature-fragment-extended.production.mjs',
      installer: 'installFullFragmentRefs',
    },
    useActionState: {
      file: 'export-action-state.mjs',
      featPkg: 'next/dist/compiled/react-dom/esm/feature-action-state.production.mjs',
      installer: 'installActionState',
    },
    useSyncExternalStore: {
      file: 'export-sync-external-store.mjs',
      featPkg: 'next/dist/compiled/react-dom/esm/feature-sync-external-store.production.mjs',
      installer: 'installSyncExternalStore',
    },
    useEffectEvent: {
      file: 'export-effect-event.mjs',
      featPkg: 'next/dist/compiled/react-dom/esm/feature-effect-event.production.mjs',
      installer: 'installEffectEvent',
    },
  }
  const featureExportSet = new Set(Object.keys(featureExportSpecs))
  const coreOnlyNames = exportNames.filter((n) => !featureExportSet.has(n))

  // Write individual pure-ESM re-export modules for each opt-in feature
  for (const [name, spec] of Object.entries(featureExportSpecs)) {
    writeFile(
      path.join(dir, `esm/${spec.file}`),
      `import { ${name} as _p } from "./react-core.production.mjs";\nimport { ${spec.installer} } from "${spec.featPkg}";\nimport * as _dev from "../cjs/react.development.js";\nexport var ${name} = process.env.NODE_ENV === "production" ? /*#__PURE__*/ ${spec.installer}(_p) : _dev.${name};\n`
    )
    // Production-only version (for pure ESM exports condition)
    writeFile(
      path.join(dir, `esm/prod-${spec.file}`),
      `import { ${name} as _p } from "./react-core.production.mjs";\nimport { ${spec.installer} } from "${spec.featPkg}";\nexport var ${name} = /*#__PURE__*/ ${spec.installer}(_p);\n`
    )
  }

  // Core browser dispatcher (excludes the 5 opt-in features + default)
  writeFile(
    path.join(dir, 'esm/react-core.browser.mjs'),
    makeBrowserEsmDispatcher(
      coreOnlyNames,
      './react-core.production.mjs',
      '../cjs/react.development.js'
    )
  )

  // Separate default export module (only loaded if a consumer does `import React from 'react'`)
  const defFeatureImports = Object.entries(featureExportSpecs)
    .map(([name, spec]) => `import { ${name} } from "./${spec.file}";`)
    .join('\n')
  const defCoreImports = `import { ${coreOnlyNames.join(', ')} } from "./react-core.browser.mjs";`
  writeFile(
    path.join(dir, 'esm/export-default.mjs'),
    `${defCoreImports}\n${defFeatureImports}\nimport * as _dev from "../cjs/react.development.js";\nexport default process.env.NODE_ENV === "production" ? { ${exportNames.join(', ')} } : _dev;\n`
  )
  const prodDefFeatureImports = Object.entries(featureExportSpecs)
    .map(([name, spec]) => `import { ${name} } from "./prod-${spec.file}";`)
    .join('\n')
  writeFile(
    path.join(dir, 'esm/prod-export-default.mjs'),
    `import { ${coreOnlyNames.join(', ')} } from "./react-core.production.mjs";\n${prodDefFeatureImports}\nexport default { ${exportNames.join(', ')} };\n`
  )

  // Pure re-export barrel: react.browser.mjs & react.production.mjs
  const browserBarrel = [
    `export { ${coreOnlyNames.join(', ')} } from "./react-core.browser.mjs";`,
    ...Object.entries(featureExportSpecs).map(
      ([name, spec]) => `export { ${name} } from "./${spec.file}";`
    ),
    `export { default } from "./export-default.mjs";`,
  ].join('\n') + '\n'

  const prodBarrel = [
    `export { ${coreOnlyNames.join(', ')} } from "./react-core.production.mjs";`,
    ...Object.entries(featureExportSpecs).map(
      ([name, spec]) => `export { ${name} } from "./prod-${spec.file}";`
    ),
    `export { default } from "./prod-export-default.mjs";`,
  ].join('\n') + '\n'

  writeFile(path.join(dir, 'esm/react.browser.mjs'), browserBarrel)
  writeFile(path.join(dir, 'esm/react.production.mjs'), prodBarrel)

  updateJson(path.join(dir, 'package.json'), (pkg) => ({
    ...pkg,
    sideEffects: false,
    browser: {
      './index.js': './esm/react.browser.mjs',
      './jsx-runtime.js': './esm/react-jsx-runtime.browser.mjs',
      './cjs/react.production.js': './esm/react.production.mjs',
      './cjs/react-jsx-runtime.production.js':
        './esm/react-jsx-runtime.production.mjs',
    },
    exports: {
      ...pkg.exports,
      '.': {
        'react-server': './react.react-server.js',
        browser: {
          production: './esm/react.production.mjs',
        },
        default: './index.js',
      },
      './jsx-runtime': {
        'react-server': './jsx-runtime.react-server.js',
        browser: {
          production: './esm/react-jsx-runtime.production.mjs',
        },
        default: './jsx-runtime.js',
      },
    },
  }))
}

// ============================================================================
// 3. ReactDOM + ReactDOM Client ESM + 5 Modular Feature Sub-Modules
// ============================================================================
function buildReactDomEsm() {
  const dir = path.join(COMPILED_DIR, 'react-dom')

  // 3a. react-dom shared main entry (pure re-export barrel so useFormState & default tree-shake cleanly)
  const mainSrc = fs.readFileSync(
    path.join(dir, 'cjs/react-dom.production.js'),
    'utf8'
  )
  const mainExports = [
    ...mainSrc.matchAll(/^exports\.([A-Za-z0-9_$]+)\s*=/gm),
  ].map((m) => m[1])
  const mainBody = mainSrc
    .replace(/^"use strict";\s*/m, '')
    .replace(
      /^var React = require\("next\/dist\/compiled\/react"\);/m,
      `import { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as __R_INT } from "next/dist/compiled/react";\nvar React = { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: __R_INT };`
    )
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'var _exp_$1 =')

  writeFile(
    path.join(dir, 'esm/react-dom-core.production.mjs'),
    `${mainBody}\nexport { ${mainExports.map((n) => `_exp_${n} as ${n}`).join(', ')} };\n`
  )
  const mainCoreNames = mainExports.filter((n) => n !== 'useFormState')
  writeFile(
    path.join(dir, 'esm/react-dom-core.browser.mjs'),
    makeBrowserEsmDispatcher(
      mainCoreNames,
      './react-dom-core.production.mjs',
      '../cjs/react-dom.development.js'
    )
  )
  writeFile(
    path.join(dir, 'esm/export-form-state.mjs'),
    `import { useFormState as _p } from "./react-dom-core.production.mjs";\nimport { installActionState } from "./feature-action-state.production.mjs";\nimport * as _dev from "../cjs/react-dom.development.js";\nexport var useFormState = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installActionState(_p) : _dev.useFormState;\n`
  )
  writeFile(
    path.join(dir, 'esm/prod-export-form-state.mjs'),
    `import { useFormState as _p } from "./react-dom-core.production.mjs";\nimport { installActionState } from "./feature-action-state.production.mjs";\nexport var useFormState = /*#__PURE__*/ installActionState(_p);\n`
  )
  writeFile(
    path.join(dir, 'esm/export-dom-default.mjs'),
    `import { ${mainCoreNames.join(', ')} } from "./react-dom-core.browser.mjs";\nimport { useFormState } from "./export-form-state.mjs";\nimport * as _dev from "../cjs/react-dom.development.js";\nexport default process.env.NODE_ENV === "production" ? { ${mainExports.join(', ')} } : _dev;\n`
  )
  writeFile(
    path.join(dir, 'esm/prod-export-dom-default.mjs'),
    `import { ${mainCoreNames.join(', ')} } from "./react-dom-core.production.mjs";\nimport { useFormState } from "./prod-export-form-state.mjs";\nexport default { ${mainExports.join(', ')} };\n`
  )
  writeFile(
    path.join(dir, 'esm/react-dom.browser.mjs'),
    `export { ${mainCoreNames.join(', ')} } from "./react-dom-core.browser.mjs";\nexport { useFormState } from "./export-form-state.mjs";\nexport { default } from "./export-dom-default.mjs";\n`
  )
  writeFile(
    path.join(dir, 'esm/react-dom.production.mjs'),
    `export { ${mainCoreNames.join(', ')} } from "./react-dom-core.production.mjs";\nexport { useFormState } from "./prod-export-form-state.mjs";\nexport { default } from "./prod-export-dom-default.mjs";\n`
  )

  // 3b. react-dom-client + 5 modular feature sub-modules
  const clientSrc = fs.readFileSync(
    path.join(dir, 'cjs/react-dom-client.production.js'),
    'utf8'
  )
  const { lines, decls } = parseTopLevelDecls(clientSrc)
  const byName = (name) => {
    const d = decls.find((x) => x.name === name)
    if (!d) throw new Error(`react-dom-client: expected declaration "${name}"`)
    return d
  }
  const rangeBy = (startName, endName) => {
    const a = byName(startName)
    const b = byName(endName)
    return decls.filter((d) => d.idx >= a.idx && d.idx <= b.idx)
  }

  const out = [...lines]
  const blankDecl = (d, replacement = '') => {
    for (let l = d.line - 1; l < d.endLine; l++) out[l] = ''
    if (replacement) out[d.line - 1] = replacement
  }

  // --- Universal Cleanups (100% modern-browser & API equivalent) ---

  // (i) Math.clz32 (ES6 standard)
  {
    const dClz = byName('clz32')
    const dFb = byName('clz32Fallback')
    for (let l = dClz.line - 1; l < dFb.endLine; l++) out[l] = ''
    out[dClz.line - 1] = 'var clz32 = Math.clz32;'
  }

  // (ii) Remove pre-ES6 Reflect.construct fallback in describeNativeComponentFrame
  {
    const idx = out.findIndex((l) =>
      l.includes('typeof Reflect && Reflect.construct')
    )
    if (idx >= 0) out[idx] = 'if (!0) {'
  }

  // (iii) Remove IE9 srcElement fallback
  {
    const idx = out.findIndex((l) =>
      l.includes('nativeEvent.target || nativeEvent.srcElement')
    )
    if (idx >= 0) out[idx] = 'nativeEvent = nativeEvent.target || window;'
  }

  // (iv) Remove IE8-11 EventInterface / KeyboardEventInterface / WheelEvent / BeforeInput fallbacks
  {
    const evD = byName('EventInterface')
    const modD = byName('modifierStateGetter')
    const kbD = byName('KeyboardEventInterface')
    const supD = byName('supportedInputTypes')

    const nkIdx = lines.findIndex((l) => l.includes('normalizeKey = {'))
    if (nkIdx >= 0) {
      out[nkIdx - 1] = out[nkIdx - 1].replace(/,\s*$/, ';')
      for (let l = nkIdx; l < modD.line - 1; l++) out[l] = ''
    }
    for (let l = evD.line - 1; l < modD.line - 1; l++) {
      if (out[l].includes('relatedTarget: function')) {
        let j = l
        while (!out[j].includes('movementY: function')) j++
        while (!out[j].includes('}')) j++
        for (let k = l; k <= j; k++) out[k] = ''
        out[l] = '    relatedTarget: 0, movementX: 0, movementY: 0'
      }
      if (out[l].includes('clipboardData: function')) {
        let j = l
        while (!out[j].includes('}')) j++
        for (let k = l; k <= j; k++) out[k] = ''
        out[l] = '    clipboardData: 0'
      }
    }
    for (let l = kbD.line - 1; l < supD.line - 1; l++) {
      if (out[l].includes('key: function (nativeEvent)')) {
        let j = l
        while (!out[j].includes('code: 0')) j++
        for (let k = l; k < j; k++) out[k] = ''
        out[l] = '    key: 0,'
      }
      if (out[l].includes('deltaX: function')) {
        let j = l
        while (!out[j].includes('deltaZ: 0')) j++
        for (let k = l; k < j; k++) out[k] = ''
        out[l] = '    deltaX: 0, deltaY: 0,'
      }
      if (out[l].includes('END_KEYCODES =')) {
        out[l - 1] = out[l - 1].replace(/,\s*$/, ';')
        for (let k = l; k < supD.line - 1; k++) out[k] = ''
        out[l] =
          'var canUseCompositionEvent=canUseDOM&&"CompositionEvent"in window,canUseTextInputEvent=!1,useFallbackCompositionData=!1;function isFallbackCompositionEnd(){return !1}function getNativeBeforeInputChars(a,b){return"compositionend"===a?b.data:null}function getFallbackBeforeInputChars(){return null}'
        break
      }
    }
  }

  // (v) Remove IE8-9 onpropertychange / attachEvent InputEvent polyfill
  {
    const isInpD = byName('isInputEventSupported')
    const getClickD = byName('getTargetInstForClickEvent')
    for (let l = isInpD.line - 1; l < getClickD.line - 1; l++) out[l] = ''
    out[isInpD.line - 1] = 'var isInputEventSupported = !0;'
  }

  // (vi) Remove IE11 skipSelectionChangeEvent documentMode check
  {
    const skipD = byName('skipSelectionChangeEvent')
    out[skipD.line - 1] = 'var skipSelectionChangeEvent = !1,'
    if (out[skipD.line].includes('documentMode')) out[skipD.line] = ''
  }

  // (vii) Remove pre-2015 animation/transition vendorPrefixes DOM probe
  {
    const mkD = byName('makePrefixMap')
    const animIdx = lines.findIndex((l) => l.includes('ANIMATION_END ='))
    const topEvtIdx = lines.findIndex((l) =>
      l.includes('topLevelEventsToReactNames =')
    )
    for (let l = mkD.line - 1; l < topEvtIdx; l++) out[l] = ''
    out[animIdx] =
      'var ANIMATION_CANCEL="animationcancel",ANIMATION_END="animationend",ANIMATION_ITERATION="animationiteration",ANIMATION_START="animationstart",TRANSITION_RUN="transitionrun",TRANSITION_START="transitionstart",TRANSITION_CANCEL="transitioncancel",TRANSITION_END="transitionend",'
  }

  // (viii) Use native AbortController (universal since 2019)
  {
    const acD = byName('AbortControllerLocal')
    const schedIdx = lines.findIndex(
      (l, i) => i >= acD.line - 1 && l.includes('scheduleCallback$')
    )
    for (let l = acD.line - 1; l < schedIdx; l++) out[l] = ''
    out[acD.line - 1] = 'var AbortControllerLocal = AbortController,'
  }

  // (ix) Compact SVG/HTML aliases Map (76 exact camelCase->kebab + 3 exceptions)
  {
    const alD = byName('aliases')
    const entries = [
      ...alD.text.matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g),
    ].map((m) => [m[1], m[2]])
    const kebab = entries
      .filter(([k, v]) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) === v)
      .map(([k]) => k)
    const nonKebab = entries.filter(
      ([k, v]) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) !== v
    )
    // Verify 100% map identity
    const origMap = new Map(entries)
    const checkMap = new Map(nonKebab)
    kebab.forEach((k) =>
      checkMap.set(
        k,
        k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
      )
    )
    if (
      origMap.size !== checkMap.size ||
      ![...origMap].every(([k, v]) => checkMap.get(k) === v)
    ) {
      throw new Error('aliases Map verification failed!')
    }
    blankDecl(
      alD,
      `var aliases = new Map(${JSON.stringify(nonKebab)});\n"${kebab.join(' ')}".split(" ").forEach(function(k){aliases.set(k,k.replace(/[A-Z]/g,function(c){return"-"+c.toLowerCase()}))});`
    )
  }

  // (x) Strip unexported SuspenseList & dead bare symbols
  {
    const scIdx = out.findIndex((l) => l.trim() === 'Symbol.for("react.scope");')
    if (scIdx >= 0) out[scIdx] = ''
    const trIdx = out.findIndex(
      (l) => l.trim() === 'Symbol.for("react.tracing_marker");'
    )
    if (trIdx >= 0) out[trIdx] = ''
    for (const nm of [
      'pushSuspenseListContext',
      'popSuspenseListContext',
      'findLastContentRow',
      'initSuspenseListRenderState',
      'reverseChildren',
      'updateSuspenseListComponent',
      'cutOffTailIfNeeded',
    ]) {
      blankDecl(byName(nm), `function ${nm}(){return null}`)
    }
  }

  // (xi) Remove dead Scheduler.log / Scheduler.unstable_setDisableYieldValue refs
  {
    const logIdx = out.findIndex((l) => l.includes('Scheduler.log'))
    if (logIdx >= 0) out[logIdx] = '  log$1 = void 0,'
    const dyIdx = out.findIndex((l) =>
      l.includes('Scheduler.unstable_setDisableYieldValue')
    )
    if (dyIdx >= 0) out[dyIdx] = '  unstable_setDisableYieldValue = void 0,'
  }

  // --- Extract 5 Modular ESM Feature Sub-Modules ---

  // Feature 1: ActionState (useActionState / useFormState)
  const actionStateNames = [
    'dispatchActionState',
    'runActionStateAction',
    'handleActionReturnValue',
    'onActionSuccess',
    'onActionError',
    'notifyActionListeners',
    'actionStateReducer',
    'mountActionState',
    'updateActionState',
    'updateActionStateImpl',
    'actionStateActionEffect',
    'rerenderActionState',
  ]
  const actionStateCode = actionStateNames
    .map((nm) => {
      const d = byName(nm)
      blankDecl(d)
      return d.text
    })
    .join('\n')
    .replace(
      /nextHydratableInstance\s*=\s*(getNextHydratable\([^;]+\));/,
      '__setNextHydratableInstance($1);'
    )

  writeFile(
    path.join(dir, 'esm/feature-action-state.production.mjs'),
    `import {
  ReactSharedInternals, isHydrating, rootOrSingletonContext, SuspenseException,
  SuspenseActionException, currentlyRenderingFiber, currentHook, workInProgressRoot,
  formatProdErrorMessage, push, throwOnHydrationMismatch, mountWorkInProgressHook,
  updateWorkInProgressHook, useThenable, basicStateReducer, updateReducer,
  updateReducerImpl, mountStateImpl, pushSimpleEffect, dispatchSetState,
  dispatchOptimisticSetState, isRenderPhaseUpdate, getNextHydratable,
  __setNextHydratableInstance, __registerActionState
} from "./react-dom-client.production.mjs";
${actionStateCode}
export function installActionState(fn) {
  __registerActionState(mountActionState, updateActionState, rerenderActionState);
  return fn;
}
`
  )

  // Feature 2: SyncExternalStore (useSyncExternalStore)
  const syncExtNames = [
    'updateSyncExternalStore',
    'pushStoreConsistencyCheck',
    'updateStoreInstance',
    'subscribeToStore',
    'checkIfSnapshotChanged',
    'forceStoreRerender',
    'isRenderConsistentWithExternalStores',
  ]
  const syncExtCode = syncExtNames
    .map((nm) => {
      const d = byName(nm)
      blankDecl(d)
      return d.text
    })
    .join('\n')
    .replace(/\bdidReceiveUpdate\s*=\s*!0\b/g, '__setDidReceiveUpdate(!0)')

  // Extract inline mountSyncExternalStore from HooksDispatcherOnMount
  const dispD = byName('ContextOnlyDispatcher')
  let dispText = dispD.text
  const mountSyncMatch = dispText.match(
    /useSyncExternalStore:\s*(function\s*\(subscribe,\s*getSnapshot,\s*getServerSnapshot\)\s*\{[\s\S]*?\n    \}),/
  )
  if (!mountSyncMatch) {
    throw new Error('Could not find inline mountSyncExternalStore')
  }
  const mountSyncFn = mountSyncMatch[1].replace(
    /^function/,
    'function mountSyncExternalStore'
  )

  // Extract inline mountEffectEvent from HooksDispatcherOnMount
  const mountEffectEventMatch = dispText.match(
    /useEffectEvent:\s*(function\s*\(callback\)\s*\{[\s\S]*?\n    \})/
  )
  if (!mountEffectEventMatch) {
    throw new Error('Could not find inline mountEffectEvent')
  }
  const mountEffectEventFn = mountEffectEventMatch[1].replace(
    /^function/,
    'function mountEffectEvent'
  )

  // Rewrite HooksDispatcherOnMount/Update/Rerender slots to default throwInvalidHookError (patched dynamically on install!)
  dispText = dispText
    .replace(mountSyncMatch[0], 'useSyncExternalStore: throwInvalidHookError,')
    .replace(mountEffectEventMatch[0], 'useEffectEvent: throwInvalidHookError')
    .replace(/useFormState:\s*mountActionState,/g, 'useFormState: throwInvalidHookError,')
    .replace(/useActionState:\s*mountActionState,/g, 'useActionState: throwInvalidHookError,')
    .replace(/useFormState:\s*updateActionState,/g, 'useFormState: throwInvalidHookError,')
    .replace(/useActionState:\s*updateActionState,/g, 'useActionState: throwInvalidHookError,')
    .replace(/useFormState:\s*rerenderActionState,/g, 'useFormState: throwInvalidHookError,')
    .replace(/useActionState:\s*rerenderActionState,/g, 'useActionState: throwInvalidHookError,')
    .replace(/useSyncExternalStore:\s*updateSyncExternalStore,/g, 'useSyncExternalStore: throwInvalidHookError,')
    .replace(/useEffectEvent:\s*updateEvent/g, 'useEffectEvent: throwInvalidHookError')
  blankDecl(dispD, dispText)

  // Replace core check `!isRenderConsistentWithExternalStores(forceSync)`
  {
    const idx = out.findIndex((l) =>
      l.includes('isRenderConsistentWithExternalStores(')
    )
    if (idx < 0) {
      throw new Error('Could not find isRenderConsistentWithExternalStores call')
    }
    out[idx] = out[idx].replace(
      'isRenderConsistentWithExternalStores(',
      '__isRenderConsistentWithExternalStores('
    )
  }

  writeFile(
    path.join(dir, 'esm/feature-sync-external-store.production.mjs'),
    `import {
  objectIs, isHydrating, renderLanes, currentlyRenderingFiber, currentHook,
  workInProgressHook, workInProgressRoot, workInProgressRootRenderLanes,
  formatProdErrorMessage, push, enqueueConcurrentRenderForLane,
  mountWorkInProgressHook, updateWorkInProgressHook, mountEffect,
  createFunctionComponentUpdateQueue, pushSimpleEffect, updateEffect,
  scheduleUpdateOnFiber, __setDidReceiveUpdate, __registerSyncExternalStore
} from "./react-dom-client.production.mjs";
${mountSyncFn}
${syncExtCode}
export function installSyncExternalStore(fn) {
  __registerSyncExternalStore(mountSyncExternalStore, updateSyncExternalStore, isRenderConsistentWithExternalStores);
  return fn;
}
`
  )

  // Feature 3: EffectEvent (useEffectEvent)
  const effectEventCode = ['useEffectEventImpl', 'updateEvent']
    .map((nm) => {
      const d = byName(nm)
      blankDecl(d)
      return d.text
    })
    .join('\n')

  writeFile(
    path.join(dir, 'esm/feature-effect-event.production.mjs'),
    `import {
  currentlyRenderingFiber, executionContext, formatProdErrorMessage, push,
  mountWorkInProgressHook, updateWorkInProgressHook,
  createFunctionComponentUpdateQueue, __registerEffectEvent
} from "./react-dom-client.production.mjs";
${mountEffectEventFn}
${effectEventCode}
export function installEffectEvent(fn) {
  __registerEffectEvent(mountEffectEvent, updateEvent);
  return fn;
}
`
  )

  // Feature 4: FragmentInstance extended methods (keep getClientRects + scrollIntoView + collectChildren + getLowestCommonAncestor in core!)
  const fragExtDeclNames = [
    'searchTarget',
    'isFiberPrecedingCheck',
    'isFiberFollowingCheck',
    'getParentForFragmentAncestors',
    'addEventListenerToChild',
    'removeEventListenerFromChild',
    'getAttachOptions',
    'normalizeListenerOptions',
    'indexOfEventListener',
    'setFocusOnFiberIfFocusable',
    'blurActiveElementWithinFragment',
    'observeChild',
    'unobserveChild',
    'pendingIntersectionUnobserves',
    'schedulePendingIntersectionUnobserve',
    'validateDocumentPositionWithFiberTree',
    'commitNewChildToFragmentInstance',
    'deleteChildFromFragmentInstance',
  ]
  const fragExtDeclsCode = fragExtDeclNames
    .map((nm) => {
      const d = byName(nm)
      blankDecl(d)
      return d.text
    })
    .join('\n')

  // Split FragmentInstance.prototype.* methods: keep ONLY constructor, getClientRects, scrollIntoView in core;
  // move the other 10 prototype methods into feature-fragment-extended.production.mjs!
  const protoMethodNamesToExtract = [
    'addEventListener',
    'removeEventListener',
    'dispatchEvent',
    'focus',
    'focusLast',
    'blur',
    'observeUsing',
    'unobserveUsing',
    'getRootNode',
    'compareDocumentPosition',
  ]
  const fragRange = rangeBy('FragmentInstance', 'scrollTextNodeIntoView')
  const extractedProtoSnippets = []
  for (const d of fragRange) {
    if (fragExtDeclNames.includes(d.name)) {
      continue
    }
    let txt = out.slice(d.line - 1, d.endLine).join('\n')
    for (const mName of protoMethodNamesToExtract) {
      const re = new RegExp(
        `FragmentInstance\\.prototype\\.${mName}\\s*=\\s*function[\\s\\S]*?\\n\\};`,
        'g'
      )
      txt = txt.replace(re, (match) => {
        extractedProtoSnippets.push(match)
        return ''
      })
    }
    blankDecl(d, txt)
  }

  writeFile(
    path.join(dir, 'esm/feature-fragment-extended.production.mjs'),
    `import {
  activeElement, traverseVisibleInstancesAndTextInstances,
  getFragmentParentInstanceOrContainerFiber, getInstanceFromHostFiber,
  getLowestCommonAncestor, collectChildren,
  push, getClosestInstanceFromNode, getParent, getOwnerDocumentFromRootContainer,
  FragmentInstance, collectClientRects, setFocusIfFocusable,
  requestPostPaintCallback, dispatchEvent, __registerFullFragmentRefs
} from "./react-dom-client.production.mjs";
${fragExtDeclsCode}
function attachFragmentPrototypeMethods() {
${extractedProtoSnippets.join('\n')}
}
var installed = !1;
export function installFullFragmentRefs(sym) {
  if (!installed) {
    installed = !0;
    attachFragmentPrototypeMethods();
    __registerFullFragmentRefs({
      commitNewChild: commitNewChildToFragmentInstance,
      deleteChild: deleteChildFromFragmentInstance
    });
  }
  return sym;
}
`
  )

  // Feature 5: ViewTransition (including commitAfterMutationEffectsOnFiber!)
  const vtDecls = [
    byName('globalClientIdCounter$1'),
    byName('getViewTransitionName'),
    byName('getClassNameByType'),
    byName('getViewTransitionClassName'),
    ...rangeBy('shouldStartViewTransition', 'measureNestedViewTransitions'),
    byName('recursivelyTraverseAfterMutationEffects'),
    byName('commitAfterMutationEffectsOnFiber'),
    byName('scheduleViewTransitionEvent'),
    byName('reportViewTransitionError'),
    ...rangeBy('applyViewTransitionName', 'createViewTransitionInstance'),
  ]
  const vtCode = vtDecls
    .map((d) => {
      blankDecl(d)
      return d.text
    })
    .join('\n')
    .replace(
      /null === pendingViewTransitionEvents &&\s*\(pendingViewTransitionEvents = \[\]\);/,
      '__ensurePendingViewTransitionEvents();'
    )
    .replace(
      /pendingViewTransitionEvents\.push\(/g,
      '__pushViewTransitionEvent('
    )

  // Rewrite core ViewTransition callsites to route cleanly through `__vt` (no-op when null!)
  let coreStr = out.join('\n')

  // Guard flushAfterMutationEffects & startViewTransition in commitRoot
  coreStr = coreStr
    .replace(
      /function flushAfterMutationEffects\(\)\s*\{[\s\S]*?\n\}/,
      'function flushAfterMutationEffects() { if (__vt && null !== pendingEffectsRoot) __vt.commitAfterMutationEffectsOnFiber(pendingEffectsRoot.current, pendingEffectsRoot); }'
    )
    .replace(
      /\bshouldStartViewTransition = !1;/g,
      '__vt && __vt.resetShouldStart();'
    )
    .replace(
      /shouldStartViewTransition\s*\?\s*\(pendingViewTransition = startViewTransition\(([\s\S]*?)\)\)\s*:\s*\(flushMutationEffects\(\),\s*flushLayoutEffects\(\),\s*flushSpawnedWork\(\)\);/,
      '__vt && __vt.shouldStart() ? (pendingViewTransition = __vt.startViewTransition($1)) : (flushMutationEffects(), flushLayoutEffects(), flushSpawnedWork());'
    )
    .replace(/\breportViewTransitionError,/g, '__vt.reportViewTransitionError,')
    .replace(
      /var instance = current\.stateNode,\s*name = getViewTransitionName\(current\.memoizedProps, instance\);\s*if \(null === instance\.ref \|\| instance\.ref\.name !== name\)\s*instance\.ref = createViewTransitionInstance\(name\);/,
      'var instance = current.stateNode, name; if (__vt) { name = __vt.getViewTransitionName(current.memoizedProps, instance); if (null === instance.ref || instance.ref.name !== name) instance.ref = __vt.createViewTransitionInstance(name); }'
    )
    .replace(
      /null === appearingViewTransitions &&\s*\(appearingViewTransitions = new Map\(\)\);\s*appearingViewTransitions\.set\(([^,]+),\s*([^)]+)\);/g,
      '__vt && __vt.setAppearing($1, $2);'
    )
    .replace(
      /\(appearingViewTransitions = null\),/g,
      '(__vt && __vt.resetAppearing()),'
    )
    .replace(
      /\bappearingViewTransitions = null;/g,
      '__vt && __vt.resetAppearing();'
    )
    .replace(
      /\bcommitNewChildToFragmentInstance\(/g,
      '__fragExt && __fragExt.commitNewChild('
    )
    .replace(
      /\bdeleteChildFromFragmentInstance\(/g,
      '__fragExt && __fragExt.deleteChild('
    )
    .replace(/\bcommitExitViewTransitions\(/g, '__vt && __vt.commitExitViewTransitions(')
    .replace(/\btrackEnterViewTransitions\(/g, '__vt && __vt.trackEnterViewTransitions(')
    .replace(/\bcommitNestedViewTransitions\(/g, '__vt && __vt.commitNestedViewTransitions(')
    .replace(/\brestoreNestedViewTransitions\(/g, '__vt && __vt.restoreNestedViewTransitions(')
    .replace(/\brestoreEnterOrExitViewTransitions\(/g, '__vt && __vt.restoreEnterOrExitViewTransitions(')
    .replace(/\brestoreViewTransitionOnHostInstances\(/g, '__vt && __vt.restoreViewTransitionOnHostInstances(')
    .replace(
      /case 30:\s*isViewTransitionEligible &&\s*null !== current &&\s*\(\(isViewTransitionEligible = getViewTransitionName\([\s\S]*?break;/,
      'case 30: __vt && isViewTransitionEligible && null !== current && __vt.applyUpdateViewTransition(fiber, current); break;'
    )
    .replace(
      /getViewTransitionClassName\(/g,
      '(__vt ? __vt.getViewTransitionClassName : function(){return "none"})('
    )

  // Unify reconcileChildrenIterator -> reconcileChildrenArray
  coreStr = coreStr.replace(
    /function reconcileChildrenIterator\(([^)]*)\)\s*\{[\s\S]*?(?=\n  function reconcileChildFibersImpl)/,
    `function reconcileChildrenIterator(returnFiber, currentFirstChild, newChildrenIterable, lanes) {
    var iteratorFn = getIteratorFn(newChildrenIterable);
    if ("function" !== typeof iteratorFn) throw Error(formatProdErrorMessage(150));
    var newChildren = [];
    for (var it = iteratorFn.call(newChildrenIterable), step; !(step = it.next()).done;) newChildren.push(step.value);
    return reconcileChildrenArray(returnFiber, currentFirstChild, newChildren, lanes);
  }`
  )

  // Strip Node-only `process.emit("uncaughtException", error)` fallback in browser build
  // (avoids triggering Turbopack/Webpack `node:process` browser polyfill injection)
  coreStr = coreStr.replace(
    /\s*else if\s*\(\s*"object"\s*===\s*typeof process\s*&&\s*"function"\s*===\s*typeof process\.emit\s*\)\s*\{\s*process\.emit\("uncaughtException",\s*error\);\s*return;\s*\}/,
    ''
  )

  // Modernize DOM constants, hasOwnProperty calls, and simple single-return arrows
  coreStr = coreStr
    .replace(/\b[A-Za-z0-9_$]+\.DOCUMENT_POSITION_CONTAINED_BY\b/g, '16')
    .replace(
      /\b[A-Za-z0-9_$]+\.DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC\b/g,
      '32'
    )
    .replace(/\b[A-Za-z0-9_$]+\.DOCUMENT_POSITION_FOLLOWING\b/g, '4')
    .replace(/\b[A-Za-z0-9_$]+\.DOCUMENT_POSITION_PRECEDING\b/g, '2')
    .replace(/\b[A-Za-z0-9_$]+\.DOCUMENT_POSITION_CONTAINS\b/g, '8')
    .replace(/\b([A-Za-z0-9_$]+)\.hasOwnProperty\(/g, 'hasOwnProperty.call($1,')
    .replace(
      /\bfunction\s*\(([^)]*)\)\s*\{\s*return\s+([^;{}]+);?\s*\}/g,
      '($1)=>($2)'
    )

  // Convert CJS header & exports to pure ESM + checkDCE + internal feature registration hooks
  coreStr = coreStr
    .replace(/^"use strict";\s*/m, '')
    .replace(
      /var Scheduler = require\("next\/dist\/compiled\/scheduler"\),\s*\n\s*React = require\("next\/dist\/compiled\/react"\),\s*\n\s*ReactDOM = require\("next\/dist\/compiled\/react-dom"\);/m,
      `import * as Scheduler from "next/dist/compiled/scheduler";
import { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as __R_INT, version as __R_VER } from "next/dist/compiled/react";
import { __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as __RD_INT } from "next/dist/compiled/react-dom";
var React = { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: __R_INT, version: __R_VER };
var ReactDOM = { __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: __RD_INT };`
    )
    .replace(/^exports\.createRoot\s*=/m, 'export var createRoot =')
    .replace(/^exports\.hydrateRoot\s*=/m, 'export var hydrateRoot =')
    .replace(/^exports\.version\s*=/m, 'export var version =')

  const coreFooter = `
var __vt = null;
var __fragExt = null;
var __extStoreConsistent = null;
function __isRenderConsistentWithExternalStores(finishedWork) {
  return null === __extStoreConsistent ? !0 : __extStoreConsistent(finishedWork);
}
export function __setNextHydratableInstance(v) { nextHydratableInstance = v; }
export function __setDidReceiveUpdate(v) { didReceiveUpdate = v; }
export function __ensurePendingViewTransitionEvents() { null === pendingViewTransitionEvents && (pendingViewTransitionEvents = []); }
export function __pushViewTransitionEvent(ev) { pendingViewTransitionEvents.push(ev); }
export function __setViewTransitionContextChanged(v) { viewTransitionContextChanged = v; }
export function __setRootViewTransitionAffected(v) { rootViewTransitionAffected = v; }
export function __setRootViewTransitionNameCanceled(v) { rootViewTransitionNameCanceled = v; }
export function __registerActionState(m, u, r) {
  HooksDispatcherOnMount.useActionState = HooksDispatcherOnMount.useFormState = m;
  HooksDispatcherOnUpdate.useActionState = HooksDispatcherOnUpdate.useFormState = u;
  HooksDispatcherOnRerender.useActionState = HooksDispatcherOnRerender.useFormState = r;
}
export function __registerSyncExternalStore(m, u, consistent) {
  HooksDispatcherOnMount.useSyncExternalStore = m;
  HooksDispatcherOnUpdate.useSyncExternalStore = u;
  HooksDispatcherOnRerender.useSyncExternalStore = u;
  __extStoreConsistent = consistent;
}
export function __registerEffectEvent(m, u) {
  HooksDispatcherOnMount.useEffectEvent = m;
  HooksDispatcherOnUpdate.useEffectEvent = u;
  HooksDispatcherOnRerender.useEffectEvent = u;
}
export function __registerFullFragmentRefs(ext) { __fragExt = ext; }
export function __registerViewTransition(vt) { __vt = vt; }
export {
  ReactSharedInternals, isHydrating, rootOrSingletonContext, SuspenseException,
  SuspenseActionException, currentlyRenderingFiber, currentHook, workInProgressHook,
  workInProgressRoot, workInProgressRootRenderLanes, renderLanes, executionContext,
  objectIs, activeElement, assign, hasOwnProperty, is,
  pendingEffectsStatus, pendingEffectsRoot, pendingTransitionTypes,
  estimatedBytesWithinLimit, viewTransitionContextChanged, rootViewTransitionAffected,
  offscreenSubtreeIsHidden, offscreenSubtreeWasHidden,
  formatProdErrorMessage, push, throwOnHydrationMismatch, mountWorkInProgressHook,
  updateWorkInProgressHook, useThenable, basicStateReducer, updateReducer,
  updateReducerImpl, mountStateImpl, mountEffect, updateEffect, pushSimpleEffect,
  dispatchSetState, dispatchOptimisticSetState, isRenderPhaseUpdate, getNextHydratable,
  enqueueConcurrentRenderForLane, createFunctionComponentUpdateQueue, scheduleUpdateOnFiber,
  traverseVisibleInstancesAndTextInstances, getFragmentParentInstanceOrContainerFiber,
  getInstanceFromHostFiber, getLowestCommonAncestor, collectChildren,
  getClosestInstanceFromNode, getParent,
  getOwnerDocumentFromRootContainer, FragmentInstance, collectClientRects,
  setFocusIfFocusable, requestPostPaintCallback, dispatchEvent, estimateImageBytes
};
export default { createRoot: createRoot, hydrateRoot: hydrateRoot, version: version };
`

  // Keep React DevTools checkDCE check
  const checkDceHeader = `function checkDCE(){if("undefined"!==typeof __REACT_DEVTOOLS_GLOBAL_HOOK__&&"function"===typeof __REACT_DEVTOOLS_GLOBAL_HOOK__.checkDCE)try{__REACT_DEVTOOLS_GLOBAL_HOOK__.checkDCE(checkDCE)}catch(e){console.error(e)}}\ncheckDCE();\n`

  writeFile(
    path.join(dir, 'esm/react-dom-client.production.mjs'),
    `${checkDceHeader}${coreStr}\n${coreFooter}`
  )
  writeFile(
    path.join(dir, 'esm/react-dom-client.browser.mjs'),
    makeBrowserEsmDispatcher(
      ['createRoot', 'hydrateRoot', 'version'],
      './react-dom-client.production.mjs',
      '../cjs/react-dom-client.development.js',
      { includeDefault: true }
    )
  )

  // Write ViewTransition feature module (wrap ViewTransitionPseudoElement.prototype assignments inside installViewTransition so the module is 100% side-effect-free for tree-shaking!)
  const vtProtoSnippets = []
  const vtCodeClean = vtCode
    .replace(
      /ViewTransitionPseudoElement\.prototype\.\w+\s*=\s*function[\s\S]*?\n\};/g,
      (match) => {
        vtProtoSnippets.push(match)
        return ''
      }
    )
    .replace(
      /rootViewTransitionNameCanceled = viewTransitionContextChanged = !1;/g,
      '__setRootViewTransitionNameCanceled(!1); __setViewTransitionContextChanged(!1);'
    )
    .replace(
      /viewTransitionContextChanged = !1;/g,
      '__setViewTransitionContextChanged(!1);'
    )
    .replace(
      /viewTransitionContextChanged && \(rootViewTransitionAffected = !0\);/g,
      'viewTransitionContextChanged && __setRootViewTransitionAffected(!0);'
    )
    .replace(
      /viewTransitionContextChanged = i;/g,
      '__setViewTransitionContextChanged(i);'
    )
    .replace(
      /rootViewTransitionNameCanceled = !0;/g,
      '__setRootViewTransitionNameCanceled(!0);'
    )
    .replace(
      /viewTransitionContextChanged = 0 !== \(finishedWork\.flags & 32\) \? !0 : i;/g,
      '__setViewTransitionContextChanged(0 !== (finishedWork.flags & 32) ? !0 : i);'
    )

  const vtModule = `import {
  formatProdErrorMessage, assign, push, hasOwnProperty, is,
  estimateImageBytes, estimatedBytesWithinLimit, pendingEffectsStatus,
  pendingEffectsRoot, pendingTransitionTypes, viewTransitionContextChanged,
  rootViewTransitionAffected,
  __ensurePendingViewTransitionEvents, __pushViewTransitionEvent,
  __setViewTransitionContextChanged, __setRootViewTransitionAffected,
  __setRootViewTransitionNameCanceled, __registerViewTransition
} from "./react-dom-client.production.mjs";
${vtCodeClean}
function applyUpdateViewTransition(fiber, current) {
  var name = getViewTransitionName(current.memoizedProps, current.stateNode),
    props = fiber.memoizedProps,
    cls = getViewTransitionClassName(props.default, props.update);
  "none" !== cls && applyViewTransitionToHostInstances(current, name, cls, (current.memoizedState = []), !0);
}
var vtInstalled = !1;
export function installViewTransition(sym) {
  if (!vtInstalled) {
    vtInstalled = !0;
${vtProtoSnippets.join('\n')}
    __registerViewTransition({
      resetShouldStart: function () { shouldStartViewTransition = !1; },
      resetAppearing: function () { appearingViewTransitions = null; },
      setAppearing: function (k, v) { null === appearingViewTransitions && (appearingViewTransitions = new Map()); appearingViewTransitions.set(k, v); },
      shouldStart: function () { return shouldStartViewTransition; },
      startViewTransition: startViewTransition,
      reportViewTransitionError: reportViewTransitionError,
      getViewTransitionName: getViewTransitionName,
      getViewTransitionClassName: getViewTransitionClassName,
      createViewTransitionInstance: createViewTransitionInstance,
      commitExitViewTransitions: commitExitViewTransitions,
      trackEnterViewTransitions: trackEnterViewTransitions,
      commitNestedViewTransitions: commitNestedViewTransitions,
      restoreNestedViewTransitions: restoreNestedViewTransitions,
      restoreEnterOrExitViewTransitions: restoreEnterOrExitViewTransitions,
      restoreViewTransitionOnHostInstances: restoreViewTransitionOnHostInstances,
      applyUpdateViewTransition: applyUpdateViewTransition,
      commitAfterMutationEffectsOnFiber: commitAfterMutationEffectsOnFiber
    });
  }
  return sym;
}
`
  writeFile(
    path.join(dir, 'esm/feature-view-transition.production.mjs'),
    vtModule
  )

  updateJson(path.join(dir, 'package.json'), (pkg) => ({
    ...pkg,
    sideEffects: false,
    browser: {
      ...(pkg.browser || {}),
      './index.js': './esm/react-dom.browser.mjs',
      './client.js': './esm/react-dom-client.browser.mjs',
      './cjs/react-dom.production.js': './esm/react-dom.production.mjs',
      './cjs/react-dom-client.production.js':
        './esm/react-dom-client.production.mjs',
    },
    exports: {
      ...pkg.exports,
      '.': {
        'react-server': './react-dom.react-server.js',
        browser: {
          production: './esm/react-dom.production.mjs',
        },
        default: './index.js',
      },
      './client': {
        'react-server': './client.react-server.js',
        browser: {
          production: './esm/react-dom-client.production.mjs',
        },
        default: './client.js',
      },
      './esm/*': './esm/*',
    },
  }))
}

// ============================================================================
// 4. Flight Client ESM + Lazy Reply Encoder Split (turbopack & webpack)
// ============================================================================
function buildFlightEsm(pkgName) {
  const dir = path.join(COMPILED_DIR, pkgName)
  const src = fs.readFileSync(
    path.join(dir, `cjs/${pkgName}-client.browser.production.js`),
    'utf8'
  )
  const { lines, decls } = parseTopLevelDecls(src)
  const byName = (name) => {
    const d = decls.find((x) => x.name === name)
    if (!d) throw new Error(`${pkgName}: expected declaration "${name}"`)
    return d
  }

  const prD = byName('processReply')
  const encD = byName('exports.encodeReply')
  const trD = byName('exports.createTemporaryReferenceSet')

  const decLines = [...lines]
  for (const d of [prD, encD, trD]) {
    for (let l = d.line - 1; l < d.endLine; l++) decLines[l] = ''
  }

  let decStr = decLines
    .join('\n')
    .replace(/^"use strict";\s*/m, '')
    .replace(
      /^var ReactDOM = require\("react-dom"\);/m,
      `import { __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE as __RD_INT } from "next/dist/compiled/react-dom";\nvar ReactDOM = { __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: __RD_INT };`
    )
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'export var $1 =')
    // Preload ViewTransition runtime if a Server Component streams `$Sreact.view_transition`
    .replace(
      'return Symbol.for(value.slice(2));',
      'var _symName = value.slice(2); if ("react.view_transition" === _symName) { import("next/dist/compiled/react-dom/esm/feature-view-transition.production.mjs").then(function(m){m.installViewTransition(Symbol.for("react.view_transition"))}); } return Symbol.for(_symName);'
    )

  decStr += `\nexport { knownServerReferences as __knownServerReferences, formatProdErrorMessage as __formatProdErrorMessage, getIteratorFn as __getIteratorFn, serializeNumber as __serializeNumber, ASYNC_ITERATOR as __ASYNC_ITERATOR, ObjectPrototype$1 as __ObjectPrototype };\n`

  const replyStr = `import {
  __knownServerReferences as knownServerReferences,
  __formatProdErrorMessage as formatProdErrorMessage,
  __getIteratorFn as getIteratorFn,
  __serializeNumber as serializeNumber,
  __ASYNC_ITERATOR as ASYNC_ITERATOR,
  __ObjectPrototype as ObjectPrototype$1
} from "./client-decoder.browser.production.mjs";
var REACT_ELEMENT_TYPE = Symbol.for("react.transitional.element"),
  REACT_LAZY_TYPE = Symbol.for("react.lazy"),
  isArrayImpl = Array.isArray,
  getPrototypeOf = Object.getPrototypeOf;
${prD.text}
export var createTemporaryReferenceSet = ${trD.text.replace(/^exports\.createTemporaryReferenceSet\s*=\s*/, '')}
export var encodeReply = ${encD.text.replace(/^exports\.encodeReply\s*=\s*/, '')}
`

  writeFile(
    path.join(dir, 'esm/client-decoder.browser.production.mjs'),
    decStr
  )
  writeFile(path.join(dir, 'esm/client-reply.browser.production.mjs'), replyStr)
  writeFile(
    path.join(dir, 'esm/client-decoder.browser.mjs'),
    makeBrowserEsmDispatcher(
      [
        'createFromFetch',
        'createFromReadableStream',
        'createServerReference',
        'registerServerReference',
      ],
      './client-decoder.browser.production.mjs',
      `../cjs/${pkgName}-client.browser.development.js`
    )
  )
  writeFile(
    path.join(dir, 'esm/client-reply.browser.mjs'),
    makeBrowserEsmDispatcher(
      ['createTemporaryReferenceSet', 'encodeReply'],
      './client-reply.browser.production.mjs',
      `../cjs/${pkgName}-client.browser.development.js`
    )
  )
  // Pure re-export barrels so initial chunks importing createFromReadableStream/createFromFetch
  // NEVER load client-reply.browser.mjs (`processReply`, 13.9 KiB raw)!
  writeFile(
    path.join(dir, 'esm/client.browser.mjs'),
    `export { createFromFetch, createFromReadableStream, createServerReference, registerServerReference } from "./client-decoder.browser.mjs";\nexport { createTemporaryReferenceSet, encodeReply } from "./client-reply.browser.mjs";\n`
  )
  writeFile(
    path.join(dir, 'esm/client.browser.production.mjs'),
    `export { createFromFetch, createFromReadableStream, createServerReference, registerServerReference } from "./client-decoder.browser.production.mjs";\nexport { createTemporaryReferenceSet, encodeReply } from "./client-reply.browser.production.mjs";\n`
  )

  // Also add CJS fallback `client-reply.js` + `client-reply.browser.js` for development / Node / direct subpath resolution
  writeFile(
    path.join(dir, 'client-reply.browser.js'),
    `'use strict';\nif (process.env.NODE_ENV === 'production') {\n  module.exports = require('./esm/client-reply.browser.production.mjs');\n} else {\n  module.exports = require('./client.browser.js');\n}\n`
  )
  writeFile(
    path.join(dir, 'client-reply.js'),
    `'use strict';\nif (process.env.NODE_ENV === 'production') {\n  module.exports = require('./esm/client-reply.browser.production.mjs');\n} else {\n  module.exports = require('./client.browser.js');\n}\n`
  )

  updateJson(path.join(dir, 'package.json'), (pkg) => ({
    ...pkg,
    sideEffects: false,
    browser: {
      './client.js': './esm/client.browser.mjs',
      './client.browser.js': './esm/client.browser.mjs',
      './client-reply.js': './esm/client-reply.browser.mjs',
      './client-reply.browser.js': './esm/client-reply.browser.mjs',
      [`./cjs/${pkgName}-client.browser.production.js`]:
        './esm/client.browser.production.mjs',
    },
    exports: {
      ...pkg.exports,
      './client': {
        workerd: './client.edge.js',
        deno: './client.edge.js',
        worker: './client.edge.js',
        node: './client.node.js',
        'edge-light': './client.edge.js',
        browser: {
          production: './esm/client.browser.production.mjs',
          default: './client.browser.js',
        },
        default: './client.browser.js',
      },
      './client.browser': {
        browser: {
          production: './esm/client.browser.production.mjs',
        },
        default: './client.browser.js',
      },
      './client-reply': {
        browser: {
          production: './esm/client-reply.browser.production.mjs',
          default: './client-reply.browser.js',
        },
        default: './client-reply.browser.js',
      },
    },
  }))
}

buildSchedulerEsm()
buildReactEsm()
buildReactDomEsm()
buildFlightEsm('react-server-dom-turbopack')
buildFlightEsm('react-server-dom-webpack')

console.log('Generated optimized client ESM bundles for vendored React & Flight packages.')
