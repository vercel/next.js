// A basic implementation to allow loaders access to loaderContext.currentTraceSpan

import type { Span } from '../../../trace'
import type {
  Compiler,
  Compilation,
  LoaderContext,
  Module,
  RspackPluginInstance,
} from '@rspack/core'
import type { webpack } from 'next/dist/compiled/webpack/webpack'

import { getRspackCore } from '../../../shared/lib/get-rspack'

const pluginName = 'RspackProfilingPlugin'
const moduleSpansByCompilation = new WeakMap<
  Compilation,
  WeakMap<Module, Span>
>()
export const compilationSpans: WeakMap<
  Compiler | Compilation | webpack.Compiler | webpack.Compilation,
  Span
> = new WeakMap()

export class RspackProfilingPlugin implements RspackPluginInstance {
  runWebpackSpan: Span

  constructor({ runWebpackSpan }: { runWebpackSpan: Span }) {
    this.runWebpackSpan = runWebpackSpan
  }

  apply(compiler: Compiler) {
    compiler.hooks.thisCompilation.tap(
      { name: pluginName, stage: -Infinity },
      (compilation) => {
        const rspack = getRspackCore()

        moduleSpansByCompilation.set(compilation, new WeakMap())
        compilationSpans.set(
          compilation,
          this.runWebpackSpan.traceChild('compilation-' + compilation.name)
        )

        const compilationSpan = this.runWebpackSpan.traceChild(
          `compilation-${compilation.name}`
        )

        const moduleHooks = rspack.NormalModule.getCompilationHooks(compilation)
        moduleHooks.loader.tap(
          pluginName,
          (
            loaderContext: LoaderContext & { currentTraceSpan?: Span },
            module: Module
          ) => {
            const moduleSpan = moduleSpansByCompilation
              .get(compilation)
              ?.get(module)
            loaderContext.currentTraceSpan = moduleSpan
          }
        )

        compilation.hooks.buildModule.tap(pluginName, (module) => {
          const span = compilationSpan.traceChild('build-module')
          span.setAttribute(
            'name',
            'userRequest' in module && typeof module.userRequest === 'string'
              ? module.userRequest
              : undefined
          )
          span.setAttribute('layer', module.layer)

          moduleSpansByCompilation?.get(compilation)?.set(module, span)
        })

        compilation.hooks.succeedModule.tap(pluginName, (module) => {
          moduleSpansByCompilation?.get(compilation)?.get(module)?.stop()
        })
      }
    )
  }
}
