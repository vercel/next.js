import { getDeploymentId } from '../shared/lib/deployment-id'

const deploymentId = getDeploymentId()
;(
  globalThis as typeof globalThis & { NEXT_DEPLOYMENT_ID?: string }
).NEXT_DEPLOYMENT_ID = deploymentId
