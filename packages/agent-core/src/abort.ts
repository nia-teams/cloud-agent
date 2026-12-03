export function forwardAbort(source: AbortSignal | undefined, target: AbortController): () => void {
    const abort = () => target.abort(source?.reason);
    if (source?.aborted)
        abort();
    else
        source?.addEventListener('abort', abort, { once: true });
    return () => source?.removeEventListener('abort', abort);
}
