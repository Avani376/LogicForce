/** Explain panel: evidence-grounded explanations, auto-populated from engine output. */

import { useCallback, useEffect, useState } from 'react'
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

  const loadCurrentEvidence = useCallback((): void => {
    if (autoEvidence === null) return
    setKind(autoEvidence.kind)
    setEvidenceText(JSON.stringify(autoEvidence.evidence, null, 2))
    setEvidenceOrigin('engine_result')
    setResult(null)
    setError(null)
  }, [autoEvidence])

  useEffect(() => {
    loadCurrentEvidence()
  }, [loadCurrentEvidence])

  const run = useCallback(async (): Promise<void> => {
    setError(null); setResult(null)
    try {
      const evidence = JSON.parse(evidenceText) as Record<string, unknown>
      const response = await fetch('/api/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ explanation_schema_version: 1, kind, evidence }),
      })
      const body = await response.json()
      if (!response.ok) { setError(body.detail?.message ?? `HTTP ${response.status}`); return }
      setResult(body as ExplanationResult)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [kind, evidenceText])

  return (
    <div className="explain-panel">
      <h2>Evidence-Grounded Explanation</h2>
      <p className="muted">Rule-based analysis of supplied evidence. Not an AI model. Deterministic.</p>
      <p className="muted" aria-live="polite">
        {evidenceOrigin === 'engine_result' && autoEvidence !== null
          ? `Latest session engine result: ${autoEvidence.label}. The API still treats submitted JSON as client-supplied.`
          : 'User-entered JSON — it is not independently verified by Explain.'}
      </p>
      <div className="explain-form">
        <select value={kind} onChange={(e) => {
          setKind(e.target.value as ExplanationKind)
          setEvidenceOrigin('user_entered')
          setResult(null)
          setError(null)
        }} aria-label="Explanation kind">
          {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        {autoEvidence !== null && (
          <button type="button" onClick={loadCurrentEvidence}
            aria-label={`Load ${autoEvidence.label}`}>
            Load {autoEvidence.label}
          </button>
        )}
        <button type="button" onClick={() => void run()}>Explain</button>
      </div>
      <textarea className="asm-editor" value={evidenceText} rows={8} spellCheck={false}
        onChange={(e) => {
          setEvidenceText(e.target.value)
          setEvidenceOrigin('user_entered')
          setResult(null)
          setError(null)
        }}
        aria-label="Evidence JSON" />
      {error && <p className="banner-error">{error}</p>}
      {result && (
        <div className="explain-result">
          <p className="ok-text">{result.summary}</p>
          <ul className="issue-list">
            {result.findings.map((f, i) => (
              <li key={i} className="issue">
                <span className="issue-code">{f.kind}</span>
                <span>{f.text}</span>
                <span className="muted">{f.evidence.map((e) => `[${e.source}${e.step !== undefined ? ` step ${e.step}` : ''}]`).join(' ')}</span>
              </li>
            ))}
          </ul>
          {result.suggestions.length > 0 && (
            <div>
              <h3>Suggestions (unverified)</h3>
              <ul className="issue-list">{result.suggestions.map((s, i) => (
                <li key={i} className="issue issue-warning"><span>{s.text}</span></li>
              ))}</ul>
            </div>
          )}
          <p className="muted">{result.disclaimer}</p>
          {result.evidence_origin === 'client_supplied' && (
            <p className="muted">The API analyzed client-supplied JSON; the source label above describes this session’s local state.</p>
          )}
        </div>
      )}
    </div>
  )
}
