// `a` loads itself with `import()`, and is entered through two async parents (`p` and `q`).
import('./p').then(({ p }) => p())
import('./q').then(({ q }) => q())
