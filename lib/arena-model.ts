// Which backend model the arena reports on by default: the one loaded now. The history list
// filters by it (health.model), so the leaderboard, repeats and the digital-human export
// must agree with it rather than with whatever made the newest round.
import { backendHealth } from "./tts-client";
import type { ArenaRound } from "./types";

/** The loaded backend model; without a reachable backend, the newest non-duel round's model. */
export async function activeArenaModel(rounds: ArenaRound[]): Promise<string | undefined> {
  const loaded = (await backendHealth())?.model;
  if (typeof loaded === "string" && loaded) return loaded;
  return [...rounds]
    .filter((r) => r.trial !== "duel" && r.model !== "duel")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.model;
}
