(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/b.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "b",
    ()=>b
]);
function b() {
    console.log('b');
    __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/target.js [test] (ecmascript, async loader)").then(({ target })=>target());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/target.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/0bv42wge83ewz.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-nested-browser/input/target.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=13lavto2oclhi.js.map