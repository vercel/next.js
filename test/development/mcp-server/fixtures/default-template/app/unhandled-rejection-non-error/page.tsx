export default function UnhandledRejectionNonErrorPage() {
  // Intentionally not awaited or caught, so they become unhandled rejections.
  // A null-prototype object throws when converted with `String()`.
  Promise.reject(Object.create(null))
  Promise.reject({ code: 'TEST_PLAIN_OBJECT_REJECTION' })
  return <p>unhandled non-error rejection</p>
}
