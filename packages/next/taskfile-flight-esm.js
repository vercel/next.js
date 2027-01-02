// @ts-check
/**
 * Splits vendored React Flight browser production client bundles
 * (`react-server-dom-{turbopack,webpack}{,-experimental}`) into pure-ESM
 * decoder (`client-decoder`) and reply-encoder (`client-reply`) modules behind
 * a side-effect-free barrel (`esm/client.browser.mjs`).
 *
 * This lets bundlers keep `processReply` / `encodeReply` /
 * `createTemporaryReferenceSet` out of initial App Router hydration chunks and
 * load them lazily with `server-action-reducer`, while sharing
 * `knownServerReferences` (and experimental `knownServerObjectReferences`) with
 * the decoder so bound server references still serialize properly.
 */

const fs = require('node:fs')
const path = require('node:path')

const DECODER_EXPORTS = [
  'createFromFetch',
  'createFromReadableStream',
  'createServerReference',
  'registerServerReference',
]

const REPLY_EXPORTS = ['createTemporaryReferenceSet', 'encodeReply']

const LOCAL_REPLY_CONSTANTS = new Set([
  'REACT_ELEMENT_TYPE',
  'REACT_LAZY_TYPE',
  'isArrayImpl',
  'getPrototypeOf',
  'ObjectPrototype$1',
])

const SHARED_DECODER_BINDINGS = [
  'knownServerReferences',
  'formatProdErrorMessage',
  'getIteratorFn',
  'serializeNumber',
  'ASYNC_ITERATOR',
]

const OPTIONAL_SHARED_DECODER_BINDINGS = ['knownServerObjectReferences']

/**
 * @param {string} src
 */
function parseTopLevelDecls(src) {
  const lines = src.split('\n')
  /** @type {Array<{ idx: number; name: string; line: number; endLine: number; text: string }>} */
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
    decls[i].endLine =
      i + 1 < decls.length ? decls[i + 1].line - 1 : lines.length
    decls[i].text = lines.slice(decls[i].line - 1, decls[i].endLine).join('\n')
  }
  return { lines, decls }
}

/**
 * @param {string} filePath
 * @param {string} content
 */
function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

/**
 * @param {string[]} exportNames
 * @param {string} prodImportPath
 * @param {string} devImportPath
 */
function makeBrowserEsmDispatcher(exportNames, prodImportPath, devImportPath) {
  const prodImports = exportNames.map((n) => `${n} as _p_${n}`).join(', ')
  const exportLines = exportNames.map(
    (n) =>
      `export var ${n} = process.env.NODE_ENV === "production" ? _p_${n} : _dev.${n};`
  )
  return `import { ${prodImports} } from "${prodImportPath}";\nimport _dev from "${devImportPath}";\n${exportLines.join('\n')}\n`
}

/**
 * @param {string} pkgDir
 * @param {string} baseName
 */
function splitFlightClientReplyEsm(pkgDir, baseName) {
  const prodCjsPath = path.join(
    pkgDir,
    `cjs/${baseName}-client.browser.production.js`
  )
  const src = fs.readFileSync(prodCjsPath, 'utf8')
  const { lines, decls } = parseTopLevelDecls(src)

  /** @param {string} name */
  const byName = (name) => {
    const decl = decls.find((d) => d.name === name)
    if (!decl) {
      throw new Error(
        `splitFlightClientReplyEsm(${pkgDir}): expected declaration "${name}" in ${prodCjsPath}`
      )
    }
    return decl
  }

  for (const exp of DECODER_EXPORTS) {
    byName(`exports.${exp}`)
  }

  const processReplyDecl = byName('processReply')
  const encodeReplyDecl = byName('exports.encodeReply')
  const tempRefSetDecl = byName('exports.createTemporaryReferenceSet')
  const replyCombinedSrc = `${processReplyDecl.text}\n${encodeReplyDecl.text}\n${tempRefSetDecl.text}`

  const decLines = [...lines]
  for (const d of [processReplyDecl, encodeReplyDecl, tempRefSetDecl]) {
    for (let l = d.line - 1; l < d.endLine; l++) {
      decLines[l] = ''
    }
  }

  // Verify the decoder doesn't call any extracted reply symbol directly.
  const rawDecStr = decLines.join('\n')
  for (const removed of [
    'processReply',
    'encodeReply',
    'createTemporaryReferenceSet',
  ]) {
    if (new RegExp(`\\b${removed}\\b`).test(rawDecStr)) {
      throw new Error(
        `splitFlightClientReplyEsm(${pkgDir}): decoder still references "${removed}"`
      )
    }
  }

  // Collect top-level bindings declared in the decoder and verify every one
  // referenced by the reply module is explicitly shared or recreated locally.
  const decoderDeclaredNames = new Set()
  for (const d of decls) {
    if (
      d === processReplyDecl ||
      d === encodeReplyDecl ||
      d === tempRefSetDecl ||
      d.name.startsWith('exports.')
    ) {
      continue
    }
    decoderDeclaredNames.add(d.name)
    if (d.text.startsWith('var ')) {
      for (const m of d.text.matchAll(/(?:^|,\s*\n\s*)([A-Za-z0-9_$]+)\s*=/g)) {
        decoderDeclaredNames.add(m[1])
      }
    }
  }

  const identRe = (name) =>
    new RegExp(
      `(?<![A-Za-z0-9_$])${name.replace(/\$/g, '\\$')}(?![A-Za-z0-9_$])`
    )

  const sharedBindings = [
    ...SHARED_DECODER_BINDINGS,
    ...OPTIONAL_SHARED_DECODER_BINDINGS.filter((name) =>
      identRe(name).test(replyCombinedSrc)
    ),
  ]
  const sharedBindingSet = new Set(sharedBindings)

  for (const name of sharedBindings) {
    if (!decoderDeclaredNames.has(name)) {
      throw new Error(
        `splitFlightClientReplyEsm(${pkgDir}): expected shared binding "${name}" in decoder`
      )
    }
  }

  for (const name of decoderDeclaredNames) {
    if (sharedBindingSet.has(name) || LOCAL_REPLY_CONSTANTS.has(name)) {
      continue
    }
    const re = identRe(name)
    if (re.test(replyCombinedSrc)) {
      // Ignore shadowed local declarations or property accesses like `foo.name`
      const escaped = name.replace(/\$/g, '\\$')
      const unshadowed = replyCombinedSrc.replace(
        new RegExp(
          `(?:function\\s+${escaped}(?![A-Za-z0-9_$])|\\.${escaped}(?![A-Za-z0-9_$])|(?<![A-Za-z0-9_$])${escaped}\\s*:)`,
          'g'
        ),
        ''
      )
      if (re.test(unshadowed)) {
        throw new Error(
          `splitFlightClientReplyEsm(${pkgDir}): reply module references unshared decoder binding "${name}"`
        )
      }
    }
  }

  const reactDomRequireRe = /^var ReactDOM = require\("react-dom"\);/m
  if (!reactDomRequireRe.test(rawDecStr)) {
    throw new Error(
      `splitFlightClientReplyEsm(${pkgDir}): expected \`var ReactDOM = require("react-dom");\` in ${prodCjsPath}`
    )
  }

  let decStr = rawDecStr
    .replace(/^"use strict";\s*/m, '')
    .replace(reactDomRequireRe, 'import ReactDOM from "react-dom";')
    .replace(/^exports\.([A-Za-z0-9_$]+)\s*=/gm, 'export var $1 =')

  if (/\bexports\./.test(decStr) || /\brequire\(/.test(decStr)) {
    throw new Error(
      `splitFlightClientReplyEsm(${pkgDir}): stray CommonJS reference remaining in ESM decoder`
    )
  }

  const sharedExports = sharedBindings.map((name) => `${name} as __${name}`)
  decStr += `\nexport { ${sharedExports.join(', ')} };\n`

  const sharedImports = sharedBindings.map((name) => `__${name} as ${name}`)
  const replyStr = `import {\n  ${sharedImports.join(',\n  ')}\n} from "./client-decoder.browser.production.mjs";\nvar REACT_ELEMENT_TYPE = Symbol.for("react.transitional.element"),\n  REACT_LAZY_TYPE = Symbol.for("react.lazy"),\n  isArrayImpl = Array.isArray,\n  getPrototypeOf = Object.getPrototypeOf,\n  ObjectPrototype$1 = Object.prototype;\n${processReplyDecl.text}\nexport var createTemporaryReferenceSet = ${tempRefSetDecl.text.replace(/^exports\.createTemporaryReferenceSet\s*=\s*/, '')}\nexport var encodeReply = ${encodeReplyDecl.text.replace(/^exports\.encodeReply\s*=\s*/, '')}\n`

  if (/\bexports\./.test(replyStr) || /\brequire\(/.test(replyStr)) {
    throw new Error(
      `splitFlightClientReplyEsm(${pkgDir}): stray CommonJS reference remaining in ESM reply encoder`
    )
  }

  writeFile(
    path.join(pkgDir, 'esm/client-decoder.browser.production.mjs'),
    decStr
  )
  writeFile(
    path.join(pkgDir, 'esm/client-reply.browser.production.mjs'),
    replyStr
  )

  const devImportPath = `../cjs/${baseName}-client.browser.development.js`
  writeFile(
    path.join(pkgDir, 'esm/client-decoder.browser.mjs'),
    makeBrowserEsmDispatcher(
      DECODER_EXPORTS,
      './client-decoder.browser.production.mjs',
      devImportPath
    )
  )
  writeFile(
    path.join(pkgDir, 'esm/client-reply.browser.mjs'),
    makeBrowserEsmDispatcher(
      REPLY_EXPORTS,
      './client-reply.browser.production.mjs',
      devImportPath
    )
  )
  writeFile(
    path.join(pkgDir, 'esm/client.browser.mjs'),
    `export { ${DECODER_EXPORTS.join(', ')} } from "./client-decoder.browser.mjs";\nexport { ${REPLY_EXPORTS.join(', ')} } from "./client-reply.browser.mjs";\n`
  )
  writeFile(
    path.join(pkgDir, 'esm/client.browser.production.mjs'),
    `export { ${DECODER_EXPORTS.join(', ')} } from "./client-decoder.browser.production.mjs";\nexport { ${REPLY_EXPORTS.join(', ')} } from "./client-reply.browser.production.mjs";\n`
  )

  const pkgPath = path.join(pkgDir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pkg.sideEffects = false
  pkg.browser = {
    ...(pkg.browser || {}),
    './client.js': './esm/client.browser.mjs',
    './client.browser.js': './esm/client.browser.mjs',
    [`./cjs/${baseName}-client.browser.production.js`]:
      './esm/client.browser.production.mjs',
  }
  pkg.exports = {
    ...pkg.exports,
    './client': {
      workerd: './client.edge.js',
      deno: './client.edge.js',
      worker: './client.edge.js',
      node: './client.node.js',
      'edge-light': './client.edge.js',
      browser: './esm/client.browser.mjs',
      default: './client.browser.js',
    },
    './client.browser': {
      browser: './esm/client.browser.mjs',
      default: './client.browser.js',
    },
  }
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
}

module.exports = { splitFlightClientReplyEsm }
