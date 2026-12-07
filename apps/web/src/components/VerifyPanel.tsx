/** Verify panel: visual property checking with engine-generated counterexamples. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export interface VerifyResult extends Record<string, unknown> {
  verdict: string
  scope: string
  explored_cases: number
  counterexample: Record<string, unknown> | null
  reason: string | null
  property: { id: string; expression: string }
}

interface VerifyPanelProps {
  circuitDoc: string
  outputSignals: string[]
  onVerification: (result: VerifyResult) => void
  onLoadHalfAdder: () => void
  onReplayCounterexample: (inputs: Record<string, '0' | '1' | 'X'>) => void
  onOpenExplain: (result: VerifyResult) => void
}

type VisualOperator = 'signal' | 'and' | 'or' | 'implies'

const HALF_ADDER_INVARIANT = '!(sum & carry_out)'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatVerifyError(body: unknown, status: number): string {
  if (!isRecord(body)) return `HTTP ${status}`
  const detail = body.detail
  if (isRecord(detail)) {
    const message = detail.message
    const code = detail.code
    if (typeof message === 'string') return message
    if (typeof code === 'string') return code
  }
  if (Array.isArray(detail)) {
    const messages = detail
      .filter(isRecord)
      .map((issue) => issue.msg)
      .filter((message): message is string => typeof message === 'string')
    if (messages.length > 0) return messages.join('; ')
  }
  return `HTTP ${status}`
}

function replayableInputs(counterexample: Record<string, unknown> | null): Record<string, '0' | '1' | 'X'> | null {
  if (counterexample === null || !isRecord(counterexample.inputs)) return null
  const inputs: Record<string, '0' | '1' | 'X'> = {}
  for (const [name, value] of Object.entries(counterexample.inputs)) {
    if (value !== '0' && value !== '1' && value !== 'X') return null
    inputs[name] = value
  }
  return Object.keys(inputs).length > 0 ? inputs : null
}

function describeSignalValues(value: unknown): string | null {
  if (!isRecord(value)) return null
  const entries = Object.entries(value)
  if (entries.length === 0) return null
  return entries.map(([name, signalValue]) => `${name} = ${String(signalValue)}`).join(', ')
}

function makeExpression(leftSignal: string, operator: VisualOperator, rightSignal: string, negate: boolean): string {
  if (leftSignal === '') return ''
  let base = leftSignal
  if (operator === 'and' && rightSignal !== '') base = `(${leftSignal} & ${rightSignal})`
  if (operator === 'or' && rightSignal !== '') base = `(${leftSignal} | ${rightSignal})`
  if (operator === 'implies' && rightSignal !== '') base = `(!${leftSignal} | ${rightSignal})`
  return negate ? `!(${base})` : base
}

export function VerifyPanel({
  circuitDoc,
  outputSignals,
  onVerification,
  onLoadHalfAdder,
  onReplayCounterexample,
  onOpenExplain,
}: VerifyPanelProps): JSX.Element {
  const [leftSignal, setLeftSignal] = useState('')
  const [rightSignal, setRightSignal] = useState('')
  const [operator, setOperator] = useState<VisualOperator>('and')
  const [negate, setNegate] = useState(true)
  const [result, setResult] = useState<VerifyResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const requestVersion = useRef(0)

  const availableSignals = useMemo(
    // The verification engine evaluates expressions over declared outputs.
    // Keep the visual builder within that real API contract.
    () => Array.from(new Set(outputSignals)).filter((signal) => signal !== ''),
    [outputSignals],
  )
  const expression = useMemo(
    () => makeExpression(leftSignal, operator, rightSignal, negate),
    [leftSignal, negate, operator, rightSignal],
  )
  const needsRightSignal = operator !== 'signal'
  const builderProblem = leftSignal === ''
    ? 'Choose the first signal for your rule.'
    : !availableSignals.includes(leftSignal)
      ? 'Choose a signal that exists in the current circuit.'
      : needsRightSignal && rightSignal === ''
        ? 'Choose a second signal for this rule.'
        : needsRightSignal && !availableSignals.includes(rightSignal)
          ? 'Choose a second signal that exists in the current circuit.'
          : null

  const clearResult = useCallback((): void => {
    requestVersion.current += 1
    setResult(null)
    setError(null)
    setBusy(false)
  }, [])

  const reset = useCallback((): void => {
    clearResult()
    setLeftSignal('')
    setRightSignal('')
    setOperator('and')
    setNegate(true)
  }, [clearResult])

  const applyRule = useCallback((nextOperator: VisualOperator, nextNegate: boolean): void => {
    clearResult()
    setOperator(nextOperator)
    setNegate(nextNegate)
  }, [clearResult])

  const loadExample = useCallback((): void => {
    clearResult()
    onLoadHalfAdder()
    setLeftSignal('sum')
    setRightSignal('carry_out')
    setOperator('and')
    setNegate(true)
  }, [clearResult, onLoadHalfAdder])

  const applyPreset = useCallback((preset: 'mutual-exclusion' | 'always-high' | 'implication'): void => {
    clearResult()
    const first = outputSignals.includes('sum') ? 'sum' : availableSignals[0] ?? ''
    const second = outputSignals.includes('carry_out')
      ? 'carry_out'
      : availableSignals.find((signal) => signal !== first) ?? ''
    setLeftSignal(first)
    setRightSignal(second)
    if (preset === 'mutual-exclusion') {
      setOperator('and')
      setNegate(true)
      return
    }
    if (preset === 'always-high') {
      setOperator('signal')
      setNegate(false)
      return
    }
    setOperator('implies')
    setNegate(false)
  }, [availableSignals, clearResult, outputSignals])

  useEffect(() => {
    clearResult()
  }, [circuitDoc, clearResult])

  const verify = useCallback(async (): Promise<void> => {
    if (builderProblem !== null || expression === '') {
      setError(builderProblem ?? 'Build a verification rule before checking it.')
      return
    }
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setError(null)
    setResult(null)
    setBusy(true)
    try {
      const circuit = JSON.parse(circuitDoc) as Record<string, unknown>
      const response = await fetch('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'combinational_invariant',
          model: circuit,
          property: {
            property_schema_version: 1,
            id: 'P-ui',
            kind: 'combinational_invariant',
            expression,
          },
        }),
      })
      const body = await response.json() as unknown
      if (!response.ok) {
        if (requestId === requestVersion.current) setError(formatVerifyError(body, response.status))
        return
      }
      const nextResult = body as VerifyResult
      if (requestId !== requestVersion.current) return
      setResult(nextResult)
      onVerification(nextResult)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [builderProblem, circuitDoc, expression, onVerification])

  const counterexampleInputs = replayableInputs(result?.counterexample ?? null)
  const counterexampleInputSummary = describeSignalValues(result?.counterexample?.inputs)
  const counterexampleOutputSummary = describeSignalValues(result?.counterexample?.outputs)

  return (
    <div className="verify-panel engineering-panel" aria-label="Verification workspace">
      <section className="feature-guide" aria-labelledby="verify-guide-title">
        <h2 id="verify-guide-title">Verify — Check Correctness</h2>
        <p>Choose a simple rule with controls, then let the deterministic engine test it across every supported input combination.</p>
        <ol className="guided-steps">
          <li>Load the half-adder example or choose signals from your circuit.</li>
          <li>Choose a visual rule such as “never both high.”</li>
          <li>Read the PASS or FAIL result and replay an engine-generated counterexample if one exists.</li>
        </ol>
      </section>

      <section className="engineering-action" aria-labelledby="verify-action-title">
        <h3 id="verify-action-title">Build a rule</h3>
        <div className="verify-form guided-actions">
          <button type="button" onClick={loadExample}>Load half-adder example</button>
          <button type="button" onClick={() => applyPreset('mutual-exclusion')} disabled={availableSignals.length < 2}>Never both high</button>
          <button type="button" onClick={() => applyPreset('always-high')} disabled={availableSignals.length < 1}>Selected signal stays high</button>
          <button type="button" onClick={() => applyPreset('implication')} disabled={availableSignals.length < 2}>If left is high, right is high</button>
          <button type="button" onClick={reset}>Reset</button>
        </div>

        <p className="muted">Verified output signals in the current circuit: {availableSignals.length > 0 ? availableSignals.join(', ') : 'none yet'}. Inputs drive the circuit; properties check its outputs.</p>
        <div className="verify-form">
          <label className="field-label" htmlFor="verification-left-signal">First signal</label>
          <select id="verification-left-signal" value={leftSignal} onChange={(event) => { clearResult(); setLeftSignal(event.target.value) }} aria-label="First verification signal">
            <option value="">Choose a signal</option>
            {availableSignals.map((signal) => <option key={signal} value={signal}>{signal}</option>)}
          </select>
        </div>
        <div className="verify-form" role="group" aria-label="Visual verification operators">
          <button type="button" className={`tab-btn ${operator === 'signal' ? 'tab-active' : ''}`} aria-pressed={operator === 'signal'} onClick={() => applyRule('signal', false)}>SIGNAL</button>
          <button type="button" className={`tab-btn ${operator === 'and' ? 'tab-active' : ''}`} aria-pressed={operator === 'and'} onClick={() => applyRule('and', negate)}>AND</button>
          <button type="button" className={`tab-btn ${operator === 'or' ? 'tab-active' : ''}`} aria-pressed={operator === 'or'} onClick={() => applyRule('or', negate)}>OR</button>
          <button type="button" className={`tab-btn ${operator === 'implies' ? 'tab-active' : ''}`} aria-pressed={operator === 'implies'} onClick={() => applyRule('implies', false)}>IMPLIES</button>
          <button type="button" className={`tab-btn ${negate ? 'tab-active' : ''}`} aria-pressed={negate} onClick={() => { clearResult(); setNegate((current) => !current) }}>NOT result</button>
        </div>
        {needsRightSignal && (
          <div className="verify-form">
            <label className="field-label" htmlFor="verification-right-signal">Second signal</label>
            <select id="verification-right-signal" value={rightSignal} onChange={(event) => { clearResult(); setRightSignal(event.target.value) }} aria-label="Second verification signal">
              <option value="">Choose a signal</option>
              {availableSignals.map((signal) => <option key={signal} value={signal}>{signal}</option>)}
            </select>
          </div>
        )}
        <p className="muted" aria-live="polite">
          {builderProblem ?? (expression === '' ? 'Choose signals to finish the rule.' : `Rule ready: ${negate ? 'the completed condition must be false' : 'the completed condition must be true'}.`)}
        </p>
        <button type="button" onClick={() => void verify()} disabled={busy || builderProblem !== null || expression === ''}>
          {busy ? 'Checking…' : 'Check correctness'}
        </button>
        <details className="advanced-details">
          <summary>Advanced Details</summary>
          <p className="muted">Equivalent engine expression (generated by the visual controls):</p>
          <code>{expression === '' ? 'Choose signals to generate an expression.' : expression}</code>
          {expression === HALF_ADDER_INVARIANT && <p className="muted">This is the half-adder mutual-exclusion invariant.</p>}
        </details>
      </section>

      <section className="workflow-status" aria-live="polite" aria-label="Verification status">
        {busy && <p role="status">Checking every supported input combination with the verification engine…</p>}
        {!busy && result === null && error === null && <p>No verification result yet. Build a rule, then check correctness.</p>}
        {error !== null && <p className="banner-error" role="alert">Verification error: {error}</p>}
      </section>

      {result !== null && (
        <div className={`verify-result ${result.verdict === 'PASS' ? 'panel-ok' : 'panel-error'}`} aria-live="polite">
          <p className="result-summary">
            <span className={`verdict-chip verdict-${result.verdict}`}>{result.verdict}</span>
            {result.verdict === 'PASS'
              ? ' Every checked input combination kept this rule true.'
              : result.verdict === 'FAIL'
                ? ' The engine found a concrete input combination where this rule is false.'
                : ' The engine could not complete this check within its declared scope.'}
          </p>
          <p className="muted">Why: {result.reason ?? `The engine checked ${result.explored_cases} case(s) in ${result.scope}.`}</p>
          <span className="scope-chip">{result.scope}</span>
          <span className="muted">{result.explored_cases} case(s) explored</span>
          {result.counterexample !== null && (
            <div>
              <h3>Counterexample</h3>
              <p>Try these engine-generated values in the Circuit tab:</p>
              {counterexampleInputSummary !== null && <p className="muted">Inputs: {counterexampleInputSummary}</p>}
              {counterexampleOutputSummary !== null && <p className="muted">Outputs: {counterexampleOutputSummary}</p>}
              {counterexampleInputs !== null && (
                <button type="button" className="sparky-cta" onClick={() => onReplayCounterexample(counterexampleInputs)}>
                  Replay counterexample in Circuit
                </button>
              )}
              <details className="advanced-details">
                <summary>Advanced Details</summary>
                <pre className="counterexample">{JSON.stringify(result.counterexample, null, 2)}</pre>
              </details>
            </div>
          )}
          <button type="button" className="sparky-cta" onClick={() => onOpenExplain(result)}>Explain this result</button>
        </div>
      )}
    </div>
  )
}
