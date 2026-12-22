/** Every tool this server knows. Order is the order of tools/list. */
import type { ToolDef } from "./tool.js";
import { authTools } from "./tools/auth_status.js";
import { execTools } from "./tools/exec.js";
import { fileTools } from "./tools/files.js";
import { gitTools } from "./tools/git.js";
import { networkTools } from "./tools/network.js";
import { previewTools } from "./tools/previews.js";
import { sandboxTools } from "./tools/sandboxes.js";
import { snapshotTools } from "./tools/snapshots.js";
import { sshTools } from "./tools/ssh.js";
import { templateTools } from "./tools/templates.js";
import { volumeTools } from "./tools/volumes.js";
import { workspaceTools } from "./tools/workspace.js";

export const TOOLS: readonly ToolDef[] = [
	...sandboxTools,
	...execTools,
	...fileTools,
	...previewTools,
	...snapshotTools,
	...workspaceTools,
	...gitTools,
	...volumeTools,
	...templateTools,
	...networkTools,
	...sshTools,
	...authTools,
];
