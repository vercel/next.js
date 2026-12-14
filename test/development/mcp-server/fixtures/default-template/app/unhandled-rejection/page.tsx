export default function UnhandledRejectionPage() {
  // Intentionally not awaited or caught, so it becomes an unhandled rejection.
  Promise.reject(new Error('Test unhandled rejection'))
  return <p>unhandled rejection</p>
}
