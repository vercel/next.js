import { InvariantError } from '../../shared/lib/invariant-error'
import { getNextStage, RenderStage } from './staged-rendering'
import {
  getStagedRenderingController,
  workUnitAsyncStorage,
} from './work-unit-async-storage.external'

export async function waitForRootFlushed(): Promise<void> {
  const workUnitStore = workUnitAsyncStorage.getStore()
  if (!workUnitStore) {
    throw new InvariantError('Missing workUnitStore in waitForRootFlushed')
  }

  const stageController = getStagedRenderingController(workUnitStore)
  if (stageController !== null) {
    await stageController.waitForStage(getNextStage(RenderStage.PayloadRoot))
  }
}
