/**
 * Personas: named instruction sets a user can keep in a library and switch between.
 *
 * A persona changes how the agent behaves and has its own conversation: sessions
 * carry the persona they belong to, so each one keeps a separate thread on every
 * platform (see #ensureSession in agent.ts). Memory, tools and skills stay shared,
 * because there is still one agent per user. The active persona's instructions
 * are added to the system prompt where the /personality preset goes, and the two
 * are mutually exclusive.
 *
 * Storage is two agent_config rows: `personas` (JSON array of the library) and
 * `active_persona` (the id in use).
 *
 * The catalogue is the LobeChat agents index (lobehub/lobe-chat-agents, MIT).
 * The web app browses the index itself; the core only fetches the one agent a
 * user installs, then scans it like any other text that enters the prompt.
 */

import type { SqlFn } from "./config/sql.js";
import { PERSONALITIES } from "./config/personalities.js";
import { scanForThreats } from "./memory/security.js";

export interface Persona {
  id: string;
  title: string;
  /** A single emoji, or empty when the catalogue only had an image URL. */
  avatar: string;
  description: string;
  instructions: string;
  source: "catalog" | "custom";
}

export type PersonaResult = { ok: true; persona: Persona } | { ok: false; error: string };

export const MAX_PERSONAS = 30;
/** Instructions are resent on every turn, so they are capped. */
export const MAX_PERSONA_INSTRUCTIONS = 12_000;
/** Turns reloaded into the web transcript when the chat moves to another persona's thread. */
export const THREAD_RESEED_MESSAGES = 30;
/** Turns the web app shows when a thread is opened. */
export const THREAD_DISPLAY_MESSAGES = 40;
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 300;
const MAX_AVATAR = 8;

const CATALOG_BASE = "https://chat-agents.lobehub.com";
const CATALOG_LOCALES: Record<string, string> = { fr: "fr-FR", de: "de-DE", es: "es-ES" };
const PERSONA_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function listPersonas(sql: SqlFn): Persona[] {
  const rows = sql<{ value: string }>`SELECT value FROM agent_config WHERE key = 'personas'`;
  if (!rows[0]?.value) return [];
  try {
    const parsed: unknown = JSON.parse(rows[0].value);
    return Array.isArray(parsed) ? (parsed as Persona[]) : [];
  } catch {
    return [];
  }
}

/** The id of the persona in use, or null for the default agent. One cheap read, safe on every turn. */
export function getActivePersonaId(sql: SqlFn): string | null {
  const rows = sql<{ value: string }>`SELECT value FROM agent_config WHERE key = 'active_persona'`;
  return rows[0]?.value || null;
}

export function getActivePersona(sql: SqlFn): Persona | null {
  const id = getActivePersonaId(sql);
  if (!id) return null;
  return listPersonas(sql).find((persona) => persona.id === id) ?? null;
}

/**
 * The text added to the system prompt after SOUL.md: the active persona if there
 * is one, otherwise the /personality preset, otherwise nothing.
 */
export function getPersonaOverlay(sql: SqlFn): string | null {
  const persona = getActivePersona(sql);
  if (persona) {
    const threat = scanForThreats(persona.instructions);
    if (threat) return `[PERSONA "${persona.title}" BLOCKED: ${threat}]`;
    return `You are currently acting as "${persona.title}". Follow these instructions:\n\n${persona.instructions}`;
  }
  const rows = sql<{ value: string }>`SELECT value FROM agent_config WHERE key = 'personality'`;
  const name = rows[0]?.value;
  return (name && PERSONALITIES[name]) || null;
}

function writeBots(sql: SqlFn, personas: Persona[]): void {
  sql`INSERT OR REPLACE INTO agent_config (key, value, encrypted, updated_at)
    VALUES ('personas', ${JSON.stringify(personas)}, 0, datetime('now'))`;
}

/** Turns a title into an id, e.g. "Code Reviewer" becomes "code-reviewer". */
export function slugifyPersonaId(title: string): string {
  return title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Adds a persona to the library, or replaces the one with the same id. */
export function savePersona(sql: SqlFn, input: Persona): PersonaResult {
  const persona: Persona = {
    id: input.id,
    title: input.title.trim().slice(0, MAX_TITLE),
    avatar: input.avatar.length <= MAX_AVATAR ? input.avatar : "",
    description: input.description.trim().slice(0, MAX_DESCRIPTION),
    instructions: input.instructions.trim(),
    source: input.source,
  };
  if (!PERSONA_ID.test(persona.id)) return { ok: false, error: "The persona id must use lowercase letters, digits and dashes." };
  if (!persona.title) return { ok: false, error: "The persona needs a name." };
  if (!persona.instructions) return { ok: false, error: "The persona needs instructions." };
  if (persona.instructions.length > MAX_PERSONA_INSTRUCTIONS) {
    return { ok: false, error: `Instructions are limited to ${MAX_PERSONA_INSTRUCTIONS} characters (this persona has ${persona.instructions.length}).` };
  }
  const threat = scanForThreats(`${persona.title}\n${persona.description}\n${persona.instructions}`);
  if (threat) return { ok: false, error: `Blocked: ${threat}` };

  const personas = listPersonas(sql);
  const index = personas.findIndex((existing) => existing.id === persona.id);
  if (index === -1 && personas.length >= MAX_PERSONAS) {
    return { ok: false, error: `The library holds ${MAX_PERSONAS} personas at most. Remove one first.` };
  }
  if (index === -1) personas.push(persona);
  else personas[index] = persona;
  writeBots(sql, personas);
  return { ok: true, persona };
}

export function deletePersona(sql: SqlFn, id: string): boolean {
  const personas = listPersonas(sql);
  const remaining = personas.filter((persona) => persona.id !== id);
  if (remaining.length === personas.length) return false;
  writeBots(sql, remaining);
  sql`DELETE FROM agent_config WHERE key = 'active_persona' AND value = ${id}`;
  return true;
}

/** Switches to a persona from the library, or back to the default agent with null. */
export function setActivePersona(sql: SqlFn, id: string | null): boolean {
  if (id === null) {
    sql`DELETE FROM agent_config WHERE key = 'active_persona'`;
    return true;
  }
  if (!listPersonas(sql).some((persona) => persona.id === id)) return false;
  sql`INSERT OR REPLACE INTO agent_config (key, value, encrypted, updated_at)
    VALUES ('active_persona', ${id}, 0, datetime('now'))`;
  sql`DELETE FROM agent_config WHERE key = 'personality'`;
  return true;
}

interface CatalogAgent {
  identifier?: string;
  meta?: { title?: string; avatar?: string; description?: string };
  config?: { systemRole?: string };
}

/**
 * Downloads one agent from the catalogue, in the user's language when the
 * catalogue has it. The result still has to go through savePersona.
 */
export async function fetchCatalogPersona(identifier: string, lang?: string): Promise<PersonaResult> {
  if (!PERSONA_ID.test(identifier)) return { ok: false, error: "Unknown persona." };
  const locale = lang ? CATALOG_LOCALES[lang] : undefined;
  const url = `${CATALOG_BASE}/${identifier}${locale ? `.${locale}` : ""}.json`;

  let agent: CatalogAgent;
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (res.status === 404) return { ok: false, error: "This persona is not in the catalogue." };
    if (!res.ok) return { ok: false, error: `The catalogue answered ${res.status}.` };
    agent = await res.json<CatalogAgent>();
  } catch (err) {
    return { ok: false, error: `The catalogue is unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }

  const instructions = agent.config?.systemRole;
  if (typeof instructions !== "string" || !instructions.trim()) {
    return { ok: false, error: "This persona has no instructions." };
  }
  return {
    ok: true,
    persona: {
      id: identifier,
      title: agent.meta?.title ?? identifier,
      avatar: agent.meta?.avatar ?? "",
      description: agent.meta?.description ?? "",
      instructions,
      source: "catalog",
    },
  };
}
