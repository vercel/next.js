import { ViewTransition as _p } from "./react-core.production.mjs";
import { installViewTransition } from "next/dist/compiled/react-dom/esm/feature-view-transition.production.mjs";
import * as _dev from "../cjs/react.development.js";
export var ViewTransition = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installViewTransition(_p) : _dev.ViewTransition;
