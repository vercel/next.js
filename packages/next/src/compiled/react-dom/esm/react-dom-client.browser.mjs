import { createRoot as _p_createRoot, hydrateRoot as _p_hydrateRoot, version as _p_version, default as _p_default } from "./react-dom-client.production.mjs";
import * as _dev from "../cjs/react-dom-client.development.js";
export var createRoot = process.env.NODE_ENV === "production" ? _p_createRoot : _dev.createRoot;
export var hydrateRoot = process.env.NODE_ENV === "production" ? _p_hydrateRoot : _dev.hydrateRoot;
export var version = process.env.NODE_ENV === "production" ? _p_version : _dev.version;
export default process.env.NODE_ENV === "production" ? _p_default : _dev;
