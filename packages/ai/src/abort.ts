export function forwardAbort(source: AbortSignal | undefined, target: AbortController): () => void {
    const abort = () => target.abort(source?.reason);
    if (source?.aborted)
        abort();
    else
        source?.addEventListener('abort', abort, { once: true });
    return () => source?.removeEventListener('abort', abort);
}

// A normal close needs no error stack or reference to the active request.
export const STREAM_CLOSED = 'stream_closed';

export async function withStreamTransport<T>(source: AbortSignal | undefined, run: (transport: AbortController) => Promise<T>): Promise<T> {
    const transport = new AbortController();
    const detach = forwardAbort(source, transport);
    try {
        transport.signal.throwIfAborted();
        return await run(transport);
    }
    catch (error) {
        source?.throwIfAborted();
        throw error;
    }
    finally {
        detach();
        transport.abort(STREAM_CLOSED);
    }
}
