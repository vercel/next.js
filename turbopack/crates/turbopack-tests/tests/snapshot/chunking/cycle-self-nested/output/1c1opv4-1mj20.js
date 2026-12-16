(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "a",
    ()=>a
]);
function a(depth) {
    return depth > 0 ? __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a(depth - 1)) : depth;
}
})]);

//# sourceMappingURL=1osaglc_m8cji.js.map