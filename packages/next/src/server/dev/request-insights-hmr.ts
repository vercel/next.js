import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from './hot-reloader-types'

export function filterRequestInsightsHmrMessage(
  message: HmrMessageSentToBrowser,
  allowed: boolean
): HmrMessageSentToBrowser | null {
  if (allowed) return message

  switch (message.type) {
    case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_UPDATE:
    case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_WINDOW_UPDATE:
      return null
    case HMR_MESSAGE_SENT_TO_BROWSER.SYNC: {
      if (message.requestInsights === undefined) return message
      const { requestInsights: _requestInsights, ...sync } = message
      return sync
    }
    default:
      return message
  }
}
