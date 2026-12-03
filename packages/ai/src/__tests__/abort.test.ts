import { getEventListeners } from 'node:events';
import { expect, it, vi } from 'vitest';
import { forwardAbort, withStreamTransport } from '../abort.js';

it('forwards an already-aborted source without registering a listener', async () => {
    const source = new AbortController();
    const reason = { kind: 'cancelled' };
    source.abort(reason);
    const addListener = vi.spyOn(source.signal, 'addEventListener');
    const run = vi.fn();
    await expect(withStreamTransport(source.signal, run)).rejects.toBe(reason);
    expect(run).not.toHaveBeenCalled();
    expect(addListener).not.toHaveBeenCalled();
});

it('forwards the exact caller reason to the transport and removes the listener', async () => {
    const source = new AbortController();
    const reason = new Error('cancelled');
    await expect(withStreamTransport(source.signal, async transport => {
        expect(getEventListeners(source.signal, 'abort')).toHaveLength(1);
        source.abort(reason);
        expect(transport.signal.reason).toBe(reason);
        // A network or SDK exception must not replace the cancellation reason.
        throw new Error('transport failed');
    })).rejects.toBe(reason);
    expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
});

it('keeps local abort reasons and leaves the source untouched', () => {
    const source = new AbortController();
    const target = new AbortController();
    const timeout = new DOMException('deadline', 'TimeoutError');
    const detach = forwardAbort(source.signal, target);
    target.abort(timeout);
    detach();
    expect(source.signal.aborted).toBe(false);
    expect(target.signal.reason).toBe(timeout);
    expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
});

it.each([false, true])('closes with a stackless reason and detaches on failure=%s', async failure => {
    const source = new AbortController();
    let transportSignal: AbortSignal | undefined;
    const error = new Error('request failed before stream setup');
    const result = withStreamTransport(source.signal, async transport => {
        transportSignal = transport.signal;
        if (failure)
            throw error;
        return 'done';
    });
    if (failure)
        await expect(result).rejects.toBe(error);
    else
        await expect(result).resolves.toBe('done');
    expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
    expect(transportSignal?.reason).toBe('stream_closed');
    expect(source.signal.aborted).toBe(false);
});
