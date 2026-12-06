import { expect, test, type Page } from '@playwright/test'

/**
 * Real user workflows across the workspace. Every test receives Playwright's
 * isolated page/context fixture; no test depends on activity from another.
 */

const WORKSPACE_TABS = ['Circuit', '8086 CPU', 'Verify', 'FSM', 'Faults', 'Explain', 'Visuals'] as const

async function openWorkspaceTab(page: Page, name: (typeof WORKSPACE_TABS)[number]): Promise<void> {
  const tab = page.getByRole('tab', { name, exact: true })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('tablist', { name: 'Workspace views' })).toBeVisible()
})

test('workspace loads its tabs and mascot', async ({ page }) => {
  for (const name of WORKSPACE_TABS) {
    await expect(page.getByRole('tab', { name, exact: true })).toBeVisible()
  }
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

test('8086 runs the supplied program to HLT', async ({ page }) => {
  await openWorkspaceTab(page, '8086 CPU')
  await page.getByRole('button', { name: /Run$/ }).click()
  await expect(page.locator('.trace-table')).toBeVisible()
  await expect(page.locator('body')).toContainText('HLT')
})

test('Verify shows PASS then a FAIL counterexample and shares verified evidence with Explain', async ({ page }) => {
  await openWorkspaceTab(page, 'Verify')
  const expression = page.getByLabel('Property expression')
  const verify = page.getByRole('button', { name: 'Verify', exact: true })

  await expression.fill('!(sum & carry_out)')
  await verify.click()
  await expect(page.locator('.verdict-chip')).toHaveText('PASS')

  await expression.fill('sum')
  await expect(page.locator('.verify-result')).toHaveCount(0)
  await verify.click()
  await expect(page.locator('.verdict-chip')).toHaveText('FAIL')
  await expect(page.getByRole('heading', { name: 'Counterexample' })).toBeVisible()

  await openWorkspaceTab(page, 'Explain')
  await expect(page.getByText(/Latest session engine result: latest verification result/)).toBeVisible()
  await expect(page.getByLabel('Explanation kind')).toHaveValue('verification')
  await page.getByRole('button', { name: 'Explain', exact: true }).click()
  await expect(page.locator('.explain-result')).toBeVisible()
  await expect(page.getByText(/The API analyzed client-supplied JSON/)).toBeVisible()
})

test('FSM simulation highlights exact transitions, clears stale output, and replays a counterexample', async ({ page }) => {
  await openWorkspaceTab(page, 'FSM')
  const editor = page.getByLabel('FSM editor')
  const simulate = editor.getByRole('button', { name: 'Simulate', exact: true })

  await simulate.click()
  await expect(page.getByRole('img', { name: 'FSM state graph' })).toBeVisible()
  await expect(editor.getByText(/3 cycles/)).toBeVisible()
  await expect(page.locator('[data-transition-index="4"]')).toHaveAttribute('stroke', '#34c98e')

  await page.getByLabel('Input sequence JSON').fill('[{"x":"0"}]')
  await expect(editor.getByText(/3 cycles/)).toHaveCount(0)
  await simulate.click()
  await expect(editor.getByText(/1 cycles/)).toBeVisible()
  await expect(page.locator('[data-transition-index="1"]')).toHaveAttribute('stroke', '#34c98e')

  await editor.getByRole('button', { name: 'Reachable states', exact: true }).click()
  await expect(editor.getByText(/Reachable from A/)).toBeVisible()
  await editor.getByRole('button', { name: 'Verify', exact: true }).click()
  await expect(editor.locator('.verdict-chip')).toHaveText('FAIL')
  await editor.getByRole('button', { name: /Replay counterexample/ }).click()
  await expect(editor.getByText(/^\d+ cycles$/)).toBeVisible()
})

test('FSM editor rejects incomplete JSON before running an engine request', async ({ page }) => {
  await openWorkspaceTab(page, 'FSM')
  const editor = page.getByLabel('FSM editor')
  await page.getByLabel('FSM JSON').fill('{"fsm_schema_version":1}')
  await expect(editor.getByText(/JSON problem:/)).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Simulate', exact: true })).toBeDisabled()
})

test('Fault Lab requires properties, separates failed batch rows, and sends its experiment to Explain', async ({ page }) => {
  await openWorkspaceTab(page, 'Faults')
  const setup = page.getByLabel('Fault setup')
  const runExperiment = setup.getByRole('button', { name: 'Run detection experiment', exact: true })

  await runExperiment.click()
  await expect(setup.getByText(/Enter a detection invariant/)).toBeVisible()

  await setup.getByRole('button', { name: 'FSM (paste JSON below)', exact: true }).click()
  await runExperiment.click()
  const diagnosis = page.getByLabel('Diagnosis report')
  await expect(diagnosis).toBeVisible()
  await expect(diagnosis.locator('.verdict-chip')).toHaveText('DETECTED')

  const validFault = JSON.parse(await page.getByLabel('Fault JSON', { exact: true }).inputValue()) as Record<string, unknown>
  await page.getByLabel('Batch fault JSON array').fill(JSON.stringify([
    validFault,
    { id: 'F-invalid', fault_schema_version: 1, operator: 'not_a_fault', target: {}, params: {} },
  ]))
  await setup.getByRole('button', { name: 'Run batch coverage', exact: true }).click()
  const coverage = page.getByLabel('Fault coverage report')
  await expect(coverage).toContainText('1/1 detected among completed')
  await expect(coverage).toContainText('1 failed')
  await expect(coverage.getByText('FAILED', { exact: true })).toBeVisible()

  await setup.getByRole('button', { name: 'Search repairs', exact: true }).click()
  await expect(page.getByLabel('Repair results')).toContainText('RE-VERIFIED')

  await openWorkspaceTab(page, 'Explain')
  await expect(page.getByText(/Latest session engine result: latest fault experiment/)).toBeVisible()
  await expect(page.getByLabel('Explanation kind')).toHaveValue('fault_experiment')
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
