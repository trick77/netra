// The machine: what it is, where it is, whose it is. One strip at the head of
// the System tab, the facts every chart under it is read against.
import type { HostDetail } from "../../../lib/api";
import { binaryBytes } from "../../../lib/format";
import { osLabel, statedMemory } from "../../../lib/host";

interface Fact {
  name: string;
  value: string;
  /** Never more than a few characters: it keeps its line while the longer
   * facts give way. */
  short?: boolean;
}

/**
 * A fact the agent never reported is simply not written: a dash is a
 * placeholder for a value that should be there, and a VPS that never reported
 * a cpu_model is not missing anything.
 */
function machineOf(host: HostDetail): Fact[] {
  const cores =
    host.cores === null
      ? null
      : host.threads !== null && host.threads !== host.cores
        ? `${host.cores} cores, ${host.threads} threads`
        : `${host.cores} ${host.cores === 1 ? "core" : "cores"}`;
  const memory = statedMemory(host.memory_installed, host.memory_total);
  const join = (...parts: (string | null | undefined)[]) =>
    parts.filter((part) => typeof part === "string" && part !== "").join(", ");
  return [
    {
      name: "System",
      value: join(host.os_name === null ? null : osLabel(host.os_name)),
    },
    { name: "Kernel", value: join(host.kernel, host.arch) },
    { name: "Processor", value: join(host.cpu_model, cores) },
    {
      name: "Memory",
      value: join(memory === null ? null : binaryBytes(memory)),
      short: true,
    },
    {
      name: "Location",
      value: join(host.location, host.provider, host.facility),
    },
    { name: "Agent", value: join(host.agent_version), short: true },
  ].filter((fact) => fact.value !== "");
}

export function MachineStrip({ host }: { host: HostDetail }) {
  const facts = machineOf(host);
  if (facts.length === 0) return null;
  return (
    <section className="machine" aria-label="Machine">
      <dl>
        {facts.map((fact) => (
          <div key={fact.name} className={fact.short ? "short" : undefined}>
            <dt>{fact.name}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
