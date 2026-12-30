import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentMessage, AssistantMessage } from '../../types.js';
import { createConsumer } from '../consumer.js';
import { createAgentHost, type AgentHost, type AgentHostConfig, type ExternalTurnConfig, type HostTurnContext } from '../index.js';
import { COL_SESSIONS, triggerChannel } from '../schema.js';
import { INTERNAL_TIMINGS } from '../types.js';
import { createMemoryDocStore, createMemoryPubSub, createMockLogger } from './fixtures.js';

const sid = 'external-session';
const settled: AssistantMessage = { type: 'assistant', content: 'done', timestamp: new Date(0) };
const input = { sessionId: sid, content: 'steer', userId: 'u', userName: 'User' };

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

function setup(run: ExternalTurnConfig['run'], config: Pick<AgentHostConfig, 'onEvent' | 'onTurnReleased'> = {}) {
    const docStore = createMemoryDocStore();
    const pubSub = createMemoryPubSub();
    const logger = createMockLogger();
    docStore.seed(COL_SESSIONS, { _id: sid, pendingInputs: [], messages: [settled], group: 'allowed' });
    const resolveAgentConfig = vi.fn((): ExternalTurnConfig => ({ mode: 'external', run }));
    return { docStore, pubSub, logger, resolveAgentConfig, ...config };
}

describe('host external turns', () => {
    const hosts: AgentHost[] = [];
    async function startHost(config: AgentHostConfig) {
        const host = createAgentHost(config);
        hosts.push(host);
        await host.start();
        return host;
    }
    afterEach(async () => {
        await Promise.all(hosts.splice(0).map(host => host.stop()));
        vi.useRealTimers();
    });

    it('publishes without writing to the DB, and forces a settled turn only when its filter matches', async () => {
        const ready = deferred<HostTurnContext>();
        const release = deferred<void>();
        const config = setup(async ctx => { ready.resolve(ctx); }, { onTurnReleased: () => release.resolve() });
        const { docStore, pubSub, logger } = config;
        const updateOne = vi.spyOn(docStore, 'updateOne');
        const noSubscriber = createAgentHost(config);
        await noSubscriber.trigger(sid);
        expect(updateOne).not.toHaveBeenCalled();
        expect(pubSub.published).toEqual([{
            channel: triggerChannel(INTERNAL_TIMINGS.channelPrefix, sid),
            payload: JSON.stringify({ ephemeral: true, force: true }),
        }]);

        const host = await startHost(config);
        await host.trigger(sid, { sessionFilter: { group: 'blocked' } });
        await vi.waitFor(() => expect(logger.records.some(record =>
            (record.args[0] as { reason?: string })?.reason === 'cas-lost')).toBe(true));
        expect(config.resolveAgentConfig).not.toHaveBeenCalled();
        await host.trigger(sid, { sessionFilter: { group: 'allowed' } });
        const ctx = await ready.promise;
        await release.promise;
        expect(config.resolveAgentConfig).toHaveBeenCalledExactlyOnceWith(sid);
        expect(ctx).toMatchObject({ sessionId: sid, turnId: expect.any(String), holder: expect.stringMatching(/^consumer-/) });
        const lockWrite = updateOne.mock.calls.find(([, , update]) => (update.$set as { activeRun?: { turnId?: string } })?.activeRun?.turnId === ctx.turnId);
        expect(lockWrite?.[2]).toMatchObject({ $set: { activeRun: { holder: ctx.holder, turnId: ctx.turnId } } });
        expect(ctx.signal).toBeInstanceOf(AbortSignal);
        expect(ctx.signal.aborted).toBe(false);
        expect(ctx.isDraining()).toBe(false);
        await expect(ctx.store.loadAll()).resolves.toEqual([settled]);
        await expect(ctx.store.hasNew()).resolves.toBe(false);
        expect(Object.keys(docStore.inspect(COL_SESSIONS, sid)!).filter(key => key.startsWith('runtimeWake'))).toEqual([]);
        expect(updateOne.mock.calls.every(([, , update]) => !JSON.stringify(update).includes('runtimeWake'))).toBe(true);
    });

    it('still forces execution if orphan repair leaves a settled history', async () => {
        const loaded = deferred<AgentMessage[]>();
        const config = setup(async ctx => loaded.resolve(await ctx.store.loadAll()));
        config.docStore.seed(COL_SESSIONS, { _id: sid, pendingInputs: [], messages: [settled, {
            ...settled, toolCalls: [{ id: 'orphan', name: 'orphan', arguments: '{}' }],
        }] });
        const host = await startHost(config);
        await host.trigger(sid);
        await expect(loaded.promise).resolves.toEqual([settled]);
    });

    it('notifies the current listener immediately for injectMessage, local wakeUp and trigger', async () => {
        const ready = deferred<HostTurnContext>();
        const finish = deferred<void>();
        const superseded = vi.fn();
        const listener = vi.fn();
        const config = setup(async ctx => {
            const removeOld = ctx.onInputAvailable(superseded);
            const remove = ctx.onInputAvailable(listener);
            removeOld();
            ready.resolve(ctx);
            await finish.promise;
            remove();
            remove();
            await ctx.store.persist([settled]);
        });
        const host = await startHost(config);
        try {
            await host.trigger(sid);
            const ctx = await ready.promise;
            await host.injectMessage(input);
            expect(listener).toHaveBeenCalledTimes(1);
            await expect(host.wakeUp(sid)).resolves.toBe(true);
            expect(listener).toHaveBeenCalledTimes(2);
            await host.trigger(sid);
            expect(listener).toHaveBeenCalledTimes(3);
            expect(superseded).not.toHaveBeenCalled();
            expect(config.resolveAgentConfig).toHaveBeenCalledTimes(1);
            const batches = await Promise.all([ctx.store.fetchNew(), ctx.store.fetchNew()]);
            expect(batches.flat()).toEqual([expect.objectContaining({ content: input.content })]);
            expect(config.docStore.inspect(COL_SESSIONS, sid)).toMatchObject({
                pendingInputs: [], messages: [settled, expect.objectContaining({ content: input.content })],
            });
        }
        finally { finish.resolve(); }
    });

    it.each(['trigger', 'remote wakeUp', 'both'] as const)('coalesces %s during run and follows up after release', async kind => {
        const running = deferred<void>();
        const finishRun = deferred<void>();
        const followerReleased = deferred<void>();
        const turns: string[] = [];
        const released: string[] = [];
        let releasedBeforeFollowUp: string[] | undefined;
        const listener = vi.fn();
        const config = setup(async ctx => {
            turns.push(ctx.turnId);
            if (turns.length === 1) {
                ctx.onInputAvailable(listener);
                if (kind !== 'trigger')
                    await ctx.store.persist([{ type: 'event', eventType: 'message', content: 'unfinished', timestamp: new Date() }]);
                running.resolve();
                await finishRun.promise;
            }
            else {
                releasedBeforeFollowUp = [...released];
                await ctx.store.persist([settled]);
            }
        }, {
            onTurnReleased({ turnId }) {
                released.push(turnId);
                if (released.length === 2)
                    followerReleased.resolve();
            },
        });
        const host = await startHost(config);
        try {
            await host.trigger(sid);
            await running.promise;
            if (kind !== 'remote wakeUp') {
                await host.trigger(sid, { sessionFilter: { group: 'blocked' } });
                await host.trigger(sid, { sessionFilter: { group: 'allowed' } });
            }
            if (kind !== 'trigger') {
                const peer = createAgentHost(config);
                await expect(peer.wakeUp(sid)).resolves.toBe(true);
            }
            expect(turns).toHaveLength(1);
            expect(released).toEqual([]);
            expect(config.docStore.inspect(COL_SESSIONS, sid)).toHaveProperty('activeRun.turnId', turns[0]);
            expect(listener).toHaveBeenCalledTimes(kind === 'both' ? 3 : kind === 'trigger' ? 2 : 1);
        }
        finally { finishRun.resolve(); }
        await followerReleased.promise;
        expect(new Set(turns).size).toBe(2);
        expect(releasedBeforeFollowUp).toEqual([turns[0]]);
        expect(released).toEqual(turns);
        expect(config.docStore.inspect(COL_SESSIONS, sid)).not.toHaveProperty('activeRun');
        expect(config.docStore.inspect(COL_SESSIONS, sid)).not.toHaveProperty('runtimeWakeRequestId');
    });

    it('assigns event IDs, broadcasts, replays, calls onEvent and clears replay rows on release', async () => {
        const finish = deferred<void>();
        const release = deferred<void>();
        const events: AgentEvent[] = [];
        const onEvent = vi.fn();
        const config = setup(async ctx => {
            const common = { sessionId: ctx.sessionId, turnId: ctx.turnId, timestamp: Date.now() };
            events.push({ ...common, type: 'turn_start' }, { ...common, type: 'text_delta', delta: 'hello' });
            for (const event of events)
                ctx.emit(event);
            await finish.promise;
        }, { onEvent, onTurnReleased: () => release.resolve() });
        const host = await startHost(config);
        const broadcast = vi.fn();
        const unsub = await host.subscribeBroadcast(sid, broadcast);
        try {
            await host.trigger(sid);
            await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2));
            const replay = await host.replayEvents(sid, 0);
            expect(replay.map(row => JSON.parse(row))).toEqual(events.map((event, i) => ({ ...event, _eventId: i + 1 })));
            expect(broadcast.mock.calls).toEqual(replay.map(row => [row]));
            expect(onEvent.mock.calls).toEqual(events.map(event => [{ sessionId: sid, turnId: event.turnId, event }]));
            await expect(host.getCurrentSeq(sid)).resolves.toBe(2);
        }
        finally {
            finish.resolve();
            await unsub();
        }
        await release.promise;
        await expect(host.replayEvents(sid, 0)).resolves.toEqual([]);
    });

    it('heartbeat keeps the turn alive beyond both stall windows without emitting', async () => {
        vi.useFakeTimers();
        const ready = deferred<HostTurnContext>();
        const finish = deferred<void>();
        const config = setup(async ctx => { ready.resolve(ctx); await finish.promise; });
        const consumer = createConsumer({ config, consumerId: 'heartbeat-holder', timings: {
            ...INTERNAL_TIMINGS, lockRenewMs: 5, preTurnStallMs: 9, inTurnStallMs: 15,
        } });
        const turn = consumer.processSession(sid, { force: true });
        try {
            const ctx = await ready.promise;
            for (let i = 0; i < 4; i++) {
                ctx.heartbeat();
                await vi.advanceTimersByTimeAsync(10);
                expect(ctx.signal.aborted).toBe(false);
            }
            expect(config.pubSub.published).toEqual([]);
            await vi.advanceTimersByTimeAsync(10);
            expect(ctx.signal.aborted).toBe(true);
        }
        finally { finish.resolve(); await turn; }
    });

    it('aborts on lock loss without marking the host as draining or taking the new holder’s input', async () => {
        vi.useFakeTimers();
        const ready = deferred<HostTurnContext>();
        const finish = deferred<void>();
        const config = setup(async ctx => { ready.resolve(ctx); await finish.promise; });
        const consumer = createConsumer({ config, consumerId: 'original', timings: { ...INTERNAL_TIMINGS, lockRenewMs: 5 } });
        const turn = consumer.processSession(sid, { force: true });
        try {
            const ctx = await ready.promise;
            await config.docStore.updateOne(COL_SESSIONS, { _id: sid }, { $set: { 'activeRun.holder': 'replacement' } });
            await vi.advanceTimersByTimeAsync(5);
            expect(ctx.signal.aborted).toBe(true);
            expect(ctx.isDraining()).toBe(false);
            const read = vi.spyOn(config.docStore, 'findOne');
            await expect(ctx.store.fetchNew()).resolves.toEqual([]);
            expect(read).not.toHaveBeenCalled();
            expect(config.docStore.inspect(COL_SESSIONS, sid)).toHaveProperty('activeRun.holder', 'replacement');
        }
        finally { finish.resolve(); await turn; }
    });

    it('exposes draining and aborts a turn at the host stop deadline, publishing a handoff', async () => {
        vi.useFakeTimers();
        const ready = deferred<HostTurnContext>();
        const aborted = deferred<void>();
        const released = deferred<void>();
        const config = setup(async ctx => {
            ctx.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
            ready.resolve(ctx);
            await aborted.promise;
        }, { onTurnReleased: () => released.resolve() });
        const host = await startHost(config);
        await host.trigger(sid);
        await vi.advanceTimersByTimeAsync(INTERNAL_TIMINGS.triggerLockJitterMs);
        const ctx = await ready.promise;
        ctx.heartbeat();
        const stopping = host.stop();
        await vi.advanceTimersByTimeAsync(0);
        expect(ctx.isDraining()).toBe(true);
        expect(ctx.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(INTERNAL_TIMINGS.drainTimeoutMs);
        await stopping;
        await released.promise;
        expect(ctx.signal.aborted).toBe(true);
        await expect(ctx.store.fetchNew()).resolves.toEqual([]);
        expect(config.pubSub.published).toContainEqual({ channel: triggerChannel(INTERNAL_TIMINGS.channelPrefix, sid), payload: '' });
    });

    it('releases the lock and removes a listener when the executor throws', async () => {
        const firstListener = vi.fn();
        const run = vi.fn<ExternalTurnConfig['run']>();
        const config = setup(run);
        const consumer = createConsumer({ config, consumerId: 'throws', timings: INTERNAL_TIMINGS });
        run.mockImplementationOnce(async ctx => {
            ctx.onInputAvailable(firstListener);
            throw new Error('executor failure');
        });
        await consumer.processSession(sid, { force: true });
        expect(config.docStore.inspect(COL_SESSIONS, sid)).not.toHaveProperty('activeRun');
        expect(consumer.activeSessionIds).toEqual([]);
        expect(config.logger.records).toContainEqual({ level: 'error', args: [
            expect.objectContaining({ err: new Error('executor failure'), sessionId: sid }),
            'host.consumer · external turn threw',
        ] });
        run.mockImplementationOnce(async () => {
            await consumer.processSession(sid);
        });
        await consumer.processSession(sid, { force: true });
        expect(firstListener).not.toHaveBeenCalled();
        expect(run).toHaveBeenCalledTimes(2);
    });
});
