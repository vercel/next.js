import { patchConsoleError } from './errors/intercept-console-error'
import { handleGlobalErrors } from './errors/use-error-handler'
import { initializeDebugLogForwarding } from './forward-logs'
import { watchSuspenseLayoutShifts } from './suspense-layout-shift'

handleGlobalErrors()
patchConsoleError()

initializeDebugLogForwarding('app')

if (process.env.__NEXT_SUSPENSE_LAYOUT_SHIFT_WARNING) {
  watchSuspenseLayoutShifts()
}
