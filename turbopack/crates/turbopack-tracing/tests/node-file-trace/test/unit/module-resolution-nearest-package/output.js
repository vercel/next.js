;[
  // `consumer` has its own versions of `legacy` and `conditional`, and other versions of both
  // exist in an outer `node_modules`. As in Node.js, only the nearest version resolves, even when
  // the two versions don't have the same export conditions. The outer `legacy/package.json` is
  // listed because its `exports` field is read while collecting candidates.
  'package.json',
  'test/unit/module-resolution-nearest-package/input.js',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/index.js',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/node_modules/conditional/cjs/index.cjs',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/node_modules/conditional/esm/index.mjs',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/node_modules/conditional/package.json',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/node_modules/legacy/index.js',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/node_modules/legacy/package.json',
  'test/unit/module-resolution-nearest-package/node_modules/consumer/package.json',
  'test/unit/module-resolution-nearest-package/node_modules/legacy/package.json',
]
