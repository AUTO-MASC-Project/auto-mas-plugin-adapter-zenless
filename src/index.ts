import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import { zenless } from './lib/game-plugins/zenless.ts'
import { registerZenlessConfiguration } from './lib/game-plugins/zenless-configuration.ts'
import { zenlessKind, zenlessProvider } from './lib/game-plugins/zenless-program.ts'

export default function createFeature() {
  return adapterFeature(zenless, { icon: new URL('./assets/zenless.png', import.meta.url), apply(ctx) {
    registerZenlessConfiguration(ctx, zenless.id)
    ctx.inject(['mas.environment'], scope => {
      const environment = scope.get('mas.environment') as Environment
      scope.effect(() => environment.installations.register(zenlessKind, zenlessProvider))
    })
  } })
}
