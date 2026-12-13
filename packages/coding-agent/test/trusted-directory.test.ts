/**
 * RS6-A item 3: the shared host's directory is validated BEFORE anything is created, chmod'ed or removed. A custom path is never created;
 * it must exist, be canonical, be ours with mode 0700, and sit under ancestors that are real directories owned by us or root and not
 * group/world-writable (a sticky world-writable ancestor such as /tmp is the one allowed exception).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertTrustedDirectory, prepareHostDirectory } from "../src/core/trusted-directory.ts";
import { startPilotHost } from "../src/modes/shared-host/pilot-host.ts";

describe("trusted host directory", () => {
	// a base whose ancestors are root-owned: the pi scratch directory of this desktop (/mnt/ssd/scratch) is owned by nobody, which this check refuses
	let base: string;
	beforeEach(() => {
		base = mkdtempSync(join(process.env.XDG_RUNTIME_DIR ?? "/dev/shm", "rs6-trusted-dir-"));
		chmodSync(base, 0o700);
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));
	const mode = (path: string) => statSync(path).mode & 0o777;

	it("accepts an existing canonical 0700 directory of ours and changes nothing", () => {
		const dir = join(base, "host");
		mkdirSync(dir, { mode: 0o700 });
		expect(prepareHostDirectory(dir, undefined, "pi-shared-host")).toBe(dir);
		expect(readdirSync(dir)).toEqual([]);
	});

	it("refuses a custom directory that does not exist, and creates nothing (no recursive create)", () => {
		const missing = join(base, "a", "b", "host");
		expect(() => prepareHostDirectory(missing, undefined, "pi-shared-host")).toThrow("not usable");
		expect(existsSync(join(base, "a"))).toBe(false);
	});

	it("refuses a symlink as the directory, and a link in an ancestor, leaving the target untouched", () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o755 });
		chmodSync(real, 0o755);
		symlinkSync(real, join(base, "link"));
		expect(() => prepareHostDirectory(join(base, "link"), undefined, "pi-shared-host")).toThrow();
		mkdirSync(join(real, "host"), { mode: 0o700 });
		expect(() => prepareHostDirectory(join(base, "link", "host"), undefined, "pi-shared-host")).toThrow("link");
		expect(mode(real)).toBe(0o755); // not chmod'ed
		expect(mode(join(real, "host"))).toBe(0o700);
	});

	it("refuses a group-writable or world-writable ancestor, and a directory that is not 0700 (and does not chmod it)", () => {
		const parent = join(base, "open");
		mkdirSync(parent, { mode: 0o700 });
		const dir = join(parent, "host");
		mkdirSync(dir, { mode: 0o700 });
		chmodSync(parent, 0o770);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o702);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(parent, 0o700);
		chmodSync(dir, 0o755);
		expect(() => prepareHostDirectory(dir, undefined, "pi-shared-host")).toThrow("not mode 0700");
		expect(mode(dir)).toBe(0o755); // the old code chmod'ed it to 0700; now it is refused as found
	});

	it("refuses a directory or ancestor owned by someone else", () => {
		expect(() => assertTrustedDirectory("/usr", "shared host directory")).toThrow("not owned by the host user");
		expect(() => assertTrustedDirectory("/proc/1/../1", "shared host directory")).toThrow("normalized");
	});

	it("refuses a path that is not absolute and normalized", () => {
		expect(() => prepareHostDirectory("relative/host", undefined, "pi-shared-host")).toThrow("absolute");
		expect(() => prepareHostDirectory(`${base}/x/../host`, undefined, "pi-shared-host")).toThrow("normalized");
	});

	it("creates the DEFAULT directory only under a trusted runtime dir, non-recursively, mode 0700", () => {
		const runtime = join(base, "run");
		mkdirSync(runtime, { mode: 0o700 });
		const dir = prepareHostDirectory(undefined, runtime, "pi-shared-host");
		expect(dir).toBe(join(runtime, "pi-shared-host"));
		expect(mode(dir)).toBe(0o700);
		expect(prepareHostDirectory(undefined, runtime, "pi-shared-host")).toBe(dir); // second start: validated, not recreated
		expect(() => prepareHostDirectory(undefined, join(base, "missing", "run"), "pi-shared-host")).toThrow(
			"not usable",
		);
		expect(existsSync(join(base, "missing"))).toBe(false);
		chmodSync(runtime, 0o777);
		expect(() => prepareHostDirectory(undefined, runtime, "pi-shared-host")).toThrow("group- or world-writable");
		chmodSync(runtime, 0o700);
		rmSync(dir, { recursive: true });
		chmodSync(runtime, 0o775);
		expect(() => prepareHostDirectory(undefined, runtime, "pi-shared-host")).toThrow();
		expect(existsSync(dir)).toBe(false); // nothing was created under the refused runtime dir
	});

	it("startPilotHost fails closed before it creates, chmods or removes anything", async () => {
		const real = join(base, "real");
		mkdirSync(real, { mode: 0o755 });
		chmodSync(real, 0o755);
		symlinkSync(real, join(base, "link"));
		const resolveSeatBinding = () => {
			throw new Error("not reached");
		};
		await expect(startPilotHost({ socketDir: join(base, "link"), resolveSeatBinding } as never)).rejects.toThrow();
		await expect(startPilotHost({ socketDir: join(base, "absent"), resolveSeatBinding } as never)).rejects.toThrow(
			"not usable",
		);
		expect(existsSync(join(base, "absent"))).toBe(false);
		expect(mode(real)).toBe(0o755);
		expect(readdirSync(real)).toEqual([]);
	});
});
