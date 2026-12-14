/**
 * Returns the byte length of the longest valid UTF-8 prefix in `buffer`.
 * When `hasMoreBytes` is true the trailing sequence is treated as incomplete
 * and removed, so callers never split a multi-byte character.
 */
export function utf8PrefixLength(buffer: Buffer, hasMoreBytes: boolean): number {
  if (buffer.length === 0) return 0;
  if (!hasMoreBytes) return buffer.length;

  let leadIndex = buffer.length - 1;
  while (leadIndex >= 0 && (buffer[leadIndex]! & 0xc0) === 0x80) {
    leadIndex--;
  }
  if (leadIndex < 0) return 0;

  const lead = buffer[leadIndex]!;
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const present = buffer.length - leadIndex;
  return present >= needed ? buffer.length : leadIndex;
}

export function utf8SlicePrefix(buffer: Buffer, maxBytes: number): { text: string; bytes: number } {
  const slice = buffer.subarray(0, Math.max(0, maxBytes));
  const complete = slice.length < buffer.length;
  const length = utf8PrefixLength(slice, complete);
  return { text: slice.subarray(0, length).toString("utf8"), bytes: length };
}
