import type { ResolvedMediaPart } from '../protocol/types.js';

export function parseMediaUrl(url: string): { type: 'url'; url: string } | { type: 'base64'; media_type: string; data: string } {
    if (/^https:\/\//i.test(url) && URL.canParse(url))
        return { type: 'url', url };
    const dataUri = /^data:([^;,]+)(?:;[^;,]+)*;base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url);
    if (!dataUri || !dataUri[2].length || dataUri[2].length % 4 !== 0)
        throw new Error('Resolved media requires an HTTPS URL or a base64 data URI');
    return { type: 'base64', media_type: dataUri[1], data: dataUri[2] };
}

export type ResponsesAudioFormat = 'mp3' | 'wav' | 'ogg' | 'm4a' | 'webm' | 'flac' | 'aac';

function audioFormat(mimeType: string): ResponsesAudioFormat | undefined {
    switch (mimeType.split(';', 1)[0].trim().toLowerCase()) {
        case 'audio/mpeg':
        case 'audio/mp3':
            return 'mp3';
        case 'audio/wav':
        case 'audio/wave':
        case 'audio/x-wav':
        case 'audio/vnd.wave':
            return 'wav';
        case 'audio/ogg': return 'ogg';
        case 'audio/mp4':
        case 'audio/x-m4a':
        case 'audio/m4a':
            return 'm4a';
        case 'audio/webm': return 'webm';
        case 'audio/flac': return 'flac';
        case 'audio/aac': return 'aac';
    }
}

export function responsesAudioFormat(mimeType: string): ResponsesAudioFormat {
    const format = audioFormat(mimeType);
    if (!format)
        throw new Error('Responses native input audio requires MP3, WAV, OGG, M4A, WebM, FLAC, or AAC');
    return format;
}

export function chatCompletionsAudioFormat(mimeType: string): 'mp3' | 'wav' {
    const format = audioFormat(mimeType);
    if (format !== 'mp3' && format !== 'wav')
        throw new Error('Native input audio requires MP3 or WAV');
    return format;
}

export function unsupportedMedia(protocol: string, type: ResolvedMediaPart['type']): Error {
    return new Error(`${protocol} does not support ${type} media in tool results`);
}
