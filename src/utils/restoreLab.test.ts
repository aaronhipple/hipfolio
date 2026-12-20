import { describe, expect, it } from 'vitest';
import {
  canInitiateExperimentalRestore,
  getRestoreLabLabel,
  isRestoreLabRequested,
  RESTORE_LAB_AVAILABLE,
  RESTORE_LAB_MODE,
} from './restoreLab';

describe('restoreLab build flags', () => {
  it('keeps the lab available in dev/test but requires explicit opt-in', () => {
    expect(RESTORE_LAB_MODE).toBe('dev');
    expect(RESTORE_LAB_AVAILABLE).toBe(true);
    expect(isRestoreLabRequested('?restoreLab=1')).toBe(true);
    expect(isRestoreLabRequested('?restoreLab=0')).toBe(false);
    expect(isRestoreLabRequested('')).toBe(false);
  });

  it('allows initiation in dev and QA but not in rollback or production', () => {
    expect(canInitiateExperimentalRestore('dev')).toBe(true);
    expect(canInitiateExperimentalRestore('qa')).toBe(true);
    expect(canInitiateExperimentalRestore('rollback')).toBe(false);
    expect(canInitiateExperimentalRestore(null)).toBe(false);
  });

  it('shows the lab in explicit static modes even if an existing install launches without a query', () => {
    expect(isRestoreLabRequested('', 'qa', true)).toBe(true);
    expect(isRestoreLabRequested('', 'rollback', true)).toBe(true);
    expect(isRestoreLabRequested('', 'qa', false)).toBe(false);
    expect(isRestoreLabRequested('', 'dev', true)).toBe(false);
    expect(isRestoreLabRequested('?restoreLab=1', null, true)).toBe(false);
  });

  it('labels explicit build modes and keeps production disabled', () => {
    expect(getRestoreLabLabel('qa')).toBe('QA');
    expect(getRestoreLabLabel('rollback')).toBe('Rollback');
    expect(getRestoreLabLabel('dev')).toBe('DEV');
    expect(getRestoreLabLabel(null)).toBe('Disabled');
    expect(isRestoreLabRequested('?restoreLab=1', null)).toBe(false);
  });
});
