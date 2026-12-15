import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { zenless, zenlessApps, zenlessInstances } from './lib/game-plugins/zenless.ts'
import { registerZenlessConfiguration } from './lib/game-plugins/zenless-configuration.ts'
import { scopedProfileOptions } from '@auto-mas/plugin-sdk/server/profile-options'

export default function createFeature() {
  return adapterFeature(zenless, { icon: new URL('./assets/zenless.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, zenless.id, 'zenless.instances', zenlessInstances)
    scopedProfileOptions(ctx, zenless.id, 'zenless.apps', zenlessApps)
    registerZenlessConfiguration(ctx, zenless.id)
  } })
}
