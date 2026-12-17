import { errorStyles, statusThemeCss } from '../builtin/error-styles'

export function HTTPAccessErrorFallback({
  status,
  message,
}: {
  status: number
  message: string
}) {
  return (
    <>
      {/* <head> */}
      <title>{`${status}: ${message}`}</title>
      {/* </head> */}
      <main
        role="alert"
        data-next-error=""
        style={{ ...errorStyles.container, gap: '16px' }}
      >
        <style dangerouslySetInnerHTML={{ __html: statusThemeCss }} />
        <p className="next-error-h1" style={errorStyles.title}>
          {status}
        </p>
        <h1 style={errorStyles.message}>{message}</h1>
      </main>
    </>
  )
}
