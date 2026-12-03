import { getEventListeners } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { createDecisionClient, DecisionTimeoutError } from '../decision.js';
import type { ILLMClient } from '../protocol/index.js';
const make = (chat: ILLMClient['chat']): ILLMClient => ({ getModelName: () => 'test-model', getProviderName: () => 'scripted', chat });
describe('structured decisions', () => {
 it('runs over any injected client and returns parsed answers and usage', async () => {
  const chat = vi.fn(async () => ({ content: '{"answers":{"ready":true}}', stopReason: 'end_turn' as const, usage: { promptTokens: 4, completionTokens: 2, usdCost: 0.01 } }));
  const result = await createDecisionClient({ client: make(chat) }).decide({ state: { status: 'ready' }, questions: { ready: { type: 'boolean' } } });
  expect(result).toMatchObject({ model: 'test-model', answers: { ready: true }, usage: { totalTokens: 6, usdCost: 0.01 } });
  expect(chat).toHaveBeenCalledOnce();
 });
 it.each(['not json','[]','{"answers":[]}','{"missing":1}'])('rejects invalid structured output %s', async content => {
  await expect(createDecisionClient({ client: make(async () => ({ content, stopReason: 'end_turn' })) }).decide({ state: {}, questions: {} })).rejects.toThrow();
 });
 it.each([0,-1,Infinity,NaN])('rejects invalid timeout %s', timeoutMs => {
  expect(() => createDecisionClient({ client: make(async () => ({ content: '{}', stopReason: 'end_turn' })), timeoutMs })).toThrow();
 });
 it('times out even a client that ignores the signal', async () => {
  const keepAlive = setInterval(() => {}, 1000);
  try { await expect(createDecisionClient({ client: make(() => new Promise(() => {})), timeoutMs: 5 }).decide({ state: {}, questions: {} })).rejects.toBeInstanceOf(DecisionTimeoutError); }
  finally { clearInterval(keepAlive); }
 });
 it('preserves caller cancellation and detaches from the caller', async () => {
  const abort = new AbortController(); const error = new Error('cancel');
  let signal: AbortSignal | undefined;
  const promise = createDecisionClient({ client: make(request => {
   signal = request.signal;
   return new Promise(() => {});
  }) }).decide({ state: {}, questions: {}, signal: abort.signal });
  abort.abort(error); await expect(promise).rejects.toBe(error);
  expect(signal?.reason).toBe(error);
  expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
 });
 it.each([false, true])('clears its timer and detaches on failure=%s', async failure => {
  vi.useFakeTimers();
  try {
   const source = new AbortController();
   const error = new Error('upstream failed');
   const client = make(async () => {
    if (failure) throw error;
    return { content: '{"answers":{}}', stopReason: 'end_turn' };
   });
   const result = createDecisionClient({ client }).decide({ state: {}, questions: {}, signal: source.signal });
   if (failure) await expect(result).rejects.toBe(error);
   else await expect(result).resolves.toMatchObject({ answers: {} });
   expect(vi.getTimerCount()).toBe(0);
   expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
  }
  finally { vi.useRealTimers(); }
 });
 it('signals a TimeoutError, reports DecisionTimeoutError, and detaches', async () => {
  vi.useFakeTimers();
  try {
   const source = new AbortController();
   let signal: AbortSignal | undefined;
   const client = make(request => { signal = request.signal; return new Promise(() => {}); });
   const result = createDecisionClient({ client, timeoutMs: 15 }).decide({ state: {}, questions: {}, signal: source.signal });
   const rejection = expect(result).rejects.toBeInstanceOf(DecisionTimeoutError);
   await vi.advanceTimersByTimeAsync(15);
   await rejection;
   expect(signal?.reason).toMatchObject({ name: 'TimeoutError', message: 'The operation was aborted due to timeout' });
   expect(source.signal.aborted).toBe(false);
   expect(getEventListeners(source.signal, 'abort')).toHaveLength(0);
   expect(vi.getTimerCount()).toBe(0);
  }
  finally { vi.useRealTimers(); }
 });
});
