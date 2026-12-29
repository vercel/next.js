import { useEffectEvent as _p } from "./react-core.production.mjs";
import { installEffectEvent } from "next/dist/compiled/react-dom/esm/feature-effect-event.production.mjs";
import * as _dev from "../cjs/react.development.js";
export var useEffectEvent = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installEffectEvent(_p) : _dev.useEffectEvent;
