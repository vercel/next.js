# next-minify

Minifies whole JavaScript files with the SWC Next minifier. The `minify` and `minifySync`
bindings of `next-napi-bindings` and `wasm` use it, and the webpack minify plugin
(`packages/next/src/build/webpack/plugins/minify-webpack-plugin`) calls those bindings.

Turbopack minifies its chunks with its own code in `turbopack-ecmascript`.

The options are the subset of SWC's `JsMinifyOptions` that the plugin uses, with the same names.
An option this crate does not support is an error, so that a caller does not silently get a
different result.
