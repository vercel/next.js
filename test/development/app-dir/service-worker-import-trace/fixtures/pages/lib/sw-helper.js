// This package does not exist: the worker build reports a module-not-found issue here.
import missing from 'service-worker-only-missing-package'

export function helper() {
  return missing
}
