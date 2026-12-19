import { getTeams } from '../../data'

export default async function Page() {
  const teams = await getTeams()

  return <p id="teams">{teams.join(', ')}</p>
}
