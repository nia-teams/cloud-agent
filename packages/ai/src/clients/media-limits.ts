import { getDefaultMediaLimitsForProvider, type RequestMediaLimits } from '../protocol/index.js';

function assertPositiveSafeInteger(value: number, fieldName: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${fieldName} must be a positive safe integer`);
    }
    return value;
}

function assertPositiveFiniteNumber(value: number, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new RangeError(`${fieldName} must be a positive finite number`);
    }
    return value;
}

export function resolveClientMediaLimits(
    provider: string,
    overrides?: Partial<RequestMediaLimits>,
): RequestMediaLimits {
    const defaults = getDefaultMediaLimitsForProvider(provider);
    const maxRequestAudioDurationSeconds = overrides?.maxRequestAudioDurationSeconds !== undefined
        ? assertPositiveFiniteNumber(overrides.maxRequestAudioDurationSeconds, 'maxRequestAudioDurationSeconds')
        : defaults.maxRequestAudioDurationSeconds;
    return {
        maxRequestMediaBytes: overrides?.maxRequestMediaBytes !== undefined
            ? assertPositiveSafeInteger(overrides.maxRequestMediaBytes, 'maxRequestMediaBytes')
            : defaults.maxRequestMediaBytes,
        maxMediaItemBytes: overrides?.maxMediaItemBytes !== undefined
            ? assertPositiveSafeInteger(overrides.maxMediaItemBytes, 'maxMediaItemBytes')
            : defaults.maxMediaItemBytes,
        ...(maxRequestAudioDurationSeconds !== undefined ? { maxRequestAudioDurationSeconds } : {}),
    };
}
