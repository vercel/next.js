// Creating the namespace enumerates the keys of the value, which runs this trap.
const seen = []
const value = new Proxy(
  { seen },
  {
    ownKeys(target) {
      seen.push(require('./reentrant-value.js'))
      return Reflect.ownKeys(target)
    },
  }
)

__turbopack_export_value__(value)
