import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { zenless, zenlessInstances } from './lib/game-plugins/zenless.ts'
import { registerZenlessConfiguration } from './lib/game-plugins/zenless-configuration.ts'
import { scopedProfileOptions } from './shared/game-plugins/profile-options.ts'

export default function createFeature() {
  return adapterFeature(zenless, { icon: new URL('./assets/zenless.png', import.meta.url), apply(ctx) {
    scopedProfileOptions(ctx, zenless.id, 'zenless.instances', zenlessInstances)
    registerZenlessConfiguration(ctx, zenless.id)
  } })
}
