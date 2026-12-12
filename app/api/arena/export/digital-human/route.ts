import { getArenaRounds, getArenaVotes, getProfiles } from "@/lib/storage";
import { NextRequest } from "next/server";
import { computeInstructStats } from "@/lib/arena";
import { activeArenaModel } from "@/lib/arena-model";

export const dynamic = "force-dynamic";

/**
 * Hand-off for a downstream digital human. Its backend's POST /voice accepts an
 * optional `instruct` string next to `text`; the winning instructs below are what to
 * put there per voice profile, ranked by the owner's own Arena votes on one model (rounds
 * from different models are never mixed unless asked): ?model=<id> | all. Default: the loaded
 * model once it has votes, otherwise the newest model that has (a checkpoint just switched to
 * has none yet, and the digital human must not lose its instructions meanwhile).
 */
export async function GET(request: NextRequest) {
  const [profiles, allRounds, votes] = await Promise.all([getProfiles(), getArenaRounds(), getArenaVotes()]);
  const voted = new Set(votes.map((v) => v.roundId));
  const hasVotes = (m: string) => allRounds.some((r) => (r.model ?? "unknown") === m && voted.has(r.id));
  const requested = request.nextUrl.searchParams.get("model");
  let model = requested || (await activeArenaModel(allRounds)) || "unknown";
  if (!requested && !hasVotes(model)) {
    const newestVoted = [...allRounds]
      .filter((r) => voted.has(r.id) && r.trial !== "duel" && r.model && r.model !== "duel")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (newestVoted?.model) model = newestVoted.model;
  }
  const rounds = model === "all" ? allRounds : allRounds.filter((r) => (r.model ?? "unknown") === model);

  const result = profiles.map((profile) => {
    const own = rounds.filter((r) => r.profileId === profile.id);
    const ownIds = new Set(own.map((r) => r.id));
    const ownVotes = votes.filter((v) => ownIds.has(v.roundId));
    const topInstructs = computeInstructStats(own, ownVotes)
      .filter((s) => s.rounds >= 1)
      .sort((a, b) => b.elo - a.elo)
      .slice(0, 5)
      .map((s) => ({
        instruct: s.instruct,
        elo: s.elo,
        winRate: s.winRate,
        rounds: s.rounds,
        avgEmotion: s.avgEmotion,
        avgSimilarity: s.avgSimilarity,
      }));
    return {
      profileId: profile.id,
      name: profile.name,
      promptAudioPath: profile.promptAudioPath,
      promptText: profile.promptText,
      language: profile.language,
      topInstructs,
    };
  });

  return Response.json({ generatedAt: new Date().toISOString(), model, profiles: result });
}
