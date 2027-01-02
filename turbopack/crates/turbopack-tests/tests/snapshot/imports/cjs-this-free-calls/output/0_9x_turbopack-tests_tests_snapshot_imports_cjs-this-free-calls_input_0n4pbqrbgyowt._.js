(()=>{"use strict";(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/0_9x_turbopack-tests_tests_snapshot_imports_cjs-this-free-calls_input_0n4pbqrbgyowt._.js","[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/index.js [test] (ecmascript)",((__turbopack_context__) => {


var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$index$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/index.js [test] (ecmascript)");
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$jsx$2d$runtime$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/jsx-runtime.js [test] (ecmascript)");
;
;
function App() {
    const [count] = __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$index$2e$js__$5b$test$5d$__$28$ecmascript$29$__["useState"](0);
    const doubled = __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$index$2e$js__$5b$test$5d$__$28$ecmascript$29$__["useMemo"](()=>count * 2, [
        count
    ]);
    return __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$jsx$2d$runtime$2e$js__$5b$test$5d$__$28$ecmascript$29$__["jsxs"](__TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$jsx$2d$runtime$2e$js__$5b$test$5d$__$28$ecmascript$29$__["Fragment"], {
        children: [
            __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$jsx$2d$runtime$2e$js__$5b$test$5d$__$28$ecmascript$29$__["jsx"]('p', {
                children: count
            }),
            __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$jsx$2d$runtime$2e$js__$5b$test$5d$__$28$ecmascript$29$__["jsx"]('p', {
                children: doubled
            })
        ]
    });
}
function callComponent() {
    return (0, __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$imports$2f$cjs$2d$this$2d$free$2d$calls$2f$input$2f$node_modules$2f$react$2d$shaped$2f$index$2e$js__$5b$test$5d$__$28$ecmascript$29$__["Component"])({}, {}, null);
}
__turbopack_context__.s([
    "App",
    0,
    App,
    "callComponent",
    0,
    callComponent
]);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/cjs/react-shaped-jsx-runtime.production.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {


// Shaped like `react/cjs/react-jsx-runtime.production.js`.
var REACT_ELEMENT_TYPE = Symbol.for('react.transitional.element');
var REACT_FRAGMENT_TYPE = Symbol.for('react.fragment');
function jsxProd(type, config, maybeKey) {
    return {
        $$typeof: REACT_ELEMENT_TYPE,
        type: type,
        key: maybeKey,
        props: config
    };
}
exports.Fragment = REACT_FRAGMENT_TYPE;
exports.jsx = jsxProd;
exports.jsxs = jsxProd;
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/cjs/react-shaped.production.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {


// Shaped like `react/cjs/react.production.js`.
var ReactSharedInternals = {
    H: null
};
function Component(props, context, updater) {
    this.props = props;
    this.context = context;
    this.updater = updater;
}
exports.Component = Component;
exports.useState = function(initialState) {
    return ReactSharedInternals.H.useState(initialState);
};
exports.useMemo = function(create, deps) {
    return ReactSharedInternals.H.useMemo(create, deps);
};
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {


// Shaped like `react/index.js`. The snapshot compiles with `NODE_ENV=production`.
if ("TURBOPACK compile-time truthy", 1) {
    module.exports = __turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/cjs/react-shaped.production.js [test] (ecmascript)");
} else //TURBOPACK unreachable
;
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/jsx-runtime.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {


// Shaped like `react/jsx-runtime.js`, see `index.js`.
if ("TURBOPACK compile-time truthy", 1) {
    module.exports = __turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/cjs-this-free-calls/input/node_modules/react-shaped/cjs/react-shaped-jsx-runtime.production.js [test] (ecmascript)");
} else //TURBOPACK unreachable
;
})]);})()

//# sourceMappingURL=0_9x_turbopack-tests_tests_snapshot_imports_cjs-this-free-calls_input_0n4pbqrbgyowt._.js.map