// `a` and `b` load each other with `import()`, but are entered through different async parents
// (`p` and `q`), so neither of them is loaded on every path to the other. With the `single` async
// chunking mode and content-hashed chunk paths, the async loaders of `a` and `b` end up in each
// other's chunks, which must not make their chunk paths depend on each other.
import('./p').then(({ p }) => p())
import('./q').then(({ q }) => q())
