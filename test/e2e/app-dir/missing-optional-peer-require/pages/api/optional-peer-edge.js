// Use a Pages API route so the Edge fixture also builds when Cache Components
// is enabled for the App Router.
export const config = { runtime: 'edge' }

export { GET as default } from '../../app/optional-peer/route'
