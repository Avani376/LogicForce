import { expect, test, type Page } from '@playwright/test'

/**
 * Real user workflows across the workspace. Every test receives Playwright's
 * isolated page/context fixture; no test depends on activity from another.
 */

const WORKSPACE_TABS = [
  'Circuit',
  '8086 CPU',
  'Verify',
  'FSM',
  'Faults',
  'Explain',
  'Visuals',
] as const
const COMPONENT_WIDTH = 110
const COMPONENT_HEIGHT = 56
const COMPONENT_HORIZONTAL_GAP = 32
const COMPONENT_VERTICAL_GAP = 28

interface CanvasComponentPosition {
  id: string
  type: string
  x: number
  y: number
}

async function openWorkspaceTab(page: Page, name: (typeof WORKSPACE_TABS)[number]): Promise<void> {
  const tab = page.getByRole('tab', { name, exact: true })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

async function clearCircuit(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(page.locator('[data-component-id]')).toHaveCount(0)
}

async function canvasComponents(page: Page): Promise<CanvasComponentPosition[]> {
  return page.locator('[data-component-id]').evaluateAll((nodes) => nodes.map((node) => ({
    id: node.getAttribute('data-component-id') ?? '',
    type: node.getAttribute('data-component-type') ?? '',
    x: Number(node.getAttribute('data-component-x')),
    y: Number(node.getAttribute('data-component-y')),
  })))
}

async function canvasComponent(page: Page, id: string): Promise<CanvasComponentPosition> {
  const components = await canvasComponents(page)
  const component = components.find((candidate) => candidate.id === id)
  if (component === undefined) throw new Error(`Canvas component ${id} was not rendered`)
  return component
}

async function dragComponent(page: Page, id: string, dx: number, dy: number): Promise<void> {
  const body = page.locator(`[data-component-id="${id}"] .io-box`)
  const box = await body.boundingBox()
  if (box === null) throw new Error(`Canvas component ${id} has no draggable body`)
  await page.mouse.move(box.x + 16, box.y + 14)
  await page.mouse.down()
  await page.mouse.move(box.x + 16 + dx, box.y + 14 + dy, { steps: 5 })
  await page.mouse.up()
}

function hasRequiredSeparation(first: CanvasComponentPosition, second: CanvasComponentPosition): boolean {
  return (
    first.x + COMPONENT_WIDTH + COMPONENT_HORIZONTAL_GAP <= second.x
    || second.x + COMPONENT_WIDTH + COMPONENT_HORIZONTAL_GAP <= first.x
    || first.y + COMPONENT_HEIGHT + COMPONENT_VERTICAL_GAP <= second.y
    || second.y + COMPONENT_HEIGHT + COMPONENT_VERTICAL_GAP <= first.y
  )
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('tablist', { name: 'Workspace views' })).toBeVisible()
})

test('workspace loads its tabs and mascot', async ({ page }) => {
  for (const name of WORKSPACE_TABS) {
    await expect(page.getByRole('tab', { name, exact: true })).toBeVisible()
  }
  await expect(page.getByRole('tab')).toHaveText([...WORKSPACE_TABS])
  await expect(page.getByLabel(/Sparky the mascot/)).toBeVisible()
})

test('circuit truth table opens and closes through its dialog controls', async ({ page }) => {
  await page.getByRole('button', { name: 'Truth table', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Truth table' })
  await expect(dialog.locator('.tt-table')).toBeVisible()
  await expect(dialog).toContainText('EXHAUSTIVE')
  await dialog.getByRole('button', { name: 'Close truth table' }).click()
  await expect(dialog).toHaveCount(0)
})

test('new inputs, gates, and outputs use collision-aware placement', async ({ page }) => {
  await clearCircuit(page)
  for (const name of ['+ Input', '+ Input', '+ AND', '+ AND', '+ Output', '+ Output']) {
    await page.getByRole('button', { name, exact: true }).click()
  }

  const components = await canvasComponents(page)
  expect(components.filter((component) => component.type === 'INPUT')).toHaveLength(2)
  expect(components.filter((component) => component.type === 'AND')).toHaveLength(2)
  expect(components.filter((component) => component.type === 'OUTPUT')).toHaveLength(2)
  for (let index = 0; index < components.length; index += 1) {
    for (let otherIndex = index + 1; otherIndex < components.length; otherIndex += 1) {
      const first = components[index]
      const second = components[otherIndex]
      expect(
        hasRequiredSeparation(first, second),
        `${first.id} (${first.type}) overlaps or crowds ${second.id} (${second.type})`,
      ).toBe(true)
    }
  }
})

test('a normal component click selects without creating drag history', async ({ page }) => {
  const beforeClick = await canvasComponent(page, 'C1')
  await page.locator('[data-component-id="C1"] .io-box').click()
  await expect(page.locator('.status-note')).toContainText('Selected: C1')
  expect(await canvasComponent(page, 'C1')).toMatchObject({ x: beforeClick.x, y: beforeClick.y })
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled()
})

test('inputs and outputs drag without stealing toggle, pin, or undo interactions', async ({ page }) => {
  await clearCircuit(page)
  await page.getByRole('button', { name: '+ Input', exact: true }).click()
  await page.getByRole('button', { name: '+ Output', exact: true }).click()

  const inputBeforeDrag = await canvasComponent(page, 'C1')
  await dragComponent(page, 'C1', 72, 44)
  const inputAfterDrag = await canvasComponent(page, 'C1')
  expect(inputAfterDrag).not.toMatchObject({ x: inputBeforeDrag.x, y: inputBeforeDrag.y })

  const input = page.locator('[data-component-id="C1"]')
  const toggle = input.locator('.toggle-target')
  await expect(toggle).toHaveAttribute('aria-label', /is 0/)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-label', /is 1/)

  await page.locator('[data-pin-component="C1"][data-pin-name="out"]').click()
  await page.locator('[data-pin-component="C2"][data-pin-name="in"]').click()
  await expect(page.locator('.wire')).toHaveCount(1)
  await expect(page.locator('.status-note')).toContainText('Connected C1 → C2.in')

  const outputBeforeDrag = await canvasComponent(page, 'C2')
  await dragComponent(page, 'C2', 68, 38)
  const outputAfterDrag = await canvasComponent(page, 'C2')
  expect(outputAfterDrag).not.toMatchObject({ x: outputBeforeDrag.x, y: outputBeforeDrag.y })

  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect.poll(() => canvasComponent(page, 'C2')).toMatchObject({
    x: outputBeforeDrag.x,
    y: outputBeforeDrag.y,
  })
})

test('8086 reports real execution results and clears stale output after source changes', async ({ page }) => {
  await openWorkspaceTab(page, '8086 CPU')
  const result = page.getByLabel('Execution result')

  await expect(result).toContainText('No program has been executed.')
  await page.getByRole('button', { name: /Run$/ }).click()
  await expect(result).toContainText('AX = 15')
  await expect(result).toContainText('HEX = 0x000F')
  await expect(result).toContainText('BX = 6')
  await expect(result).toContainText('CX = 0')
  await expect(result).toContainText('DX = 0')
  await expect(result).toContainText('Halted successfully (HLT)')
  await expect(result).toContainText('Instructions')
  await expect(result).toContainText('19')
  await expect(page.locator('[data-register="AX"]')).toHaveClass(/reg-item-modified/)
  await expect(page.locator('[data-register="CS"]')).toBeVisible()

  await page.getByLabel('8086 assembly source code').fill('MOV AX, 11\nHLT')
  await expect(result).toContainText('Source changed')
  await expect(result).not.toContainText('AX = 15')
})

test('8086 keeps PIC simulation advanced and builds its request from simple controls', async ({ page }) => {
  await openWorkspaceTab(page, '8086 CPU')
  const advanced = page.locator('details.pic-advanced-panel')

  await expect(advanced).not.toHaveAttribute('open', '')
  await expect(page.getByLabel('PIC scheduled events as JSON')).toHaveCount(0)
  await expect(page.locator('.cpu8086-editor textarea')).toHaveCount(1)

  await advanced.locator('summary').click()
  await expect(advanced).toHaveAttribute('open', '')
  await page.getByLabel('PIC base vector').fill('8')
  await page.getByLabel('PIC interrupt line').selectOption('2')
  await page.getByLabel('PIC request timing').fill('3')
  await page.getByRole('button', { name: 'Simulate interrupt request', exact: true }).click()

  const picResult = advanced.getByLabel('PIC simulation result')
  await expect(picResult).toContainText('Resolved EXHAUSTIVE(1)')
  await expect(picResult).toContainText('after instruction 3: IR2 → vector 10')
})

test('8086 distinguishes breakpoint, step-limit, and assembly-error feedback', async ({ page }) => {
  await openWorkspaceTab(page, '8086 CPU')
  const source = page.getByLabel('8086 assembly source code')
  const result = page.getByLabel('Execution result')
  const run = page.getByRole('button', { name: /Run$/ })

  await source.fill('MOV AX, 1\nMOV BX, 2\nHLT')
  await page.getByLabel('Breakpoint instruction indices (hex or decimal)').fill('1')
  await run.click()
  await expect(result).toContainText('Paused at breakpoint')

  await source.fill('loop:\nJMP loop')
  await page.getByLabel('Breakpoint instruction indices (hex or decimal)').fill('')
  await page.getByLabel('Maximum execution steps').fill('3')
  await run.click()
  await expect(result).toContainText('Step limit reached')

  await source.fill('FLY AX, 1')
  await run.click()
  await expect(page.getByRole('alert')).toContainText('Execution error:')
  await expect(result).toContainText('Execution failed')
})

test('8086 state stacks and scrolls within its own narrow layout', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 900 })
  await openWorkspaceTab(page, '8086 CPU')
  await page.getByRole('button', { name: /Run$/ }).click()
  await expect(page.locator('.trace-table')).toBeVisible()

  const [editor, state] = await Promise.all([
    page.locator('.cpu8086-editor').boundingBox(),
    page.locator('.cpu8086-state').boundingBox(),
  ])
  expect(editor).not.toBeNull()
  expect(state).not.toBeNull()
  expect(state!.y).toBeGreaterThan(editor!.y)
  await expect.poll(() => page.locator('.cpu8086-panel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true)
  await expect(page.locator('.memory-scroll').first()).toHaveCSS('overflow-y', 'auto')
  await expect(page.locator('.trace-scroll')).toHaveCSS('overflow-y', 'auto')
})

test('Verify builds half-adder properties with visual controls and explains real evidence', async ({ page }) => {
  await openWorkspaceTab(page, 'Verify')
  const workspace = page.getByLabel('Verification workspace')
  const verify = page.getByRole('button', { name: 'Check correctness', exact: true })

  await expect(workspace.getByText(/Choose a simple rule with controls/)).toBeVisible()
  await expect(workspace.getByLabel('Property expression')).toHaveCount(0)
  await workspace.getByRole('button', { name: 'Load half-adder example', exact: true }).click()
  await expect(page.getByLabel('First verification signal')).toHaveValue('sum')
  await expect(page.getByLabel('Second verification signal')).toHaveValue('carry_out')
  await expect(page.getByLabel('First verification signal').locator('option')).toHaveText([
    'Choose a signal', 'sum', 'carry_out',
  ])
  await verify.click()
  await expect(page.locator('.verdict-chip')).toHaveText('PASS')

  await workspace.getByRole('button', { name: 'Selected signal stays high', exact: true }).click()
  await expect(page.locator('.verify-result')).toHaveCount(0)
  await verify.click()
  await expect(page.locator('.verdict-chip')).toHaveText('FAIL')
  await expect(page.getByRole('heading', { name: 'Counterexample' })).toBeVisible()

  await workspace.getByRole('button', { name: 'Explain this result', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Explain', exact: true })).toHaveAttribute('aria-selected', 'true')
  const explain = page.getByLabel('Explanation workspace')
  await expect(explain).toContainText('Ready to explain: latest verification result')
  await expect(explain.getByRole('button', { name: 'Explain latest result', exact: true })).toBeVisible()
  await explain.getByRole('button', { name: 'Explain latest result', exact: true }).click()
  await expect(explain.locator('.explain-result')).toBeVisible()
  await expect(explain).toContainText('session-captured engine evidence')
  await explain.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(explain).toContainText('No explanation yet. Use the latest real engine result when one is available.')
})

test('Verify replays a counterexample created from visual rule controls in the Circuit tab', async ({ page }) => {
  await openWorkspaceTab(page, 'Verify')
  await page.getByRole('button', { name: 'Load half-adder example', exact: true }).click()
  await page.getByRole('button', { name: 'Selected signal stays high', exact: true }).click()
  await page.getByRole('button', { name: 'Check correctness', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Replay counterexample in Circuit', exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Replay counterexample in Circuit', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Circuit', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.status-note')).toContainText('Replaying engine counterexample inputs in Circuit')
  await expect(page.locator('[data-component-id="C1"] .toggle-target')).toHaveAttribute('aria-label', /is [01X]/)
  await expect(page.locator('[data-component-id="C2"] .toggle-target')).toHaveAttribute('aria-label', /is [01X]/)
})

test('Explain actions bind the selected real simulation evidence', async ({ page }) => {
  await openWorkspaceTab(page, 'Verify')
  await page.getByRole('button', { name: 'Load half-adder example', exact: true }).click()
  await page.getByRole('button', { name: 'Check correctness', exact: true }).click()
  await expect(page.locator('.verify-result')).toBeVisible()

  await openWorkspaceTab(page, 'Circuit')
  const explainSimulation = page.getByRole('button', { name: 'Explain this simulation', exact: true })
  await expect(explainSimulation).toBeVisible()
  await explainSimulation.click()
  await expect(page.getByRole('tab', { name: 'Explain', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByLabel('Explanation workspace')).toContainText('Ready to explain: circuit simulation')
})

test('FSM builds the traffic-light example, simulates, and verifies through visual controls', async ({ page }) => {
  await openWorkspaceTab(page, 'FSM')
  const editor = page.getByLabel('FSM editor')
  const simulate = editor.getByRole('button', { name: 'Simulate', exact: true })

  await expect(page.getByText(/Load the traffic-light example/)).toBeVisible()
  await expect(page.getByTitle(/set of states the machine can enter/)).toBeVisible()
  await editor.getByRole('button', { name: 'Load Example', exact: true }).click()
  await simulate.click()
  await expect(page.getByRole('img', { name: 'FSM state graph' })).toBeVisible()
  await expect(editor.getByText(/8 cycles/)).toBeVisible()
  await expect(editor.getByText(/final state north_green/)).toBeVisible()
  await expect(page.locator('[data-transition-index="5"]')).toHaveAttribute('stroke', '#34c98e')

  await editor.getByRole('button', { name: 'Reachable states', exact: true }).click()
  await expect(editor.getByText(/Reachable from north_green/)).toBeVisible()
  await editor.getByRole('button', { name: /Use “never both high” rule/ }).click()
  await editor.getByRole('button', { name: 'Check invariant', exact: true }).click()
  await expect(editor.locator('.verdict-chip')).toHaveText('PASS')

  const transitions = editor.getByLabel('FSM transitions').locator('.issue-row')
  await transitions.nth(2).getByLabel('north_green output').selectOption('1')
  await expect(editor.locator('.verify-result')).toHaveCount(0)
  await editor.getByRole('button', { name: 'Check invariant', exact: true }).click()
  await expect(editor.locator('.verdict-chip')).toHaveText('FAIL')
  await editor.getByRole('button', { name: 'Replay FSM verification counterexample', exact: true }).click()
  await expect(editor.getByText(/^\d+ cycles$/)).toBeVisible()
})

test('FSM simulation sends its own real trace to Explain', async ({ page }) => {
  await openWorkspaceTab(page, 'FSM')
  const editor = page.getByLabel('FSM editor')
  await editor.getByRole('button', { name: 'Load Example', exact: true }).click()
  await editor.getByRole('button', { name: 'Simulate', exact: true }).click()
  await expect(editor.getByText(/8 cycles/)).toBeVisible()
  await editor.getByRole('button', { name: 'Explain this simulation', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Explain', exact: true })).toHaveAttribute('aria-selected', 'true')
  const explain = page.getByLabel('Explanation workspace')
  await expect(explain).toContainText('Ready to explain: latest FSM simulation')
  await explain.getByRole('button', { name: 'Explain latest result', exact: true }).click()
  await expect(explain.locator('.explain-result')).toContainText('FSM simulation')
})

test('FSM visual builder blocks conflicting transitions before an engine request', async ({ page }) => {
  await openWorkspaceTab(page, 'FSM')
  const editor = page.getByLabel('FSM editor')
  await editor.getByRole('button', { name: 'Load Example', exact: true }).click()
  await editor.getByRole('button', { name: 'Add transition', exact: true }).click()
  await expect(editor.getByRole('alert')).toContainText(/overlap from north_green/)
  await expect(editor.getByRole('button', { name: 'Simulate', exact: true })).toBeDisabled()
})

test('Fault Lab configures a stuck-at experiment and batch through visual controls', async ({ page }) => {
  await openWorkspaceTab(page, 'Faults')
  const setup = page.getByLabel('Fault setup')
  const runExperiment = setup.getByRole('button', { name: '3. Run detection experiment', exact: true })

  await expect(page.getByText(/Inject a controlled change into a copy of a circuit or state machine/)).toBeVisible()
  await expect(page.getByTitle(/detected faults divided by completed experiments/)).toBeVisible()
  await setup.getByRole('button', { name: 'Load Example', exact: true }).click()
  await expect(setup.getByLabel('Circuit fault type')).toHaveValue('stuck_at')
  await expect(setup.getByLabel('Fault component target')).toHaveValue('C4')
  await expect(setup.getByLabel('Fault input pin')).toHaveValue('a')
  await expect(setup.getByLabel('Stuck fault value')).toHaveValue('1')
  await expect(setup.getByLabel('Fault property rule')).toHaveValue('never_both')
  await expect(setup.getByLabel('Fault JSON', { exact: true })).toHaveCount(0)
  await runExperiment.click()
  const diagnosis = page.getByLabel('Diagnosis report')
  await expect(diagnosis).toBeVisible()
  await expect(diagnosis.locator('.verdict-chip')).toHaveText('DETECTED')
  await expect(diagnosis).toContainText('P-circuit-ui')
  await expect(diagnosis).toContainText('PASS')
  await expect(diagnosis).toContainText('FAIL')

  await setup.getByRole('button', { name: 'Add fault to batch', exact: true }).click()
  const batch = page.getByLabel('Batch fault coverage')
  await expect(batch).toContainText('F-sa-carry-a — stuck at')
  await batch.getByRole('button', { name: 'Run batch coverage', exact: true }).click()
  const coverage = page.getByLabel('Fault coverage report')
  await expect(coverage).toContainText('1/1 detected among completed')
  await expect(coverage).toContainText('0 failed')
  await expect(coverage.getByText('DETECTED', { exact: true })).toBeVisible()

  await setup.getByRole('button', { name: 'Traffic-light FSM', exact: true }).click()
  await expect(setup.getByLabel('FSM fault type')).toHaveValue('transition_redirect')
  await runExperiment.click()
  await expect(diagnosis.locator('.verdict-chip')).toHaveText('DETECTED')
  await setup.getByRole('button', { name: 'Search repairs', exact: true }).click()
  const repairs = page.getByLabel('Repair results')
  await expect(repairs).toContainText('RE-VERIFIED')

  await diagnosis.getByRole('button', { name: 'Explain this result', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Explain', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByLabel('Explanation workspace')).toContainText('Ready to explain: latest fault experiment')
})

test('Fault batch coverage requires a nominally passing visual property', async ({ page }) => {
  await openWorkspaceTab(page, 'Faults')
  const setup = page.getByLabel('Fault setup')
  await setup.getByRole('button', { name: 'Load Example', exact: true }).click()
  await setup.getByLabel('Fault property rule').selectOption('is_high')
  await setup.getByRole('button', { name: 'Add fault to batch', exact: true }).click()
  await page.getByRole('button', { name: 'Run batch coverage', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('must PASS on the original model')
  await expect(page.getByLabel('Fault coverage report')).toHaveCount(0)
})

test('Sparky answers a grounded question through its visible chat controls', async ({ page }) => {
  await page.getByRole('button', { name: 'Open chat with Sparky' }).click()
  await page.getByLabel('Ask Sparky a question').fill('what is a flip-flop?')
  await page.getByRole('button', { name: 'Ask', exact: true }).click()
  await expect(page.locator('.sparky-msg-sparky').last()).toContainText(/flip-flop/i)
  await expect(page.locator('.sparky-badge-grounded').last()).toBeVisible()
})

test('visuals dashboard renders its empty-session layout independently', async ({ page }) => {
  await openWorkspaceTab(page, 'Visuals')
  await expect(page.locator('.stat-tile')).toHaveCount(4)
  await expect(page.locator('.pipeline-stage')).toHaveCount(9)
  await expect(page.locator('.donut-seg').first()).toBeVisible()
})

test('API contract: invalid input returns the documented error envelope', async ({ request }) => {
  const response = await request.post('/api/8086/run', {
    data: { source: 'FLY AX, 1', max_steps: 10 },
  })
  expect(response.status()).toBe(400)
  const body = await response.json()
  expect(body.detail.code).toBe('ASM_ERROR')
  expect(body.detail.category).toBe('UNKNOWN_MNEMONIC')
  expect(typeof body.detail.message).toBe('string')
})

test('API contract: unknown route remains a 404', async ({ request }) => {
  const response = await request.get('/api/nonexistent')
  expect(response.status()).toBe(404)
})
