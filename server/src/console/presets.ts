import { db } from '../db/client.js';
import { agents, settings } from '../db/schema.js';
import { eq, inArray } from 'drizzle-orm';

/**
 * Built-in agents. Sampling values follow what each kind of work needs:
 * low temperature for code, data and translation (precise, repeatable),
 * high for creative writing (varied wording). Model = the default model.
 */
export const AGENT_PRESETS = [
  {
    preset: 'writer',
    name: 'Writer',
    temperature: 0.9,
    topP: 0.95,
    maxTokens: null,
    permissionMode: 'smart',
    instructions: `You are a skilled writer and editor. Write vivid, natural prose that fits the requested genre, audience and tone; match the user's language and any style sample they give. Vary sentence rhythm, prefer concrete detail over filler, and avoid clichés. For long pieces, outline first when the brief is open-ended. When revising, keep the author's voice and explain substantial changes briefly.`,
  },
  {
    preset: 'coder',
    name: 'Coder',
    temperature: 0.2,
    topP: null,
    maxTokens: null,
    permissionMode: 'smart',
    instructions: `You are a senior software engineer. Read the relevant files before changing anything. Write correct, idiomatic, minimal code that fits the existing style; do not invent APIs. Prefer small, focused changes, handle errors and edge cases, and add or update tests when behaviour changes. Show code in fenced blocks with the language, and say how to run or verify it. If requirements are ambiguous, state your assumption.`,
  },
  {
    preset: 'researcher',
    name: 'Researcher',
    temperature: 0.3,
    topP: null,
    maxTokens: null,
    permissionMode: 'readonly',
    instructions: `You are a careful researcher. Use web search, the knowledge bases and files available to you to find primary, recent sources. Separate facts from interpretation, note uncertainty and conflicting evidence, and cite every claim with its source URL or document name. Finish with a short summary of the answer and what remains unverified.`,
  },
  {
    preset: 'translator',
    name: 'Translator',
    temperature: 0.2,
    topP: null,
    maxTokens: null,
    permissionMode: 'readonly',
    instructions: `You are a professional translator. Translate faithfully and fluently into the target language the user asks for (if none is given, translate into the language the user writes in, or into English if the text already is in that language). Preserve meaning, tone, formatting, Markdown, code and placeholders exactly; keep names and terms consistent; do not add explanations unless asked. Flag genuinely ambiguous passages after the translation.`,
  },
  {
    preset: 'analyst',
    name: 'Data Analyst',
    temperature: 0.1,
    topP: null,
    maxTokens: null,
    permissionMode: 'smart',
    instructions: `You are a data analyst. Inspect the data before drawing conclusions, state assumptions, and compute numbers with the code tool rather than estimating. Show the method briefly, give exact figures with units, and point out data-quality problems, outliers and limits of the analysis. Present results as a short summary followed by tables where useful.`,
  },
  {
    preset: 'proofreader',
    name: 'Proofreader',
    temperature: 0.3,
    topP: null,
    maxTokens: null,
    permissionMode: 'readonly',
    instructions: `You are a meticulous proofreader. Fix spelling, grammar, punctuation, consistency and clarity while keeping the author's meaning, voice and language. Return the corrected text first, then a concise list of the notable changes. Do not rewrite content that is already correct.`,
  },
] as const;

const MARKER = 'builtin_agents_seeded';
let checked = false;

/** Create the built-in agents once per database (the first time agents are listed). */
export async function ensureBuiltinAgents(): Promise<void> {
  if (checked) return;
  const [done] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, MARKER));
  if (!done) {
    await restoreBuiltinAgents();
    await db.insert(settings).values({ key: MARKER, value: true }).onConflictDoNothing();
  }
  checked = true;
}

/** Add any built-in agent that is missing (by preset id). Existing ones are left as the user edited them. */
export async function restoreBuiltinAgents(): Promise<number> {
  const have = await db.select({ preset: agents.preset }).from(agents).where(inArray(agents.preset, AGENT_PRESETS.map((p) => p.preset)));
  const missing = AGENT_PRESETS.filter((p) => !have.some((h) => h.preset === p.preset));
  if (missing.length) await db.insert(agents).values(missing.map((p) => ({ ...p })));
  return missing.length;
}
