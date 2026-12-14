import { readFile } from "node:fs/promises";
import { availableParallelism, cpus } from "node:os";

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

export function admissionCeiling(r: Resources, running: number, starting = 0) {
  // Reserve two CPUs and 2 GiB on the host, and retain 2 GiB inside the
  // application cgroup for the controller. Budget one CPU and 1 GiB per start.
  const total = Math.min(r.hostTotal / GiB - 2, r.hostCpus - 2, r.cpuLimit, r.memoryLimit / GiB - 2);
  const free = Math.min(r.idleCpus - 2, r.cpuLimit - r.cpuUsed,
    r.hostAvailable / GiB - 2, (r.memoryLimit - r.memoryUsed) / GiB - 2);
  const ceiling = Math.floor(Math.min(total, running + Math.max(0, free - starting)));
  return Number.isFinite(ceiling) ? Math.max(0, ceiling) : 0;
}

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

async function counters() {
  const [stat, cpu] = await Promise.all([read("/proc/stat"), group("cpu.stat")]);
  const times = stat.split("\n")[0]!.trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: times[3]!, total: times.reduce((a, b) => a + b, 0),
    usage: field(cpu, "usage_usec"), at: performance.now() };
}
let previous: Awaited<ReturnType<typeof counters>> | undefined;
async function sample() {
  const start = previous ?? await counters();
  if (performance.now() - start.at < 100 || performance.now() - start.at > 5000) {
    previous = await counters();
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  const first = previous ?? start;
  const [last, info] = await Promise.all([counters(), read("/proc/meminfo")]);
  previous = last;
  const hostCpus = cpus().length;
  return {
    hostCpus, idleCpus: hostCpus * (last.idle - first.idle) / (last.total - first.total),
    cpuUsed: (last.usage - first.usage) / (last.at - first.at) / 1000,
    ...await controllerResources(info),
  };
}

// Coalesce bursts. The first claim pins the absolute ceiling for this sample.
// Subsequent claims cannot spend the same available memory again.
export function capacitySampler(measure: () => Promise<Resources>) {
  let cached: Promise<(running: number, starting?: number) => boolean> | undefined;
  let expires = 0;
  return () => {
    if (!cached || performance.now() >= expires) {
      expires = Infinity;
      cached = measure().then(resources => {
        let ceiling: number | undefined;
        return (running: number, starting = 0) => running < (ceiling ??= admissionCeiling(resources, running, starting));
      }).finally(() => { expires = performance.now() + 1000; });
    }
    return cached;
  };
}
export const sampleAdmission = capacitySampler(sample);
