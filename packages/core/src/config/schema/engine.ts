import { z } from 'zod';
import type { RuntimeConfigSection } from '../types.js';

export const engineSchema = {
  path: {
    schema: z.string().min(1),
    default: 'aiostreams-engine',
    label: 'Engine program',
    description:
      'The program that streams torrents and usenet releases. Leave it as **aiostreams-engine** to use the one on the PATH, which the Docker image includes.',
    env: 'ENGINE_PATH',
    requiresRestart: false,
    secret: false,
    ui: { hidden: true },
  },
  handOff: {
    schema: z.boolean(),
    default: false,
    label: 'Hand connections to the engine',
    description:
      "Gives a player's connection to the engine program, so its bytes skip Node, which costs less CPU. Bans, limits and byte counts still apply, but such a stream has no stall or client backpressure figures, in the log and on the dashboard, as only the engine sees its connection. Off, every stream passes through Node and has them.",
    env: 'ENGINE_HAND_OFF',
    requiresRestart: false,
    secret: false,
  },
} as const satisfies RuntimeConfigSection;
