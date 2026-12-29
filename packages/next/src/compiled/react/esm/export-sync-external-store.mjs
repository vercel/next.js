import { useSyncExternalStore as _p } from "./react-core.production.mjs";
import { installSyncExternalStore } from "next/dist/compiled/react-dom/esm/feature-sync-external-store.production.mjs";
import * as _dev from "../cjs/react.development.js";
export var useSyncExternalStore = process.env.NODE_ENV === "production" ? /*#__PURE__*/ installSyncExternalStore(_p) : _dev.useSyncExternalStore;
