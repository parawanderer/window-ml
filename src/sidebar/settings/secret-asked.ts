// secret-asked.ts — which secret a redaction pill's click asked Settings to show.

import { signal } from "@preact/signals";

/** The registry name a redaction pill was clicked for (RedactedMark), read once by the Secrets section, which scrolls to
 *  that row or says the name is gone, then clears it. A module of its own so the transcript sets it without loading
 *  Settings. */
export const secretAsked = signal<string | null>(null);   // state: ui
