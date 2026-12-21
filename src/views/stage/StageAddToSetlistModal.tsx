import type { JSX } from 'preact';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconCheck } from '../../components/Icons';
import type { Setlist } from '../../model/types';
import { appendChartToSetlist, SetlistAppendError } from '../../services/setlistService';
import { chartsSignal, projectsSignal, setlistsSignal, songsSignal } from '../../state/appState';
import styles from './StageAddToSetlistModal.module.css';

export interface StageSetlistChart {
  chartId: string;
  title: string;
  edition: string;
  originProjectId?: string;
}

interface StageAddToSetlistModalProps {
  chart: StageSetlistChart;
  onCancel: () => void;
  onAdded: (setlistName: string) => void;
}

function describeContents(items: Setlist['items'], chartTitles: ReadonlyMap<string, string>) {
  const titles: string[] = [];
  let tuneCount = 0;
  for (const item of items) {
    if (item.kind === 'section') continue;
    tuneCount += 1;
    if (titles.length === 2) continue;
    const title = (item.kind === 'chart' ? chartTitles.get(item.chartId) : item.title)?.trim();
    if (title) titles.push(title);
  }
  if (!tuneCount) return 'No tunes';
  const count = `${tuneCount.toLocaleString()} ${tuneCount === 1 ? 'tune' : 'tunes'}`;
  return titles.length
    ? `${count}: ${titles.join(', ')}${tuneCount > titles.length ? '…' : ''}`
    : count;
}

function describeUpdate(updatedAt: number) {
  const date = new Date(updatedAt);
  if (!Number.isFinite(date.getTime())) return '';
  return `Updated ${date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

export function StageAddToSetlistModal({
  chart,
  onCancel,
  onAdded,
}: StageAddToSetlistModalProps): JSX.Element {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setlists = setlistsSignal.value;
  const projects = projectsSignal.value;
  const charts = chartsSignal.value;
  const songs = songsSignal.value;
  const destinations = useMemo(() => {
    const projectNames = new Map(projects.map(({ id, name }) => [id, name]));
    const counts = new Map<string, number>();
    const rows = setlists.map(({ id, name, projectId, items, updatedAt }) => {
      const projectName = projectId
        ? (projectNames.get(projectId) ?? 'Missing project')
        : 'No project';
      const labelKey = JSON.stringify([name.toLocaleLowerCase(), projectName.toLocaleLowerCase()]);
      counts.set(labelKey, (counts.get(labelKey) ?? 0) + 1);
      return {
        id,
        name,
        projectName,
        labelKey,
        items,
        updatedAt,
        preferred: projectId !== undefined && projectId === chart.originProjectId,
      };
    });
    const songTitles = new Map(songs.map(({ id, title }) => [id, title]));
    const chartTitles = new Map(charts.map(({ id, songId }) => [id, songTitles.get(songId) ?? '']));
    const contextCounts = new Map<string, number>();
    const sorted = rows
      .sort(
        (a, b) =>
          Number(b.preferred) - Number(a.preferred) ||
          a.name.localeCompare(b.name) ||
          a.projectName.localeCompare(b.projectName) ||
          a.id.localeCompare(b.id),
      )
      .map(({ id, name, projectName, labelKey, items, updatedAt }) => {
        const details =
          (counts.get(labelKey) ?? 0) > 1
            ? [describeContents(items, chartTitles), describeUpdate(updatedAt)]
                .filter(Boolean)
                .join(' · ')
            : '';
        const contextKey = JSON.stringify([labelKey, details.toLocaleLowerCase()]);
        contextCounts.set(contextKey, (contextCounts.get(contextKey) ?? 0) + 1);
        return { id, name, projectName, details, contextKey };
      });
    const occurrences = new Map<string, number>();
    return sorted.map(({ contextKey, details, ...row }) => {
      if ((contextCounts.get(contextKey) ?? 0) <= 1) return { ...row, details };
      const occurrence = (occurrences.get(contextKey) ?? 0) + 1;
      occurrences.set(contextKey, occurrence);
      return { ...row, details: `${details} · List ${occurrence.toLocaleString()}` };
    });
  }, [chart.originProjectId, charts, projects, setlists, songs]);

  const selected = destinations.find(({ id }) => id === selectedId);
  const failure =
    error ??
    (selectedId !== null && !selected && !saving
      ? 'That setlist no longer exists. Choose another setlist.'
      : null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', ''); // DOM test environments without native dialog support.
    titleRef.current?.focus();
    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    };
  }, []);

  const cancel = () => {
    if (!savingRef.current) onCancel();
  };

  const save = async () => {
    if (!selected || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    let destinationName: string;
    try {
      const updated = await appendChartToSetlist(selected.id, chart.chartId);
      destinationName = updated.name;
    } catch (err) {
      savingRef.current = false;
      if (dialogRef.current) {
        setSaving(false);
        setError(
          err instanceof SetlistAppendError ? err.message : 'Could not add the chart. Try again.',
        );
      }
      return;
    }
    if (dialogRef.current) onAdded(destinationName);
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-modal="true"
      data-interactive="true"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          cancel();
        } else if (event.key === 'Tab') {
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          );
          const focused = document.activeElement;
          const index = focused instanceof HTMLButtonElement ? controls.indexOf(focused) : -1;
          const next = event.shiftKey
            ? (controls[index - 1] ?? controls.at(-1))
            : (controls[index + 1] ?? controls[0]);
          event.preventDefault();
          next?.focus();
        }
      }}
    >
      <div className={styles.content}>
        <header>
          <h2 id={titleId} ref={titleRef} tabIndex={-1}>
            Add to Setlist
          </h2>
          <p id={descriptionId}>
            Choose a saved setlist for <strong>{chart.title}</strong> · {chart.edition}.
          </p>
        </header>
        {destinations.length ? (
          <ul className={styles.destinations} aria-label="Saved setlists">
            {destinations.map(({ id, name, projectName, details }) => (
              <li key={id}>
                <button
                  type="button"
                  className={styles.destination}
                  aria-pressed={selectedId === id}
                  aria-disabled={saving}
                  onClick={() => {
                    if (savingRef.current) return;
                    setSelectedId(id);
                    setError(null);
                  }}
                >
                  <span className={styles.destinationLabel}>
                    {name}
                    <small>{projectName}</small>
                    {details && <small>{details}</small>}
                  </span>
                  {selectedId === id && <IconCheck size={18} className={styles.selectionIcon} />}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.empty}>
            No saved setlists. Create one from the Library, then try again.
          </p>
        )}
        {failure && (
          <p className={styles.error} role="alert">
            {failure}
          </p>
        )}
        <div className={styles.actions}>
          <button type="button" aria-disabled={saving} onClick={cancel}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.confirm}
            disabled={!selected}
            aria-disabled={saving || !selected}
            onClick={() => void save()}
          >
            {saving ? 'Adding…' : 'Add Chart'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
