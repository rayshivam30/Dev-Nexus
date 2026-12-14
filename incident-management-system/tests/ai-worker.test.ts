import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { createPrismaMock } from "./mock-db";

const prisma = createPrismaMock();
const emitEvent = mock(async () => {});
mock.module("@/lib/db", () => ({ prisma }));
mock.module("@/lib/redis", () => ({ redis: null }));
mock.module("@/lib/logger", () => ({ logger: { error: mock(), info: mock(), warn: mock() } }));
mock.module("@/lib/events", () => ({ EVENTS: { INCIDENT_UPDATED: "incident:updated" }, emitEvent }));

import { processOneJob } from "../src/lib/ai-worker";
import { analyzeIncident } from "../src/lib/ai-service";

const env = { GEMINI_API_KEY: "synthetic-worker-key", GEMINI_MODEL: "", DEVNEXUS_E2E_FAKE_AI: "false" };
const original = { ...process.env };
beforeEach(() => { Object.assign(process.env, env); });
afterEach(() => {
  setSystemTime();
  for (const key of Object.keys(env)) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

const analysis = {
  title: "Build timed out", description: "The build took too long.",
  severity: "MEDIUM", priority: "HIGH", environment: "STAGING",
  rootCause: "Slow build step", suggestedFixes: "Profile the build.",
};

let now = Date.now();
async function runJob(source: "SDK" | "GITHUB", logs: Record<string, unknown>, response: Response, attempts = 0) {
  // Advance beyond the worker's request spacing without slowing the suite.
  now += 60_000;
  setSystemTime(now);
  const issue = {
    id: "issue-1", source, projectId: "project-1", project: { orgId: "org-1", techStack: ["Vite"] },
    logs: { ...logs, aiJobStatus: "PENDING", aiAttempts: attempts },
  };
  const job = { id: "job-1", status: "PENDING", attempts, payload: { issueId: issue.id }, updatedAt: new Date() };
  prisma.job.findMany.mockResolvedValue([job]);
  prisma.job.update.mockImplementation(async ({ data }) => Object.assign(job, data));
  prisma.issue.findUnique.mockResolvedValue(issue);
  prisma.issue.update.mockImplementation(async ({ data }) => Object.assign(issue, data));
  emitEvent.mockClear();
  const request = spyOn(globalThis, "fetch").mockResolvedValue(response);
  try {
    await processOneJob();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(String(url)).toEndWith(`/models/${process.env.GEMINI_MODEL || "gemini-3.1-flash-lite"}:generateContent`);
    return { issue, job, body: String(init?.body) };
  } finally {
    request.mockRestore();
  }
}

test.each([
  { source: "SDK", logs: { rawMessage: "SDK timeout", severityOverride: "CRITICAL" }, input: "SDK timeout" },
  { source: "GITHUB", logs: { github_raw: { name: "CI timeout" }, githubRef: "https://github.com/org/repo/actions/runs/1" }, input: "CI timeout" },
] as const)("persists $source analysis and publishes the update", async ({ source, logs, input }) => {
  const response = Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(analysis) }] } }] });
  const { issue, job, body } = await runJob(source, logs, response);
  expect(body).toContain(input);
  expect(body).toContain("Vite");
  expect(JSON.parse(body).generationConfig).toMatchObject({
    responseMimeType: "application/json",
    responseSchema: { required: Object.keys(analysis) },
  });
  expect(issue).toMatchObject({
    ...analysis,
    severity: source === "SDK" ? "CRITICAL" : analysis.severity,
    description: source === "GITHUB" ? `${analysis.description}\n\n[GitHub Ref](${logs.githubRef})` : analysis.description,
    logs: { ...logs, aiJobStatus: "COMPLETE", aiAttempts: 1, aiFullAnalysis: analysis },
  });
  expect(job).toMatchObject({ status: "COMPLETE", lastError: null });
  expect(emitEvent).toHaveBeenCalledWith("incident:updated", expect.objectContaining({ issueId: issue.id }));
});

test("does not contact Gemini without a key", async () => {
  process.env.GEMINI_API_KEY = " ";
  const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  try {
    await expect(analyzeIncident({}, "SDK")).rejects.toThrow("GEMINI_API_KEY");
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});

test.each([
  { status: 404, reason: "GEMINI_MODEL" },
  { status: 429, reason: "quota" },
  { status: 200, reason: "invalid or incomplete" },
])("keeps the job retryable for an unsuccessful Gemini response ($status)", async ({ status, reason }) => {
  process.env.GEMINI_MODEL = "gemini-test-override";
  const response = Response.json(status === 200
    ? { candidates: [{ content: { parts: [{ text: '{"title":"Only a title"}' }] } }] }
    : { error: { message: "Request failed" } }, { status });
  const { issue, job } = await runJob("SDK", { rawMessage: "test" }, response);
  expect(issue.logs).toMatchObject({ aiJobStatus: "PENDING", aiLastError: expect.stringContaining(reason) });
  expect(job).toMatchObject({ status: "PENDING", runAfter: new Date(Date.now() + 60_000) });
  expect(emitEvent).not.toHaveBeenCalled();
});

test("records safe diagnostics when Gemini rejects the key on the final attempt", async () => {
  const response = Response.json({ error: { message: "Your API key was reported as leaked. private-provider-detail" } }, { status: 403 });
  const { issue, job } = await runJob("SDK", { rawMessage: "SDK timeout" }, response, 4);
  expect(issue.logs).toMatchObject({ aiJobStatus: "FAILED", aiAnalysisFailed: true, aiLastError: expect.stringContaining("GEMINI_API_KEY") });
  expect(job).toMatchObject({ status: "FAILED", lastError: expect.stringContaining("GEMINI_API_KEY") });
  expect(JSON.stringify({ issue, job })).not.toContain("private-provider-detail");
  expect(issue.logs).not.toHaveProperty("aiFullAnalysis");
});
