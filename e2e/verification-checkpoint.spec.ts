import { test, expect, type Page } from '@playwright/test';

// Verification checkpoint (H + gate 1 + gate 2) and synthesis in parts, in the real app with every
// model, search and page-fetch response mocked. No paid API is called.

test.skip(({ browserName }) => browserName !== 'chromium', 'mocked-run tests use Chromium only');

type Verdict = Record<string, unknown> | 'error';
type Scenario = {
  /** the Overseer's answer at each checkpoint, in order (the last one repeats) */
  verdicts: Verdict[];
  /** red-team gaps after round 1 (a second research round, then a second checkpoint) */
  gapsAfterRound1?: Array<{ name: string; task: string; query: string }>;
  /** characters above which the mocked provider answers 400 context_length_exceeded */
  contextLimitChars?: number;
  /** extra text in every research search result (to make the evidence long) */
  paddingChars?: number;
};

type Recorder = {
  calls: Array<{ at: number; kind: string; input: string }>;
  unknown: string[];
};

const ok = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

const installMocks = async (page: Page, scenario: Scenario): Promise<Recorder> => {
  const rec: Recorder = { calls: [], unknown: [] };
  let agentCounter = 0;
  let overseerCalls = 0;
  let critiques = 0;

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/openai/responses') {
      const body = request.postDataJSON();
      const input = String(body.input || '');
      const reply = (text: string, extra: Record<string, unknown> = {}) => route.fulfill(ok({ model: body.model, output_text: text, usage: { input_tokens: 2000, output_tokens: 400 }, ...extra }));
      const note = (kind: string) => rec.calls.push({ at: Date.now(), kind, input });

      if (scenario.contextLimitChars && input.length > scenario.contextLimitChars) {
        note('refused');
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Your input exceeds the context window of this model. Please adjust your input and try again.', type: 'invalid_request_error', code: 'context_length_exceeded' } }) });
      }
      if (Array.isArray(body.tools)) {
        if (/Find these facts about/.test(input)) {
          note('check-search');
          return reply('Verification result: the Zephyr Accord was signed on 3 March 2031 in Reykjavik ([Registry](https://registry.example/zephyr)).', { output: [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'web_search_call' }] });
        }
        note('research-search');
        const padding = scenario.paddingChars ? ` ${'Background sentence carrying no new fact. '.repeat(Math.ceil(scenario.paddingChars / 42))}` : '';
        return reply(`The Zephyr Accord was signed on 3 March 2031 ([Example News](https://news.example/zephyr)). It was signed in Reykjavik ([Example News](https://news.example/zephyr)). Forty-one states signed it ([Wire](https://wire.example/zephyr)).${padding}`, { output: [{ type: 'web_search_call' }, { type: 'web_search_call' }] });
      }
      if (/List EVERY factual claim/.test(input)) {
        note('claims');
        agentCounter += 1;
        const claim = (entity: string, attribute: string, value: string, sourceUrl: string, sentence: string) => ({ entity, attribute, value, sourceUrl, sentence, pageDate: '', answersQuestion: true, kind: 'fact', speaker: '' });
        const claims = [
          claim('Zephyr Accord', 'signing date', '3 March 2031', 'https://news.example/zephyr', 'The Zephyr Accord was signed on 3 March 2031.'),
          claim('Zephyr Accord signing', 'city', 'Reykjavik', 'https://news.example/zephyr', 'It was signed in Reykjavik.'),
          claim('Zephyr Accord', 'number of signatory states', 'forty-one', 'https://wire.example/zephyr', 'Forty-one states signed it.'),
          claim('Borealis Protocol', 'page count', '112', 'https://news.example/zephyr', 'The Borealis Protocol annex runs to 112 pages in the published text.')
        ];
        // the red team's gap search in round 2 brings one new fact
        if (/You are Gap Hunter/.test(input)) claims.push(claim('Zephyr Accord', 'depositary', 'the Government of Iceland', 'https://news.example/zephyr', 'The Government of Iceland is the depositary of the accord.'));
        return reply(JSON.stringify({ claims }));
      }
      if (/You are the Overseer of a research run/.test(input)) {
        note('overseer');
        const verdict = scenario.verdicts[Math.min(overseerCalls, scenario.verdicts.length - 1)];
        overseerCalls += 1;
        if (verdict === 'error') return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { message: 'mock overseer outage' } }) });
        return reply(JSON.stringify(verdict));
      }
      if (/"Red Team" Critic/.test(input)) {
        // findings longer than one request: each part is critiqued, then the part critiques are combined
        if (/CRITIQUES OF THE PARTS/.test(input)) {
          note('critique-combine');
          return reply(JSON.stringify({ isExhaustive: true, gapAnalysis: 'combined: no gaps', gaps: [], removed: [] }));
        }
        if (/This is PART \d+ OF \d+/.test(input)) {
          note('critique-part');
          return reply(JSON.stringify({ isExhaustive: true, gapAnalysis: 'part read: no gaps', established: 'Forty-one signatory states (https://wire.example/zephyr).', gaps: [] }));
        }
        note('critique');
        critiques += 1;
        const gaps = critiques === 1 ? (scenario.gapsAfterRound1 || []) : [];
        return reply(JSON.stringify({ isExhaustive: gaps.length === 0, gapAnalysis: gaps.length ? 'one gap' : 'no gaps', gaps }));
      }
      if (/You are preparing evidence notes for the writer/.test(input)) {
        note('digest');
        return reply('Evidence notes: Zephyr Accord signed 3 March 2031 (https://news.example/zephyr); signing city Reykjavik NOT CONFIRMED; forty-one signatory states CONFIRMED (https://wire.example/zephyr).');
      }
      if (/Chief Intelligence Officer/.test(input)) {
        note('synthesis');
        return reply(JSON.stringify({ schemaVersion: 1, title: 'Zephyr Accord: what was signed', summary: 'Mock report summary.', sections: [{ title: 'Direct Answer', content: 'Forty-one states signed the accord https://wire.example/zephyr', sources: ['https://wire.example/zephyr'] }], visualizations: [], provenance: { totalSources: 1, methodAudit: 'mock' } }));
      }
      if (/independent reviewer/.test(input)) {
        note('validation');
        return reply(JSON.stringify({ isValid: true, issues: [] }));
      }
      if (/sectors/.test(input) && /initialQuery/.test(input)) {
        note('sectors');
        return reply(JSON.stringify({ sectors: [
          { name: 'Direct answer: signing', focus: 'When and where the accord was signed', initialQuery: 'Zephyr Accord signing date and place' },
          { name: 'Direct answer: signatories', focus: 'Who signed', initialQuery: 'Zephyr Accord signatory states' }
        ], ideasUsed: [], reasoning: 'mock' }));
      }
      note('other');
      rec.unknown.push(input.slice(0, 160).replace(/\s+/g, ' '));
      return reply('{}');
    }
    if (url.pathname === '/api/open-data/fetch') {
      const target = String(request.postDataJSON()?.url || '');
      rec.calls.push({ at: Date.now(), kind: 'page-fetch', input: target });
      // news.example states nothing the claims say; wire.example states the signatory count
      const text = /wire\.example/.test(target)
        ? `<html><body><p>${'The wire service reports on treaty news every day of the week. '.repeat(6)}</p><p>Forty-one states signed it at the ceremony, the wire reported.</p></body></html>`
        : `<html><body><p>${'This page talks about weather and travel and has nothing on the treaty. '.repeat(8)}</p></body></html>`;
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: text });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not mocked' }) });
  });
  return rec;
};

const QUESTION = 'When and where was the Zephyr Accord signed, and how many states signed it?';

const YES: Verdict = {
  worthAnotherRound: true,
  reasoning: 'The signing date and city are the heart of the question and no page read so far confirms them.',
  verifiedSummary: 'Forty-one signatory states is confirmed on the wire page.',
  lackingSummary: 'The signing date and the city are stated by one source but not confirmed.',
  queries: [{ query: 'Zephyr Accord signing date and city', covers: ['k1'] }],
  skip: [{ ids: ['k2'], reason: 'the protocol page count does not matter to the question' }]
};
const NO: Verdict = {
  worthAnotherRound: false,
  reasoning: 'The confirmed signatory count answers the main question; the rest is minor and unlikely to be settled by a search.',
  verifiedSummary: 'Forty-one signatory states is confirmed.',
  lackingSummary: 'Date and city are unconfirmed.',
  queries: [],
  skip: []
};

const start = async (page: Page, options: { countdownSeconds?: number; alwaysAsk?: boolean } = {}) => {
  await page.addInitScript(({ countdown, alwaysAsk }) => {
    // keep every progress-log line (the log panel is replaced by the report when the run ends)
    (window as any).__logLines = [];
    new MutationObserver((mutations) => {
      for (const m of mutations) m.addedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        const entries = node.matches?.('[data-testid="log-entry"]') ? [node] : Array.from(node.querySelectorAll?.('[data-testid="log-entry"]') || []);
        entries.forEach((el) => (window as any).__logLines.push(el.textContent || ''));
      });
    }).observe(document, { childList: true, subtree: true });
    try {
      window.localStorage.setItem('overseer_provider', 'openai');
      if (countdown || alwaysAsk) {
        const key = 'overseer_run_config';
        const current = JSON.parse(window.localStorage.getItem(key) || '{}');
        window.localStorage.setItem(key, JSON.stringify({ ...current, ...(countdown ? { checkpointCountdownSeconds: countdown } : {}), ...(alwaysAsk ? { checkpointAlwaysAsk: true } : {}) }));
      }
    } catch (_) { /* ignore */ }
  }, { countdown: options.countdownSeconds || 0, alwaysAsk: options.alwaysAsk === true });
  await page.goto('/');
  await page.getByTestId('search-input').fill(QUESTION);
  await page.getByTestId('start-search').click();
};

const logText = async (page: Page) => (await page.evaluate(() => ((window as any).__logLines as string[]).join('\n')));
const countKind = (rec: Recorder, kind: string) => rec.calls.filter((c) => c.kind === kind).length;

test.describe('verification checkpoint', () => {
  test.setTimeout(90_000);

  test('gate 2 dialog pauses the run; "Approve more" runs the optimised round once and the report records it', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [YES] });
    await start(page);

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(dialog).toHaveAttribute('role', 'dialog');
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(page.getByRole('heading', { name: /The Overseer thinks another round of sleuth work may be worth it — but it's your dime/ })).toBeVisible();
    await expect(page.getByTestId('checkpoint-verified')).toHaveText('Forty-one signatory states is confirmed on the wire page.');
    await expect(page.getByTestId('checkpoint-lacking')).toHaveText('The signing date and the city are stated by one source but not confirmed.');
    await expect(page.getByTestId('checkpoint-reasoning')).toContainText('heart of the question');
    await expect(page.getByTestId('checkpoint-cost-so-far')).toHaveText(/^\$0\.\d+$/);
    // 1 optimised search x the measured average cost of this run's research searches
    const researchSearches = countKind(rec, 'research-search');
    expect(researchSearches).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('checkpoint-estimate')).toHaveText(/^about \$0\.02$/);
    await expect(page.getByTestId('checkpoint-estimate-basis')).toContainText(`1 search x $0.02 (average of the ${researchSearches} research searches run so far in this run`);
    await expect(page.getByTestId('checkpoint-countdown')).toContainText('= stop and write the report');
    await expect(page.getByTestId('checkpoint-remaining')).toHaveText(/^(2:00|1:5\d)$/);
    await expect(page.getByTestId('checkpoint-queries')).toContainText('Zephyr Accord signing date and city');
    await expect(page.getByTestId('checkpoint-skipped')).toContainText('the protocol page count does not matter to the question');
    await expect(page.getByTestId('checkpoint-stop')).toHaveText('Stop — write report');
    await expect(page.getByTestId('checkpoint-approve')).toContainText('Approve more');

    // H: many agents, one pooled set, no verification search before the gates; one Overseer call
    expect(countKind(rec, 'check-search')).toBe(0);
    expect(countKind(rec, 'overseer')).toBe(1);
    const log = await logText(page);
    expect(log).toContain('This agent launches no verification search');
    expect(log).toMatch(/pooled claim check: \d+ new claims from every agent/);
    expect(log).toContain('gate 1: the Overseer says another verification round may be worth it');
    expect(log).toContain('gate 2: ask the user (run paused)');

    // the run is genuinely paused: nothing is sent while the dialog is open
    const before = rec.calls.length;
    await page.waitForTimeout(2500);
    expect(rec.calls.length).toBe(before);
    await expect(page.getByTestId('checkpoint-remaining')).toHaveText(/^1:5\d$/);

    if (process.env.CHECKPOINT_SHOTS) await page.screenshot({ path: `${process.env.CHECKPOINT_SHOTS}/dialog-desktop.png` });
    await page.getByTestId('checkpoint-approve').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    if (process.env.CHECKPOINT_SHOTS) {
      await page.getByText('Verification Checkpoints').first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.CHECKPOINT_SHOTS}/report-section.png` });
    }

    expect(countKind(rec, 'check-search')).toBe(1);
    expect(rec.calls.find((c) => c.kind === 'check-search')!.input).toContain('Search for "Zephyr Accord signing date and city"');
    // the writer was given the ledger notes and the check result
    const synthesis = rec.calls.find((c) => c.kind === 'synthesis')!.input;
    expect(synthesis).toContain('VERIFICATION CHECKS (round 1)');
    expect(synthesis).toContain('verification search run (round 1): "Zephyr Accord signing date and city"');
    expect(synthesis).toContain('verification search NOT run: left out of the verification round by the Overseer: the protocol page count does not matter to the question');
    // and the report says what was decided, whatever the writer wrote
    const section = page.getByText('Verification Checkpoints').first();
    await expect(section).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).toContain('another round of verification searches may be worth it');
    expect(body).toContain('Decision: the user approved the round.');
    expect(body).toMatch(/Verification searches run \(1\), actual cost \$0\.03/);
    expect(body).toContain('Left out of the round by the Overseer (1)');
    expect(rec.unknown.filter((u) => /Overseer of a research run|evidence notes/.test(u))).toEqual([]);
  });

  test('"Stop — write report" by keyboard on a phone-sized screen: no searches, report written, unverified facts marked', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    const rec = await installMocks(page, { verdicts: [YES] });
    await start(page);

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });

    // phone: the dialog fits the screen, its body scrolls, and both buttons are on screen
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.y + box.height).toBeLessThanOrEqual(640);
    const scroll = await page.getByTestId('checkpoint-body').evaluate((el) => ({ overflowY: getComputedStyle(el).overflowY, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
    expect(scroll.overflowY).toBe('auto');
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    await expect(page.getByTestId('checkpoint-approve')).toBeInViewport();
    await expect(page.getByTestId('checkpoint-stop')).toBeInViewport();
    await expect(page.getByTestId('checkpoint-countdown')).toBeInViewport();
    const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(pageOverflow).toBeLessThanOrEqual(2);

    // keyboard: focus starts on the dialog (not on a button), Tab stays inside it, Enter activates
    await expect(dialog).toBeFocused();
    const seen: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => ({ inside: Boolean(document.activeElement?.closest('[data-testid="checkpoint-dialog"]')), id: document.activeElement?.getAttribute('data-testid') || document.activeElement?.tagName || '' }));
      expect(info.inside).toBe(true);
      seen.push(info.id);
    }
    expect(seen).toContain('checkpoint-stop');
    expect(seen).toContain('checkpoint-approve');
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="checkpoint-dialog"]')))).toBe(true);
    if (process.env.CHECKPOINT_SHOTS) await page.screenshot({ path: `${process.env.CHECKPOINT_SHOTS}/dialog-phone-360x640.png` });
    await page.getByTestId('checkpoint-stop').focus();
    await page.keyboard.press('Enter');

    await expect(dialog).toBeHidden();
    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'check-search')).toBe(0);
    expect(countKind(rec, 'critique')).toBe(0); // straight to the report: no red-team round after a stop
    const synthesis = rec.calls.find((c) => c.kind === 'synthesis')!.input;
    expect(synthesis).toContain('verification search NOT run: the user chose "Stop — write report" at the verification checkpoint');
    const body = await page.locator('body').innerText();
    expect(body).toContain('Verification Checkpoints');
    expect(body).toContain('Decision: the user chose "Stop — write report".');
    expect(body).toMatch(/NOT VERIFIED BY SEARCH \(\d+ facts; treat each as not confirmed\)/);
    expect(body).toContain('Zephyr Accord: signing date = "3 March 2031"');
  });

  test('no answer before the countdown ends: the run stops and writes the report', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [YES] });
    await start(page, { countdownSeconds: 4 });

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('checkpoint-remaining')).toHaveText(/^0:0[0-4]$/);
    const shownAt = Date.now();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    expect(Date.now() - shownAt).toBeGreaterThan(2000);
    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'check-search')).toBe(0);
    const log = await logText(page);
    expect(log).toContain('gate 2: no answer in 4s');
    const body = await page.locator('body').innerText();
    expect(body).toContain('Decision: nobody answered within 4 seconds, so the run stopped and wrote the report.');
    expect(rec.calls.find((c) => c.kind === 'synthesis')!.input).toContain('verification search NOT run: nobody answered the verification checkpoint before its countdown ended');
  });

  test('gate 1 "no": no dialog, straight to the report, with the Overseer\'s reason in the log and the report', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [NO] });
    await start(page);

    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('checkpoint-dialog')).toHaveCount(0);
    expect(countKind(rec, 'overseer')).toBe(1);
    expect(countKind(rec, 'check-search')).toBe(0);
    expect(countKind(rec, 'critique')).toBe(0);
    const log = await logText(page);
    expect(log).toContain('gate 1: the Overseer says another verification round is NOT worth its cost');
    expect(log).toContain("Overseer's reason: The confirmed signatory count answers the main question");
    const body = await page.locator('body').innerText();
    expect(body).toContain('Verification Checkpoints');
    expect(body).toContain('another round of verification searches is NOT worth its cost. Its reasoning: The confirmed signatory count answers the main question');
    expect(body).toContain('The user was not asked, because the Overseer said no.');
    expect(rec.calls.find((c) => c.kind === 'synthesis')!.input).toContain('verification search NOT run: the Overseer judged another verification round not worth its cost');
  });

  test('approve, then the gates repeat after the next research round; a failed Overseer call is shown, not hidden', async ({ page }) => {
    const rec = await installMocks(page, {
      verdicts: [YES, 'error'],
      gapsAfterRound1: [{ name: 'Depositary', task: 'Find who holds the accord', query: 'Zephyr Accord depositary' }]
    });
    await start(page);

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('checkpoint-approve').click();
    await expect(dialog).toBeHidden();

    // round 2 (the red team's gap search) brings new unconfirmed facts: the gates run again
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'overseer')).toBe(2);
    expect(countKind(rec, 'check-search')).toBe(1);
    await expect(page.getByTestId('checkpoint-queries')).toContainText('Zephyr Accord depositary');
    await expect(page.getByTestId('checkpoint-overseer-error')).toContainText("The Overseer's judgement call failed");
    await expect(page.getByTestId('checkpoint-overseer-error')).toContainText('mock overseer outage');
    // the estimate now uses the verification search measured in round 1
    await expect(page.getByTestId('checkpoint-estimate-basis')).toContainText('average of the 1 verification search already run in this run');
    // facts searched in round 1 are not asked for again
    await expect(page.getByTestId('checkpoint-queries')).not.toContainText('signing date');
    await page.getByTestId('checkpoint-stop').click();

    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'check-search')).toBe(1);
    const body = await page.locator('body').innerText();
    expect(body).toContain('Verification checkpoint, round 1');
    expect(body).toContain('Verification checkpoint, round 2');
    expect(body).toContain("The Overseer's judgement call failed");
  });

  test('New Search while the dialog is open cancels the run and closes the dialog', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [YES] });
    await start(page, { countdownSeconds: 5 });
    await expect(page.getByTestId('checkpoint-dialog')).toBeVisible({ timeout: 60_000 });
    await page.evaluate(() => (document.querySelector('[data-testid="new-search"]') as HTMLElement).click());
    await expect(page.getByTestId('checkpoint-dialog')).toHaveCount(0);
    await expect(page.getByTestId('search-input')).toBeVisible();
    const after = rec.calls.length;
    await page.waitForTimeout(6500); // past the countdown: the cancelled run must not wake up and write a report
    expect(rec.calls.length).toBe(after);
    await expect(page.getByText('Zephyr Accord: what was signed')).toHaveCount(0);
  });

  test('the countdown is a visible setting, default 120 seconds', async ({ page }) => {
    await installMocks(page, { verdicts: [NO] });
    await page.goto('/');
    await page.getByTitle('Configure API Key').click();
    const field = page.getByTestId('checkpoint-countdown-setting');
    await field.scrollIntoViewIfNeeded();
    await expect(field).toBeVisible();
    await expect(field).toHaveValue('120');
    await expect(page.getByText('VERIFICATION CHECKPOINT', { exact: true })).toBeVisible();
  });

  test('"Always ask me" is a visible setting next to the countdown, off by default', async ({ page }) => {
    await installMocks(page, { verdicts: [NO] });
    await page.goto('/');
    await page.getByTitle('Configure API Key').click();
    const box = page.getByTestId('checkpoint-always-ask-setting');
    await box.scrollIntoViewIfNeeded();
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await expect(page.getByText('ALWAYS ASK ME', { exact: true })).toBeVisible();
    await box.check();
    await expect(box).toBeChecked();
  });

  test('"Always ask me" ON: an Overseer "no" still opens the dialog with its reasoning; "Approve more" runs the searches', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [NO] });
    await start(page, { alwaysAsk: true });

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole('heading', { name: /The Overseer thinks another round of sleuth work is NOT worth it — but it's your dime/ })).toBeVisible();
    await expect(page.getByTestId('checkpoint-always-ask-note')).toContainText('"Always ask me" is on');
    await expect(page.getByTestId('checkpoint-reasoning')).toContainText('The confirmed signatory count answers the main question');
    await expect(page.getByTestId('checkpoint-estimate')).toHaveText(/^about \$0\.\d+$/);
    await expect(page.getByTestId('checkpoint-estimate-basis')).toContainText(/\d+ search(es)? x \$0\.02/);
    await expect(page.getByTestId('checkpoint-remaining')).toHaveText(/^(2:00|1:5\d)$/);
    const queryCount = await page.getByTestId('checkpoint-queries').locator('li').count();
    expect(queryCount).toBeGreaterThanOrEqual(1);
    // paused: nothing is searched while the dialog is open
    const before = rec.calls.length;
    await page.waitForTimeout(1500);
    expect(rec.calls.length).toBe(before);
    expect(countKind(rec, 'check-search')).toBe(0);

    await page.getByTestId('checkpoint-approve').click();
    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'check-search')).toBe(queryCount);
    expect(rec.calls.find((c) => c.kind === 'overseer')!.input).toContain('The user has chosen to be asked either way');
    const log = await logText(page);
    expect(log).toContain('gate 1: the Overseer says another verification round is NOT worth its cost');
    expect(log).toContain('"Always ask me" is on, so the decision goes to the user');
    expect(log).toContain('gate 2: the user approved the round');
    const body = await page.locator('body').innerText();
    expect(body).toContain('another round of verification searches is NOT worth its cost. Its reasoning: The confirmed signatory count answers the main question');
    expect(body).toContain('The user was asked anyway, because the "Always ask me" setting is on. Decision: the user approved the round.');
  });

  test('"Always ask me" ON: no answer before the countdown ends stops the run and writes the report', async ({ page }) => {
    const rec = await installMocks(page, { verdicts: [NO] });
    await start(page, { alwaysAsk: true, countdownSeconds: 4 });

    const dialog = page.getByTestId('checkpoint-dialog');
    await expect(dialog).toBeVisible({ timeout: 60_000 });
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    expect(countKind(rec, 'check-search')).toBe(0);
    expect(await logText(page)).toContain('gate 2: no answer in 4s');
    const body = await page.locator('body').innerText();
    expect(body).toContain('The user was asked anyway, because the "Always ask me" setting is on. Decision: nobody answered within 4 seconds, so the run stopped and wrote the report.');
  });
});

test.describe('PHASE 4 synthesis longer than the model accepts', () => {
  test.setTimeout(90_000);

  test('context_length_exceeded no longer stops the run: the evidence is condensed in parts and the report says so', async ({ page }) => {
    // every research result carries 30,000 characters; the mocked provider refuses inputs over 40,000
    const rec = await installMocks(page, { verdicts: [NO], contextLimitChars: 40_000, paddingChars: 30_000 });
    await start(page);

    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('run-error-banner')).toHaveCount(0);
    expect(countKind(rec, 'refused')).toBeGreaterThanOrEqual(1);
    expect(countKind(rec, 'digest')).toBeGreaterThanOrEqual(2);
    // every research result was read in full by some part
    const digested = rec.calls.filter((c) => c.kind === 'digest').map((c) => c.input).join('\n');
    expect((digested.match(/Background sentence carrying no new fact\. /g) || []).length).toBeGreaterThanOrEqual(2 * Math.ceil(30_000 / 42));
    const log = await logText(page);
    expect(log).toContain("SYNTHESIS: the provider refused the writer's input");
    expect(log).toMatch(/SYNTHESIS IN PARTS \(pass 1\)/);
    const body = await page.locator('body').innerText();
    expect(body).toContain('How This Report Was Written');
    expect(body).toContain('Nothing was truncated');
  });

  test('red-team critique: findings longer than the model accepts are read in parts and combined, and the log and report say so', async ({ page }) => {
    // every research result carries 30,000 characters; the mocked provider refuses inputs over 40,000
    const rec = await installMocks(page, { verdicts: [YES, NO], contextLimitChars: 40_000, paddingChars: 30_000 });
    await start(page);
    await expect(page.getByTestId('checkpoint-dialog')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('checkpoint-approve').click();

    await expect(page.getByText('Zephyr Accord: what was signed').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('run-error-banner')).toHaveCount(0);
    expect(countKind(rec, 'critique-part')).toBeGreaterThanOrEqual(2);
    expect(countKind(rec, 'critique-combine')).toBe(1);
    // every research result was read in full by some part of the critique
    const critiqued = rec.calls.filter((c) => c.kind === 'critique-part').map((c) => c.input).join('\n');
    expect((critiqued.match(/Background sentence carrying no new fact\. /g) || []).length).toBeGreaterThanOrEqual(2 * Math.ceil(30_000 / 42));
    const log = await logText(page);
    expect(log).toContain('RED TEAM: the provider refused the input');
    expect(log).toMatch(/RED TEAM IN PARTS: [\d,]+ characters of findings/);
    expect(log).toMatch(/RED TEAM IN PARTS: \d+ part critiques listed 0 gaps in all; combined into 0\./);
    const body = await page.locator('body').innerText();
    expect(body).toContain('How The Red Team Read The Findings');
    expect(body).toContain('the critiques of the parts were combined into one');
  });
});
