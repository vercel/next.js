module.exports=["[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/b.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "b",
    ()=>b
]);
function b() {
    console.log('b');
    __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/target.js [test] (ecmascript, async loader)").then(({ target })=>target());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/target.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1jsg_tests_snapshot_chunking_async-chunking-single-node_input_0hnw27e22gmtc._.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-node/input/target.js [test] (ecmascript)");
    });
});
})];

//# sourceMappingURL=1jsg_tests_snapshot_chunking_async-chunking-single-node_input_0bxxxnfenk0l1._.js.map