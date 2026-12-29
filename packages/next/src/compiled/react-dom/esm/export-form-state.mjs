import { useFormState as _p } from "./react-dom-core.production.mjs";
import { installActionState } from "./feature-action-state.production.mjs";
import * as _dev from "../cjs/react-dom.development.js";
export var useFormState = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installActionState(_p) : _dev.useFormState;
