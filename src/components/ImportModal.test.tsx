import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as bookIndexService from '../services/bookIndexService';
import { projectsSignal } from '../state/appState';
import { ImportModal } from './ImportModal';

describe('ImportModal - Fakebooks outside Projects', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [
      { id: 'proj-1', name: 'Gig Project', color: '#38bdf8', updatedAt: Date.now() },
    ];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('does not render Project selector dropdown in CSV Fakebook Index mode and omits projectId on import', async () => {
    const importCsvSpy = vi.spyOn(bookIndexService, 'importFakebookFromCsv').mockResolvedValue({
      book: {
        id: 'book:test',
        title: 'Test Fakebook',
        projectIds: [],
        updatedAt: Date.now(),
      },
      createdCharts: 10,
      createdSongs: 10,
      reusedSongs: 0,
    });

    render(<ImportModal open={true} onClose={vi.fn()} defaultProjectId="proj-1" />, container);

    const input = container.querySelector('[data-testid="import-file-input"]') as HTMLInputElement;

    const csvContent = 'title,page\nSong 1,1\nSong 2,2';
    const csvFile = new File([new TextEncoder().encode(csvContent)], 'test-fakebook.csv', {
      type: 'text/csv',
    });

    Object.defineProperty(input, 'files', {
      value: [csvFile],
      writable: true,
    });

    input.dispatchEvent(new Event('change', { bubbles: true }));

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
    expect(submitBtn).not.toBeNull();
    submitBtn.click();

    await vi.waitFor(() => {
      expect(importCsvSpy).toHaveBeenCalled();
    });

    const calledParams = importCsvSpy.mock.calls[0][0];
    expect(calledParams.projectId).toBeUndefined();
    expect(calledParams.bookTitle).toBe('test-fakebook');
  });
});
