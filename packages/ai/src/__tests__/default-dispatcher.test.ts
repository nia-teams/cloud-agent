import { afterEach, expect, it, vi } from 'vitest';
import { Agent } from 'undici';
import { OpenAIClient } from '../clients/openai.js';
import { ResponsesClient } from '../clients/responses.js';
import { GeminiClient } from '../clients/gemini.js';
import { getDefaultHttpDispatcher } from '../proxy-dispatcher.js';
import * as proxyDispatchers from '../proxy-dispatcher.js';
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const cases = [
    { Client: OpenAIClient, response: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] } },
    { Client: ResponsesClient, response: { status: 'completed', output: [] } },
    { Client: GeminiClient, response: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } },
];
it.each(cases)('$Client.name shares the default dispatcher without closing it', async ({ Client, response }) => {
    const dispatcher = getDefaultHttpDispatcher();
    const close = vi.spyOn(dispatcher, 'close');
    const destroy = vi.spyOn(dispatcher, 'destroy');
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const client = new Client({ apiKey: 'test', model: 'test', baseURL: 'https://api.example/v1' });
    await client.chat({ messages: [] });
    expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dispatcher }));
    await client.close();
    expect(close).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    await client.chat({ messages: [] });
});
it.each(cases)('$Client.name leaves a caller-owned dispatcher open', async ({ Client }) => {
    const dispatcher = new Agent();
    const close = vi.spyOn(dispatcher, 'close');
    try {
        const client = new Client({ apiKey: 'test', model: 'test', dispatcher });
        await client.close();
        expect(close).not.toHaveBeenCalled();
    }
    finally { await dispatcher.destroy(); }
});
it.each([OpenAIClient, ResponsesClient])('%s closes only its owned proxy', async (Client) => {
    const owned = new Agent();
    const caller = new Agent();
    const create = vi.spyOn(proxyDispatchers, 'createProxyDispatcher').mockReturnValue(owned);
    const closeOwned = vi.spyOn(owned, 'close');
    const closeCaller = vi.spyOn(caller, 'close');
    try {
        const client = new Client({ apiKey: 'test', model: 'test', httpProxy: 'http://proxy.example:8080' });
        expect(create).toHaveBeenCalledExactlyOnceWith('http://proxy.example:8080');
        await client.close();
        expect(closeOwned).toHaveBeenCalledWith();
        expect(owned.closed).toBe(true);
        create.mockClear();
        const explicit = new Client({ apiKey: 'test', model: 'test', httpProxy: 'http://proxy.example:8080', dispatcher: caller });
        expect(create).not.toHaveBeenCalled();
        await explicit.close();
        expect(closeCaller).not.toHaveBeenCalled();
    }
    finally { await Promise.all([owned.destroy(), caller.destroy()]); }
});
