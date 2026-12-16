(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-single/input/r.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "r",
    ()=>r
]);
function r() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-single/input/c.js [test] (ecmascript, async loader)").then(({ c })=>c());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-single/input/c.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/2irzav7h65gal.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-single/input/c.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=26wj33yz2_p7e.js.map