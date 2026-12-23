import type { RequestMediaLimits } from './types.js';

export const DEFAULT_MAX_REQUEST_MEDIA_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_MEDIA_ITEM_BYTES = 20 * 1024 * 1024;

const OPENAI_MAX_REQUEST_MEDIA_BYTES = 46 * 1024 * 1024;
const GEMINI_MAX_REQUEST_MEDIA_BYTES = 64 * 1024 * 1024;

export function getDefaultMediaLimitsForProvider(provider: string): RequestMediaLimits {
    switch (provider) {
        case 'responses':
        case 'openai':
        case 'openai-responses':
        case 'openai-completions':
            return {
                maxRequestMediaBytes: OPENAI_MAX_REQUEST_MEDIA_BYTES,
                maxMediaItemBytes: DEFAULT_MAX_MEDIA_ITEM_BYTES,
            };
        case 'gemini':
            return {
                maxRequestMediaBytes: GEMINI_MAX_REQUEST_MEDIA_BYTES,
                maxMediaItemBytes: DEFAULT_MAX_MEDIA_ITEM_BYTES,
            };
        default:
            return {
                maxRequestMediaBytes: DEFAULT_MAX_REQUEST_MEDIA_BYTES,
                maxMediaItemBytes: DEFAULT_MAX_MEDIA_ITEM_BYTES,
            };
    }
}
