/**
 * Fault Lab: configure supported fault operators with controls, then hand the
 * complete model and property suite to the deterministic fault/repair APIs.
 * JSON is deliberately kept in Advanced Details for import/export and debugging.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

type ModelKind = 'combinational' | 'fsm'
type CircuitOperator = 'stuck_at' | 'gate_swap'
type FsmOperator = 'transition_redirect' | 'transition_remove' | 'output_flip'
type ExperimentStatus = 'DETECTED' | 'ESCAPED' | 'FAILED'

interface CircuitComponent {
  id: string
  type: string
  params?: Record<string, unknown>
}

interface CircuitModel extends Record<string, unknown> {
  components?: CircuitComponent[]
}

interface FsmTransition {
  from: string
  when: Record<string, string>
  to: string
  outputs: Record<string, string>
}

interface FsmModel extends Record<string, unknown> {
  fsm_schema_version: number
  name?: string
  inputs: string[]
  outputs: string[]
  states: string[]
  initial: string
  transitions: FsmTransition[]
}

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
  onOpenExplain: (result: ExperimentResult) => void
}

const TRAFFIC_LIGHT: FsmModel = {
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function parseCircuit(text: string): CircuitModel | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as CircuitModel
  } catch {
    return null
  }
}

function detailMessage(body: unknown, fallback: string): string {
  if (typeof body !== 'object' || body === null) return fallback
  const detail = (body as { detail?: unknown }).detail
  if (typeof detail === 'string') return detail
  if (typeof detail === 'object' && detail !== null) {
    const record = detail as { message?: unknown; code?: unknown }
    if (typeof record.message === 'string') return record.message
    if (typeof record.code === 'string') return record.code
  }
  return fallback
}

function pinsFor(component: CircuitComponent): string[] {
  const width = typeof component.params?.width === 'number' ? Math.max(2, component.params.width) : 2
  if (['AND', 'OR', 'NAND', 'NOR', 'XOR', 'XNOR'].includes(component.type)) {
    return Array.from({ length: width }, (_, index) => String.fromCharCode(97 + index))
  }
  if (component.type === 'DFF') return ['d', 'pre', 'clr']
  if (component.type === 'TFF') return ['t', 'pre', 'clr']
  if (component.type === 'JKFF') return ['j', 'k', 'pre', 'clr']
  if (component.type === 'SRFF') return ['s', 'r', 'pre', 'clr']
  if (component.type === 'REGISTER') return ['d0', 'pre', 'clr']
  if (component.type === 'COUNTER') return ['en', 'clr']
  return ['a']
}

function supportedGateTypes(): string[] {
  return ['AND', 'OR', 'NOT', 'NAND', 'NOR', 'XOR', 'XNOR', 'BUFFER']
}

function isEditableGate(component: CircuitComponent): boolean {
  return supportedGateTypes().includes(component.type)
}

function faultLabel(fault: Record<string, unknown>): string {
  const id = typeof fault.id === 'string' ? fault.id : 'unnamed fault'
  const operator = typeof fault.operator === 'string' ? fault.operator.replace(/_/g, ' ') : 'fault'
  return `${id} — ${operator}`
}

export function FaultLab({ circuitDoc, outputSignals, onExperiment, onLoadHalfAdder, onOpenExplain }: FaultLabProps): JSX.Element {
  const [modelKind, setModelKind] = useState<ModelKind>('combinational')
  const [fsmModel, setFsmModel] = useState<FsmModel>(() => clone(TRAFFIC_LIGHT))
  const [faultId, setFaultId] = useState('F-stuck-at')
  const [circuitOperator, setCircuitOperator] = useState<CircuitOperator>('stuck_at')
  const [fsmOperator, setFsmOperator] = useState<FsmOperator>('transition_redirect')
  const [componentId, setComponentId] = useState('')
  const [pin, setPin] = useState('a')
  const [stuckValue, setStuckValue] = useState<'0' | '1'>('1')
  const [swapType, setSwapType] = useState('OR')
  const [transitionIndex, setTransitionIndex] = useState(1)
  const [redirectState, setRedirectState] = useState('east_green')
  const [fsmOutput, setFsmOutput] = useState('north_green')
  const [fsmOutputValues, setFsmOutputValues] = useState<Record<string, '0' | '1'>>({ north_green: '1', east_green: '1' })
  const [rule, setRule] = useState<'never_both' | 'implies' | 'is_high'>('never_both')
  const [leftSignal, setLeftSignal] = useState('sum')
  const [rightSignal, setRightSignal] = useState('carry_out')
  const [advancedExpression, setAdvancedExpression] = useState('')
  const [batchFaults, setBatchFaults] = useState<Record<string, unknown>[]>([])
  const [advancedFaultText, setAdvancedFaultText] = useState('')
  const [advancedBatchText, setAdvancedBatchText] = useState('[]')
  const [advancedFsmText, setAdvancedFsmText] = useState(() => JSON.stringify(TRAFFIC_LIGHT, null, 2))
  const [experiment, setExperiment] = useState<ExperimentResult | null>(null)
  const [repair, setRepair] = useState<RepairResult | null>(null)
  const [batchReport, setBatchReport] = useState<BatchReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const requestVersion = useRef(0)

  const circuit = useMemo(() => parseCircuit(circuitDoc), [circuitDoc])
  const gates = useMemo(
    () => (circuit?.components ?? []).filter(isEditableGate),
    [circuit],
  )
  const circuitSignals = useMemo(() => outputSignals.filter(Boolean), [outputSignals])
  const fsmSignals = fsmModel.outputs
  const signals = modelKind === 'combinational' ? circuitSignals : fsmSignals
  const selectedGate = gates.find((gate) => gate.id === componentId) ?? gates[0]
  const pins = selectedGate ? pinsFor(selectedGate) : []
  const technicalExpression = useMemo(() => {
    if (advancedExpression.trim() !== '') return advancedExpression.trim()
    if (rule === 'is_high') return leftSignal
    if (rule === 'implies') return `(!${leftSignal} | ${rightSignal})`
    return `!(${leftSignal} & ${rightSignal})`
  }, [advancedExpression, leftSignal, rightSignal, rule])

  const invalidate = useCallback((): void => {
    requestVersion.current += 1
    setBusy(false)
    setBatchBusy(false)
    setExperiment(null)
    setRepair(null)
    setBatchReport(null)
    setError(null)
    setBatchError(null)
  }, [])

  useEffect(() => {
    if (modelKind !== 'combinational') return
    const nextGate = gates[0]
    if (nextGate && !gates.some((gate) => gate.id === componentId)) {
      setComponentId(nextGate.id)
      setPin(pinsFor(nextGate)[0] ?? 'a')
    }
  }, [componentId, gates, modelKind])

  useEffect(() => {
    if (modelKind !== 'combinational' || signals.length === 0) return
    if (!signals.includes(leftSignal)) setLeftSignal(signals[0])
    if (!signals.includes(rightSignal)) setRightSignal(signals[1] ?? signals[0])
  }, [leftSignal, modelKind, rightSignal, signals])

  useEffect(() => {
    if (modelKind !== 'fsm' || fsmSignals.length === 0) return
    if (!fsmSignals.includes(leftSignal)) setLeftSignal(fsmSignals[0])
    if (!fsmSignals.includes(rightSignal)) setRightSignal(fsmSignals[1] ?? fsmSignals[0])
    if (!fsmSignals.includes(fsmOutput)) setFsmOutput(fsmSignals[0])
    if (!fsmModel.states.includes(redirectState)) setRedirectState(fsmModel.states[0] ?? '')
    if (transitionIndex >= fsmModel.transitions.length) setTransitionIndex(0)
  }, [fsmModel.states, fsmModel.transitions.length, fsmOutput, fsmSignals, leftSignal, modelKind, redirectState, rightSignal, transitionIndex])

  useEffect(() => {
    setFsmOutputValues((current) => Object.fromEntries(
      fsmModel.outputs.map((output) => [output, current[output] ?? '0']),
    ) as Record<string, '0' | '1'>)
  }, [fsmModel.outputs])

  const selectModel = useCallback((next: ModelKind): void => {
    invalidate()
    setModelKind(next)
    if (next === 'fsm') {
      setLeftSignal('north_green')
      setRightSignal('east_green')
      setFsmOutput('north_green')
      setFsmOutputValues({ north_green: '1', east_green: '1' })
      setRedirectState('east_green')
      setTransitionIndex(1)
      setFaultId('F-double-green')
      return
    }
    setFaultId('F-stuck-at')
  }, [invalidate])

  const loadExample = useCallback((): void => {
    invalidate()
    onLoadHalfAdder()
    setModelKind('combinational')
    setFaultId('F-sa-carry-a')
    setCircuitOperator('stuck_at')
    setComponentId('C4')
    setPin('a')
    setStuckValue('1')
    setRule('never_both')
    setLeftSignal('sum')
    setRightSignal('carry_out')
    setAdvancedExpression('')
    setBatchFaults([])
    setAdvancedBatchText('[]')
  }, [invalidate, onLoadHalfAdder])

  const reset = useCallback((): void => {
    invalidate()
    setModelKind('combinational')
    setFaultId('F-stuck-at')
    setCircuitOperator('stuck_at')
    setComponentId(gates[0]?.id ?? '')
    setPin(pinsFor(gates[0] ?? { id: '', type: 'AND' })[0] ?? 'a')
    setStuckValue('1')
    setSwapType('OR')
    setRule('never_both')
    setLeftSignal(circuitSignals[0] ?? '')
    setRightSignal(circuitSignals[1] ?? circuitSignals[0] ?? '')
    setAdvancedExpression('')
    setBatchFaults([])
    setAdvancedBatchText('[]')
  }, [circuitSignals, gates, invalidate])

  const buildFault = useCallback((): { fault: Record<string, unknown> | null; problem: string | null } => {
    const id = faultId.trim()
    if (id === '') return { fault: null, problem: 'Give this fault a short name so you can recognize it in the results.' }
    if (modelKind === 'combinational') {
      const target = componentId || selectedGate?.id
      if (!target) return { fault: null, problem: 'Add or select a circuit gate before configuring a fault.' }
      if (circuitOperator === 'stuck_at') {
        if (!pins.includes(pin)) return { fault: null, problem: 'Choose an input pin on the selected component.' }
        return { fault: { fault_schema_version: 1, id, operator: 'stuck_at', target: { component_id: target, pin }, params: { value: stuckValue } }, problem: null }
      }
      if (swapType === 'INPUT' || swapType === 'OUTPUT') return { fault: null, problem: 'A gate swap cannot replace a gate with a primary input or output.' }
      return { fault: { fault_schema_version: 1, id, operator: 'gate_swap', target: { component_id: target }, params: { to: swapType } }, problem: null }
    }
    if (!fsmModel.transitions[transitionIndex]) return { fault: null, problem: 'Choose a transition that exists in this FSM.' }
    if (fsmOperator === 'transition_remove') {
      return { fault: { fault_schema_version: 1, id, operator: 'transition_remove', target: { transition_index: transitionIndex }, params: {} }, problem: null }
    }
    if (fsmOperator === 'output_flip') {
      if (!fsmModel.outputs.includes(fsmOutput)) return { fault: null, problem: 'Choose an output produced by the selected transition.' }
      return { fault: { fault_schema_version: 1, id, operator: 'output_flip', target: { transition_index: transitionIndex }, params: { output: fsmOutput } }, problem: null }
    }
    if (!fsmModel.states.includes(redirectState)) return { fault: null, problem: 'Choose a declared destination state.' }
    const setOutputs = Object.fromEntries(fsmModel.outputs.map((output) => [output, fsmOutputValues[output] ?? '0']))
    return {
      fault: {
        fault_schema_version: 1,
        id,
        operator: 'transition_redirect',
        target: { transition_index: transitionIndex },
        params: { to: redirectState, ...(fsmModel.outputs.length > 0 ? { set_outputs: setOutputs } : {}) },
      },
      problem: null,
    }
  }, [circuitOperator, componentId, faultId, fsmModel.outputs, fsmModel.states, fsmModel.transitions, fsmOperator, fsmOutput, fsmOutputValues, modelKind, pin, pins, redirectState, selectedGate?.id, stuckValue, swapType, transitionIndex])

  const buildProperties = useCallback((): { properties: Record<string, unknown>[]; problem: string | null } => {
    if (technicalExpression.trim() === '') return { properties: [], problem: 'Choose signals to create a detection rule before running an experiment.' }
    if (advancedExpression.trim() === '' && !signals.includes(leftSignal)) return { properties: [], problem: 'Choose a valid first signal for the detection rule.' }
    if (advancedExpression.trim() === '' && rule !== 'is_high' && !signals.includes(rightSignal)) return { properties: [], problem: 'Choose a valid second signal for the detection rule.' }
    return {
      properties: [{
        property_schema_version: 1,
        id: modelKind === 'fsm' ? 'P-fsm-ui' : 'P-circuit-ui',
        kind: modelKind === 'fsm' ? 'fsm_invariant' : 'combinational_invariant',
        ...(modelKind === 'fsm' ? { statement: 'Visual fault-detection rule' } : {}),
        expression: technicalExpression,
      }],
      problem: null,
    }
  }, [advancedExpression, leftSignal, modelKind, rightSignal, rule, signals, technicalExpression])

  const currentModel = useCallback((): { model: Record<string, unknown> | null; problem: string | null } => {
    if (modelKind === 'fsm') return { model: fsmModel, problem: null }
    if (circuit === null) return { model: null, problem: 'The current circuit cannot be read. Fix the circuit before running a fault experiment.' }
    return { model: circuit, problem: null }
  }, [circuit, fsmModel, modelKind])

  const runExperiment = useCallback(async (): Promise<void> => {
    const preparedFault = buildFault()
    const preparedProperties = buildProperties()
    const preparedModel = currentModel()
    if (preparedFault.problem || preparedProperties.problem || preparedModel.problem || !preparedFault.fault || !preparedModel.model) {
      setError(preparedFault.problem ?? preparedProperties.problem ?? preparedModel.problem ?? 'Complete the fault setup first.')
      return
    }
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setBusy(true)
    setError(null)
    setExperiment(null)
    setRepair(null)
    try {
      const response = await fetch('/api/fault-experiments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_kind: modelKind, model: preparedModel.model, fault: preparedFault.fault, properties: preparedProperties.properties }),
      })
      const body = await response.json() as unknown
      if (requestId !== requestVersion.current) return
      if (!response.ok) { setError(detailMessage(body, `HTTP ${response.status}`)); return }
      const result = body as ExperimentResult
      setExperiment(result)
      onExperiment(result)
    } catch (cause) {
      if (requestId === requestVersion.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [buildFault, buildProperties, currentModel, modelKind, onExperiment])

  const addFaultToBatch = useCallback((): void => {
    const prepared = buildFault()
    if (prepared.problem || !prepared.fault) { setBatchError(prepared.problem ?? 'Complete the fault setup first.'); return }
    invalidate()
    const next = [...batchFaults, prepared.fault]
    setBatchFaults(next)
    setAdvancedBatchText(JSON.stringify(next, null, 2))
    setFaultId(`F-${next.length + 1}`)
  }, [batchFaults, buildFault, invalidate])

  const runBatch = useCallback(async (): Promise<void> => {
    const preparedProperties = buildProperties()
    const preparedModel = currentModel()
    if (batchFaults.length === 0) { setBatchError('Add at least one configured fault to the batch first.'); return }
    if (preparedProperties.problem || preparedModel.problem || !preparedModel.model) {
      setBatchError(preparedProperties.problem ?? preparedModel.problem ?? 'Complete the property and model setup first.')
      return
    }
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setBatchBusy(true)
    setBatchError(null)
    setBatchReport(null)
    try {
      const nominalResponse = await fetch('/api/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: modelKind === 'fsm' ? 'fsm_invariant' : 'combinational_invariant',
          model: preparedModel.model,
          property: preparedProperties.properties[0],
        }),
      })
      const nominalBody = await nominalResponse.json() as unknown
      if (requestId !== requestVersion.current) return
      if (!nominalResponse.ok) {
        setBatchError(`The detection rule is not valid for the selected model: ${detailMessage(nominalBody, `HTTP ${nominalResponse.status}`)}`)
        return
      }
      const nominalVerdict = (nominalBody as { verdict?: unknown }).verdict
      if (nominalVerdict !== 'PASS') {
        setBatchError(`The detection rule must PASS on the original model before coverage can be reported. The engine returned ${String(nominalVerdict ?? 'no verdict')}.`)
        return
      }
      const results: BatchResult[] = []
      for (const fault of batchFaults) {
        const id = typeof fault.id === 'string' ? fault.id : 'unnamed fault'
        try {
          const response = await fetch('/api/fault-experiments', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model_kind: modelKind, model: preparedModel.model, fault, properties: preparedProperties.properties }),
          })
          const body = await response.json() as unknown
          if (requestId !== requestVersion.current) return
          if (!response.ok) {
            results.push({ id, status: 'FAILED', first_divergence: null, error: detailMessage(body, `HTTP ${response.status}`) })
            continue
          }
          const report = body as ExperimentResult
          const status: ExperimentStatus = ['DETECTED', 'ESCAPED', 'FAILED'].includes(report.status) ? report.status : 'FAILED'
          results.push({ id, status, first_divergence: report.behavior?.first_divergence ?? null, error: status === 'FAILED' ? 'The engine could not reach a conclusive property result.' : null })
        } catch (cause) {
          results.push({ id, status: 'FAILED', first_divergence: null, error: cause instanceof Error ? cause.message : String(cause) })
        }
      }
      if (requestId !== requestVersion.current) return
      const detected_count = results.filter((result) => result.status === 'DETECTED').length
      const escaped_count = results.filter((result) => result.status === 'ESCAPED').length
      const failed_count = results.filter((result) => result.status === 'FAILED').length
      const completed_count = detected_count + escaped_count
      setBatchReport({
        total: results.length, completed_count, detected_count, escaped_count, failed_count,
        coverage_pct: completed_count === 0 ? 0 : Math.round((detected_count / completed_count) * 100), results,
      })
    } catch (cause) {
      if (requestId === requestVersion.current) {
        setBatchError(cause instanceof Error ? cause.message : String(cause))
      }
    } finally {
      if (requestId === requestVersion.current) setBatchBusy(false)
    }
  }, [batchFaults, buildProperties, currentModel, modelKind])

  const runRepair = useCallback(async (): Promise<void> => {
    const preparedFault = buildFault()
    const preparedProperties = buildProperties()
    const preparedModel = currentModel()
    if (preparedFault.problem || preparedProperties.problem || preparedModel.problem || !preparedFault.fault || !preparedModel.model) {
      setError(preparedFault.problem ?? preparedProperties.problem ?? preparedModel.problem ?? 'Complete the fault setup first.')
      return
    }
    const requestId = requestVersion.current + 1
    requestVersion.current = requestId
    setBusy(true)
    setError(null)
    setRepair(null)
    try {
      const applyResponse = await fetch('/api/faults/apply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_kind: modelKind, model: preparedModel.model, fault: preparedFault.fault }),
      })
      const applyBody = await applyResponse.json() as { faulty_model?: Record<string, unknown> }
      if (requestId !== requestVersion.current) return
      if (!applyResponse.ok || !applyBody.faulty_model) { setError(detailMessage(applyBody, `HTTP ${applyResponse.status}`)); return }
      const response = await fetch('/api/repair-search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_kind: modelKind, nominal: preparedModel.model, faulty: applyBody.faulty_model, properties: preparedProperties.properties, max_candidates: 8 }),
      })
      const body = await response.json() as unknown
      if (requestId !== requestVersion.current) return
      if (!response.ok) { setError(detailMessage(body, `HTTP ${response.status}`)); return }
      setRepair(body as RepairResult)
    } catch (cause) {
      if (requestId === requestVersion.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (requestId === requestVersion.current) setBusy(false)
    }
  }, [buildFault, buildProperties, currentModel, modelKind])

  const importFaultToBatch = useCallback((): void => {
    try {
      const parsed = JSON.parse(advancedFaultText) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Fault JSON must be one object.')
      invalidate()
      const next = [...batchFaults, parsed as Record<string, unknown>]
      setBatchFaults(next)
      setAdvancedBatchText(JSON.stringify(next, null, 2))
      setBatchError(null)
    } catch (cause) { setBatchError(cause instanceof Error ? cause.message : String(cause)) }
  }, [advancedFaultText, batchFaults, invalidate])

  const importBatch = useCallback((): void => {
    try {
      const parsed = JSON.parse(advancedBatchText) as unknown
      if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'object' || entry === null || Array.isArray(entry))) {
        throw new Error('Batch JSON must be an array of fault objects.')
      }
      setBatchFaults(parsed as Record<string, unknown>[])
      setBatchError(null)
      invalidate()
    } catch (cause) { setBatchError(cause instanceof Error ? cause.message : String(cause)) }
  }, [advancedBatchText, invalidate])

  const importFsm = useCallback((): void => {
    try {
      const parsed = JSON.parse(advancedFsmText) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('FSM JSON must be an object.')
      const model = parsed as Partial<FsmModel>
      if (model.fsm_schema_version !== 1 || !Array.isArray(model.states) || !Array.isArray(model.outputs) || !Array.isArray(model.transitions) || typeof model.initial !== 'string') {
        throw new Error('FSM needs schema version 1, states, outputs, initial state, and transitions.')
      }
      setFsmModel(model as FsmModel)
      setModelKind('fsm')
      invalidate()
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }, [advancedFsmText, invalidate])

  const currentTransition = fsmModel.transitions[transitionIndex]

  return (
    <div className="workspace" aria-label="Fault diagnosis lab">
      <section className="feature-guide engineering-guide-wide" aria-labelledby="fault-guide-title">
        <h2 id="fault-guide-title">Faults — Test Faults</h2>
        <p>Inject a controlled change into a copy of a circuit or state machine, then let a real property suite show whether it catches the change.</p>
        <dl className="feature-guide-grid">
          <div><dt>Why use it?</dt><dd>It reveals whether a safety rule is strong enough to catch realistic mistakes.</dd></div>
          <div><dt>When?</dt><dd>After writing a correctness rule and before relying on it for coverage.</dd></div>
          <div><dt>Input</dt><dd>A selected model, supported fault, and visual detection rule.</dd></div>
          <div><dt>Result</dt><dd>DETECTED, ESCAPED, or FAILED, with separate coverage and repair evidence.</dd></div>
        </dl>
        <ol className="guided-steps"><li>Load the half-adder example.</li><li>Choose a supported fault and rule.</li><li>Run detection, then inspect the engine evidence.</li></ol>
        <p className="term-note"><strong title="A fault is a deliberate model change used to test a property suite.">Fault ⓘ</strong>: a deliberate model change. <strong title="Coverage is detected faults divided by completed experiments. Failed experiments are excluded.">Fault coverage ⓘ</strong>: how many completed experiments detected their fault.</p>
      </section>

      <section className="panel" aria-label="Fault setup">
        <h2>1. Configure a fault</h2>
        <p className="muted">Start with the working stuck-at exercise, or select the current circuit or built-in traffic-light FSM. JSON is not needed for this workflow.</p>
        <div className="verify-form guided-actions">
          <button type="button" onClick={loadExample}>Load Example</button>
          <button type="button" onClick={reset}>Reset</button>
        </div>
        <div className="verify-form" aria-label="Fault model selector">
          <button type="button" className={`tab-btn ${modelKind === 'combinational' ? 'tab-active' : ''}`} onClick={() => selectModel('combinational')}>Current circuit</button>
          <button type="button" className={`tab-btn ${modelKind === 'fsm' ? 'tab-active' : ''}`} onClick={() => selectModel('fsm')}>Traffic-light FSM</button>
        </div>
        <label className="field-label" htmlFor="fault-id">Fault name</label>
        <input id="fault-id" className="verify-input" value={faultId} onChange={(event) => { invalidate(); setFaultId(event.target.value) }} placeholder="e.g. F-stuck-at" />

        {modelKind === 'combinational' ? (
          <div className="fault-builder">
            <label className="field-label" htmlFor="circuit-fault-type">Fault type</label>
            <select id="circuit-fault-type" aria-label="Circuit fault type" value={circuitOperator} onChange={(event) => { invalidate(); setCircuitOperator(event.target.value as CircuitOperator) }}>
              <option value="stuck_at">Stuck at 0 or 1</option><option value="gate_swap">Replace gate type</option>
            </select>
            <label className="field-label" htmlFor="fault-component">Component target</label>
            <select id="fault-component" aria-label="Fault component target" value={componentId || selectedGate?.id || ''} onChange={(event) => { invalidate(); setComponentId(event.target.value); const component = gates.find((gate) => gate.id === event.target.value); setPin(component ? pinsFor(component)[0] ?? 'a' : 'a') }}>
              {gates.length === 0 && <option value="">No circuit gate available</option>}
              {gates.map((gate) => <option key={gate.id} value={gate.id}>{gate.id} — {gate.type}</option>)}
            </select>
            {circuitOperator === 'stuck_at' ? <>
              <label className="field-label" htmlFor="fault-pin">Input pin</label>
              <select id="fault-pin" aria-label="Fault input pin" value={pin} onChange={(event) => { invalidate(); setPin(event.target.value) }}>{pins.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}</select>
              <label className="field-label" htmlFor="stuck-value">Forced value</label>
              <select id="stuck-value" aria-label="Stuck fault value" value={stuckValue} onChange={(event) => { invalidate(); setStuckValue(event.target.value as '0' | '1') }}><option value="0">0</option><option value="1">1</option></select>
            </> : <>
              <label className="field-label" htmlFor="swap-type">Replacement gate type</label>
              <select id="swap-type" aria-label="Replacement gate type" value={swapType} onChange={(event) => { invalidate(); setSwapType(event.target.value) }}>{supportedGateTypes().map((type) => <option key={type} value={type}>{type}</option>)}</select>
            </>}
          </div>
        ) : (
          <div className="fault-builder">
            <p className="muted">Selected FSM: <strong>{fsmModel.name ?? 'unnamed state machine'}</strong>. Choose the transition to modify below.</p>
            <label className="field-label" htmlFor="fsm-fault-type">Fault type</label>
            <select id="fsm-fault-type" aria-label="FSM fault type" value={fsmOperator} onChange={(event) => { invalidate(); setFsmOperator(event.target.value as FsmOperator) }}>
              <option value="transition_redirect">Redirect transition</option><option value="transition_remove">Remove transition</option><option value="output_flip">Flip output value</option>
            </select>
            <label className="field-label" htmlFor="transition-target">Transition target</label>
            <select id="transition-target" aria-label="FSM transition target" value={transitionIndex} onChange={(event) => { invalidate(); setTransitionIndex(Number(event.target.value)) }}>
              {fsmModel.transitions.map((transition, index) => <option key={index} value={index}>{index + 1}. {transition.from} → {transition.to} ({Object.entries(transition.when).map(([key, value]) => `${key}=${value}`).join(', ') || 'always'})</option>)}
            </select>
            {fsmOperator === 'transition_redirect' && <>
              <label className="field-label" htmlFor="redirect-state">Redirect destination</label>
              <select id="redirect-state" aria-label="Redirect destination state" value={redirectState} onChange={(event) => { invalidate(); setRedirectState(event.target.value) }}>{fsmModel.states.map((state) => <option key={state} value={state}>{state}</option>)}</select>
              {fsmModel.outputs.map((output) => <label key={output} className="field-label" htmlFor={`redirect-output-${output}`}>Set {output}<select id={`redirect-output-${output}`} aria-label={`Redirect value for ${output}`} value={fsmOutputValues[output] ?? '0'} onChange={(event) => { invalidate(); setFsmOutputValues((current) => ({ ...current, [output]: event.target.value as '0' | '1' })) }}><option value="0">0</option><option value="1">1</option></select></label>)}
            </>}
            {fsmOperator === 'output_flip' && <><label className="field-label" htmlFor="flip-output">Output to flip</label><select id="flip-output" aria-label="FSM output to flip" value={fsmOutput} onChange={(event) => { invalidate(); setFsmOutput(event.target.value) }}>{fsmModel.outputs.map((output) => <option key={output} value={output}>{output}</option>)}</select></>}
            {currentTransition && <p className="muted">Selected transition currently goes from <code>{currentTransition.from}</code> to <code>{currentTransition.to}</code>.</p>}
          </div>
        )}

        <h3>2. Choose a detection rule</h3>
        <p className="muted">A property should pass for the original design and fail after the fault. Select signals rather than writing syntax.</p>
        <div className="verify-form" aria-label="Visual fault property builder">
          <select aria-label="Fault property rule" value={rule} onChange={(event) => { invalidate(); setRule(event.target.value as typeof rule) }}>
            <option value="never_both">Selected signals are never high together</option><option value="implies">If first signal is high, second is high</option><option value="is_high">First signal is always high</option>
          </select>
          <select aria-label="Fault property first signal" value={leftSignal} onChange={(event) => { invalidate(); setLeftSignal(event.target.value) }}>
            {signals.length === 0 && <option value="">No output signals available</option>}{signals.map((signal) => <option key={signal} value={signal}>{signal}</option>)}
          </select>
          {rule !== 'is_high' && <select aria-label="Fault property second signal" value={rightSignal} onChange={(event) => { invalidate(); setRightSignal(event.target.value) }}>{signals.map((signal) => <option key={signal} value={signal}>{signal}</option>)}</select>}
        </div>
        <p className="muted">Rule sent to the engine: <code>{technicalExpression || 'choose signals'}</code></p>
        <div className="verify-form">
          <button type="button" onClick={() => void runExperiment()} disabled={busy}>{busy ? 'Running…' : '3. Run detection experiment'}</button>
          <button type="button" onClick={() => void runRepair()} disabled={busy}>{busy ? 'Running…' : 'Search repairs'}</button>
          <button type="button" onClick={addFaultToBatch} disabled={busy}>Add fault to batch</button>
        </div>
        {error !== null && <p className="banner-error" role="alert">Fault experiment error: {error}</p>}
        <section className="workflow-status" aria-live="polite" aria-label="Fault experiment status">
          {busy && <p role="status">Running the original and faulty models through the selected property suite…</p>}
          {!busy && experiment === null && error === null && <p>No experiment yet. Load the stuck-at example, then run detection.</p>}
        </section>
      </section>

      <section className="panel" aria-label="Batch fault coverage">
        <h2>Batch fault coverage</h2>
        <p className="muted">Add configured faults above, then run them together. Failed experiments are shown separately and are never treated as escaped or counted in coverage.</p>
        {batchFaults.length === 0 ? <p className="muted">No faults in this batch yet.</p> : <ul className="issue-list">{batchFaults.map((fault, index) => <li className="issue" key={`${String(fault.id)}-${index}`}><span>{faultLabel(fault)}</span><button type="button" onClick={() => { invalidate(); const next = batchFaults.filter((_, item) => item !== index); setBatchFaults(next); setAdvancedBatchText(JSON.stringify(next, null, 2)) }} aria-label={`Remove ${faultLabel(fault)} from batch`}>Remove</button></li>)}</ul>}
        <button type="button" onClick={() => void runBatch()} disabled={batchBusy || batchFaults.length === 0}>{batchBusy ? 'Running batch…' : 'Run batch coverage'}</button>
        {batchError !== null && <p className="banner-error" role="alert">Batch coverage error: {batchError}</p>}
        {batchReport !== null && <div className="counterexample" aria-live="polite" aria-label="Fault coverage report"><p><strong>{batchReport.detected_count}/{batchReport.completed_count}</strong> detected among completed · {batchReport.escaped_count} escaped · {batchReport.failed_count} failed · coverage {batchReport.coverage_pct}%</p><table className="trace-table"><thead><tr><th>fault</th><th>status</th><th>details</th></tr></thead><tbody>{batchReport.results.map((result) => <tr key={result.id}><td>{result.id}</td><td><span className={`verdict-chip ${result.status === 'DETECTED' ? 'verdict-PASS' : result.status === 'ESCAPED' ? 'verdict-FAIL' : 'scope-chip'}`}>{result.status}</span></td><td>{result.error ?? (result.first_divergence !== null ? 'divergence observed' : 'no divergence observed')}</td></tr>)}</tbody></table></div>}
      </section>

      {experiment !== null && <section className="panel" aria-label="Diagnosis report" aria-live="polite"><h2>Detection result</h2><p><span className={`verdict-chip ${experiment.status === 'DETECTED' ? 'verdict-PASS' : experiment.status === 'ESCAPED' ? 'verdict-FAIL' : 'scope-chip'}`}>{experiment.status}</span><span className="muted"> {experiment.status === 'DETECTED' ? 'The valid property suite saw faulty behavior.' : experiment.status === 'ESCAPED' ? 'The selected property suite did not observe this fault.' : 'The engine could not complete a conclusive experiment; this is not an escaped fault.'}</span></p><p className="muted">DETECTED means a property passed for the nominal model and failed for the faulty model.</p><table className="trace-table"><thead><tr><th>property</th><th>nominal</th><th>faulty</th></tr></thead><tbody>{experiment.checks.map((check) => <tr key={check.id}><td>{check.id}</td><td>{check.nominal_verdict}</td><td>{check.faulty_verdict}</td></tr>)}</tbody></table>{experiment.behavior.first_divergence !== null && <><h3>First divergence</h3><p className="muted">This is the first difference actually observed by the engine.</p><pre className="counterexample">{JSON.stringify(experiment.behavior.first_divergence, null, 2)}</pre></>}<button type="button" className="sparky-cta" onClick={() => onOpenExplain(experiment)}>Explain this result</button></section>}

      {repair !== null && <section className="panel" aria-label="Repair results" aria-live="polite"><h2>Repair search</h2><p><span className={`verdict-chip ${repair.re_verified ? 'verdict-PASS' : 'verdict-FAIL'}`}>{repair.re_verified ? 'RE-VERIFIED' : 'UNVERIFIED'}</span><span className="muted"> Every candidate below was checked again against the selected property suite.</span></p>{repair.candidates_considered !== undefined && <p className="muted">{repair.candidates_considered} candidate(s) considered{repair.cap !== undefined ? ` (limit ${repair.cap})` : ''}.</p>}<ul className="issue-list">{repair.candidates.map((candidate, index) => <li key={index} className="issue"><strong>Candidate {index + 1}: {candidate.valid ? 'valid repair' : 'rejected'}</strong>{candidate.note !== null && <span> — {candidate.note}</span>}<div className="repair-verdicts">{candidate.verdicts.map((verdict, verdictIndex) => <span key={verdictIndex} className={`scope-chip ${verdict.verdict === 'PASS' ? 'repair-verdict-pass' : 'repair-verdict-fail'}`}>{verdict.id ?? `property ${verdictIndex + 1}`}: {verdict.verdict ?? 'unknown'}</span>)}</div><details><summary>Candidate patch</summary><pre className="counterexample">{JSON.stringify(candidate.patch, null, 2)}</pre></details></li>)}</ul>{repair.repaired_model !== null && <details><summary>Re-verified repaired model JSON</summary><pre className="counterexample">{JSON.stringify(repair.repaired_model, null, 2)}</pre></details>}</section>}

      <details className="advanced-details"><summary>Advanced Details — JSON import/export and custom expressions</summary><p className="muted">Optional debugging tools. Imported JSON is user-provided data, not engine evidence, until an engine run succeeds.</p><label className="field-label" htmlFor="advanced-fault">Import one fault into the batch</label><textarea id="advanced-fault" className="asm-editor" rows={5} value={advancedFaultText} onChange={(event) => setAdvancedFaultText(event.target.value)} placeholder='{"fault_schema_version": 1, "id": "F1", ...}' spellCheck={false} /><button type="button" onClick={importFaultToBatch}>Import fault into batch</button><label className="field-label" htmlFor="advanced-batch">Import/export batch JSON</label><textarea id="advanced-batch" className="asm-editor" rows={6} value={advancedBatchText} onChange={(event) => setAdvancedBatchText(event.target.value)} spellCheck={false} /><button type="button" onClick={importBatch}>Replace batch from JSON</button><label className="field-label" htmlFor="advanced-fsm">Import FSM JSON</label><textarea id="advanced-fsm" className="asm-editor" rows={8} value={advancedFsmText} onChange={(event) => setAdvancedFsmText(event.target.value)} spellCheck={false} /><button type="button" onClick={importFsm}>Use imported FSM</button><label className="field-label" htmlFor="advanced-expression">Custom property expression</label><input id="advanced-expression" className="verify-input" value={advancedExpression} onChange={(event) => { invalidate(); setAdvancedExpression(event.target.value) }} placeholder="Optional: e.g. !(sum & carry_out)" /></details>
    </div>
  )
}
