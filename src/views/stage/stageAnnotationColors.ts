export const defaultAnnotationColor = '#c12637';

export const annotationColorPresets = [
  { name: 'Red', color: defaultAnnotationColor },
  { name: 'Gold', color: '#ffcb24' },
  { name: 'Green', color: '#198754' },
  { name: 'Blue', color: '#245fca' },
  { name: 'Black', color: '#111111' },
] as const;

const storageKey = 'hipfolio.stageAnnotationColor.v1';

export function normalizeAnnotationColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

export function readAnnotationColor(): string {
  try {
    return normalizeAnnotationColor(localStorage.getItem(storageKey)) ?? defaultAnnotationColor;
  } catch {
    return defaultAnnotationColor;
  }
}

export function saveAnnotationColor(value: string): void {
  const color = normalizeAnnotationColor(value);
  if (!color) return;
  try {
    localStorage.setItem(storageKey, color);
  } catch {
    // The in-memory setting remains usable when storage is unavailable.
  }
}

// Give arbitrary ink (including white) a readable background in the text editor.
export function annotationTextBackground(color: string): string {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const s = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000' : '#fff';
}
