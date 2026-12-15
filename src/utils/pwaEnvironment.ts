export type PwaOs = 'ios' | 'android' | 'desktop';
export type PwaBrowser = 'safari' | 'chrome' | 'firefox' | 'edge' | 'other';
export type InstallUrgency = 'installed' | 'recommended' | 'warning';

export interface InstallGuidance {
  title: string;
  steps: string;
  urgency: InstallUrgency;
  warningNote?: string;
}

export interface PwaEnvironment {
  isStandalone: boolean;
  os: PwaOs;
  browser: PwaBrowser;
  installGuidance: InstallGuidance;
}

export interface PwaEnvironmentOverrides {
  ua?: string;
  standalone?: boolean;
  maxTouchPoints?: number;
}

function detectIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav =
    typeof navigator !== 'undefined' ? (navigator as Navigator & { standalone?: boolean }) : null;
  const mediaStandalone =
    typeof window.matchMedia === 'function' &&
    Boolean(window.matchMedia('(display-mode: standalone)').matches);
  return mediaStandalone || nav?.standalone === true;
}

function detectOs(ua: string, maxTouchPoints: number): PwaOs {
  if (/iPad|iPhone|iPod/i.test(ua) || (ua.includes('Macintosh') && maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/Android/i.test(ua)) {
    return 'android';
  }
  return 'desktop';
}

function detectBrowser(ua: string): PwaBrowser {
  if (/EdgA|EdgiOS|Edg\//i.test(ua)) {
    return 'edge';
  }
  if (/FxiOS|Firefox/i.test(ua)) {
    return 'firefox';
  }
  if (/CriOS|Chrome|Chromium/i.test(ua)) {
    return 'chrome';
  }
  if (/Safari/i.test(ua)) {
    return 'safari';
  }
  return 'other';
}

function buildInstallGuidance(
  isStandalone: boolean,
  os: PwaOs,
  browser: PwaBrowser,
): InstallGuidance {
  if (isStandalone) {
    return {
      title: 'Installed as App',
      steps: 'Running in standalone mode with isolated app chrome.',
      urgency: 'installed',
    };
  }

  if (os === 'ios') {
    if (browser === 'safari') {
      return {
        title: 'Add to Home Screen (Required for Offline Safety)',
        steps: 'Tap the Share button (□↑), then tap "Add to Home Screen".',
        urgency: 'warning',
        warningNote:
          'Safari browser tabs can clear local storage after 7 days of inactivity. Installing to Home Screen exempts HipFolio.',
      };
    }
    return {
      title: 'Open in Safari to Install',
      steps:
        'Copy this URL into Safari, then tap Share → "Add to Home Screen" for full offline reliability.',
      urgency: 'warning',
      warningNote: 'Non-Safari iOS tabs have stricter storage eviction limits.',
    };
  }

  if (os === 'android' && browser === 'firefox') {
    return {
      title: 'Install via Firefox Menu',
      steps: 'Tap the ⋮ menu → "Add app to home screen".',
      urgency: 'recommended',
    };
  }

  if ((os === 'android' || os === 'desktop') && (browser === 'chrome' || browser === 'edge')) {
    return {
      title: 'Install as App',
      steps:
        'Install for fullscreen stage mode, offline icon access, and automatic persistent storage.',
      urgency: 'recommended',
    };
  }

  return {
    title: 'Offline Ready in Browser',
    steps: 'Pin this tab or bookmark it. Enable Persistent Storage below to protect your library.',
    urgency: 'recommended',
  };
}

export function detectPwaEnvironment(overrides?: PwaEnvironmentOverrides): PwaEnvironment {
  const isStandalone =
    overrides?.standalone !== undefined ? overrides.standalone : detectIsStandalone();
  const ua = overrides?.ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const maxTouchPoints =
    overrides?.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0);

  const os = detectOs(ua, maxTouchPoints);
  const browser = detectBrowser(ua);
  const installGuidance = buildInstallGuidance(isStandalone, os, browser);

  return {
    isStandalone,
    os,
    browser,
    installGuidance,
  };
}
