import {
  GoogleGenerativeAI,
  GoogleGenerativeAIFetchError,
  SchemaType,
  type ResponseSchema,
} from "@google/generative-ai";
import { IssueSeverity, IssueSource, EnvironmentType, IssuePriority } from "@devnexus/prisma-client";
import type { z } from "zod";
import { aiAnalysisSchema } from "@/lib/validations";
import { sanitizeJsonValue } from "@/lib/sanitize";

export type AIAnalysisResult = z.infer<typeof aiAnalysisSchema>;

const responseSchema: ResponseSchema = {
  type: SchemaType.OBJECT,
  required: Object.keys(aiAnalysisSchema.shape),
  properties: {
    title: { type: SchemaType.STRING },
    description: { type: SchemaType.STRING },
    severity: { type: SchemaType.STRING, format: "enum", enum: Object.values(IssueSeverity) },
    priority: { type: SchemaType.STRING, format: "enum", enum: Object.values(IssuePriority) },
    environment: { type: SchemaType.STRING, format: "enum", enum: Object.values(EnvironmentType) },
    rootCause: { type: SchemaType.STRING },
    suggestedFixes: { type: SchemaType.STRING },
  },
};

// Only these messages may be saved on issues. SDK errors can include raw provider data.
export class AIAnalysisError extends Error {}

function providerError(error: unknown): AIAnalysisError {
  if (error instanceof GoogleGenerativeAIFetchError) {
    const { status, errorDetails } = error;
    if (status === 401 || status === 403 || errorDetails?.some(detail => detail.reason === "API_KEY_INVALID")) {
      return new AIAnalysisError("Gemini denied access. Check or replace GEMINI_API_KEY and restart the worker.");
    }
    if (status === 404) {
      return new AIAnalysisError("Gemini model unavailable. Check GEMINI_MODEL and restart the worker.");
    }
    if (status === 429) return new AIAnalysisError("Gemini rate limit or quota exceeded.");
    return new AIAnalysisError(`Gemini request failed (HTTP ${status}).`);
  }
  return new AIAnalysisError("Gemini request failed or timed out.");
}

export async function analyzeIncident(
  rawData: Record<string, unknown>,
  source: IssueSource,
  techStack: string[] = ["React", "Next.js", "TypeScript"]
): Promise<AIAnalysisResult> {
  if (process.env.NODE_ENV === "test" && process.env.DEVNEXUS_E2E_FAKE_AI === "true") {
    return {
      title: "E2E analyzed incident",
      description: "Deterministic analysis from the E2E-only AI fixture.",
      severity: IssueSeverity.HIGH,
      priority: "HIGH",
      environment: EnvironmentType.DEVELOPMENT,
      rootCause: "E2E fixture",
      suggestedFixes: "No production change required.",
    };
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new AIAnalysisError("Set GEMINI_API_KEY and restart the worker.");
  const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({
    model: process.env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite",
    generationConfig: { responseMimeType: "application/json", responseSchema },
  });

  const history = rawData.history as { last24hCount: number; isFirstOccurrence: boolean } | undefined;
  const breadcrumbs = rawData.breadcrumbs as unknown[] | undefined;

  const incident = { ...rawData };
  delete incident.history;
  delete incident.breadcrumbs;

  const historyContext = history
    ? `
    HISTORICAL CONTEXT:
    - This error has occurred ${history.last24hCount} times in the last 24 hours.
    - Is first occurrence: ${history.isFirstOccurrence}
    ` : "";

  const breadcrumbsContext = breadcrumbs && breadcrumbs.length > 0
    ? `
    BREADCRUMBS (User Actions/Logs before error):
    ${JSON.stringify(breadcrumbs, null, 2)}
    ` : "";

  const prompt = `
    You are an expert site reliability engineer and software architect.
    Analyze the following incident data from source: ${source}.
    The project tech stack is: ${techStack.join(", ")}.

    Incident Data:
    ${JSON.stringify(incident, null, 2)}

    ${historyContext}
    ${breadcrumbsContext}

    Your task is to:
    1. Provide a concise, professional title for the issue. If it's recurring, mention it might be a regression or a spike.
    2. Provide a detailed description of what happened, incorporating breadcrumb context if available.
    3. Categorize the severity.
    4. Suggest a priority level. If occurrences are high, escalate priority.
    5. Identify the environment.
    6. Identify the likely root cause using both the stack trace and breadcrumbs.
    7. Suggest potential fixes or investigation steps.

    Respond ONLY with a JSON object that matches the schema.
  `;

  // Single attempt here — the durable worker persists retries and backoff state.
  const { response } = await model.generateContent(prompt, { timeout: 60_000 })
    .catch((error: unknown) => { throw providerError(error); });
  try {
    const analysis = aiAnalysisSchema.parse(JSON.parse(response.text()));
    return sanitizeJsonValue(analysis);
  } catch {
    throw new AIAnalysisError("Gemini returned an invalid or incomplete analysis.");
  }
}
