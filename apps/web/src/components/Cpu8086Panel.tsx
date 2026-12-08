/**
 * 8086 panel: assembly editor, registers, interrupt trace, run/step controls.
 * Talks to /api/8086/* — the engine computes, this panel displays.
 */

import { useCallback, useRef, useState } from 'react'

import { playError, playRunDone } from '../lib/sounds'
import { emitSparky } from './Sparky'

interface TraceEntry {
    kind: string
    step: number
    ip: number
    instruction: string
    register_changes: Record<string, number>
    flag_changes: Record<string, number>
    memory_changes: [number, number][]
    halted: boolean
    number?: number
    source?: string
    handler?: number
    resumed_at?: number
}

interface MemoryDump {
    segment: number
    offset: number
    bytes: number[]
}

interface RunResult {
    stop_reason: string
    executed_instructions: number
    registers: Record<string, number>
    flags: Record<string, number>
    trace: TraceEntry[]
    memory?: MemoryDump[]
}

interface PicResult {
    deliveries: { at_step: number; line: number; vector: number }[]
    final_registers: { IRR: number; ISR: number; IMR: number }
    scope: string
    stop_reason?: string
}

const DEFAULT_PROGRAM = `MOV CX, 5
MOV AX, 0
MOV BX, 1
sum:
    ADD AX, BX
    INC BX
    LOOP sum
    HLT`

const WORD_REGS = ['AX', 'BX', 'CX', 'DX', 'SI', 'DI', 'BP', 'SP', 'IP']

const SEGMENT_REGS = ['CS', 'DS', 'SS', 'ES']

const REGISTER_NAMES = [...WORD_REGS, ...SEGMENT_REGS]

const FLAG_NAMES = ['CF', 'PF', 'AF', 'ZF', 'SF', 'OF', 'IF', 'DF']

function formatHex(value: number): string {
    return `0x${value.toString(16).toUpperCase().padStart(4, '0')}`
}

function stopReasonPresentation(stopReason: string): { label: string; className: string } {
    switch (stopReason) {
        case 'hlt':
            return { label: 'Halted successfully (HLT)', className: 'execution-status-hlt' }
        case 'breakpoint':
            return { label: 'Paused at breakpoint', className: 'execution-status-breakpoint' }
        case 'max_steps':
            return { label: 'Step limit reached', className: 'execution-status-limit' }
        default:
            return { label: `Stopped (${stopReason})`, className: 'execution-status-unknown' }
    }
}

export function Cpu8086Panel(): JSX.Element {
    const [source, setSource] = useState(DEFAULT_PROGRAM)
    const [result, setResult] = useState<RunResult | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [maxSteps, setMaxSteps] = useState(200)
    const [picBase, setPicBase] = useState(8)
    const [picLine, setPicLine] = useState(2)
    const [picRequestStep, setPicRequestStep] = useState(3)
    const [picResult, setPicResult] = useState<PicResult | null>(null)
    const [picError, setPicError] = useState<string | null>(null)
    const [picRunning, setPicRunning] = useState(false)
    const [running, setRunning] = useState(false)
    const [sourceChanged, setSourceChanged] = useState(false)
    const [breakpointsText, setBreakpointsText] = useState('')
    const [memOffset, setMemOffset] = useState(0x300)
    const [memLength, setMemLength] = useState(16)
    const runRequest = useRef(0)

    const parseBreakpoints = useCallback((): number[] => {
        return breakpointsText
            .split(/[\s,]+/)
            .filter((t) => t.trim() !== '')
            .map((t) => parseInt(t, 16))
            .filter((v) => !Number.isNaN(v))
    }, [breakpointsText])

    const run = useCallback(async (): Promise<void> => {
        const requestId = runRequest.current + 1
        runRequest.current = requestId
        setError(null)
        setResult(null)
        setSourceChanged(false)
        setRunning(true)
        try {
            const response = await fetch('/api/8086/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    source,
                    max_steps: maxSteps,
                    breakpoints: parseBreakpoints(),
                    memory_dumps: [
                        { segment: 0, offset: memOffset, length: memLength },
                        { segment: 0, offset: 0xFFEC, length: 16 }, // stack window below SP
                    ],
                }),
            })
            if (!response.ok) {
                const body = await response.json()
                if (requestId === runRequest.current) {
                    setError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
                }
                return
            }
            const body = (await response.json()) as RunResult
            if (requestId !== runRequest.current) return
            setResult(body)
            playRunDone()
            if (body.stop_reason === 'hlt') {
                emitSparky({
                    mood: 'happy',
                    message: `Halted cleanly after ${body.trace.length} steps — AX = ${body.registers.AX ?? 0}. Lovely!`,
                })
            } else {
                emitSparky({ mood: 'thinking', message: `Run bounded at ${body.trace.length} steps (stop_reason: ${body.stop_reason}).` })
            }
        } catch (cause) {
            if (requestId !== runRequest.current) return
            playError()
            emitSparky({ mood: 'sad', message: 'That run hit an error — check the message above, the assembler is very specific!' })
            setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
            if (requestId === runRequest.current) setRunning(false)
        }
    }, [source, maxSteps, parseBreakpoints, memOffset, memLength])

    const handleSourceChange = useCallback((nextSource: string): void => {
        runRequest.current += 1
        setSource(nextSource)
        setResult(null)
        setError(null)
        setPicResult(null)
        setPicError(null)
        setSourceChanged(true)
        setRunning(false)
    }, [])

    const runPic = useCallback(async (): Promise<void> => {
        setPicError(null)
        setPicResult(null)
        if (!Number.isInteger(picBase) || picBase < 0 || picBase > 248 || picBase % 8 !== 0) {
            setPicError('Base vector must be a multiple of 8 from 0 through 248.')
            return
        }
        if (!Number.isInteger(picLine) || picLine < 0 || picLine > 7) {
            setPicError('Interrupt line must be from IR0 through IR7.')
            return
        }
        if (!Number.isInteger(picRequestStep) || picRequestStep < 0 || picRequestStep > 1_000_000) {
            setPicError('Request timing must be a whole instruction boundary from 0 through 1,000,000.')
            return
        }
        setPicRunning(true)
        try {
            const payload = {
                base_vector: picBase,
                events: [{ at_step: picRequestStep, op: 'request', line: picLine }],
            }
            const response = await fetch('/api/8086/pic', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            })
            const body = await response.json()
            if (!response.ok) {
                setPicError(body.detail?.message ?? body.detail?.code ?? `HTTP ${response.status}`)
                return
            }
            setPicResult(body as PicResult)
        } catch (cause) {
            setPicError(cause instanceof Error ? cause.message : String(cause))
        } finally {
            setPicRunning(false)
        }
    }, [picBase, picLine, picRequestStep])

    const regs = result?.registers ?? {}
    const flags = result?.flags ?? {}
    const trace = result?.trace ?? []
    const modifiedRegisters = new Set(trace.flatMap((entry) => Object.keys(entry.register_changes)))
    const executedInstructions = result?.executed_instructions ?? 0
    const stopPresentation = result === null ? null : stopReasonPresentation(result.stop_reason)

    return (
        <div className="cpu8086-panel">
            <h2>8086 Virtual Processor</h2>
            <div className="cpu8086-grid">
                <div className="cpu8086-editor">
                    <h3>Assembly</h3>
                    <textarea
                        className="asm-editor"
                        value={source}
                        onChange={(e) => handleSourceChange(e.target.value)}
                        rows={14}
                        spellCheck={false}
                        aria-label="8086 assembly source code"
                    />
                    <div className="cpu8086-controls">
                        <label>
                            max_steps: <input type="number" value={maxSteps} min={1} max={100000}
                                aria-label="Maximum execution steps"
                                onChange={(e) => setMaxSteps(Number(e.target.value) || 200)} />
                        </label>
                        <label>
                            breakpoints: <input value={breakpointsText} placeholder="e.g. 4, 0xA"
                                aria-label="Breakpoint instruction indices (hex or decimal)"
                                onChange={(e) => setBreakpointsText(e.target.value)} />
                        </label>
                        <button type="button" onClick={() => void run()} disabled={running}>
                            {running ? 'Running…' : '▶ Run'}
                        </button>
                    </div>
                    <div className="cpu8086-controls">
                        <label>
                            memory at 0:{' '}
                            <input type="number" value={memOffset} min={0} max={65535}
                                aria-label="Memory dump start offset"
                                onChange={(e) => setMemOffset(Number(e.target.value) || 0)} />
                        </label>
                        <label>
                            length: <input type="number" value={memLength} min={1} max={256}
                                aria-label="Memory dump length"
                                onChange={(e) => setMemLength(Number(e.target.value) || 16)} />
                        </label>
                    </div>
                    {error && <p className="banner-error" role="alert">Execution error: {error}</p>}
                    <details className="advanced-details pic-advanced-panel">
                        <summary>Advanced Interrupt Simulation</summary>
                        <p className="muted">
                            Model one hardware request through the 8259 PIC. This does not change the normal Run workflow or its execution result.
                        </p>
                        <div className="pic-interrupt-controls">
                            <label className="field-label">
                                Base vector (multiple of 8)
                                <input
                                    type="number"
                                    value={picBase}
                                    min={0}
                                    max={248}
                                    step={8}
                                    aria-label="PIC base vector"
                                    onChange={(e) => setPicBase(Number(e.target.value))}
                                />
                            </label>
                            <label className="field-label">
                                Interrupt line
                                <select value={picLine} aria-label="PIC interrupt line" onChange={(e) => setPicLine(Number(e.target.value))}>
                                    {Array.from({ length: 8 }, (_, line) => <option key={line} value={line}>IR{line}</option>)}
                                </select>
                            </label>
                            <label className="field-label">
                                Request after instruction
                                <input
                                    type="number"
                                    value={picRequestStep}
                                    min={0}
                                    max={1_000_000}
                                    step={1}
                                    aria-label="PIC request timing"
                                    onChange={(e) => setPicRequestStep(Number(e.target.value))}
                                />
                            </label>
                        </div>
                        <button type="button" onClick={() => void runPic()} disabled={picRunning}>
                            {picRunning ? 'Simulating interrupt…' : 'Simulate interrupt request'}
                        </button>
                        {picError && <p className="banner-error" role="alert">Interrupt simulation error: {picError}</p>}
                        {picResult && (
                            <div className="counterexample pic-simulation-result" role="status" aria-label="PIC simulation result">
                                <p>Resolved {picResult.scope} · IRR={picResult.final_registers.IRR} ISR={picResult.final_registers.ISR} IMR={picResult.final_registers.IMR}</p>
                                <ul className="issue-list">
                                    {picResult.deliveries.length === 0
                                        ? <li className="issue">No vector was delivered for this request.</li>
                                        : picResult.deliveries.map((d) => (
                                            <li key={`${d.at_step}-${d.vector}`} className="issue">
                                                after instruction {d.at_step}: IR{d.line} → vector {d.vector}
                                            </li>
                                        ))}
                                </ul>
                            </div>
                        )}
                    </details>
                </div>
                <div className="cpu8086-state">
                    <section className="execution-result" aria-label="Execution result" aria-live="polite" aria-busy={running}>
                        <h3>Execution Result</h3>
                        {running && <p className="execution-empty" role="status">Running program…</p>}
                        {!running && result === null && error !== null && (
                            <p className="execution-empty execution-failed">Execution failed. Correct the error and run again.</p>
                        )}
                        {!running && result === null && error === null && (
                            <p className="execution-empty">
                                {sourceChanged
                                    ? 'Source changed — run the program to refresh execution results.'
                                    : 'No program has been executed.'}
                            </p>
                        )}
                        {result !== null && stopPresentation !== null && (
                            <>
                                <dl className="execution-result-grid">
                                    <div className="execution-metric execution-metric-primary">
                                        <dt>Final AX</dt>
                                        <dd>AX = {regs.AX ?? 0}<span>HEX = {formatHex(regs.AX ?? 0)}</span></dd>
                                    </div>
                                    {(['BX', 'CX', 'DX'] as const).map((name) => (
                                        <div key={name} className="execution-metric">
                                            <dt>Final {name}</dt>
                                            <dd>{name} = {regs[name] ?? 0}<span>{formatHex(regs[name] ?? 0)}</span></dd>
                                        </div>
                                    ))}
                                </dl>
                                <p className="execution-detail">
                                    <span>Status</span><strong className={stopPresentation.className}>{stopPresentation.label}</strong>
                                </p>
                                <p className="execution-detail">
                                    <span>Instructions</span><strong>{executedInstructions}</strong>
                                </p>
                            </>
                        )}
                    </section>

                    <section className="cpu-registers" aria-label="8086 register state">
                        <h3>Registers</h3>
                        <div className="reg-grid">
                            {REGISTER_NAMES.map((name) => {
                                const changed = modifiedRegisters.has(name)
                                return (
                                    <div key={name} className={`reg-item ${changed ? 'reg-item-modified' : ''}`} data-register={name}>
                                        <span className="reg-name">{name}</span>
                                        <span className="reg-value" aria-label={`${name} ${formatHex(regs[name] ?? 0)}${changed ? ', modified during execution' : ''}`}>
                                            {formatHex(regs[name] ?? 0)}
                                        </span>
                                    </div>
                                )
                            })}
                        </div>
                    </section>
                    <h3>Flags</h3>
                    <div className="flag-grid">
                        {FLAG_NAMES.map((name) => (
                            <span key={name} className={`flag-chip ${flags[name] ? 'flag-set' : 'flag-clear'}`}>
                                {name}={flags[name] ?? 0}
                            </span>
                        ))}
                    </div>
                    <h3>Memory</h3>
                    {(() => {
                        const dump = result?.memory?.[0]
                        if (!dump) return <p className="muted">Run to snapshot memory at the offset above.</p>
                        const rows: string[] = []
                        for (let i = 0; i < dump.bytes.length; i += 8) {
                            const chunk = dump.bytes.slice(i, i + 8)
                            const addr = (dump.offset + i).toString(16).toUpperCase().padStart(4, '0')
                            rows.push(`${addr}: ${chunk.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}`)
                        }
                        return <div className="memory-scroll"><pre className="memory-grid">{rows.join('\n')}</pre></div>
                    })()}
                    {(() => {
                        const dump = result?.memory?.[1]
                        if (!dump) return null
                        const sp = regs.SP ?? 0xFFFE
                        const words: string[] = []
                        for (let i = 0; i + 1 < dump.bytes.length; i += 2) {
                            const value = dump.bytes[i] | (dump.bytes[i + 1] << 8)
                            words.push(`0x${(0xFFEC + i).toString(16).toUpperCase().padStart(4, '0')}: 0x${value.toString(16).toUpperCase().padStart(4, '0')}`)
                        }
                        return (
                            <>
                                <h3>Stack window</h3>
                                <div className="memory-scroll"><pre className="memory-grid">{words.join('\n')}</pre></div>
                                <p className="muted">SP = {formatHex(sp)}</p>
                            </>
                        )
                    })()}

                    <h3>Trace</h3>
                    <div className="trace-scroll">
                        <table className="trace-table">
                            <thead><tr><th>step</th><th>ip</th><th>instruction</th><th>changes</th></tr></thead>
                            <tbody>
                                {trace.map((entry, i) => (
                                    <tr key={i} className={entry.kind !== 'instruction' ? 'trace-int' : ''}>
                                        <td>{entry.step}</td>
                                        <td>{entry.ip}</td>
                                        <td>
                                            {entry.kind === 'interrupt' && <span className="int-chip">INT {entry.number} ({entry.source})</span>}
                                            {entry.kind === 'iret' && <span className="int-chip">IRET</span>}
                                            {entry.kind === 'instruction' && entry.instruction}
                                        </td>
                                        <td>
                                            {Object.entries(entry.register_changes).map(([k, v]) => `${k}=${v}`).join(' ')}
                                            {Object.entries(entry.flag_changes).map(([k, v]) => ` ${k}=${v}`)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    )
}
