(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/p.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "p",
    ()=>p
]);
function p() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a(1));
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/3a_9-e-2l27bv.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/a.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3hkf_ie0t8az_.js.map