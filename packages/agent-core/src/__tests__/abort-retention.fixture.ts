import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { OpenAIClient } from '../../../ai/src/clients/openai.js';
import { ResponsesClient } from '../../../ai/src/clients/responses.js';
import { AgentRuntime } from '../runtime.js';
import type { AgentMessage, ILLMClient } from '@nia-teams/ai/protocol';

const gc = globalThis.gc;
assert.ok(gc, 'Run with --expose-gc');
const parent = new AbortController();
const options = { apiKey: 'test', baseURL: 'https://example.invalid/v1', model: 'test-model' };
const openai = new OpenAIClient(options);
const responses = new ResponsesClient(options);
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chunk = (delta: object, finish_reason: string | null) => frame({
    id: 'completion', object: 'chat.completion.chunk', model: 'test-model',
    choices: [{ index: 0, delta, finish_reason }],
});
const chatWire = chunk({ content: 'hello' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n';
const responsesWire = frame({ type: 'response.output_text.delta', delta: 'hello' }) +
    frame({ type: 'response.completed', response: { id: 'response', status: 'completed', output: [] } });

async function completeStream(client: ILLMClient, wire: string, refs: WeakRef<object>[]) {
    const callbackPayload = { text: '' };
    refs.push(new WeakRef(callbackPayload));
    globalThis.fetch = async (_input, init) => {
        const transportPayload = { closed: false };
        refs.push(new WeakRef(transportPayload));
        // Model a transport that keeps its abort handler on the request-local signal.
        init?.signal?.addEventListener('abort', () => { transportPayload.closed = true; });
        return new Response(wire, { headers: { 'content-type': 'text/event-stream' } });
    };
    try {
        const result = await client.chat({ messages: [], signal: parent.signal, onStreamDelta: delta => { callbackPayload.text += delta.content; } });
        assert.equal(callbackPayload.text, 'hello');
        assert.equal(result.content, 'hello');
    }
    finally {
        globalThis.fetch = originalFetch;
    }
}

async function completeTurn(refs: WeakRef<object>[]) {
    const stored: AgentMessage[] = [];
    const runtime = new AgentRuntime({
        store: {
            loadAll: async () => [{ type: 'event', eventType: 'message.received', content: 'start', timestamp: new Date() }],
            fetchNew: async () => [], hasNew: async () => false,
            persist: async messages => { stored.push(...messages); },
        },
    });
    const client: ILLMClient = {
        getModelName: () => 'test-model', getProviderName: () => 'test',
        async chat(request) {
            const onDelta = request.onStreamDelta!;
            // A client can keep a request-scoped abort handler that closes over its stream callback.
            request.signal!.addEventListener('abort', () => onDelta({ type: 'text', content: 'late' }));
            onDelta({ type: 'text', content: 'hello' });
            return { content: 'hello', stopReason: 'end_turn' };
        },
    };
    await runtime.run({
        client, tools: [], systemPrompt: '', abortSignal: parent.signal,
        hooks: { beforeTurn: state => { refs.push(new WeakRef(state)); } },
    });
    assert.ok(stored.some(message => message.type === 'assistant' && message.content === 'hello'));
}

const originalFetch = globalThis.fetch;
const cases = [
    { name: 'Chat Completions payloads', refs: [] as WeakRef<object>[], run: (refs: WeakRef<object>[]) => completeStream(openai, chatWire, refs) },
    { name: 'Responses payloads', refs: [] as WeakRef<object>[], run: (refs: WeakRef<object>[]) => completeStream(responses, responsesWire, refs) },
    { name: 'runtime states', refs: [] as WeakRef<object>[], run: completeTurn },
];
const iterations = 32;
for (const { refs, run } of cases) {
    for (let i = 0; i < iterations; i++) {
        await run(refs);
        assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
    }
}
assert.deepEqual(cases.map(({ refs }) => refs.length), [2 * iterations, 2 * iterations, iterations]);

// Leave the job that created the WeakRefs, then give stream cleanup its own turns.
for (let i = 0; i < 8; i++) {
    await setImmediate();
    gc();
}
const retained = cases.map(({ name, refs }) => {
    const count = refs.filter(ref => ref.deref() !== undefined).length;
    console.log(`Node ${process.version}: ${count}/${refs.length} retained ${name}`);
    return count;
});
assert.equal(parent.signal.aborted, false);
assert.deepEqual(retained, [0, 0, 0]);
