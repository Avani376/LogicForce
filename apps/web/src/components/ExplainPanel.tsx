/** Explain panel: deterministic, evidence-grounded explanations. */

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

const KINDS: ExplanationKind[] = [
  'cpu_trace',
  'verification',
  'fault_experiment',
  'cosim',
  'circuit_simulation',
  'circuit_truth_table',
]

interface ExplainPanelProps {
  autoEvidence: ExplanationEvidence | null
}

export function ExplainPanel({ autoEvidence }: ExplainPanelProps): JSX.Element {
  const [kind, setKind] = useState<ExplanationKind>('verification')
  const [evidenceText, setEvidenceText] = useState('{}')
  const [evidenceOrigin, setEvidenceOrigin] = useState<'engine_result' | 'user_entered'>('user_entered')
  const [result, setResult] = useState<ExplanationResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const requestVersion = useRef(0)

  const loadCurrentEvidence = useCallback((): void => {
    if (autoEvidence === null) return
    requestVersion.current += 1
    setKind(autoEvidence.kind)
    setEvidenceText(JSON.stringify(autoEvidence.evidence, null, 2))
    setEvidenceOrigin('engine_result')
    setResult(null)
    setError(null)
    setBusy(false)
  }, [autoEvidence])

  const reset = useCallback((): void => {
    requestVersion.current += 1
    setKind('verification')
    setEvidenceText('{}')
    setEvidenceOrigin('user_entered')
    setResult(null)
    setError(null)
    setBusy(false)
  }, [])

  useEffect(() => {
    loadCurrentEvidence()
  }, [loadCurrentEvidence])

  const run = useCallback(async (): Promise<void> => {
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setError(null)
    setResult(null)
    setBusy(true)
    try {
      const evidence = JSON.parse(evidenceText) as Record<string, unknown>
      const response = await fetch('/api/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ explanation_schema_version: 1, kind, evidence }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) setError(body.detail?.message ?? `HTTP ${response.status}`)
        return
      }
      if (requestId !== requestVersion.current) return
      setResult(body as ExplanationResult)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [kind, evidenceText])

  return (
    <div className="explain-panel engineering-panel" aria-label="Explanation workspace">
      <section className="feature-guide" aria-labelledby="explain-guide-title">
        <h2 id="explain-guide-title">Explain — Understand Results</h2>
        <p>
          Turn a real engine result into a plain-language, deterministic explanation.
          Use it after checking a property, simulating a circuit, or running a fault experiment.
        </p>
        <dl className="feature-guide-grid">
          <div><dt>Why use it?</dt><dd>Connect a PASS, FAIL, or fault outcome to the evidence that produced it.</dd></div>
          <div><dt>When?</dt><dd>After another tab has produced an engine result worth understanding or reporting.</dd></div>
          <div><dt>Input</dt><dd>An engine result captured in this session, or clearly labelled JSON you enter yourself.</dd></div>
          <div><dt>Result</dt><dd>Findings and suggestions grounded only in the submitted evidence.</dd></div>
        </dl>
        <ol className="guided-steps">
          <li>Run Verify, FSM, Faults, or a circuit simulation.</li>
          <li>Load the latest actual engine result.</li>
          <li>Ask Explain to interpret the evidence.</li>
        </ol>
        <p className="term-note">
          <strong title="Evidence is the recorded engine response used for this explanation.">Evidence ⓘ</strong>
          : the recorded engine response. User-entered JSON is not promoted to engine output.
        </p>
      </section>

      <div className="explain-form guided-actions">
        <button type="button" onClick={loadCurrentEvidence} disabled={autoEvidence === null}>
          Load Example
        </button>
        <button type="button" onClick={reset}>Reset</button>
      </div>

      <section className="engineering-action" aria-labelledby="explain-action-title">
        <h3 id="explain-action-title">1. Choose evidence to explain</h3>
        <p className="muted" aria-live="polite">
          {evidenceOrigin === 'engine_result' && autoEvidence !== null
            ? `Loaded engine result from this session: ${autoEvidence.label}. Explain will analyze a JSON copy of that result.`
            : autoEvidence !== null
              ? `A real engine result is ready: ${autoEvidence.label}. Select Load Example to use it.`
              : 'No engine result is available yet. Run an engineering workflow first, or enter clearly labelled JSON yourself.'}
        </p>
        <div className="explain-form">
          <label className="field-label" htmlFor="explanation-kind">Evidence type</label>
          <select
            id="explanation-kind"
            value={kind}
            onChange={(e) => {
              requestVersion.current += 1
              setKind(e.target.value as ExplanationKind)
              setEvidenceOrigin('user_entered')
              setResult(null)
              setError(null)
              setBusy(false)
            }}
            aria-label="Explanation kind"
          >
            {KINDS.map((currentKind) => <option key={currentKind} value={currentKind}>{currentKind}</option>)}
          </select>
          <button type="button" onClick={() => void run()} disabled={busy}>
            {busy ? 'Explaining…' : 'Explain result'}
          </button>
        </div>
        <label className="field-label" htmlFor="explanation-evidence">Evidence JSON</label>
        <textarea
          id="explanation-evidence"
          className="asm-editor"
          value={evidenceText}
          rows={8}
          spellCheck={false}
          onChange={(e) => {
            requestVersion.current += 1
            setEvidenceText(e.target.value)
            setEvidenceOrigin('user_entered')
            setResult(null)
            setError(null)
            setBusy(false)
          }}
          aria-label="Evidence JSON"
        />
      </section>

      <section className="workflow-status" aria-live="polite" aria-label="Explanation status" aria-busy={busy}>
        {busy && <p role="status">Reading the submitted evidence with the deterministic explanation engine…</p>}
        {!busy && result === null && error === null && <p>No explanation yet. Load a real engine result, then explain it.</p>}
        {error !== null && <p className="banner-error" role="alert">Explanation error: {error}</p>}
      </section>

      {result !== null && (
        <div className="explain-result" aria-live="polite">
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
              <h3>Suggestions (unverified)</h3>
              <ul className="issue-list">{result.suggestions.map((suggestion, index) => (
                <li key={index} className="issue issue-warning"><span>{suggestion.text}</span></li>
              ))}</ul>
            </div>
          )}
          <p className="muted">{result.disclaimer}</p>
          {result.evidence_origin === 'client_supplied' && (
            <p className="muted">The explanation API analyzes submitted JSON as client-supplied evidence; this UI separately identifies session-captured engine results above.</p>
          )}
        </div>
      )}
    </div>
  )
}
