/** Detect a supported image MIME type from its magic bytes. */
export function detectImageMediaType(data: Uint8Array): string | undefined {
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 6 && ascii(data, 0, 3) === 'GIF'
    && (ascii(data, 3, 3) === '87a' || ascii(data, 3, 3) === '89a')) {
    return 'image/gif'
  }
  if (data.length >= 12 && ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 4) === 'WEBP') {
    return 'image/webp'
  }
  return undefined
}

/** Decode a short ASCII span. */
function ascii(data: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...data.subarray(offset, offset + length))
}
