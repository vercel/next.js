import type { OverlayState } from '../../next-devtools/dev-overlay/shared'

export interface OverlayStateWithUrl {
  url: string
  errorState: OverlayState | null
}

export interface McpErrorStateResponse {
  event: string
  requestId: string
  errorState: OverlayState | null
  url: string
  /**
   * Whether the document has been received in full: the HTML stream has ended,
   * so every Suspense boundary of the initial load has its content. Images
   * and other subresources may still be loading.
   */
  loaded?: boolean
}
