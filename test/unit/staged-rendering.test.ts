import {
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
} from '../../packages/next/src/server/app-render/staged-rendering'

describe('StagedRenderingController', () => {
  it('abandons a render on a cache miss in the last cache stage', () => {
    const abandonController = new AbortController()
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: null,
    })
    const onDynamic = jest.fn()
    controller.onStage(RenderStage.Dynamic, onDynamic)
    controller.advanceStage(RenderStage.Dynamic_cache)

    abandonController.abort()

    expect(controller.currentStage).toBe(RenderStage.Abandoned)
    expect(onDynamic).not.toHaveBeenCalled()
  })
})
