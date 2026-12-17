/**
 * Shared utilities for MCP tools that communicate with the browser.
 * This module provides a common infrastructure for request-response
 * communication between MCP endpoints and browser sessions via HMR.
 */

import { nanoid } from 'next/dist/compiled/nanoid'
import type {
  HMR_MESSAGE_SENT_TO_BROWSER,
  HmrMessageSentToBrowser,
} from '../../../dev/hot-reloader-types'

export const DEFAULT_BROWSER_REQUEST_TIMEOUT_MS = 5000

/**
 * For a tool that reports what it has without the browser: how long to wait
 * for a first answer, and for another one after each answer. A connected page
 * that is still loading, or a tab that is not responding, never answers, and
 * must not hold up every call for the full timeout.
 */
export const BEST_EFFORT_BROWSER_REQUEST_TIMEOUT_MS = 1500
export const BEST_EFFORT_BROWSER_REQUEST_SETTLE_MS = 250

export type BrowserResponse<T> = {
  url: string
  data: T
}

type PendingRequest<T> = {
  responses: BrowserResponse<T>[]
  expectedCount: number
  resolve: (value: BrowserResponse<T>[]) => void
  reject: (reason?: unknown) => void
  timeout: NodeJS.Timeout
  settleMs: number | undefined
  settleTimeout: NodeJS.Timeout | undefined
}

const pendingRequests = new Map<string, PendingRequest<unknown>>()

export function createBrowserRequest<T>(
  messageType: HMR_MESSAGE_SENT_TO_BROWSER,
  sendHmrMessage: (message: HmrMessageSentToBrowser) => void,
  getActiveConnectionCount: () => number,
  timeoutMs: number,
  /**
   * When set, the request resolves with the answers it has once no further
   * one arrives within this time, instead of waiting for every connection.
   */
  settleMs?: number
): Promise<{ responses: BrowserResponse<T>[]; expectedCount: number }> {
  const connectionCount = getActiveConnectionCount()
  if (connectionCount === 0) {
    return Promise.resolve({ responses: [], expectedCount: 0 })
  }

  const requestId = `mcp-${messageType}-${nanoid()}`

  const responsePromise = new Promise<BrowserResponse<T>[]>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = pendingRequests.get(requestId)
        clearTimeout(pending?.settleTimeout)
        if (pending && pending.responses.length > 0) {
          resolve(pending.responses as BrowserResponse<T>[])
        } else {
          reject(
            new Error(
              `Timeout waiting for response from frontend. The browser may not be responding to HMR messages.`
            )
          )
        }
        pendingRequests.delete(requestId)
      }, timeoutMs)

      pendingRequests.set(requestId, {
        responses: [],
        expectedCount: connectionCount,
        resolve: resolve as (value: BrowserResponse<unknown>[]) => void,
        reject,
        timeout,
        settleMs,
        settleTimeout: undefined,
      })
    }
  )

  sendHmrMessage({
    type: messageType,
    requestId,
  } as HmrMessageSentToBrowser)

  return responsePromise.then((responses) => ({
    responses,
    expectedCount: connectionCount,
  }))
}

export function handleBrowserPageResponse<T>(
  requestId: string,
  data: T,
  url: string
): void {
  if (!url) {
    throw new Error(
      'URL is required in MCP browser response. This is a bug in Next.js.'
    )
  }

  const pending = pendingRequests.get(requestId)
  if (pending) {
    pending.responses.push({ url, data })
    clearTimeout(pending.settleTimeout)
    const finish = () => {
      clearTimeout(pending.timeout)
      pending.resolve(pending.responses)
      pendingRequests.delete(requestId)
    }
    if (pending.responses.length >= pending.expectedCount) {
      finish()
    } else if (pending.settleMs !== undefined) {
      pending.settleTimeout = setTimeout(finish, pending.settleMs)
    }
  }
}
