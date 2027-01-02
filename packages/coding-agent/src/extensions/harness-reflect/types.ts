/** Shared types for Harness² cross-session Experience Reflection on Pi's 8 harness surfaces. */

export type HarnessComponent =
	| "c1_prompt"
	| "c2_rules"
	| "c3_memory"
	| "c4_tool_guidance"
	| "c5_subagent"
	| "c6_skill"
	| "c7_script"
	| "c8_plugin";

export const HARNESS_COMPONENTS: readonly HarnessComponent[] = [
	"c1_prompt",
	"c2_rules",
	"c3_memory",
	"c4_tool_guidance",
	"c5_subagent",
	"c6_skill",
	"c7_script",
	"c8_plugin",
];

export interface HarnessProposal {
	id: string;
	component: HarnessComponent;
	targetRel: string;
	summary: string;
	triggerLine?: string;
	contentDelta: string;
	confidence: number;
	rationale?: string;
	basedOnUserCorrection?: boolean;
}

export interface FrictionPoint {
	type: "tool_error_loop" | "repetitive_retries" | "context_spill" | "user_correction";
	toolName?: string;
	description: string;
	frequency: number;
	sampleErrors: string[];
}

export interface LedgerFileSnapshot {
	relPath: string;
	existed: boolean;
	content?: string;
}

export interface LedgerEntry {
	id: string;
	cwd?: string;
	timestamp: number;
	component: HarnessComponent;
	targetRel: string;
	summary: string;
	action: "CREATE" | "UPDATE";
	previousFiles: LedgerFileSnapshot[];
	status: "APPLIED" | "REVERTED";
	revertedAt?: number;
	appliedContent: string;
	confidence: number;
}

export interface LedgerFile {
	version: 1;
	entries: LedgerEntry[];
}

export interface DiagnosticLesson {
	cue: string;
	lesson: string;
	evidence: string;
	confidence: number;
}

export type TimelineItem =
	| { type: "user_message"; content: string; timestamp?: number }
	| {
			type: "assistant_thought";
			content: string;
			timestamp?: number;
	  }
	| {
			type: "tool_call";
			toolName: string;
			toolCallId: string;
			input: Record<string, unknown>;
			timestamp?: number;
	  }
	| {
			type: "tool_result";
			toolName: string;
			toolCallId: string;
			content: string;
			isError: boolean;
			durationMs?: number;
			timestamp?: number;
	  };

export interface ToolExecutionRecord {
	toolName: string;
	input: Record<string, unknown>;
	outputPreview: string;
	isError: boolean;
	durationMs?: number;
	timestamp: number;
}

export interface ApplyResult {
	success: boolean;
	unchanged?: boolean;
	error?: string;
	ledgerEntry?: LedgerEntry;
	previousFiles?: LedgerFileSnapshot[];
}
