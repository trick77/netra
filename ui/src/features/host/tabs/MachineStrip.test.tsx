import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { HostDetail } from "../../../lib/api";
import { ABSENT } from "../../../lib/format";
import { MachineStrip } from "./MachineStrip";

const host: HostDetail = {
  id: 7,
  hostname: "kessel",
  location: "Roubaix, France",
  provider: "OVH",
  facility: "RBX2",
  last_seen: "2026-08-10T01:00:00Z",
  cpu_total: 12,
  mem_used: 4_000_000_000,
  mem_total: 8_000_000_000,
  memory_installed: null,
  uptime_s: 86_400,
  net_rx_bytes: 1.5e6,
  net_tx_bytes: 4e5,
  services_total: 397,
  services_failed: 1,
  fingerprint: "fp",
  host_type: "vps",
  agent_version: "0.4.1",
  go_version: "go1.25",
  kernel: "6.8.0-31-generic",
  os_name: "Ubuntu 24.04",
  arch: "amd64",
  cpu_model: "EPYC 7003",
  cores: 4,
  threads: 8,
  memory_total: 8_000_000_000,
  latitude: null,
  longitude: null,
  created_at: "2026-01-01T00:00:00Z",
  capabilities: {},
};

/** The strip of this host, as "name: value" per cell. */
function facts(over: Partial<HostDetail> = {}) {
  render(<MachineStrip host={{ ...host, ...over }} />);
  return screen
    .queryAllByRole("term")
    .map((term) => `${term.textContent}: ${term.nextSibling?.textContent}`);
}

describe("MachineStrip", () => {
  it("states what the machine is and where", () => {
    expect(facts()).toEqual([
      "System: Ubuntu 24.04",
      "Kernel: 6.8.0-31-generic, amd64",
      "Processor: EPYC 7003, 4 cores, 8 threads",
      "Memory: 7.5 GiB",
      "Location: Roubaix, France, OVH, RBX2",
      "Agent: 0.4.1",
    ]);
  });

  // GOOS is a build constant, so an agent that could not read /etc/os-release
  // falls back to it, and the raw value is the compiler's token.
  it("names the operating system rather than printing GOOS", () => {
    expect(facts({ os_name: "linux" })).toContain("System: Linux");
  });

  it("does not title-case its way to Darwin and Freebsd", () => {
    expect(facts({ os_name: "darwin" })).toContain("System: macOS");
  });

  it("states the installed memory, not what the kernel leaves of it", () => {
    expect(
      facts({
        memory_total: 33_260_000_000,
        memory_installed: 32 * 1024 ** 3,
      }),
    ).toContain("Memory: 32 GiB");
  });

  // Decimally this reads "33.3 GB", which is above the capacity the machine
  // actually has.
  it("states the usable memory of a host that does not report the installed", () => {
    expect(facts({ memory_total: 33_260_000_000 })).toContain("Memory: 31 GiB");
  });

  it("omits a fact the host never reported rather than writing a dash", () => {
    const testee = facts({
      kernel: null,
      cpu_model: null,
      location: null,
      provider: null,
      facility: null,
      cores: 1,
      threads: 1,
    });
    expect(testee).toEqual([
      "System: Ubuntu 24.04",
      "Kernel: amd64",
      "Processor: 1 core",
      "Memory: 7.5 GiB",
      "Agent: 0.4.1",
    ]);
    expect(testee.join(" ")).not.toContain(ABSENT);
  });

  it("draws nothing for a host that reported none of them", () => {
    const { container } = render(
      <MachineStrip
        host={{
          ...host,
          os_name: null,
          kernel: null,
          arch: null,
          cpu_model: null,
          cores: null,
          memory_total: null,
          location: null,
          provider: null,
          facility: null,
          agent_version: null,
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
