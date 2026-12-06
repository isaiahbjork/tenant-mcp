// The two names guard.ts needs from preflight's src/config.ts, copied as they are there.
import { z } from "zod";

/** The sentence a config must contain before preflight will send a request to any host other than localhost. */
export const ATTESTATION =
  "I own these hosts and the test accounts in this file, and I am allowed to test them.";

const safetySchema = z
  .object({
    /** Hosts other than localhost that may be probed. Requires `attestation`. */
    allow_hosts: z.array(z.string()).default([]),
    attestation: z.string().optional(),
    max_requests: z.number().int().positive().max(5000).default(800),
    requests_per_second: z.number().positive().max(20).default(10),
  })
  .strict();

export type SafetyConfig = z.infer<typeof safetySchema>;
