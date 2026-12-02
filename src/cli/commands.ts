import { projectLifecycleCommands } from "./project-lifecycle.js";
import { adoptCommands } from "./adopt.js";
import {
  attentionBrowseCommands,
  attentionWriteCommands,
} from "./attention.js";
import { assignmentCommands } from "./browse-assignment.js";
import type { BrowseCommand } from "./browse.js";
import { evidenceCommands } from "./browse-evidence.js";
import { executionCommands } from "./browse-execution.js";
import { doctorCommand } from "./doctor.js";
import { logsCommand } from "./logs-follow.js";
import { workspaceCommands } from "./browse-workspace.js";
import { capacityWriteCommands } from "./configure-capacity.js";
import { profileWriteCommands } from "./configure-profile.js";
import { projectWriteCommands } from "./configure-project.js";
import { repositoryWriteCommands } from "./configure-repositories.js";
import { permittedAgentsWriteCommands } from "./configure-permitted-agents.js";
import { deliveryBrowseCommands, deliveryWriteCommands } from "./delivery.js";
import { deliveryConfigureCommands } from "./delivery-configure.js";
import { deliveryPublishCommands } from "./delivery-publish.js";
import { operationCommands } from "./operation.js";
import { recoveryBrowseCommands, recoveryWriteCommands } from "./recovery.js";
import { runtimeBrowseCommands, runtimeWriteCommands } from "./runtime.js";
import { sourceBrowseCommands, sourceWriteCommands } from "./source.js";
import { taskControlCommands } from "./task-control.js";
import { taskWorkspaceCommands } from "./task-workspace.js";
import { taskWriteCommands } from "./task-write.js";
import { scheduleBrowseCommands, scheduleWriteCommands } from "./schedule.js";
import { workspaceDiskUseCommands } from "./workspace-disk-use.js";
import type { WriteCommand } from "./write.js";

/** Read-only browse commands, keyed "area action". */
export const browseCommands = new Map<string, BrowseCommand>([
  ...workspaceCommands,
  ...assignmentCommands,
  ...evidenceCommands,
  ...executionCommands,
  ["logs", logsCommand],
  ["doctor", doctorCommand],
  ...attentionBrowseCommands,
  ...sourceBrowseCommands,
  ...deliveryBrowseCommands,
  ...recoveryBrowseCommands,
  ...runtimeBrowseCommands,
  ...scheduleBrowseCommands,
  ...workspaceDiskUseCommands,
]);

/** Configuration, adoption and receipt commands, keyed "area action". */
export const writeCommands = new Map<string, WriteCommand>([
  ...profileWriteCommands,
  ...projectWriteCommands,
  ...projectLifecycleCommands,
  ...permittedAgentsWriteCommands,
  ...repositoryWriteCommands,
  ...capacityWriteCommands,
  ...adoptCommands,
  ...operationCommands,
  ...taskWriteCommands,
  ...attentionWriteCommands,
  ...taskControlCommands,
  ...taskWorkspaceCommands,
  ...sourceWriteCommands,
  ...deliveryWriteCommands,
  ...deliveryConfigureCommands,
  ...deliveryPublishCommands,
  ...recoveryWriteCommands,
  ...runtimeWriteCommands,
  ...scheduleWriteCommands,
]);
