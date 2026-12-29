import { useActionState as _p } from "./react-core.production.mjs";
import { installActionState } from "next/dist/compiled/react-dom/esm/feature-action-state.production.mjs";
import * as _dev from "../cjs/react.development.js";
export var useActionState = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installActionState(_p) : _dev.useActionState;
