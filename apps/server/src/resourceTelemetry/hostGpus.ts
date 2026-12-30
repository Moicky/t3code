import type { HostGpuSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MIB = 1024 * 1024;

const numberOf = (field: string | undefined) =>
  field !== undefined && /^\d+$/.test(field) ? Number(field) : null;

const share = (percent: number | null) => (percent === null ? null : Math.min(1, percent / 100));

/** Parses `name, utilization.gpu, memory.used, memory.total` rows; `[N/A]` marks a missing value. */
export function parseNvidiaSmi(output: string): ReadonlyArray<HostGpuSnapshot> {
  return output.split(/\r?\n/).flatMap((line) => {
    const [name, utilization, used, total] = line.split(",").map((field) => field.trim());
    if (!name || total === undefined) return [];
    const usedMiB = numberOf(used);
    const totalMiB = numberOf(total);
    return [
      {
        name,
        utilization: share(numberOf(utilization)),
        ...(usedMiB === null || totalMiB === null
          ? {}
          : { memoryUsedBytes: usedMiB * MIB, memoryTotalBytes: totalMiB * MIB }),
      },
    ];
  });
}

/** Parses `ioreg -c IOAccelerator`. Apple GPUs share the machine's memory, so none is reported. */
export function parseIoregGpus(output: string): ReadonlyArray<HostGpuSnapshot> {
  return output.split(/^\+-o /m).flatMap((entry) => {
    const name = /"model" = <?"([^"]+)"/.exec(entry)?.[1]?.trim();
    const utilization = numberOf(/"Device Utilization %"=(\d+)/.exec(entry)?.[1]);
    return name && utilization !== null ? [{ name, utilization: share(utilization) }] : [];
  });
}

// ponytail: NVIDIA only on Windows and Linux; AMD and Intel cards need their own reader.
export const readHostGpus = Effect.fn("resourceTelemetry.readHostGpus")(
  function* () {
    const platform = yield* HostProcess.Platform;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run = (command: string, args: ReadonlyArray<string>) =>
      spawner.string(ChildProcess.make(command, args, { stdin: "ignore", stderr: "ignore" }));
    if (platform === "darwin") {
      return parseIoregGpus(
        yield* run("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]),
      );
    }
    const nvidiaSmi =
      platform === "win32"
        ? windowsSystem32Path(yield* HostProcess.Environment, "nvidia-smi.exe")
        : "nvidia-smi";
    // Machines without the driver never start a process.
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(platform === "win32" ? nvidiaSmi : "/proc/driver/nvidia/version"))) {
      return [];
    }
    return parseNvidiaSmi(
      yield* run(nvidiaSmi, [
        "--query-gpu=name,utilization.gpu,memory.used,memory.total",
        "--format=csv,noheader,nounits",
      ]),
    );
  },
  Effect.timeout("2 seconds"),
  Effect.orElseSucceed((): ReadonlyArray<HostGpuSnapshot> => []),
);
