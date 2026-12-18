const formatResult = (method) => `handled:${method}`

export const GET = () => formatResult('GET')
export const POST = () => formatResult('POST')
export const PUT = () => formatResult('PUT')
export const DELETE = () => formatResult('DELETE')
export const PATCH = () => formatResult('PATCH')
