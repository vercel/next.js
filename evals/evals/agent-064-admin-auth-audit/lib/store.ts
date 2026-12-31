const records = new Map<string, unknown>()

export async function writeRecord(key: string, value: unknown): Promise<void> {
  records.set(key, value)
}

export async function persistRefund(
  chargeId: string,
  reason: string
): Promise<void> {
  await writeRecord(`refund:${chargeId}`, { reason })
}
