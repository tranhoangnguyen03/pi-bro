// Host-agnostic port of Pi's convertToLlm() so core snapshot/overthink helpers do not
// require @earendil-works/pi-coding-agent at runtime.

type TextContent = { type: "text"; text: string };

function asContentBlocks(content: unknown): Array<Record<string, unknown>> {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return content as Array<Record<string, unknown>>;
	return [];
}

function bashExecutionToText(message: Record<string, unknown>): string {
	const command = typeof message.command === "string" ? message.command : "";
	const output = typeof message.output === "string" ? message.output : "";
	const cancelled = message.cancelled === true;
	const exitCode = typeof message.exitCode === "number" ? message.exitCode : undefined;
	const truncated = message.truncated === true;
	const fullOutputPath = typeof message.fullOutputPath === "string" ? message.fullOutputPath : undefined;
	const fullOutputError = typeof message.fullOutputError === "string" ? message.fullOutputError : undefined;

	let text = `Ran \`${command}\`\n`;
	if (output) {
		text += `\`\`\`\n${output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (cancelled) {
		text += "\n\n(command cancelled)";
	} else if (exitCode !== undefined && exitCode !== 0) {
		text += `\n\nCommand exited with code ${exitCode}`;
	}
	if (truncated && fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${fullOutputPath}]`;
	} else if (truncated && fullOutputError) {
		text += `\n\n[Output truncated. Full output could not be saved: ${fullOutputError}]`;
	} else if (truncated) {
		text += "\n\n[Output truncated]";
	}
	return text;
}

export type LlmLikeMessage = {
	role: string;
	content: string | Array<Record<string, unknown>>;
	timestamp?: number;
	[key: string]: unknown;
};

export function convertToLlm<T = LlmLikeMessage>(messages: readonly Record<string, unknown>[]): T[] {
	const out: Record<string, unknown>[] = [];
	for (const m of messages) {
		if (!m || typeof m !== "object") continue;
		const role = m.role;
		switch (role) {
			case "bashExecution": {
				if (m.excludeFromContext) break;
				out.push({
					role: "user",
					content: [{ type: "text", text: bashExecutionToText(m) } satisfies TextContent],
					timestamp: m.timestamp,
				});
				break;
			}
			case "custom": {
				out.push({
					role: "user",
					content: typeof m.content === "string" ? [{ type: "text", text: m.content } satisfies TextContent] : asContentBlocks(m.content),
					timestamp: m.timestamp,
				});
				break;
			}
			case "branchSummary": {
				out.push({
					role: "user",
					content: [
						{
							type: "text",
							text: `The following is a summary of a branch that this conversation came back from:\n\n<summary>\n${String(m.summary ?? "")}</summary>`,
						} satisfies TextContent,
					],
					timestamp: m.timestamp,
				});
				break;
			}
			case "compactionSummary": {
				out.push({
					role: "user",
					content: [
						{
							type: "text",
							text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${String(m.summary ?? "")}\n</summary>`,
						} satisfies TextContent,
					],
					timestamp: m.timestamp,
				});
				break;
			}
			case "system":
			case "user":
			case "assistant":
			case "toolResult": {
				out.push(m);
				break;
			}
			default:
				break;
		}
	}
	return out as T[];
}
