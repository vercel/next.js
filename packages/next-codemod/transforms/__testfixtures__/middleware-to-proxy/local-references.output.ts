import { withAuth } from './auth'

function proxy(request) {
  return app.middleware(request)
}

export const handlers = { middleware: proxy }

export const options = { middleware: true }

export function compose(middleware) {
  return middleware()
}

export default withAuth(proxy)
