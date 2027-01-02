import { withAuth } from './auth'

function middleware(request) {
  return app.middleware(request)
}

export const handlers = { middleware }

export const options = { middleware: true }

export function compose(middleware) {
  return middleware()
}

export default withAuth(middleware)
