import { setTimeout as delay } from "node:timers/promises";

export type BrokerClock = { now(): number; sleep(ms: number): Promise<void> };
export const systemBrokerClock: BrokerClock = { now: () => Date.now(), sleep: ms => delay(ms) };
