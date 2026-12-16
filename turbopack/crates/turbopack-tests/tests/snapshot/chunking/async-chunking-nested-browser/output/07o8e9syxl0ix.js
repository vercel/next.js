(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1rl5wbqlf2fzm.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/a.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/0wuv46umy6_mz.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/b.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` and `b` load each other with `import()`, and both load `target`. With the `single` async
// chunking mode, `target` (and each of `a` and `b`) gets one async chunk group, shared by all of
// its parents, even though the parents have loaded different modules.
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/b.js [test] (ecmascript, async loader)").then(({ b })=>b());
})]);

//# sourceMappingURL=3-yzcnheyto6w.js.map