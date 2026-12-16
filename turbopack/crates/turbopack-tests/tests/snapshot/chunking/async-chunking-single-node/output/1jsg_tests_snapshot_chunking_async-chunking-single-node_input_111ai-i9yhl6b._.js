module.exports=["[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1jsg_tests_snapshot_chunking_async-chunking-single-node_input_0crlfb3141rhw._.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/a.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1jsg_tests_snapshot_chunking_async-chunking-single-node_input_0bxxxnfenk0l1._.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/b.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` and `b` load each other with `import()`, and both load `target`. With the `single` async
// chunking mode, `target` (and each of `a` and `b`) gets one async chunk group, shared by all of
// its parents, even though the parents have loaded different modules.
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/b.js [test] (ecmascript, async loader)").then(({ b })=>b());
})];

//# sourceMappingURL=1jsg_tests_snapshot_chunking_async-chunking-single-node_input_111ai-i9yhl6b._.js.map