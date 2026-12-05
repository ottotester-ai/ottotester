/**
 * Whether this install sends measurements at all.
 *
 * **On unless told otherwise.** A community or self-hosted install
 * contributes by default; that is the maintainer's decision and it is
 * what makes the pooled answer worth having. An enterprise install is
 * installed by us, so we set this off as part of installing it. There is
 * no tier to read and nothing to detect, which matters because the tier
 * concept lives in `application/billing/` and is due to be removed.
 *
 * **Parsed the way `AUDITOR_ENABLED` is**, deliberately, so an operator
 * learns one convention: unset means on, `true` or `1` means on, and
 * anything else means off. A malformed value fails toward off, which for
 * this setting is also the private direction.
 *
 * **The asymmetry points the other way here, and that needed handling.**
 * The auditor's rule is safe because a typo leaves a feature off with an
 * obvious symptom. For telemetry the dangerous typo is in the NAME, not
 * the value: somebody writing `TELEMETRY_ENABLE=false` has plainly asked
 * to stop sending, the real variable is unset, and the same rule keeps
 * sending. That is the one outcome this file exists to prevent, so a
 * near-miss name is treated as the refusal it obviously is.
 *
 * Layer: `domain/`, because it is a property of the install and every
 * layer above needs to ask.
 */

/** The setting. Named for what it controls, per the `<FEATURE>_ENABLED`
 * convention in `CLAUDE.md`. */
export const TELEMETRY_SETTING = 'TELEMETRY_ENABLED'

/**
 * Names somebody plainly meant as the setting.
 *
 * Not a spell-checker. Each of these is a name a person would write when
 * they intend to turn telemetry off, and every one of them currently
 * does nothing. Rather than guess at intent from a value we cannot see,
 * any of these being set at all is read as "this operator is trying to
 * configure telemetry and has not managed it", which is a reason to stop
 * sending and say so, not a reason to carry on.
 */
const NEAR_MISS_NAMES = [
  'TELEMETRY',
  'TELEMETRY_ENABLE',
  'TELEMETRY_DISABLED',
  'TELEMETRY_DISABLE',
  'TELEMETRY_OPT_OUT',
  'TELEMETRY_OPTOUT',
  'DISABLE_TELEMETRY',
  'OTTOTESTER_TELEMETRY',
]

/** Why telemetry is in the state it is, so a caller can say it out loud
 * rather than making an operator guess. */
export interface TelemetryState {
  enabled: boolean
  reason: 'default' | 'set-on' | 'set-off' | 'near-miss-name'
  /** The near-miss name found, when that is the reason. */
  misspelled?: string
}

/**
 * Resolve the setting, with the reason.
 *
 * Reads an environment object rather than `process.env` directly so a
 * test can state a whole world in one literal, and because the hosted
 * service must be proven to run this same code path.
 */
export function resolveTelemetry(env: NodeJS.ProcessEnv = process.env): TelemetryState {
  const raw = env[TELEMETRY_SETTING]

  // An empty value is NOT a value, and this is not a nicety. A commented
  // line in `.env.example` reaches a deployed container as `KEY=` rather
  // than as nothing at all: our hosted servers' settings declare each one
  // as a Terraform variable defaulting to `""`, Secrets Manager stores that,
  // and the rendered env file writes the bare `KEY=`. So the setting an
  // operator never touched arrives defined and blank. Reading that as a
  // choice would turn telemetry off on every hosted install while every
  // test passed, which is exactly what Codex caught in review.
  //
  // It does not weaken the fail-closed rule below, because a blank is
  // not a malformed value, it is the absence of one. Nobody writes
  // `TELEMETRY_ENABLED=` to mean off; they write `false`. The same
  // compose file already carries hand-written overrides for two other
  // settings this bites, which is the precedent for treating it as a
  // deployment artifact rather than as intent.
  if (raw !== undefined && raw.trim() !== '') {
    const trimmed = raw.trim().toLowerCase()
    const on = trimmed === 'true' || trimmed === '1'
    return { enabled: on, reason: on ? 'set-on' : 'set-off' }
  }

  // Only when the real setting is absent. An operator who set both has
  // said what they mean with the name that works, and that wins.
  const misspelled = NEAR_MISS_NAMES.find((n) => env[n] !== undefined)
  if (misspelled) {
    return { enabled: false, reason: 'near-miss-name', misspelled }
  }

  return { enabled: true, reason: 'default' }
}

/**
 * One line an operator can read at boot, without anybody opening a
 * file.
 *
 * Says what is happening and how to change it, in both directions,
 * because somebody reading "off" wants to know how to help just as much
 * as somebody reading "on" wants to know how to stop.
 */
export function describeTelemetry(state: TelemetryState): string {
  switch (state.reason) {
    case 'near-miss-name':
      return (
        `[telemetry] OFF. ${state.misspelled} is set and is not a setting this reads, ` +
        `so nothing is being sent. If you meant to turn telemetry off, that has happened. ` +
        `The setting is ${TELEMETRY_SETTING}.`
      )
    case 'set-off':
      return `[telemetry] OFF, because ${TELEMETRY_SETTING} says so. Nothing is sent.`
    case 'set-on':
      return `[telemetry] ON, because ${TELEMETRY_SETTING} says so. Set it to false to stop.`
    default:
      return (
        `[telemetry] ON. Sends scores of which models write good tests. ` +
        `No prompts, no page content, no app or test names. ` +
        `Set ${TELEMETRY_SETTING}=false to stop.`
      )
  }
}
