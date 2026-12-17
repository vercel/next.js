export function eventRequestInsightsUsed() {
  return {
    eventName: 'NEXT_REQUEST_INSIGHTS_USED',
    payload: { source: 'web-ui' },
  }
}
