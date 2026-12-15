/* Bytes to text and back. A textarea only knows Unicode with \n between lines,
   so what a file had instead is noted on the way in and put back on the way
   out: one that is opened and saved untouched comes out byte for byte the same,
   unless it mixed its line endings. */
window.TextCodec = (() => {
  'use strict';

  const MARKS = { 'utf-8': [0xEF, 0xBB, 0xBF], 'utf-16le': [0xFF, 0xFE], 'utf-16be': [0xFE, 0xFF] };
  const LEGACY = 'windows-1252';   // what old Western files that are not UTF-8 nearly always are

  /* Returns null for something that is not text. */
  function decode(buffer) {
    const bytes = new Uint8Array(buffer);
    const marked = Object.keys(MARKS).find((name) => MARKS[name].every((byte, i) => bytes[i] === byte));
    let encoding = marked || 'utf-8';
    let text;
    try {
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch (e) {
      if (marked) return null;
      encoding = LEGACY;
      text = new TextDecoder(encoding).decode(bytes);
    }
    if (text.includes('\0')) return null;
    return { text: text.replace(/\r\n?/g, '\n'), encoding, bom: Boolean(marked), ...lineEndings(text) };
  }

  /* The commonest kind, and whether there was more than one. */
  function lineEndings(text) {
    const counts = { '\n': 0, '\r\n': 0, '\r': 0 };
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 10) counts['\n']++;
      else if (code === 13) {
        if (text.charCodeAt(i + 1) === 10) { counts['\r\n']++; i++; }
        else counts['\r']++;
      }
    }
    const found = Object.keys(counts).filter((eol) => counts[eol]).sort((a, b) => counts[b] - counts[a]);
    return { eol: found[0] || '\n', mixed: found.length > 1 };
  }

  /* Says which encoding it used: the old one has room for 256 characters, and
     text with any other in it has to become UTF-8. */
  function encode(text, { encoding, bom, eol }) {
    const out = eol === '\n' ? text : text.replace(/\n/g, eol);
    if (encoding === LEGACY) {
      const bytes = toLegacy(out);
      if (bytes) return { bytes, encoding };
      encoding = 'utf-8';
    }
    const body = encoding === 'utf-8' ? new TextEncoder().encode(out) : toUTF16(out, encoding === 'utf-16le');
    if (!bom) return { bytes: body, encoding };
    const mark = MARKS[encoding];
    const bytes = new Uint8Array(mark.length + body.length);
    bytes.set(mark);
    bytes.set(body, mark.length);
    return { bytes, encoding };
  }

  function toUTF16(text, little) {
    const view = new DataView(new ArrayBuffer(text.length * 2));
    for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), little);
    return new Uint8Array(view.buffer);
  }

  let legacyBytes;
  function toLegacy(text) {
    if (!legacyBytes) {
      const all = new TextDecoder(LEGACY).decode(Uint8Array.from({ length: 256 }, (_, i) => i));
      legacyBytes = new Map(Array.from(all, (character, byte) => [character.charCodeAt(0), byte]));
    }
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const byte = legacyBytes.get(text.charCodeAt(i));
      if (byte === undefined) return null;
      bytes[i] = byte;
    }
    return bytes;
  }

  return { decode, encode };
})();
