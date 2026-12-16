(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/1do3_crates_turbopack-tests_tests_snapshot_imports_import-defer_input_13ac9gsb4acao._.js",(()=>{"use strict";return["[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/barrel.js [test] (ecmascript) <locals>",((__turbopack_context__) => {


;
console.log('barrel side effect');
__turbopack_context__.s([]);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/index.js [test] (ecmascript)",((__turbopack_context__) => {


// prettier-ignore
var __TURBOPACK__deferred__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$lib$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.D("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/lib.js [test] (ecmascript)");
// prettier-ignore
var __TURBOPACK__deferred__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$reexported$2e$js__$5b$test$5d$__$28$ecmascript$29$__after__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$barrel$2e$js__$5b$test$5d$__$28$ecmascript$29$__$3c$locals$3e$__ = __turbopack_context__.D("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/reexported.js [test] (ecmascript)", "[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/barrel.js [test] (ecmascript) <locals>");
;
;
function useLib() {
    return __TURBOPACK__deferred__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$lib$2e$js__$5b$test$5d$__$28$ecmascript$29$__()["used"];
}
function useBarrel() {
    // Resolved to `reexported.js`, evaluating `barrel.js` first
    return __TURBOPACK__deferred__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$reexported$2e$js__$5b$test$5d$__$28$ecmascript$29$__after__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$import$2d$defer$2f$input$2f$barrel$2e$js__$5b$test$5d$__$28$ecmascript$29$__$3c$locals$3e$__()["reexported"];
}
async function dynamicLib() {
    // prettier-ignore
    const ns = await __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/dynamic.js [test] (ecmascript, async loader)", [
        "value"
    ]);
    return ns.value;
}
useLib();
useBarrel();
dynamicLib();
__turbopack_context__.s([
    "dynamicLib",
    0,
    dynamicLib,
    "useBarrel",
    0,
    useBarrel,
    "useLib",
    0,
    useLib
]);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/lib.js [test] (ecmascript)",((__turbopack_context__) => {


const used = 'used-export';
const unused = 'UNUSED_EXPORT_SHOULD_BE_TREE_SHAKEN';
__turbopack_context__.s([
    "used",
    0,
    used
]);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/reexported.js [test] (ecmascript)",((__turbopack_context__) => {


const reexported = 'reexported';
__turbopack_context__.s([
    "reexported",
    0,
    reexported
]);
})]})(),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/import-defer/input/dynamic.js [test] (ecmascript, async module flag)",(function(__turbopack_context__){

__turbopack_context__.v(false);
})]);

//# sourceMappingURL=1do3_crates_turbopack-tests_tests_snapshot_imports_import-defer_input_13ac9gsb4acao._.js.map