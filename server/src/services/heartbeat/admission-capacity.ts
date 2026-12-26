import { readFile } from "node:fs/promises";
import { availableParallelism, cpus } from "node:os";

import { adaptiveAdmissionPolicy, type AdaptiveAdmissionPolicy } from "../../config.js";

export { adaptiveAdmissionEnabled } from "../../config.js";

const GiB = 1024 ** 3;
export interface Resources {
  hostCpus: number;
  idleCpus: number;
  cpuLimit: number;
  cpuUsed: number;
  hostAvailable: number;
  hostTotal: number;
  memoryLimit: number;
  memoryUsed: number;
}

// A missing metric is NaN and holds every start.
const whole = (ceiling: number) => Number.isFinite(ceiling) ? Math.max(0, Math.floor(ceiling)) : 0;
const fits = (running: number, starting: number, free: number) => running + Math.max(0, free - starting);

/**
 * Runs that fit in memory, whatever the processor load. Memory is a hard bound:
 * keep 2 GiB on the host and 2 GiB inside the application cgroup for the
 * controller, and budget 1 GiB per start.
 */
export function memoryCeiling(r: Resources, running: number, starting = 0) {
  // Processor telemetry comes from the same sample. Without it the sample is not
  // trusted. An unlimited container has a cpuLimit of Infinity, which is a value.
  if ([r.idleCpus, r.cpuUsed, r.hostCpus, r.cpuLimit].some(Number.isNaN)) return 0;
  const memoryTotal = Math.min(r.hostTotal, r.memoryLimit) / GiB - 2;
  const memoryFree = Math.min(r.hostAvailable, r.memoryLimit - r.memoryUsed) / GiB - 2;
  return whole(Math.min(memoryTotal, fits(running, starting, memoryFree)));
}

export function admissionCeiling(r: Resources, running: number, starting = 0,
  policy: AdaptiveAdmissionPolicy = adaptiveAdmissionPolicy()) {
  // Processor load is a soft bound. Runs mostly wait on a provider, so load
  // from other work on the host may slow starts but must not stop them all.
  const cpuTotal = policy.maxRunning ?? Math.min(r.hostCpus - policy.cpuReserve, r.cpuLimit);
  const cpuFree = Math.min(r.idleCpus - policy.cpuReserve, r.cpuLimit - r.cpuUsed);
  return whole(Math.min(memoryCeiling(r, running, starting), cpuTotal,
    Math.max(policy.minRunning, fits(running, starting, cpuFree))));
}

/**
 * Whether one more run fits. `fastLaneRunning` is set only for a run of a
 * fast-lane agent: the number of such runs already active on this instance.
 */
export type AdmissionCheck = (running: number, starting?: number, fastLaneRunning?: number) => boolean;

const read = (file: string) => readFile(file, "utf8");
const group = (file: string) => read("/sys/fs/cgroup/" + file);
async function groupLimit(file: string, readGroup: typeof group) {
  try { return await readGroup(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Root cgroups have no parent quota. Do not infer unlimited capacity
    // when the controller itself or its accounting files are missing.
    await readGroup("cgroup.controllers");
    return file === "cpu.max" ? "max 100000" : "max";
  }
}
function field(text: string, name: string) {
  const value = Number(text.match(new RegExp("^" + name + "\\s+(\\d+)", "m"))?.[1]);
  if (!Number.isFinite(value)) throw Error("Missing capacity metric " + name);
  return value;
}
function limit(raw: string) {
  return raw.trim() === "max" ? Infinity : Number(raw);
}

export async function controllerResources(info: string, readGroup = group) {
  const [cpu, mem] = await Promise.all([groupLimit("cpu.max", readGroup), groupLimit("memory.max", readGroup)]);
  const [quota, period] = cpu.trim().split(/\s+/);
  const cpuLimit = Math.min(availableParallelism(), limit(quota!) / Number(period));
  const hostTotal = field(info, "MemTotal:") * 1024;
  const hostAvailable = field(info, "MemAvailable:") * 1024;
  const memoryLimit = limit(mem);
  // The root cgroup has no memory.current. Host availability is authoritative
  // whenever this cgroup has no memory ceiling.
  if (memoryLimit === Infinity) {
    return { cpuLimit, hostTotal, hostAvailable, memoryLimit, memoryUsed: hostTotal - hostAvailable };
  }
  const [current, stats] = await Promise.all([readGroup("memory.current"), readGroup("memory.stat")]);
  return { cpuLimit, hostTotal, hostAvailable, memoryLimit,
    memoryUsed: Math.max(0, Number(current) - field(stats, "inactive_file")) };
}

export interface CpuCounters { idle: number; total: number; usage: number; at: number }
async function counters(): Promise<CpuCounters> {
  const [stat, cpu] = await Promise.all([read("/proc/stat"), group("cpu.stat")]);
  const times = stat.split("\n")[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: times[3]!, total: times.reduce((a, b) => a + b, 0),
    usage: field(cpu, "usage_usec"), at: performance.now() };
}

const CPU_WINDOW_MS = 15_000;
const CPU_MIN_SPAN_MS = 100;
/** Averages processor use over up to 15 seconds, so one busy moment does not decide. */
export function cpuUsageWindow(measure: () => Promise<CpuCounters>, clock = () => performance.now(),
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  let history: CpuCounters[] = [];
  return async () => {
    history = history.filter(entry => clock() - entry.at <= CPU_WINDOW_MS);
    if (!history.length || clock() - history[0]!.at < CPU_MIN_SPAN_MS) {
      if (!history.length) history = [await measure()];
      await wait(CPU_MIN_SPAN_MS + 25);
    }
    const first = history[0]!;
    const last = await measure();
    history.push(last);
    return { idleShare: (last.idle - first.idle) / (last.total - first.total),
      cpuUsed: (last.usage - first.usage) / (last.at - first.at) / 1000 };
  };
}
const cpuUsage = cpuUsageWindow(counters);
async function sample() {
  const [{ idleShare, cpuUsed }, info] = await Promise.all([cpuUsage(), read("/proc/meminfo")]);
  const hostCpus = cpus().length;
  return { hostCpus, idleCpus: hostCpus * idleShare, cpuUsed, ...await controllerResources(info) };
}

// Coalesce bursts. The first claim pins the absolute ceiling for this sample.
// Subsequent claims cannot spend the same available memory again.
export function capacitySampler(measure: () => Promise<Resources>) {
  let cached: Promise<AdmissionCheck> | undefined;
  let expires = 0;
  return () => {
    if (!cached || performance.now() >= expires) {
      expires = Infinity;
      cached = measure().then(resources => {
        let ceiling: number | undefined, memory: number | undefined;
        return (running: number, starting = 0, fastLaneRunning?: number) => {
          // Both limits are pinned by the first claim, whichever lane it is in.
          ceiling ??= admissionCeiling(resources, running, starting);
          memory ??= memoryCeiling(resources, running, starting);
          return running < ceiling || (fastLaneRunning !== undefined
            && fastLaneRunning < adaptiveAdmissionPolicy().fastLaneSlots && running < memory);
        };
      }).finally(() => { expires = performance.now() + 1000; });
    }
    return cached;
  };
}
export const sampleAdmission = capacitySampler(sample);
