(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1xmd2bg3j89b4.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/0i-lhtbzli607.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` and `b` load each other with `import()`, and both load `target`. With the `single` async
// chunking mode, `target` (and each of `a` and `b`) gets one async chunk group, shared by all of
// its parents, even though the parents have loaded different modules.
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript, async loader)").then(({ b })=>b());
})]);

//# sourceMappingURL=1j08z6xl4t558.js.map