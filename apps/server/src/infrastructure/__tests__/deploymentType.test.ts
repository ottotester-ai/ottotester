/**
 * `DEPLOYMENT_TYPE` (`deploymentType.ts`): self-hosted by default, hosted
 * on request, anything else refused with a fixed message.
 */
import { describe, expect, it } from 'vitest'
import { DeploymentTypeInvalid, deploymentType, describeDeploymentType, hostedDefault } from '../deploymentType.js'

describe('DEPLOYMENT_TYPE', () => {
  it('is self-hosted when not set, empty or only spaces', () => {
    for (const env of [{}, { DEPLOYMENT_TYPE: '' }, { DEPLOYMENT_TYPE: '  ' }]) expect(deploymentType(env)).toBe('self-hosted')
  })

  it('reads self-hosted and hosted, ignoring spaces and case', () => {
    expect(deploymentType({ DEPLOYMENT_TYPE: ' self-hosted ' })).toBe('self-hosted')
    expect(deploymentType({ DEPLOYMENT_TYPE: 'Hosted' })).toBe('hosted')
  })

  it.each(['cloud', 'selfhosted', 'true', '"hosted"'])('refuses %s with a fixed message naming the setting and not the value', (value) => {
    expect(() => deploymentType({ DEPLOYMENT_TYPE: value })).toThrow(DeploymentTypeInvalid)
    try {
      deploymentType({ DEPLOYMENT_TYPE: value })
    } catch (err) {
      expect((err as Error).message).toContain('DEPLOYMENT_TYPE must be self-hosted or hosted')
      expect((err as Error).message).not.toContain(value)
    }
  })

  it('gives the hosted defaults only on a hosted server', () => {
    expect(hostedDefault('TEST_CONNECTIONS_PER_SECOND', { DEPLOYMENT_TYPE: 'hosted' })).toBe('10')
    expect(hostedDefault('TEST_PRIVATE_NETWORK_BLOCK_ENABLED', { DEPLOYMENT_TYPE: 'hosted' })).toBe('true')
    expect(hostedDefault('TEST_CONNECTIONS_PER_SECOND', {})).toBeUndefined()
  })

  it('says which type is in force', () => {
    expect(describeDeploymentType({})).toContain('DEPLOYMENT_TYPE=self-hosted')
    expect(describeDeploymentType({ DEPLOYMENT_TYPE: 'hosted' })).toContain('DEPLOYMENT_TYPE=hosted')
  })
})
