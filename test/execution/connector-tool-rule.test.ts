import assert from "node:assert/strict";
import { test } from "node:test";
import { sendsOrDeletes } from "../../src/core/connector-tools.js";

test("the connector tool rule refuses tools whose names send, delete or act for the operator, and keeps readers", () => {
  const refused = [
    "SENDMessage",
    "sendMessage",
    "resend_invoice",
    "sends_email",
    "schedule_message",
    "slack_schedule_message",
    "create_meeting",
    "schedule_meeting",
    "update_message_labels",
    "label_message",
    "label_thread",
    "unlabel_message",
    "notion-spawn-session",
    "send__now",
    "deleted",
    "removeAll",
    "bulkDelete",
    "DeleteFile",
    "move_to_trash",
    "unshare",
    "revoke_access",
    "create_calendar_item",
    "createEvent",
    "CreateEVENT",
    "events_insert",
    "update_event",
    "respond_to_event",
    "request_access",
    "Request_Access",
    "requestAccess",
    "share_file",
    "trash_thread",
    "forward",
    "reply",
  ];
  const allowed = [
    "search_threads",
    "get_thread",
    "list_labels",
    "create_draft",
    "update_draft",
    "list_events",
    "list_calendars",
    "untrash_message",
    "read_file_content",
    "notion-fetch",
    "notion-create-pages",
  ];
  for (const tool of refused)
    assert.equal(sendsOrDeletes(`mcp__claude_ai_X__${tool}`), true, tool);
  for (const tool of allowed)
    assert.equal(sendsOrDeletes(`mcp__claude_ai_X__${tool}`), false, tool);
  // Only the tool's words count, not the connector's.
  assert.equal(sendsOrDeletes("mcp__claude_ai_Send_Mail__read"), false);
});
