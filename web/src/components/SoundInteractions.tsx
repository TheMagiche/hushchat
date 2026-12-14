'use client';

import { useEffect } from 'react';
import { isSoundEnabled, playInteractionSound, unlockInteractionSounds } from '@/lib/sounds';

export function SoundInteractions() {
  useEffect(() => {
    const handleClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const control = event.target.closest<HTMLElement>(
        'button, a, [role="button"], [role="menuitem"], [role="tab"], [role="switch"], input[type="button"], input[type="submit"], input[type="reset"], input[type="checkbox"], input[type="radio"], select, summary'
      );
      if (
        !control ||
        control.hasAttribute('disabled') ||
        control.getAttribute('aria-disabled') === 'true' ||
        control.hasAttribute('data-sound-suppress') ||
        !isSoundEnabled()
      ) {
        return;
      }

      unlockInteractionSounds();
      playInteractionSound(control.tagName === 'A' ? 'navigate' : 'tap');
    };

    document.addEventListener('click', handleClick, true);
    return () => document.removeEventListener('click', handleClick, true);
  }, []);

  return null;
}
