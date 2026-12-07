/**
 * LogicForge workspace — tabbed engineering workspace.
 *
 * Tabs: Circuit (editor + simulation) | 8086 (assembly + registers) |
 * Verify (property checking + counterexamples) | Explain (evidence-grounded)
 *
 * Rules: the API/engine computes everything; the UI never invents signal values.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ComponentType,
  HealthStatus,
  ExplanationEvidence,
  PinRefDoc,
  SequentialResult,
  SimulationResult,
  TruthTableResult,
  ValidationReport,
} from './types'
import { ApiHttpError, apiHealth, apiSimulate, apiSimulateSequential, apiTruthTable } from './lib/api'
import {
  addComponent,
  connectPins,
  deleteComponent,
  findAvailableComponentPosition,
  fromDoc,
  GATE_TYPES,
  halfAdderExample,
  moveComponent,
  toDoc,
  toggleInput,
  type EditorState,
} from './lib/circuit'
import { Canvas } from './components/Canvas'
import { playHover, playThemeSting, playWhoosh } from './lib/sounds'
import { FaultLab } from './components/FaultLab'
import { FsmLab } from './components/FsmLab'
import { SparkyMascot, type WorkspaceTabName } from './components/Sparky'
import { Visualizer } from './components/Visualizer'
import { TruthTablePanel } from './components/TruthTablePanel'
import { TracePanel } from './components/TracePanel'
import { ValidationPanel } from './components/ValidationPanel'
import { WaveformPanel } from './components/WaveformPanel'
import { Cpu8086Panel } from './components/Cpu8086Panel'
import { VerifyPanel } from './components/VerifyPanel'
import { ExplainPanel } from './components/ExplainPanel'

const STORAGE_KEY = 'logicforge.circuit.v1'
const SEQ_CYCLES = 8
const COMPONENT_PLACEMENT_ANCHORS = {
  INPUT: { x: 40, y: 80 },
  GATE: { x: 220, y: 120 },
  OUTPUT: { x: 480, y: 80 },
} as const


type WorkspaceTab = 'circuit' | '8086' | 'verify' | 'fsm' | 'faults' | 'explain' | 'visuals'

const TAB_LABELS: Record<WorkspaceTab, string> = {
  circuit: 'Circuit',
  '8086': '8086 CPU',
  verify: 'Verify',
  fsm: 'FSM',
  faults: 'Faults',
  explain: 'Explain',
  visuals: 'Visuals',
}

interface History {
  past: EditorState[]
  future: EditorState[]
}

function computeNetValues(sim: SimulationResult | null): Record<string, string> {
  const values: Record<string, string> = {}
  if (sim === null) return values
  for (const event of sim.trace) values[event.net] = event.new
  return values
}

export function App(): JSX.Element {
  const [present, setPresent] = useState<EditorState>(() => halfAdderExample())
  const history = useRef<History>({ past: [], future: [] })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [pendingPin, setPendingPin] = useState<PinRefDoc | null>(null)
  const [sim, setSim] = useState<SimulationResult | null>(null)
  const [seqResult, setSeqResult] = useState<SequentialResult | null>(null)
  const [validation, setValidation] = useState<ValidationReport | null>(null)
  const [connError, setConnError] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState<string>('Ready')
  const [health, setHealth] = useState<HealthStatus | null>(null)
  const [tt, setTt] = useState<TruthTableResult | null>(null)
  const [ttError, setTtError] = useState<string | null>(null)
  const [showTt, setShowTt] = useState(false)
  const [explainEvidence, setExplainEvidence] = useState<ExplanationEvidence | null>(null)

  const handleExportReport = useCallback((): void => {
    const lines = [
      '# LogicForge engineering report',
      `Generated: ${new Date().toISOString()}`,
      `Engine: ${health?.engine_version ?? 'unknown'} · API v${health?.api_version ?? '?'}`,
      '',
      '## Circuit',
      `- components: ${present.components.length} · nets: ${present.nets.length}`,
      sim ? `- simulate: ${sim.event_count} events · scope ${sim.scope} · hash ${sim.input_hash.slice(0, 16)}…` : '- simulate: not run this session',
      seqResult ? `- sequential: ${seqResult.cycles.length} cycles · scope ${seqResult.scope}` : '- sequential: not run this session',
      tt ? `- truth table: ${tt.rows.length} rows · ${tt.scope}` : '- truth table: not generated this session',
      validation !== null ? `- validation errors: ${validation.errors.length} - warnings: ${validation.warnings.length}` : '- validation: not run',
      '',
      '## Outputs (last simulation)',
      ...(sim ? Object.entries(sim.outputs).map(([k, v]) => `- ${k} = ${v}`) : ['- (none)']),
    ]
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'logicforge-report.md'
    anchor.click()
    URL.revokeObjectURL(url)
    setStatusMsg('Engineering report exported (markdown)')
  }, [present, sim, seqResult, tt, validation, health])
  const [tab, setTab] = useState<WorkspaceTab>('circuit')

  const docJson = useMemo(() => JSON.stringify(toDoc(present)), [present])
  const inputsJson = useMemo(() => JSON.stringify(present.inputValues), [present])

  // --- engine health ---------------------------------------------------------
  useEffect(() => {
    let cancelled = false
    playThemeSting()
    apiHealth()
      .then((h) => { if (!cancelled) setHealth(h) })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setHealth(null)
          setConnError(cause instanceof Error ? cause.message : String(cause))
        }
      })
    return () => { cancelled = true }
  }, [])

  // --- auto-simulation -------------------------------------------------------
  useEffect(() => {
    const doc = JSON.parse(docJson) as Parameters<typeof apiSimulate>[0]
    const inputs = JSON.parse(inputsJson) as Record<string, string>
    let cancelled = false
    // A circuit edit invalidates previous circuit evidence immediately. A
    // successful simulation below installs fresh engine-produced evidence.
    setExplainEvidence(null)
    const hasStateComponents = (doc as { components?: { type?: string }[] }).components?.some(
      (c) => ['DFF', 'TFF', 'JKFF', 'SRFF', 'REGISTER', 'COUNTER'].includes(c.type ?? ''),
    )
    const reportFailure = (cause: unknown): void => {
      if (cancelled) return
      if (cause instanceof ApiHttpError && cause.detail.code === 'VALIDATION_FAILED') {
        setSim(null); setConnError(null)
        setValidation({
          schema_version: 1, engine_version: '', ok: false,
          errors: cause.detail.errors ?? [], warnings: cause.detail.warnings ?? [],
        })
      } else {
        setConnError(cause instanceof Error ? cause.message : String(cause))
      }
    }
    if (hasStateComponents) {
      setSim(null)
      apiSimulateSequential(doc, SEQ_CYCLES, Array.from({ length: SEQ_CYCLES }, () => inputs))
        .then((result) => { if (!cancelled) { setSeqResult(result); setValidation(null); setConnError(null) } })
        .catch((cause: unknown) => { if (cancelled) return; setSeqResult(null); reportFailure(cause) })
    } else {
      setSeqResult(null)
      apiSimulate(doc, inputs)
        .then((result) => {
          if (!cancelled) {
            setSim(result)
            setExplainEvidence({
              kind: 'circuit_simulation',
              evidence: { ...result },
              label: `circuit simulation ${result.input_hash.slice(0, 12)}…`,
            })
            setValidation(null)
            setConnError(null)
          }
        })
        .catch((cause: unknown) => { if (cancelled) return; setSim(null); reportFailure(cause) })
    }
    return () => { cancelled = true }
  }, [docJson, inputsJson])

  // --- history ---------------------------------------------------------------
  const pushHistory = useCallback((snapshot: EditorState): void => {
    history.current.past = [...history.current.past.slice(-99), snapshot]
    history.current.future = []
  }, [])

  const commit = useCallback((next: EditorState): void => {
    pushHistory(present); setPresent(next)
  }, [present, pushHistory])

  const undo = useCallback((): void => {
    const { past, future } = history.current
    if (past.length === 0) return
    const previous = past[past.length - 1]
    history.current = { past: past.slice(0, -1), future: [present, ...future] }
    setPresent(previous); setStatusMsg('Undo')
  }, [present])

  const redo = useCallback((): void => {
    const { past, future } = history.current
    if (future.length === 0) return
    const next = future[0]
    history.current = { past: [...past, present], future: future.slice(1) }
    setPresent(next); setStatusMsg('Redo')
  }, [present])

  // --- canvas callbacks ------------------------------------------------------
  const handlePinClick = useCallback((pin: PinRefDoc): void => {
    if (pendingPin === null) {
      setPendingPin(pin)
      setStatusMsg(
        pin.pin === 'out'
          ? `Wiring from ${pin.component}.${pin.pin} — click an input pin`
          : `Wiring into ${pin.component}.${pin.pin} — click an output pin`,
      )
      return
    }
    const first = pendingPin; const second = pin
    const ordered = first.pin === 'out' ? { from: first, to: second } : { from: second, to: first }
    const result = connectPins(present, ordered.from, ordered.to)
    setPendingPin(null)
    if (result.message === 'Connected') {
      commit(result.state)
      setStatusMsg(`Connected ${ordered.from.component} → ${ordered.to.component}.${ordered.to.pin}`)
    } else { setStatusMsg(result.message) }
  }, [pendingPin, present, commit])

  const handleToggleInput = useCallback((ioName: string): void => {
    commit(toggleInput(present, ioName))
  }, [present, commit])

  const handleMove = useCallback((id: string, x: number, y: number): void => {
    setPresent((current) => moveComponent(current, id, x, y))
  }, [])

  const handleDragBegin = useCallback((): void => { pushHistory(present) }, [present, pushHistory])

  const handleDelete = useCallback((id: string): void => {
    commit(deleteComponent(present, id)); setSelectedId(null); setStatusMsg(`Deleted ${id}`)
  }, [present, commit])

  const handleMoveByKeyboard = useCallback((id: string, dx: number, dy: number): void => {
    const component = present.components.find((c) => c.id === id)
    if (component === undefined) return
    commit(moveComponent(present, id, component.x + dx, component.y + dy))
  }, [present, commit])

  // --- toolbar actions -------------------------------------------------------
  const handleAdd = useCallback((type: ComponentType): void => {
    const position = findAvailableComponentPosition(present.components, COMPONENT_PLACEMENT_ANCHORS.GATE)
    commit(addComponent(present, type, position.x, position.y)); setStatusMsg(`Added ${type}`)
  }, [present, commit])

  const handleAddPrimary = useCallback((kind: 'INPUT' | 'OUTPUT'): void => {
    const position = findAvailableComponentPosition(present.components, COMPONENT_PLACEMENT_ANCHORS[kind])
    commit(addComponent(present, kind, position.x, position.y)); setStatusMsg(`Added ${kind}`)
  }, [present, commit])

  const handleSave = useCallback((): void => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(toDoc(present))); setStatusMsg('Saved to browser storage')
  }, [present])

  const handleSaveVersion = useCallback((): void => {
    const doc = toDoc(present)
    const key = 'logicforge.versions'
    let versions: { name: string; ts: number; doc: unknown }[] = []
    try { versions = JSON.parse(localStorage.getItem(key) ?? '[]') as typeof versions } catch { versions = [] }
    const name = `v${versions.length + 1} · ${new Date().toLocaleTimeString()}`
    versions.unshift({ name, ts: Date.now(), doc })
    localStorage.setItem(key, JSON.stringify(versions.slice(0, 10)))
    setStatusMsg(`Saved ${name}`)
  }, [present])

  const handleRestoreVersion = useCallback((index: number): void => {
    const key = 'logicforge.versions'
    let versions: { name: string; ts: number; doc: unknown }[] = []
    try { versions = JSON.parse(localStorage.getItem(key) ?? '[]') as typeof versions } catch { versions = [] }
    const entry = versions[index]
    if (entry === undefined) { setStatusMsg('Version not found'); return }
    const loaded = fromDoc(entry.doc as never)
    if (typeof loaded === 'string') { setStatusMsg(loaded); return }
    commit(loaded); setStatusMsg(`Restored ${entry.name}`)
  }, [commit])

  const [versionList, setVersionList] = useState<{ name: string; ts: number }[]>([])
  const refreshVersions = useCallback((): void => {
    try {
      const versions = JSON.parse(localStorage.getItem('logicforge.versions') ?? '[]') as { name: string; ts: number }[]
      setVersionList(versions.map((v) => ({ name: v.name, ts: v.ts })))
    } catch { setVersionList([]) }
  }, [])
  useEffect(() => { if (tab === 'circuit') refreshVersions() }, [tab, refreshVersions])

  const handleLoad = useCallback((): void => {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) { setStatusMsg('Nothing saved yet'); return }
    try {
      const loaded = fromDoc(JSON.parse(raw) as never)
      if (typeof loaded === 'string') { setStatusMsg(loaded); return }
      commit(loaded); setStatusMsg('Loaded saved circuit')
    } catch { setStatusMsg('Saved data is not valid JSON') }
  }, [commit])

  const handleExport = useCallback((): void => {
    const blob = new Blob([JSON.stringify(toDoc(present), null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url; anchor.download = `${present.name || 'circuit'}.json`; anchor.click()
    URL.revokeObjectURL(url); setStatusMsg('Exported JSON')
  }, [present])

  const handleImport = useCallback((file: File): void => {
    file.text().then((text) => {
      const loaded = fromDoc(JSON.parse(text) as never)
      if (typeof loaded === 'string') { setStatusMsg(loaded); return }
      commit(loaded); setStatusMsg(`Imported ${loaded.name}`)
    }).catch(() => setStatusMsg('Import failed: not a valid circuit JSON file'))
  }, [commit])

  const handleTruthTable = useCallback((): void => {
    setShowTt(true); setTtError(null); setTt(null); setExplainEvidence(null)
    apiTruthTable(JSON.parse(docJson) as Parameters<typeof apiTruthTable>[0])
      .then((result) => {
        setTt(result)
        setExplainEvidence({
          kind: 'circuit_truth_table',
          evidence: { ...result },
          label: `truth table ${result.input_hash.slice(0, 12)}…`,
        })
      })
      .catch((cause: unknown) => {
        setTtError(cause instanceof ApiHttpError
          ? `${cause.detail.code}${cause.detail.message ? `: ${cause.detail.message}` : ''}`
          : cause instanceof Error ? cause.message : String(cause))
      })
  }, [docJson])

  const recordVerificationEvidence = useCallback((result: Record<string, unknown>): void => {
    setExplainEvidence({ kind: 'verification', evidence: { ...result }, label: 'latest verification result' })
  }, [])

  const recordFaultEvidence = useCallback((result: Record<string, unknown>): void => {
    setExplainEvidence({ kind: 'fault_experiment', evidence: { ...result }, label: 'latest fault experiment' })
  }, [])

  const recordFsmSimulationEvidence = useCallback((result: Record<string, unknown>): void => {
    setExplainEvidence({ kind: 'fsm_simulation', evidence: { ...result }, label: 'latest FSM simulation' })
  }, [])

  const openVerificationExplain = useCallback((result: Record<string, unknown>): void => {
    recordVerificationEvidence(result)
    setTab('explain')
  }, [recordVerificationEvidence])

  const openFaultExplain = useCallback((result: Record<string, unknown>): void => {
    recordFaultEvidence(result)
    setTab('explain')
  }, [recordFaultEvidence])

  const openFsmSimulationExplain = useCallback((result: Record<string, unknown>): void => {
    recordFsmSimulationEvidence(result)
    setTab('explain')
  }, [recordFsmSimulationEvidence])

  const openCircuitSimulationExplain = useCallback((): void => {
    if (sim !== null) {
      setExplainEvidence({
        kind: 'circuit_simulation',
        evidence: { ...sim },
        label: `circuit simulation ${sim.input_hash.slice(0, 12)}…`,
      })
    }
    setTab('explain')
  }, [sim])

  const handleLoadHalfAdderExample = useCallback((): void => {
    commit(halfAdderExample())
    setPendingPin(null)
    setSelectedId(null)
    setStatusMsg('Loaded the half-adder example')
  }, [commit])

  const handleReplayVerificationCounterexample = useCallback((inputs: Record<string, '0' | '1' | 'X'>): void => {
    const nextInputs = { ...present.inputValues }
    for (const [name, value] of Object.entries(inputs)) {
      if (name in nextInputs) nextInputs[name] = value
    }
    commit({ ...present, inputValues: nextInputs })
    setPendingPin(null)
    setSelectedId(null)
    setStatusMsg('Replaying engine counterexample inputs in Circuit')
    setTab('circuit')
  }, [present, commit])

  const handleClear = useCallback((): void => {
    commit({ name: 'untitled', components: [], nets: [], inputValues: {}, nextAutoId: 1 })
    setStatusMsg('Cleared canvas')
  }, [commit])

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { setPendingPin(null); setSelectedId(null); setShowTt(false) }
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault(); if (event.shiftKey) redo(); else undo()
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault(); redo()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [undo, redo])

  const netValues = useMemo(() => computeNetValues(sim), [sim])
  const inputComponents = present.components.filter((c) => c.type === 'INPUT')
  const probeOutputs = useMemo(
    () => sim?.outputs ?? seqResult?.cycles[seqResult.cycles.length - 1]?.outputs ?? {},
    [sim, seqResult],
  )

  return (
    <div className="workspace">
      <header className="topbar">
        <h1>LogicForge</h1>
        <span className="subtitle">design · verify · visualize — every number from a deterministic engine</span>
        <span className={`engine-chip ${health === null ? 'engine-off' : 'engine-on'}`} role="status"
          aria-label={health === null ? 'Engine status: offline' : `Engine status: online, version ${health.engine_version}`}>
          {health === null ? 'engine offline' : `engine ${health.engine_version} · api v${health.api_version}`}
        </span>
      </header>

      {connError !== null && (
        <div className="banner banner-error" role="alert">{connError}</div>
      )}

      <nav className="tab-bar" role="tablist" aria-label="Workspace views">
        {(['circuit', '8086', 'verify', 'fsm', 'faults', 'explain', 'visuals'] as WorkspaceTab[]).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t}
            className={`tab-btn ${tab === t ? 'tab-active' : ''}`}
            onClick={() => { playWhoosh(); setTab(t) }}
            onMouseEnter={() => playHover()}>
            {TAB_LABELS[t]}
          </button>
        ))}
      </nav>

      <div className="toolbar" role="toolbar" aria-label="Circuit actions">
        {tab === 'circuit' && GATE_TYPES.map((type) => (
          <button key={type} type="button" onClick={() => handleAdd(type)}>+ {type}</button>
        ))}
        {tab === 'circuit' && <button type="button" onClick={() => handleAddPrimary('INPUT')}>+ Input</button>}
        {tab === 'circuit' && <button type="button" onClick={() => handleAddPrimary('OUTPUT')}>+ Output</button>}
        <span className="toolbar-sep" aria-hidden="true" />
        <button type="button" onClick={undo} disabled={history.current.past.length === 0}>Undo</button>
        <button type="button" onClick={redo} disabled={history.current.future.length === 0}>Redo</button>
        <span className="toolbar-sep" aria-hidden="true" />
        <button type="button" onClick={handleSave}>Save</button>
        <button type="button" onClick={() => { handleSaveVersion(); refreshVersions() }}>+ Version</button>
        <select
          aria-label="Restore a saved version"
          defaultValue=""
          onChange={(e) => { const i = Number(e.target.value); if (!Number.isNaN(i)) handleRestoreVersion(i); e.target.value = '' }}
        >
          <option value="">Versions…</option>
          {versionList.map((v, i) => (
            <option key={v.ts} value={i}>{v.name}</option>
          ))}
        </select>
        <button type="button" onClick={handleLoad}>Load</button>
        <button type="button" onClick={handleExport}>Export</button>
        <button type="button" onClick={handleExportReport}>Report</button>
        <label className="import-label">
          Import
          <input type="file" accept="application/json,.json" onChange={(event) => {
            const file = event.target.files?.[0]
            if (file !== undefined) handleImport(file); event.target.value = ''
          }} />
        </label>
        <button type="button" onClick={handleTruthTable}>Truth table</button>
        <button type="button" onClick={handleLoadHalfAdderExample}>Example</button>
        <button type="button" onClick={handleClear}>Clear</button>
      </div>

      {tab === 'circuit' && (
        <div className="main-grid">
          <section className="canvas-area" aria-label="Circuit canvas. Use arrow keys to move the selected component, Delete to remove it.">
            <Canvas state={present} netValues={netValues} outputs={probeOutputs}
              selectedId={selectedId} pendingPin={pendingPin}
              onSelect={setSelectedId} onPinClick={handlePinClick} onToggleInput={handleToggleInput}
              onMove={handleMove} onDragBegin={handleDragBegin} onDelete={handleDelete}
              onMoveByKeyboard={handleMoveByKeyboard} />
            {inputComponents.length === 0 && (
              <p className="canvas-hint">
                Add an Input, then gates, then wire their output pins (small circles) to inputs.
                Press Escape to cancel a wire.
              </p>
            )}
          </section>
          <aside className="side-panel" aria-label="Simulation status and validation">
            <ValidationPanel report={validation} sim={sim} seq={seqResult} />
            <section className="panel" aria-label="Primary outputs">
              <h2>Outputs</h2>
              {Object.keys(probeOutputs).length === 0 ? (
                <p className="muted">No OUTPUT components yet.</p>
              ) : (
                <ul className="probe-list">
                  {Object.entries(probeOutputs).map(([name, value]) => (
                    <li key={name}>
                      <span className="probe-name">{name}</span>
                      <span className={`probe-value value-${value}`} aria-label={`${name} is ${value}`}>{value}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="panel" aria-label="Inputs">
              <h2>Input values</h2>
              {inputComponents.length === 0 ? <p className="muted">No inputs yet.</p> : (
                <ul className="probe-list">
                  {inputComponents.map((c) => (
                    <li key={c.id}>
                      <span className="probe-name">{c.ioName}</span>
                      <span className={`probe-value value-${present.inputValues[c.ioName ?? ''] ?? 'X'}`}>
                        {present.inputValues[c.ioName ?? ''] ?? 'X'}
                      </span>
                      <button type="button" onClick={() => handleToggleInput(c.ioName ?? '')}
                        aria-label={`Toggle input ${c.ioName}`}>toggle</button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <p className="muted status-note">Selected: {selectedId ?? 'none'} · {statusMsg}</p>
          </aside>
        </div>
      )}

      {tab === 'circuit' && (
        <>
          <TracePanel trace={sim?.trace ?? []} eventCount={sim?.event_count ?? 0}
            scope={sim?.scope ?? ''} hash={sim?.input_hash ?? ''} onOpenExplain={openCircuitSimulationExplain} />
          <WaveformPanel result={seqResult} />
        </>
      )}

      {tab === '8086' && <Cpu8086Panel />}
      {tab === 'verify' && (
        <VerifyPanel circuitDoc={docJson}
          outputSignals={present.components.filter(c => c.type === 'OUTPUT').map(c => c.ioName ?? '')}
          onVerification={recordVerificationEvidence}
          onLoadHalfAdder={handleLoadHalfAdderExample}
          onReplayCounterexample={handleReplayVerificationCounterexample}
          onOpenExplain={openVerificationExplain} />
      )}
      {tab === 'explain' && (
        <ExplainPanel autoEvidence={explainEvidence} />
      )}

      {tab === 'fsm' && <FsmLab onVerification={recordVerificationEvidence} onSimulation={recordFsmSimulationEvidence} onOpenExplain={openVerificationExplain} onOpenSimulationExplain={openFsmSimulationExplain} />}
      {tab === 'faults' && <FaultLab circuitDoc={docJson} outputSignals={present.components.filter(c => c.type === 'OUTPUT').map(c => c.ioName ?? '')} onExperiment={recordFaultEvidence} onLoadHalfAdder={handleLoadHalfAdderExample} onOpenExplain={openFaultExplain} />}
      {tab === 'visuals' && <Visualizer sim={sim} seqResult={seqResult} tt={tt} health={health} />}

      <SparkyMascot currentTab={tab as WorkspaceTabName} onNavigate={(t) => setTab(t as WorkspaceTab)} />

      {showTt && <TruthTablePanel result={tt} error={ttError} onClose={() => setShowTt(false)} />}
    </div>
  )
}

