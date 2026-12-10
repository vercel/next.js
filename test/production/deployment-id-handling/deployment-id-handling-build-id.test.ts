import { nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

describe('deployment-id-handling with generateBuildId', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'app'),
    env: {
      CUSTOM_DEPLOYMENT_ID: 'test-deployment-id',
      CUSTOM_BUILD_ID: 'custom-build-id',
    },
    disableAutoSkewProtection: true,
  })

  it('uses the explicitly configured build ID', async () => {
    const $ = await next.render$('/')
    expect(JSON.parse($('script#__NEXT_DATA__').html()!).buildId).toBe(
      'custom-build-id'
    )
  })
})
