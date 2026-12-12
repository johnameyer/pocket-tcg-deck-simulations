import { SimulationTraceEvent } from './trace-types.js';

/**
 * 'evolution-result' is the only reliable signal that an evolution actually happened - the
 * 'evolve' action (from EvolveResponseMessage) never fires in practice, since
 * MessageCaptureHandler only observes broadcast messages a handler receives, not the response
 * messages a handler sends; the 'evolve' branch here is kept for compatibility in case that
 * changes, but every real evolution is currently only visible via 'evolution-result'.
 *
 * @param resolveNameToTemplateId Fallback for trace data recorded before EvolutionMessage carried
 *   `toTemplateId` directly: resolves the evolved-into creature's display name to a template id.
 *   This is inherently ambiguous when multiple prints share a name (e.g. reprints across sets) -
 *   prefer `event.cardTemplateId` (now populated on every current 'evolution-result' event)
 *   whenever it's present, which this function already does; only omit this param, or expect it
 *   to go unused, once no trace data predating `toTemplateId` needs to be read.
 */
export function collectPlayedCardTemplateIds(
    events: SimulationTraceEvent[],
    resolveNameToTemplateId?: (name: string) => string | undefined,
): Set<string> {
    const played = new Set<string>();

    for (const event of events) {
        if ((event.action === 'card-played' || event.action === 'evolve') && event.cardTemplateId) {
            played.add(event.cardTemplateId);
        }
        if (event.action === 'evolution-result') {
            if (event.cardTemplateId) {
                played.add(event.cardTemplateId);
            } else if (event.cardName && resolveNameToTemplateId) {
                const templateId = resolveNameToTemplateId(event.cardName);
                if (templateId) {
                    played.add(templateId);
                }
            }
        }
    }

    return played;
}

/** Collect names of cards that were played via evolution (evolution-result events) */
export function collectEvolvedCardNames(events: SimulationTraceEvent[]): Set<string> {
    const names = new Set<string>();
    for (const event of events) {
        if (event.action === 'evolution-result' && event.cardName) {
            names.add(event.cardName);
        }
    }
    return names;
}

export function findNeverPlayedCards(
    deckCardIds: string[],
    events: SimulationTraceEvent[],
    getCardName: (templateId: string) => string | undefined,
): string[] {
    const played = collectPlayedCardTemplateIds(events);
    const evolvedNames = collectEvolvedCardNames(events);
    return deckCardIds.filter(cardId => {
        if (played.has(cardId)) {
            return false;
        }
        const name = getCardName(cardId);
        if (name && evolvedNames.has(name)) {
            return false;
        }
        return true;
    });
}
