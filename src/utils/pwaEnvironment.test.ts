import { describe, expect, it } from 'vitest';
import { detectPwaEnvironment } from './pwaEnvironment';

describe('detectPwaEnvironment', () => {
  it('detects iPadOS Safari via desktop-class Macintosh UA + maxTouchPoints > 1', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(env.isStandalone).toBe(false);
    expect(env.os).toBe('ios');
    expect(env.browser).toBe('safari');
    expect(env.installGuidance.urgency).toBe('warning');
    expect(env.installGuidance.title).toContain('Add to Home Screen');
    expect(env.installGuidance.steps).toContain('Share');
    expect(env.installGuidance.warningNote).toContain('7 days');
  });

  it('detects iPhone Chrome (CriOS) and warns to open in Safari', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.6312.52 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(env.isStandalone).toBe(false);
    expect(env.os).toBe('ios');
    expect(env.browser).toBe('chrome');
    expect(env.installGuidance.urgency).toBe('warning');
    expect(env.installGuidance.title).toBe('Open in Safari to Install');
    expect(env.installGuidance.warningNote).toContain('eviction');
  });

  it('detects iPhone Firefox (FxiOS) and warns to open in Safari', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/124.0 Mobile/15E148 Safari/605.1.15',
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(env.os).toBe('ios');
    expect(env.browser).toBe('firefox');
    expect(env.installGuidance.urgency).toBe('warning');
    expect(env.installGuidance.title).toBe('Open in Safari to Install');
  });

  it('detects Android Chrome as recommended install', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.6312.80 Mobile Safari/537.36',
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(env.isStandalone).toBe(false);
    expect(env.os).toBe('android');
    expect(env.browser).toBe('chrome');
    expect(env.installGuidance.urgency).toBe('recommended');
    expect(env.installGuidance.title).toBe('Install as App');
    expect(env.installGuidance.warningNote).toBeUndefined();
  });

  it('detects Android Firefox with menu instructions', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Android 14; Mobile; rv:124.0) Gecko/124.0 Firefox/124.0',
      maxTouchPoints: 5,
      standalone: false,
    });

    expect(env.os).toBe('android');
    expect(env.browser).toBe('firefox');
    expect(env.installGuidance.urgency).toBe('recommended');
    expect(env.installGuidance.title).toBe('Install via Firefox Menu');
    expect(env.installGuidance.steps).toContain('Add app to home screen');
  });

  it('detects Desktop Chrome and Edge as recommended install', () => {
    const chromeEnv = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      standalone: false,
    });
    expect(chromeEnv.os).toBe('desktop');
    expect(chromeEnv.browser).toBe('chrome');
    expect(chromeEnv.installGuidance.title).toBe('Install as App');
    expect(chromeEnv.installGuidance.urgency).toBe('recommended');

    const edgeEnv = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0',
      maxTouchPoints: 0,
      standalone: false,
    });
    expect(edgeEnv.os).toBe('desktop');
    expect(edgeEnv.browser).toBe('edge');
    expect(edgeEnv.installGuidance.title).toBe('Install as App');
  });

  it('detects Desktop Firefox with offline-ready browser guidance', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:124.0) Gecko/20100101 Firefox/124.0',
      maxTouchPoints: 0,
      standalone: false,
    });

    expect(env.os).toBe('desktop');
    expect(env.browser).toBe('firefox');
    expect(env.installGuidance.urgency).toBe('recommended');
    expect(env.installGuidance.title).toBe('Offline Ready in Browser');
    expect(env.installGuidance.steps).toContain('Persistent Storage');
  });

  it('returns installed status when already running in standalone mode', () => {
    const env = detectPwaEnvironment({
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      maxTouchPoints: 5,
      standalone: true,
    });

    expect(env.isStandalone).toBe(true);
    expect(env.os).toBe('ios');
    expect(env.installGuidance.urgency).toBe('installed');
    expect(env.installGuidance.title).toBe('Installed as App');
    expect(env.installGuidance.warningNote).toBeUndefined();
  });
});
