/** Explain panel: deterministic explanations of session-captured engine evidence. */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExplanationEvidence, ExplanationKind } from '../types'

interface ExplanationResult {
  kind: string
  summary: string
  findings: { kind: string; text: string; evidence: { source: string; [k: string]: unknown }[] }[]
  suggestions: { text: string; kind: string }[]
  disclaimer: string
  evidence_origin?: string
}

type EvidenceOrigin = 'engine_result' | 'user_entered'

const KINDS: ExplanationKind[] = [
  'cpu_trace',
  'verification',
  'fault_experiment',
  'cosim',
  'circuit_simulation',
  'fsm_simulation',
  'circuit_truth_table',
]

interface ExplainPanelProps {
  autoEvidence: ExplanationEvidence | null
}

function explainError(body: unknown, status: number): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return `HTTP ${status}`
  const detail = (body as Record<string, unknown>).detail
  if (typeof detail === 'object' && detail !== null && !Array.isArray(detail)) {
    const message = (detail as Record<string, unknown>).message
    const code = (detail as Record<string, unknown>).code
    if (typeof message === 'string') return message
    if (typeof code === 'string') return code
  }
  return `HTTP ${status}`
}

export function ExplainPanel({ autoEvidence }: ExplainPanelProps): JSX.Element {
  const [advancedKind, setAdvancedKind] = useState<ExplanationKind>('verification')
  const [advancedEvidenceText, setAdvancedEvidenceText] = useState('{}')
  const [result, setResult] = useState<ExplanationResult | null>(null)
  const [resultOrigin, setResultOrigin] = useState<EvidenceOrigin | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const requestVersion = useRef(0)

  useEffect(() => {
    requestVersion.current += 1
    setResult(null)
    setResultOrigin(null)
    setError(null)
    setBusy(false)
  }, [autoEvidence])

  const reset = useCallback((): void => {
    requestVersion.current += 1
    setAdvancedKind('verification')
    setAdvancedEvidenceText('{}')
    setResult(null)
    setResultOrigin(null)
    setError(null)
    setBusy(false)
  }, [])

  const runExplanation = useCallback(async (
    kind: ExplanationKind,
    evidence: Record<string, unknown>,
    origin: EvidenceOrigin,
  ): Promise<void> => {
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setError(null)
    setResult(null)
    setResultOrigin(null)
    setBusy(true)
    try {
      const response = await fetch('/api/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ explanation_schema_version: 1, kind, evidence }),
      })
      const body = await response.json() as unknown
      if (!response.ok) {
        if (requestId === requestVersion.current) setError(explainError(body, response.status))
        return
      }
      if (requestId !== requestVersion.current) return
      setResult(body as ExplanationResult)
      setResultOrigin(origin)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [])

  const explainLatest = useCallback((): void => {
    if (autoEvidence === null) {
      setError('Run a simulation, verification, or fault experiment first so Explain has real engine evidence.')
      return
    }
    void runExplanation(autoEvidence.kind, autoEvidence.evidence, 'engine_result')
  }, [autoEvidence, runExplanation])

  const explainAdvanced = useCallback((): void => {
    try {
      const evidence = JSON.parse(advancedEvidenceText) as Record<string, unknown>
      void runExplanation(advancedKind, evidence, 'user_entered')
    } catch (cause) {
      setResult(null)
      setResultOrigin(null)
      setError(cause instanceof Error ? `Advanced JSON problem: ${cause.message}` : String(cause))
    }
  }, [advancedEvidenceText, advancedKind, runExplanation])

  return (
    <div className="explain-panel engineering-panel" aria-label="Explanation workspace">
      <section className="feature-guide" aria-labelledby="explain-guide-title">
        <h2 id="explain-guide-title">Explain — Understand Results</h2>
        <p>Explain automatically uses the latest real result produced in this session. It does not invent evidence or treat typed data as engine output.</p>
        <ol className="guided-steps">
          <li>Run Verify, Faults, or a supported simulation workflow.</li>
          <li>Open Explain, or choose Explain this result beside a real result.</li>
          <li>Read what happened, why it happened, and the engine-grounded next steps.</li>
        </ol>
      </section>

      <section className="engineering-action" aria-labelledby="latest-evidence-title">
        <h3 id="latest-evidence-title">Latest real engine evidence</h3>
        {autoEvidence === null ? (
          <p className="muted">No real engine result is available yet. Run a supported workflow first.</p>
        ) : (
          <>
            <p className="muted">Ready to explain: <strong>{autoEvidence.label}</strong></p>
            <p className="term-note"><strong title="This data came from a successful engine response in the current browser session.">Session-captured evidence ⓘ</strong> — it is kept separate from manually entered data.</p>
            <button type="button" onClick={explainLatest} disabled={busy}>
              {busy ? 'Explaining…' : 'Explain latest result'}
            </button>
          </>
        )}
      </section>

      <details className="advanced-details">
        <summary>Advanced Details — JSON / debugging only</summary>
        <p className="muted">Use this only to inspect or debug a payload. Data entered here is always labelled user-entered and is never presented as engine-generated evidence.</p>
        <label className="field-label" htmlFor="advanced-explanation-kind">Evidence type</label>
        <select
          id="advanced-explanation-kind"
          value={advancedKind}
          onChange={(event) => {
            requestVersion.current += 1
            setAdvancedKind(event.target.value as ExplanationKind)
            setResult(null)
            setResultOrigin(null)
            setError(null)
            setBusy(false)
          }}
          aria-label="Advanced explanation kind"
        >
          {KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
        </select>
        <label className="field-label" htmlFor="advanced-explanation-evidence">Evidence JSON</label>
        <textarea
          id="advanced-explanation-evidence"
          className="asm-editor"
          value={advancedEvidenceText}
          rows={8}
          spellCheck={false}
          onChange={(event) => {
            requestVersion.current += 1
            setAdvancedEvidenceText(event.target.value)
            setResult(null)
            setResultOrigin(null)
            setError(null)
            setBusy(false)
          }}
          aria-label="Advanced evidence JSON"
        />
        <button type="button" onClick={explainAdvanced} disabled={busy}>{busy ? 'Explaining…' : 'Explain advanced JSON'}</button>
      </details>

      <div className="explain-form guided-actions">
        <button type="button" onClick={reset}>Reset</button>
      </div>

      <section className="workflow-status" aria-live="polite" aria-label="Explanation status" aria-busy={busy}>
        {busy && <p role="status">Reading the selected evidence with the deterministic explanation engine…</p>}
        {!busy && result === null && error === null && <p>No explanation yet. Use the latest real engine result when one is available.</p>}
        {error !== null && <p className="banner-error" role="alert">Explanation error: {error}</p>}
      </section>

      {result !== null && (
        <div className="explain-result" aria-live="polite">
          {resultOrigin === 'engine_result' ? (
            <p className="muted">This explanation is based on session-captured engine evidence. The explanation endpoint still analyzes the submitted copy as client-supplied JSON.</p>
          ) : (
            <p className="banner-error">This explanation is based on manually entered JSON, not verified engine output.</p>
          )}
          <p className="ok-text">{result.summary}</p>
          <ul className="issue-list">
            {result.findings.map((finding, index) => (
              <li key={index} className="issue">
                <span className="issue-code">{finding.kind}</span>
                <span>{finding.text}</span>
                <span className="muted">{finding.evidence.map((evidence) => `[${evidence.source}${evidence.step !== undefined ? ` step ${evidence.step}` : ''}]`).join(' ')}</span>
              </li>
            ))}
          </ul>
          {result.suggestions.length > 0 && (
            <div>
              <h3>What you can do next</h3>
              <ul className="issue-list">{result.suggestions.map((suggestion, index) => (
                <li key={index} className="issue issue-warning"><span>{suggestion.text}</span></li>
              ))}</ul>
            </div>
          )}
          <p className="muted">{result.disclaimer}</p>
        </div>
      )}
    </div>
  )
}
