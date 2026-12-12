// Rebuilding a profile's derived cloning prompt and saving it: the one way routes do it, so a
// profile deleted meanwhile is never brought back and only the derived fields are written.
import { DEFAULT_SPEAKER, rebuildProfilePrompt, takeBelongs } from "./corpus";
import { getProfiles, updateProfile } from "./storage";
import type { Take, VoiceProfile } from "./types";

/** Rebuild one profile's prompt from its accepted takes; null when the profile is gone. */
export async function refreshProfilePrompt(profile: VoiceProfile, speakerId = DEFAULT_SPEAKER): Promise<VoiceProfile | null> {
  const derived = await rebuildProfilePrompt(profile, speakerId);
  return updateProfile(profile.id, { ...derived, updatedAt: new Date().toISOString() });
}

/**
 * Rebuild every profile that owns the take. A take belongs to a profile by id or by category
 * (emotion, language), so a take recorded without a profile id still feeds, and on deletion
 * still leaves, the prompt of its category's profile.
 */
export async function refreshOwnersOf(take: Take, speakerId = DEFAULT_SPEAKER): Promise<void> {
  for (const p of (await getProfiles()).filter((p) => takeBelongs(take, p))) {
    await refreshProfilePrompt(p, speakerId);
  }
}
