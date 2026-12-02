import { djb2Hash } from '../../../shared/lib/hash'
import { getSerializedOverlayState } from 'next/dist/compiled/next-devtools'
import {
  HMR_MESSAGE_SENT_TO_SERVER,
  type RequestCurrentErrorStateMessage,
} from '../../../server/dev/hot-reloader-types'
import type { McpErrorStateResponse } from '../../../shared/lib/mcp-error-types'

export function readMcpErrorState({
  requestId,
  targetUrlHash,
}: RequestCurrentErrorStateMessage): McpErrorStateResponse {
  const url =
    targetUrlHash === undefined
      ? location.href
      : location.origin + location.pathname + location.search
  const matches = targetUrlHash === undefined || djb2Hash(url) === targetUrlHash
  // Unrelated tabs acknowledge the request without serializing their state.
  // The server compares the full URL before accepting any snapshot.
  return {
    event: HMR_MESSAGE_SENT_TO_SERVER.MCP_ERROR_STATE_RESPONSE,
    requestId,
    url: matches ? url : 'about:blank',
    errorState: matches ? getSerializedOverlayState() : null,
  }
}
