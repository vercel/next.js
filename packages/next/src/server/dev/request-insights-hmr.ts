import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from './hot-reloader-types'
import { getRequestInsightsWindowSnapshot } from '../lib/trace/request-insights'

export function filterRequestInsightsHmrMessage(
  message: HmrMessageSentToBrowser,
  allowed: boolean
): HmrMessageSentToBrowser | null {
  if (allowed) return message

  switch (message.type) {
    case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_UPDATE:
    case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_WINDOW_UPDATE:
    case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_SNAPSHOT:
      return null
    case HMR_MESSAGE_SENT_TO_BROWSER.SYNC: {
      if (
        message.requestInsights === undefined &&
        message.requestInsightsResync === undefined
      ) {
        return message
      }
      const {
        requestInsights: _requestInsights,
        requestInsightsResync: _requestInsightsResync,
        ...sync
      } = message
      return sync
    }
    default:
      return message
  }
}

export function createRequestInsightsResyncHandler(
  allowed: boolean,
  send: (message: HmrMessageSentToBrowser) => void
): (() => void) | undefined {
  if (!allowed) return

  let sent = false
  return () => {
    if (sent) return
    sent = true
    // Snapshot and send synchronously so no live delta can overtake the reply.
    send({
      type: HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_SNAPSHOT,
      snapshot: getRequestInsightsWindowSnapshot(),
    })
  }
}
