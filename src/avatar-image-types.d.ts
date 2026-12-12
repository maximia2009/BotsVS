// The installed pure-JavaScript codecs do not ship these declarations.
declare module 'upng-js' {
  export interface DecodedPng {
    width: number;
    height: number;
    depth: number;
    ctype: number;
    data: Uint8Array;
    tabs: { tRNS?: number | number[] };
  }
  const UPNG: {
    decode(input: ArrayBuffer): DecodedPng;
    toRGBA8(input: DecodedPng): ArrayBuffer[];
  };
  export default UPNG;
}

declare module 'pako' {
  export class Inflate {
    constructor(options: { chunkSize: number; windowBits: number });
    onData: (chunk: Uint8Array) => void;
    push(input: Uint8Array, finish: boolean): boolean;
    ended: boolean;
    err: number;
    strm: { avail_in: number };
  }
  export function deflate(input: Uint8Array): Uint8Array;
}
