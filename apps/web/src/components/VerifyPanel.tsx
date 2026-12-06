/** Verify panel: property checking with circuit context + counterexample display. */

import { useCallback, useEffect, useState } from 'react'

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
}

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

export function VerifyPanel({ circuitDoc, outputSignals, inputSignals, onVerification }: VerifyPanelProps): JSX.Element {
  const [expression, setExpression] = useState('')
  const [result, setResult] = useState<VerifyResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const exampleExpression = outputSignals.length > 1
    ? `!(${outputSignals[0]} & ${outputSignals[1]})`
    : outputSignals[0] ?? 'a'

  useEffect(() => {
    setResult(null)
    setError(null)
  }, [circuitDoc])

  const verify = useCallback(async (): Promise<void> => {
    setError(null); setResult(null); setBusy(true)
    try {
      const circuit = JSON.parse(circuitDoc) as Record<string, unknown>
      const response = await fetch('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'combinational_invariant', model: circuit,
          property: { property_schema_version: 1, id: 'P-ui', kind: 'combinational_invariant', expression },
        }),
      })
      const body = await response.json() as unknown
      if (!response.ok) { setError(formatVerifyError(body, response.status)); return }
      const nextResult = body as VerifyResult
      setResult(nextResult)
      onVerification(nextResult)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [circuitDoc, expression, onVerification])

  return (
    <div className="verify-panel">
      <h2>Verification</h2>
      <p className="muted">
        Check a boolean invariant over every input vector of the current circuit.
        Available signals: {outputSignals.length > 0 ? outputSignals.join(', ') : '(no outputs)'}
        {inputSignals.length > 0 && ` | inputs: ${inputSignals.join(', ')}`}
      </p>
      <p className="muted">Suggested property: <code>{exampleExpression}</code></p>
      <div className="verify-form">
        <input className="verify-input" value={expression}
          onChange={(e) => { setExpression(e.target.value); setResult(null); setError(null) }}
          placeholder={`e.g. ${exampleExpression}`}
          aria-label="Property expression" />
        <button type="button" onClick={() => { setExpression(exampleExpression); setResult(null); setError(null) }}>
          Use example
        </button>
        <button type="button" onClick={() => void verify()} disabled={busy || expression.trim() === ''}>
          {busy ? 'Verifying…' : 'Verify'}
        </button>
      </div>
      {error && <p className="banner-error">{error}</p>}
      {result && (
        <div className={`verify-result ${result.verdict === 'PASS' ? 'panel-ok' : 'panel-error'}`} aria-live="polite">
          <span className="scope-chip">{result.scope}</span>
          <span className={`verdict-chip verdict-${result.verdict}`}>{result.verdict}</span>
          <span className="muted">{result.explored_cases} case(s) explored</span>
          {result.counterexample !== null && (
            <div>
              <h3>Counterexample</h3>
              <pre className="counterexample">{JSON.stringify(result.counterexample, null, 2)}</pre>
            </div>
          )}
          {result.reason && <p className="muted">{result.reason}</p>}
        </div>
      )}
    </div>
  )
}
