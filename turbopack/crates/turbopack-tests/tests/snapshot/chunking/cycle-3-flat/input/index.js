// `a`, `b` and `c` load each other with `import()`, and each is entered through its own async
// parent (`p`, `q` and `r`). With content-hashed chunk paths, the outer variant of each of them
// contains the async loaders of all three, which load the inner variants.
import('./p').then(({ p }) => p())
import('./q').then(({ q }) => q())
import('./r').then(({ r }) => r())
