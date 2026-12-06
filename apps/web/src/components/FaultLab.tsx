/**
 * Fault Lab: inject a fault into a model, run the detection experiment, and
 * search for repairs — all through /api/faults/* and /api/repair-search.
 * The engines decide detection and repair validity; this panel reports.
 */

import { useCallback, useState } from 'react'

type ExperimentStatus = 'DETECTED' | 'ESCAPED' | 'FAILED'

interface ExperimentCheck {
  property_id: string
  nominal_verdict: string
  faulty_verdict: string
  detected: boolean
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
  id: string
  valid: boolean
  description?: string
}

interface RepairResult {
  re_verified: boolean
  candidates: RepairCandidate[]
  repaired_model: Record<string, unknown> | null
}

interface FaultLabProps {
  circuitDoc: string
  outputSignals: string[]
  onExperiment: (result: ExperimentResult) => void
}

const EXAMPLE_COMB_FAULT = {
  fault_schema_version: 1,
  id: 'F-sa0',
  operator: 'stuck_at',
  target: { component_id: '', pin: 'a' },
  params: { value: '0' },
}

const EXAMPLE_FSM_MODEL = {
  fsm_schema_version: 1,
  inputs: ['x'],
  outputs: ['a1', 'a2'],
  states: ['s0', 's1'],
  initial: 's0',
  transitions: [
    { from: 's0', when: { x: '0' }, to: 's0', outputs: { a1: '1', a2: '0' } },
    { from: 's0', when: { x: '1' }, to: 's1', outputs: { a1: '0', a2: '0' } },
    { from: 's1', when: { x: '0' }, to: 's1', outputs: { a1: '0', a2: '1' } },
    { from: 's1', when: { x: '1' }, to: 's0', outputs: { a1: '1', a2: '0' } },
  ],
}

const EXAMPLE_FSM_FAULT = {
  fault_schema_version: 1,
  id: 'F-tx',
  operator: 'transition_redirect',
  target: { transition_index: 0 },
  params: { to: 's1', set_outputs: { a1: '1', a2: '1' } },
}

const EXAMPLE_FSM_INVARIANT = '!(a1 & a2)'

export function FaultLab({ circuitDoc, outputSignals, onExperiment }: FaultLabProps): JSX.Element {
  const [modelKind, setModelKind] = useState<'combinational' | 'fsm'>('combinational')
  const computeCircuitFault = useCallback((): string => {
    let doc: { components?: { id: string; type: string }[] } = {}
    try { doc = JSON.parse(circuitDoc) as typeof doc } catch { doc = {} }
    const gate = doc.components?.find((c) => !['INPUT', 'OUTPUT', 'CONST0', 'CONST1'].includes(c.type))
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

  const setKind = useCallback((kind: 'combinational' | 'fsm'): void => {
    setModelKind(kind)
    setExperiment(null)
    setRepair(null)
    if (kind === 'fsm') { setFaultText(JSON.stringify(EXAMPLE_FSM_FAULT, null, 2)); return }
    setFaultText(computeCircuitFault())
  }, [circuitDoc, computeCircuitFault])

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
        setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        return
      }
      const nextExperiment = body as ExperimentResult
      setExperiment(nextExperiment)
      onExperiment(nextExperiment)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [faultText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties, onExperiment])

  const runBatch = useCallback(async (): Promise<void> => {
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
      setBatchError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBatchBusy(false)
    }
  }, [batchText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties])

  const runRepair = useCallback(async (): Promise<void> => {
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
        setError(applyBody.detail?.message ?? applyBody.detail?.code ?? `HTTP ${applyResponse.status}`)
        return
      }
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
        setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        return
      }
      setRepair(body as RepairResult)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [faultText, modelKind, circuitDoc, invariant, fsmModelText, fsmInvariantText, buildProperties])

  return (
    <div className="workspace" aria-label="Fault diagnosis lab">
      <section className="panel" aria-label="Fault setup">
        <h2>Fault injection</h2>
        <p className="muted">
          Pick a model, describe the fault, and run the detection experiment. For the
          current circuit, <code>stuck_at</code> faults rewire an input pin to a constant.
          Detection needs a property to check — give a boolean invariant for circuits.
          {modelKind === 'combinational' && outputSignals.length > 0 && (
            <> Available outputs: {outputSignals.join(', ')}</>
          )}
        </p>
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
              onChange={(e) => setFsmModelText(e.target.value)}
              spellCheck={false}
            />
            <div className="verify-form">
              <input
                className="verify-input"
                value={fsmInvariantText}
                onChange={(e) => setFsmInvariantText(e.target.value)}
                aria-label="FSM detection invariant"
                placeholder="detection invariant over outputs, e.g. !(a1 & a2)"
              />
            </div>
          </>
        )}
        <textarea
          className="asm-editor"
          rows={10}
          value={faultText}
          onChange={(e) => setFaultText(e.target.value)}
          spellCheck={false}
          aria-label="Fault JSON"
        />
        {modelKind === 'combinational' && (
          <div className="verify-form">
            <input
              className="verify-input"
              value={invariant}
              onChange={(e) => setInvariant(e.target.value)}
              aria-label="Detection invariant"
              placeholder={`detection invariant over outputs, e.g. !(${outputSignals[0] ?? 'carry'} & ${outputSignals[1] ?? 'sum'})`}
            />
          </div>
        )}
        <div className="verify-form">
          <button type="button" onClick={() => void runExperiment()} disabled={busy}>
            {busy ? 'Running…' : 'Run detection experiment'}
          </button>
          <button type="button" onClick={() => void runRepair()} disabled={busy}>
            Search repairs
          </button>
        </div>
        {error !== null && <p className="banner-error">{error}</p>}

        <h3>Batch fault coverage</h3>
        <p className="muted">
          Paste a JSON array of faults to test them all at once — see which are
          detected by the property suite and which escape it.
        </p>
        <textarea
          className="asm-editor"
          rows={6}
          value={batchText}
          onChange={(e) => setBatchText(e.target.value)}
          spellCheck={false}
          aria-label="Batch fault JSON array"
          placeholder='[{ "fault_schema_version": 1, "id": "F1", … }, …]'
        />
        <div className="verify-form">
          <button type="button" onClick={() => void runBatch()} disabled={batchBusy || batchText.trim() === ''}>
            {batchBusy ? 'Running…' : 'Run batch coverage'}
          </button>
        </div>
        {batchError !== null && <p className="banner-error">{batchError}</p>}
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
        <section className="panel" aria-label="Diagnosis report">
          <h2>Diagnosis report</h2>
          <p>
            <span className={`verdict-chip ${experiment.status === 'DETECTED' ? 'verdict-PASS' : experiment.status === 'ESCAPED' ? 'verdict-FAIL' : 'scope-chip'}`}>
              {experiment.status}
            </span>
            <span className="muted">
              {experiment.status === 'DETECTED'
                ? ' the property suite observed faulty behavior'
                : experiment.status === 'ESCAPED'
                  ? ' the valid property suite did not observe the fault'
                  : ' the experiment was inconclusive and is not counted as escaped'}
            </span>
          </p>
          <table className="trace-table">
            <thead>
              <tr><th>property</th><th>nominal</th><th>faulty</th></tr>
            </thead>
            <tbody>
              {experiment.checks.map((c) => (
                <tr key={c.property_id}>
                  <td>{c.property_id}</td>
                  <td>{c.nominal_verdict}</td>
                  <td>{c.faulty_verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {experiment.behavior.first_divergence !== null && (
            <div>
              <h3>First divergence</h3>
              <pre className="counterexample">{JSON.stringify(experiment.behavior.first_divergence, null, 2)}</pre>
            </div>
          )}
        </section>
      )}

      {repair !== null && (
        <section className="panel" aria-label="Repair results">
          <h2>Repair search</h2>
          <p>
            <span className={`verdict-chip ${repair.re_verified ? 'verdict-PASS' : 'verdict-FAIL'}`}>
              {repair.re_verified ? 'RE-VERIFIED' : 'UNVERIFIED'}
            </span>
            <span className="muted"> every candidate below was checked against the property suite</span>
          </p>
          <ul className="issue-list">
            {repair.candidates.map((c) => (
              <li key={c.id} className="issue">
                {c.id}: {c.valid ? 'valid repair' : 'rejected'} {c.description ? `— ${c.description}` : ''}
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
