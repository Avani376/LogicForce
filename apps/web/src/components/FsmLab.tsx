/**
 * FSM Lab: state-graph visualizer + simulation + reachability.
 * Talks to /api/fsm/simulate and /api/fsm/reachable — the engines compute,
 * this panel renders. The graph is laid out from the FSM document itself.
 */

import { useCallback, useMemo, useState } from 'react'

interface FsmDoc {
  fsm_schema_version: number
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
  inputs: ['x'],
  outputs: ['z'],
  states: ['A', 'B', 'C'],
  initial: 'A',
  transitions: [
    { from: 'A', when: { x: '1' }, to: 'B', outputs: { z: '0' } },
    { from: 'A', when: { x: '0' }, to: 'A', outputs: { z: '0' } },
    { from: 'B', when: { x: '1' }, to: 'C', outputs: { z: '0' } },
    { from: 'B', when: { x: '0' }, to: 'B', outputs: { z: '0' } },
    { from: 'C', when: { x: '1' }, to: 'A', outputs: { z: '1' } },
    { from: 'C', when: { x: '0' }, to: 'C', outputs: { z: '1' } },
  ],
}

const EXAMPLE_SEQUENCE = [{ x: '1' }, { x: '1' }, { x: '1' }]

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
  const [simTransitionIndexes, setSimTransitionIndexes] = useState<Set<number> | null>(null)
  const [reachable, setReachable] = useState<string[] | null>(null)
  const [invariantText, setInvariantText] = useState('z')
  const [verifyResult, setVerifyResult] = useState<FsmVerificationResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  const parsed = useMemo(() => parseFsmDocument(fsmText), [fsmText])

  const clearSimulation = useCallback((): void => {
    setCycles(null)
    setFinalState(null)
    setSimTransitionIndexes(null)
  }, [])

  const handleFsmChange = useCallback((text: string): void => {
    setFsmText(text)
    clearSimulation()
    setReachable(null)
    setVerifyResult(null)
    setError(null)
  }, [clearSimulation])

  const handleSequenceChange = useCallback((text: string): void => {
    setSequenceText(text)
    clearSimulation()
    setError(null)
  }, [clearSimulation])

  const handleInvariantChange = useCallback((text: string): void => {
    setInvariantText(text)
    setVerifyResult(null)
    setError(null)
  }, [])

  const simulate = useCallback(async (sequenceOverride?: Record<string, string>[]): Promise<void> => {
    if (parsed.fsm === null) return
    setError(null)
    clearSimulation()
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
        setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        return
      }
      const nextCycles = body.cycles as FsmCycle[]
      setCycles(nextCycles)
      setFinalState(body.final_state as string)
      setSimTransitionIndexes(new Set(
        nextCycles.flatMap((cycle) => cycle.transition_index === null ? [] : [cycle.transition_index]),
      ))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [parsed.fsm, sequenceText, clearSimulation])

  const computeReachable = useCallback(async (): Promise<void> => {
    if (parsed.fsm === null) return
    setError(null)
    setReachable(null)
    try {
      const response = await fetch('/api/fsm/reachable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fsm: parsed.fsm }),
      })
      const body = await response.json()
      if (!response.ok) {
        setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        return
      }
      setReachable(body.reachable_states as string[])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [parsed.fsm])

  const verifyInvariant = useCallback(async (): Promise<void> => {
    if (parsed.fsm === null) return
    setError(null)
    setVerifyResult(null)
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
        setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
        return
      }
      const nextResult = body as FsmVerificationResult
      setVerifyResult(nextResult)
      onVerification(nextResult)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [parsed.fsm, invariantText, onVerification])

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
      <section className="panel" aria-label="FSM editor">
        <h2>FSM definition</h2>
        <p className="muted">
          Edit the JSON or use the example, then simulate an input sequence or compute
          the reachable states. The engines validate everything — this panel only draws.
        </p>
        <textarea
          className="asm-editor"
          rows={12}
          value={fsmText}
          onChange={(e) => handleFsmChange(e.target.value)}
          spellCheck={false}
          aria-label="FSM JSON"
        />
        <div className="verify-form">
          <input
            className="verify-input"
            value={sequenceText}
            onChange={(e) => handleSequenceChange(e.target.value)}
            aria-label="Input sequence JSON"
            placeholder='input sequence, e.g. [{"x":"1"},{"x":"1"}]'
          />
          <button type="button" onClick={() => void simulate()} disabled={parsed.fsm === null}>
            Simulate
          </button>
          <button type="button" onClick={() => void computeReachable()} disabled={parsed.fsm === null}>
            Reachable states
          </button>
          <input
            className="verify-input"
            value={invariantText}
            onChange={(e) => handleInvariantChange(e.target.value)}
            aria-label="FSM invariant expression over outputs"
            placeholder="invariant over outputs, e.g. z"
          />
          <button type="button" onClick={() => void verifyInvariant()} disabled={parsed.fsm === null || invariantText.trim() === ''}>
            Verify
          </button>
        </div>
        {parsed.problem !== null && <p className="banner-error">JSON problem: {parsed.problem}</p>}
        {error !== null && <p className="banner-error">{error}</p>}
        {cycles !== null && (
          <div className="counterexample">
            <p>
              <strong>{cycles.length} cycles</strong> · final state <strong>{finalState}</strong>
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
          </p>
        )}
        {verifyResult !== null && (
          <div className={`verify-result ${verifyResult.verdict === 'PASS' ? 'panel-ok' : 'panel-error'}`}>
            <span className="scope-chip">{verifyResult.scope}</span>
            <span className={`verdict-chip verdict-${verifyResult.verdict}`}>{verifyResult.verdict}</span>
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
