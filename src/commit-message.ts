/** Placing, finding and removing the AI marker inside a commit message file. */

const MARKER_LINE_RE = /^[ \t]*impacted by ai\b/i;
const TRAILER_RE = /^[A-Za-z0-9][A-Za-z0-9-]*[ \t]*:[ \t]+\S/;
const CHERRY_PICK_TRAILER_RE = /^\(cherry picked from commit [0-9a-f]+\)$/;
const CO_AUTHOR_RE = /^Co-authored-by: [\x20-\x3B\x3D\x3F-\x7E]{1,200}<[^<>\s]{1,200}>$/i;
const SCISSORS_RE = /^\S+ -{8,} >8 -{8,}$/;

export interface MessageOptions {
    /** An editor is used, so git will strip comment lines from the message. */
    editor: boolean;
    commentChar?: string;
}

function isComment(line: string, options: MessageOptions): boolean {
    return options.editor && line.startsWith(options.commentChar || '#');
}

/** Split off what git discards: everything from the scissors line, or the trailing comment block. */
function splitMessage(text: string, options: MessageOptions): { body: string[]; tail: string[] } {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    let end = options.editor ? lines.findIndex((line) => SCISSORS_RE.test(line)) : -1;
    if (end === -1) { end = lines.length; }
    while (end > 0 && (lines[end - 1].trim() === '' || isComment(lines[end - 1], options))) { end--; }
    const tail = lines.slice(end);
    return { body: lines.slice(0, end), tail: tail.some((line) => line.trim() !== '') ? tail : [] };
}

/** The text git would keep, without comments and surrounding blank lines. */
export function messageContent(text: string, options: MessageOptions): string {
    return splitMessage(text, options).body.filter((line) => !isComment(line, options)).join('\n').trim();
}

/** The longest AI marker line of the message, or null. */
export function findMarker(text: string, options: MessageOptions = { editor: false }): string | null {
    const markers = messageContent(text, options).split('\n').filter((line) => MARKER_LINE_RE.test(line));
    return markers.sort((a, b) => b.length - a.length)[0]?.trim() ?? null;
}

/** Index where the trailer block (Co-authored-by, Signed-off-by, ...) starts, or body.length. */
function trailerStart(body: string[]): number {
    let start = body.length;
    while (start > 0 && body[start - 1].trim() !== '') { start--; }
    const block = body.slice(start);
    const isTrailerBlock = start > 0 && block.length > 0 && !/^\s/.test(block[0]) &&
        block.every((line) => TRAILER_RE.test(line) || /^[ \t]+\S/.test(line) || CHERRY_PICK_TRAILER_RE.test(line));
    return isTrailerBlock ? start : body.length;
}

/**
 * Add the marker as its own paragraph, above any trailers so that git and GitHub
 * keep recognising them, and above the text git discards.
 */
export function insertMarker(text: string, marker: string, coAuthors: string[], options: MessageOptions): string {
    const { body, tail } = splitMessage(text, options);
    const start = trailerStart(body);
    const main = body.slice(0, start);
    while (main.length > 0 && main[main.length - 1].trim() === '') { main.pop(); }
    const trailers = body.slice(start);
    for (const line of coAuthors) {
        if (!trailers.some((t) => t.toLowerCase() === line.toLowerCase())) { trailers.push(line); }
    }
    return [
        ...main, '', marker,
        ...(trailers.length > 0 ? ['', ...trailers] : []),
        ...(tail.length > 0 ? ['', ...tail.slice(tail.findIndex((line) => line.trim() !== ''))] : ['']),
    ].join('\n');
}

/** Take all marker lines out of the message, together with the blank line insertMarker added. */
export function extractMarkers(text: string, options: MessageOptions): { text: string; markers: string[] } {
    const { body } = splitMessage(text, options);
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const markers: string[] = [];
    for (let at = body.length - 1; at >= 0; at--) {
        if (!MARKER_LINE_RE.test(lines[at])) { continue; }
        markers.unshift(...lines.splice(at, 1));
        if (at > 0 && lines[at - 1].trim() === '' && (lines[at] ?? '').trim() === '') { lines.splice(at - 1, 1); }
    }
    return markers.length > 0 ? { text: lines.join('\n'), markers } : { text, markers };
}

/** Split a pending flag file into its marker line and the co-author trailers some writers add. */
export function parseFlag(flag: string): { marker: string; coAuthors: string[] } {
    const [first, ...rest] = flag.replace(/\r\n/g, '\n').trim().split('\n').map((line) => line.trim());
    return { marker: MARKER_LINE_RE.test(first) ? first : 'Impacted by AI', coAuthors: rest.filter((line) => CO_AUTHOR_RE.test(line)) };
}
