/** Verify panel: property checking with circuit context + counterexamples. */

import { useCallback, useEffect, useRef, useState } from 'react'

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
  inputSignals: string[]
  onVerification: (result: VerifyResult) => void
  onLoadHalfAdder: () => void
  onReplayCounterexample: (inputs: Record<string, '0' | '1' | 'X'>) => void
}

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

export function VerifyPanel({
  circuitDoc,
  outputSignals,
  inputSignals,
  onVerification,
  onLoadHalfAdder,
  onReplayCounterexample,
}: VerifyPanelProps): JSX.Element {
  const [expression, setExpression] = useState('')
  const [result, setResult] = useState<VerifyResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const requestVersion = useRef(0)
  const suggestedExpression = outputSignals.includes('sum') && outputSignals.includes('carry_out')
    ? HALF_ADDER_INVARIANT
    : outputSignals.length > 1
      ? `!(${outputSignals[0]} & ${outputSignals[1]})`
      : outputSignals[0] ?? ''

  const reset = useCallback((): void => {
    requestVersion.current += 1
    setExpression('')
    setResult(null)
    setError(null)
    setBusy(false)
  }, [])

  const loadExample = useCallback((): void => {
    requestVersion.current += 1
    onLoadHalfAdder()
    setExpression(HALF_ADDER_INVARIANT)
    setResult(null)
    setError(null)
    setBusy(false)
  }, [onLoadHalfAdder])

  useEffect(() => {
    requestVersion.current += 1
    setResult(null)
    setError(null)
    setBusy(false)
  }, [circuitDoc])

  const verify = useCallback(async (): Promise<void> => {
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
  }, [circuitDoc, expression, onVerification])

  const counterexampleInputs = replayableInputs(result?.counterexample ?? null)

  return (
    <div className="verify-panel engineering-panel" aria-label="Verification workspace">
      <section className="feature-guide" aria-labelledby="verify-guide-title">
        <h2 id="verify-guide-title">Verify — Check Correctness</h2>
        <p>
          Test whether a rule holds for every input combination of the current circuit.
          This catches a wiring or logic mistake before you rely on the design.
        </p>
        <dl className="feature-guide-grid">
          <div><dt>Why use it?</dt><dd>Find a failing input vector automatically instead of guessing.</dd></div>
          <div><dt>When?</dt><dd>After building or changing a circuit, before trusting its outputs.</dd></div>
          <div><dt>Input</dt><dd>A boolean expression using the circuit&apos;s named inputs and outputs.</dd></div>
          <div><dt>Result</dt><dd>PASS within the reported scope, or FAIL with a replayable counterexample.</dd></div>
        </dl>
        <ol className="guided-steps">
          <li>Load the half-adder example.</li>
          <li>Check that sum and carry are never both 1.</li>
          <li>Use a counterexample to reproduce a failed property in the Circuit tab.</li>
        </ol>
        <p className="term-note">
          <strong title="An invariant is a rule that must remain true for every case the engine checks.">Invariant ⓘ</strong>
          : a rule that should remain true for every case the engine checks.
        </p>
      </section>

      <div className="verify-form guided-actions">
        <button type="button" onClick={loadExample}>Load Example</button>
        <button type="button" onClick={reset}>Reset</button>
      </div>

      <section className="engineering-action" aria-labelledby="verify-action-title">
        <h3 id="verify-action-title">1. Enter a property</h3>
        <p className="muted">
          Available signals: {outputSignals.length > 0 ? outputSignals.join(', ') : '(no outputs)'}
          {inputSignals.length > 0 && ` | inputs: ${inputSignals.join(', ')}`}
        </p>
        <label className="field-label" htmlFor="verification-expression">Boolean invariant</label>
        <div className="verify-form">
          <input
            id="verification-expression"
            className="verify-input"
            value={expression}
            onChange={(e) => {
              requestVersion.current += 1
              setExpression(e.target.value)
              setResult(null)
              setError(null)
              setBusy(false)
            }}
            placeholder={suggestedExpression === '' ? 'e.g. !(output_a & output_b)' : `e.g. ${suggestedExpression}`}
            aria-label="Property expression"
          />
          <button type="button" onClick={() => {
            requestVersion.current += 1
            setExpression(suggestedExpression)
            setResult(null)
            setError(null)
            setBusy(false)
          }} disabled={suggestedExpression === ''}>
            Use suggested property
          </button>
          <button type="button" onClick={() => void verify()} disabled={busy || expression.trim() === ''}>
            {busy ? 'Checking…' : 'Check correctness'}
          </button>
        </div>
      </section>

      <section className="workflow-status" aria-live="polite" aria-label="Verification status">
        {busy && <p role="status">Checking every supported input combination with the verification engine…</p>}
        {!busy && result === null && error === null && <p>No verification result yet. Load the example or enter a property, then check correctness.</p>}
        {error !== null && <p className="banner-error" role="alert">Verification error: {error}</p>}
      </section>

      {result !== null && (
        <div className={`verify-result ${result.verdict === 'PASS' ? 'panel-ok' : 'panel-error'}`} aria-live="polite">
          <p className="result-summary">
            <span className={`verdict-chip verdict-${result.verdict}`}>{result.verdict}</span>
            {result.verdict === 'PASS'
              ? ' The invariant held for the engine scope shown below.'
              : result.verdict === 'FAIL'
                ? ' The engine found a concrete case where the invariant is false.'
                : ' The engine could not complete this check within its declared scope.'}
          </p>
          <span className="scope-chip">{result.scope}</span>
          <span className="muted">{result.explored_cases} case(s) explored</span>
          {result.counterexample !== null && (
            <div>
              <h3>Counterexample</h3>
              <p className="muted">These are engine-generated inputs and outputs that reproduce the failed property.</p>
              <pre className="counterexample">{JSON.stringify(result.counterexample, null, 2)}</pre>
              {counterexampleInputs !== null && (
                <button
                  type="button"
                  className="sparky-cta"
                  onClick={() => onReplayCounterexample(counterexampleInputs)}
                >
                  Replay counterexample in Circuit
                </button>
              )}
            </div>
          )}
          {result.reason !== null && <p className="muted">Engine note: {result.reason}</p>}
        </div>
      )}
    </div>
  )
}
