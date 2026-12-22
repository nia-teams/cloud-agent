import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Dispatcher } from 'undici';
import { createClient } from '../create-client.js';
import { withFallback } from '../fallback.js';
import { GeminiClient, sanitizeGeminiSchema } from '../clients/gemini.js';
import { GeminiAdapter } from '../adapters/gemini.js';
import type { OutboundAgentMessage, ReasoningEffort, StreamDelta } from '../protocol/index.js';

afterEach(() => vi.unstubAllGlobals());

const ts = new Date(0);
const userMessage = (content = 'hello'): OutboundAgentMessage => ({
    type: 'event',
    eventType: 'user_message',
    content,
    timestamp: ts,
});

function sseResponse(events: Array<{ delayMs?: number; payload: unknown }>): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            for (const event of events) {
                if (event.delayMs && event.delayMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, event.delayMs));
                }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event.payload)}\n\n`));
            }
            controller.close();
        },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('GeminiClient thinkingConfig', () => {
    it.each([
        ['gemini-3-pro', 'low', 'LOW'],
        ['gemini-3-pro', 'medium', 'MEDIUM'],
        ['gemini-3-pro', 'high', 'HIGH'],
        ['gemini-3-pro', 'xhigh', 'HIGH'],
        ['gemini-3-pro', 'max', 'HIGH'],
        ['gemini-4-neon', 'low', 'LOW'],
        ['gemini-4-neon', 'medium', 'MEDIUM'],
        ['gemini-4-neon', 'high', 'HIGH'],
        ['gemini-4-neon', 'xhigh', 'XHIGH'],
        ['gemini-4-neon', 'max', 'XHIGH'],
        ['gemini-5-preview', 'xhigh', 'XHIGH'],
    ] as const)('maps effort=%s on %s to thinkingLevel=%s with includeThoughts', async (model, effort, expectedLevel) => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));
        const client = new GeminiClient({ apiKey: 'key', model });
        await client.chat({ messages: [userMessage()], enableThinking: true, effort });
        expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            thinkingLevel: expectedLevel,
            includeThoughts: true,
        });
    });

    it('enables thinkingLevel when effort is explicitly passed without enableThinking', async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));
        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        await client.chat({ messages: [userMessage()], effort: 'medium' });
        expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            thinkingLevel: 'MEDIUM',
            includeThoughts: true,
        });
    });

    it('uses thinkingBudget when explicitly passed without effort, and for Gemini 2.5 models', async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));

        const gemini3 = new GeminiClient({ apiKey: 'key', model: 'gemini-3-pro' });
        await gemini3.chat({ messages: [userMessage()], enableThinking: true, thinkingBudget: 4096 });
        expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            thinkingBudget: 4096,
            includeThoughts: true,
        });

        const gemini25 = new GeminiClient({ apiKey: 'key', model: 'gemini-2.5-pro' });
        await gemini25.chat({ messages: [userMessage()], enableThinking: true, effort: 'high' });
        expect((bodies[1].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            thinkingBudget: 8000,
            includeThoughts: true,
        });

        await gemini25.chat({ messages: [userMessage()], enableThinking: true, thinkingBudget: 2048 });
        expect((bodies[2].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            thinkingBudget: 2048,
            includeThoughts: true,
        });
    });

    it('never emits both thinkingLevel and thinkingBudget when defaults and request supply both', async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));

        const gemini4 = new GeminiClient({
            apiKey: 'key',
            model: 'gemini-4-pro',
            defaults: { enableThinking: true, thinkingBudget: 4096 },
        });
        await gemini4.chat({ messages: [userMessage()], effort: 'high' });
        const tc4 = (bodies[0].generationConfig as Record<string, unknown>).thinkingConfig as Record<string, unknown>;
        expect(tc4).toEqual({ thinkingLevel: 'HIGH', includeThoughts: true });
        expect(tc4.thinkingBudget).toBeUndefined();

        const gemini25 = new GeminiClient({
            apiKey: 'key',
            model: 'gemini-2.5-pro',
            defaults: { enableThinking: true, effort: 'high' },
        });
        await gemini25.chat({ messages: [userMessage()], thinkingBudget: 3072 });
        const tc25 = (bodies[1].generationConfig as Record<string, unknown>).thinkingConfig as Record<string, unknown>;
        expect(tc25).toEqual({ thinkingBudget: 3072, includeThoughts: true });
        expect(tc25.thinkingLevel).toBeUndefined();
    });

    it('omits thinkingBudget for Gemini 3/4 when enableThinking is true without effort or budget', async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));
        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        await client.chat({ messages: [userMessage()], enableThinking: true });
        expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
            includeThoughts: true,
        });
    });

    it.each([
        { enableThinking: false, effort: 'none' as ReasoningEffort },
        { enableThinking: false, effort: 'disabled' as ReasoningEffort },
        { enableThinking: false, effort: undefined },
        { enableThinking: false, effort: 'high' as ReasoningEffort },
        { enableThinking: true, effort: 'none' as ReasoningEffort },
        { enableThinking: true, effort: 'disabled' as ReasoningEffort },
        { enableThinking: undefined, effort: 'none' as ReasoningEffort },
        { enableThinking: undefined, effort: 'disabled' as ReasoningEffort },
        { enableThinking: undefined, effort: undefined },
    ])('omits thinkingConfig when disabled (enableThinking=$enableThinking, effort=$effort)', async ({ enableThinking, effort }) => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));
        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        await client.chat({ messages: [userMessage()], enableThinking, effort });
        expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
    });

    it('forwards defaults.effort, extraHeaders, and dispatcher through createClient', async () => {
        const inits: RequestInit[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            inits.push(init);
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));
        const dispatcher = { fake: 'dispatcher' } as unknown as Dispatcher;
        const client = createClient({
            protocol: 'gemini',
            apiKey: 'AIza-key',
            model: 'gemini-4-pro',
            dispatcher,
            extraHeaders: { 'X-Trace': 'trace-123' },
            defaults: { enableThinking: true, effort: 'high' },
        });
        await client.chat({ messages: [userMessage()] });
        expect(inits).toHaveLength(1);
        const headers = new Headers(inits[0].headers);
        expect(headers.get('x-goog-api-key')).toBe('AIza-key');
        expect(headers.get('x-trace')).toBe('trace-123');
        expect((inits[0] as Record<string, unknown>).dispatcher).toBe(dispatcher);
        const body = JSON.parse(String(inits[0].body));
        expect(body.generationConfig.thinkingConfig).toEqual({
            thinkingLevel: 'HIGH',
            includeThoughts: true,
        });
    });
});

describe('GeminiAdapter multi-turn tool calls and thoughtSignature', () => {
    it('places thoughtSignature on the first functionCall part for parallel tool calls and preserves ids', () => {
        const history: OutboundAgentMessage[] = [
            userMessage('check both'),
            {
                type: 'assistant',
                content: null,
                reasoningSignature: 'sig_parallel_001',
                toolCalls: [
                    { id: 'call_1', name: 'get_weather', arguments: '{"city":"Tokyo"}' },
                    { id: 'call_2', name: 'get_time', arguments: '{"tz":"Asia/Tokyo"}' },
                ],
                timestamp: ts,
            },
            { type: 'tool', toolCallId: 'call_1', content: '{"temp":22}', timestamp: ts },
            { type: 'tool', toolCallId: 'call_2', content: '14:30', timestamp: ts },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '', 'gemini-4-pro') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;

        expect(contents[1]).toEqual({
            role: 'model',
            parts: [
                {
                    functionCall: { id: 'call_1', name: 'get_weather', args: { city: 'Tokyo' } },
                    thoughtSignature: 'sig_parallel_001',
                },
                {
                    functionCall: { id: 'call_2', name: 'get_time', args: { tz: 'Asia/Tokyo' } },
                },
            ],
        });
        expect(contents[2]).toEqual({
            role: 'user',
            parts: [
                { functionResponse: { id: 'call_1', name: 'get_weather', response: { temp: 22 } } },
                { functionResponse: { id: 'call_2', name: 'get_time', response: { content: '14:30' } } },
            ],
        });
    });

    it('keeps thoughtSignature on text part when assistant has no toolCalls and omits empty ids', () => {
        const history: OutboundAgentMessage[] = [
            userMessage('hi'),
            {
                type: 'assistant',
                content: 'hello',
                reasoningSignature: 'sig_text_only',
                timestamp: ts,
            },
            {
                type: 'assistant',
                content: null,
                toolCalls: [{ id: '', name: 'ping', arguments: '{}' }],
                timestamp: ts,
            },
            { type: 'tool', toolCallId: '', content: 'pong', timestamp: ts },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '', 'gemini-4-pro') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[1].parts[0]).toEqual({ text: 'hello', thoughtSignature: 'sig_text_only' });
        expect(contents[1].parts[1]).toEqual({ functionCall: { name: 'ping', args: {} } });
        expect(contents[2].parts[0]).toEqual({ functionResponse: { name: 'ping', response: { content: 'pong' } } });
    });

    it('wraps primitive or array JSON tool outputs into an object for functionResponse.response', () => {
        const history: OutboundAgentMessage[] = [
            userMessage('list'),
            {
                type: 'assistant',
                content: null,
                toolCalls: [{ id: 'c1', name: 'list_items', arguments: '{}' }],
                timestamp: ts,
            },
            { type: 'tool', toolCallId: 'c1', content: '[1,2,3]', timestamp: ts },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[2].parts[0]).toEqual({
            functionResponse: { id: 'c1', name: 'list_items', response: { content: '[1,2,3]' } },
        });
    });

    it('omits local synthetic gemini-local ids from wire payload while still matching functionResponse names', () => {
        const localId = 'gemini-local:11111111-2222-4333-8444-555555555555';
        const history: OutboundAgentMessage[] = [
            userMessage('run'),
            {
                type: 'assistant',
                content: null,
                toolCalls: [
                    { id: localId, name: 'lookup', arguments: '{"q":"a"}' },
                    { id: 'provider-id-2', name: 'metrics', arguments: '[1,2]' },
                ],
                timestamp: ts,
            },
            { type: 'tool', toolCallId: localId, content: '{"ok":true}', timestamp: ts },
            { type: 'tool', toolCallId: 'provider-id-2', content: 'done', timestamp: ts },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[1].parts).toEqual([
            { functionCall: { name: 'lookup', args: { q: 'a' } } },
            { functionCall: { id: 'provider-id-2', name: 'metrics', args: {} } },
        ]);
        expect(contents[2].parts).toEqual([
            { functionResponse: { name: 'lookup', response: { ok: true } } },
            { functionResponse: { id: 'provider-id-2', name: 'metrics', response: { content: 'done' } } },
        ]);
    });

    it('preserves thoughtSignature on fallback empty text part when assistant has only reasoningSignature', () => {
        const history: OutboundAgentMessage[] = [
            userMessage('hi'),
            {
                type: 'assistant',
                content: null,
                reasoningSignature: 'sig_only_turn',
                timestamp: ts,
            },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[1]).toEqual({
            role: 'model',
            parts: [{ text: '', thoughtSignature: 'sig_only_turn' }],
        });
    });

    it('orders parallel tool responses (including errors) before attached media and guidance, and infers fileData mimeType', () => {
        const history: OutboundAgentMessage[] = [
            userMessage('inspect'),
            {
                type: 'assistant',
                content: null,
                toolCalls: [
                    { id: 't1', name: 'read_doc', arguments: '{}' },
                    { id: 't2', name: 'fetch_img', arguments: '{}' },
                ],
                timestamp: ts,
            },
            {
                type: 'tool',
                toolCallId: 't1',
                content: 'permission denied',
                isError: true,
                resolvedMedia: [{ type: 'pdf', url: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' }],
                guidance: [{ kind: 'text', text: 'Retry with read-only scope' }],
                timestamp: ts,
            },
            {
                type: 'tool',
                toolCallId: 't2',
                content: '{"ok":true}',
                resolvedMedia: [
                    { type: 'image', url: 'https://media.example/photo.webp' },
                    { type: 'image', url: 'https://generativelanguage.googleapis.com/v1beta/files/unknown-ext' },
                ],
                guidance: [{ kind: 'text', text: 'Check resolution' }],
                timestamp: ts,
            },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents[2]).toEqual({
            role: 'user',
            parts: [
                { functionResponse: { id: 't1', name: 'read_doc', response: { error: 'permission denied' } } },
                { functionResponse: { id: 't2', name: 'fetch_img', response: { ok: true } } },
                { fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123', mimeType: 'application/pdf' } },
                { fileData: { fileUri: 'https://media.example/photo.webp', mimeType: 'image/webp' } },
                { fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/unknown-ext' } },
                { text: 'Retry with read-only scope' },
                { text: 'Check resolution' },
            ],
        });
    });

    it('omits redundant empty text part on event messages containing only resolvedMedia', () => {
        const history: OutboundAgentMessage[] = [
            {
                type: 'event',
                eventType: 'user_message',
                content: '',
                resolvedMedia: [{ type: 'image', url: 'data:image/png;base64,aGVsbG8=' }],
                timestamp: ts,
            },
        ];
        const contents = new GeminiAdapter().fromStorage(history, '') as Array<{
            role: string;
            parts: Array<Record<string, unknown>>;
        }>;
        expect(contents).toEqual([
            {
                role: 'user',
                parts: [{ inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } }],
            },
        ]);
    });
});

describe('GeminiClient streaming tool deltas, usageMetadata, and timings', () => {
    it('emits thinking, tool_input_start, tool_input_delta and aggregates usageMetadata including thoughts and cache', async () => {
        const deltas: StreamDelta[] = [];
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            {
                delayMs: 25,
                payload: {
                    candidates: [{ content: { parts: [{ thought: true, text: 'Let me check.' }] } }],
                    usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 800 },
                },
            },
            {
                delayMs: 120,
                payload: {
                    candidates: [{
                        content: {
                            parts: [
                                {
                                    functionCall: { id: 'fc_1', name: 'lookup', args: { q: 'status' } },
                                    thoughtSignature: 'sig_stream_1',
                                },
                                {
                                    functionCall: { id: 'fc_2', name: 'metrics', args: { window: '5m' } },
                                },
                            ],
                        },
                        finishReason: 'STOP',
                    }],
                    usageMetadata: {
                        promptTokenCount: 1200,
                        candidatesTokenCount: 150,
                        thoughtsTokenCount: 350,
                        cachedContentTokenCount: 800,
                    },
                },
            },
        ])));

        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        const res = await client.chat({
            messages: [userMessage('check status')],
            enableThinking: true,
            effort: 'high',
            onStreamDelta: (d) => deltas.push(d),
        });

        expect(deltas).toEqual([
            { type: 'thinking', content: 'Let me check.' },
            { type: 'tool_input_start', content: '', toolCallId: 'fc_1', toolName: 'lookup' },
            { type: 'tool_input_delta', content: '{"q":"status"}', toolCallId: 'fc_1', toolName: 'lookup', partialJson: '{"q":"status"}' },
            { type: 'tool_input_start', content: '', toolCallId: 'fc_2', toolName: 'metrics' },
            { type: 'tool_input_delta', content: '{"window":"5m"}', toolCallId: 'fc_2', toolName: 'metrics', partialJson: '{"window":"5m"}' },
        ]);
        expect(res.stopReason).toBe('tool_use');
        expect(res.reasoning).toBe('Let me check.');
        expect(res.reasoningSignature).toBe('sig_stream_1');
        expect(res.toolCalls).toEqual([
            { id: 'fc_1', name: 'lookup', arguments: '{"q":"status"}' },
            { id: 'fc_2', name: 'metrics', arguments: '{"window":"5m"}' },
        ]);
        expect(res.usage).toEqual({
            promptTokens: 1200,
            completionTokens: 500,
            reasoningTokens: 350,
            cachedTokens: 800,
        });
        expect(res.timings).toBeDefined();
        expect(res.timings!.ttftMs).toBeGreaterThanOrEqual(15);
        expect(res.timings!.generateMs).toBeGreaterThanOrEqual(100);
        expect(res.timings!.outputTokensPerSec).toBeDefined();
        expect(res.timings!.outputTokensPerSec!).toBeGreaterThan(0);
    });

    it('parses non-streaming usageMetadata consistently and omits timings', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({
            candidates: [{
                content: {
                    parts: [
                        { thought: true, text: 'thinking...' },
                        { text: 'answer', thoughtSignature: 'sig_non_stream' },
                    ],
                },
                finishReason: 'STOP',
            }],
            usageMetadata: {
                promptTokenCount: 500,
                candidatesTokenCount: 80,
                thoughtsTokenCount: 120,
                cachedContentTokenCount: 300,
            },
        })));

        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        const res = await client.chat({ messages: [userMessage()] });
        expect(res.content).toBe('answer');
        expect(res.reasoning).toBe('thinking...');
        expect(res.reasoningSignature).toBe('sig_non_stream');
        expect(res.usage).toEqual({
            promptTokens: 500,
            completionTokens: 200,
            reasoningTokens: 120,
            cachedTokens: 300,
        });
        expect(res.timings).toBeUndefined();
    });

    it('omits zero reasoningTokens/cachedTokens and leaves outputTokensPerSec undefined when generateMs < 100 or usage missing', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            {
                delayMs: 10,
                payload: {
                    candidates: [{ content: { parts: [{ text: 'fast' }] }, finishReason: 'STOP' }],
                    usageMetadata: {
                        promptTokenCount: 100,
                        candidatesTokenCount: 10,
                        thoughtsTokenCount: 0,
                        cachedContentTokenCount: 0,
                    },
                },
            },
        ])));

        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-3-flash' });
        const res = await client.chat({ messages: [userMessage()], onStreamDelta: () => {} });
        expect(res.usage).toEqual({
            promptTokens: 100,
            completionTokens: 10,
        });
        expect(res.timings).toBeDefined();
        expect(res.timings!.generateMs).toBeLessThan(100);
        expect(res.timings!.outputTokensPerSec).toBeUndefined();

        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            { delayMs: 10, payload: { candidates: [{ content: { parts: [{ text: 'a' }] } }] } },
            { delayMs: 120, payload: { candidates: [{ content: { parts: [{ text: 'b' }] }, finishReason: 'STOP' }] } },
        ])));
        const noUsageRes = await client.chat({ messages: [userMessage()], onStreamDelta: () => {} });
        expect(noUsageRes.usage).toBeUndefined();
        expect(noUsageRes.timings).toBeDefined();
        expect(noUsageRes.timings!.generateMs).toBeGreaterThanOrEqual(100);
        expect(noUsageRes.timings!.outputTokensPerSec).toBeUndefined();
    });
});

describe('GeminiClient HTTP error status and fallback integration', () => {
    it.each([false, true])('attaches HTTP status to non-2xx errors (streaming=%s)', async (streaming) => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', {
            status: 429,
            headers: { 'retry-after': '3' },
        })));
        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        await expect(client.chat({
            messages: [userMessage()],
            ...(streaming ? { onStreamDelta: () => {} } : {}),
        })).rejects.toMatchObject({
            status: 429,
            statusCode: 429,
            retryAfter: '3',
            message: expect.stringContaining('429'),
        });
    });

    it.each([429, 503] as const)('triggers withFallback network failover on %s and does not fail over on 400', async (transientStatus) => {
        let calls = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            calls++;
            if (url.includes('primary.invalid')) {
                return new Response('upstream busy', { status: transientStatus });
            }
            return Response.json({
                candidates: [{ content: { parts: [{ text: 'from backup' }] }, finishReason: 'STOP' }],
            });
        }));
        const primary = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro', baseURL: 'https://primary.invalid' });
        const backup = new GeminiClient({ apiKey: 'key', model: 'gemini-4-backup', baseURL: 'https://backup.invalid' });
        const client = withFallback(primary, { network: [backup] });

        const res = await client.chat({ messages: [userMessage()] });
        expect(calls).toBe(2);
        expect(res.content).toBe('from backup');
        expect(res.usedFallbackModel).toBe('gemini-4-backup');

        let badReqCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            badReqCalls++;
            return new Response('invalid argument', { status: 400 });
        }));
        await expect(client.chat({ messages: [userMessage()] })).rejects.toMatchObject({ status: 400 });
        expect(badReqCalls).toBe(1);
    });

    it('sanitizes secrets and bounds oversized non-2xx error bodies', async () => {
        const oversized = `Bearer secret-token-12345 ${'x'.repeat(20000)}`;
        vi.stubGlobal('fetch', vi.fn(async () => new Response(oversized, { status: 500 })));
        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro' });
        let caught: Error | undefined;
        try {
            await client.chat({ messages: [userMessage()] });
        }
        catch (err) {
            caught = err as Error;
        }
        expect(caught).toBeDefined();
        expect(caught!.message).toContain('Bearer [REDACTED]');
        expect(caught!.message).not.toContain('secret-token-12345');
        expect(caught!.message).toContain('truncated');
    });

    it('fails over on pre-first-chunk streaming 429/503 and does not fail over after emitting a stream delta', async () => {
        let preChunkCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            preChunkCalls++;
            if (url.includes('primary.invalid')) {
                return new Response('overloaded', { status: 503 });
            }
            return sseResponse([
                { payload: { candidates: [{ content: { parts: [{ text: 'backup stream' }] }, finishReason: 'STOP' }] } },
            ]);
        }));
        const primary = new GeminiClient({ apiKey: 'key', model: 'gemini-4-pro', baseURL: 'https://primary.invalid' });
        const backup = new GeminiClient({ apiKey: 'key', model: 'gemini-4-backup', baseURL: 'https://backup.invalid' });
        const client = withFallback(primary, { network: [backup] });

        const streamed: StreamDelta[] = [];
        const recovered = await client.chat({ messages: [userMessage()], onStreamDelta: (d) => streamed.push(d) });
        expect(preChunkCalls).toBe(2);
        expect(recovered.content).toBe('backup stream');
        expect(recovered.usedFallbackModel).toBe('gemini-4-backup');
        expect(streamed).toEqual([{ type: 'text', content: 'backup stream' }]);

        let postChunkCalls = 0;
        const encoder = new TextEncoder();
        vi.stubGlobal('fetch', vi.fn(async () => {
            postChunkCalls++;
            let emittedChunk = false;
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (!emittedChunk) {
                        emittedChunk = true;
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] })}\n\n`));
                        return;
                    }
                    const err = new Error('socket closed') as Error & { code: string };
                    err.code = 'ECONNRESET';
                    controller.error(err);
                },
            });
            return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
        }));
        const postDeltas: StreamDelta[] = [];
        await expect(client.chat({ messages: [userMessage()], onStreamDelta: (d) => postDeltas.push(d) }))
            .rejects.toThrow('socket closed');
        expect(postChunkCalls).toBe(1);
        expect(postDeltas).toEqual([{ type: 'text', content: 'partial' }]);
    });
});

describe('sanitizeGeminiSchema and GeminiClient tool parameter sanitization', () => {
    it('preserves all 21 official Gemini v1beta Schema allowlist fields', () => {
        const schema = {
            type: 'object',
            format: 'custom-format',
            title: 'RootSchema',
            description: 'Full allowlist test',
            nullable: false,
            pattern: '^[a-z]+$',
            minimum: 1,
            maximum: 100,
            minLength: 2,
            maxLength: 50,
            minItems: 1,
            maxItems: 10,
            minProperties: 1,
            maxProperties: 5,
            required: ['fieldA'],
            propertyOrdering: ['fieldA', 'fieldB'],
            properties: {
                fieldA: { type: 'string', enum: ['a', 'b'] },
                fieldB: { type: 'integer' },
            },
            items: { type: 'string' },
            anyOf: [{ type: 'string' }, { type: 'integer' }],
            example: { fieldA: 'hello', default: 'kept-inside-example', additionalProperties: true },
        };

        expect(sanitizeGeminiSchema(schema)).toEqual(schema);
    });

    it('never filters user parameter names inside properties even when they match stripped keywords', () => {
        const schema = {
            type: 'object',
            additionalProperties: false,
            default: { default: 'root-default-stripped' },
            properties: {
                default: { type: 'string', default: 'inner-default-stripped', description: 'Default value param' },
                additionalProperties: { type: 'boolean', additionalProperties: false },
                exclusiveMinimum: { type: 'integer', exclusiveMinimum: 0 },
                $schema: { type: 'string', $schema: 'https://json-schema.org/draft/2020-12/schema' },
                $defs: { type: 'object', $defs: { foo: { type: 'string' } } },
            },
            required: ['default', 'additionalProperties', 'exclusiveMinimum'],
        };

        expect(sanitizeGeminiSchema(schema)).toEqual({
            type: 'object',
            properties: {
                default: { type: 'string', description: 'Default value param' },
                additionalProperties: { type: 'boolean' },
                exclusiveMinimum: { type: 'integer', minimum: 1 },
                $schema: { type: 'string' },
                $defs: { type: 'object' },
            },
            required: ['default', 'additionalProperties', 'exclusiveMinimum'],
        });
    });

    it('normalizes exclusiveMinimum/exclusiveMaximum losslessly for integer and strips for number', () => {
        expect(sanitizeGeminiSchema({
            type: 'integer',
            exclusiveMinimum: 0,
            exclusiveMaximum: 10,
        })).toEqual({
            type: 'integer',
            minimum: 1,
            maximum: 9,
        });

        expect(sanitizeGeminiSchema({
            type: 'INTEGER',
            exclusiveMinimum: 0,
            minimum: 5,
            exclusiveMaximum: 20,
            maximum: 15,
        })).toEqual({
            type: 'INTEGER',
            minimum: 5,
            maximum: 15,
        });

        expect(sanitizeGeminiSchema({
            type: 'integer',
            exclusiveMinimum: 5,
            minimum: 2,
            exclusiveMaximum: 10,
            maximum: 20,
        })).toEqual({
            type: 'integer',
            minimum: 6,
            maximum: 9,
        });

        expect(sanitizeGeminiSchema({
            type: 'number',
            exclusiveMinimum: 0,
            exclusiveMaximum: 30,
        })).toEqual({
            type: 'number',
        });
    });

    it('normalizes const/enum only for STRING schemas, adds type=string when absent, and strips enum on non-string types', () => {
        expect(sanitizeGeminiSchema({ type: 'string', const: 'create_mr' })).toEqual({
            type: 'string',
            enum: ['create_mr'],
        });

        expect(sanitizeGeminiSchema({ const: 1 })).toEqual({
            type: 'string',
            enum: ['1'],
        });

        expect(sanitizeGeminiSchema({
            type: 'STRING',
            const: 'ignored',
            enum: ['a', 'b'],
        })).toEqual({
            type: 'STRING',
            enum: ['a', 'b'],
        });

        expect(sanitizeGeminiSchema({
            enum: [1, 2, true, null, undefined, 'x'],
        })).toEqual({
            type: 'string',
            enum: ['1', '2', 'true', 'x'],
        });

        expect(sanitizeGeminiSchema({ type: 'integer', const: 1 })).toEqual({
            type: 'integer',
        });

        expect(sanitizeGeminiSchema({ type: 'integer', enum: [1, 2, 3] })).toEqual({
            type: 'integer',
        });

        expect(sanitizeGeminiSchema({ type: 'boolean', enum: [true, false] })).toEqual({
            type: 'boolean',
        });
    });

    it('normalizes type arrays with null and multiple types without emitting bare or parent-level nullable alongside anyOf', () => {
        expect(sanitizeGeminiSchema({
            type: ['string', 'null'],
            description: 'Nullable string',
        })).toEqual({
            type: 'string',
            nullable: true,
            description: 'Nullable string',
        });

        expect(sanitizeGeminiSchema({
            type: ['integer', 'null'],
            exclusiveMinimum: 0,
        })).toEqual({
            type: 'integer',
            nullable: true,
            minimum: 1,
        });

        expect(sanitizeGeminiSchema({
            type: ['null'],
        })).toEqual({});

        expect(sanitizeGeminiSchema({
            type: ['string', 'integer'],
        })).toEqual({
            anyOf: [{ type: 'string' }, { type: 'integer' }],
        });

        expect(sanitizeGeminiSchema({
            type: ['string', 'integer', 'null'],
        })).toEqual({
            anyOf: [
                { type: 'string', nullable: true },
                { type: 'integer', nullable: true },
            ],
        });
    });

    it('normalizes oneOf/anyOf recursively, filters non-object entries, and falls back when empty', () => {
        expect(sanitizeGeminiSchema({
            oneOf: [
                { type: 'string', $schema: 'draft', additionalProperties: false },
                null,
                'not-an-object',
                ['nested-array'],
                { type: 'integer', exclusiveMinimum: 0 },
            ],
        })).toEqual({
            anyOf: [
                { type: 'string' },
                { type: 'integer', minimum: 1 },
            ],
        });

        expect(sanitizeGeminiSchema({
            anyOf: [{ type: 'string', default: 'x' }],
            oneOf: [{ type: 'integer' }],
        })).toEqual({
            anyOf: [{ type: 'string' }],
        });

        expect(sanitizeGeminiSchema({
            anyOf: [null, 42, []],
            oneOf: [{ type: 'boolean', default: true }],
        })).toEqual({
            anyOf: [{ type: 'boolean' }],
        });

        expect(sanitizeGeminiSchema({
            type: ['string', 'integer', 'null'],
            anyOf: [],
            oneOf: [null, 'bad'],
        })).toEqual({
            anyOf: [
                { type: 'string', nullable: true },
                { type: 'integer', nullable: true },
            ],
        });

        expect(sanitizeGeminiSchema({
            anyOf: [],
            oneOf: [null],
        })).toEqual({});
    });

    it('recursively sanitizes nested properties, items, anyOf, passes through example verbatim, and strips unsupported keywords', () => {
        const schema = {
            $schema: 'http://json-schema.org/draft-07/schema#',
            $defs: { shared: { type: 'string' } },
            definitions: { old: { type: 'number' } },
            type: 'object',
            additionalProperties: false,
            default: {},
            examples: [{ items: ['a'] }],
            uniqueItems: true,
            multipleOf: 2,
            propertyNames: { pattern: '^[a-z]+$' },
            example: {
                default: 'keep-me',
                additionalProperties: false,
                $schema: 'keep-me',
                exclusiveMinimum: 0,
                nested: { uniqueItems: true },
            },
            properties: {
                tags: {
                    type: 'array',
                    uniqueItems: true,
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            id: { type: 'integer', exclusiveMinimum: 0, multipleOf: 1 },
                        },
                        required: ['id', 123 as unknown as string],
                    },
                },
                payload: {
                    anyOf: [
                        { type: 'object', additionalProperties: { type: 'string' }, properties: { key: { type: 'string', default: 'k' } } },
                        { type: 'null' },
                    ],
                },
            },
        };

        expect(sanitizeGeminiSchema(schema)).toEqual({
            type: 'object',
            example: {
                default: 'keep-me',
                additionalProperties: false,
                $schema: 'keep-me',
                exclusiveMinimum: 0,
                nested: { uniqueItems: true },
            },
            properties: {
                tags: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'integer', minimum: 1 },
                        },
                        required: ['id'],
                    },
                },
                payload: {
                    anyOf: [
                        { type: 'object', properties: { key: { type: 'string' } } },
                        { type: 'null' },
                    ],
                },
            },
        });
    });

    it('sanitizes tool inputSchemas in GeminiClient.chat request payloads', async () => {
        const bodies: Record<string, unknown>[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));
            return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
        }));

        const client = new GeminiClient({ apiKey: 'key', model: 'gemini-3-pro' });
        await client.chat({
            messages: [userMessage('run pipeline')],
            tools: [
                {
                    name: 'gitlab',
                    description: 'GitLab operations',
                    inputSchema: {
                        type: 'object',
                        additionalProperties: false,
                        properties: {
                            action: { type: 'string', enum: ['pipeline', 'play_pipeline_job'] },
                            pipelineId: { type: 'integer', exclusiveMinimum: 0, maximum: 9007199254740991 },
                            headers: { type: ['object', 'null'], additionalProperties: { type: 'string' } },
                        },
                        required: ['action'],
                    },
                },
            ],
        });

        const tools = bodies[0].tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
        expect(tools[0].functionDeclarations[0].parameters).toEqual({
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['pipeline', 'play_pipeline_job'] },
                pipelineId: { type: 'integer', minimum: 1, maximum: 9007199254740991 },
                headers: { type: 'object', nullable: true },
            },
            required: ['action'],
        });
    });
});
