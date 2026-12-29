// Device-local opt-ins are deliberately separate from transferable AppSettings.
const STAGE_ANNOTATIONS_KEY = 'hipfolio.experimental.stageAnnotations';

export function isStageAnnotationsEnabled(): boolean {
  try {
    return window.localStorage.getItem(STAGE_ANNOTATIONS_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setStageAnnotationsEnabled(enabled: boolean): boolean {
  try {
    if (enabled) window.localStorage.setItem(STAGE_ANNOTATIONS_KEY, 'true');
    else window.localStorage.removeItem(STAGE_ANNOTATIONS_KEY);
    return true;
  } catch {
    return false;
  }
}
