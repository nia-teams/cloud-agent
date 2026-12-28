import { describe, expect, it } from 'vitest';
import {
    AnthropicClient,
    DEFAULT_MAX_MEDIA_ITEM_BYTES,
    DEFAULT_MAX_REQUEST_MEDIA_BYTES,
    GeminiClient,
    OpenAIClient,
    ResponsesClient,
    createClient,
    getDefaultMediaLimitsForProvider,
} from '../index.js';
import {
    DEFAULT_MAX_MEDIA_ITEM_BYTES as PROTOCOL_DEFAULT_ITEM_BYTES,
    DEFAULT_MAX_REQUEST_MEDIA_BYTES as PROTOCOL_DEFAULT_REQUEST_BYTES,
    getDefaultMediaLimitsForProvider as protocolGetDefaultMediaLimitsForProvider,
} from '../protocol/index.js';

const MiB = 1024 * 1024;

describe('request media limits', () => {
    it('exports single-source-of-truth constants and provider defaults from protocol and root entries', () => {
        expect(DEFAULT_MAX_REQUEST_MEDIA_BYTES).toBe(20 * MiB);
        expect(DEFAULT_MAX_MEDIA_ITEM_BYTES).toBe(20 * MiB);
        expect(PROTOCOL_DEFAULT_REQUEST_BYTES).toBe(DEFAULT_MAX_REQUEST_MEDIA_BYTES);
        expect(PROTOCOL_DEFAULT_ITEM_BYTES).toBe(DEFAULT_MAX_MEDIA_ITEM_BYTES);
        expect(protocolGetDefaultMediaLimitsForProvider).toBe(getDefaultMediaLimitsForProvider);

        for (const provider of ['responses', 'openai-responses']) {
            expect(getDefaultMediaLimitsForProvider(provider)).toEqual({
                maxRequestMediaBytes: 46 * MiB,
                maxMediaItemBytes: 20 * MiB,
                maxRequestAudioDurationSeconds: 1200,
            });
        }
        for (const provider of ['openai', 'openai-completions']) {
            expect(getDefaultMediaLimitsForProvider(provider)).toEqual({
                maxRequestMediaBytes: 46 * MiB,
                maxMediaItemBytes: 20 * MiB,
            });
        }
        expect(getDefaultMediaLimitsForProvider('gemini')).toEqual({
            maxRequestMediaBytes: 64 * MiB,
            maxMediaItemBytes: 20 * MiB,
        });
        for (const provider of ['anthropic', 'deepseek', 'custom', '']) {
            expect(getDefaultMediaLimitsForProvider(provider)).toEqual({
                maxRequestMediaBytes: 20 * MiB,
                maxMediaItemBytes: 20 * MiB,
            });
        }

        const copy = getDefaultMediaLimitsForProvider('openai');
        copy.maxRequestMediaBytes = 1;
        expect(getDefaultMediaLimitsForProvider('openai').maxRequestMediaBytes).toBe(46 * MiB);
    });

    it.each([
        { protocol: 'anthropic' as const, expected: { maxRequestMediaBytes: 20 * MiB, maxMediaItemBytes: 20 * MiB } },
        { protocol: 'openai-completions' as const, expected: { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB } },
        { protocol: 'openai-responses' as const, expected: { maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB, maxRequestAudioDurationSeconds: 1200 } },
        { protocol: 'gemini' as const, expected: { maxRequestMediaBytes: 64 * MiB, maxMediaItemBytes: 20 * MiB } },
    ])('exposes protocol defaults on $protocol clients via createClient', ({ protocol, expected }) => {
        const client = createClient({ protocol, apiKey: 'test-key', model: 'test-model' });
        const limits = client.getMediaLimits!();
        expect(limits).toEqual(expected);
        limits.maxRequestMediaBytes = 1;
        expect(client.getMediaLimits!().maxRequestMediaBytes).toBe(expected.maxRequestMediaBytes);
    });

    it('keeps protocol defaults even when OpenAIClient or ResponsesClient overrides providerName', () => {
        const openai = new OpenAIClient({ apiKey: 'k', model: 'm', providerName: 'deepseek' });
        const responses = new ResponsesClient({ apiKey: 'k', model: 'm', providerName: 'custom-responses' });
        expect(openai.getMediaLimits()).toEqual({ maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB });
        expect(responses.getMediaLimits()).toEqual({ maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 20 * MiB, maxRequestAudioDurationSeconds: 1200 });
    });

    it('supports explicit maxRequestMediaBytes and maxMediaItemBytes overrides on all clients', () => {
        const anthropic = new AnthropicClient({ apiKey: 'k', model: 'm', maxRequestMediaBytes: 12 * MiB, maxMediaItemBytes: 8 * MiB });
        const openai = new OpenAIClient({ apiKey: 'k', model: 'm', maxRequestMediaBytes: 30 * MiB });
        const responses = new ResponsesClient({ apiKey: 'k', model: 'm', maxMediaItemBytes: 15 * MiB, maxRequestAudioDurationSeconds: 900 });
        const gemini = new GeminiClient({ apiKey: 'k', model: 'm', maxRequestMediaBytes: 50 * MiB, maxMediaItemBytes: 25 * MiB });

        expect(anthropic.getMediaLimits()).toEqual({ maxRequestMediaBytes: 12 * MiB, maxMediaItemBytes: 8 * MiB });
        expect(openai.getMediaLimits()).toEqual({ maxRequestMediaBytes: 30 * MiB, maxMediaItemBytes: 20 * MiB });
        expect(responses.getMediaLimits()).toEqual({ maxRequestMediaBytes: 46 * MiB, maxMediaItemBytes: 15 * MiB, maxRequestAudioDurationSeconds: 900 });
        expect(gemini.getMediaLimits()).toEqual({ maxRequestMediaBytes: 50 * MiB, maxMediaItemBytes: 25 * MiB });
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
        'rejects invalid maxRequestAudioDurationSeconds override %s',
        (invalid) => {
            expect(() => createClient({ protocol: 'openai-responses', apiKey: 'k', model: 'm', maxRequestAudioDurationSeconds: invalid })).toThrow(RangeError);
        },
    );

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
        'rejects invalid media limit override %s',
        (invalid) => {
            expect(() => createClient({ protocol: 'anthropic', apiKey: 'k', model: 'm', maxRequestMediaBytes: invalid })).toThrow(RangeError);
            expect(() => createClient({ protocol: 'openai-completions', apiKey: 'k', model: 'm', maxMediaItemBytes: invalid })).toThrow(RangeError);
            expect(() => createClient({ protocol: 'openai-responses', apiKey: 'k', model: 'm', maxRequestMediaBytes: invalid })).toThrow(RangeError);
            expect(() => createClient({ protocol: 'gemini', apiKey: 'k', model: 'm', maxMediaItemBytes: invalid })).toThrow(RangeError);
        },
    );
});
