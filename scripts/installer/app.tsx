/**
 * The installer's terminal wizard.
 *
 * The interactive half of the installer: the provider menu, the key paste, the
 * check and the model. It writes `.env` once, after the last of those, and
 * hands back a result. It runs AFTER the
 * bootstrap (`install-otto.mjs`) has done the preflight and `pnpm install`, so
 * it no longer checks Docker or ports itself and it is launched through `tsx`
 * from `node_modules` rather than bundled. Everything that changes a file or
 * reaches the network lives in `steps.mjs`; this owns only what a person sees
 * and types.
 *
 * **Back is bounded.** From the key prompt, Esc returns to the provider menu
 * and the typed key is dropped, so one provider's credential can never be
 * checked as another's. Back is off during the check and gone once `.env` is
 * written — past that the run is committed.
 *
 * **Steps are injectable.** `InstallerApp` takes a `deps` bag defaulting to the
 * real steps, so the state-machine tests drive it with fakes.
 */
// `React` is imported for the classic JSX runtime, so the wizard runs under
// `tsx` with no tsconfig and from any directory — the automatic runtime
// would need tsx to find a jsx config, which a wrong cwd silently loses.
import React, { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { Spinner, PasswordInput, TextInput, Badge } from '@inkjs/ui'

import {
  loadConfig,
  withSecrets,
  applyProvider,
  withAccountAddressFromModelAddress,
  saveConfig,
  checkKey,
  checkSpending,
  gatewayRoot,
  readSetting,
  isRealValue,
  suggestModel,
  askOttoCloudPicks,
  PICKS_FAILED_LINE,
  UNCONFIRMED_EMAIL,
  doneScreenLines,
  agentModelsNotice,
  ASSIGNMENTS_PAGE,
} from './steps.mjs'
import { numberedProviders, GROUP_TITLES, signupLine } from '../_lib/providers.mjs'
import {
  firstPhase,
  backTarget,
  phaseAfterPick,
  decideAfterCheck,
  decideAfterSuggest,
  phaseAfterProvider,
  answerAtConfirmEmail,
  decideAfterRecheck,
} from './wizard-machine.mjs'

/** The steps the wizard calls, defaulting to the real ones. Tests replace
 * these with fakes. */
export const REAL_STEPS = {
  loadConfig,
  withSecrets,
  applyProvider,
  withAccountAddressFromModelAddress,
  saveConfig,
  checkKey,
  checkSpending,
  readSetting,
  isRealValue,
  suggestModel,
  askOttoCloudPicks,
}

/** The message shown when a key check sends the person back to the key step. */
function keyError(reason: string, provider: any, check: any): string[] {
  if (reason === 'no-models')
    return [
      `${provider.label} accepted the key but listed no models it can use.`,
      'Try again, or press Esc to pick a different provider.',
    ]
  if (reason === 'rejected')
    return [`${provider.label} did not accept that key.`, 'Check you copied all of it, then try again.']
  return [`Could not reach ${provider.label} (${check.detail}).`, 'It may be a network problem. Try again.']
}

/** What the wizard hands back once the interactive part is done. A `fatal`
 * means the config could not be read; otherwise `.env` is written and the
 * bootstrap starts the stack. */
export type WizardResult =
  | { fatal: { headline: string; lines: string[] } }
  | { provider: any; written: string[]; check: any; kept?: boolean; agents?: Record<string, string | null> }

/** The searchable, grouped provider menu. A small custom list rather than the
 * stock flat Select: it carries the Popular / Providers sections the data
 * already defines, and filters as you type. Exported for its own test. */
export function ProviderMenu({ onSelect }: { onSelect: (p: any) => void }) {
  const all = numberedProviders()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)

  const q = query.trim().toLowerCase()
  const matches = q ? all.filter((p) => p.label.toLowerCase().includes(q) || p.id.includes(q)) : all
  const clamped = Math.max(0, Math.min(index, matches.length - 1))

  useInput((input, key) => {
    if (key.backspace || key.delete) {
      setQuery((s) => s.slice(0, -1))
      setIndex(0)
      return
    }
    if (input && !key.ctrl && !key.meta && !key.escape && !key.return && !key.upArrow && !key.downArrow) {
      setQuery((s) => s + input)
      setIndex(0)
      return
    }
    if (matches.length === 0) return
    if (key.upArrow) setIndex(Math.max(0, clamped - 1))
    else if (key.downArrow) setIndex(Math.min(matches.length - 1, clamped + 1))
    else if (key.return) onSelect(matches[clamped])
  })

  const rows: Array<{ head: string } | { p: any; selected: boolean }> = []
  let lastGroup: string | null = null
  for (const p of matches) {
    if (p.group !== lastGroup) {
      rows.push({ head: p.group })
      lastGroup = p.group
    }
    rows.push({ p, selected: matches[clamped]?.id === p.id })
  }

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text dimColor>Search: </Text>
        <Text>{query || ' '}</Text>
      </Box>
      {rows.map((row, i) =>
        'head' in row ? (
          <Text key={`h-${i}`} color="magenta" bold>
            {GROUP_TITLES[row.head as keyof typeof GROUP_TITLES] ?? row.head}
          </Text>
        ) : (
          <Text key={row.p.id} inverse={row.selected} color={row.selected ? 'yellow' : undefined}>
            {row.selected ? '❯ ' : '  '}
            {row.p.label}
            {row.p.note ? ` ${row.p.note}` : ''}
          </Text>
        ),
      )}
      {matches.length === 0 && <Text dimColor>{'  '}no match</Text>}
      <Box marginTop={1}>
        <Text dimColor>↑↓ move · type to filter · enter to connect · ctrl+c to quit</Text>
      </Box>
    </Box>
  )
}

/** A filterable list of the models a key reaches, for when neither
 * suggestion is one of them. Shows a window of matches, because a supplier
 * can list hundreds. */
export function ModelMenu({ ids, onSelect }: { ids: string[]; onSelect: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const q = query.trim().toLowerCase()
  const matches = (q ? ids.filter((id) => id.toLowerCase().includes(q)) : ids).slice().sort()
  const clamped = Math.max(0, Math.min(index, matches.length - 1))
  const WINDOW = 10
  const start = Math.max(0, Math.min(clamped - Math.floor(WINDOW / 2), matches.length - WINDOW))

  useInput((input, key) => {
    if (key.backspace || key.delete) {
      setQuery((s) => s.slice(0, -1))
      setIndex(0)
      return
    }
    if (input && !key.ctrl && !key.meta && !key.escape && !key.return && !key.upArrow && !key.downArrow) {
      setQuery((s) => s + input)
      setIndex(0)
      return
    }
    if (matches.length === 0) return
    if (key.upArrow) setIndex(Math.max(0, clamped - 1))
    else if (key.downArrow) setIndex(Math.min(matches.length - 1, clamped + 1))
    else if (key.return) onSelect(matches[clamped])
  })

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text dimColor>Search: </Text>
        <Text>{query || ' '}</Text>
      </Box>
      {matches.slice(start, start + WINDOW).map((id) => (
        <Text key={id} inverse={id === matches[clamped]} color={id === matches[clamped] ? 'yellow' : undefined}>
          {id === matches[clamped] ? '❯ ' : '  '}
          {id}
        </Text>
      ))}
      {matches.length === 0 && <Text dimColor>{'  '}no match</Text>}
      <Box marginTop={1}>
        <Text dimColor>
          {matches.length} of {ids.length} · ↑↓ move · type to filter · enter to choose · esc to go back
        </Text>
      </Box>
    </Box>
  )
}

const Frame = ({ children }: { children: any }) => (
  <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1} marginY={1}>
    <Box marginBottom={1}>
      <Text bold>OttoTester setup </Text>
      <Badge color="blue">setup</Badge>
    </Box>
    {children}
  </Box>
)

export function InstallerApp({
  envPath,
  envExamplePath,
  onDone,
  deps = REAL_STEPS,
}: {
  envPath: string
  envExamplePath: string
  onDone: (r: WizardResult) => void
  deps?: typeof REAL_STEPS
}) {
  const { exit } = useApp()
  const [phase, setPhase] = useState<
    | 'loading'
    | 'provider'
    | 'replace'
    | 'key'
    | 'checking'
    | 'confirm-email'
    | 'rechecking'
    | 'picks'
    | 'model'
    | 'done'
  >('loading')
  const [cfg, setCfg] = useState<{ text: string; exampleText: string } | null>(null)
  const [provider, setProvider] = useState<any>(null)
  const [error, setError] = useState<string[] | null>(null)
  // Held between a checked key and the model the person picks from its list,
  // with each agent's own suggestion, which a pick does not change.
  const [checked, setChecked] = useState<{
    key: string
    check: any
    ids: string[]
    agents?: Record<string, string | null>
  } | null>(null)
  const [chosen, setChosen] = useState<{
    model: string
    agents?: Record<string, string | null>
    picksFailed?: boolean
    defaultUnusable?: boolean
  } | null>(null)
  // Set when a fresh look found the OttoCloud email still unconfirmed, so the
  // pause can say the look happened.
  const [stillUnconfirmed, setStillUnconfirmed] = useState(false)
  const settled = useRef(false)

  const settle = (r: WizardResult) => {
    if (settled.current) return
    settled.current = true
    onDone(r)
    exit()
  }

  useEffect(() => {
    const loaded: any = deps.loadConfig(envPath, envExamplePath)
    if (loaded.error) return settle({ fatal: { headline: loaded.error, lines: [] } })
    const withSec = deps.withSecrets(loaded.text, loaded.exampleText)
    setCfg({ text: withSec.text, exampleText: loaded.exampleText })
    setPhase(firstPhase())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useInput((input, key) => {
    if (key.escape && backTarget(phase) === 'provider') {
      setProvider(null)
      setChecked(null)
      setError(null)
      setPhase('provider')
      return
    }
    if (phase === 'replace') {
      if (input?.toLowerCase() === 'y') {
        setError(null)
        setPhase('key')
      } else if (input?.toLowerCase() === 'n' || key.return) {
        // Keeping the key skips applyProvider, so the account address is
        // brought in line with the model address here instead.
        const keptText = deps.withAccountAddressFromModelAddress(cfg!.text, provider)
        saveAndFinish(keptText, { provider, written: [], check: { state: 'kept' }, kept: true })
      }
      return
    }
    if (phase === 'confirm-email') {
      const answer = answerAtConfirmEmail(input, key)
      if (answer === 'skip') void afterCheck(checked!.key, checked!.check)
      else if (answer === 'recheck') void recheckEmail()
    }
  })

  const onPickProvider = (p: any) => {
    setProvider(p)
    const existing = deps.readSetting(cfg!.text, p.writes)
    setPhase(phaseAfterPick(deps.isRealValue(existing, p.writes, cfg!.exampleText)))
  }

  const onSubmitKey = async (raw: string) => {
    const value = (raw ?? '').trim()
    if (!value) {
      setError(['No key was entered.', 'Paste one, or press Esc to pick a different provider.'])
      return
    }
    setError(null)
    setPhase('checking')
    const check = await deps.checkKey(provider, value)
    const decision = decideAfterCheck({ check })
    if (decision.phase === 'key') {
      setError(keyError(decision.reason, provider, check))
      return setPhase('key')
    }
    if (decision.phase === 'confirm-email') {
      setStillUnconfirmed(false)
      setChecked({ key: value, check, ids: [] })
      return setPhase('confirm-email')
    }
    await afterCheck(value, check)
  }

  /** Ask OttoCloud again whether the email is confirmed: on to the model
   * once it is, back to the pause while it is not. */
  const recheckEmail = async () => {
    const { key, check } = checked!
    setPhase('rechecking')
    const next = decideAfterRecheck(await deps.checkSpending(key))
    if (next.phase === 'confirm-email') {
      setStillUnconfirmed(true)
      return setPhase('confirm-email')
    }
    await afterCheck(key, { ...check, unverified: false })
  }

  /** Once the key is proven: which models to write. An OttoCloud key asks
   * OttoCloud for its picks first and is never asked to pick; any other key
   * picks one model from its own list. */
  const afterCheck = async (value: string, check: any) => {
    let picks = null
    if (provider.id === 'ottocloud') {
      setPhase('picks')
      picks = await deps.askOttoCloudPicks(value)
    }
    const suggestion = deps.suggestModel({ provider, check, picks })
    const next = decideAfterSuggest(suggestion)
    if (next.phase === 'key') {
      setError(keyError(next.reason, provider, check))
      return setPhase('key')
    }
    if (next.phase === 'model') {
      setChecked({ key: value, check, ids: suggestion.ids, agents: suggestion.agents })
      return setPhase('model')
    }
    writeProvider(value, check, suggestion.model, suggestion.agents, suggestion.picksFailed, suggestion.defaultUnusable)
  }

  /** Set the key, the default model and each agent's own model together,
   * and save them. */
  const writeProvider = (
    key: string,
    check: any,
    model: string,
    agents?: Record<string, string | null>,
    picksFailed = false,
    defaultUnusable = false,
  ) => {
    const applied = deps.applyProvider(cfg!.text, provider, { key, model, agents })
    setChosen({ model, agents, picksFailed, defaultUnusable })
    saveAndFinish(applied.text, { provider, written: applied.written, check, agents })
  }

  /** Save the settings, once, and show the done screen. Nothing about sharing
   * scores is written, so a `TELEMETRY_ENABLED` already in `.env` stays as
   * it was and a fresh install leaves it unset, which the server reads as on. */
  const saveAndFinish = (text: string, result: WizardResult) => {
    deps.saveConfig(envPath, text)
    setPhase(phaseAfterProvider())
    setTimeout(() => settle(result), 700)
  }

  if (phase === 'loading') {
    return (
      <Frame>
        <Spinner label="Reading your configuration…" />
      </Frame>
    )
  }

  if (phase === 'provider') {
    return (
      <Frame>
        <Text>Where should the AI models come from?</Text>
        <Box marginTop={1}>
          <ProviderMenu onSelect={onPickProvider} />
        </Box>
      </Frame>
    )
  }

  if (phase === 'replace') {
    return (
      <Frame>
        <Text color="yellow">
          {provider.label} already has a key saved, in {provider.writes}.
        </Text>
        <Text>Replace it? [y/N]</Text>
      </Frame>
    )
  }

  if (phase === 'key' || phase === 'checking') {
    return (
      <Frame>
        <Text bold>{provider.label}</Text>
        {provider.help?.map((line: string, i: number) => (
          <Text key={i} dimColor>
            {line}
          </Text>
        ))}
        {signupLine(provider, gatewayRoot()) && <Text dimColor>{signupLine(provider, gatewayRoot())}</Text>}
        <Box marginTop={1} flexDirection="column">
          {phase === 'checking' ? (
            <Spinner label={`Checking your ${provider.label} key…`} />
          ) : (
            <>
              {error?.map((l, i) => (
                <Text key={i} color="red">
                  {l}
                </Text>
              ))}
              <Box>
                <Text>Paste your {provider.label} key: </Text>
                <PasswordInput onSubmit={onSubmitKey} placeholder="(hidden)" />
              </Box>
              <Text dimColor>enter to continue · esc to go back</Text>
            </>
          )}
        </Box>
      </Frame>
    )
  }

  if (phase === 'confirm-email' || phase === 'rechecking') {
    return (
      <Frame>
        <Text bold>{provider.label}</Text>
        <Box marginTop={1} flexDirection="column">
          {phase === 'rechecking' ? (
            <Spinner label="Checking your OttoCloud email again…" />
          ) : (
            <>
              {stillUnconfirmed && <Text color="red">It isn't confirmed yet.</Text>}
              <Text color="yellow">{`${UNCONFIRMED_EMAIL}, then press Enter to check again, or s to skip.`}</Text>
            </>
          )}
        </Box>
      </Frame>
    )
  }

  if (phase === 'picks') {
    return (
      <Frame>
        <Text bold>{provider.label}</Text>
        <Box marginTop={1}>
          <Spinner label="Getting OttoCloud's model picks…" />
        </Box>
      </Frame>
    )
  }

  if (phase === 'model') {
    return (
      <Frame>
        <Text bold>{provider.label}</Text>
        <Text>Pick the model to start with:</Text>
        <Text dimColor>You can change it, and choose one per agent, later under {ASSIGNMENTS_PAGE}.</Text>
        <Box marginTop={1}>
          <ModelMenu
            ids={checked!.ids}
            onSelect={(id) => writeProvider(checked!.key, checked!.check, `${provider.id}:${id}`, checked!.agents)}
          />
        </Box>
      </Frame>
    )
  }

  if (phase === 'done') {
    return (
      <Frame>
        <Text color="green">✔ Saved your settings.</Text>
        {chosen?.picksFailed && <Text color="yellow">! {PICKS_FAILED_LINE}</Text>}
        {doneScreenLines({
          providerId: provider?.id,
          model: chosen?.model,
          agents: chosen?.agents,
          picksFailed: chosen?.picksFailed,
          defaultUnusable: chosen?.defaultUnusable,
        }).map((line, i) =>
          // No model this key can use: the first run would fail, so it
          // stands out like the other warnings.
          agentModelsNotice(chosen?.defaultUnusable, chosen?.agents).warns ? (
            <Text key={i} color="yellow">
              ! {line}
            </Text>
          ) : (
            <Text key={i} dimColor>
              {line}
            </Text>
          ),
        )}
        <Text dimColor>Starting OttoTester…</Text>
      </Frame>
    )
  }

  return null
}
