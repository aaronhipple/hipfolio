declare module 'pako/lib/zlib/zstream.js' {
  export default class ZStream {
    input: Uint8Array | null;
    next_in: number;
    avail_in: number;
    total_in: number;
    output: Uint8Array | null;
    next_out: number;
    avail_out: number;
    total_out: number;
    msg: string;
    state: unknown;
    data_type: number;
    adler: number;
  }
}

declare module 'pako/lib/zlib/inflate.js' {
  interface InflateStream {
    input: Uint8Array | null;
    next_in: number;
    avail_in: number;
    total_in: number;
    output: Uint8Array | null;
    next_out: number;
    avail_out: number;
    total_out: number;
    msg: string;
    state: unknown;
  }

  const zlibInflate: {
    inflateInit2(strm: InflateStream, windowBits: number): number;
    inflate(strm: InflateStream, flush: number): number;
    inflateEnd(strm: InflateStream): number;
  };

  export default zlibInflate;
}
