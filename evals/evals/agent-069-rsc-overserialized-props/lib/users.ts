export interface UserRecord {
  id: string
  name: string
  email: string
  passwordHash: string
  billingToken: string
  internalFlags: string[]
  lastLoginIp: string
}

export async function getUser(): Promise<UserRecord> {
  return {
    id: 'u_1',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    passwordHash: 'scrypt:secret',
    billingToken: 'tok_live_secret',
    internalFlags: ['vip'],
    lastLoginIp: '10.0.0.1',
  }
}
