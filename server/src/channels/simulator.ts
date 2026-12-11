import { randomUUID } from 'node:crypto';
import type { ChannelAdapter } from './index.ts';

/**
 * A pretend phone network, so the whole product works without a Meta account.
 * It follows the same rules as the real channel, including the 24-hour window.
 * Status callbacks are wired in at startup to avoid a circular import.
 */
let onStatus: (externalId: string, status: 'delivered' | 'read') => void = () => {};
export const setSimulatorStatusHandler = (fn: typeof onStatus) => { onStatus = fn; };

export let simulatorDelays = { delivered: 700, read: 2200 };
export const setSimulatorDelays = (d: typeof simulatorDelays) => { simulatorDelays = d; };

/** The "break it" menu: the next send on a channel fails the way Meta would fail it. */
const breakNext = new Map<number, number>();
export const breakSimulator = (channelId: number, code: number) => { breakNext.set(channelId, code); };

export const simulator: ChannelAdapter = {
  async uploadHeader(_channel, file) { return `sim_media_${file.name}`; },
  async send(channel) {
    const code = breakNext.get(channel.id);
    if (code !== undefined) {
      breakNext.delete(channel.id);
      throw Object.assign(new Error(`Simulated Meta error ${code}`), { code, status: 400 });
    }
    const externalId = `sim_${randomUUID()}`;
    setTimeout(() => onStatus(externalId, 'delivered'), simulatorDelays.delivered).unref();
    setTimeout(() => onStatus(externalId, 'read'), simulatorDelays.read).unref();
    return { externalId };
  },
};
