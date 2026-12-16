(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a`, `b` and `c` load each other with `import()`, and each is entered through its own async
// parent (`p`, `q` and `r`). With content-hashed chunk paths, the outer variant of each of them
// contains the async loaders of all three, which load the inner variants.
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/p.js [test] (ecmascript, async loader)").then(({ p })=>p());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/q.js [test] (ecmascript, async loader)").then(({ q })=>q());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/r.js [test] (ecmascript, async loader)").then(({ r })=>r());
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/p.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/155bhij81kcj8.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/p.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/q.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/3pj5sd8-zgwfl.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/q.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/r.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/38bqy55nmchl_.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/r.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=39g5ntay4k_-b.js.map