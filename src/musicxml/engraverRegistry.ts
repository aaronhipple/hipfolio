import type {
  MusicXmlEngineId,
  MusicXmlEngraveRequest,
  MusicXmlEngraveResult,
  MusicXmlEngraver,
} from './types';

const MAX_CACHE_ENTRIES = 24;
const engraveCache = new Map<string, MusicXmlEngraveResult>();

function hashXml(xml: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${xml.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function buildCacheKey(id: MusicXmlEngineId, req: MusicXmlEngraveRequest): string {
  const quantizedWidth = Math.round((req.widthPx || 900) / 32) * 32;
  return [
    id,
    hashXml(req.xml),
    req.semitoneOffset,
    req.targetWrittenKey.display,
    req.targetWrittenKey.quality,
    req.sourceFifths,
    req.clef,
    req.showLyrics ? '1' : '0',
    req.avoidDoubleAccidentals ? '1' : '0',
    quantizedWidth,
  ].join('|');
}

export async function loadMusicXmlEngraver(id: MusicXmlEngineId): Promise<MusicXmlEngraver> {
  if (id === 'osmd') {
    const mod = await import('./engines/mxl-engine-osmd');
    return mod.osmdEngraver;
  }
  const mod = await import('./engines/mxl-engine-verovio');
  return mod.verovioEngraver;
}

export async function engraveMusicXml(
  id: MusicXmlEngineId,
  req: MusicXmlEngraveRequest,
): Promise<MusicXmlEngraveResult> {
  const cacheKey = buildCacheKey(id, req);
  const cached = engraveCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    engraveCache.delete(cacheKey);
    engraveCache.set(cacheKey, cached);
    return cached;
  }

  const engraver = await loadMusicXmlEngraver(id);
  const result = await engraver.engrave(req);

  if (engraveCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = engraveCache.keys().next().value;
    if (oldestKey !== undefined) {
      engraveCache.delete(oldestKey);
    }
  }
  engraveCache.set(cacheKey, result);
  return result;
}
