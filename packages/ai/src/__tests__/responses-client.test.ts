import { getEventListeners } from 'node:events';
import { canonicalFixture } from './fixtures/canonical.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponsesClient } from '../clients/responses.js';
import { AnthropicClient } from '../clients/anthropic.js';
import { GeminiClient } from '../clients/gemini.js';
import { MalformedToolArgumentsError, OpenAICompatibleHttpError, OpenAIStreamProtocolError, UpstreamStreamError, } from '../clients/openai.js';
import { OpenAIAdapter } from '../adapters/openai.js';
import { RESPONSES_VIDEO_METADATA_TOOL_NAME, RESPONSES_VIDEO_READ_TOOL_NAME, type OutboundAgentMessage } from '../protocol/index.js';
function sseResponse(events: Array<{
    event?: string;
    data: unknown;
}>, headers: Record<string, string> = {}) {
    const chunks = events.map((ev) => {
        const prefix = ev.event ? `event: ${ev.event}\n` : '';
        const payload = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data);
        return `${prefix}data: ${payload}\n\n`;
    });
    return new Response(chunks.join('') + 'data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', ...headers },
    });
}
afterEach(() => {
    vi.unstubAllGlobals();
});
describe('ResponsesClient (/v1/responses)', () => {
    describe.each([false, true])('system prompt serialization (stream=%s)', (stream) => {
        it.each([
            { label: 'non-empty', prompt: 'Instructions\nwith formatting', expectedText: 'Instructions\nwith formatting' },
            { label: 'whitespace-only', prompt: ' \t\n', expectedText: ' \t\n' },
            { label: 'empty', prompt: '', expectedText: undefined },
            { label: 'omitted', prompt: undefined, expectedText: undefined },
        ])('handles a $label prompt', async ({ prompt, expectedText }) => {
            let sent: Record<string, unknown> = {};
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                sent = JSON.parse(init.body as string);
                const response = { id: 'resp_prompt', status: 'completed', output: [] };
                return stream
                    ? sseResponse([{ data: { type: 'response.completed', response } }])
                    : Response.json(response);
            }));
            const client = new ResponsesClient({ apiKey: 'test', model: 'test-model', baseURL: 'https://api.example/v1' });
            const messages = canonicalFixture([
                { role: 'user', content: 'First' },
                { role: 'assistant', content: 'Previous answer' },
                { role: 'user', content: 'Follow-up' },
            ]);
            await client.chat({
                messages,
                ...(prompt !== undefined ? { systemPrompt: prompt } : {}),
                ...(stream ? { onStreamDelta: () => { } } : {}),
            });
            const prefix = expectedText === undefined ? [] : [
                { type: 'message', role: 'developer', content: [{ type: 'input_text', text: expectedText }] },
            ];
            expect(sent).not.toHaveProperty('instructions');
            expect(sent.input).toEqual([
                ...prefix,
                { type: 'message', role: 'user', content: 'First' },
                { type: 'message', role: 'assistant', content: 'Previous answer' },
                { type: 'message', role: 'user', content: 'Follow-up' },
            ]);
        });
    });
    it.each([false, true])('serializes function tools with strict false and preserves optional parameters (stream=%s)', async (stream) => {
        let sent: Record<string, any> = {};
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            sent = JSON.parse(init.body as string);
            const response = {
                id: 'resp_tools', status: 'completed', output: [],
                usage: { input_tokens: 1, output_tokens: 0 },
            };
            return stream
                ? sseResponse([{ data: { type: 'response.completed', response } }])
                : new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } });
        }));
        const tools = [
            {
                name: 'echo', description: 'Echo text',
                inputSchema: {
                    type: 'object',
                    properties: { text: { type: 'string' }, language: { type: 'string' } },
                    required: ['text'], additionalProperties: false,
                },
            },
            {
                name: 'ping', description: 'Check availability',
                inputSchema: { type: 'object', properties: {} },
            },
        ];
        const originalTools = structuredClone(tools);
        await new ResponsesClient({ apiKey: 'test', model: 'test-model', baseURL: 'https://api.example/v1' }).chat({
            messages: canonicalFixture([{ role: 'user', content: 'Hello' }]),
            tools,
            ...(stream ? { onStreamDelta: () => { } } : {}),
        });
        expect(sent.tools).toEqual(originalTools.map((tool) => ({
            type: 'function', name: tool.name, description: tool.description,
            parameters: tool.inputSchema, strict: false,
        })));
        expect(sent.stream).toBe(stream ? true : undefined);
        expect(tools).toEqual(originalTools);
    });
    it.each([false, true])('keeps the session cache key across growing histories (stream=%s)', async (stream) => {
        const requests: Array<{
            headers: Headers;
            body: Record<string, any>;
        }> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            requests.push({ headers: new Headers(init.headers), body: JSON.parse(init.body as string) });
            const response = {
                id: 'resp_cache', status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
                usage: { input_tokens: 2048, output_tokens: 1, input_tokens_details: { cached_tokens: 1536 } },
            };
            return stream
                ? sseResponse([{ data: { type: 'response.completed', response } }])
                : new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } });
        }));
        const client = (session: string) => new ResponsesClient({
            apiKey: 'test', model: 'gpt-6.1-sol', baseURL: 'https://cache.test/v1',
            promptCacheKey: `  ${session}  `, extraHeaders: { 'X-Session-ID': session, 'Session-Id': session },
        });
        const a = client('session-a');
        const invoke = (c: ResponsesClient, messages: any[]) => c.chat({
            systemPrompt: 'Stable instructions', messages: canonicalFixture(messages),
            ...(stream ? { onStreamDelta: () => { } } : {}),
        });
        const messages = [{ role: 'user', content: 'First' }];
        const first = await invoke(a, messages);
        const followup = [...messages, { role: 'assistant', content: 'OK' }, { role: 'user', content: 'Next' }];
        await invoke(a, followup);
        await invoke(client('session-a'), followup);
        await invoke(client('session-b'), messages);
        expect(requests.map(r => r.body.prompt_cache_key)).toEqual(['session-a', 'session-a', 'session-a', 'session-b']);
        expect(requests.map(r => r.headers.get('X-Session-ID'))).toEqual(['session-a', 'session-a', 'session-a', 'session-b']);
        expect(requests.map(r => r.headers.get('Session-Id'))).toEqual(['session-a', 'session-a', 'session-a', 'session-b']);
        expect(requests[1]!.body.input).toEqual([
            ...requests[0]!.body.input,
            { type: 'message', role: 'assistant', content: 'OK' },
            { type: 'message', role: 'user', content: 'Next' },
        ]);
        expect(first.usage).toMatchObject({ promptTokens: 2048, cachedTokens: 1536 });
    });
    it.each([undefined, '   '])('omits an absent cache identity (%s)', async (promptCacheKey) => {
        let sent: Record<string, unknown> = {};
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            sent = JSON.parse(init.body as string);
            return new Response(JSON.stringify({ id: 'r', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0 } }));
        }));
        await new ResponsesClient({ apiKey: 'test', model: 'gpt-6.1-sol', promptCacheKey }).chat({ messages: canonicalFixture([{ role: 'user', content: 'Hi' }]) });
        expect(sent).not.toHaveProperty('prompt_cache_key');
    });
    describe.each([false, true])('service_tier passthrough (stream=%s)', (stream) => {
        it.each([
            { label: 'plain value', serviceTier: 'priority', expected: 'priority' },
            { label: 'trimmed value', serviceTier: '  priority  ', expected: 'priority' },
            { label: 'custom value', serviceTier: '\tflex\n', expected: 'flex' },
        ])('sends service_tier for $label', async ({ serviceTier, expected }) => {
            let sent: Record<string, unknown> = {};
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                sent = JSON.parse(init.body as string);
                const response = { id: 'resp_tier', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0 } };
                return stream
                    ? sseResponse([{ data: { type: 'response.completed', response } }])
                    : Response.json(response);
            }));
            await new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-6.1-sol',
                baseURL: 'https://api.example/v1',
                serviceTier,
            }).chat({
                messages: canonicalFixture([{ role: 'user', content: 'Hi' }]),
                ...(stream ? { onStreamDelta: () => { } } : {}),
            });
            expect(sent.service_tier).toBe(expected);
        });
        it.each([undefined, '', '   \t\n '])('omits service_tier when absent or blank (%j)', async (serviceTier) => {
            let sent: Record<string, unknown> = {};
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                sent = JSON.parse(init.body as string);
                const response = { id: 'resp_no_tier', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0 } };
                return stream
                    ? sseResponse([{ data: { type: 'response.completed', response } }])
                    : Response.json(response);
            }));
            await new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-6.1-sol',
                baseURL: 'https://api.example/v1',
                ...(serviceTier !== undefined ? { serviceTier } : {}),
            }).chat({
                messages: canonicalFixture([{ role: 'user', content: 'Hi' }]),
                ...(stream ? { onStreamDelta: () => { } } : {}),
            });
            expect(sent).not.toHaveProperty('service_tier');
        });
    });
    it.each([
        { label: 'an Error', thrown: new Error('stream callback failed') },
        { label: 'undefined', thrown: undefined },
    ])('preserves $label thrown by onStreamDelta and detaches the parent listener', async ({ thrown }) => {
        const parent = new AbortController();
        let transportSignal: AbortSignal | null | undefined;
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            transportSignal = init.signal;
            return sseResponse([
                { data: { type: 'response.output_text.delta', delta: 'partial' } },
                { data: { type: 'response.completed', response: { id: 'response', status: 'completed' } } },
            ]);
        }));
        const onStreamDelta = vi.fn(() => {
            expect(getEventListeners(parent.signal, 'abort').length).toBeGreaterThan(0);
            throw thrown;
        });
        const client = new ResponsesClient({ apiKey: 'test', model: 'test-model' });

        await expect(client.chat({ messages: [], signal: parent.signal, onStreamDelta })).rejects.toBe(thrown);
        expect(onStreamDelta).toHaveBeenCalledExactlyOnceWith({ type: 'text', content: 'partial' });
        expect(transportSignal?.reason).toBe('stream_closed');
        expect(parent.signal.aborted).toBe(false);
        expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
    });
    it('streams reasoning, tool calls, and preserves signed output items in reasoningDetails for replay', async () => {
        const requests: Array<{
            url: string;
            headers: Headers;
            body: Record<string, any>;
        }> = [];
        const signedReasoningItem = {
            id: 'rs_resp_1_0',
            type: 'reasoning',
            encrypted_content: 'cpa-gemini-responses-carrier-v1:next:function:RXNNVENzQVRBUkZOTWcvWE5WaXg1bERwa0thSFI3WGc=',
            summary: [{ type: 'summary_text', text: 'Let me run echo.' }],
        };
        const functionCallItem = {
            id: 'fc_call_1',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_1',
            name: 'echo',
            arguments: '{"text":"hello"}',
        };
        vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
            requests.push({
                url,
                headers: new Headers(init.headers),
                body: JSON.parse(init.body as string),
            });
            if (requests.length === 1) {
                return sseResponse([
                    {
                        event: 'response.created',
                        data: { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
                    },
                    {
                        event: 'response.output_item.added',
                        data: {
                            type: 'response.output_item.added',
                            output_index: 0,
                            item: { id: 'rs_resp_1_0', type: 'reasoning', encrypted_content: signedReasoningItem.encrypted_content, summary: [] },
                        },
                    },
                    {
                        event: 'response.reasoning_summary_text.delta',
                        data: {
                            type: 'response.reasoning_summary_text.delta',
                            output_index: 0,
                            delta: 'Let me run echo.',
                        },
                    },
                    {
                        event: 'response.output_item.done',
                        data: {
                            type: 'response.output_item.done',
                            output_index: 0,
                            item: signedReasoningItem,
                        },
                    },
                    {
                        event: 'response.output_item.added',
                        data: {
                            type: 'response.output_item.added',
                            output_index: 1,
                            item: { id: 'fc_call_1', type: 'function_call', call_id: 'call_1', name: 'echo', arguments: '' },
                        },
                    },
                    {
                        event: 'response.function_call_arguments.delta',
                        data: {
                            type: 'response.function_call_arguments.delta',
                            output_index: 1,
                            delta: '{"text":',
                        },
                    },
                    {
                        event: 'response.function_call_arguments.delta',
                        data: {
                            type: 'response.function_call_arguments.delta',
                            output_index: 1,
                            delta: '"hello"}',
                        },
                    },
                    {
                        event: 'response.output_item.done',
                        data: {
                            type: 'response.output_item.done',
                            output_index: 1,
                            item: functionCallItem,
                        },
                    },
                    {
                        event: 'response.completed',
                        data: {
                            type: 'response.completed',
                            response: {
                                id: 'resp_1',
                                status: 'completed',
                                output: [signedReasoningItem, functionCallItem],
                                usage: {
                                    input_tokens: 120,
                                    output_tokens: 35,
                                    input_tokens_details: { cached_tokens: 80 },
                                    output_tokens_details: { reasoning_tokens: 20 },
                                },
                            },
                        },
                    },
                ], { 'x-request-id': 'req_abc_1' });
            }
            return sseResponse([
                {
                    event: 'response.output_text.delta',
                    data: { type: 'response.output_text.delta', delta: 'Done!' },
                },
                {
                    event: 'response.completed',
                    data: {
                        type: 'response.completed',
                        response: {
                            id: 'resp_2',
                            status: 'completed',
                            output: [
                                {
                                    id: 'msg_resp_2_0',
                                    type: 'message',
                                    role: 'assistant',
                                    status: 'completed',
                                    content: [{ type: 'output_text', text: 'Done!' }],
                                },
                            ],
                            usage: { input_tokens: 150, output_tokens: 10 },
                        },
                    },
                },
            ]);
        }));
        const client = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1/',
            model: 'gemini-4-argon-high',
            providerName: 'responses',
            extraHeaders: { 'X-Session-ID': 'sess-123' },
            defaults: { enableThinking: true, maxOutputTokens: 65536, effort: 'low' },
        });
        const deltas: Array<{
            type: string;
            content: string;
            toolCallId?: string;
            toolName?: string;
        }> = [];
        const first = await client.chat({
            systemPrompt: 'You are Ada.',
            messages: canonicalFixture([{ role: 'user', content: 'echo hello' }]),
            tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }],
            onStreamDelta: (d) => deltas.push(d),
        });
        expect(requests[0]!.url).toBe('https://llmapi.example/v1/responses');
        expect(requests[0]!.headers.get('X-Session-ID')).toBe('sess-123');
        expect(requests[0]!.body).toMatchObject({
            model: 'gemini-4-argon-high',
            max_output_tokens: 65536,
            store: false,
            include: ['reasoning.encrypted_content'],
            reasoning: { effort: 'low' },
            stream: true,
        });
        const developerMessage = {
            type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Ada.' }],
        };
        expect(requests[0]!.body).not.toHaveProperty('instructions');
        expect(requests[0]!.body.input).toEqual([developerMessage, { type: 'message', role: 'user', content: 'echo hello' }]);
        expect(requests[0]!.body.reasoning?.summary).toBeUndefined();
        expect(first.stopReason).toBe('tool_use');
        expect(first.reasoning).toBe('Let me run echo.');
        expect(first.toolCalls).toEqual([{ id: 'call_1', name: 'echo', arguments: '{"text":"hello"}' }]);
        expect(first.reasoningDetails).toEqual([signedReasoningItem, functionCallItem]);
        expect(first.upstreamRequestId).toBe('req_abc_1');
        expect(first.upstreamCompletionId).toBe('resp_1');
        expect(first.usage).toEqual({
            promptTokens: 120,
            completionTokens: 35,
            cachedTokens: 80,
            reasoningTokens: 20,
        });
        expect(deltas.some((d) => d.type === 'tool_input_start' && d.toolCallId === 'call_1' && d.toolName === 'echo')).toBe(true);
        const second = await client.chat({
            systemPrompt: 'You are Ada.',
            messages: canonicalFixture([
                { role: 'user', content: 'echo hello' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":"hello"}' } }],
                    reasoning_content: first.reasoning,
                    reasoning_details: first.reasoningDetails,
                },
                {
                    role: 'tool',
                    tool_call_id: 'call_1',
                    content: 'echo:hello',
                },
            ]),
            onStreamDelta: () => { },
        });
        expect(second.content).toBe('Done!');
        expect(requests[1]!.body).not.toHaveProperty('instructions');
        expect(requests[1]!.body.input).toEqual([
            developerMessage,
            { type: 'message', role: 'user', content: 'echo hello' },
            signedReasoningItem,
            functionCallItem,
            { type: 'function_call_output', call_id: 'call_1', output: 'echo:hello' },
        ]);
    });
    it('normalizes multimodal image and PDF document blocks for /v1/responses', async () => {
        let capturedBody: Record<string, any> | undefined;
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            capturedBody = JSON.parse(init.body as string);
            return new Response(JSON.stringify({
                id: 'resp_mm',
                status: 'completed',
                output: [
                    {
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: 'inspected' }],
                    },
                ],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }));
        const client = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gemini-4-argon-high',
            providerName: 'responses',
        });
        const res = await client.chat({
            messages: [{ type: 'event', eventType: 'message', timestamp: new Date(0), content: 'check these', attachments: [
                        { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' },
                        { type: 'document', mediaType: 'application/pdf', data: 'JVBERi0=' },
                    ] }],
            enableThinking: false,
        });
        expect(res.content).toBe('inspected');
        expect(capturedBody?.reasoning).toBeUndefined();
        expect(capturedBody?.input).toEqual([
            {
                type: 'message',
                role: 'user',
                content: [
                    { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
                    { type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=', filename: 'document.pdf' },
                    { type: 'input_text', text: 'check these' },
                ],
            },
        ]);
    });
    it('throws OpenAICompatibleHttpError on HTTP non-2xx and UpstreamStreamError on SSE error events', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            error: {
                type: 'invalid_request_error',
                code: 'invalid_prompt',
                message: 'Prompt was flagged as violating usage policy',
            },
        }), { status: 400, headers: { 'x-request-id': 'req_400' } })));
        const client = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gpt-6.1-sol',
            providerName: 'responses',
        });
        await expect(client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) })).rejects.toMatchObject({
            name: 'OpenAICompatibleHttpError',
            status: 400,
            providerCode: 'invalid_prompt',
            upstreamRequestId: 'req_400',
        });
        await expect(client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) })).rejects.toBeInstanceOf(OpenAICompatibleHttpError);
        vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
            {
                event: 'response.failed',
                data: {
                    type: 'response.failed',
                    response: {
                        id: 'resp_err',
                        status: 'failed',
                        error: {
                            type: 'server_error',
                            code: 'internal_server_error',
                            message: 'upstream failed mid-stream',
                        },
                    },
                },
            },
        ])));
        await expect(client.chat({
            messages: canonicalFixture([{ role: 'user', content: 'hi' }]),
            onStreamDelta: () => { },
        })).rejects.toBeInstanceOf(UpstreamStreamError);
    });
    it('throws MalformedToolArgumentsError when function_call arguments are invalid JSON and OpenAIStreamProtocolError on truncated stream', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            id: 'resp_bad_args',
            status: 'completed',
            output: [
                {
                    type: 'function_call',
                    call_id: 'call_bad',
                    name: 'shell',
                    arguments: '{"command":"ls"',
                },
            ],
        }), { status: 200 })));
        const client = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gemini-4-argon-high',
            providerName: 'responses',
        });
        let caught: MalformedToolArgumentsError | undefined;
        try {
            await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
        }
        catch (e) {
            caught = e as MalformedToolArgumentsError;
        }
        expect(caught).toBeInstanceOf(MalformedToolArgumentsError);
        expect(caught?.partialResponse?.toolCalls?.[0]).toMatchObject({
            id: 'call_bad',
            name: 'shell',
            arguments: '{}',
        });
        expect(caught?.partialResponse?.toolCalls?.[0].malformedError).toContain('tool_call.arguments not valid JSON for tool=shell id=call_bad');
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            id: 'resp_repaired_args',
            status: 'completed',
            output: [
                {
                    type: 'function_call',
                    call_id: 'call_repaired',
                    name: 'file_write',
                    arguments: '{"path":"a.txt","content":"line1\nline2",}',
                },
            ],
        }), { status: 200 })));
        const repairedRes = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
        expect(JSON.parse(repairedRes.toolCalls![0].arguments)).toEqual({
            path: 'a.txt',
            content: 'line1\nline2',
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_trunc","status":"in_progress"}}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
        await expect(client.chat({
            messages: canonicalFixture([{ role: 'user', content: 'hi' }]),
            onStreamDelta: () => { },
        })).rejects.toBeInstanceOf(OpenAIStreamProtocolError);
    });
    it('replays configuration_update items from reasoning_details both with full output items and as a standalone update', async () => {
        const requests: Array<Record<string, any>> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            requests.push(JSON.parse(init.body as string));
            return new Response(JSON.stringify({
                id: 'resp_cfg',
                status: 'completed',
                output: [
                    {
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: 'ok' }],
                    },
                ],
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }));
        const client = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gpt-6.1-sol',
            providerName: 'responses',
            defaults: { enableThinking: true, effort: 'low' },
        });
        await client.chat({
            messages: canonicalFixture([
                { role: 'user', content: 'check' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'send_message', arguments: '{"content":"checking"}' } }],
                    reasoning_details: [
                        { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'plan' }] },
                        { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'send_message', arguments: '{"content":"checking"}', status: 'completed' },
                        { type: 'configuration_update', reasoning: { effort: 'high' } },
                    ],
                } as any,
                { role: 'tool', tool_call_id: 'call_1', content: 'published' },
            ]),
        });
        expect(requests[0]!.reasoning).toEqual({ effort: 'low' });
        expect(requests[0]!.input).toEqual([
            { type: 'message', role: 'user', content: 'check' },
            { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'plan' }] },
            { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'send_message', arguments: '{"content":"checking"}', status: 'completed' },
            { type: 'configuration_update', reasoning: { effort: 'high' } },
            { type: 'function_call_output', call_id: 'call_1', output: 'published' },
        ]);
        await client.chat({
            messages: canonicalFixture([
                { role: 'user', content: 'check' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'send_message', arguments: '{"content":"checking"}' } }],
                    reasoning_details: [
                        { type: 'configuration_update', reasoning: { effort: 'medium' } },
                    ],
                } as any,
                { role: 'tool', tool_call_id: 'call_2', content: 'published' },
            ]),
        });
        expect(requests[1]!.input).toEqual([
            { type: 'message', role: 'user', content: 'check' },
            { type: 'function_call', call_id: 'call_2', name: 'send_message', arguments: '{"content":"checking"}', status: 'completed' },
            { type: 'configuration_update', reasoning: { effort: 'medium' } },
            { type: 'function_call_output', call_id: 'call_2', output: 'published' },
        ]);
        await client.chat({
            messages: canonicalFixture([
                { role: 'user', content: 'check' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'call_3', type: 'function', function: { name: 'send_message', arguments: '{"content":"checking"}' } }],
                    reasoning_details: [
                        { type: 'configuration_update', reasoning: { effort: 'invalid-effort' } },
                    ],
                } as any,
                { role: 'tool', tool_call_id: 'call_3', content: 'published' },
            ]),
        });
        expect(requests[2]!.input).toEqual([
            { type: 'message', role: 'user', content: 'check' },
            { type: 'function_call', call_id: 'call_3', name: 'send_message', arguments: '{"content":"checking"}', status: 'completed' },
            { type: 'function_call_output', call_id: 'call_3', output: 'published' },
        ]);
        await client.chat({
            messages: canonicalFixture([
                { role: 'user', content: 'check' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'call_4', type: 'function', function: { name: 'send_message', arguments: '{"content":"checking"}' } }],
                    reasoning_details: [
                        { type: 'configuration_update', reasoning: { effort: 'disabled' } },
                    ],
                } as any,
                { role: 'tool', tool_call_id: 'call_4', content: 'published' },
            ]),
        });
        expect(requests[3]!.input).toEqual([
            { type: 'message', role: 'user', content: 'check' },
            { type: 'function_call', call_id: 'call_4', name: 'send_message', arguments: '{"content":"checking"}', status: 'completed' },
            { type: 'configuration_update', reasoning: { effort: 'disabled' } },
            { type: 'function_call_output', call_id: 'call_4', output: 'published' },
        ]);
    });
    it('sends reasoning.effort="disabled" without degrading to medium or omitting it', async () => {
        const requests: Array<Record<string, any>> = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            requests.push(JSON.parse(String(init.body)));
            return new Response(JSON.stringify({
                id: 'resp_disabled',
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
                usage: { input_tokens: 5, output_tokens: 2 },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }));
        const defaultDisabled = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gpt-6.3-astra',
            defaults: { enableThinking: true, effort: 'disabled' },
        });
        await defaultDisabled.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
        expect(requests[0]!.reasoning).toEqual({ effort: 'disabled' });

        const perCallDisabled = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gpt-6.3-astra',
            supportsThinking: true,
            defaults: { enableThinking: true, effort: 'high' },
        });
        await perCallDisabled.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]), effort: 'disabled' });
        expect(requests[1]!.reasoning).toEqual({ effort: 'disabled' });

        await perCallDisabled.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]), enableThinking: false, effort: 'disabled' });
        expect(requests[2]!.reasoning).toEqual({ effort: 'disabled' });

        const noThinkingSupport = new ResponsesClient({
            apiKey: 'sk-test',
            baseURL: 'https://llmapi.example/v1',
            model: 'gpt-6.3-astra',
            supportsThinking: false,
        });
        await noThinkingSupport.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]), effort: 'disabled' });
        expect(requests[3]!.reasoning).toEqual({ effort: 'disabled' });
    });
    describe('native web_search configuration and web_search_call parsing', () => {
        it.each([false, true])('sends minimal { type: "web_search" } when webSearch: true even with no function tools (stream=%s)', async (stream) => {
            let sent: Record<string, any> = {};
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                sent = JSON.parse(init.body as string);
                const response = {
                    id: 'resp_ws_min',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }],
                };
                return stream
                    ? sseResponse([{ data: { type: 'response.completed', response } }])
                    : Response.json(response);
            }));
            const client = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.4',
                baseURL: 'https://api.example/v1',
                webSearch: true,
            });
            await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Latest news?' }]),
                ...(stream ? { onStreamDelta: () => { } } : {}),
            });
            expect(sent.tools).toEqual([{ type: 'web_search' }]);
            expect(Object.keys(sent.tools[0])).toEqual(['type']);
            expect(sent.tool_choice).toBe('auto');
            expect(sent.include).toEqual(['reasoning.encrypted_content']);
        });

        it('serializes full ResponsesWebSearchConfig, merges with function tools, includes sources, and preserves web_search on toolChoice="none"', async () => {
            const bodies: Array<Record<string, any>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(init.body as string));
                return Response.json({
                    id: 'resp_ws_cfg',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
                });
            }));
            const client = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.4',
                baseURL: 'https://api.example/v1',
                webSearch: {
                    allowedDomains: ['nodejs.org', 'typescriptlang.org'],
                    userLocation: {
                        type: 'approximate',
                        country: 'US',
                        city: 'San Francisco',
                        region: 'California',
                        timezone: 'America/Los_Angeles',
                    },
                    searchContextSize: 'high',
                    includeSources: true,
                },
            });
            const fnTools = [
                {
                    name: 'lookup',
                    description: 'Look up local item',
                    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
                },
            ];
            await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Search docs' }]),
                tools: fnTools,
            });
            await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Summarize without tools' }]),
                tools: fnTools,
                toolChoice: 'none',
            });
            await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'No fn tools, toolChoice none' }]),
                toolChoice: 'none',
            });

            const expectedWsTool = {
                type: 'web_search',
                filters: { allowed_domains: ['nodejs.org', 'typescriptlang.org'] },
                user_location: {
                    type: 'approximate',
                    country: 'US',
                    city: 'San Francisco',
                    region: 'California',
                    timezone: 'America/Los_Angeles',
                },
                search_context_size: 'high',
            };
            expect(bodies[0]!.tools).toEqual([
                {
                    type: 'function',
                    name: 'lookup',
                    description: 'Look up local item',
                    parameters: fnTools[0]!.inputSchema,
                    strict: false,
                },
                expectedWsTool,
            ]);
            expect(bodies[0]!.tool_choice).toBe('auto');
            expect(bodies[0]!.include).toEqual(['reasoning.encrypted_content', 'web_search_call.action.sources']);

            expect(bodies[1]!.tools).toEqual(bodies[0]!.tools);
            expect(bodies[1]!.tool_choice).toBe('none');

            expect(bodies[2]!.tools).toEqual([expectedWsTool]);
            expect(bodies[2]!.tool_choice).toBe('none');
        });

        it('omits filters when allowedDomains is empty and omits tools/sources when webSearch is false', async () => {
            const bodies: Array<Record<string, any>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(init.body as string));
                return Response.json({
                    id: 'resp_ws_edge',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
                });
            }));

            const emptyDomainsClient = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.4',
                baseURL: 'https://api.example/v1',
                webSearch: { allowedDomains: [] },
            });
            await emptyDomainsClient.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Hi' }]),
            });
            expect(bodies[0]!.tools).toEqual([{ type: 'web_search' }]);
            expect(bodies[0]!.tools[0]).not.toHaveProperty('filters');
            expect(bodies[0]!.include).toEqual(['reasoning.encrypted_content']);

            const disabledClient = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.4',
                baseURL: 'https://api.example/v1',
                webSearch: false,
            });
            await disabledClient.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Hi' }]),
            });
            expect(bodies[1]).not.toHaveProperty('tools');
            expect(bodies[1]).not.toHaveProperty('tool_choice');
            expect(bodies[1]!.include).toEqual(['reasoning.encrypted_content']);
        });

        it.each([
            { label: 'non-streaming', stream: false, viaDoneItemsOnly: false },
            { label: 'streaming (completed.output)', stream: true, viaDoneItemsOnly: false },
            { label: 'streaming (output_item.done only)', stream: true, viaDoneItemsOnly: true },
        ])('parses web_search_call into serverToolCalls without touching toolCalls or StreamDelta ($label)', async ({ stream, viaDoneItemsOnly }) => {
            const wsItem1 = {
                id: 'ws_1',
                type: 'web_search_call',
                status: 'completed',
                action: {
                    type: 'search',
                    query: 'TypeScript 5.8 release notes',
                    sources: [
                        { type: 'url', url: 'https://www.typescriptlang.org/docs/', title: 'TypeScript Docs' },
                        { type: 'url', url: 'https://devblogs.microsoft.com/typescript/' },
                        { type: 'url', url: '   ', title: 'Invalid blank url' },
                        { type: 'url', title: 'Missing url' },
                        null,
                    ],
                },
            };
            const wsItem2 = {
                id: 'ws_2',
                type: 'web_search_call',
                status: 'completed',
                action: {
                    type: 'find_in_page',
                    url: 'https://www.typescriptlang.org/docs/',
                    pattern: 'isolatedDeclarations',
                    sources: [{ url: '' }],
                },
            };
            const msgItem = {
                id: 'msg_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'TypeScript 5.8 is available.' }],
            };

            vi.stubGlobal('fetch', vi.fn(async () => {
                if (!stream) {
                    return Response.json({
                        id: 'resp_ws_parse',
                        status: 'completed',
                        output: [wsItem1, wsItem2, msgItem],
                        usage: { input_tokens: 100, output_tokens: 20 },
                    });
                }
                return sseResponse([
                    { event: 'response.created', data: { type: 'response.created', response: { id: 'resp_ws_parse', status: 'in_progress' } } },
                    { event: 'response.output_item.added', data: { type: 'response.output_item.added', output_index: 0, item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' } } },
                    { event: 'response.web_search_call.in_progress', data: { type: 'response.web_search_call.in_progress', output_index: 0, item_id: 'ws_1' } },
                    { event: 'response.web_search_call.searching', data: { type: 'response.web_search_call.searching', output_index: 0, item_id: 'ws_1' } },
                    { event: 'response.web_search_call.completed', data: { type: 'response.web_search_call.completed', output_index: 0, item_id: 'ws_1' } },
                    { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 0, item: wsItem1 } },
                    { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 1, item: wsItem2 } },
                    { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', output_index: 2, content_index: 0, delta: 'TypeScript 5.8 is available.' } },
                    { event: 'response.output_item.done', data: { type: 'response.output_item.done', output_index: 2, item: msgItem } },
                    {
                        event: 'response.completed',
                        data: {
                            type: 'response.completed',
                            response: {
                                id: 'resp_ws_parse',
                                status: 'completed',
                                ...(viaDoneItemsOnly ? {} : { output: [wsItem1, wsItem2, msgItem] }),
                                usage: { input_tokens: 100, output_tokens: 20 },
                            },
                        },
                    },
                ]);
            }));

            const deltas: Array<Record<string, unknown>> = [];
            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.4', webSearch: true });
            const res = await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Tell me about TS 5.8' }]),
                ...(stream ? { onStreamDelta: (d) => deltas.push({ ...d }) } : {}),
            });

            expect(res.stopReason).toBe('end_turn');
            expect(res.content).toBe('TypeScript 5.8 is available.');
            expect(res.toolCalls).toBeUndefined();
            expect(res.serverToolCalls).toEqual([
                {
                    id: 'ws_1',
                    type: 'web_search',
                    status: 'completed',
                    action: {
                        type: 'search',
                        query: 'TypeScript 5.8 release notes',
                        sources: [
                            { url: 'https://www.typescriptlang.org/docs/', title: 'TypeScript Docs' },
                            { url: 'https://devblogs.microsoft.com/typescript/' },
                        ],
                    },
                },
                {
                    id: 'ws_2',
                    type: 'web_search',
                    status: 'completed',
                    action: {
                        type: 'find_in_page',
                        url: 'https://www.typescriptlang.org/docs/',
                        pattern: 'isolatedDeclarations',
                    },
                },
            ]);
            if (stream) {
                expect(deltas).toEqual([{ type: 'text', content: 'TypeScript 5.8 is available.' }]);
            }
        });

        it('preserves web_search_call in reasoningDetails (even without reasoning) and replays it in order', async () => {
            const wsItem = {
                id: 'ws_replay_1',
                type: 'web_search_call',
                status: 'completed',
                action: { type: 'search', query: 'nodejs lts' },
            };
            const fcItem = {
                id: 'fc_replay_1',
                type: 'function_call',
                call_id: 'call_ws_1',
                name: 'write_note',
                arguments: '{"text":"v22.24.0"}',
                status: 'completed',
            };
            const requests: Array<Record<string, unknown>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
                requests.push(JSON.parse(String(init?.body)));
                if (requests.length === 1) {
                    return Response.json({ id: 'resp_ws_1', status: 'completed', output: [wsItem, fcItem] });
                }
                return Response.json({
                    id: 'resp_ws_2',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }],
                });
            }));

            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.4', webSearch: true });
            const first = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'check lts' }]) });
            expect(first.reasoningDetails).toEqual([wsItem, fcItem]);

            await client.chat({
                messages: canonicalFixture([
                    { role: 'user', content: 'check lts' },
                    { role: 'assistant', content: null, tool_calls: [{ id: 'call_ws_1', type: 'function', function: { name: 'write_note', arguments: '{"text":"v22.24.0"}' } }], reasoning_details: first.reasoningDetails },
                    { role: 'tool', tool_call_id: 'call_ws_1', content: 'ok' },
                ]),
            });

            expect(requests[1]?.input).toEqual([
                { type: 'message', role: 'user', content: 'check lts' },
                wsItem,
                fcItem,
                { type: 'function_call_output', call_id: 'call_ws_1', output: 'ok' },
            ]);
        });
    });

    describe('citation markup sanitization across all output paths', () => {
        it('strips private-use citation markup in streaming text, thinking, and function_call arguments while preserving message replay items', async () => {
            const rawReasoningItem = {
                id: 'rs_cite_1',
                type: 'reasoning',
                encrypted_content: 'enc_payload_unchanged',
                summary: [{ type: 'summary_text', text: 'Check\uE200cite\uE202turn0search0\uE201 facts.' }],
            };
            const rawMsgItem = {
                id: 'msg_cite_1',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Answer\uE200cite\uE202turn0search0\uE202turn0search1\uE201! Tail\uE200partial' }],
            };
            const rawFcItem = {
                id: 'fc_cite_1',
                type: 'function_call',
                call_id: 'call_cite_1',
                name: 'save_note',
                arguments: '{"body":"saved\\uE200cite\\uE202turn0search0\\uE201","literal":"\\\\uE200cite\\\\uE202keep\\\\uE201"}',
                status: 'completed',
            };
            const originalMsgText = rawMsgItem.content[0]!.text;
            const originalFcArgs = rawFcItem.arguments;

            vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
                { data: { type: 'response.created', response: { id: 'resp_stream_cite', status: 'in_progress' } } },
                // Reasoning split across chunks
                { data: { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Check\uE200ci' } },
                { data: { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'te\uE202turn0search0\uE201 facts.' } },
                { data: { type: 'response.output_item.done', output_index: 0, item: rawReasoningItem } },
                // Text split across chunks + unclosed tail flushed on output_text.done
                { data: { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Answer\uE200cite\uE202turn0' } },
                { data: { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'search0\uE202turn0search1\uE201! Tail\uE200par' } },
                { data: { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'tial' } },
                { data: { type: 'response.output_text.done', output_index: 1, content_index: 0 } },
                { data: { type: 'response.output_item.done', output_index: 1, item: rawMsgItem } },
                // Function call arguments split across JSON escape backslash boundary
                { data: { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_cite_1', type: 'function_call', call_id: 'call_cite_1', name: 'save_note', arguments: '' } } },
                { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"body":"saved\\' } },
                { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: 'uE200cite\\uE202turn0search0\\uE201","literal":"\\' } },
                { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: '\\uE200cite\\\\uE202keep\\\\uE201"}' } },
                { data: { type: 'response.output_item.done', output_index: 2, item: rawFcItem } },
                {
                    data: {
                        type: 'response.completed',
                        response: {
                            id: 'resp_stream_cite',
                            status: 'completed',
                            output: [rawReasoningItem, rawMsgItem, rawFcItem],
                        },
                    },
                },
            ])));

            const deltas: Array<Record<string, unknown>> = [];
            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.4' });
            const res = await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Go' }]),
                onStreamDelta: (d) => deltas.push({ ...d }),
            });

            expect(res.reasoning).toBe('Check facts.');
            expect(res.content).toBe('Answer! Tail\uE200partial');
            expect(res.toolCalls).toHaveLength(1);
            expect(JSON.parse(res.toolCalls![0]!.arguments)).toEqual({
                body: 'saved',
                literal: '\\uE200cite\\uE202keep\\uE201',
            });

            const streamedThinking = deltas.filter((d) => d.type === 'thinking').map((d) => d.content).join('');
            const streamedText = deltas.filter((d) => d.type === 'text').map((d) => d.content).join('');
            const streamedToolArgs = deltas.filter((d) => d.type === 'tool_input_delta').map((d) => d.partialJson).join('');
            expect(streamedThinking).toBe('Check facts.');
            expect(streamedText).toBe('Answer! Tail\uE200partial');
            expect(JSON.parse(streamedToolArgs)).toEqual({
                body: 'saved',
                literal: '\\uE200cite\\uE202keep\\uE201',
            });

            // reasoningDetails preserves message replay items verbatim and cleans function_call arguments via sanitizedOutputItems
            expect(res.reasoningDetails).toBeDefined();
            const replayMsg = (res.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'message');
            const replayFc = (res.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'function_call');
            expect(replayMsg?.content).toEqual([{ type: 'output_text', text: originalMsgText }]);
            expect(JSON.parse(replayFc?.arguments)).toEqual({
                body: 'saved',
                literal: '\\uE200cite\\uE202keep\\uE201',
            });
            expect(deltas.filter((d) => d.type === 'tool_input_start')).toHaveLength(1);
            // Originals untouched
            expect(rawMsgItem.content[0]!.text).toBe(originalMsgText);
            expect(rawFcItem.arguments).toBe(originalFcArgs);
        });

        it('strips citation markup in non-streaming parseResponse and streaming fallback without deltas', async () => {
            const responsePayload = {
                id: 'resp_nonstream_cite',
                status: 'completed',
                output: [
                    {
                        id: 'rs_1',
                        type: 'reasoning',
                        encrypted_content: 'enc_ns',
                        summary: [{ type: 'summary_text', text: 'Think\uE200cite\uE202s0\uE201ing' }],
                    },
                    {
                        id: 'msg_1',
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: 'Result\uE200cite\uE202s0\uE202s1\uE201 \uE001' }],
                    },
                    {
                        id: 'fc_1',
                        type: 'function_call',
                        call_id: 'call_ns_1',
                        name: 'write_doc',
                        arguments: '{"text":"hello\\ue200cite\\ue202s0\\ue201","items":["a\uE200cite\uE202s1\uE201"]}',
                    },
                ],
            };

            // Non-streaming
            vi.stubGlobal('fetch', vi.fn(async () => Response.json(structuredClone(responsePayload))));
            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.4' });
            const nonStream = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'Hi' }]) });
            expect(nonStream.reasoning).toBe('Thinking');
            expect(nonStream.content).toBe('Result \uE001');
            expect(JSON.parse(nonStream.toolCalls![0]!.arguments)).toEqual({ text: 'hello', items: ['a'] });
            const nsReplayMsg = (nonStream.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'message');
            expect(nsReplayMsg?.content).toEqual([{ type: 'output_text', text: 'Result\uE200cite\uE202s0\uE202s1\uE201 \uE001' }]);
            const nsReplayFc = (nonStream.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'function_call');
            expect(JSON.parse(nsReplayFc?.arguments)).toEqual({ text: 'hello', items: ['a'] });

            // Streaming fallback path (zero deltas: reasoning/text from response.completed, function_call from output_item.done)
            vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
                { data: { type: 'response.output_item.done', output_index: 2, item: structuredClone(responsePayload.output[2]) } },
                { data: { type: 'response.completed', response: structuredClone(responsePayload) } },
            ])));
            const streamFallback = await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'Hi' }]),
                onStreamDelta: () => { },
            });
            expect(streamFallback.reasoning).toBe('Thinking');
            expect(streamFallback.content).toBe('Result \uE001');
            expect(JSON.parse(streamFallback.toolCalls![0]!.arguments)).toEqual({ text: 'hello', items: ['a'] });
            const sfReplayMsg = (streamFallback.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'message');
            expect(sfReplayMsg?.content).toEqual([{ type: 'output_text', text: 'Result\uE200cite\uE202s0\uE202s1\uE201 \uE001' }]);
            const sfReplayFc = (streamFallback.reasoningDetails as Array<Record<string, any>>).find((i) => i.type === 'function_call');
            expect(JSON.parse(sfReplayFc?.arguments)).toEqual({ text: 'hello', items: ['a'] });
        });
    });

    describe('cache_write_tokens usage parsing', () => {
        it('parses input_tokens_details.cache_write_tokens in non-streaming and streaming responses', async () => {
            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.6' });
            const baseResponse = {
                id: 'resp_cw_1',
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
                usage: {
                    input_tokens: 1000,
                    output_tokens: 120,
                    input_tokens_details: { cached_tokens: 400, cache_write_tokens: 300 },
                    output_tokens_details: { reasoning_tokens: 50 },
                },
            };

            vi.stubGlobal('fetch', vi.fn(async () => Response.json(baseResponse)));
            const nonStream = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
            expect(nonStream.usage).toEqual({
                promptTokens: 1000,
                completionTokens: 120,
                cachedTokens: 400,
                cacheCreationTokens: 300,
                reasoningTokens: 50,
            });

            vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
                { data: { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' } },
                { data: { type: 'response.completed', response: baseResponse } },
            ])));
            const stream = await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'hi' }]),
                onStreamDelta: () => { },
            });
            expect(stream.usage).toEqual({
                promptTokens: 1000,
                completionTokens: 120,
                cachedTokens: 400,
                cacheCreationTokens: 300,
                reasoningTokens: 50,
            });

            const zeroWriteResponse = {
                ...baseResponse,
                usage: {
                    input_tokens: 500,
                    output_tokens: 20,
                    input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
                },
            };
            vi.stubGlobal('fetch', vi.fn(async () => Response.json(zeroWriteResponse)));
            const zeroWrite = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
            expect(zeroWrite.usage?.cacheCreationTokens).toBe(0);

            vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
                { data: { type: 'response.completed', response: zeroWriteResponse } },
            ])));
            const streamZeroWrite = await client.chat({
                messages: canonicalFixture([{ role: 'user', content: 'hi' }]),
                onStreamDelta: () => { },
            });
            expect(streamZeroWrite.usage?.cacheCreationTokens).toBe(0);

            for (const invalid of [null, -5] as const) {
                const invalidResponse = {
                    ...baseResponse,
                    usage: {
                        input_tokens: 500,
                        output_tokens: 20,
                        input_tokens_details: { cached_tokens: 200, cache_write_tokens: invalid },
                    },
                };
                vi.stubGlobal('fetch', vi.fn(async () => Response.json(invalidResponse)));
                const nonStreamInvalid = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'hi' }]) });
                expect(nonStreamInvalid.usage?.cacheCreationTokens).toBeUndefined();
                expect('cacheCreationTokens' in (nonStreamInvalid.usage ?? {})).toBe(false);

                vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
                    { data: { type: 'response.completed', response: invalidResponse } },
                ])));
                const streamInvalid = await client.chat({
                    messages: canonicalFixture([{ role: 'user', content: 'hi' }]),
                    onStreamDelta: () => { },
                });
                expect(streamInvalid.usage?.cacheCreationTokens).toBeUndefined();
                expect('cacheCreationTokens' in (streamInvalid.usage ?? {})).toBe(false);
            }
        });
    });

    describe('video_read (execution: client, outer-loop)', () => {
        const ts = new Date(0);

        it.each([false, true])('declares client video_read tool and parses video_*_call + function_call in a single round (stream=%s)', async (stream) => {
            const bodies: Array<Record<string, any>> = [];
            const rs = { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'Inspect' }] };
            const metaCall = { id: 'vmc_1', type: 'video_metadata_call', call_id: 'call_m1', execution: 'client', video_id: 'vid_42', status: 'completed' };
            const funcCall = { id: 'fc_1', type: 'function_call', call_id: 'call_e1', name: 'echo', arguments: '{"text":"hi"}', status: 'completed' };
            const readCall = {
                id: 'vrc_1', type: 'video_read_call', call_id: 'call_r1', execution: 'client',
                video_id: 'vid_42', start_seconds: 1.5, end_seconds: 6.5, modalities: ['frames', 'audio'],
                frames: null, compression: null, status: 'completed',
            };
            const payload = { id: 'resp_1', status: 'completed', output: [rs, metaCall, funcCall, readCall] };
            const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(init.body as string));
                if (!stream) return Response.json(payload);
                return sseResponse([
                    { data: { type: 'response.output_item.done', output_index: 0, item: rs } },
                    { data: { type: 'response.output_item.added', output_index: 1, item: { id: 'vmc_1', type: 'video_metadata_call', call_id: 'call_m1' } } },
                    { data: { type: 'response.output_item.done', output_index: 1, item: metaCall } },
                    { data: { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', call_id: 'call_e1', name: 'echo', arguments: '' } } },
                    { data: { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"text":"hi"}' } },
                    { data: { type: 'response.output_item.done', output_index: 2, item: funcCall } },
                    { data: { type: 'response.output_item.done', output_index: 3, item: readCall } },
                    { data: { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [] } } },
                ]);
            });
            vi.stubGlobal('fetch', fetchMock);

            const deltas: Array<{ type: string; toolCallId?: string }> = [];
            const tools = [
                { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } },
                { name: RESPONSES_VIDEO_METADATA_TOOL_NAME, description: 'internal', inputSchema: { type: 'object', properties: {} } },
                { name: RESPONSES_VIDEO_READ_TOOL_NAME, description: 'internal', inputSchema: { type: 'object', properties: {} } },
            ];
            const res = await new ResponsesClient({ apiKey: 'test', model: 'gpt-5.6', webSearch: true, videoRead: true }).chat({
                messages: canonicalFixture([{ role: 'user', content: 'Analyze' }]),
                tools,
                ...(stream ? { onStreamDelta: (d) => deltas.push({ type: d.type, toolCallId: d.toolCallId }) } : {}),
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(bodies[0]!.tools).toEqual([
                { type: 'function', name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} }, strict: false },
                { type: 'web_search' },
                { type: 'video_read', execution: 'client' },
            ]);
            expect(res.stopReason).toBe('tool_use');
            expect(res.toolCalls).toEqual([
                { id: 'call_m1', name: RESPONSES_VIDEO_METADATA_TOOL_NAME, arguments: '{"video_id":"vid_42"}' },
                { id: 'call_e1', name: 'echo', arguments: '{"text":"hi"}' },
                { id: 'call_r1', name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: JSON.stringify({ video_id: 'vid_42', start_seconds: 1.5, end_seconds: 6.5, modalities: ['frames', 'audio'] }) },
            ]);
            expect(res.reasoningDetails).toEqual([rs, metaCall, funcCall, readCall]);
            if (stream) {
                expect(deltas.filter(d => d.type === 'tool_input_start' || d.type === 'tool_input_delta').every(d => d.toolCallId === 'call_e1')).toBe(true);
            }
        });

        it('replays video_*_call_output natively, preserves Turn 2 prefix byte-for-byte, and reconstructs without reasoningDetails', async () => {
            const bodies: Array<Record<string, any>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(init.body as string));
                return Response.json({ id: `resp_${bodies.length}`, status: 'completed', output: [] });
            }));

            const rs1 = { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'Meta' }] };
            const metaCall = { id: 'vmc_1', type: 'video_metadata_call', call_id: 'c_m1', execution: 'client', video_id: 'vid_42', status: 'completed' };
            const readFunc = { id: 'fc_1', type: 'function_call', call_id: 'c_f1', name: 'read', arguments: '{"path":"b.mp4"}', status: 'completed' };
            const vrOk = { id: 'vrc_1', type: 'video_read_call', call_id: 'c_vr1', execution: 'client', video_id: 'vid_42', start_seconds: 0, end_seconds: 4, status: 'completed' };
            const vrErr = { id: 'vrc_2', type: 'video_read_call', call_id: 'c_vr2', execution: 'client', video_id: 'vid_42', start_seconds: 99, end_seconds: 100, status: 'completed' };
            const turn1: OutboundAgentMessage[] = [
                { type: 'event', eventType: 'user', content: 'Watch', timestamp: ts, resolvedMedia: [{ type: 'video', mediaId: 'vid_42', mimeType: 'video/mp4', url: '' }] },
                { type: 'assistant', content: null, model: 'gpt-5.6', timestamp: ts, toolCalls: [{ id: 'c_m1', name: RESPONSES_VIDEO_METADATA_TOOL_NAME, arguments: '{"video_id":"vid_42"}' }], reasoningDetails: [rs1, metaCall] },
                { type: 'tool', toolCallId: 'c_m1', content: '{"duration_seconds":12,"width":1920,"height":1080,"source_fps":30,"has_audio":true}', timestamp: ts },
                {
                    type: 'assistant', content: null, model: 'gpt-5.6', timestamp: ts,
                    toolCalls: [
                        { id: 'c_f1', name: 'read', arguments: '{"path":"b.mp4"}' },
                        { id: 'c_vr1', name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: '{"video_id":"vid_42","start_seconds":0,"end_seconds":4}' },
                        { id: 'c_vr2', name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: '{"video_id":"vid_42","start_seconds":99,"end_seconds":100}' },
                    ],
                    reasoningDetails: [readFunc, vrOk, vrErr],
                },
                { type: 'tool', toolCallId: 'c_f1', content: 'Loaded b.mp4', timestamp: ts, resolvedMedia: [{ type: 'video', mediaId: 'vid_b', mimeType: 'video/mp4', url: '' }] },
                {
                    type: 'tool', toolCallId: 'c_vr1', content: '', timestamp: ts,
                    resolvedMedia: [
                        { type: 'image', url: 'data:image/jpeg;base64,Zm9v', mimeType: 'image/jpeg', timestampSeconds: 0.5 },
                        { type: 'audio', url: 'data:audio/x-wav;base64,YmF6', mimeType: 'audio/x-wav', startSeconds: 0 },
                    ],
                },
                { type: 'tool', toolCallId: 'c_vr2', content: 'decode failed', isError: true, timestamp: ts },
            ];

            const client = new ResponsesClient({ apiKey: 'test', model: 'gpt-5.6', videoRead: true });
            const tools = [{ name: 'read', description: 'Read', inputSchema: { type: 'object', properties: {} } }];
            await client.chat({ systemPrompt: 'Sys', messages: turn1, tools });
            expect(bodies[0]!.input).toEqual([
                { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Sys' }] },
                { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Watch' }, { type: 'input_video_reference', execution: 'client', video_id: 'vid_42' }] },
                rs1, metaCall,
                { type: 'video_metadata_call_output', call_id: 'c_m1', execution: 'client', output: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true } },
                readFunc, vrOk, vrErr,
                { type: 'function_call_output', call_id: 'c_f1', output: 'Loaded b.mp4' },
                { type: 'video_read_call_output', call_id: 'c_vr1', execution: 'client', status: 'completed', output: { frames: [{ timestamp_seconds: 0.5, image_url: 'data:image/jpeg;base64,Zm9v' }], audio: { start_seconds: 0, audio_url: 'data:audio/wav;base64,YmF6' } } },
                { type: 'video_read_call_output', call_id: 'c_vr2', execution: 'client', status: 'completed', output: 'decode failed' },
                { type: 'message', role: 'user', content: [{ type: 'input_video_reference', execution: 'client', video_id: 'vid_b' }] },
            ]);
            expect(bodies[0]!.input[4]).not.toHaveProperty('status');

            // Turn 2 follow-up keeps Turn 1 prefix & tools byte-for-byte identical
            await client.chat({ systemPrompt: 'Sys', messages: [...turn1, { type: 'assistant', content: 'A cat.', model: 'gpt-5.6', timestamp: ts }, { type: 'event', eventType: 'user', content: 'Color?', timestamp: ts }], tools });
            expect(JSON.stringify(bodies[1]!.input.slice(0, bodies[0]!.input.length))).toBe(JSON.stringify(bodies[0]!.input));
            expect(JSON.stringify(bodies[1]!.tools)).toBe(JSON.stringify(bodies[0]!.tools));

            // Fallback reconstruction without reasoningDetails (e.g. switching Responses models) + null filtering
            await new ResponsesClient({ apiKey: 'test', model: 'gpt-5.7', videoRead: true }).chat({
                messages: [
                    { type: 'event', eventType: 'user', content: 'Check', timestamp: ts },
                    {
                        type: 'assistant', content: null, model: 'gpt-5.6', timestamp: ts,
                        toolCalls: [
                            { id: 'cm', name: RESPONSES_VIDEO_METADATA_TOOL_NAME, arguments: '{"video_id":"v1"}' },
                            { id: 'cr', name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: JSON.stringify({ video_id: 'v1', start_seconds: 2, end_seconds: 6, modalities: ['frames'], frames: { fps: 1 }, compression: null }) },
                        ],
                    },
                    { type: 'tool', toolCallId: 'cm', content: 'missing', isError: true, timestamp: ts },
                    { type: 'tool', toolCallId: 'cr', content: '[Media unavailable]', timestamp: ts },
                ],
            });
            expect(bodies[2]!.input).toEqual([
                { type: 'message', role: 'user', content: 'Check' },
                { type: 'video_metadata_call', call_id: 'cm', execution: 'client', video_id: 'v1', status: 'completed' },
                { type: 'video_read_call', call_id: 'cr', execution: 'client', video_id: 'v1', start_seconds: 2, end_seconds: 6, modalities: ['frames'], frames: { fps: 1 }, status: 'completed' },
                { type: 'video_metadata_call_output', call_id: 'cm', execution: 'client', output: 'missing' },
                { type: 'video_read_call_output', call_id: 'cr', execution: 'client', status: 'completed', output: '[Media unavailable]' },
            ]);
            expect(bodies[2]!.input[2]).not.toHaveProperty('compression');
        });

        it('safely strips video_*_call pairs (and orphaned reasoning) for videoRead: false, Anthropic, Gemini, and OpenAI Chat', async () => {
            const rs = { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'Inspect' }] };
            const metaItem = { id: 'vmc_1', type: 'video_metadata_call', call_id: 'c_meta', execution: 'client', video_id: 'vid_1', status: 'completed' };
            const history: OutboundAgentMessage[] = [
                { type: 'event', eventType: 'user', content: 'Analyze', timestamp: ts },
                { type: 'assistant', content: null, model: 'gpt-5.6', reasoning: 'Inspect', timestamp: ts, toolCalls: [{ id: 'c_meta', name: RESPONSES_VIDEO_METADATA_TOOL_NAME, arguments: '{"video_id":"vid_1"}' }], reasoningDetails: [rs, metaItem] },
                { type: 'tool', toolCallId: 'c_meta', content: '{"duration_seconds":10}', timestamp: ts },
                {
                    type: 'assistant', content: 'Checking', model: 'gpt-5.6', timestamp: ts,
                    toolCalls: [
                        { id: 'c_echo', name: 'echo', arguments: '{"text":"ping"}' },
                        { id: 'c_vr', name: RESPONSES_VIDEO_READ_TOOL_NAME, arguments: '{"video_id":"vid_1","start_seconds":0,"end_seconds":5}' },
                    ],
                },
                { type: 'tool', toolCallId: 'c_echo', content: 'pong', timestamp: ts },
                { type: 'tool', toolCallId: 'c_vr', content: '', timestamp: ts, resolvedMedia: [{ type: 'audio', url: 'data:audio/wav;base64,YmFy', startSeconds: 0 }] },
                { type: 'assistant', content: 'Cat.', model: 'gpt-5.6', timestamp: ts },
                { type: 'event', eventType: 'user', content: 'Summary?', timestamp: ts },
            ];

            // 1. ResponsesClient (videoRead: false, same model -> no orphaned reasoning)
            let body: Record<string, any> = {};
            const mockJson = (resp: object) => vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
                body = JSON.parse(init.body as string);
                return Response.json(resp);
            }));
            mockJson({ id: 'r', status: 'completed', output: [] });
            await new ResponsesClient({ apiKey: 'test', model: 'gpt-5.6', videoRead: false }).chat({ messages: history });
            expect(body.input).toEqual([
                { type: 'message', role: 'user', content: 'Analyze' },
                { type: 'message', role: 'assistant', content: 'Checking' },
                { type: 'function_call', call_id: 'c_echo', name: 'echo', arguments: '{"text":"ping"}', status: 'completed' },
                { type: 'function_call_output', call_id: 'c_echo', output: 'pong' },
                { type: 'message', role: 'assistant', content: 'Cat.' },
                { type: 'message', role: 'user', content: 'Summary?' },
            ]);

            // 2. Anthropic (skipped audio does not throw)
            mockJson({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} });
            await new AnthropicClient({ apiKey: 'test', baseURL: 'https://a.example', model: 'claude-opus-4-7' }).chat({ messages: history });
            expect(body.messages).toEqual([
                { role: 'user', content: [{ type: 'text', text: 'Analyze' }] },
                { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'c_echo', name: 'echo', input: { text: 'ping' } }] },
                { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c_echo', content: 'pong', cache_control: { type: 'ephemeral' } }] },
                { role: 'assistant', content: [{ type: 'text', text: 'Cat.' }] },
                { role: 'user', content: [{ type: 'text', text: 'Summary?' }] },
            ]);

            // 3. Gemini
            mockJson({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
            await new GeminiClient({ apiKey: 'test', baseURL: 'https://g.example/v1beta', model: 'gemini-2.5-pro' }).chat({ messages: history });
            expect(body.contents).toEqual([
                { role: 'user', parts: [{ text: 'Analyze' }] },
                { role: 'model', parts: [{ text: 'Checking' }, { functionCall: { id: 'c_echo', name: 'echo', args: { text: 'ping' } } }] },
                { role: 'user', parts: [{ functionResponse: { id: 'c_echo', name: 'echo', response: { content: 'pong' } } }] },
                { role: 'model', parts: [{ text: 'Cat.' }] },
                { role: 'user', parts: [{ text: 'Summary?' }] },
            ]);

            // 4. OpenAI Chat (also verifies same-model non-empty reasoning is stripped)
            expect(new OpenAIAdapter('chat').fromStorage(history, '', 'gpt-5.6')).toEqual([
                { role: 'user', content: 'Analyze' },
                { role: 'assistant', content: 'Checking', tool_calls: [{ id: 'c_echo', type: 'function', function: { name: 'echo', arguments: '{"text":"ping"}' } }] },
                { role: 'tool', tool_call_id: 'c_echo', content: 'pong' },
                { role: 'assistant', content: 'Cat.' },
                { role: 'user', content: 'Summary?' },
            ]);
        });
    });
});
