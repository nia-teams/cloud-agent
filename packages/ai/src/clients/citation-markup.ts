const RAW_CITATION_RE = /\uE200[\w-]+(?:\uE202[\w-]+)+\uE201/g;
const RAW_COMPLETE_RE = /^\uE200[\w-]+(?:\uE202[\w-]+)+\uE201/;
const RAW_PREFIX_RE = /^\uE200(?:[\w-]+(?:\uE202[\w-]+)*\uE202?)?$/;

const JSON_START = '(?:\\uE200|\\\\u[eE]200)';
const JSON_SEP = '(?:\\uE202|\\\\u[eE]202)';
const JSON_END = '(?:\\uE201|\\\\u[eE]201)';
const JSON_ESC_PREFIX = '\\\\(?:u(?:[eE](?:2(?:0)?)?)?)?';

const JSON_FALLBACK_RE = /(\\*)(?:(\uE200)|\\u[eE]200)[\w-]+(?:(?:\uE202|\\u[eE]202)[\w-]+)+(?:\uE201|\\u[eE]201)/g;
const JSON_COMPLETE_RE = new RegExp(`^${JSON_START}[\\w-]+(?:${JSON_SEP}[\\w-]+)+${JSON_END}`);
const JSON_PREFIX_RE = new RegExp(
    `^(?:${JSON_ESC_PREFIX}|${JSON_START}(?:[\\w-]+(?:${JSON_SEP}[\\w-]+)*(?:${JSON_SEP}|${JSON_ESC_PREFIX})?)?)$`,
);

const BACKSLASH_CODE = 92;

/**
 * Strips complete OpenAI private-use citation markup (`\uE200<family>(\uE202<id>)+\uE201`).
 * Leaves unrelated PUA characters and unclosed/malformed sequences untouched.
 */
export function stripCitationMarkup(text: string): string {
    return text.includes('\uE200') ? text.replace(RAW_CITATION_RE, '') : text;
}

/**
 * Strips raw and JSON-escaped citation markup from serialized tool-call JSON arguments.
 * Returns the original string unchanged when nothing is removed, and falls back to
 * backslash-parity-aware regex stripping on invalid JSON.
 */
export function stripCitationMarkupFromToolInput(input: string): string {
    if (!input.includes('\uE200') && !/\\u[eE]200/.test(input)) {
        return input;
    }
    try {
        let changed = false;
        const cleaned: unknown = JSON.parse(input, (_key, value: unknown) => {
            if (typeof value !== 'string') return value;
            const next = stripCitationMarkup(value);
            if (next !== value) changed = true;
            return next;
        });
        return changed ? JSON.stringify(cleaned) : input;
    }
    catch {
        // Even preceding backslashes => active `\uE200` escape (strip); odd => escaped literal `\\uE200` (keep).
        return input.replace(JSON_FALLBACK_RE, (match, slashes: string, rawStart?: string) =>
            rawStart || slashes.length % 2 === 0 ? slashes : match,
        );
    }
}

interface StreamBufferState {
    pending: string;
    /** In JSON mode: true when emitted output ended on an odd run of backslashes. */
    pendingEscape: boolean;
}

export interface CitationMarkupStreamSanitizerOptions {
    json?: boolean;
}

/**
 * Stateful per-stream citation markup sanitizer that buffers potential partial markers across
 * SSE chunks and releases any unclosed trailing fragments on flush.
 */
export class CitationMarkupStreamSanitizer {
    private readonly json: boolean;
    private readonly states = new Map<string, StreamBufferState>();

    constructor(options: CitationMarkupStreamSanitizerOptions = {}) {
        this.json = options.json ?? false;
    }

    push(id: string, delta: string): string {
        if (!delta) return '';
        let state = this.states.get(id);
        const mayTrigger = delta.includes('\uE200') || (this.json && delta.includes('\\'));
        if (!mayTrigger && !state?.pending) {
            if (state) state.pendingEscape = false;
            return delta;
        }
        if (!state) {
            state = { pending: '', pendingEscape: false };
            this.states.set(id, state);
        }

        const buf = state.pending ? state.pending + delta : delta;
        state.pending = '';
        const completeRe = this.json ? JSON_COMPLETE_RE : RAW_COMPLETE_RE;
        const prefixRe = this.json ? JSON_PREFIX_RE : RAW_PREFIX_RE;

        let out = '';
        const emit = (chunk: string) => {
            if (!chunk) return;
            out += chunk;
            if (!this.json) return;
            let trailing = 0;
            for (let k = chunk.length - 1; k >= 0 && chunk.charCodeAt(k) === BACKSLASH_CODE; k--) trailing++;
            state.pendingEscape = trailing === chunk.length
                ? (trailing % 2 === 1 ? !state.pendingEscape : state.pendingEscape)
                : trailing % 2 === 1;
        };

        let i = 0;
        while (i < buf.length) {
            const rawIdx = buf.indexOf('\uE200', i);
            const escIdx = this.json ? buf.indexOf('\\', i) : -1;
            const nextIdx = rawIdx === -1 ? escIdx : escIdx === -1 ? rawIdx : Math.min(rawIdx, escIdx);
            if (nextIdx === -1) {
                emit(buf.slice(i));
                break;
            }
            if (nextIdx > i) {
                emit(buf.slice(i, nextIdx));
                i = nextIdx;
            }
            if (this.json && buf.charCodeAt(i) === BACKSLASH_CODE && state.pendingEscape) {
                emit('\\');
                i++;
                continue;
            }
            const slice = buf.slice(i);
            const match = completeRe.exec(slice);
            if (match) {
                i += match[0].length;
                continue;
            }
            if (prefixRe.test(slice)) {
                state.pending = slice;
                break;
            }
            emit(buf[i]!);
            i++;
        }

        return out;
    }

    flush(id: string): string {
        const state = this.states.get(id);
        if (!state) return '';
        this.states.delete(id);
        return state.pending;
    }

    flushPrefix(prefix: string): string[] {
        const flushed: string[] = [];
        for (const [id, state] of this.states) {
            if (!id.startsWith(prefix)) continue;
            if (state.pending) flushed.push(state.pending);
            this.states.delete(id);
        }
        return flushed;
    }

    flushAll(): Map<string, string> {
        const flushed = new Map<string, string>();
        for (const [id, state] of this.states) {
            if (state.pending) flushed.set(id, state.pending);
        }
        this.states.clear();
        return flushed;
    }
}
