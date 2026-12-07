import { isToolCallEventType, type ToolCallEvent } from "@earendil-works/pi-coding-agent";

/** The file an `edit`/`write` tool call targets, or undefined for any other tool. */
export function mutatingTarget(event: ToolCallEvent): string | undefined {
	if (isToolCallEventType("edit", event)) return event.input.path;
	if (isToolCallEventType("write", event)) return event.input.path;
	return undefined;
}
