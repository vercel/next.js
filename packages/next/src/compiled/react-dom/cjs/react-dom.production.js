/**
 * @license React
 * react-dom.production.js
 *
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

"use strict";
var React = require("next/dist/compiled/react");
function formatProdErrorMessage(code, ...args) {
  return "Minified React error #" + code + "; visit https://react.dev/errors/" + code + (args.length ? "?args[]=" + args.map(encodeURIComponent).join("&args[]=") : "") + " for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";
}
function noop() {}
var str = v => ("string" === typeof v ? v : void 0),
  Internals = { d: { f: noop, r() { throw Error(formatProdErrorMessage(522)); }, D: noop, C: noop, L: noop, m: noop, X: noop, S: noop, M: noop }, p: 0, findDOMNode: null },
  REACT_PORTAL_TYPE = Symbol.for("react.portal"),
  REACT_RECOVERABLE_TYPE = Symbol.for("react.recoverable"),
  REACT_OPTIMISTIC_KEY = Symbol.for("react.optimistic_key"),
  ReactSharedInternals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
var getCrossOriginStringAs = (as, input) => "font" === as ? "" : "string" === typeof input ? ("use-credentials" === input ? input : "") : void 0;
exports.__DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE = Internals;
exports.browser = reason => ({ $$typeof: REACT_RECOVERABLE_TYPE, _reason: reason });
exports.createPortal = (children, container, key = null) => {
  if (!container || (1 !== container.nodeType && 9 !== container.nodeType && 11 !== container.nodeType))
    throw Error(formatProdErrorMessage(299));
  return { $$typeof: REACT_PORTAL_TYPE, key: null == key ? null : key === REACT_OPTIMISTIC_KEY ? REACT_OPTIMISTIC_KEY : "" + key, children, containerInfo: container, implementation: null };
};
exports.flushSync = fn => {
  var prevT = ReactSharedInternals.T, prevP = Internals.p;
  try {
    if (((ReactSharedInternals.T = null), (Internals.p = 2), fn)) return fn();
  } finally {
    (ReactSharedInternals.T = prevT), (Internals.p = prevP), Internals.d.f();
  }
};
exports.preconnect = (href, options) => {
  "string" === typeof href && Internals.d.C(href, options ? ("string" === typeof options.crossOrigin ? ("use-credentials" === options.crossOrigin ? options.crossOrigin : "") : void 0) : null);
};
exports.prefetchDNS = href => { "string" === typeof href && Internals.d.D(href); };
exports.preinit = (href, options) => {
  if ("string" === typeof href && options && "string" === typeof options.as) {
    var as = options.as, opts = { crossOrigin: getCrossOriginStringAs(as, options.crossOrigin), integrity: str(options.integrity), fetchPriority: str(options.fetchPriority) };
    "style" === as ? Internals.d.S(href, str(options.precedence), opts) : "script" === as && ((opts.nonce = str(options.nonce)), Internals.d.X(href, opts));
  }
};
exports.preinitModule = (href, options) => {
  if ("string" === typeof href)
    if ("object" === typeof options && null !== options)
      (null == options.as || "script" === options.as) && Internals.d.M(href, { crossOrigin: getCrossOriginStringAs(options.as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), fetchPriority: str(options.fetchPriority) });
    else null == options && Internals.d.M(href);
};
exports.preload = (href, options) => {
  if ("string" === typeof href && "object" === typeof options && null !== options && "string" === typeof options.as) {
    var as = options.as;
    Internals.d.L(href, as, { crossOrigin: getCrossOriginStringAs(as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), type: str(options.type), fetchPriority: str(options.fetchPriority), referrerPolicy: str(options.referrerPolicy), imageSrcSet: str(options.imageSrcSet), imageSizes: str(options.imageSizes), media: str(options.media) });
  }
};
exports.preloadModule = (href, options) => {
  if ("string" === typeof href)
    options
      ? Internals.d.m(href, { as: str(options.as) && "script" !== options.as ? options.as : void 0, crossOrigin: getCrossOriginStringAs(options.as, options.crossOrigin), integrity: str(options.integrity), nonce: str(options.nonce), fetchPriority: str(options.fetchPriority) })
      : Internals.d.m(href);
};
exports.requestFormReset = form => Internals.d.r(form);
exports.unstable_batchedUpdates = (fn, a) => fn(a);
exports.useFormState = (action, initialState, permalink) => ReactSharedInternals.H.useFormState(action, initialState, permalink);
exports.useFormStatus = () => ReactSharedInternals.H.useHostTransitionStatus();
exports.version = "19.3.0-canary-a1612768-20261130";
