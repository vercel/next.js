import { connection } from 'next/server'

export async function GET() {
  await connection()
  const probe = (
    globalThis as typeof globalThis & {
      __flightTeeProbe?: {
        createTeeCalls: number
        createFromTeeCalls: number
        tees: Array<{ _rowsByValue?: number }>
      }
    }
  ).__flightTeeProbe

  if (!probe) {
    return Response.json(null)
  }

  let maxRowsByValue = 0
  for (const tee of probe.tees) {
    if (typeof tee._rowsByValue === 'number') {
      maxRowsByValue = Math.max(maxRowsByValue, tee._rowsByValue)
    }
  }

  return Response.json({
    createTeeCalls: probe.createTeeCalls,
    createFromTeeCalls: probe.createFromTeeCalls,
    maxRowsByValue,
  })
}
