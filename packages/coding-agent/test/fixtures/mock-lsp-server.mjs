#!/usr/bin/env node
/**
 * A tiny language server for the LSP extension tests: real LSP 3.17 framing over stdio, no network,
 * no dependencies. Diagnostics come from markers in the file text, so a test decides what the
 * server reports by writing the file:
 *
 *   ERROR: boom   -> severity 1    WARN: slow -> severity 2    HINT: tidy -> severity 4
 *
 * Flags:
 *   --pull            advertise `diagnosticProvider` and answer `textDocument/diagnostic` instead of pushing
 *   --config-request   ask `workspace/configuration` before answering `initialize` (deadlocks a client that never answers)
 *   --probe            after `initialized`, send `client/registerCapability` and an unsupported request,
 *                      and report both answers from the `mock/probe` request
 *   --location-link    answer `textDocument/definition` with LocationLink[] instead of Location[]
 *   --ignore-exit      ignore the `exit` notification, so the client has to kill the process
 *   --split-writes     write every response one byte at a time
 */

import { basename } from "node:path";

const flags = new Set(process.argv.slice(2));
const documents = new Map();
const probeAnswers = [];
const pendingProbeRequests = [];
let configurationAnswer;
let nextRequestId = 1;
const pendingClientRequests = new Map();

function write(message) {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
	if (!flags.has("--split-writes")) {
		process.stdout.write(frame);
		return;
	}
	for (const byte of frame) process.stdout.write(Buffer.from([byte]));
}

function respond(id, result) {
	write({ jsonrpc: "2.0", id, result });
}

function notify(method, params) {
	write({ jsonrpc: "2.0", method, params });
}

function askClient(method, params, onAnswer) {
	const id = nextRequestId++;
	pendingClientRequests.set(id, onAnswer);
	write({ jsonrpc: "2.0", id, method, params });
}

function diagnosticsFor(text) {
	const diagnostics = [];
	const lines = text.split("\n");
	for (let line = 0; line < lines.length; line++) {
		const match = /(ERROR|WARN|HINT):\s*(.*)$/.exec(lines[line]);
		if (!match) continue;
		const severity = match[1] === "ERROR" ? 1 : match[1] === "WARN" ? 2 : 4;
		const character = match.index;
		diagnostics.push({
			range: { start: { line, character }, end: { line, character: lines[line].length } },
			severity,
			code: `MOCK${severity}`,
			source: "mock",
			message: match[2].trim(),
		});
	}
	return diagnostics;
}

function publish(uri) {
	if (flags.has("--pull")) return;
	notify("textDocument/publishDiagnostics", { uri, diagnostics: diagnosticsFor(documents.get(uri) ?? "") });
}

function capabilities() {
	return {
		textDocumentSync: { openClose: true, change: 1, save: true },
		hoverProvider: true,
		definitionProvider: true,
		...(flags.has("--pull")
			? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } }
			: {}),
	};
}

function handleInitialize(id) {
	if (!flags.has("--config-request")) {
		respond(id, { capabilities: capabilities() });
		return;
	}
	// A real server blocks here until the client answers; an unanswered request hangs the handshake.
	askClient("workspace/configuration", { items: [{ section: "mock" }, { section: "other" }] }, (answer) => {
		configurationAnswer = answer.result ?? null;
		respond(id, { capabilities: capabilities() });
	});
}

function startProbes() {
	if (!flags.has("--probe")) return;
	askClient("client/registerCapability", { registrations: [] }, (answer) => {
		probeAnswers.push(`client/registerCapability:${JSON.stringify(answer.result ?? null)}`);
		flushProbeRequests();
	});
	askClient("mock/unsupported", {}, (answer) => {
		probeAnswers.push(`mock/unsupported:${answer.error ? answer.error.code : "none"}`);
		flushProbeRequests();
	});
}

function flushProbeRequests() {
	if (probeAnswers.length < 2) return;
	while (pendingProbeRequests.length > 0) respond(pendingProbeRequests.shift(), { answers: [...probeAnswers].sort() });
}

function handleRequest(id, method, params) {
	switch (method) {
		case "initialize":
			return handleInitialize(id);
		case "shutdown":
			return respond(id, null);
		case "textDocument/hover": {
			const { line, character } = params.position;
			const where = `${line}:${character} in ${basename(params.textDocument.uri)}`;
			return respond(id, { contents: { kind: "markdown", value: `mock hover ${where}` } });
		}
		case "textDocument/definition":
			return respond(id, definitionResult(params));
		case "textDocument/diagnostic":
			return respond(id, { kind: "full", items: diagnosticsFor(documents.get(params.textDocument.uri) ?? "") });
		case "mock/probe":
			pendingProbeRequests.push(id);
			return flushProbeRequests();
		case "mock/configuration":
			return respond(id, { answer: configurationAnswer ?? null });
		case "mock/crash":
			return process.exit(3);
		case "mock/never":
			// Never answered, so the client's own timeout has to end the request.
			return undefined;
		default:
			return write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
	}
}

function definitionResult(params) {
	const uri = params.textDocument.uri;
	const range = { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } };
	if (!flags.has("--location-link")) return [{ uri, range }];
	return [
		{
			targetUri: uri,
			targetRange: { start: { line: 3, character: 0 }, end: { line: 6, character: 0 } },
			targetSelectionRange: range,
		},
	];
}

function handleNotification(method, params) {
	switch (method) {
		case "initialized":
			return startProbes();
		case "textDocument/didOpen":
			documents.set(params.textDocument.uri, params.textDocument.text);
			return publish(params.textDocument.uri);
		case "textDocument/didChange":
			documents.set(params.textDocument.uri, params.contentChanges[params.contentChanges.length - 1].text);
			return publish(params.textDocument.uri);
		case "textDocument/didSave":
			return undefined;
		case "textDocument/didClose":
			documents.delete(params.textDocument.uri);
			return undefined;
		case "exit":
			if (flags.has("--ignore-exit")) return undefined;
			return process.exit(0);
		default:
			return undefined;
	}
}

function dispatch(message) {
	if (message.method === undefined) {
		const answer = pendingClientRequests.get(message.id);
		if (!answer) return;
		pendingClientRequests.delete(message.id);
		answer(message);
		return;
	}
	if (message.id === undefined || message.id === null) handleNotification(message.method, message.params);
	else handleRequest(message.id, message.method, message.params);
}

let buffer = Buffer.alloc(0);
let bodyLength;

process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		if (bodyLength === undefined) {
			const headerEnd = buffer.indexOf("\r\n\r\n", 0, "ascii");
			if (headerEnd === -1) return;
			const header = buffer.subarray(0, headerEnd).toString("ascii");
			const match = /content-length:\s*(\d+)/i.exec(header);
			if (!match) throw new Error(`mock server got a frame without Content-Length: ${header}`);
			bodyLength = Number.parseInt(match[1], 10);
			buffer = buffer.subarray(headerEnd + 4);
		}
		if (buffer.length < bodyLength) return;
		const body = buffer.subarray(0, bodyLength).toString("utf8");
		buffer = buffer.subarray(bodyLength);
		bodyLength = undefined;
		dispatch(JSON.parse(body));
	}
});

process.stdin.on("end", () => process.exit(0));
