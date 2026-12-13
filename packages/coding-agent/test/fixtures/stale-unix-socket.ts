import { execFileSync } from "node:child_process";

/** Leave a real, unanswered Unix socket file, as a killed test host would. */
export function leaveStaleSocket(path: string): void {
	execFileSync("python3", ["-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", path]);
}
