// control characters (ESC among them, which starts a terminal escape sequence) and the invisible ones that reorder or hide
// text (zero-width, bidi overrides, line and paragraph separators)
// eslint-disable-next-line no-control-regex
const UNSAFE_TO_PRINT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/**
 * Text taken from the scanned code (an event name, a resolved value, a template expression) as it is safe to put on a
 * terminal: a repository can write anything in a string, and an escape sequence in a name would be run by the terminal
 * of whoever scans it. Such characters are shown as `\n`, `\x1b` or `\u202e`. `keepLines` leaves line breaks and tabs
 * as they are, for a multi-line message (an error) that quotes such text.
 */
export function printable(text: string, { keepLines = false }: { keepLines?: boolean } = {}): string {
  return text.replace(UNSAFE_TO_PRINT, (char) => {
    if (keepLines && (char === "\n" || char === "\t")) return char;
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    const code = char.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}
