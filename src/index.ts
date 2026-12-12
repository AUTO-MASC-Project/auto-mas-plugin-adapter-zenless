import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { zenless, zenlessApps, zenlessInstances } from './lib/game-plugins/zenless.ts'
import { configureAccountStorage } from './lib/game-plugins/zenless-account.ts'
import { registerZenlessConfiguration } from './lib/game-plugins/zenless-configuration.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'

export default function createFeature({ dataDir }: FeatureRuntime) {
  configureAccountStorage(dataDir)
  return adapterFeature(zenless, { icon: new URL('./assets/zenless.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, zenless.id, 'zenless.instances', zenlessInstances)
    scopedProfileOptions(ctx, zenless.id, 'zenless.apps', zenlessApps)
    registerZenlessConfiguration(ctx, zenless.id)
  } })
}
