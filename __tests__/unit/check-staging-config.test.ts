import { problems, REQUIRED_VAULT } from '../../scripts/check-staging-config'

const healthy = { vault: [...REQUIRED_VAULT, 'other'], failingJobs: [], stuck: 0 }

test('healthy staging has no problems', () => {
  expect(problems(healthy)).toEqual([])
})
test('names each missing vault secret', () => {
  const vault = REQUIRED_VAULT.filter((n: string) => n !== 'SUPABASE_SERVICE_ROLE_KEY')
  expect(problems({ ...healthy, vault })).toEqual(["Missing from staging's vault: SUPABASE_SERVICE_ROLE_KEY"])
})
test('reports failing jobs and stuck notifications', () => {
  expect(problems({ ...healthy, failingJobs: ['geocode-bounties-15min'], stuck: 7 })).toHaveLength(2)
})
