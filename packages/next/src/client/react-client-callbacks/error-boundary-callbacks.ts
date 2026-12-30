// This file is only used in app router due to the specific error state handling.

import type { ErrorInfo } from 'react'
import { isNextRouterError } from '../components/is-next-router-error'
import { isBailoutToCSRError } from '../../shared/lib/lazy-dynamic/bailout-to-csr'
import { reportGlobalError } from './report-global-error'
import { ErrorBoundaryHandler } from '../components/error-boundary'
import DefaultErrorBoundary from '../components/builtin/global-error'
import type { RuntimeErrorBoundary } from '../../server/dev/hot-reloader-types'

export function onCaughtError(
  thrownValue: unknown,
  errorInfo: ErrorInfo & { errorBoundary?: React.Component }
) {
  const errorBoundaryComponent = errorInfo.errorBoundary?.constructor

  let isImplicitErrorBoundary =
    errorBoundaryComponent === ErrorBoundaryHandler &&
    (errorInfo.errorBoundary! as InstanceType<typeof ErrorBoundaryHandler>)
      .props.errorComponent === DefaultErrorBoundary
  let boundary: RuntimeErrorBoundary | undefined

  if (process.env.NODE_ENV !== 'production') {
    const { AppDevOverlayErrorBoundary } =
      require('../../next-devtools/userspace/app/app-dev-overlay-error-boundary') as typeof import('../../next-devtools/userspace/app/app-dev-overlay-error-boundary')

    if (errorBoundaryComponent === AppDevOverlayErrorBoundary) {
      isImplicitErrorBoundary = true
    }

    if (
      process.env.__NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR &&
      errorInfo.errorBoundary
    ) {
      let component: any = errorBoundaryComponent
      let kind: 'default-global' | 'custom-global' | 'custom' = 'custom'
      if (errorBoundaryComponent === AppDevOverlayErrorBoundary) {
        component = (
          errorInfo.errorBoundary as InstanceType<
            typeof AppDevOverlayErrorBoundary
          >
        ).props.globalError[0]
        kind =
          component === DefaultErrorBoundary
            ? 'default-global'
            : 'custom-global'
      } else if (errorBoundaryComponent === ErrorBoundaryHandler) {
        component = (
          errorInfo.errorBoundary as InstanceType<typeof ErrorBoundaryHandler>
        ).props.errorComponent
        kind = component === DefaultErrorBoundary ? 'default-global' : 'custom'
      }
      const name = component?.displayName || component?.name
      boundary = { kind, ...(typeof name === 'string' && name ? { name } : {}) }
    }

    const { SEGMENT_EXPLORER_SIMULATED_ERROR_MESSAGE } =
      require('../../next-devtools/userspace/app/segment-explorer-node') as typeof import('../../next-devtools/userspace/app/segment-explorer-node')
    if (
      thrownValue instanceof Error &&
      thrownValue.message === SEGMENT_EXPLORER_SIMULATED_ERROR_MESSAGE
    ) {
      return
    }
  }

  if (isImplicitErrorBoundary) {
    return reportUncaughtError(thrownValue, boundary)
  }

  if (isBailoutToCSRError(thrownValue) || isNextRouterError(thrownValue)) return

  if (process.env.NODE_ENV !== 'production') {
    const devToolErrorMod =
      require('../../next-devtools/userspace/app/errors') as typeof import('../../next-devtools/userspace/app/errors')
    const errorBoundaryName =
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (errorBoundaryComponent as any)?.displayName ||
      errorBoundaryComponent?.name ||
      'Unknown'

    const componentThatErroredFrame = errorInfo?.componentStack?.split('\n')[1]
    const matches =
      componentThatErroredFrame?.match(/\s+at (\w+)\s+|(\w+)@/) ?? []
    const componentThatErroredName = matches[1] || matches[2] || 'Unknown'

    const errorBoundaryMessage = `It was handled by the <${errorBoundaryName}> error boundary.`
    const componentErrorMessage = componentThatErroredName
      ? `The above error occurred in the <${componentThatErroredName}> component.`
      : `The above error occurred in one of your components.`

    const errorLocation = `${componentErrorMessage} ${errorBoundaryMessage}`
    const error = devToolErrorMod.decorateDevError(thrownValue)

    devToolErrorMod.originConsoleError('%o\n\n%s', thrownValue, errorLocation)

    if (process.env.__NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR) {
      devToolErrorMod.handleClientError(error, { fatal: false, boundary })
    } else {
      devToolErrorMod.handleClientError(error)
    }
  } else {
    console.error(thrownValue)
  }
}

export function onUncaughtError(thrownValue: unknown) {
  reportUncaughtError(thrownValue)
}

function reportUncaughtError(
  thrownValue: unknown,
  boundary: RuntimeErrorBoundary | undefined = undefined
) {
  if (isBailoutToCSRError(thrownValue) || isNextRouterError(thrownValue)) return

  if (process.env.NODE_ENV !== 'production') {
    const error = (
      require('../../next-devtools/userspace/app/errors') as typeof import('../../next-devtools/userspace/app/errors')
    ).decorateDevError(thrownValue)
    if (process.env.__NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR) {
      const { setRuntimeErrorMetadata } =
        require('../../next-devtools/userspace/app/errors/runtime-error-metadata') as typeof import('../../next-devtools/userspace/app/errors/runtime-error-metadata')
      setRuntimeErrorMetadata(error, { fatal: true, boundary })
    }

    reportGlobalError(error)
  } else {
    reportGlobalError(thrownValue)
  }
}
