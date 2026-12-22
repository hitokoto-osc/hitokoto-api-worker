import data from './gbk-data.ts'

// Generated little-endian BMP table. Native base64 decoding avoids a loop over
// the WHATWG index on the first GBK request in each isolate.
let table: string | undefined
export function gbk(text: string) {
  table ??= atob(data)
  const out = new Uint8Array(text.length * 2)
  let i = 0
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0
    const value =
      cp < 128
        ? cp
        : cp > 0xffff
          ? 63
          : table.charCodeAt(cp * 2) | (table.charCodeAt(cp * 2 + 1) << 8) || 63
    if (value > 255) out[i++] = value >> 8
    out[i++] = value
  }
  return out.subarray(0, i)
}
