/*
 * Partially adapted from @babel/core (MIT license).
 */

import type {
  BabelFile,
  PluginPass as BabelPluginPass,
} from 'next/dist/compiled/babel/core'
import traverse from 'next/dist/compiled/babel/traverse'
import generate, {
  type GeneratorResult,
} from 'next/dist/compiled/babel/generator'
import normalizeFile from 'next/dist/compiled/babel/core-lib-normalize-file'
import normalizeOpts from 'next/dist/compiled/babel/core-lib-normalize-opts'
import loadBlockHoistPlugin from 'next/dist/compiled/babel/core-lib-block-hoist-plugin'
import PluginPass from 'next/dist/compiled/babel/core-lib-plugin-pass'

import getConfig, {
  type BabelPlugin,
  type BabelPluginPassList,
  type ResolvedBabelConfig,
} from './get-config'
import { consumeIterator } from './util'
import type { Span } from '../../../trace'
import type { NextBabelLoaderOptions, NextJsLoaderContext } from './types'
import type { SourceMap } from './util'

function getTraversalParams(file: BabelFile, pluginPairs: BabelPluginPassList) {
  const passPairs: Array<[BabelPlugin, BabelPluginPass]> = []
  const passes: BabelPluginPass[] = []
  const visitors = []

  for (const plugin of pluginPairs.concat(loadBlockHoistPlugin())) {
    const pass: BabelPluginPass = new PluginPass(
      file,
      plugin.key,
      plugin.options
    )
    passPairs.push([plugin, pass])
    passes.push(pass)
    visitors.push(plugin.visitor)
  }

  return { passPairs, passes, visitors }
}

function invokePluginPre(
  file: BabelFile,
  passPairs: Array<[BabelPlugin, BabelPluginPass]>
) {
  for (const [{ pre }, pass] of passPairs) {
    if (pre) {
      pre.call(pass, file)
    }
  }
}

function invokePluginPost(
  file: BabelFile,
  passPairs: Array<[BabelPlugin, BabelPluginPass]>
) {
  for (const [{ post }, pass] of passPairs) {
    if (post) {
      post.call(pass, file)
    }
  }
}

function transformAstPass(
  file: BabelFile,
  pluginPairs: BabelPluginPassList,
  parentSpan: Span
) {
  const { passPairs, passes, visitors } = getTraversalParams(file, pluginPairs)

  invokePluginPre(file, passPairs)
  const visitor = traverse.visitors.merge(
    visitors,
    passes,
    // @ts-ignore - the exported types are incorrect here
    file.opts.wrapPluginVisitorMethod
  )

  parentSpan
    .traceChild('babel-turbo-traverse')
    .traceFn(() => traverse(file.ast, visitor, file.scope))

  invokePluginPost(file, passPairs)
}

function transformAst(
  file: BabelFile,
  babelConfig: ResolvedBabelConfig,
  parentSpan: Span
) {
  for (const pluginPairs of babelConfig.passes) {
    transformAstPass(file, pluginPairs, parentSpan)
  }
}

export default async function transform(
  ctx: NextJsLoaderContext,
  source: string,
  inputSourceMap: SourceMap | null | undefined,
  loaderOptions: NextBabelLoaderOptions,
  filename: string,
  target: string,
  parentSpan: Span
): Promise<GeneratorResult> {
  const getConfigSpan = parentSpan.traceChild('babel-turbo-get-config')

  const babelConfig = await getConfig(ctx, {
    source,
    loaderOptions,
    inputSourceMap: inputSourceMap ?? undefined,
    target,
    filename,
  })
  if (!babelConfig) {
    return { code: source, map: inputSourceMap ?? null }
  }
  getConfigSpan.stop()

  const normalizeSpan = parentSpan.traceChild('babel-turbo-normalize-file')
  const file = consumeIterator<BabelFile>(
    normalizeFile(babelConfig.passes, normalizeOpts(babelConfig), source)
  )
  normalizeSpan.stop()

  const transformSpan = parentSpan.traceChild('babel-turbo-transform')
  transformAst(file, babelConfig, transformSpan)
  transformSpan.stop()

  const generateSpan = parentSpan.traceChild('babel-turbo-generate')
  const { code, map } = generate(
    file.ast,
    file.opts.generatorOpts ?? undefined,
    file.code
  )
  generateSpan.stop()

  return { code, map }
}
