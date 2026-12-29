import { createFromFetch as _p_createFromFetch, createFromReadableStream as _p_createFromReadableStream, createServerReference as _p_createServerReference, registerServerReference as _p_registerServerReference } from "./client-decoder.browser.production.mjs";
import * as _dev from "../cjs/react-server-dom-turbopack-client.browser.development.js";
export var createFromFetch = process.env.NODE_ENV === "production" ? _p_createFromFetch : _dev.createFromFetch;
export var createFromReadableStream = process.env.NODE_ENV === "production" ? _p_createFromReadableStream : _dev.createFromReadableStream;
export var createServerReference = process.env.NODE_ENV === "production" ? _p_createServerReference : _dev.createServerReference;
export var registerServerReference = process.env.NODE_ENV === "production" ? _p_registerServerReference : _dev.registerServerReference;