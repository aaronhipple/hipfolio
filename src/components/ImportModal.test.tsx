import { zipSync } from 'fflate';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import * as bookIndexService from '../services/bookIndexService';
import * as bundleService from '../services/bundleService';
import type { ProjectBookDiffEntry, ProjectBookDiffPlan } from '../services/importService';
import * as importService from '../services/importService';
import { projectsSignal, songsSignal } from '../state/appState';
import { db, putChart, putPdfFile, putSong } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { ImportModal } from './ImportModal';

describe('ImportModal', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [
      { id: 'proj-1', name: 'Gig Project', color: '#38bdf8', updatedAt: Date.now() },
      { id: 'proj-2', name: 'Rehearsal', color: '#38bdf8', updatedAt: Date.now() },
    ];
    songsSignal.value = [];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function pickFile(file: File, selector = '[data-testid="import-file-input"]') {
    const input = element<HTMLInputElement>(selector);
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function button(label: string): HTMLButtonElement {
    const found = [...container.querySelectorAll('button')].find((el) => el.textContent === label);
    if (!found) throw new Error(`Missing button: ${label}`);
    return found;
  }

  function element<T extends HTMLElement>(selector: string): T {
    const found = container.querySelector<T>(selector);
    if (!found) throw new Error(`Missing ${selector}`);
    return found;
  }

  const submit = () => element<HTMLButtonElement>('[data-testid="import-submit-btn"]');
  const destination = () => element<HTMLSelectElement>('#projbook-target-project');

  function changeSelect(select: HTMLSelectElement, value: string) {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function previewPlan(file: ProjectBookDiffEntry['file'], title: string): ProjectBookDiffPlan {
    return {
      entries: [{ file, filename: file.name, hash: file.name, status: 'new', cleanTitle: title }],
      summary: { unchanged: 0, stale: 0, updated: 0, new: 1 },
    };
  }

  it('keeps the idle picker mounted while reading a file and updates one polite status', async () => {
    const read = Promise.withResolvers<ArrayBuffer>();
    const file = new File([], 'playlist.html');
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(read.promise);
    const importing = Promise.withResolvers<importService.ImportIrealResult>();
    vi.spyOn(importService, 'importIrealPlaylist').mockReturnValue(importing.promise);
    render(<ImportModal open onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const title = container.querySelector('h3');
    const browse = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Browse Files',
    );
    const folder = container.querySelector<HTMLButtonElement>('[data-testid="import-folder-btn"]');
    const status = container.querySelector('[data-testid="import-modal-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toBe('');
    expect(title?.textContent).toBe('Drop files here');
    expect(browse?.disabled).toBe(false);
    expect(folder?.disabled).toBe(false);

    pickFile(file);
    await vi.waitFor(() => {
      expect(status?.textContent).toBe('Reading selected files... Keep this tab open.');
      expect(browse?.disabled).toBe(true);
      expect(folder?.disabled).toBe(true);
    });
    expect(container.querySelector('h3')).toBe(title);
    expect(title?.textContent).toBe('Drop files here');
    expect(container.textContent).toContain(
      'PDF, .gigbundle, .igbset, .csv, .html, .ireal, or .zip',
    );
    expect(browse?.textContent).toBe('Browse Files');
    expect(folder?.textContent).toBe('Select Folder');

    read.resolve(new TextEncoder().encode('<a href="irealb://playlist">Playlist</a>').buffer);
    await vi.waitFor(() => {
      expect(status?.textContent).toBe('Importing chord charts... Keep this tab open.');
    });
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);

    importing.resolve({
      playlistCount: 1,
      songCount: 1,
      matchedExistingSongs: 0,
      newSongs: 1,
      bookTitles: ['Playlist'],
    });
    await vi.waitFor(() => expect(container.textContent).toContain('Chord Charts Imported'));
  });

  it('does not render Project selector dropdown in CSV Fakebook Index mode and omits projectId on import', async () => {
    const pending = Promise.withResolvers<bookIndexService.ImportFakebookFromCsvResult>();
    const importCsvSpy = vi
      .spyOn(bookIndexService, 'importFakebookFromCsv')
      .mockReturnValue(pending.promise);
    const result = {
      book: {
        id: 'book:test',
        title: 'Test Fakebook',
        projectIds: [],
        updatedAt: Date.now(),
      },
      createdCharts: 10,
      createdSongs: 10,
      reusedSongs: 0,
    };

    render(<ImportModal open={true} onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const csvContent = 'title,page\nSong 1,1\nSong 2,2';
    pickFile(new File([csvContent], 'test-fakebook.csv', { type: 'text/csv' }));

    await vi.waitFor(() => {
      // Header switches to CSV Fakebook Index
      expect(container.textContent).toContain('Import CSV Fakebook Index');
    });

    // Ensure NO project selector dropdown is rendered in CSV Fakebook mode
    expect(container.querySelector('#csv-target-project-select')).toBeNull();
    expect(container.textContent).not.toContain('Target Project (Optional)');

    // Submit import
    const submitBtn = container.querySelector(
      '[data-testid="import-submit-btn"]',
    ) as HTMLButtonElement;
    expect(submitBtn.textContent).toBe('Import Fakebook Index');
    expect(submitBtn.getAttribute('aria-busy')).toBe('false');
    submitBtn.click();

    await vi.waitFor(() => {
      expect(submitBtn.getAttribute('aria-busy')).toBe('true');
      expect(submitBtn.disabled).toBe(true);
    });
    expect(submitBtn.textContent).toBe('Import Fakebook Index');
    const calledParams = importCsvSpy.mock.calls[0][0];
    expect(calledParams).not.toHaveProperty('projectId');
    expect(calledParams.bookTitle).toBe('test-fakebook');

    pending.resolve(result);
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Fakebook Index Imported');
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });
  });

  it.each(['csv', 'igbset'] as const)(
    'blocks immediate %s submit until a companion PDF is staged',
    async (kind) => {
      const csv = vi.spyOn(bookIndexService, 'importFakebookFromCsv').mockResolvedValue({
        book: { id: 'book:test', title: 'Index', projectIds: [], updatedAt: 1 },
        createdCharts: 1,
        createdSongs: 1,
        reusedSongs: 0,
      });
      const igbset = vi.spyOn(importService, 'importIgbsetWithPdfs').mockResolvedValue({
        setlist: { id: 'set:test', name: 'Set', items: [], updatedAt: 1 },
        importedPdfs: 1,
        reusedPdfs: 0,
        createdCharts: 0,
        createdSongs: 0,
        unmatchedEntries: [],
      });
      const file = new File([], 'scan.pdf');
      const read = Promise.withResolvers<ArrayBuffer>();
      vi.spyOn(file, 'arrayBuffer').mockReturnValue(read.promise);
      render(<ImportModal open onClose={vi.fn()} defaultProjectId={null} />, container);
      pickFile(
        kind === 'csv'
          ? new File(['title,page\nTune,1'], 'index.csv')
          : new File(
              ['<plist><array><string>1~0~scan.pdf~0~0~0~1~Tune</string></array></plist>'],
              'gig.igbset',
            ),
      );
      await vi.waitFor(() => expect(submit().disabled).toBe(false));
      pickFile(
        file,
        kind === 'csv' ? 'input[accept=".pdf"]' : '[data-testid="igbset-companion-pdf-input"]',
      );
      submit().click();
      expect(csv).not.toHaveBeenCalled();
      expect(igbset).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(submit().disabled).toBe(true));
      expect(container.textContent).toContain('Reading companion PDF');
      expect(submit().getAttribute('aria-busy')).toBe('false');

      read.resolve(new Uint8Array([1, 2, 3]).buffer);
      await vi.waitFor(() => expect(submit().disabled).toBe(false));
      submit().click();
      const attached = { name: 'scan.pdf', bytes: new Uint8Array([1, 2, 3]) };
      if (kind === 'csv')
        expect(csv).toHaveBeenCalledWith(expect.objectContaining({ pdfFile: attached }));
      else expect(igbset).toHaveBeenCalledWith(expect.objectContaining({ pdfFiles: [attached] }));
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          kind === 'csv' ? 'Fakebook Index Imported' : 'Setlist Imported Successfully',
        ),
      );
    },
  );

  it('ignores a late companion read after Back and handles retryable errors in the next draft', async () => {
    const oldRead = Promise.withResolvers<ArrayBuffer>();
    const oldPdf = new File([], 'old-scan.pdf');
    vi.spyOn(oldPdf, 'arrayBuffer').mockReturnValue(oldRead.promise);
    const badPdf = new File([], 'bad-scan.pdf');
    vi.spyOn(badPdf, 'arrayBuffer').mockRejectedValueOnce(new Error('Read failed'));
    render(<ImportModal open onClose={vi.fn()} defaultProjectId={null} />, container);
    pickFile(new File(['title,page\nTune,1'], 'old.csv'));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    pickFile(oldPdf, 'input[accept=".pdf"]');
    button('Back').click();
    await vi.waitFor(() => expect(container.textContent).toContain('Browse Files'));
    pickFile(new File(['title,page\nTune,1'], 'new.csv'));
    await vi.waitFor(() => expect(container.textContent).toContain('new.csv'));
    await act(async () => {
      oldRead.resolve(new ArrayBuffer(4));
    });
    expect(container.textContent).not.toContain('old-scan.pdf');
    pickFile(badPdf, 'input[accept=".pdf"]');
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Could not read the companion PDF'),
    );
    expect(submit().disabled).toBe(false);
    pickFile(badPdf, 'input[accept=".pdf"]');
    await vi.waitFor(() => expect(container.textContent).toContain('bad-scan.pdf'));
    expect(container.textContent).not.toContain('Could not read the companion PDF');
  });

  it('locks dismissal and duplicate submit during a write, then resets a same-mode draft', async () => {
    const pending = Promise.withResolvers<bookIndexService.ImportFakebookFromCsvResult>();
    const save = vi
      .spyOn(bookIndexService, 'importFakebookFromCsv')
      .mockReturnValue(pending.promise);
    const close = vi.fn();
    const result = {
      book: { id: 'book:test', title: 'Index', projectIds: [], updatedAt: 1 },
      createdCharts: 1,
      createdSongs: 1,
      reusedSongs: 0,
    };
    const first = [new File(['title,page\nTune,1'], 'first.csv')];
    render(
      <ImportModal open onClose={close} defaultProjectId={null} initialFiles={first} />,
      container,
    );
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    const submitButton = submit();
    submitButton.click();
    submitButton.click();
    element<HTMLButtonElement>('[aria-label="Close"]').click();
    button('Back').click();
    element('dialog').parentElement?.click();
    element('dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    element('dialog').dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(element<HTMLInputElement>('#csv-book-title-input').disabled).toBe(true),
    );
    expect(element<HTMLButtonElement>('[aria-label="Close"]').disabled).toBe(true);
    expect(button('Back').disabled).toBe(true);
    pending.resolve(result);
    await vi.waitFor(() => expect(container.textContent).toContain('Fakebook Index Imported'));

    const second = [new File(['title,page\nOther,2'], 'second.csv')];
    render(
      <ImportModal open onClose={close} defaultProjectId={null} initialFiles={second} />,
      container,
    );
    await vi.waitFor(() => expect(container.textContent).toContain('second.csv'));
    expect(container.textContent).not.toContain('Fakebook Index Imported');
    expect(submit().disabled).toBe(false);
  });

  it('does not publish an old setlist receipt into a reopened same-mode draft', async () => {
    const write = Promise.withResolvers<importService.ImportIgbsetResult>();
    vi.spyOn(importService, 'importIgbsetWithPdfs').mockReturnValue(write.promise);
    const initialFiles = [new File(['<plist><array/></plist>'], 'old.igbset')];
    const close = vi.fn();
    render(
      <ImportModal open onClose={close} defaultProjectId={null} initialFiles={initialFiles} />,
      container,
    );
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    submit().click();
    render(<ImportModal open={false} onClose={close} defaultProjectId={null} />, container);
    render(<ImportModal open onClose={close} defaultProjectId={null} />, container);
    pickFile(new File(['<plist><array/></plist>'], 'new.igbset'));
    await vi.waitFor(() => expect(container.textContent).toContain('new.igbset'));
    await act(async () => {
      write.resolve({
        setlist: { id: 'old-set', name: 'Old Set', items: [], updatedAt: 1 },
        importedPdfs: 0,
        reusedPdfs: 0,
        createdCharts: 0,
        createdSongs: 0,
        unmatchedEntries: [],
      });
    });
    expect(container.textContent).not.toContain('Open Setlist');
    expect(submit().disabled).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it('requires explicit discard of an unsaved PDF title edit on Back or Close', async () => {
    vi.spyOn(importService, 'analyzeProjectBookImport').mockImplementation(async ({ files }) =>
      previewPlan(files[0], 'Original'),
    );
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal('confirm', confirm);
    const close = vi.fn();
    render(<ImportModal open onClose={close} defaultProjectId="proj-1" />, container);
    pickFile(new File(['%PDF'], 'original.pdf'));
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    element<HTMLButtonElement>('[aria-label="Rename Original"]').click();
    await vi.waitFor(() =>
      expect(element<HTMLInputElement>('[aria-label="Rename song"]')).toBeTruthy(),
    );
    button('Back').click();
    element<HTMLButtonElement>('[aria-label="Close"]').click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    expect(element<HTMLInputElement>('[aria-label="Rename song"]').value).toBe('Original');
    confirm.mockReturnValue(true);
    button('Back').click();
    await vi.waitFor(() => expect(container.textContent).toContain('Browse Files'));
  });

  it('renders "Select Folder" button and triggers folder input', () => {
    render(<ImportModal open={true} onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const folderBtn = container.querySelector(
      '[data-testid="import-folder-btn"]',
    ) as HTMLButtonElement;
    const folderInput = container.querySelector(
      '[data-testid="import-folder-input"]',
    ) as HTMLInputElement;

    expect(folderBtn).not.toBeNull();
    expect(folderInput).not.toBeNull();

    const clickSpy = vi.spyOn(folderInput, 'click');
    folderBtn.click();
    expect(clickSpy).toHaveBeenCalled();
  });

  it('shows a busy indicator only for the invoked Project Book action, not PDF analysis', async () => {
    const analysis = Promise.withResolvers<importService.ProjectBookDiffPlan>();
    const bookmarkRead =
      Promise.withResolvers<Awaited<ReturnType<typeof pdfJsRenderer.openDocument>>>();
    const apply =
      Promise.withResolvers<Awaited<ReturnType<typeof importService.applyProjectBookImport>>>();
    vi.spyOn(importService, 'analyzeProjectBookImport').mockReturnValue(analysis.promise);
    vi.spyOn(pdfJsRenderer, 'openDocument').mockReturnValue(bookmarkRead.promise);
    vi.spyOn(importService, 'applyProjectBookImport').mockReturnValue(apply.promise);

    render(<ImportModal open onClose={vi.fn()} defaultProjectId="proj-1" />, container);
    pickFile(new File(['%PDF'], 'single.pdf'));

    const applySelector = '[data-testid="import-submit-btn"]';
    const bookmarkSelector = '[data-testid="import-fakebook-bookmarks-btn"]';
    await vi.waitFor(() => expect(container.querySelector(bookmarkSelector)).not.toBeNull());
    const applyButton = container.querySelector(applySelector) as HTMLButtonElement;
    const bookmarkButton = container.querySelector(bookmarkSelector) as HTMLButtonElement;

    function expectActions(busy: HTMLButtonElement | null, disabled: boolean) {
      const busyButtons = Array.from(container.querySelectorAll('button[aria-busy="true"]'));
      expect(busyButtons).toEqual(busy ? [busy] : []);
      expect(applyButton.disabled).toBe(disabled);
      expect(bookmarkButton.disabled).toBe(disabled);
      expect(applyButton.textContent).toBe('Apply All');
      expect(bookmarkButton.textContent).toBe('Import as Fakebook (from PDF Bookmarks)');
    }

    expectActions(null, true);
    analysis.resolve(previewPlan({ name: 'single.pdf', bytes: new Uint8Array() }, 'Single'));
    await vi.waitFor(() => expectActions(null, false));

    bookmarkButton.click();
    await vi.waitFor(() => expectActions(bookmarkButton, true));
    bookmarkRead.resolve({
      pageCount: 1,
      renderPage: vi.fn(),
      getPageDimensions: vi.fn(),
      getOutline: vi.fn().mockResolvedValue([]),
      dispose: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('contains no document bookmarks');
      expectActions(null, false);
    });

    applyButton.click();
    await vi.waitFor(() => expectActions(applyButton, true));
    apply.resolve({ added: 1, replaced: 0, skipped: 0 });
    await vi.waitFor(() => expect(container.textContent).toContain('Batch Import Applied'));
  });

  it('requires a visible choice for a PDF ZIP even when All Projects has a single project', async () => {
    projectsSignal.value = projectsSignal.value.slice(0, 1);
    const analyze = vi
      .spyOn(importService, 'analyzeProjectBookImport')
      .mockImplementation(async ({ files: [file] }) => previewPlan(file, 'Review me'));
    render(<ImportModal open onClose={vi.fn()} defaultProjectId={null} />, container);
    const zip = zipSync({ 'Charts/Review me.pdf': new TextEncoder().encode('%PDF') }, { level: 0 });
    pickFile(new File([new Uint8Array(zip)], 'Charts.zip'));

    await vi.waitFor(() => expect(destination().value).toBe(''));
    expect(analyze).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(true);
    expect(container.textContent).toContain('Choose a destination project to review these PDFs.');

    changeSelect(destination(), 'proj-1');
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(analyze).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: 'proj-1' }),
    );
  });

  it('does not create a project and offers a separate Fakebook import when there are no projects', async () => {
    projectsSignal.value = [];
    const projectCount = await db.projects.count();
    const analyze = vi.spyOn(importService, 'analyzeProjectBookImport');
    vi.spyOn(pdfJsRenderer, 'openDocument').mockResolvedValue({
      pageCount: 1,
      renderPage: vi.fn(),
      getPageDimensions: vi.fn(),
      getOutline: vi.fn().mockResolvedValue([{ title: 'Song', pageNumber: 1 }]),
      dispose: vi.fn(),
    });
    const importFakebook = vi.spyOn(bookIndexService, 'importFakebookFromOutline');
    render(<ImportModal open onClose={vi.fn()} defaultProjectId={null} />, container);
    pickFile(new File(['%PDF'], 'Fakebook.pdf'));

    await vi.waitFor(() => expect(destination().disabled).toBe(true));
    expect(container.textContent).toContain('choose + New Project in the Library sidebar');
    expect(submit().disabled).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
    expect(await db.projects.count()).toBe(projectCount);
    expect(container.textContent).toContain('This does not use the project destination');
    element<HTMLButtonElement>('[data-testid="import-fakebook-bookmarks-btn"]').click();
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Fakebook Created from PDF Bookmarks'),
    );
    expect(importFakebook.mock.calls[0][0]).not.toHaveProperty('projectId');
  });

  it('directs the user to the existing Book in Manage Books when bookmark import is a no-op', async () => {
    projectsSignal.value = [];
    vi.spyOn(pdfJsRenderer, 'openDocument').mockResolvedValue({
      pageCount: 1,
      renderPage: vi.fn(),
      getPageDimensions: vi.fn(),
      getOutline: vi.fn().mockResolvedValue([{ title: 'Song', pageNumber: 1 }]),
      dispose: vi.fn(),
    });
    vi.spyOn(bookIndexService, 'importFakebookFromOutline').mockResolvedValue({
      book: { id: 'book-1', title: 'Original Book Title', projectIds: [], updatedAt: 1 },
      pdfFile: {
        id: 'existing-pdf',
        filename: 'original.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: 4,
        kind: 'fakebook',
        bookId: 'book-1',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
      createdSongs: 0,
      reusedSongs: 0,
      createdCharts: 0,
      existingBook: true,
    });
    render(<ImportModal open onClose={vi.fn()} defaultProjectId={null} />, container);
    pickFile(new File(['%PDF'], 'renamed-scan.pdf'));

    const selector = '[data-testid="import-fakebook-bookmarks-btn"]';
    await vi.waitFor(() => expect(element<HTMLButtonElement>(selector).disabled).toBe(false));
    element<HTMLButtonElement>(selector).click();
    await vi.waitFor(() => expect(container.textContent).toContain('No Changes Made'));
    expect(container.textContent).toContain('already linked to "Original Book Title"');
    expect(container.textContent).toContain('Find the existing Book in Manage Books.');
    expect(container.textContent).not.toContain('Fakebook Created from PDF Bookmarks');
    expect(container.textContent).not.toContain('Charts Created');
  });

  it('only applies the latest destination and default analysis, ignoring stale successes and failures', async () => {
    const first = Promise.withResolvers<ProjectBookDiffPlan>();
    const second = Promise.withResolvers<ProjectBookDiffPlan>();
    const latest = Promise.withResolvers<ProjectBookDiffPlan>();
    const analyze = vi
      .spyOn(importService, 'analyzeProjectBookImport')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(latest.promise);
    const apply = vi
      .spyOn(importService, 'applyProjectBookImport')
      .mockResolvedValue({ added: 1, replaced: 0, skipped: 0 });
    render(<ImportModal open onClose={vi.fn()} defaultProjectId="proj-1" />, container);
    pickFile(new File(['%PDF'], 'Race.pdf'));
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(1));
    expect(destination().value).toBe('proj-1');
    changeSelect(destination(), 'proj-2');
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(2));
    expect(submit().disabled).toBe(true);
    element<HTMLButtonElement>('[data-testid="transposition-pill-Eb"]').click();
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(3));

    await act(async () => {
      second.reject(new Error('Outdated analysis error'));
      await second.promise.catch(() => undefined);
    });
    expect(container.textContent).not.toContain('Outdated analysis error');
    expect(submit().disabled).toBe(true);

    const file = analyze.mock.calls[0][0].files[0];
    const latestPlan = previewPlan(file, 'Latest review');
    latest.resolve(latestPlan);
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    await act(async () => {
      first.resolve(previewPlan(file, 'Outdated review'));
      await first.promise;
    });
    expect(container.textContent).toContain('Latest review');
    expect(container.textContent).not.toContain('Outdated review');
    submit().click();
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(apply.mock.calls[0][0]).toMatchObject({ projectId: 'proj-2', plan: latestPlan });
  });

  it('discards an in-flight analysis across close/reopen and previews only the new files', async () => {
    const old = Promise.withResolvers<ProjectBookDiffPlan>();
    const analyze = vi
      .spyOn(importService, 'analyzeProjectBookImport')
      .mockReturnValueOnce(old.promise)
      .mockImplementation(async ({ files: [file] }) => previewPlan(file, 'New review'));
    const onClose = vi.fn();
    const show = (open: boolean) =>
      render(<ImportModal open={open} onClose={onClose} defaultProjectId="proj-1" />, container);
    show(true);
    pickFile(new File(['%PDF-old'], 'Old.pdf'));
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(1));
    show(false);
    show(true);
    pickFile(new File(['%PDF-new'], 'New.pdf'));
    await vi.waitFor(() => expect(container.textContent).toContain('New review'));
    await act(async () => {
      old.resolve(previewPlan(analyze.mock.calls[0][0].files[0], 'Old review'));
      await old.promise;
    });
    expect(container.textContent).not.toContain('Old review');
    expect(submit().disabled).toBe(false);
  });

  it('keeps title overrides and explicit file transposition across default and destination changes', async () => {
    songsSignal.value = [
      {
        id: 'song-existing-1',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-renamed-1',
        title: 'Early Autumn',
        normalizedTitle: 'early autumn',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const mockPlan: importService.ProjectBookDiffPlan = {
      entries: [
        {
          filename: 'Autumn Leaves.pdf',
          hash: 'hash-c',
          status: 'updated',
          cleanTitle: 'Autumn Leaves',
          transposition: 'C',
          detectedBy: 'folder',
          candidate: {
            existingChartId: 'old-chart',
            existingPdfId: 'old-pdf',
            existingTitle: 'Autumn Leaves',
            similarity: 1,
          },
          existingChartId: 'old-chart',
          existingTitle: 'Autumn Leaves',
          matchedExistingSongId: 'song-existing-1',
          file: {
            name: 'Autumn Leaves.pdf',
            bytes: new Uint8Array([1, 2, 3]),
            relativePath: 'C/Autumn Leaves.pdf',
          },
        },
        {
          filename: 'Autumn Leaves.pdf',
          hash: 'hash-bb',
          status: 'new',
          cleanTitle: 'Autumn Leaves',
          transposition: 'Bb',
          detectedBy: 'folder',
          matchedExistingSongId: 'song-existing-1',
          file: {
            name: 'Autumn Leaves.pdf',
            bytes: new Uint8Array([4, 5, 6]),
            relativePath: 'Bb/Autumn Leaves.pdf',
          },
        },
      ],
      summary: {
        unchanged: 0,
        stale: 0,
        updated: 1,
        new: 1,
      },
    };

    const analyzeSpy = vi
      .spyOn(importService, 'analyzeProjectBookImport')
      .mockResolvedValue(mockPlan);
    const applySpy = vi.spyOn(importService, 'applyProjectBookImport').mockResolvedValue({
      added: 2,
      replaced: 0,
      skipped: 0,
    });

    render(<ImportModal open={true} onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const folderInput = container.querySelector(
      '[data-testid="import-folder-input"]',
    ) as HTMLInputElement;

    const fileC = new File([new Uint8Array([1, 2, 3])], 'Autumn Leaves.pdf', {
      type: 'application/pdf',
    });
    Object.defineProperty(fileC, 'webkitRelativePath', { value: 'C/Autumn Leaves.pdf' });

    const fileBb = new File([new Uint8Array([4, 5, 6])], 'Autumn Leaves.pdf', {
      type: 'application/pdf',
    });
    Object.defineProperty(fileBb, 'webkitRelativePath', { value: 'Bb/Autumn Leaves.pdf' });

    Object.defineProperty(folderInput, 'files', {
      value: [fileC, fileBb],
      writable: true,
    });

    folderInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(analyzeSpy).toHaveBeenCalled();
    });

    // Check that relativePath was preserved in analyze call
    const calledFiles = analyzeSpy.mock.calls[0][0].files;
    expect(calledFiles[0].relativePath).toBe('C/Autumn Leaves.pdf');
    expect(calledFiles[1].relativePath).toBe('Bb/Autumn Leaves.pdf');

    // Staging preview should show group title "Autumn Leaves" and trans chips [C] and [Bb]
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Autumn Leaves');
      expect(container.textContent).toContain('Merges into existing song');
    });

    const oldAction = element<HTMLSelectElement>('[aria-label="Action for C/Autumn Leaves.pdf"]');
    expect(oldAction.value).toBe('');
    act(() => changeSelect(oldAction, 'skip'));
    element<HTMLButtonElement>('[aria-label="Rename Autumn Leaves"]').click();
    await vi.waitFor(() => expect(submit().disabled).toBe(true));
    expect(container.textContent).toContain('Save or cancel the title edit before applying.');
    submit().click();
    expect(applySpy).not.toHaveBeenCalled();

    const draft = element<HTMLInputElement>('[aria-label="Rename song"]');
    act(() => {
      draft.value = 'EARLY AUTUMN';
      draft.dispatchEvent(new Event('input', { bubbles: true }));
    });
    element<HTMLButtonElement>('[aria-label="Save song title"]').click();
    await vi.waitFor(() => {
      expect(container.querySelector('[aria-label="Rename EARLY AUTUMN"]')).not.toBeNull();
      expect(container.querySelector('[aria-label^="Action for "]')).toBeNull();
      expect(submit().disabled).toBe(false);
    });

    const chips = Array.from(container.querySelectorAll('[class*="transChip"]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(chips).toContain('C');
    expect(chips).toContain('Bb');

    // Transposition pill selector should be rendered
    const pillGroup = container.querySelector('[data-testid="transposition-pill-group"]');
    expect(pillGroup).not.toBeNull();

    // Check changing transposition pill calls analyzeProjectBookImport with new defaultTransposition
    const bbPill = container.querySelector(
      '[data-testid="transposition-pill-Bb"]',
    ) as HTMLButtonElement;
    expect(bbPill).not.toBeNull();
    bbPill.click();

    await vi.waitFor(() => {
      expect(analyzeSpy).toHaveBeenCalledTimes(2);
      expect(analyzeSpy.mock.calls[1][0].defaultTransposition).toBe('Bb');
      const selects = container.querySelectorAll('[class*="transSelect"]');
      expect(selects.length).toBe(2);
      // Wait for the 2nd async analyzeProjectBookFiles() promise to resolve & render
      // before applying the inline 'Eb' edit, so it cannot overwrite the edit.
      expect((selects[1] as HTMLSelectElement).value).toBe('Bb');
    });

    // Inline edit second file's transposition to 'Eb'
    const transSelects = container.querySelectorAll('[class*="transSelect"]');
    expect(transSelects.length).toBe(2);
    const secondSelect = transSelects[1] as HTMLSelectElement;
    secondSelect.value = 'Eb';
    secondSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[class*="transChips"]')?.textContent).toContain('Eb');
      expect(submit().disabled).toBe(false);
    });

    changeSelect(destination(), 'proj-2');
    await vi.waitFor(() => {
      expect(analyzeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'proj-2' }));
      expect(container.textContent).toContain('Destination: Rehearsal');
      expect(container.querySelector('[aria-label="Rename EARLY AUTUMN"]')).not.toBeNull();
      expect(submit().disabled).toBe(false);
    });
    element<HTMLButtonElement>('[data-testid="transposition-pill-C"]').click();
    await vi.waitFor(() => {
      expect(analyzeSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: 'proj-2', defaultTransposition: 'C' }),
      );
      expect(submit().disabled).toBe(false);
    });
    expect(destination().value).toBe('proj-2');
    submit().click();

    await vi.waitFor(() => expect(applySpy).toHaveBeenCalledOnce());
    const applied = applySpy.mock.calls[0][0];
    expect(applied.projectId).toBe('proj-2');
    expect(applied.plan.entries.map((entry) => entry.cleanTitle)).toEqual([
      'EARLY AUTUMN',
      'EARLY AUTUMN',
    ]);
    expect(applied.plan.entries.map((entry) => entry.matchedExistingSongId)).toEqual([
      'song-renamed-1',
      'song-renamed-1',
    ]);
    expect(applied.decisions).toEqual({});
    expect(applied.plan.entries[0]).toMatchObject({ status: 'new', candidate: undefined });
    expect(applied.plan.entries[1].transposition).toBe('Eb');
  });

  it('submits ready rows only and reports unresolved updates separately from skips', async () => {
    vi.spyOn(importService, 'analyzeProjectBookImport').mockImplementation(async ({ files }) => {
      const [updated, added] = files.map((file) => previewPlan(file, file.name).entries[0]);
      return {
        entries: [{ ...updated, status: 'updated' }, added],
        summary: { updated: 1, new: 1, stale: 0, unchanged: 0 },
      };
    });
    const apply = vi.spyOn(importService, 'applyProjectBookImport').mockResolvedValue({
      added: 1,
      replaced: 0,
      skipped: 0,
    });
    render(<ImportModal open onClose={vi.fn()} defaultProjectId="proj-1" />, container);
    const zip = zipSync({ 'Update.pdf': new Uint8Array([1]), 'New.pdf': new Uint8Array([2]) });
    pickFile(new File([new Uint8Array(zip)], 'Batch.zip'));

    await vi.waitFor(() => expect(submit().textContent).toBe('Apply Ready'));
    expect(submit().disabled).toBe(false);
    expect(container.textContent).toContain('PDFs that need a decision will not be applied.');
    submit().click();
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Left unapplied (no decision): 1'),
    );
    expect(apply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decisions: {},
        plan: {
          entries: [expect.objectContaining({ filename: 'New.pdf', status: 'new' })],
          summary: { updated: 0, new: 1, stale: 0, unchanged: 0 },
        },
      }),
    );
  });

  it.each(['separate', 'skip', 'replace'] as const)(
    'keeps %s after a rename and reanalysis of the same target; clears it for a different PDF or destination',
    async (choice) => {
      const song = {
        id: 'decision-song',
        title: 'Decision Tune',
        normalizedTitle: 'decision tune',
        aliases: [],
        tags: [],
        updatedAt: 1,
      };
      songsSignal.value = [song];
      let existingPdfId = 'candidate-v1';
      const analyze = vi
        .spyOn(importService, 'analyzeProjectBookImport')
        .mockImplementation(async ({ files: [file] }) => ({
          entries: [
            {
              ...previewPlan(file, song.title).entries[0],
              status: 'updated',
              transposition: 'C',
              matchedExistingSongId: song.id,
              candidate: {
                existingChartId: 'candidate',
                existingPdfId,
                existingTitle: song.title,
                similarity: 1,
              },
            },
          ],
          summary: { unchanged: 0, stale: 0, updated: 1, new: 0 },
        }));
      const apply = vi.spyOn(importService, 'applyProjectBookImport');
      const action = () =>
        element<HTMLSelectElement>('[aria-label="Action for Decision Tune.pdf"]');
      const chooseDefault = (trans: string) =>
        element<HTMLButtonElement>(`[data-testid="transposition-pill-${trans}"]`).click();
      render(<ImportModal open onClose={vi.fn()} defaultProjectId="proj-1" />, container);
      pickFile(new File(['%PDF'], 'Decision Tune.pdf'));

      await vi.waitFor(() =>
        expect(action().selectedOptions[0].textContent).toBe('Needs a decision'),
      );
      expect([...action().options].map((option) => option.textContent)).toEqual([
        'Needs a decision',
        'Replace',
        'Keep Both',
        'Skip',
      ]);
      expect(submit().disabled).toBe(true);
      submit().click();
      expect(apply).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Batch Import Applied');

      await act(() => changeSelect(action(), choice));
      expect(submit().disabled).toBe(choice === 'skip');
      await act(() => element<HTMLButtonElement>('[aria-label="Rename Decision Tune"]').click());
      const draft = element<HTMLInputElement>('[aria-label="Rename song"]');
      await act(() => {
        draft.value = 'DECISION TUNE';
        draft.dispatchEvent(new Event('input', { bubbles: true }));
      });
      element<HTMLButtonElement>('[aria-label="Save song title"]').click();
      await vi.waitFor(() => {
        expect(element('[aria-label="Rename DECISION TUNE"]')).toBeTruthy();
        expect(action().value).toBe(choice);
      });

      await act(() => chooseDefault('C'));
      expect(analyze).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(action().value).toBe(choice));

      existingPdfId = 'candidate-v2';
      await act(() => chooseDefault('auto'));
      await vi.waitFor(() => expect(action().value).toBe(''));
      expect(submit().disabled).toBe(true);
      // Returning to a previous candidate does not resurrect an invalidated choice.
      existingPdfId = 'candidate-v1';
      await act(() => chooseDefault('C'));
      await vi.waitFor(() => expect(action().value).toBe(''));
      await act(() => changeSelect(action(), choice));
      await act(() => changeSelect(destination(), 'proj-2'));
      await vi.waitFor(() => expect(action().value).toBe(''));
      await act(() => changeSelect(destination(), 'proj-1'));
      await vi.waitFor(() => expect(action().value).toBe(''));
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('updates staged transposition to Bb on pill switch, merges into existing song without UPDATED/Replace, and commits Bb preserving C PDF', async () => {
    vi.spyOn(pdfJsRenderer, 'openDocument').mockResolvedValue({
      pageCount: 1,
      getPage: vi.fn(),
      renderPage: vi.fn(),
      getPageText: vi.fn().mockResolvedValue(''),
      getOutline: vi.fn().mockResolvedValue([]),
      dispose: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof pdfJsRenderer.openDocument>>);

    await db.songs.clear();
    await db.charts.clear();
    await db.pdfFiles.clear();

    const cPdfBytes = new Uint8Array([10, 20, 30]);
    const cHash = await sha256Hex(cPdfBytes);

    const song = {
      id: 'budo-song-1',
      title: 'Budo',
      normalizedTitle: 'budo',
      aliases: [],
      tags: [],
      updatedAt: Date.now(),
    };
    await putSong(song);
    songsSignal.value = [song];

    await putPdfFile({
      id: cHash,
      filename: 'Budo_C.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: cPdfBytes.byteLength,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: ['proj-1'],
      pageAnchors: [],
      createdAt: Date.now(),
    });

    const chart = {
      id: 'budo-chart-1',
      songId: song.id,
      pdfId: cHash,
      writtenFor: 'C' as const,
      pdfStartPage: 1,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: ['proj-1'],
      tags: [],
      updatedAt: Date.now(),
    };
    await putChart(chart);

    render(<ImportModal open={true} onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const fileInput = container.querySelector(
      '[data-testid="import-file-input"]',
    ) as HTMLInputElement;

    const newBbBytes = new Uint8Array([70, 80, 90]);
    const newBbHash = await sha256Hex(newBbBytes);

    const budoPdf = new File([newBbBytes], 'Budo.pdf', { type: 'application/pdf' });
    Object.defineProperty(fileInput, 'files', {
      value: [budoPdf],
      writable: true,
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    // Initially with 'auto' it falls back to C and detects as updated
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Budo');
      expect(container.textContent).toContain('UPDATED');
    });

    // Click the Bb pill
    const bbPill = container.querySelector(
      '[data-testid="transposition-pill-Bb"]',
    ) as HTMLButtonElement;
    expect(bbPill).not.toBeNull();
    bbPill.click();

    // Staging preview should now show:
    // - Group title "Budo" with "Merges into existing song"
    // - Transposition updated to "+ Bb" (NOT "UPDATED" and NOT "Replace")
    // - Action select dropdown is hidden!
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Merges into existing song');
      expect(container.textContent).toContain('+ Bb');
      expect(container.textContent).not.toContain('UPDATED');
      expect(container.textContent).not.toContain('Replace');
    });

    // Commit import
    const submitBtn = container.querySelector(
      '[data-testid="import-submit-btn"]',
    ) as HTMLButtonElement;
    expect(submitBtn).not.toBeNull();
    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Batch Import Applied');
    });

    // Check Dexie DB:
    // 1. Existing C chart is untouched
    // 2. Clean sibling Bb chart is created on the same Song
    const budoCharts = await db.charts.where('songId').equals(song.id).toArray();
    expect(budoCharts).toHaveLength(2);
    const cChart = budoCharts.find((c) => c.id === 'budo-chart-1');
    const bbChart = budoCharts.find((c) => c.id !== 'budo-chart-1');
    expect(cChart?.pdfId).toBe(cHash);
    expect(cChart?.writtenFor).toBe('C');
    expect(bbChart?.pdfId).toBe(newBbHash);
    expect(bbChart?.writtenFor).toBe('Bb');
    expect(bbChart?.projectIds).toEqual(['proj-1']);
  });

  it('shows BundleImportPreview before writing to DB and offers Open Setlist after confirming a setlist bundle', async () => {
    const syncPayload = JSON.stringify({
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope: 'setlist',
      bundleKind: 'setlist-sync',
      bundleLabel: 'Saturday Quartet',
      includesPdfBlobs: false,
      books: [],
      pdfFiles: [],
      songs: [
        {
          id: 'song-sync-1',
          title: 'Take The A Train',
          normalizedTitle: 'take the a train',
          aliases: [],
          tags: [],
          updatedAt: Date.now(),
        },
      ],
      charts: [],
      projects: [],
      setlists: [
        {
          id: 'set-sync-1',
          name: 'Saturday Quartet',
          items: [{ id: 'it-1', kind: 'placeholder', title: 'Take The A Train' }],
          updatedAt: Date.now(),
        },
      ],
    });
    const bundleFile = new File([syncPayload], 'saturday-quartet-sync.json', {
      type: 'application/json',
    });

    const onClose = vi.fn();
    render(<ImportModal open={true} onClose={onClose} defaultProjectId={null} />, container);

    const fileInput = container.querySelector(
      '[data-testid="import-file-input"]',
    ) as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      value: [bundleFile],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    // Preview card must appear with explicit badge & label
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bundle-import-preview"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="bundle-kind-badge"]')?.textContent).toBe(
      'Setlist Sync',
    );
    expect(container.querySelector('[data-testid="bundle-preview-label"]')?.textContent).toBe(
      'Saturday Quartet',
    );

    // Nothing should be written to IndexedDB before explicit confirmation!
    expect(await db.setlists.get('set-sync-1')).toBeUndefined();

    // Confirm import
    const confirmBtn = container.querySelector(
      '[data-testid="bundle-preview-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bundle-import-summary"]')).not.toBeNull();
    });
    expect(await db.setlists.get('set-sync-1')).toBeDefined();
    const receipt = container.querySelector('[data-testid="bundle-import-summary"]');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Setlist Sync imported');
    expect(receipt?.querySelector('[class*="statBox"]')).toBeNull();
    expect(receipt?.querySelector('[data-testid="missing-pdf-warning"]')).toBeNull();
    expect(receipt?.querySelector('[data-testid="bundle-import-done-btn"]')).not.toBeNull();
    expect(receipt?.querySelector('[data-testid="bundle-open-setlist-btn"]')).not.toBeNull();
  });

  it('shows a full-backup receipt with missing-PDF guidance and Done without Open Setlist', async () => {
    vi.spyOn(bundleService, 'inspectBundle').mockResolvedValue({
      bundleKind: 'full-backup',
      isLegacyInferred: false,
      bundleLabel: 'Full Library',
      scope: 'full',
      exportedAt: Date.now(),
      includesPdfBlobs: false,
      counts: {
        projects: 0,
        books: 0,
        songs: 0,
        charts: 0,
        chordCharts: 0,
        setlists: 1,
        pdfFiles: 1,
        audioTracks: 0,
        annotations: 0,
      },
      embeddedBlobCount: 0,
      embeddedBlobBytes: 0,
      matchedLocalPdfCount: 0,
      missingLocalPdfFilenames: ['Missing.pdf'],
    });
    vi.spyOn(bundleService, 'importBundle').mockResolvedValue({
      importedBlobs: 0,
      skippedBlobs: 0,
      writtenPdfCount: 0,
      skippedPdfCount: 0,
      mergedEntities: 2,
      missingPdfCount: 1,
      bundleKind: 'full-backup',
      bundleLabel: 'Full Library',
      primarySetlistId: 'setlist-from-full-backup',
    });
    const onClose = vi.fn();
    render(<ImportModal open={true} onClose={onClose} defaultProjectId={null} />, container);

    const fileInput = container.querySelector(
      '[data-testid="import-file-input"]',
    ) as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      value: [new File(['{}'], 'full-library.json', { type: 'application/json' })],
      configurable: true,
    });
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bundle-import-preview"]')).not.toBeNull();
    });
    (
      container.querySelector('[data-testid="bundle-preview-confirm-btn"]') as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bundle-import-summary"]')).not.toBeNull();
    });
    const receipt = container.querySelector('[data-testid="bundle-import-summary"]');
    expect(receipt?.querySelector('h3')?.textContent).toBe('Full Library backup imported');
    expect(receipt?.querySelector('[data-testid="missing-pdf-warning"]')?.textContent).toContain(
      '1 referenced PDF is not stored on this device.',
    );
    expect(receipt?.querySelector('[data-testid="bundle-open-setlist-btn"]')).toBeNull();

    const doneButton = receipt?.querySelector(
      '[data-testid="bundle-import-done-btn"]',
    ) as HTMLButtonElement;
    expect(doneButton.textContent).toBe('Done');
    doneButton.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pre-populates iReal input from initialFiles (.html with irealb://) without auto-importing until user clicks import', async () => {
    const importIrealSpy = vi.spyOn(importService, 'importIrealPlaylist').mockResolvedValue({
      playlistCount: 1,
      songCount: 1,
      matchedExistingSongs: 0,
      newSongs: 1,
      bookTitles: ['Shared Tunes (iReal)'],
    });

    const htmlContent =
      '<a href="irealb://Autumn%20Leaves=Kosma==Swing=G-==[T44C-7|F7|Bb^7Z===Shared%20Tunes">Shared Tunes</a>';
    const sharedFile = new File([htmlContent], 'shared-ireal.html', { type: 'text/html' });
    const onInitialConsumed = vi.fn();

    render(
      <ImportModal
        open={true}
        onClose={vi.fn()}
        defaultProjectId={null}
        initialFiles={[sharedFile]}
        onInitialConsumed={onInitialConsumed}
      />,
      container,
    );

    await vi.waitFor(() => {
      const linkInput = container.querySelector(
        '[data-testid="ireal-link-input"]',
      ) as HTMLInputElement | null;
      expect(linkInput).not.toBeNull();
      expect(linkInput?.value).toBe(htmlContent);
    });

    // Must NOT auto-write to DB on external launch
    expect(importIrealSpy).not.toHaveBeenCalled();
    expect(onInitialConsumed).toHaveBeenCalledTimes(1);

    // User clicks the Import Link button to confirm
    const importBtn = container.querySelector(
      '[data-testid="ireal-import-btn"]',
    ) as HTMLButtonElement;
    expect(importBtn.disabled).toBe(false);
    importBtn.click();

    await vi.waitFor(() => {
      expect(importIrealSpy).toHaveBeenCalledTimes(1);
    });
    expect(importIrealSpy).toHaveBeenCalledWith(htmlContent, { projectId: null });
  });
});
