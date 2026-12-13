import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import type { VoiceProfile, ArenaRound, ArenaVote, VoiceStylePreset } from "./types";

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const PROFILES_FILE = path.join(DATA_DIR, "voice-profiles.json");
const ARENA_ROUNDS_FILE = path.join(DATA_DIR, "arena-rounds.json");
const ARENA_VOTES_FILE = path.join(DATA_DIR, "arena-votes.jsonl");
const PRESETS_FILE = path.join(ROOT, "styles", "voice-presets.json");
const UPLOADS_DIR = path.join(ROOT, "public", "audio", "uploads");
const GENERATED_DIR = path.join(ROOT, "public", "audio", "generated");
const ARENA_DIR = path.join(ROOT, "public", "audio", "arena");

async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
  await fs.mkdir(GENERATED_DIR, { recursive: true });
  await fs.mkdir(ARENA_DIR, { recursive: true });
}

/**
 * Read a JSON store. Only a missing file means "empty": a file that does not parse throws,
 * so a read-modify-write can never turn a damaged (or half-written) store into [] and save
 * that over it.
 */
async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  let data: string;
  try {
    data = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  return JSON.parse(data) as T;
}

/** Write through a temporary file and rename it, so readers never see a half-written store. */
async function writeJson<T>(filePath: string, data: T): Promise<void> {
  await ensureDirs();
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
  await fs.rename(tmp, filePath);
}

// Every read-modify-write of the stores runs on one promise chain, so two requests finishing
// together (two tabs, a visitor, the metrics backfill) cannot drop each other's change. The
// chain lives on globalThis so route bundles that each load this module still share it.
const shared = globalThis as typeof globalThis & { __studioStoreChain?: Promise<unknown> };

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = (shared.__studioStoreChain ?? Promise.resolve()).then(fn, fn);
  shared.__studioStoreChain = run.catch(() => undefined);
  return run;
}

/** Map a public URL path like /audio/uploads/x.wav to its absolute path on disk. */
export function publicPathToAbs(publicPath: string): string {
  const clean = publicPath.replace(/^\/+/, "");
  const abs = path.resolve(ROOT, "public", clean);
  if (!abs.startsWith(path.join(ROOT, "public"))) {
    throw new Error("path escapes public/");
  }
  return abs;
}

// Voice Profiles
export async function getProfiles(): Promise<VoiceProfile[]> {
  await ensureDirs();
  const raw = await readJson<Partial<VoiceProfile>[]>(PROFILES_FILE, []);
  // Profiles created before the CosyVoice rewrite lack prompt fields; keep them
  // listed so they can be re-prepared, but never crash on them.
  return raw.map((p) => ({
    id: p.id ?? "",
    name: p.name ?? "",
    description: p.description ?? "",
    referenceAudioPath: p.referenceAudioPath ?? "",
    promptAudioPath: p.promptAudioPath ?? "",
    promptText: p.promptText ?? "",
    language: p.language ?? "auto",
    emotion: p.emotion ?? "neutral",
    durationSeconds: p.durationSeconds,
    createdAt: p.createdAt ?? new Date(0).toISOString(),
    updatedAt: p.updatedAt ?? new Date(0).toISOString(),
  }));
}

export async function getProfile(id: string): Promise<VoiceProfile | null> {
  const profiles = await getProfiles();
  return profiles.find((p) => p.id === id) ?? null;
}

/** A profile already holds that (language, emotion): there is one profile per category. */
export class CategoryTaken extends Error {
  constructor(public readonly existing: VoiceProfile) {
    super(`A ${existing.language} ${existing.emotion} profile already exists.`);
  }
}

/**
 * Store a new profile. One profile per category, checked inside the lock so two requests
 * arriving together cannot both create one: the later gets the profile already stored for
 * that category back, and the caller treats it as "existing".
 */
export async function createProfile(profile: VoiceProfile): Promise<VoiceProfile> {
  return locked(async () => {
    const profiles = await getProfiles();
    const same = profiles.find((p) => p.language === profile.language && p.emotion === profile.emotion);
    if (same) return same;
    profiles.push(profile);
    await writeJson(PROFILES_FILE, profiles);
    return profile;
  });
}

/**
 * Apply a change to the stored profile, read inside the lock, and return the result. A
 * profile deleted meanwhile (e.g. while a take was in QC) stays deleted: null is returned.
 * Moving it onto a category another profile holds throws CategoryTaken.
 */
export async function updateProfile(id: string, patch: Partial<Omit<VoiceProfile, "id">>): Promise<VoiceProfile | null> {
  return locked(async () => {
    const profiles = await getProfiles();
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const next = { ...profiles[idx], ...patch, id };
    const clash = profiles.find((p) => p.id !== id && p.language === next.language && p.emotion === next.emotion);
    if (clash) throw new CategoryTaken(clash);
    profiles[idx] = next;
    await writeJson(PROFILES_FILE, profiles);
    return next;
  });
}

export async function deleteProfile(id: string): Promise<boolean> {
  return locked(async () => {
    const profiles = await getProfiles();
    const filtered = profiles.filter((p) => p.id !== id);
    if (filtered.length === profiles.length) return false;
    await writeJson(PROFILES_FILE, filtered);
    return true;
  });
}

// Style presets (read-only from styles/voice-presets.json)
export async function getPresets(): Promise<VoiceStylePreset[]> {
  const data = await readJson<{ presets: VoiceStylePreset[] }>(PRESETS_FILE, { presets: [] });
  return data.presets;
}

// Arena rounds (json array) and votes (append-only jsonl)
export async function getArenaRounds(): Promise<ArenaRound[]> {
  await ensureDirs();
  return readJson<ArenaRound[]>(ARENA_ROUNDS_FILE, []);
}

export async function getArenaRound(id: string): Promise<ArenaRound | null> {
  const rounds = await getArenaRounds();
  return rounds.find((r) => r.id === id) ?? null;
}

/**
 * Change a stored round in place: `change` gets the round as stored now (read inside the lock)
 * and returns the new one, or null to leave it. Long jobs (the metrics backfill) use this so
 * they never write back a copy read minutes earlier.
 */
export async function updateArenaRound(id: string, change: (round: ArenaRound) => ArenaRound | null): Promise<boolean> {
  return locked(async () => {
    const rounds = await getArenaRounds();
    const idx = rounds.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    const next = change(rounds[idx]);
    if (!next) return false;
    rounds[idx] = next;
    await writeJson(ARENA_ROUNDS_FILE, rounds);
    return true;
  });
}

export async function saveArenaRound(round: ArenaRound): Promise<void> {
  await locked(async () => {
    const rounds = await getArenaRounds();
    const idx = rounds.findIndex((r) => r.id === round.id);
    if (idx >= 0) rounds[idx] = round;
    else rounds.push(round);
    await writeJson(ARENA_ROUNDS_FILE, rounds);
  });
}

async function readVotes(): Promise<ArenaVote[]> {
  let text: string;
  try {
    text = await fs.readFile(ARENA_VOTES_FILE, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  // An append cut short (a crash mid-write) leaves one line that does not parse: skip it
  // rather than take the whole arena down with it.
  const votes: ArenaVote[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      votes.push(JSON.parse(line) as ArenaVote);
    } catch {
      console.warn("arena-votes.jsonl: skipping a line that does not parse");
    }
  }
  return votes;
}

/** Whether the votes file ends mid-line (an append cut short), so the next one starts afresh. */
async function votesEndMidLine(): Promise<boolean> {
  try {
    const fh = await fs.open(ARENA_VOTES_FILE, "r");
    try {
      const { size } = await fh.stat();
      if (size === 0) return false;
      const last = Buffer.alloc(1);
      await fh.read(last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/**
 * Votes, one per round: the first vote on a round is the vote. A second one (two tabs, or
 * from before the server refused them) is ignored, so every consumer (Elo, BT, pairs,
 * reliability, the UI) counts the same votes.
 */
export async function getArenaVotes(): Promise<ArenaVote[]> {
  await ensureDirs();
  const seen = new Set<string>();
  return (await readVotes()).filter((v) => !seen.has(v.roundId) && !!seen.add(v.roundId));
}

/** Append a vote unless its round already has one; returns whether it was stored. */
export async function appendArenaVote(vote: ArenaVote): Promise<boolean> {
  await ensureDirs();
  return locked(async () => {
    if ((await readVotes()).some((v) => v.roundId === vote.roundId)) return false;
    const lead = (await votesEndMidLine()) ? "\n" : "";
    await fs.appendFile(ARENA_VOTES_FILE, lead + JSON.stringify(vote) + "\n", "utf-8");
    return true;
  });
}

// File operations
export function getUploadsDir(): string {
  return UPLOADS_DIR;
}

export function getGeneratedDir(): string {
  return GENERATED_DIR;
}

export function getArenaDir(): string {
  return ARENA_DIR;
}

export async function saveUploadedFile(buffer: Buffer, filename: string): Promise<string> {
  await ensureDirs();
  const filePath = path.join(UPLOADS_DIR, filename);
  await fs.writeFile(filePath, buffer);
  return `/audio/uploads/${filename}`;
}

export async function saveGeneratedFile(buffer: Buffer, filename: string): Promise<string> {
  await ensureDirs();
  await fs.writeFile(path.join(GENERATED_DIR, filename), buffer);
  return `/audio/generated/${filename}`;
}

export async function saveArenaFile(buffer: Buffer, filename: string): Promise<string> {
  await ensureDirs();
  await fs.writeFile(path.join(ARENA_DIR, filename), buffer);
  return `/audio/arena/${filename}`;
}
