(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-single/input/a.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "a",
    ()=>a
]);
function a(depth) {
    return depth > 0 ? __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-single/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a(depth - 1)) : depth;
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-single/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.resolve().then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-single/input/a.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=1_lxtcx6kw4ww.js.map