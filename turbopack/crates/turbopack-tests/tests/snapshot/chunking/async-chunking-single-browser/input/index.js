// `a` and `b` load each other with `import()`, and both load `target`. With the `single` async
// chunking mode, `target` (and each of `a` and `b`) gets one async chunk group, shared by all of
// its parents, even though the parents have loaded different modules.
import('./a').then(({ a }) => a())
import('./b').then(({ b }) => b())
