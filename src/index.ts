import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { zenless } from './lib/game-plugins/zenless.ts'
import { registerZenlessConfiguration } from './lib/game-plugins/zenless-configuration.ts'

export default function createFeature() {
  return adapterFeature(zenless, { icon: new URL('./assets/zenless.png', import.meta.url), apply(ctx) {
    registerZenlessConfiguration(ctx, zenless.id)
  } })
}
