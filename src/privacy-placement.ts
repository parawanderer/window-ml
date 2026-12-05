// privacy-placement.ts — the refusal a PERSON reads when privacy mode keeps a run off a tab, as a type every surface can tell apart.

/**
 * A run, a turn or a message refused because privacy mode covers its tab (PRIVACY_MODE.md, gates 7 and 9). Its message
 * is the person's sentence (`placementRefusal`), never the model's fixed text: a surface that catches it shows it as the
 * reason, with its own code, instead of a reachability failure.
 */
export class PlacementRefused extends Error {
    constructor(message: string) { super(message); this.name = "PlacementRefused"; }
}
