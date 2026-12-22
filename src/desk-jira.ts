import { createJiraTools, JiraToolError } from "@future-agi/omega-core";
import type { Ticket } from "./desk-notes.ts";
import type { JiraKeys, ServiceSettings } from "./integrations.ts";

export interface JiraSender {
  findOpen(label: string): Promise<{ key: string; url: string } | null>;
  create(ticket: Ticket): Promise<{ key: string; url: string }>;
}

export interface JiraSenderOptions {
  timeoutMs?: number;
}

type Tool = ReturnType<typeof createJiraTools>[number];

function toolByName(tools: Tool[], name: string): Tool {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`Jira tool ${name} is missing`);
  return tool;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quoteJql(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Turn a Jira failure into one plain sentence that never carries a key. */
export function describeJiraError(error: unknown): string {
  if (error instanceof JiraToolError) {
    const status = error.status === undefined ? "" : `, HTTP ${error.status}`;
    return `Jira ${error.operation} failed (${error.reason}${status}).`;
  }
  return "Jira request failed.";
}

/** Create a small Jira sender over the Omega Jira tools. */
export function createJiraSender(
  settings: ServiceSettings,
  keys: JiraKeys,
  options: JiraSenderOptions = {}
): JiraSender {
  const tools = createJiraTools({
    siteUrl: keys.site,
    email: keys.email,
    token: keys.token,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
  });
  const searchTool = toolByName(tools, "jira_search_issues");
  const createTool = toolByName(tools, "jira_create_issue");

  return {
    async findOpen(label: string): Promise<{ key: string; url: string } | null> {
      const jql = `project = "${quoteJql(keys.project)}" AND labels = "${quoteJql(label)}" AND statusCategory != Done`;
      const result = await searchTool.execute({ jql, maxResults: 5 }, {} as never);
      if (!isRecord(result) || !Array.isArray(result.issues)) return null;
      for (const issue of result.issues) {
        if (!isRecord(issue)) continue;
        if (typeof issue.key === "string" && issue.key !== "") {
          const url = typeof issue.url === "string" ? issue.url : `${keys.site}/browse/${encodeURIComponent(issue.key)}`;
          return { key: issue.key, url };
        }
      }
      return null;
    },
    async create(ticket: Ticket): Promise<{ key: string; url: string }> {
      const result = await createTool.execute(
        {
          projectKey: keys.project,
          summary: ticket.summary,
          issueType: settings.issueType ?? "Task",
          description: ticket.description,
          labels: ["night-shift", ticket.label]
        },
        {} as never
      );
      if (!isRecord(result) || typeof result.key !== "string" || result.key === "") {
        throw new Error("Jira did not return an issue key.");
      }
      const url = typeof result.url === "string" ? result.url : `${keys.site}/browse/${encodeURIComponent(result.key)}`;
      return { key: result.key, url };
    }
  };
}
