/**
 * `DEPLOYMENT_TYPE`: whether this server is self-hosted (someone runs it
 * for their own team) or hosted (one operator runs it for many customers).
 *
 * `hosted` turns on the hosted defaults for test code together, so a
 * missed setting can't leave a hosted server half protected. Each of them
 * can still be set on its own, and a value that is filled in wins. It is a
 * preset for how test code may reach the network, not a billing switch:
 * plans, limits and accounts keep their own settings.
 *
 * The only code that reads the setting. The test settings ask it for
 * their default (`hostedDefault`) rather than check the type themselves.
 * A new hosted-only protection is added to `HOSTED_DEFAULTS` on purpose.
 */

export type DeploymentType = 'self-hosted' | 'hosted'

export const DEPLOYMENT_TYPE_SETTING = 'DEPLOYMENT_TYPE'

/** What `hosted` turns on, for each setting left blank. */
export const HOSTED_DEFAULTS = {
  TEST_PRIVATE_NETWORK_BLOCK_ENABLED: 'true',
  TEST_CONNECTIONS_PER_SECOND: '10',
} as const

export type HostedSetting = keyof typeof HOSTED_DEFAULTS

/** Thrown for a value other than `self-hosted` or `hosted`. The server
 * doesn't start. The message is fixed and never repeats the value. */
export class DeploymentTypeInvalid extends Error {
  constructor() {
    super(
      `${DEPLOYMENT_TYPE_SETTING} must be self-hosted or hosted, or blank for self-hosted. ` +
        `Fix it in the settings, then start the server again.`,
    )
    this.name = 'DeploymentTypeInvalid'
  }
}

/** The type in force. Blank (unset, or only spaces) is `self-hosted`.
 * Case is ignored. Anything else throws `DeploymentTypeInvalid`. */
export function deploymentType(env: NodeJS.ProcessEnv = process.env): DeploymentType {
  const raw = (env[DEPLOYMENT_TYPE_SETTING] ?? '').trim().toLowerCase()
  if (raw === '' || raw === 'self-hosted') return 'self-hosted'
  if (raw === 'hosted') return 'hosted'
  throw new DeploymentTypeInvalid()
}

/** The default for one test setting left blank: the hosted value on a
 * hosted server, and undefined (the setting's own default) otherwise. */
export function hostedDefault(setting: HostedSetting, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return deploymentType(env) === 'hosted' ? HOSTED_DEFAULTS[setting] : undefined
}

/** The one startup line naming the type in force. */
export function describeDeploymentType(env: NodeJS.ProcessEnv = process.env): string {
  return deploymentType(env) === 'hosted'
    ? `[deployment] ${DEPLOYMENT_TYPE_SETTING}=hosted: test code gets the hosted defaults (private network blocked, ${HOSTED_DEFAULTS.TEST_CONNECTIONS_PER_SECOND} new connections a second) unless their settings say otherwise.`
    : `[deployment] ${DEPLOYMENT_TYPE_SETTING}=self-hosted.`
}
