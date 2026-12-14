import { play, setEnabled, unlock, type SoundName } from 'cuelume';

const SOUND_PREFERENCE_KEY = 'hushchat:sounds-enabled';

function readSoundPreference(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const preference = window.localStorage.getItem(SOUND_PREFERENCE_KEY);
    return preference === null || preference === 'true';
  } catch {
    return true;
  }
}

let soundsEnabled = readSoundPreference();

if (typeof window !== 'undefined') {
  setEnabled(soundsEnabled);
}

export function isSoundEnabled(): boolean {
  return soundsEnabled;
}

export function unlockInteractionSounds(): void {
  void unlock();
}

export function playInteractionSound(name: SoundName): void {
  if (soundsEnabled) play(name, { emphasis: 'subtle' });
}

export async function setSoundEnabled(enabled: boolean): Promise<void> {
  window.localStorage.setItem(SOUND_PREFERENCE_KEY, String(enabled));
  soundsEnabled = enabled;
  setEnabled(enabled);
  if (enabled) await unlock();
}
