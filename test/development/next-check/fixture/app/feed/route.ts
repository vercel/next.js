// A Route Handler outside /api: not a page, so `next experimental-check` leaves it out.
export async function POST() {
  return Response.json({ ok: true })
}
