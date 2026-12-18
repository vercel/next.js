import { NextResponse } from 'next/server'

export function GET() {
  return new NextResponse('\0not-a-flight-payload\n', {
    status: 200,
    headers: { 'content-type': 'text/x-component' },
  })
}
