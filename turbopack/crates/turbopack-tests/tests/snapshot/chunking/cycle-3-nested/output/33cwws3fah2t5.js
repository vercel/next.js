(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/q.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "q",
    ()=>q
]);
function q() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript, async loader)").then(({ b })=>b());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/08sjbmyp0zb1z.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=2_7ijp_e-_ulj.js.map