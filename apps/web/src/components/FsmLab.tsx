/**
 * FSM Lab: state-graph visualizer + simulation + reachability.
 * Talks to /api/fsm/simulate and /api/fsm/reachable — the engines compute,
 * this panel renders. The graph is laid out from the FSM document itself.
 */

import { useCallback, useMemo, useRef, useState } from 'react'

interface FsmDoc {
  fsm_schema_version: number
  name?: string
  inputs: string[]
  outputs: string[]
  states: string[]
  initial: string
  transitions: { from: string; when: Record<string, string>; to: string; outputs: Record<string, string> }[]
}

interface FsmCycle {
  cycle: number
  inputs: Record<string, string>
  state: string
  outputs: Record<string, string>
  matched: boolean
  transition_index: number | null
}

export interface FsmVerificationResult extends Record<string, unknown> {
  verdict: string
  scope: string
  explored_cases: number
  counterexample: Record<string, unknown> | null
}

interface FsmLabProps {
  onVerification: (result: FsmVerificationResult) => void
}

const EXAMPLE_FSM: FsmDoc = {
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

const EXAMPLE_SEQUENCE = [
  { ped_button: '0' },
  { ped_button: '1' },
  { ped_button: '0' },
  { ped_button: '0' },
  { ped_button: '0' },
  { ped_button: '1' },
  { ped_button: '0' },
  { ped_button: '0' },
]

const EXAMPLE_INVARIANT = '!(north_green & east_green)'

function whenLabel(when: Record<string, string>): string {
  return Object.entries(when).map(([k, v]) => `${k}=${v}`).join(' ')
}

function outputsLabel(outputs: Record<string, string>): string {
  return Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join(' ')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
}

function parseFsmDocument(text: string): { fsm: FsmDoc | null; problem: string | null } {
  try {
    const raw = JSON.parse(text) as unknown
    if (!isRecord(raw)) return { fsm: null, problem: 'FSM document must be a JSON object' }
    if (raw.fsm_schema_version !== 1) return { fsm: null, problem: 'FSM needs fsm_schema_version: 1' }
    if (!isStringArray(raw.inputs)) return { fsm: null, problem: 'FSM needs an "inputs" array of non-empty strings' }
    if (!isStringArray(raw.outputs)) return { fsm: null, problem: 'FSM needs an "outputs" array of non-empty strings' }
    if (!isStringArray(raw.states) || raw.states.length === 0) {
      return { fsm: null, problem: 'FSM needs a non-empty "states" array of non-empty strings' }
    }
    if (new Set(raw.states).size !== raw.states.length) return { fsm: null, problem: 'FSM state names must be unique' }
    if (typeof raw.initial !== 'string' || !raw.states.includes(raw.initial)) {
      return { fsm: null, problem: 'FSM "initial" must name a declared state' }
    }
    if (!Array.isArray(raw.transitions) || raw.transitions.length === 0) {
      return { fsm: null, problem: 'FSM needs a non-empty "transitions" array' }
    }
    for (const [index, transition] of raw.transitions.entries()) {
      if (!isRecord(transition)) return { fsm: null, problem: `Transition ${index} must be an object` }
      if (typeof transition.from !== 'string' || !raw.states.includes(transition.from)) {
        return { fsm: null, problem: `Transition ${index} needs a declared "from" state` }
      }
      if (typeof transition.to !== 'string' || !raw.states.includes(transition.to)) {
        return { fsm: null, problem: `Transition ${index} needs a declared "to" state` }
      }
      if (!isRecord(transition.when) || !isRecord(transition.outputs)) {
        return { fsm: null, problem: `Transition ${index} needs object "when" and "outputs" fields` }
      }
    }
    return { fsm: raw as unknown as FsmDoc, problem: null }
  } catch (cause) {
    return { fsm: null, problem: cause instanceof Error ? cause.message : String(cause) }
  }
}

export function FsmLab({ onVerification }: FsmLabProps): JSX.Element {
  const [fsmText, setFsmText] = useState(JSON.stringify(EXAMPLE_FSM, null, 2))
  const [sequenceText, setSequenceText] = useState(JSON.stringify(EXAMPLE_SEQUENCE))
  const [cycles, setCycles] = useState<FsmCycle[] | null>(null)
  const [finalState, setFinalState] = useState<string | null>(null)
  const [simulationScope, setSimulationScope] = useState<string | null>(null)
  const [simTransitionIndexes, setSimTransitionIndexes] = useState<Set<number> | null>(null)
  const [reachable, setReachable] = useState<string[] | null>(null)
  const [reachableScope, setReachableScope] = useState<string | null>(null)
  const [invariantText, setInvariantText] = useState(EXAMPLE_INVARIANT)
  const [verifyResult, setVerifyResult] = useState<FsmVerificationResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [simulating, setSimulating] = useState(false)
  const [checkingReachability, setCheckingReachability] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const requestVersion = useRef(0)

  const parsed = useMemo(() => parseFsmDocument(fsmText), [fsmText])

  const clearSimulation = useCallback((): void => {
    setCycles(null)
    setFinalState(null)
    setSimulationScope(null)
    setSimTransitionIndexes(null)
  }, [])

  const nextRequest = useCallback((): number => {
    requestVersion.current += 1
    setSimulating(false)
    setCheckingReachability(false)
    setVerifying(false)
    return requestVersion.current
  }, [])

  const clearResults = useCallback((): void => {
    nextRequest()
    clearSimulation()
    setReachable(null)
    setReachableScope(null)
    setVerifyResult(null)
    setError(null)
  }, [clearSimulation, nextRequest])

  const loadExample = useCallback((): void => {
    setFsmText(JSON.stringify(EXAMPLE_FSM, null, 2))
    setSequenceText(JSON.stringify(EXAMPLE_SEQUENCE, null, 2))
    setInvariantText(EXAMPLE_INVARIANT)
    clearResults()
  }, [clearResults])

  const reset = useCallback((): void => {
    clearResults()
  }, [clearResults])

  const handleFsmChange = useCallback((text: string): void => {
    setFsmText(text)
    clearResults()
  }, [clearResults])

  const handleSequenceChange = useCallback((text: string): void => {
    nextRequest()
    setSequenceText(text)
    clearSimulation()
    setError(null)
  }, [clearSimulation, nextRequest])

  const handleInvariantChange = useCallback((text: string): void => {
    nextRequest()
    setInvariantText(text)
    setVerifyResult(null)
    setError(null)
  }, [nextRequest])

  const simulate = useCallback(async (sequenceOverride?: Record<string, string>[]): Promise<void> => {
    if (parsed.fsm === null) return
    const requestId = nextRequest()
    setError(null)
    clearSimulation()
    setSimulating(true)
    try {
      const sequence =
        sequenceOverride ?? (JSON.parse(sequenceText) as Record<string, string>[])
      const response = await fetch('/api/fsm/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fsm: parsed.fsm, input_sequence: sequence }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) {
          setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        }
        return
      }
      if (requestId !== requestVersion.current) return
      const nextCycles = body.cycles as FsmCycle[]
      setCycles(nextCycles)
      setFinalState(body.final_state as string)
      setSimulationScope(typeof body.scope === 'string' ? body.scope : null)
      setSimTransitionIndexes(new Set(
        nextCycles.flatMap((cycle) => cycle.transition_index === null ? [] : [cycle.transition_index]),
      ))
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setSimulating(false)
    }
  }, [parsed.fsm, sequenceText, clearSimulation, nextRequest])

  const computeReachable = useCallback(async (): Promise<void> => {
    if (parsed.fsm === null) return
    const requestId = nextRequest()
    setError(null)
    setReachable(null)
    setReachableScope(null)
    setCheckingReachability(true)
    try {
      const response = await fetch('/api/fsm/reachable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fsm: parsed.fsm }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) {
          setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        }
        return
      }
      if (requestId !== requestVersion.current) return
      setReachable(body.reachable_states as string[])
      setReachableScope(typeof body.scope === 'string' ? body.scope : null)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setCheckingReachability(false)
    }
  }, [parsed.fsm, nextRequest])

  const verifyInvariant = useCallback(async (): Promise<void> => {
    if (parsed.fsm === null) return
    const requestId = nextRequest()
    setError(null)
    setVerifyResult(null)
    setVerifying(true)
    try {
      const response = await fetch('/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'fsm_invariant',
          model: parsed.fsm,
          property: {
            property_schema_version: 1,
            id: 'P-ui',
            kind: 'fsm_invariant',
            statement: 'workspace invariant',
            expression: invariantText.trim(),
          },
        }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (requestId === requestVersion.current) {
          setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        }
        return
      }
      const nextResult = body as FsmVerificationResult
      if (requestId !== requestVersion.current) return
      setVerifyResult(nextResult)
      onVerification(nextResult)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setVerifying(false)
    }
  }, [parsed.fsm, invariantText, onVerification, nextRequest])

  const graph = useMemo(() => {
    if (parsed.fsm === null) return null
    const { states, initial, transitions } = parsed.fsm
    const nodeR = states.length > 24 ? 20 : 26
    const R = Math.max(150, states.length * 11)
    const W = Math.max(620, Math.ceil((R + nodeR + 78) * 2))
    const H = Math.max(380, Math.ceil((R + nodeR + 78) * 2))
    const cx = W / 2
    const cy = H / 2
    const angleOf = (state: string): number => {
      const idx = Math.max(0, states.indexOf(state))
      return -Math.PI / 2 + (2 * Math.PI * idx) / Math.max(1, states.length)
    }
    const pos = new Map(states.map((st) => {
      const a = angleOf(st)
      return [st, { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) }] as const
    }))
    const parallelGroups = new Map<string, number[]>()
    transitions.forEach((transition, index) => {
      const key = `${transition.from}\u0000${transition.to}`
      const group = parallelGroups.get(key) ?? []
      group.push(index)
      parallelGroups.set(key, group)
    })
    const edges = transitions.map((t, i) => {
      const from = pos.get(t.from) ?? { x: cx, y: cy }
      const to = pos.get(t.to) ?? { x: cx, y: cy }
      const group = parallelGroups.get(`${t.from}\u0000${t.to}`) ?? [i]
      const parallelOffset = group.indexOf(i) - (group.length - 1) / 2
      const traversed = simTransitionIndexes?.has(i) ?? false
      if (t.from === t.to) {
        const a = angleOf(t.from)
        const tangentX = -Math.sin(a)
        const tangentY = Math.cos(a)
        const distance = R + nodeR + 22 + Math.abs(parallelOffset) * 12
        const ox = cx + distance * Math.cos(a) + tangentX * parallelOffset * 42
        const oy = cy + distance * Math.sin(a) + tangentY * parallelOffset * 42
        const loopRadius = 17 + Math.abs(parallelOffset) * 4
        return {
          key: `loop${i}`,
          path: `M ${ox - 12} ${oy - 12} A ${loopRadius} ${loopRadius} 0 1 1 ${ox + 12} ${oy - 12}`,
          labelX: ox,
          labelY: oy,
          label: whenLabel(t.when),
          traversed,
        }
      }
      const mx = (from.x + to.x) / 2
      const my = (from.y + to.y) / 2
      const dx = to.x - from.x
      const dy = to.y - from.y
      const len = Math.hypot(dx, dy) || 1
      const ux = dx / len
      const uy = dy / len
      const x1 = from.x + ux * nodeR
      const y1 = from.y + uy * nodeR
      const x2 = to.x - ux * nodeR
      const y2 = to.y - uy * nodeR
      const bend = 34 + parallelOffset * 40
      const cxp = mx - uy * bend
      const cyp = my + ux * bend
      return {
        key: `e${i}`,
        path: `M ${x1} ${y1} Q ${cxp} ${cyp} ${x2} ${y2}`,
        labelX: (cxp + mx) / 2,
        labelY: (cyp + my) / 2,
        label: whenLabel(t.when),
        traversed,
      }
    })
    return { W, H, nodeR, pos, edges, initial, states }
  }, [parsed.fsm, simTransitionIndexes])

  return (
    <div className="workspace" aria-label="FSM lab">
      <section className="feature-guide engineering-guide-wide" aria-labelledby="fsm-guide-title">
        <h2 id="fsm-guide-title">FSM — State Machines</h2>
        <p>
          Model a system that changes state in response to inputs, then inspect the paths
          the deterministic engine can take. It is useful for controllers, protocols, and
          any design whose output depends on history.
        </p>
        <dl className="feature-guide-grid">
          <div><dt>Why use it?</dt><dd>See a state machine&apos;s paths before a missing transition becomes a bug.</dd></div>
          <div><dt>When?</dt><dd>When behavior depends on the current mode, phase, or previous event.</dd></div>
          <div><dt>Input</dt><dd>FSM JSON, an input sequence, and optionally an output invariant.</dd></div>
          <div><dt>Result</dt><dd>A simulated trace, reachable states, or a checked invariant with a replayable counterexample.</dd></div>
        </dl>
        <ol className="guided-steps">
          <li>Load the traffic-light example.</li>
          <li>Simulate the pedestrian-button sequence and inspect the graph.</li>
          <li>Check reachability and verify that both directions are never green together.</li>
        </ol>
        <p className="term-note">
          <strong title="Reachability is the set of states the machine can enter from its initial state.">Reachability ⓘ</strong>
          : the states the machine can ever enter. <strong title="A counterexample is an engine-generated input sequence that demonstrates a failed invariant.">Counterexample ⓘ</strong>
          : the input sequence that demonstrates a failed invariant.
        </p>
      </section>

      <section className="panel" aria-label="FSM editor">
        <h2>1. Define or load a state machine</h2>
        <p className="muted">
          Start with the traffic-light exercise, then edit the JSON when you are ready.
          The engine validates the model before it simulates, checks reachability, or verifies a property.
        </p>
        <div className="verify-form guided-actions">
          <button type="button" onClick={loadExample}>Load Example</button>
          <button type="button" onClick={reset} title="Clear results and keep the current FSM inputs">Reset</button>
        </div>
        <label className="field-label" htmlFor="fsm-document">FSM JSON</label>
        <textarea
          id="fsm-document"
          className="asm-editor"
          rows={12}
          value={fsmText}
          onChange={(e) => handleFsmChange(e.target.value)}
          spellCheck={false}
          aria-label="FSM JSON"
        />
        <label className="field-label" htmlFor="fsm-sequence">2. Provide input steps</label>
        <div className="verify-form">
          <input
            id="fsm-sequence"
            className="verify-input"
            value={sequenceText}
            onChange={(e) => handleSequenceChange(e.target.value)}
            aria-label="Input sequence JSON"
            placeholder='e.g. [{"ped_button":"0"},{"ped_button":"1"}]'
          />
          <button type="button" onClick={() => void simulate()} disabled={parsed.fsm === null || simulating}>
            {simulating ? 'Simulating…' : 'Simulate'}
          </button>
          <button type="button" onClick={() => void computeReachable()} disabled={parsed.fsm === null || checkingReachability}>
            {checkingReachability ? 'Checking reachability…' : 'Reachable states'}
          </button>
        </div>
        <label className="field-label" htmlFor="fsm-invariant">3. Check an output invariant</label>
        <div className="verify-form">
          <input
            id="fsm-invariant"
            className="verify-input"
            value={invariantText}
            onChange={(e) => handleInvariantChange(e.target.value)}
            aria-label="FSM invariant expression over outputs"
            placeholder="e.g. !(north_green & east_green)"
          />
          <button type="button" onClick={() => void verifyInvariant()} disabled={parsed.fsm === null || invariantText.trim() === '' || verifying}>
            {verifying ? 'Checking…' : 'Check invariant'}
          </button>
        </div>
        <p className="term-note">
          <strong title="An invariant is an output rule that should hold for every reachable firing.">Invariant ⓘ</strong>
          : an output rule that should hold for every reachable firing.
        </p>
        {parsed.problem !== null && <p className="banner-error" role="alert">JSON problem: {parsed.problem}</p>}
        {error !== null && <p className="banner-error" role="alert">FSM error: {error}</p>}
        <section className="workflow-status" aria-live="polite" aria-label="FSM status">
          {simulating && <p role="status">Simulating the supplied input sequence with the FSM engine…</p>}
          {!simulating && cycles === null && <p>No simulation yet. Load the example, then simulate its input sequence.</p>}
          {checkingReachability && <p role="status">Checking every state the engine can reach…</p>}
          {verifying && <p role="status">Checking the invariant over reachable firings…</p>}
        </section>
        {cycles !== null && (
          <div className="counterexample">
            <p>
              <strong>{cycles.length} cycles</strong> · final state <strong>{finalState}</strong>
              {simulationScope !== null && <> · {simulationScope}</>}
            </p>
            <table className="trace-table">
              <thead>
                <tr><th>cycle</th><th>state</th><th>outputs</th></tr>
              </thead>
              <tbody>
                {cycles.map((c) => (
                  <tr key={c.cycle}>
                    <td>{c.cycle}</td>
                    <td>{c.state}</td>
                    <td>{outputsLabel(c.outputs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {reachable !== null && (
          <p className="muted">
            Reachable from <strong>{parsed.fsm?.initial}</strong>: {reachable.join(', ')} —
            unreachable states are dimmed in the graph.
            {reachableScope !== null && <> Scope: {reachableScope}.</>}
          </p>
        )}
        {verifyResult !== null && (
          <div className={`verify-result ${verifyResult.verdict === 'PASS' ? 'panel-ok' : 'panel-error'}`} aria-live="polite">
            <p className="result-summary">
              <span className={`verdict-chip verdict-${verifyResult.verdict}`}>{verifyResult.verdict}</span>
              {verifyResult.verdict === 'PASS'
                ? ' The invariant held across the reported reachable scope.'
                : ' The engine found a sequence that violates the invariant.'}
            </p>
            <span className="scope-chip">{verifyResult.scope}</span>
            <span className="muted">{verifyResult.explored_cases} case(s) explored</span>
            {verifyResult.counterexample !== null && (
              <div>
                <h3>Counterexample</h3>
                <pre className="counterexample">{JSON.stringify(verifyResult.counterexample, null, 2)}</pre>
                {(() => {
                  const sequence = verifyResult.counterexample.inputs_sequence
                  if (!Array.isArray(sequence)) return null
                  return (
                    <button
                      type="button"
                      className="sparky-cta"
                      aria-label="Replay FSM verification counterexample"
                      onClick={() => {
                        handleSequenceChange(JSON.stringify(sequence))
                        void simulate(sequence as Record<string, string>[])
                      }}
                    >
                      Replay counterexample ▶
                    </button>
                  )
                })()}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="panel" aria-label="State graph">
        <h2>State graph</h2>
        {graph === null ? (
          <p className="muted">Fix the JSON above to see the state graph.</p>
        ) : (
          <div className="waveform-scroll">
            <svg width={graph.W} height={graph.H} className="fsm-svg" role="img" aria-label="FSM state graph">
              <defs>
                <marker id="fsm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="#8a97ff" />
                </marker>
              </defs>
              {graph.edges.map((edge) => (
                <g key={edge.key}>
                  <path
                    d={edge.path}
                    fill="none"
                    data-transition-index={edge.key.replace(/\D/g, '')}
                    aria-label={`Transition ${edge.key.replace(/\D/g, '')}: ${edge.label}`}
                    stroke={edge.traversed ? '#34c98e' : '#8a97ff'}
                    strokeWidth={edge.traversed ? 2.8 : 1.8}
                    markerEnd="url(#fsm-arrow)"
                  />
                  <text x={edge.labelX} y={edge.labelY - 4} className="fsm-edge-label">{edge.label}</text>
                </g>
              ))}
              {graph.states.map((st) => {
                const p = graph.pos.get(st) ?? { x: 0, y: 0 }
                const dimmed = reachable !== null && !reachable.includes(st)
                return (
                  <g key={st} opacity={dimmed ? 0.35 : 1}>
                    {st === graph.initial && (
                      <path
                        d={`M ${p.x - 52} ${p.y - 34} L ${p.x - 10} ${p.y - 8}`}
                        stroke="#ffd166" strokeWidth={2} markerEnd="url(#fsm-arrow)"
                      />
                    )}
                    <circle
                      cx={p.x} cy={p.y} r={graph.nodeR}
                      fill={st === graph.initial ? '#2a3a6e' : '#1c2150'}
                      stroke={st === graph.initial ? '#ffd166' : '#5b6ee1'}
                      strokeWidth={st === graph.initial ? 2.5 : 1.6}
                    />
                    {st === graph.initial && (
                      <circle cx={p.x} cy={p.y} r={graph.nodeR - 5} fill="none" stroke="#ffd166" strokeWidth={1} />
                    )}
                    <text x={p.x} y={p.y + 5} textAnchor="middle" className="fsm-state-label">{st}</text>
                  </g>
                )
              })}
            </svg>
          </div>
        )}
        <p className="muted">
          Yellow ring marks the initial state; arrows carry their input conditions; the
          reachable check dims states no input sequence can reach.
        </p>
      </section>
    </div>
  )
}
