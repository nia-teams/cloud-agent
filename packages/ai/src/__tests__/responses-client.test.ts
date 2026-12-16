import { getEventListeners } from 'node:events';
import { canonicalFixture } from './fixtures/canonical.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResponsesClient } from '../clients/responses.js';
import { MalformedToolArgumentsError, OpenAICompatibleHttpError, OpenAIStreamProtocolError, UpstreamStreamError, } from '../clients/openai.js';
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

    describe('video_read (execution: client)', () => {
        it('appends client video_read tool only when videoRead handler is configured', async () => {
            const bodies: Array<Record<string, unknown>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(init.body as string));
                return Response.json({ id: 'resp_vr_tool', status: 'completed', output: [] });
            }));
            const messages = canonicalFixture([{ role: 'user', content: 'hi' }]);
            const tools = [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }];

            await new ResponsesClient({ apiKey: 'test', model: 'gpt-5.6' }).chat({ messages, tools });
            expect(bodies[0]!.tools).toEqual([
                { type: 'function', name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} }, strict: false },
            ]);

            await new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.6',
                webSearch: true,
                videoRead: {
                    getMetadata: async () => ({ duration_seconds: 10, width: 1280, height: 720, source_fps: 30, has_audio: true }),
                    readVideo: async () => ({}),
                },
            }).chat({ messages, tools });
            expect(bodies[1]!.tools).toEqual([
                { type: 'function', name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} }, strict: false },
                { type: 'web_search' },
                { type: 'video_read', execution: 'client' },
            ]);
        });

        it.each([false, true])('runs transparent multi-round video_metadata_call + video_read_call loop, accumulates usage, and isolates reasoningDetails (stream=%s)', async (stream) => {
            const requests: Array<Record<string, any>> = [];
            const round1Reasoning = { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_1', summary: [{ type: 'summary_text', text: 'Inspecting metadata' }] };
            const metaCall = { id: 'vmc_1', type: 'video_metadata_call', call_id: 'call_meta_1', execution: 'client', video_id: 'vid_42', status: 'completed' };
            const round2Reasoning = { id: 'rs_2', type: 'reasoning', encrypted_content: 'enc_2', summary: [{ type: 'summary_text', text: 'Reading segments' }] };
            const readCallA = {
                id: 'vrc_1', type: 'video_read_call', call_id: 'call_read_1', execution: 'client',
                video_id: 'vid_42', start_seconds: 0, end_seconds: 5, modalities: ['frames', 'audio'],
                frames: { fps: 1, max_frames: 5 }, compression: 0.05, status: 'completed',
            };
            const readCallB = {
                id: 'vrc_2', type: 'video_read_call', call_id: 'call_read_2', execution: 'client',
                video_id: 'vid_42', start_seconds: 5, end_seconds: 10, modalities: ['frames'],
                frames: { fps: 1 }, compression: 0.05, status: 'completed',
            };
            const finalReasoning = { id: 'rs_3', type: 'reasoning', encrypted_content: 'enc_3', summary: [{ type: 'summary_text', text: 'Ready to answer' }] };
            const finalMessage = { id: 'msg_3', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'The video shows a cat.' }] };

            const responses = [
                {
                    id: 'resp_vr_1',
                    status: 'completed',
                    output: [round1Reasoning, metaCall],
                    usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 }, output_tokens_details: { reasoning_tokens: 8 } },
                },
                {
                    id: 'resp_vr_2',
                    status: 'completed',
                    output: [round2Reasoning, readCallA, readCallB],
                    usage: { input_tokens: 200, output_tokens: 30, input_tokens_details: { cached_tokens: 80, cache_write_tokens: 15 }, output_tokens_details: { reasoning_tokens: 12 } },
                },
                {
                    id: 'resp_vr_3',
                    status: 'completed',
                    output: [finalReasoning, finalMessage],
                    usage: { input_tokens: 500, output_tokens: 40, input_tokens_details: { cached_tokens: 180 }, output_tokens_details: { reasoning_tokens: 15 } },
                },
            ];

            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                const idx = requests.length;
                requests.push(JSON.parse(init.body as string));
                const resp = responses[idx]!;
                if (!stream)
                    return Response.json(resp);
                const events: Array<{ data: unknown }> = resp.output.map((item, output_index) => ({
                    data: { type: 'response.output_item.done', output_index, item },
                }));
                if (idx === 2) {
                    events.push({ data: { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'The video shows a cat.' } });
                }
                events.push({ data: { type: 'response.completed', response: resp } });
                return sseResponse(events);
            }));

            const ac = new AbortController();
            const getMetadata = vi.fn(async (videoId: string, signal?: AbortSignal) => {
                expect(videoId).toBe('vid_42');
                expect(signal).toBe(ac.signal);
                return { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true };
            });
            const readVideo = vi.fn(async (params: any, signal?: AbortSignal) => {
                expect(signal).toBe(ac.signal);
                if (params.start_seconds === 0) {
                    return {
                        frames: [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,Zm9v' }],
                        audio: { start_seconds: 0, audio_url: 'data:audio/wav;base64,YmFy' },
                    };
                }
                return { frames: [{ timestamp_seconds: 5, image_url: 'data:image/jpeg;base64,YmF6' }] };
            });

            const deltas: Array<{ type: string; content: string }> = [];
            const client = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.6',
                videoRead: { getMetadata, readVideo },
            });
            const result = await client.chat({
                messages: [{
                    type: 'event',
                    eventType: 'user',
                    content: 'What happens in this video?',
                    timestamp: new Date(0),
                    resolvedMedia: [{ type: 'video', mediaId: 'vid_42', mimeType: 'video/mp4', url: '' }],
                }],
                signal: ac.signal,
                ...(stream ? { onStreamDelta: (d) => deltas.push({ type: d.type, content: d.content }) } : {}),
            });

            expect(requests).toHaveLength(3);
            expect(getMetadata).toHaveBeenCalledTimes(1);
            expect(readVideo).toHaveBeenCalledTimes(2);
            expect(readVideo).toHaveBeenNthCalledWith(1, {
                video_id: 'vid_42',
                start_seconds: 0,
                end_seconds: 5,
                modalities: ['frames', 'audio'],
                frames: { fps: 1, max_frames: 5 },
                compression: 0.05,
            }, ac.signal);

            // Round 2 input carries round 1 output + video_metadata_call_output (no status, uses source_fps)
            expect(requests[1]!.input.slice(-2)).toEqual([
                metaCall,
                {
                    type: 'video_metadata_call_output',
                    call_id: 'call_meta_1',
                    execution: 'client',
                    output: { duration_seconds: 12, width: 1920, height: 1080, source_fps: 30, has_audio: true },
                },
            ]);
            expect(requests[1]!.input.at(-1)).not.toHaveProperty('status');

            // Round 3 input carries round 2 outputs + parallel video_read_call_output (status: 'completed')
            expect(requests[2]!.input.slice(-2)).toEqual([
                {
                    type: 'video_read_call_output',
                    call_id: 'call_read_1',
                    execution: 'client',
                    status: 'completed',
                    output: {
                        frames: [{ timestamp_seconds: 0, image_url: 'data:image/jpeg;base64,Zm9v' }],
                        audio: { start_seconds: 0, audio_url: 'data:audio/wav;base64,YmFy' },
                    },
                },
                {
                    type: 'video_read_call_output',
                    call_id: 'call_read_2',
                    execution: 'client',
                    status: 'completed',
                    output: {
                        frames: [{ timestamp_seconds: 5, image_url: 'data:image/jpeg;base64,YmF6' }],
                    },
                },
            ]);

            expect(result.content).toBe('The video shows a cat.');
            expect(result.stopReason).toBe('end_turn');
            expect(result.usage).toEqual({
                promptTokens: 800,
                contextTokens: 500,
                completionTokens: 90,
                cachedTokens: 270,
                cacheCreationTokens: 20,
                reasoningTokens: 35,
            });
            // reasoningDetails contains ONLY the last round's replayable items, never video_*_call
            expect(result.reasoningDetails).toEqual([finalReasoning, finalMessage]);
            if (stream) {
                expect(deltas.filter(d => d.type === 'text')).toEqual([{ type: 'text', content: 'The video shows a cat.' }]);
            }
        });

        it('throws when maxRoundTrips is exceeded', async () => {
            let callIndex = 0;
            vi.stubGlobal('fetch', vi.fn(async () => {
                callIndex++;
                return Response.json({
                    id: `r_${callIndex}`,
                    status: 'completed',
                    output: [{
                        id: `vrc_${callIndex}`,
                        type: 'video_read_call',
                        call_id: `call_${callIndex}`,
                        execution: 'client',
                        video_id: 'vid_1',
                        start_seconds: callIndex,
                        end_seconds: callIndex + 1,
                    }],
                });
            }));

            const readVideo = vi.fn(async () => ({ frames: [{ timestamp_seconds: 1, image_url: 'data:image/jpeg;base64,AA==' }] }));
            const client = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.6',
                videoRead: {
                    getMetadata: async () => ({ duration_seconds: 10, width: 640, height: 360, source_fps: 24, has_audio: false }),
                    readVideo,
                    maxRoundTrips: 1,
                },
            });
            await expect(client.chat({ messages: canonicalFixture([{ role: 'user', content: 'Analyze' }]) }))
                .rejects.toThrow('ResponsesClient exceeded maximum video_read round trips (1)');
            expect(readVideo).toHaveBeenCalledTimes(1);
            expect(callIndex).toBe(2);
        });

        it('returns readVideo non-abort error as string output, propagates getMetadata errors, and rethrows on abort', async () => {
            const requests: Array<Record<string, any>> = [];
            vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
                requests.push(JSON.parse(init.body as string));
                if (requests.length === 1) {
                    return Response.json({
                        id: 'r1',
                        status: 'completed',
                        output: [{ type: 'video_read_call', call_id: 'call_r1', execution: 'client', video_id: 'vid_1', start_seconds: 0, end_seconds: 5 }],
                    });
                }
                return Response.json({
                    id: 'r2',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Segment unavailable.' }] }],
                });
            }));

            const client = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.6',
                videoRead: {
                    getMetadata: async () => { throw new Error('video not found'); },
                    readVideo: async () => { throw new Error('segment decode failed'); },
                },
            });
            const res = await client.chat({ messages: canonicalFixture([{ role: 'user', content: 'Check video' }]) });
            expect(res.content).toBe('Segment unavailable.');
            expect(requests[1]!.input.at(-1)).toEqual({
                type: 'video_read_call_output',
                call_id: 'call_r1',
                execution: 'client',
                status: 'completed',
                output: 'segment decode failed',
            });

            const metaFetch = vi.fn(async () => Response.json({
                id: 'r_meta_err',
                status: 'completed',
                output: [{ type: 'video_metadata_call', call_id: 'call_m1', execution: 'client', video_id: 'missing_vid' }],
            }));
            vi.stubGlobal('fetch', metaFetch);
            await expect(client.chat({ messages: canonicalFixture([{ role: 'user', content: 'Check' }]) }))
                .rejects.toThrow('video not found');
            expect(metaFetch).toHaveBeenCalledTimes(1);

            const ac = new AbortController();
            const abortFetch = vi.fn(async () => Response.json({
                id: 'r_abort',
                status: 'completed',
                output: [{ type: 'video_read_call', call_id: 'call_r2', execution: 'client', video_id: 'vid_1', start_seconds: 0, end_seconds: 5 }],
            }));
            vi.stubGlobal('fetch', abortFetch);
            const abortClient = new ResponsesClient({
                apiKey: 'test',
                model: 'gpt-5.6',
                videoRead: {
                    getMetadata: async () => ({ duration_seconds: 10, width: 640, height: 360, source_fps: 24, has_audio: false }),
                    readVideo: async () => {
                        ac.abort(new Error('cancelled'));
                        throw ac.signal.reason;
                    },
                },
            });
            await expect(abortClient.chat({ messages: canonicalFixture([{ role: 'user', content: 'Check' }]), signal: ac.signal }))
                .rejects.toThrow('cancelled');
            expect(abortFetch).toHaveBeenCalledTimes(1);
        });
    });
});
