import { isNextDev } from 'e2e-utils'
import { runCustomBotTests } from '../metadata-streaming-cache-components-custom-bots-test-utils'

const describeCacheComponents = isNextDev ? describe.skip : describe

describeCacheComponents.each([false])(
  'metadata streaming with a custom bot list (parallelRouteMetadata: %s)',
  (parallelRouteMetadata) => {
    runCustomBotTests(__dirname, parallelRouteMetadata)
  }
)
