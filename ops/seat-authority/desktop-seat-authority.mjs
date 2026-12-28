// Trusted desktop owner preload, ported from #59. This module never issues a relay grant.
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const textFields = ["id", "sessionFile", "provider", "model", "thinking", "api", "privacy"];
const fields = [...textFields, "issuedAt", "expiresAt"];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const maxRecordBytes = 16_384;

function owned(stat, mode) {
	return stat.uid === process.geteuid?.() && (stat.mode & 0o7777) === mode;
}

function checkDirectory(dir) {
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || !owned(stat, 0o700) || realpathSync(dir) !== dir) {
		throw new Error("Assignment directory must be canonical, owner-owned and mode 0700");
	}
}

function assignmentDirectory(env) {
	const dir = env.PI_SEAT_ASSIGNMENT_DIR;
	if (!dir || !isAbsolute(dir)) throw new Error("Set PI_SEAT_ASSIGNMENT_DIR to an absolute assignment directory");
	checkDirectory(dir);
	const sleep = resolve(
		env.PI_SEAT_SLEEP_DIR || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-seat-sleep"),
	);
	const forbidden = [sleep];
	try {
		forbidden.push(realpathSync(sleep));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (
		dir.split(sep).includes("pi-seat-sleep") ||
		forbidden.some((path) => dir === path || dir.startsWith(path + sep))
	) {
		throw new Error("The seat-sleep store is not an assignment directory");
	}
	return dir;
}

function assignmentPrivacy(dir) {
	// Standalone admission uses an unscoped, public-only store. The unit supplies its own instance name.
	if (basename(dirname(dir)) !== "pi-shared-host-assignments") return "public";
	const instance = basename(dir);
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(instance)) return undefined;
	return /-(public|private)-[0-9]+$/.exec(instance)?.[1];
}

function checkSessionFile(file) {
	if (realpathSync(dirname(file)) !== dirname(file)) throw new Error("Session parent must be canonical");
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error("Session file must be a regular file, not a symlink");
}

function parseRecord(value) {
	if (
		!value ||
		Object.keys(value).length !== fields.length ||
		!fields.every((key) => Object.hasOwn(value, key)) ||
		!textFields.every((key) => typeof value[key] === "string" && value[key].trim().length > 0) ||
		!idPattern.test(value.id) ||
		!isAbsolute(value.sessionFile) ||
		normalize(value.sessionFile) !== value.sessionFile ||
		!value.sessionFile.endsWith(".jsonl") ||
		(value.privacy !== "public" && value.privacy !== "private") ||
		!Number.isSafeInteger(value.issuedAt) ||
		!Number.isSafeInteger(value.expiresAt) ||
		value.issuedAt <= 0 ||
		value.expiresAt <= value.issuedAt
	) {
		throw new Error("Invalid awake seat assignment");
	}
	return value;
}

function readOwned(path) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || !owned(stat, 0o600) || stat.size > maxRecordBytes) {
			throw new Error("Invalid assignment file: expected a small owner-owned 0600 regular file");
		}
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function readRecord(dir, name) {
	const assignment = parseRecord(JSON.parse(readOwned(join(dir, name))));
	if (name !== `${assignment.id}.json`) throw new Error("Assignment filename and id disagree");
	return assignment;
}

function findAssignments(dir, sessionFile) {
	checkDirectory(dir);
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => readRecord(dir, name))
		.filter((record) => record.sessionFile === sessionFile);
}

function exists(path) {
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function publish(dir, name, bytes) {
	checkDirectory(dir);
	const temp = join(dir, `.${randomUUID()}.tmp`);
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		// Publish complete bytes without ever replacing an existing record or marker.
		linkSync(temp, join(dir, name));
	} finally {
		unlinkSync(temp);
	}
	const directoryFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		fsyncSync(directoryFd);
	} finally {
		closeSync(directoryFd);
	}
}

function packagedHostEntry(file) {
	const entry = realpathSync(file);
	if (basename(entry) !== "shared-pilot-host.js" || basename(dirname(entry)) !== "dist") {
		throw new Error("Use the package's dist/shared-pilot-host.js");
	}
	return entry;
}

function packageFile(entry, relativePath) {
	const root = dirname(dirname(entry));
	const path = realpathSync(join(dirname(entry), relativePath));
	if (!path.startsWith(root + sep)) throw new Error("Authority dependency is outside the host package");
	return pathToFileURL(path).href;
}

async function loadCatalogCheck(entry) {
	const ai = "../node_modules/@earendil-works/pi-ai/dist";
	const [{ MODELS }, { getSupportedThinkingLevels }, { MODEL_THINKING_LEVELS }] = await Promise.all([
		import(packageFile(entry, `${ai}/models.generated.js`)),
		import(packageFile(entry, `${ai}/models.js`)),
		import(packageFile(entry, `${ai}/providers/model-schema.js`)),
	]);
	return (record) => {
		const provider = Object.hasOwn(MODELS, record.provider) ? MODELS[record.provider] : undefined;
		const model = provider && Object.hasOwn(provider, record.model) ? provider[record.model] : undefined;
		// A catalog miss can be a site model. The host must resolve it and match its API at open.
		return model
			? model.api === record.api && getSupportedThinkingLevels(model).includes(record.thinking)
			: MODEL_THINKING_LEVELS.includes(record.thinking);
	};
}

export async function loadSeatAuthority(hostEntry) {
	const entry = packagedHostEntry(hostEntry);
	const dir = assignmentDirectory(process.env);
	const hostPrivacy = assignmentPrivacy(dir);
	const catalogAllows = await loadCatalogCheck(entry);
	const revokedPath = (id) => join(dir, `${id}.revoked`);

	function active(record) {
		const now = Date.now();
		return (
			record.privacy === hostPrivacy &&
			record.issuedAt <= now &&
			now < record.expiresAt &&
			catalogAllows(record) &&
			!exists(revokedPath(record.id))
		);
	}

	function current(file) {
		try {
			checkSessionFile(file);
			const records = findAssignments(dir, file);
			return records.length === 1 && active(records[0]) ? records[0] : undefined;
		} catch {
			// Unreadable or malformed state is not evidence of current ownership.
			return undefined;
		}
	}

	return {
		resolveSeatBinding({ sessionFile }) {
			const expected = current(sessionFile);
			if (!expected) return undefined;
			const { provider, model, thinking, api } = expected;
			return {
				provider,
				model,
				thinking,
				api,
				authorize(invocation) {
					if (invocation.provider !== provider || invocation.model !== model || invocation.api !== api)
						return false;
					const actual = current(sessionFile);
					return actual !== undefined && fields.every((key) => actual[key] === expected[key]);
				},
			};
		},
		writeAssignment(input) {
			const record = parseRecord(input);
			checkSessionFile(record.sessionFile);
			if (!active(record))
				throw new Error(
					"Assignment is not current, is revoked, has the wrong host class, or disagrees with the package catalog",
				);
			const bytes = `${JSON.stringify(record)}\n`;
			if (Buffer.byteLength(bytes) > maxRecordBytes) throw new Error("Assignment record is too large");
			checkDirectory(dir);
			// Different IDs can name the same path. Serialize writers through readback.
			const lock = join(dir, ".writer.lock");
			const fd = openSync(lock, "wx", 0o600);
			try {
				if (findAssignments(dir, record.sessionFile).length) throw new Error("Session already has an assignment");
				publish(dir, `${record.id}.json`, bytes);
				const persisted = current(record.sessionFile);
				if (!persisted || !fields.every((key) => persisted[key] === record[key])) {
					throw new Error("Assignment was written but verified readback failed");
				}
				return persisted;
			} finally {
				closeSync(fd);
				unlinkSync(lock);
			}
		},
		revokeAssignment(id) {
			if (typeof id !== "string" || !idPattern.test(id)) throw new Error("Invalid assignment id");
			checkDirectory(dir);
			readRecord(dir, `${id}.json`);
			if (!exists(revokedPath(id))) {
				try {
					publish(dir, `${id}.revoked`, "");
				} catch (error) {
					if (error.code !== "EEXIST") throw error;
				}
			}
			if (readOwned(revokedPath(id)) !== "") throw new Error("Revocation marker has invalid content");
			return { id, revoked: true };
		},
	};
}

if (process.argv[1]) {
	const entry = realpathSync(process.argv[1]);
	if (pathToFileURL(entry).href === import.meta.url) {
		const [command, host, id, ...extra] = process.argv.slice(2);
		const usage = "Usage: desktop-seat-authority.mjs write <host-entry> < assignment.json | revoke <host-entry> <id>";
		try {
			if (!host || extra.length || !(command === "write" ? id === undefined : command === "revoke" && id)) {
				throw new Error(usage);
			}
			const authority = await loadSeatAuthority(host);
			const result =
				command === "write"
					? authority.writeAssignment(JSON.parse(readFileSync(0, "utf8")))
					: authority.revokeAssignment(id);
			console.log(JSON.stringify(result));
		} catch (error) {
			console.error(`desktop-seat-authority: ${error.message}`);
			process.exitCode = 1;
		}
	} else if (basename(entry) === "shared-pilot-host.js") {
		const { resolveSeatBinding } = await loadSeatAuthority(entry);
		const { configurePilotHostAuthority } = await import(packageFile(entry, "./modes/shared-host/pilot-host.js"));
		configurePilotHostAuthority(resolveSeatBinding);
	}
}
