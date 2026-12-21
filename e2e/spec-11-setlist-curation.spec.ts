import { expect, type Locator, type Page, test } from '@playwright/test';
import type { Setlist } from '../src/model/types';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const PROJECT = 'Zebra Rehearsal';
const OTHER_PROJECT = 'Alto Rehearsal';
const BOOK = 'Synthetic Rehearsal Book';
const DESTINATION = 'Friday Gig';
const LOCAL_ID = 'curation-local';
const AWAY_ID = 'curation-away';
const MULTI = 'Three-Page Suite';
const START = 'One Page Interlude';
const DUPLICATE = 'Duplicate Theme';
const ALTERNATE = 'Alternate Edition';
const DB_MODULE = '/src/storage/db.ts';
type DbModule = typeof import('../src/storage/db');

async function activate(locator: Locator, hasTouch: boolean) {
  if (hasTouch) await locator.tap();
  else await locator.click();
}

async function importGig(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Skip First-Time Setup' }).click();
  await page.getByTestId('import-open-btn').click();
  await page
    .getByTestId('import-file-input')
    .setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Close', { exact: true }).click();
}

// Only supplement the imported metadata: the actual charts, editions and PDF bytes come
// from the committed fixtures. Seed states the current editor cannot create (project-linked
// homonyms) and a tiny calibrated Book using the same physical PDF, then hydrate normally.
async function prepareLibrary(page: Page, empty = false) {
  await importGig(page);
  const fixture = await page.evaluate(
    async ({ module, empty, project, other, book, destination, localId, awayId }) => {
      const { db, putBook, putChart, putPdfFile, putProject, putSetlist } = (await import(
        module
      )) as DbModule;
      const charts = await db.charts.toArray();
      const [pdf] = await db.pdfFiles.toArray();
      const [gig] = await db.setlists.toArray();
      const atPage = (pageNumber: number) => {
        const chart = charts.find((c) => (c.pdfPages?.[0] ?? c.pdfStartPage) === pageNumber);
        if (!chart) throw new Error(`Imported chart missing at PDF page ${pageNumber}`);
        return chart;
      };
      const alternate = atPage(13);
      const standard = atPage(12);
      const multi = atPage(8);
      const start = atPage(7);
      if (
        !pdf ||
        !gig ||
        alternate.label !== 'Alternate Edition' ||
        standard.songId !== alternate.songId
      ) {
        throw new Error('Unexpected synthetic gig import');
      }
      if (empty) {
        await db.setlists.clear();
      } else {
        const bookId = 'book:curation-synthetic';
        const projectIds = ['curation-project'];
        await putProject({ id: projectIds[0], name: project });
        await putProject({ id: 'curation-away-project', name: other });
        await putBook({ id: bookId, title: book, projectIds, updatedAt: 1 });
        await putPdfFile({
          ...pdf,
          bookId,
          kind: 'fakebook',
          pageAnchors: [{ bookPage: 6, pdfPage: 7 }],
        });
        for (const [chart, bookPage] of [
          [start, 6],
          [multi, 7],
        ] as const) {
          await putChart({
            ...chart,
            pdfId: undefined,
            pdfStartPage: undefined,
            pdfPages: undefined,
            bookId,
            bookPage,
            projectIds,
          });
        }
        for (const chart of [standard, alternate]) await putChart({ ...chart, projectIds });
        await putSetlist({
          id: localId,
          name: destination,
          projectId: projectIds[0],
          items: [{ id: 'curation-opening', kind: 'chart', chartId: atPage(1).id }],
          updatedAt: 1,
        });
        await putSetlist({
          id: awayId,
          name: destination,
          projectId: 'curation-away-project',
          items: [
            { id: 'curation-section', kind: 'section', title: 'Set One' },
            {
              id: 'curation-placeholder',
              kind: 'placeholder',
              title: 'Band Intro',
              note: 'By ear',
            },
          ],
          updatedAt: 1,
        });
      }
      return {
        gigName: gig.name,
        gigId: gig.id,
        standard: standard.id,
        alternate: alternate.id,
        multi: multi.id,
        direct: atPage(5).id,
      };
    },
    {
      module: DB_MODULE,
      empty,
      project: PROJECT,
      other: OTHER_PROJECT,
      book: BOOK,
      destination: DESTINATION,
      localId: LOCAL_ID,
      awayId: AWAY_ID,
    },
  );
  await page.reload();
  await expect(page.getByTestId('song-row').filter({ hasText: 'Call Time Blues' })).toBeVisible();
  return fixture;
}

async function readSetlists(page: Page) {
  return page.evaluate(async (module) => {
    const { db } = (await import(module)) as DbModule;
    return db.setlists.toArray();
  }, DB_MODULE);
}

async function readSetlist(page: Page, id: string) {
  const saved = (await readSetlists(page)).find((list) => list.id === id);
  if (!saved) throw new Error(`Missing setlist ${id}`);
  return saved;
}

async function expectAppend(page: Page, before: Setlist, chartId: string) {
  await expect
    .poll(async () => (await readSetlist(page, before.id)).items.length)
    .toBe(before.items.length + 1);
  const saved = await readSetlist(page, before.id);
  expect(saved.items.slice(0, -1)).toEqual(before.items);
  expect(saved.name).toBe(before.name);
  expect(saved.projectId).toBe(before.projectId);
  const added = saved.items.at(-1);
  expect(added).toEqual({ id: expect.any(String), kind: 'chart', chartId });
  expect(added?.id).toBeTruthy();
  expect(before.items.map(({ id }) => id)).not.toContain(added?.id);
  return saved;
}

async function openSidebar(page: Page) {
  // After a reload, wait for the Library shell before checking its responsive controls.
  await expect(page.getByTestId('library-search-input')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open sidebar menu' });
  if (await menu.isVisible()) await menu.click();
}

async function openSetlist(page: Page, name: string | RegExp) {
  await openSidebar(page);
  await page.getByTestId('setlist-nav-item').filter({ hasText: name }).click();
  await expect(page.getByRole('textbox', { name: 'Setlist Name' })).toBeVisible();
}

async function pressStage(page: Page, hasTouch: boolean, horizontalRatio = 0.5) {
  const box = await page.getByTestId('stage-reader-container').boundingBox();
  if (!box) throw new Error('Stage not visible');
  const x = box.x + box.width * horizontalRatio;
  const y = box.y + box.height / 2;
  if (hasTouch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

async function showHud(page: Page, hasTouch: boolean) {
  const hud = page.getByTestId('stage-hud');
  if (!(await hud.isVisible())) await pressStage(page, hasTouch);
  await expect(hud).toBeVisible();
}

async function openReaderActions(page: Page, hasTouch: boolean) {
  await showHud(page, hasTouch);
  const menu = page.getByTestId('hud-mobile-more-menu');
  if (!(await menu.isVisible()))
    await activate(page.getByRole('button', { name: 'More reader controls' }), hasTouch);
  await expect(menu).toBeVisible();
  return menu;
}

async function openChooser(page: Page, hasTouch: boolean) {
  const menu = await openReaderActions(page, hasTouch);
  const action = menu.getByRole('menuitem', { name: 'Add to Setlist' });
  if (hasTouch) {
    // The menu animates its scale on entry; measure the laid-out hit target.
    const size = await action.evaluate((el) =>
      el instanceof HTMLElement ? Math.min(el.offsetWidth, el.offsetHeight) : 0,
    );
    expect(size).toBeGreaterThanOrEqual(52);
  }
  await activate(action, hasTouch);
  const chooser = page.getByRole('dialog', { name: 'Add to Setlist', exact: true });
  await expect(chooser).toBeVisible();
  await expect(chooser.getByRole('button', { name: 'Add Chart' })).toBeDisabled();
  return chooser;
}

async function closeReaderActions(page: Page, hasTouch: boolean) {
  // The chooser restores focus to its menu item. Dismiss the still-open menu via its backdrop.
  await pressStage(page, hasTouch, 0.35);
  await expect(page.getByTestId('hud-mobile-more-menu')).toBeHidden();
  await showHud(page, hasTouch);
}

async function activeSlide(page: Page) {
  return page.getByTestId('horizontal-scroll-container').evaluate((ribbon) => {
    const left = ribbon.getBoundingClientRect().left;
    const slide = Array.from(ribbon.querySelectorAll<HTMLElement>('[data-reel-slide-index]')).find(
      (candidate) => Math.abs(candidate.getBoundingClientRect().left - left) <= 2,
    );
    return slide ? Number(slide.dataset.reelSlideIndex) : -1;
  });
}

async function paintedPages(surface: Locator) {
  return surface.getByTestId('pdf-page-canvas').evaluateAll((canvases) =>
    canvases.map((element) => {
      if (!(element instanceof HTMLCanvasElement) || !element.width || !element.height) return null;
      if (Number(getComputedStyle(element).opacity) < 0.99) return null;
      const data = element.getContext('2d')?.getImageData(0, 0, element.width, element.height).data;
      if (!data) return null;
      let dark = 0;
      let signature = 0;
      for (let i = 0; i < data.length; i += 64) {
        if (data[i + 3] && data[i] < 180) dark++;
        signature = (Math.imul(signature, 31) + data[i]) >>> 0;
      }
      return dark > 20 ? signature : null;
    }),
  );
}

async function expectPaint(surface: Locator, count: number, previous?: (number | null)[]) {
  let pages: Awaited<ReturnType<typeof paintedPages>> = [];
  await expect
    .poll(
      async () => {
        pages = await paintedPages(surface);
        const painted = pages.filter((signature) => signature !== null).length;
        return {
          painted,
          changed: !previous || pages.some((signature, index) => signature !== previous[index]),
        };
      },
      { timeout: 15_000 },
    )
    .toEqual({ painted: count, changed: true });
  return pages;
}

async function expectStagePage(page: Page, index: number) {
  await expect.poll(() => activeSlide(page)).toBe(index);
  const slide = page.locator(`[data-reel-slide-index="${index}"]`);
  await expect(slide.getByTestId('pdf-page-canvas')).toBeInViewport();
  return expectPaint(slide, 1);
}

async function showPicker(page: Page) {
  const addTab = page
    .getByRole('navigation', { name: 'View Switcher' })
    .getByRole('button', { name: '+ Add Charts' });
  if (await addTab.isVisible()) await addTab.click();
  await expect(page.getByRole('searchbox', { name: 'Search charts', exact: true })).toBeVisible();
}

test.describe('Spec 11: setlist curation', () => {
  test.describe.configure({ timeout: 60_000 });
  test.use({ actionTimeout: 10_000 });

  test('editor previews the exact alternate, restores picker context, and can still add directly', async ({
    page,
    hasTouch,
  }) => {
    const fixture = await prepareLibrary(page);
    await openSetlist(page, fixture.gigName);
    await showPicker(page);
    const search = page.getByLabel('Search charts', { exact: true });
    const priority = page.getByRole('combobox', { name: 'Prioritize project' });
    await priority.selectOption({ label: PROJECT });
    // Changing priority itself persists a Project association; snapshot after that write.
    await expect
      .poll(async () => (await readSetlist(page, fixture.gigId)).projectId)
      .toBe('curation-project');
    const before = await readSetlist(page, fixture.gigId);
    await search.fill(DUPLICATE);
    const group = page.getByTestId('picker-song-row').filter({ hasText: DUPLICATE });
    const expand = group.locator('button[aria-expanded]');
    await activate(expand, hasTouch);
    const editions = page.getByTestId('picker-edition-row');
    await expect(editions).toHaveCount(2);
    const standardPreview = editions
      .filter({ hasNotText: ALTERNATE })
      .getByRole('button', { name: /^Preview / });
    const alternatePreview = editions
      .filter({ hasText: ALTERNATE })
      .getByRole('button', { name: /^Preview / });
    const preview = page.getByRole('dialog', { name: `Preview: ${DUPLICATE}` });
    const close = preview.getByRole('button', { name: 'Close preview' });

    await activate(standardPreview, hasTouch);
    const standardPages = await expectPaint(preview, 1);
    await activate(close, hasTouch);
    await expect(preview).toBeHidden();
    await activate(alternatePreview, hasTouch);
    await expect(preview).toHaveAccessibleDescription(/Alternate Edition/);
    await expect(preview).toContainText(`To: ${fixture.gigName}`);
    expect(await expectPaint(preview, 1)).not.toEqual(standardPages);
    await expect(preview.getByRole('status')).toHaveText('Page 1 of 1');
    if (hasTouch) await activate(close, true);
    else await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
    expect(await readSetlist(page, fixture.gigId)).toEqual(before);
    const expectContext = async () => {
      await expect(search).toHaveValue(DUPLICATE);
      await expect(priority.locator('option:checked')).toHaveText(PROJECT);
      await expect(expand).toHaveAttribute('aria-expanded', 'true');
      await expect(alternatePreview).toBeFocused();
    };
    await expectContext();

    await activate(alternatePreview, hasTouch);
    await activate(preview.getByRole('button', { name: 'Add to Setlist' }), hasTouch);
    await expect(preview).toBeHidden();
    await expectContext();
    await expect(
      page.getByText(`Added ${DUPLICATE} to ${fixture.gigName}.`, { exact: true }),
    ).toBeVisible();
    const updated = await expectAppend(page, before, fixture.alternate);

    await search.fill('Two-Page Feature');
    await activate(page.getByRole('button', { name: /^Add Two-Page Feature/ }), hasTouch);
    await expectAppend(page, updated, fixture.direct);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('editor pages through a calibrated three-page Book preview without saving', async ({
    page,
    hasTouch,
    viewport,
  }) => {
    const fixture = await prepareLibrary(page);
    await openSetlist(page, fixture.gigName);
    await showPicker(page);
    const before = await readSetlists(page);
    const search = page.getByLabel('Search charts', { exact: true });
    await search.fill(MULTI);
    const trigger = page.getByRole('button', { name: /^Preview Three-Page Suite/ });
    await activate(trigger, hasTouch);
    const preview = page.getByRole('dialog', { name: `Preview: ${MULTI}` });
    await expect(preview).toHaveAccessibleDescription(new RegExp(BOOK));
    const landscape = !!viewport && viewport.width > viewport.height;
    const next = preview.getByRole('button', { name: 'Next page' });
    const prev = preview.getByRole('button', { name: 'Previous page' });
    const status = preview.getByRole('status');
    const first = landscape ? 'Pages 1–2 of 3' : 'Page 1 of 3';
    await expect(status).toHaveText(first);
    const startPages = await expectPaint(preview, landscape ? 2 : 1);
    await expect(prev).toBeDisabled();

    if (hasTouch) await activate(next, true);
    else await page.keyboard.press('ArrowRight');
    await expect(status).toHaveText(landscape ? 'Pages 2–3 of 3' : 'Page 2 of 3');
    const secondPages = await expectPaint(preview, landscape ? 2 : 1, startPages);
    expect(secondPages).not.toEqual(startPages);
    if (!landscape) {
      await activate(next, hasTouch);
      await expect(status).toHaveText('Page 3 of 3');
      const last = await expectPaint(preview, 1, secondPages);
      expect(last).not.toEqual(startPages);
      expect(last).not.toEqual(secondPages);
    }
    await expect(next).toBeDisabled();

    if (hasTouch) await activate(prev, true);
    else await page.keyboard.press('ArrowLeft');
    if (!landscape) {
      await expect(status).toHaveText('Page 2 of 3');
      await activate(prev, hasTouch);
    }
    await expect(status).toHaveText(first);
    await expect.poll(() => paintedPages(preview)).toEqual(startPages);
    await activate(preview.getByRole('button', { name: 'Close preview' }), hasTouch);
    await expect(preview).toBeHidden();
    await expect(search).toHaveValue(MULTI);
    await expect(trigger).toBeFocused();
    expect(await readSetlists(page)).toEqual(before);
  });

  for (const source of ['Project', 'Book'] as const) {
    test(`${source} reader sends the navigated chart without resetting its page`, async ({
      page,
      hasTouch,
    }) => {
      const fixture = await prepareLibrary(page);
      await openSidebar(page);
      if (source === 'Project')
        await page.getByRole('button', { name: new RegExp(`^${PROJECT} `) }).click();
      else {
        await page.getByTestId('book-nav-item').filter({ hasText: BOOK }).click();
        await expect(page.getByTestId('book-view-banner')).toContainText(BOOK);
      }
      await activate(page.getByTestId('song-row').filter({ hasText: START }), hasTouch);
      await showHud(page, hasTouch);
      const hud = page.getByTestId('stage-hud');
      await expect(hud.getByText(START, { exact: true })).toBeVisible();
      await activate(page.getByTestId('next-tune-button'), hasTouch);
      await expect(hud.getByText(MULTI, { exact: true })).toBeVisible();
      // Project queue has a collapsed Duplicate Theme before START; the page-sorted Book
      // queue contains only START and MULTI. Wait for the tune jump to settle before paging.
      const index = source === 'Project' ? 3 : 2;
      const pageOne = await expectStagePage(page, index - 1);
      if (hasTouch) await pressStage(page, true, 0.9);
      else await page.keyboard.press('ArrowRight');
      const pageTwo = await expectStagePage(page, index);
      expect(pageTwo).not.toEqual(pageOne);
      const before = await readSetlists(page);
      const target = await readSetlist(page, AWAY_ID);
      const chooser = await openChooser(page, hasTouch);
      await expect(chooser).toHaveAccessibleDescription(new RegExp(MULTI));
      const destinations = chooser.getByRole('list', { name: 'Saved setlists' });
      const local = destinations.getByRole('button', {
        name: new RegExp(`${DESTINATION} ${PROJECT}`),
      });
      const away = destinations.getByRole('button', {
        name: new RegExp(`${DESTINATION} ${OTHER_PROJECT}`),
      });
      await expect(destinations.getByRole('button').first()).toHaveAccessibleName(
        new RegExp(`${DESTINATION} ${PROJECT}`),
      );
      await expect(local).toHaveAttribute('aria-pressed', 'false');
      if (hasTouch) await activate(away, true);
      else {
        await page.keyboard.press('Tab');
        await expect(local).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(away).toBeFocused();
        await page.keyboard.press('Space');
      }
      await expect(away).toHaveAttribute('aria-pressed', 'true');
      if (hasTouch) await activate(chooser.getByRole('button', { name: 'Cancel' }), true);
      else await page.keyboard.press('Escape');
      await expect(chooser).toBeHidden();
      expect(await expectStagePage(page, index)).toEqual(pageTwo);
      expect(await readSetlists(page)).toEqual(before);

      const reopened = await openChooser(page, hasTouch);
      await activate(away, hasTouch);
      await activate(reopened.getByRole('button', { name: 'Add Chart' }), hasTouch);
      await expect(reopened).toBeHidden();
      await expect(
        page.locator('output').filter({ hasText: `Added to Setlist — ${DESTINATION}` }),
      ).toBeVisible();
      await expect(hud.getByText(MULTI, { exact: true })).toBeVisible();
      expect(await expectStagePage(page, index)).toEqual(pageTwo);
      const updated = await expectAppend(page, target, fixture.multi);
      expect(await readSetlists(page)).toEqual(
        before.map((list) => (list.id === AWAY_ID ? updated : list)),
      );

      await closeReaderActions(page, hasTouch);
      await activate(page.getByTestId('close-reader-button'), hasTouch);
      await page.reload();
      // Homonyms have different item counts after this write (the other has one).
      await openSetlist(page, new RegExp(`${DESTINATION}\\s*3$`));
      await expect(page.getByTestId('setlist-item-row')).toHaveCount(3);
      await expect(page.getByTestId('setlist-item-row').last()).toContainText(MULTI);
    });
  }

  test('Library edition switch is appended even as a repeat; playback and Audible hide curation', async ({
    page,
    hasTouch,
  }) => {
    const fixture = await prepareLibrary(page);
    const search = page.getByTestId('library-search-input');
    await search.fill(DUPLICATE);
    const song = page.getByTestId('song-row').filter({ hasText: DUPLICATE });
    await activate(song.getByRole('button', { name: /^Expand editions/ }), hasTouch);
    const songId = await song.getAttribute('data-song-id');
    await activate(
      page.locator(`[data-parent-song-id="${songId}"]`).filter({ hasNotText: ALTERNATE }),
      hasTouch,
    );
    await showHud(page, hasTouch);
    const openEditions = page.getByTestId('edition-picker-button');
    await activate(openEditions, hasTouch);
    await expect(page.getByTestId(`variant-row-${fixture.standard}`)).toContainText('Active');
    await activate(
      page.getByTestId(`variant-row-${fixture.alternate}`).filter({ hasText: ALTERNATE }),
      hasTouch,
    );

    const before = await readSetlist(page, fixture.gigId);
    expect(
      before.items.filter((item) => item.kind === 'chart' && item.chartId === fixture.alternate),
    ).toHaveLength(1);
    const chooser = await openChooser(page, hasTouch);
    await expect(chooser).toHaveAccessibleDescription(/Duplicate Theme.*Alternate Edition/);
    await activate(
      chooser.getByRole('button', { name: `${fixture.gigName} No project` }),
      hasTouch,
    );
    await activate(chooser.getByRole('button', { name: 'Add Chart' }), hasTouch);
    await expect(chooser).toBeHidden();
    await expectAppend(page, before, fixture.alternate);
    await closeReaderActions(page, hasTouch);
    await activate(openEditions, hasTouch);
    await expect(page.getByTestId(`variant-row-${fixture.alternate}`)).toContainText('Active');
    await activate(
      page.getByTestId('switch-edition-popover').getByRole('button', { name: 'Close' }),
      hasTouch,
    );
    await activate(page.getByTestId('close-reader-button'), hasTouch);

    // Play the one-item Project setlist so an imported tune outside it can be an Audible.
    await openSetlist(page, new RegExp(`${DESTINATION}\\s*1$`));
    const saved = await readSetlists(page);
    await activate(page.getByTestId('play-setlist-btn'), hasTouch);
    await showHud(page, hasTouch);
    const assertNoAction = async () => {
      const more = page.getByRole('button', { name: 'More reader controls' });
      const hasMore = await more.isVisible();
      if (hasMore) await openReaderActions(page, hasTouch);
      await expect(page.getByRole('menuitem', { name: 'Add to Setlist' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Add to Setlist', exact: true })).toHaveCount(
        0,
      );
      if (hasMore) await closeReaderActions(page, hasTouch);
    };
    await expect(page.getByTestId('setlist-button')).toHaveText('Setlist (1/1)');
    await expectStagePage(page, 0);
    await assertNoAction();
    await activate(page.getByTestId('search-button'), hasTouch);
    const drawer = page.getByTestId('setlist-drawer');
    await drawer.getByTestId('stage-drawer-search').fill('Lobby Shuffle');
    await expect(drawer.getByText('No matches in current setlist')).toBeVisible();
    await activate(drawer.getByRole('button', { name: /^Lobby Shuffle/ }), hasTouch);
    await showHud(page, hasTouch);
    await expect(page.getByTestId('return-to-setlist')).toBeVisible();
    await expectStagePage(page, 0);
    await assertNoAction();
    expect(await readSetlists(page)).toEqual(saved);
  });

  test('reader chooser explains when no setlists exist and cannot write', async ({
    page,
    hasTouch,
  }) => {
    await prepareLibrary(page, true);
    await activate(page.getByTestId('song-row').filter({ hasText: 'Call Time Blues' }), hasTouch);
    const firstPage = await expectStagePage(page, 1); // Almost There precedes Call Time Blues.
    const chooser = await openChooser(page, hasTouch);
    await expect(chooser.getByText('No saved setlists.', { exact: false })).toBeVisible();
    await expect(chooser.getByRole('list', { name: 'Saved setlists' })).toHaveCount(0);
    await activate(chooser.getByRole('button', { name: 'Cancel' }), hasTouch);
    await expect(chooser).toBeHidden();
    expect(await expectStagePage(page, 1)).toEqual(firstPage);
    expect(await readSetlists(page)).toEqual([]);
  });
});
