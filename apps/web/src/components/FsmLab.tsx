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

export interface FsmSimulationResult extends Record<string, unknown> {
  scope: string
  input_hash: string
  cycles: FsmCycle[]
  final_state: string
  unmatched_count: number
}

export interface FsmVerificationResult extends Record<string, unknown> {
  verdict: string
  scope: string
  explored_cases: number
  counterexample: Record<string, unknown> | null
}

interface FsmLabProps {
  onVerification: (result: FsmVerificationResult) => void
  onSimulation: (result: FsmSimulationResult) => void
  onOpenExplain: (result: FsmVerificationResult) => void
  onOpenSimulationExplain: (result: FsmSimulationResult) => void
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
  const label = Object.entries(when).map(([k, v]) => `${k}=${v}`).join(' ')
  return label || 'always'
}

function outputsLabel(outputs: Record<string, string>): string {
  const label = Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join(' ')
  return label || 'no output values'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
}

function overlapConditions(left: Record<string, string>, right: Record<string, string>): boolean {
  return Object.entries(left).every(([signal, value]) => right[signal] === undefined || right[signal] === value)
}

function validateFsmDocument(raw: unknown): { fsm: FsmDoc | null; problem: string | null } {
  if (!isRecord(raw)) return { fsm: null, problem: 'FSM document must be an object' }
  if (raw.fsm_schema_version !== 1) return { fsm: null, problem: 'FSM needs fsm_schema_version: 1' }
  if (!isStringArray(raw.inputs) || new Set(raw.inputs).size !== raw.inputs.length) {
    return { fsm: null, problem: 'Input signal names must be non-empty and unique' }
  }
  if (!isStringArray(raw.outputs) || new Set(raw.outputs).size !== raw.outputs.length) {
    return { fsm: null, problem: 'Output signal names must be non-empty and unique' }
  }
  if (!isStringArray(raw.states) || raw.states.length === 0 || new Set(raw.states).size !== raw.states.length) {
    return { fsm: null, problem: 'State names must be non-empty, unique, and include at least one state' }
  }
  if (typeof raw.initial !== 'string' || !raw.states.includes(raw.initial)) {
    return { fsm: null, problem: 'Choose one declared state as the initial state' }
  }
  if (!Array.isArray(raw.transitions) || raw.transitions.length === 0) {
    return { fsm: null, problem: 'Add at least one transition before running the machine' }
  }
  const transitions: FsmDoc['transitions'] = []
  for (const [index, candidate] of raw.transitions.entries()) {
    if (!isRecord(candidate) || typeof candidate.from !== 'string' || typeof candidate.to !== 'string') {
      return { fsm: null, problem: `Transition ${index + 1} needs a source and destination state` }
    }
    if (!raw.states.includes(candidate.from) || !raw.states.includes(candidate.to)) {
      return { fsm: null, problem: `Transition ${index + 1} references a state that no longer exists` }
    }
    if (!isRecord(candidate.when) || !isRecord(candidate.outputs)) {
      return { fsm: null, problem: `Transition ${index + 1} needs input conditions and output values` }
    }
    for (const [signal, value] of Object.entries(candidate.when)) {
      if (!raw.inputs.includes(signal) || (value !== '0' && value !== '1')) {
        return { fsm: null, problem: `Transition ${index + 1} has an invalid input condition` }
      }
    }
    for (const [signal, value] of Object.entries(candidate.outputs)) {
      if (!raw.outputs.includes(signal) || (value !== '0' && value !== '1')) {
        return { fsm: null, problem: `Transition ${index + 1} has an invalid output value` }
      }
    }
    transitions.push({
      from: candidate.from,
      to: candidate.to,
      when: candidate.when as Record<string, string>,
      outputs: candidate.outputs as Record<string, string>,
    })
  }
  for (let index = 0; index < transitions.length; index += 1) {
    for (let other = index + 1; other < transitions.length; other += 1) {
      if (transitions[index].from === transitions[other].from
        && overlapConditions(transitions[index].when, transitions[other].when)) {
        return { fsm: null, problem: `Transitions ${index + 1} and ${other + 1} overlap from ${transitions[index].from}. Give them distinct input conditions.` }
      }
    }
  }
  for (const state of raw.states) {
    const outgoing = transitions.filter((transition) => transition.from === state)
    if (outgoing.length === 0) {
      return { fsm: null, problem: `State "${state}" has no outgoing transition. Add one before running the machine.` }
    }
    // Keep this local completeness check bounded for wide teaching examples.
    const inputNames = raw.inputs as string[]
    if (inputNames.length <= 6) {
      const total = 1 << inputNames.length
      for (let index = 0; index < total; index += 1) {
        const vector = Object.fromEntries(inputNames.map((signal, signalIndex) => [
          signal,
          ((index >> (inputNames.length - 1 - signalIndex)) & 1) === 1 ? '1' : '0',
        ])) as Record<string, string>
        if (!outgoing.some((transition) => Object.entries(transition.when).every(([signal, value]) => vector[signal] === value))) {
          const inputText = Object.entries(vector).map(([signal, value]) => `${signal}=${value}`).join(', ')
          return { fsm: null, problem: `State "${state}" has no transition for ${inputText || 'the default input'}. Add a matching transition.` }
        }
      }
    }
  }
  return {
    fsm: {
      fsm_schema_version: 1,
      name: typeof raw.name === 'string' ? raw.name : undefined,
      inputs: [...raw.inputs],
      outputs: [...raw.outputs],
      states: [...raw.states],
      initial: raw.initial,
      transitions,
    },
    problem: null,
  }
}

function parseFsmDocument(text: string): { fsm: FsmDoc | null; problem: string | null } {
  try {
    return validateFsmDocument(JSON.parse(text) as unknown)
  } catch (cause) {
    return { fsm: null, problem: cause instanceof Error ? cause.message : String(cause) }
  }
}

function cloneFsm(fsm: FsmDoc): FsmDoc {
  return JSON.parse(JSON.stringify(fsm)) as FsmDoc
}

function cloneSequence(sequence: Record<string, string>[]): Record<string, string>[] {
  return sequence.map((step) => ({ ...step }))
}

export function FsmLab({ onVerification, onSimulation, onOpenExplain, onOpenSimulationExplain }: FsmLabProps): JSX.Element {
  const [fsm, setFsm] = useState<FsmDoc>(() => cloneFsm(EXAMPLE_FSM))
  const [inputSequence, setInputSequence] = useState<Record<string, string>[]>(() => cloneSequence(EXAMPLE_SEQUENCE))
  const [advancedFsmText, setAdvancedFsmText] = useState(JSON.stringify(EXAMPLE_FSM, null, 2))
  const [advancedSequenceText, setAdvancedSequenceText] = useState(JSON.stringify(EXAMPLE_SEQUENCE, null, 2))
  const [newState, setNewState] = useState('')
  const [newInput, setNewInput] = useState('')
  const [newOutput, setNewOutput] = useState('')
  const [builderError, setBuilderError] = useState<string | null>(null)
  const [invariantLeft, setInvariantLeft] = useState(EXAMPLE_FSM.outputs[0])
  const [invariantRight, setInvariantRight] = useState(EXAMPLE_FSM.outputs[1])
  const [cycles, setCycles] = useState<FsmCycle[] | null>(null)
  const [finalState, setFinalState] = useState<string | null>(null)
  const [simulationScope, setSimulationScope] = useState<string | null>(null)
  const [simTransitionIndexes, setSimTransitionIndexes] = useState<Set<number> | null>(null)
  const [simulationResult, setSimulationResult] = useState<FsmSimulationResult | null>(null)
  const [reachable, setReachable] = useState<string[] | null>(null)
  const [reachableScope, setReachableScope] = useState<string | null>(null)
  const [invariantText, setInvariantText] = useState(EXAMPLE_INVARIANT)
  const [verifyResult, setVerifyResult] = useState<FsmVerificationResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [simulating, setSimulating] = useState(false)
  const [checkingReachability, setCheckingReachability] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const requestVersion = useRef(0)

  const parsed = useMemo(() => validateFsmDocument(fsm), [fsm])

  const clearSimulation = useCallback((): void => {
    setCycles(null)
    setFinalState(null)
    setSimulationScope(null)
    setSimTransitionIndexes(null)
    setSimulationResult(null)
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
    setFsm(cloneFsm(EXAMPLE_FSM))
    setInputSequence(cloneSequence(EXAMPLE_SEQUENCE))
    setAdvancedFsmText(JSON.stringify(EXAMPLE_FSM, null, 2))
    setAdvancedSequenceText(JSON.stringify(EXAMPLE_SEQUENCE, null, 2))
    setInvariantText(EXAMPLE_INVARIANT)
    setInvariantLeft(EXAMPLE_FSM.outputs[0])
    setInvariantRight(EXAMPLE_FSM.outputs[1])
    setBuilderError(null)
    clearResults()
  }, [clearResults])

  const reset = useCallback((): void => {
    setFsm(cloneFsm(EXAMPLE_FSM))
    setInputSequence(cloneSequence(EXAMPLE_SEQUENCE))
    setInvariantText(EXAMPLE_INVARIANT)
    setInvariantLeft(EXAMPLE_FSM.outputs[0])
    setInvariantRight(EXAMPLE_FSM.outputs[1])
    setBuilderError(null)
    clearResults()
  }, [clearResults])

  const updateFsm = useCallback((change: (draft: FsmDoc) => void): void => {
    const next = cloneFsm(fsm)
    change(next)
    setFsm(next)
    setBuilderError(null)
    clearResults()
  }, [clearResults, fsm])

  const updateSequence = useCallback((next: Record<string, string>[]): void => {
    nextRequest()
    setInputSequence(next)
    clearSimulation()
    setError(null)
  }, [clearSimulation, nextRequest])

  const addState = useCallback((): void => {
    const name = newState.trim()
    if (!name) {
      setBuilderError('Enter a name for the new state.')
      return
    }
    if (fsm.states.includes(name)) {
      setBuilderError(`A state named "${name}" already exists.`)
      return
    }
    updateFsm((draft) => { draft.states.push(name) })
    setNewState('')
  }, [fsm.states, newState, updateFsm])

  const renameState = useCallback((oldName: string, nextName: string): void => {
    const name = nextName.trim()
    if (!name || (name !== oldName && fsm.states.includes(name))) {
      setBuilderError(name ? `A state named "${name}" already exists.` : 'State names cannot be empty.')
      return
    }
    if (name === oldName) return
    updateFsm((draft) => {
      draft.states = draft.states.map((state) => state === oldName ? name : state)
      if (draft.initial === oldName) draft.initial = name
      draft.transitions = draft.transitions.map((transition) => ({
        ...transition,
        from: transition.from === oldName ? name : transition.from,
        to: transition.to === oldName ? name : transition.to,
      }))
    })
  }, [fsm.states, updateFsm])

  const removeState = useCallback((state: string): void => {
    if (fsm.states.length === 1) {
      setBuilderError('An FSM needs at least one state.')
      return
    }
    updateFsm((draft) => {
      draft.states = draft.states.filter((item) => item !== state)
      draft.transitions = draft.transitions.filter((transition) => transition.from !== state && transition.to !== state)
      if (draft.initial === state) draft.initial = draft.states[0]
    })
  }, [fsm.states.length, updateFsm])

  const addSignal = useCallback((kind: 'input' | 'output'): void => {
    const value = (kind === 'input' ? newInput : newOutput).trim()
    const existing = kind === 'input' ? fsm.inputs : fsm.outputs
    if (!value || existing.includes(value)) {
      setBuilderError(value ? `${kind === 'input' ? 'Input' : 'Output'} names must be unique.` : `Enter an ${kind} name.`)
      return
    }
    updateFsm((draft) => {
      if (kind === 'input') draft.inputs.push(value)
      else draft.outputs.push(value)
    })
    if (kind === 'input') setNewInput('')
    else setNewOutput('')
  }, [fsm.inputs, fsm.outputs, newInput, newOutput, updateFsm])

  const removeSignal = useCallback((kind: 'input' | 'output', signal: string): void => {
    updateFsm((draft) => {
      if (kind === 'input') {
        draft.inputs = draft.inputs.filter((item) => item !== signal)
        draft.transitions = draft.transitions.map((transition) => {
          const { [signal]: _removed, ...when } = transition.when
          return { ...transition, when }
        })
      } else {
        draft.outputs = draft.outputs.filter((item) => item !== signal)
        draft.transitions = draft.transitions.map((transition) => {
          const { [signal]: _removed, ...outputs } = transition.outputs
          return { ...transition, outputs }
        })
      }
    })
    setInputSequence((current) => current.map((step) => {
      const { [signal]: _removed, ...rest } = step
      return rest
    }))
    if (kind === 'output') {
      const remaining = fsm.outputs.filter((item) => item !== signal)
      if (signal === invariantLeft) setInvariantLeft(remaining[0] ?? '')
      if (signal === invariantRight) setInvariantRight(remaining[1] ?? remaining[0] ?? '')
    }
  }, [fsm.outputs, invariantLeft, invariantRight, updateFsm])

  const addTransition = useCallback((): void => {
    if (fsm.states.length === 0) {
      setBuilderError('Add a state before adding a transition.')
      return
    }
    updateFsm((draft) => {
      draft.transitions.push({ from: draft.initial, to: draft.initial, when: {}, outputs: {} })
    })
  }, [fsm.states.length, updateFsm])

  const updateTransition = useCallback((index: number, change: (transition: FsmDoc['transitions'][number]) => void): void => {
    updateFsm((draft) => {
      const transition = draft.transitions[index]
      if (transition) change(transition)
    })
  }, [updateFsm])

  const setTransitionValue = useCallback((index: number, field: 'when' | 'outputs', signal: string, value: string): void => {
    updateTransition(index, (transition) => {
      if (value === '') delete transition[field][signal]
      else transition[field][signal] = value
    })
  }, [updateTransition])

  const importAdvancedFsm = useCallback((): void => {
    const imported = parseFsmDocument(advancedFsmText)
    if (imported.fsm === null) {
      setBuilderError(imported.problem)
      return
    }
    setFsm(imported.fsm)
    setBuilderError(null)
    clearResults()
  }, [advancedFsmText, clearResults])

  const importAdvancedSequence = useCallback((): void => {
    try {
      const candidate = JSON.parse(advancedSequenceText) as unknown
      if (!Array.isArray(candidate) || !candidate.every(isRecord)) throw new Error('Sequence must be an array of input objects.')
      const sequence = candidate.map((step, index) => {
        const result: Record<string, string> = {}
        for (const [signal, value] of Object.entries(step)) {
          if (!fsm.inputs.includes(signal) || (value !== '0' && value !== '1')) {
            throw new Error(`Step ${index + 1} must use declared input names with values 0 or 1.`)
          }
          result[signal] = value
        }
        return result
      })
      updateSequence(sequence)
      setBuilderError(null)
    } catch (cause) {
      setBuilderError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [advancedSequenceText, fsm.inputs, updateSequence])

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
      const sequence = sequenceOverride ?? inputSequence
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
      const nextSimulation: FsmSimulationResult = {
        ...(body as Record<string, unknown>),
        cycles: nextCycles,
        final_state: String(body.final_state ?? ''),
        scope: typeof body.scope === 'string' ? body.scope : 'unknown',
        input_hash: typeof body.input_hash === 'string' ? body.input_hash : '',
        unmatched_count: typeof body.unmatched_count === 'number' ? body.unmatched_count : 0,
      }
      setCycles(nextCycles)
      setFinalState(nextSimulation.final_state)
      setSimulationScope(nextSimulation.scope)
      setSimTransitionIndexes(new Set(
        nextCycles.flatMap((cycle) => cycle.transition_index === null ? [] : [cycle.transition_index]),
      ))
      setSimulationResult(nextSimulation)
      onSimulation(nextSimulation)
    } catch (cause) {
      if (requestId !== requestVersion.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setSimulating(false)
    }
  }, [parsed.fsm, inputSequence, clearSimulation, nextRequest, onSimulation])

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
          <div><dt>Input</dt><dd>States, signals, transitions, input steps, and optionally an output invariant.</dd></div>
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
        <h2>1. Build a state machine</h2>
        <p className="muted">
          Start with the traffic-light exercise, then describe its states, signals, and transitions with the controls below.
          The engine validates the model before it simulates, checks reachability, or verifies a property.
        </p>
        <div className="verify-form guided-actions">
          <button type="button" onClick={loadExample}>Load Example</button>
          <button type="button" onClick={reset} title="Restore the traffic-light example">Reset</button>
        </div>

        <label className="field-label" htmlFor="fsm-name">Machine name (optional)</label>
        <input
          id="fsm-name"
          className="verify-input"
          value={fsm.name ?? ''}
          onChange={(event) => updateFsm((draft) => { draft.name = event.target.value || undefined })}
          placeholder="e.g. traffic_light"
        />

        <h3>States</h3>
        <p className="muted">A state is the current mode of the machine. Choose the state where execution begins.</p>
        <div className="verify-form">
          <input
            className="verify-input"
            value={newState}
            onChange={(event) => setNewState(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addState() } }}
            placeholder="New state, e.g. idle"
            aria-label="New state name"
          />
          <button type="button" onClick={addState}>Add state</button>
          <label htmlFor="fsm-initial">Initial state</label>
          <select
            id="fsm-initial"
            value={fsm.initial}
            onChange={(event) => updateFsm((draft) => { draft.initial = event.target.value })}
          >
            {fsm.states.map((state) => <option key={state} value={state}>{state}</option>)}
          </select>
        </div>
        <div className="issue-list" aria-label="FSM states">
          {fsm.states.map((state) => (
            <div className="issue-row" key={state}>
              <input
                className="verify-input"
                defaultValue={state}
                onBlur={(event) => renameState(state, event.target.value)}
                aria-label={`Rename state ${state}`}
              />
              {state === fsm.initial && <span className="scope-chip">initial</span>}
              <button type="button" onClick={() => removeState(state)} aria-label={`Remove state ${state}`}>Remove</button>
            </div>
          ))}
        </div>

        <h3>Signals</h3>
        <p className="muted">Inputs are values supplied at each cycle. Outputs are values produced by a transition.</p>
        <div className="verify-form">
          <input
            className="verify-input"
            value={newInput}
            onChange={(event) => setNewInput(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addSignal('input') } }}
            placeholder="New input, e.g. button"
            aria-label="New input signal"
          />
          <button type="button" onClick={() => addSignal('input')}>Add input</button>
          <input
            className="verify-input"
            value={newOutput}
            onChange={(event) => setNewOutput(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addSignal('output') } }}
            placeholder="New output, e.g. lamp"
            aria-label="New output signal"
          />
          <button type="button" onClick={() => addSignal('output')}>Add output</button>
        </div>
        <div className="verify-form" aria-label="Input and output signals">
          <span className="muted">Inputs:</span>
          {fsm.inputs.length === 0 && <span className="muted">none</span>}
          {fsm.inputs.map((signal) => (
            <button key={`input-${signal}`} type="button" className="scope-chip" onClick={() => removeSignal('input', signal)} title="Remove input">
              {signal} ×
            </button>
          ))}
          <span className="muted">Outputs:</span>
          {fsm.outputs.length === 0 && <span className="muted">none</span>}
          {fsm.outputs.map((signal) => (
            <button key={`output-${signal}`} type="button" className="scope-chip" onClick={() => removeSignal('output', signal)} title="Remove output">
              {signal} ×
            </button>
          ))}
        </div>

        <h3>Transitions</h3>
        <p className="muted">Each transition says where to go when its input conditions match. “Any” leaves a signal unconstrained.</p>
        <div className="guided-actions">
          <button type="button" onClick={addTransition}>Add transition</button>
        </div>
        <div className="issue-list" aria-label="FSM transitions">
          {fsm.transitions.map((transition, index) => (
            <div className="issue-row" key={`${transition.from}-${transition.to}-${index}`}>
              <label>
                From
                <select value={transition.from} onChange={(event) => updateTransition(index, (draft) => { draft.from = event.target.value })}>
                  {fsm.states.map((state) => <option key={state} value={state}>{state}</option>)}
                </select>
              </label>
              <label>
                To
                <select value={transition.to} onChange={(event) => updateTransition(index, (draft) => { draft.to = event.target.value })}>
                  {fsm.states.map((state) => <option key={state} value={state}>{state}</option>)}
                </select>
              </label>
              {fsm.inputs.map((signal) => (
                <label key={`${index}-when-${signal}`}>
                  {signal}
                  <select value={transition.when[signal] ?? ''} onChange={(event) => setTransitionValue(index, 'when', signal, event.target.value)}>
                    <option value="">Any</option><option value="0">0</option><option value="1">1</option>
                  </select>
                </label>
              ))}
              {fsm.outputs.map((signal) => (
                <label key={`${index}-output-${signal}`}>
                  {signal} output
                  <select value={transition.outputs[signal] ?? ''} onChange={(event) => setTransitionValue(index, 'outputs', signal, event.target.value)}>
                    <option value="">Not set</option><option value="0">0</option><option value="1">1</option>
                  </select>
                </label>
              ))}
              <button type="button" onClick={() => updateFsm((draft) => { draft.transitions.splice(index, 1) })} aria-label={`Delete transition ${index + 1}`}>Delete</button>
            </div>
          ))}
        </div>

        <h3>2. Provide input steps</h3>
        <p className="muted">One row is one simulation cycle. Select 0 or 1 for every input used by a transition; “not set” will not match a transition that requires that input.</p>
        <div className="verify-form">
          <button type="button" onClick={() => updateSequence([...inputSequence, {}])}>Add input step</button>
          <button type="button" onClick={() => void simulate()} disabled={parsed.fsm === null || simulating}>
            {simulating ? 'Simulating…' : 'Simulate'}
          </button>
          <button type="button" onClick={() => void computeReachable()} disabled={parsed.fsm === null || checkingReachability}>
            {checkingReachability ? 'Checking reachability…' : 'Reachable states'}
          </button>
        </div>
        <div className="issue-list" aria-label="Simulation input sequence">
          {inputSequence.map((step, index) => (
            <div className="issue-row" key={`step-${index}`}>
              <strong>Cycle {index + 1}</strong>
              {fsm.inputs.map((signal) => (
                <label key={`${index}-${signal}`}>
                  {signal}
                  <select
                    value={step[signal] ?? ''}
                    onChange={(event) => {
                      const next = cloneSequence(inputSequence)
                      if (event.target.value === '') delete next[index][signal]
                      else next[index][signal] = event.target.value
                      updateSequence(next)
                    }}
                  >
                    <option value="">Not set</option><option value="0">0</option><option value="1">1</option>
                  </select>
                </label>
              ))}
              <button type="button" onClick={() => updateSequence(inputSequence.filter((_, stepIndex) => stepIndex !== index))} aria-label={`Remove input step ${index + 1}`}>Remove</button>
            </div>
          ))}
        </div>

        <h3>3. Check an output invariant</h3>
        <p className="muted">An invariant is a rule that should stay true for every reachable transition.</p>
        <label className="field-label" htmlFor="fsm-invariant">3. Check an output invariant</label>
        <div className="verify-form">
          <select id="fsm-invariant" aria-label="Invariant first output" value={invariantLeft} onChange={(event) => setInvariantLeft(event.target.value)}>
            {fsm.outputs.map((signal) => <option key={signal} value={signal}>{signal}</option>)}
          </select>
          <span className="muted">and</span>
          <select aria-label="Invariant second output" value={invariantRight} onChange={(event) => setInvariantRight(event.target.value)}>
            {fsm.outputs.map((signal) => <option key={signal} value={signal}>{signal}</option>)}
          </select>
          <button
            type="button"
            disabled={fsm.outputs.length < 2 || !invariantLeft || !invariantRight || invariantLeft === invariantRight}
            onClick={() => handleInvariantChange(`!(${invariantLeft} & ${invariantRight})`)}
          >Use “never both high” rule</button>
          <button type="button" onClick={() => void verifyInvariant()} disabled={parsed.fsm === null || invariantText.trim() === '' || verifying}>
            {verifying ? 'Checking…' : 'Check invariant'}
          </button>
        </div>
        <p className="muted">Rule sent to the engine: <code>{invariantText}</code></p>
        <p className="term-note">
          <strong title="An invariant is an output rule that should hold for every reachable firing.">Invariant ⓘ</strong>
          : an output rule that should hold for every reachable firing.
        </p>
        {builderError !== null && <p className="banner-error" role="alert">Builder problem: {builderError}</p>}
        {parsed.problem !== null && <p className="banner-error" role="alert">Model problem: {parsed.problem}</p>}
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
            {simulationResult !== null && <button type="button" className="sparky-cta" onClick={() => onOpenSimulationExplain(simulationResult)}>Explain this simulation</button>}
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
                        const replay = sequence.filter(isRecord).map((step) => Object.fromEntries(
                          Object.entries(step).filter(([, value]) => value === '0' || value === '1'),
                        )) as Record<string, string>[]
                        updateSequence(replay)
                        void simulate(replay)
                      }}
                    >
                      Replay counterexample ▶
                    </button>
                  )
                })()}
              </div>
            )}
            <button type="button" className="sparky-cta" onClick={() => onOpenExplain(verifyResult)}>Explain this verification</button>
          </div>
        )}

        <details className="advanced-details">
          <summary>Advanced details: JSON import/export and custom expression</summary>
          <p className="muted">JSON is optional. Import is provided for debugging or sharing an existing model; generated JSON always reflects the visual builder.</p>
          <label className="field-label" htmlFor="fsm-advanced-import">Import FSM JSON</label>
          <textarea id="fsm-advanced-import" className="asm-editor" rows={8} value={advancedFsmText} onChange={(event) => setAdvancedFsmText(event.target.value)} spellCheck={false} />
          <button type="button" onClick={importAdvancedFsm}>Import FSM JSON</button>
          <label className="field-label" htmlFor="fsm-generated-json">Generated FSM JSON</label>
          <textarea id="fsm-generated-json" className="asm-editor" rows={8} readOnly value={JSON.stringify(fsm, null, 2)} spellCheck={false} />
          <label className="field-label" htmlFor="fsm-sequence-import">Import input sequence JSON</label>
          <textarea id="fsm-sequence-import" className="asm-editor" rows={4} value={advancedSequenceText} onChange={(event) => setAdvancedSequenceText(event.target.value)} spellCheck={false} />
          <button type="button" onClick={importAdvancedSequence}>Import input sequence</button>
          <label className="field-label" htmlFor="fsm-advanced-invariant">Custom invariant expression</label>
          <input id="fsm-advanced-invariant" className="verify-input" value={invariantText} onChange={(event) => handleInvariantChange(event.target.value)} placeholder="e.g. !(north_green & east_green)" />
        </details>
      </section>

      <section className="panel" aria-label="State graph">
        <h2>State graph</h2>
        {graph === null ? (
          <p className="muted">Complete the state machine above to see the state graph.</p>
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
