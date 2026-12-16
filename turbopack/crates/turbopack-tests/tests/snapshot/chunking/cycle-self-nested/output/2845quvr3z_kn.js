(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/q.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "q",
    ()=>q
]);
function q() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a(2));
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1c1opv4-1mj20.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3sxuy76cgzdu2.js.map