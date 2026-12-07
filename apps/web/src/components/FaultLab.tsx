/**
 * Fault Lab: inject a fault into a model, run the detection experiment, and
 * search for repairs — all through /api/faults/* and /api/repair-search.
 * The engines decide detection and repair validity; this panel reports.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

type ExperimentStatus = 'DETECTED' | 'ESCAPED' | 'FAILED'

interface ExperimentCheck {
  id: string
  nominal_verdict: string
  faulty_verdict: string
  detected: boolean
  counterexample?: Record<string, unknown> | null
}

export interface ExperimentResult extends Record<string, unknown> {
  detected: boolean
  status: ExperimentStatus
  checks: ExperimentCheck[]
  behavior: { first_divergence: Record<string, unknown> | null }
}

interface BatchResult {
  id: string
  status: ExperimentStatus
  first_divergence: unknown
  error: string | null
}

interface BatchReport {
  total: number
  completed_count: number
  detected_count: number
  escaped_count: number
  failed_count: number
  coverage_pct: number
  results: BatchResult[]
}

interface RepairCandidate {
  patch: Record<string, unknown>
  valid: boolean
  verdicts: Record<string, string>[]
  note: string | null
}

interface RepairResult {
  re_verified: boolean
  candidates: RepairCandidate[]
  repaired_model: Record<string, unknown> | null
  candidates_considered?: number
  cap?: number
}

interface FaultLabProps {
  circuitDoc: string
  outputSignals: string[]
  onExperiment: (result: ExperimentResult) => void
  onLoadHalfAdder: () => void
}

const EXAMPLE_COMB_FAULT = {
  fault_schema_version: 1,
  id: 'F-sa-carry-a',
  operator: 'stuck_at',
  target: { component_id: '', pin: 'a' },
  params: { value: '1' },
}

const HALF_ADDER_FAULT = {
  ...EXAMPLE_COMB_FAULT,
  target: { component_id: 'C4', pin: 'a' },
}

const HALF_ADDER_INVARIANT = '!(sum & carry_out)'

const EXAMPLE_FSM_MODEL = {
  fsm_schema_version: 1,
  name: 'traffic_light',
  inputs: ['ped_button'],
  outputs: ['north_green', 'east_green'],
  states: ['north_green', 'north_yellow', 'east_green', 'east_yellow'],
  initial: 'north_green',
  transitions: [
    { from: 'north_green', when: { ped_button: '0' }, to: 'north_green', outputs: { north_green: '1', east_green: '0' } },
    { from: 'north_green', when: { ped_button: '1' }, to: 'north_yellow', outputs: { north_green: '0', east_green: '0' } },
    { from: 'north_yellow', when: {}, to: 'east_green', outputs: { north_green: '0', east_green: '1' } },
    { from: 'east_green', when: { ped_button: '0' }, to: 'east_green', outputs: { north_green: '0', east_green: '1' } },
    { from: 'east_green', when: { ped_button: '1' }, to: 'east_yellow', outputs: { north_green: '0', east_green: '0' } },
    { from: 'east_yellow', when: {}, to: 'north_green', outputs: { north_green: '1', east_green: '0' } },
  ],
}

const EXAMPLE_FSM_FAULT = {
  fault_schema_version: 1,
  id: 'F-double-green',
  operator: 'transition_redirect',
  target: { transition_index: 1 },
  params: { to: 'east_green', set_outputs: { north_green: '1', east_green: '1' } },
}

const EXAMPLE_FSM_INVARIANT = '!(north_green & east_green)'

export function FaultLab({ circuitDoc, outputSignals, onExperiment, onLoadHalfAdder }: FaultLabProps): JSX.Element {
  const [modelKind, setModelKind] = useState<'combinational' | 'fsm'>('combinational')
  const computeCircuitFault = useCallback((): string => {
    let doc: { components?: { id: string; type: string }[] } = {}
    try { doc = JSON.parse(circuitDoc) as typeof doc } catch { doc = {} }
    const gate = doc.components?.find((c) => c.type === 'AND')
      ?? doc.components?.find((c) => !['INPUT', 'OUTPUT', 'CONST0', 'CONST1'].includes(c.type))
    const fault = { ...EXAMPLE_COMB_FAULT, target: { component_id: gate?.id ?? '', pin: 'a' } }
    return JSON.stringify(fault, null, 2)
  }, [circuitDoc])

  const [fsmModelText, setFsmModelText] = useState(JSON.stringify(EXAMPLE_FSM_MODEL, null, 2))
  const [fsmInvariantText, setFsmInvariantText] = useState(EXAMPLE_FSM_INVARIANT)
  const [faultText, setFaultText] = useState(() => {
    let doc: { components?: { id: string; type: string }[] } = {}
    try { doc = JSON.parse(circuitDoc) as typeof doc } catch { doc = {} }
    const gate = doc.components?.find((c) => !['INPUT', 'OUTPUT', 'CONST0', 'CONST1'].includes(c.type))
    const fault = { ...EXAMPLE_COMB_FAULT, target: { component_id: gate?.id ?? '', pin: 'a' } }
    return JSON.stringify(fault, null, 2)
  })
  const [invariant, setInvariant] = useState('')
  const [batchText, setBatchText] = useState('[]')
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [batchReport, setBatchReport] = useState<BatchReport | null>(null)
  const [experiment, setExperiment] = useState<ExperimentResult | null>(null)
  const [repair, setRepair] = useState<RepairResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const requestVersion = useRef(0)

  const nextRequest = useCallback((): number => {
    requestVersion.current += 1
    setBusy(false)
    setBatchBusy(false)
    return requestVersion.current
  }, [])

  const clearReports = useCallback((): void => {
    nextRequest()
    setExperiment(null)
    setRepair(null)
    setBatchReport(null)
    setError(null)
    setBatchError(null)
  }, [nextRequest])

  const loadExample = useCallback((): void => {
    onLoadHalfAdder()
    setModelKind('combinational')
    setFaultText(JSON.stringify(HALF_ADDER_FAULT, null, 2))
    setInvariant(HALF_ADDER_INVARIANT)
    setBatchText(JSON.stringify([HALF_ADDER_FAULT], null, 2))
    clearReports()
  }, [clearReports, onLoadHalfAdder])

  const reset = useCallback((): void => {
    setModelKind('combinational')
    setFaultText(computeCircuitFault())
    setInvariant('')
    setBatchText('[]')
    clearReports()
  }, [clearReports, computeCircuitFault])

  useEffect(() => {
    if (modelKind !== 'combinational') return
    nextRequest()
    setExperiment(null)
    setRepair(null)
  }, [circuitDoc, modelKind, nextRequest])

  const setKind = useCallback((kind: 'combinational' | 'fsm'): void => {
    setModelKind(kind)
    clearReports()
    if (kind === 'fsm') { setFaultText(JSON.stringify(EXAMPLE_FSM_FAULT, null, 2)); return }
    setFaultText(computeCircuitFault())
  }, [clearReports, computeCircuitFault])

  const buildProperties = useCallback(
    (kind: 'combinational' | 'fsm', comb: string, fsm: string): Record<string, unknown>[] => {
      if (kind === 'combinational') {
        return comb.trim() === ''
          ? []
          : [{
              property_schema_version: 1,
              id: 'P-ui',
              kind: 'combinational_invariant',
              expression: comb.trim(),
            }]
      }
      return fsm.trim() === ''
        ? []
        : [{
            property_schema_version: 1,
            id: 'P-fsm',
            kind: 'fsm_invariant',
            statement: 'workspace detection invariant',
            expression: fsm.trim(),
          }]
    },
    [],
  )

  const runExperiment = useCallback(async (): Promise<void> => {
    const requestId = nextRequest()
    setError(null)
    setExperiment(null)
    setRepair(null)
    setBusy(true)
    try {
      const fault = JSON.parse(faultText) as Record<string, unknown>
      const model =
        modelKind === 'combinational'
          ? (JSON.parse(circuitDoc) as Record<string, unknown>)
          : (JSON.parse(fsmModelText) as Record<string, unknown>)
      const properties: Record<string, unknown>[] = buildProperties(modelKind, invariant, fsmInvariantText)
      if (properties.length === 0) {
        setError('Enter a detection invariant before running a fault experiment.')
        return
      }
      const response = await fetch('/api/fault-experiments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_kind: modelKind, model, fault, properties }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) {
          setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        }
        return
      }
      const nextExperiment = body as ExperimentResult
      if (requestId !== requestVersion.current) return
      setExperiment(nextExperiment)
      onExperiment(nextExperiment)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [faultText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties, onExperiment, nextRequest])

  const runBatch = useCallback(async (): Promise<void> => {
    const requestId = nextRequest()
    setBatchError(null)
    setBatchReport(null)
    setBatchBusy(true)
    try {
      const faults = JSON.parse(batchText) as Record<string, unknown>[]
      if (!Array.isArray(faults)) { setBatchError('expected a JSON array of faults'); return }
      if (faults.length === 0) { setBatchError('add at least one fault before calculating coverage'); return }
      const model =
        modelKind === 'combinational'
          ? (JSON.parse(circuitDoc) as Record<string, unknown>)
          : (JSON.parse(fsmModelText) as Record<string, unknown>)
      const properties: Record<string, unknown>[] = buildProperties(modelKind, invariant, fsmInvariantText)
      if (properties.length === 0) {
        setBatchError('Enter a detection invariant before calculating fault coverage.')
        return
      }
      const results: BatchResult[] = []
      for (const fault of faults) {
        const id = String(fault.id ?? '?')
        try {
          const response = await fetch('/api/fault-experiments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model_kind: modelKind, model, fault, properties }),
          })
          const body = await response.json() as ExperimentResult & { detail?: { code?: string; message?: string } }
          if (requestId !== requestVersion.current) return
          if (!response.ok) {
            results.push({
              id,
              status: 'FAILED',
              first_divergence: null,
              error: body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`,
            })
            continue
          }
          const status: ExperimentStatus = body.status === 'DETECTED' || body.status === 'ESCAPED' || body.status === 'FAILED'
            ? body.status
            : 'FAILED'
          results.push({
            id,
            status,
            first_divergence: body.behavior?.first_divergence ?? null,
            error: status === 'FAILED' ? 'experiment did not produce a conclusive property result' : null,
          })
        } catch (cause) {
          if (requestId !== requestVersion.current) return
          results.push({
            id,
            status: 'FAILED',
            first_divergence: null,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
      const detected_count = results.filter((result) => result.status === 'DETECTED').length
      const escaped_count = results.filter((result) => result.status === 'ESCAPED').length
      const failed_count = results.filter((result) => result.status === 'FAILED').length
      const completed_count = detected_count + escaped_count
      if (requestId !== requestVersion.current) return
      setBatchReport({
        total: results.length,
        completed_count,
        detected_count,
        escaped_count,
        failed_count,
        coverage_pct: completed_count > 0 ? Math.round((detected_count / completed_count) * 100) : 0,
        results,
      })
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setBatchError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBatchBusy(false)
    }
  }, [batchText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties, nextRequest])

  const runRepair = useCallback(async (): Promise<void> => {
    const requestId = nextRequest()
    setError(null)
    setRepair(null)
    setBusy(true)
    try {
      const fault = JSON.parse(faultText) as Record<string, unknown>
      const properties: Record<string, unknown>[] = buildProperties(modelKind, invariant, fsmInvariantText)
      if (properties.length === 0) {
        setError('Enter a detection invariant before searching for repairs.')
        return
      }
      const model =
        modelKind === 'combinational'
          ? (JSON.parse(circuitDoc) as Record<string, unknown>)
          : (JSON.parse(fsmModelText) as Record<string, unknown>)
      const applyResponse = await fetch('/api/faults/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_kind: modelKind, model, fault }),
      })
      const applyBody = await applyResponse.json()
      if (!applyResponse.ok) {
        if (requestId === requestVersion.current) {
          setError(applyBody.detail?.message ?? applyBody.detail?.code ?? `HTTP ${applyResponse.status}`)
        }
        return
      }
      if (requestId !== requestVersion.current) return
      const response = await fetch('/api/repair-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model_kind: modelKind,
          nominal: model,
          faulty: applyBody.faulty_model,
          properties,
          max_candidates: 8,
        }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) {
          setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        }
        return
      }
      if (requestId !== requestVersion.current) return
      setRepair(body as RepairResult)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [faultText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties, nextRequest])

  return (
    <div className="workspace" aria-label="Fault diagnosis lab">
      <section className="feature-guide engineering-guide-wide" aria-labelledby="fault-guide-title">
        <h2 id="fault-guide-title">Faults — Test Faults</h2>
        <p>
          Inject a controlled fault into a copy of a model, then ask whether a property suite
          exposes the changed behavior. Use this to judge whether your tests can actually catch defects.
        </p>
        <dl className="feature-guide-grid">
          <div><dt>Why use it?</dt><dd>Learn whether a passing property suite would notice a realistic fault.</dd></div>
          <div><dt>When?</dt><dd>After defining a safety property, before treating it as sufficient test coverage.</dd></div>
          <div><dt>Input</dt><dd>A model, a fault description, and at least one valid detection invariant.</dd></div>
          <div><dt>Result</dt><dd>DETECTED, ESCAPED, or FAILED, plus engine evidence and optional re-verified repairs.</dd></div>
        </dl>
        <ol className="guided-steps">
          <li>Load the half-adder stuck-at example.</li>
          <li>Run the detection experiment.</li>
          <li>Compare nominal and faulty verdicts, then inspect any repair candidates.</li>
        </ol>
        <p className="term-note">
          <strong title="A fault is a deliberate model change used to test whether a property can detect it.">Fault ⓘ</strong>
          : a deliberate model change. <strong title="Fault coverage is detected faults divided by completed experiments; failed experiments are excluded.">Fault coverage ⓘ</strong>
          : detected faults divided by completed experiments; failed experiments are excluded.
        </p>
      </section>

      <section className="panel" aria-label="Fault setup">
        <h2>1. Set up a fault experiment</h2>
        <p className="muted">
          Pick a model, describe the fault, and supply the rule that should hold in the nominal design.
          For a circuit, a <code>stuck_at</code> fault replaces an input pin with a constant.
          {modelKind === 'combinational' && outputSignals.length > 0 && (
            <> Available outputs: {outputSignals.join(', ')}</>
          )}
        </p>
        <div className="verify-form guided-actions">
          <button type="button" onClick={loadExample}>Load Example</button>
          <button type="button" onClick={reset}>Reset</button>
        </div>
        <div className="verify-form">
          <button
            type="button"
            className={`tab-btn ${modelKind === 'combinational' ? 'tab-active' : ''}`}
            onClick={() => setKind('combinational')}
          >
            Current circuit
          </button>
          <button
            type="button"
            className={`tab-btn ${modelKind === 'fsm' ? 'tab-active' : ''}`}
            onClick={() => setKind('fsm')}
          >
            FSM (paste JSON below)
          </button>
        </div>
        {modelKind === 'fsm' && (
          <>
            <label className="muted" htmlFor="fsm-model-text">
              FSM model document (the experiment applies the fault to this machine)
            </label>
            <textarea
              id="fsm-model-text"
              className="asm-editor"
              rows={10}
              value={fsmModelText}
              onChange={(e) => {
                nextRequest()
                setFsmModelText(e.target.value)
                setExperiment(null)
                setRepair(null)
                setError(null)
              }}
              spellCheck={false}
            />
            <div className="verify-form">
              <input
                className="verify-input"
                value={fsmInvariantText}
                onChange={(e) => {
                  nextRequest()
                  setFsmInvariantText(e.target.value)
                  setExperiment(null)
                  setRepair(null)
                  setError(null)
                }}
                aria-label="FSM detection invariant"
              placeholder="e.g. !(north_green & east_green)"
              />
            </div>
          </>
        )}
        <label className="field-label" htmlFor="fault-document">Fault JSON</label>
        <textarea
          id="fault-document"
          className="asm-editor"
          rows={10}
          value={faultText}
          onChange={(e) => {
            nextRequest()
            setFaultText(e.target.value)
            setExperiment(null)
            setRepair(null)
            setError(null)
          }}
          spellCheck={false}
          aria-label="Fault JSON"
        />
        {modelKind === 'combinational' && (
          <div className="verify-form">
            <label className="field-label" htmlFor="detection-invariant">Detection invariant</label>
            <input
              id="detection-invariant"
              className="verify-input"
              value={invariant}
              onChange={(e) => {
                nextRequest()
                setInvariant(e.target.value)
                setExperiment(null)
                setRepair(null)
                setError(null)
              }}
              aria-label="Detection invariant"
              placeholder={`e.g. !(${outputSignals[0] ?? 'sum'} & ${outputSignals[1] ?? 'carry_out'})`}
            />
          </div>
        )}
        <div className="verify-form">
          <button type="button" onClick={() => void runExperiment()} disabled={busy}>
            {busy ? 'Running…' : '2. Run detection experiment'}
          </button>
          <button type="button" onClick={() => void runRepair()} disabled={busy}>
            {busy ? 'Running…' : 'Search repairs'}
          </button>
        </div>
        {error !== null && <p className="banner-error" role="alert">Fault experiment error: {error}</p>}
        <section className="workflow-status" aria-live="polite" aria-label="Fault experiment status">
          {busy && <p role="status">Running the nominal and faulty models through the property suite…</p>}
          {!busy && experiment === null && error === null && <p>No fault experiment yet. Load the stuck-at example, then run detection.</p>}
        </section>

        <h3>Batch fault coverage</h3>
        <p className="muted">
          Paste a JSON array of faults to test them all at once — see which are
          detected by the property suite and which escape it. Failed experiments are reported separately and never increase coverage.
        </p>
        <textarea
          className="asm-editor"
          rows={6}
          value={batchText}
          onChange={(e) => {
            nextRequest()
            setBatchText(e.target.value)
            setBatchReport(null)
            setBatchError(null)
          }}
          spellCheck={false}
          aria-label="Batch fault JSON array"
          placeholder='[{ "fault_schema_version": 1, "id": "F1", … }, …]'
        />
        <div className="verify-form">
          <button type="button" onClick={() => void runBatch()} disabled={batchBusy || batchText.trim() === ''}>
            {batchBusy ? 'Running…' : 'Run batch coverage'}
          </button>
        </div>
        {batchError !== null && <p className="banner-error" role="alert">Batch coverage error: {batchError}</p>}
        {batchReport !== null && (
          <div className="counterexample" aria-label="Fault coverage report">
            <p>
              <strong>{batchReport.detected_count}/{batchReport.completed_count}</strong> detected among completed ·
              {batchReport.escaped_count} escaped · {batchReport.failed_count} failed · coverage {batchReport.coverage_pct}%
            </p>
            <table className="trace-table">
              <thead><tr><th>fault</th><th>status</th><th>details</th></tr></thead>
              <tbody>
                {batchReport.results.map((r) => (
                  <tr key={r.id}>
                    <td>{r.id}</td>
                    <td>
                      <span className={`verdict-chip ${r.status === 'DETECTED' ? 'verdict-PASS' : r.status === 'ESCAPED' ? 'verdict-FAIL' : 'scope-chip'}`}>
                        {r.status}
                      </span>
                    </td>
                    <td>{r.error ?? (r.first_divergence !== null ? 'divergence observed' : 'no divergence observed')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {experiment !== null && (
        <section className="panel" aria-label="Diagnosis report" aria-live="polite">
          <h2>Detection result</h2>
          <p>
            <span className={`verdict-chip ${experiment.status === 'DETECTED' ? 'verdict-PASS' : experiment.status === 'ESCAPED' ? 'verdict-FAIL' : 'scope-chip'}`}>
              {experiment.status}
            </span>
            <span className="muted">
              {experiment.status === 'DETECTED'
                ? ' The valid property suite observed faulty behavior.'
                : experiment.status === 'ESCAPED'
                  ? ' The valid property suite did not observe this fault.'
                  : ' The experiment was inconclusive and is not counted as escaped.'}
            </span>
          </p>
          <p className="muted">
            A detected fault means at least one property passed on the nominal model and failed on the faulty model.
          </p>
          <table className="trace-table">
            <thead>
              <tr><th>property</th><th>nominal</th><th>faulty</th></tr>
            </thead>
            <tbody>
              {experiment.checks.map((c) => (
                <tr key={c.id}>
                  <td>{c.id}</td>
                  <td>{c.nominal_verdict}</td>
                  <td>{c.faulty_verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {experiment.behavior.first_divergence !== null && (
            <div>
              <h3>First divergence</h3>
              <p className="muted">The first engine-observed difference between nominal and faulty behavior.</p>
              <pre className="counterexample">{JSON.stringify(experiment.behavior.first_divergence, null, 2)}</pre>
            </div>
          )}
        </section>
      )}

      {repair !== null && (
        <section className="panel" aria-label="Repair results" aria-live="polite">
          <h2>Repair search</h2>
          <p>
            <span className={`verdict-chip ${repair.re_verified ? 'verdict-PASS' : 'verdict-FAIL'}`}>
              {repair.re_verified ? 'RE-VERIFIED' : 'UNVERIFIED'}
            </span>
            <span className="muted"> candidates below include the backend&apos;s property-suite verdicts</span>
          </p>
          {repair.candidates_considered !== undefined && (
            <p className="muted">{repair.candidates_considered} candidate(s) considered{repair.cap !== undefined ? ` (limit ${repair.cap})` : ''}.</p>
          )}
          <ul className="issue-list">
            {repair.candidates.map((candidate, index) => (
              <li key={index} className="issue">
                <strong>Candidate {index + 1}: {candidate.valid ? 'valid repair' : 'rejected'}</strong>
                {candidate.note !== null && <span> — {candidate.note}</span>}
                <div className="repair-verdicts">
                  {candidate.verdicts.map((verdict, verdictIndex) => (
                    <span key={verdictIndex} className={`scope-chip ${verdict.verdict === 'PASS' ? 'repair-verdict-pass' : 'repair-verdict-fail'}`}>
                      {verdict.id ?? verdict.property_id ?? `property ${verdictIndex + 1}`}: {verdict.verdict ?? 'unknown'}
                    </span>
                  ))}
                </div>
                <details>
                  <summary>Candidate patch</summary>
                  <pre className="counterexample">{JSON.stringify(candidate.patch, null, 2)}</pre>
                </details>
              </li>
            ))}
          </ul>
          {repair.repaired_model !== null && (
            <details>
              <summary>Repaired model JSON</summary>
              <pre className="counterexample">{JSON.stringify(repair.repaired_model, null, 2)}</pre>
            </details>
          )}
        </section>
      )}
    </div>
  )
}
