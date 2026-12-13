import { setTimeout as wait } from 'node:timers/promises'

export async function getBoard() {
  await wait(1100)
  return 'North region'
}

export async function getJobs() {
  await wait(150)
  return ['Maintenance visit', 'Equipment pickup']
}
