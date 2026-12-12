import type { CardRepository } from '@cards-ts/pocket-tcg/dist/repository/card-repository.js';
import type { HandlerData } from '@cards-ts/pocket-tcg/dist/game-handler.js';
import type { GameCard } from '@cards-ts/pocket-tcg/dist/controllers/card-types.js';
import type { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { ControllerState } from '@cards-ts/core';
import { getCurrentTemplateId } from '@cards-ts/pocket-tcg/dist/utils/field-card-utils.js';
import type { Determinization } from '@cards-ts/ismcts-ai/dist/adapter-config.js';

/**
 * DeckDefinition shape - matches game-data deck builds
 */
export interface DeckDefinition {
    cards: Record<string, number>;
}

/**
 * Determinizer that infers opponent deck from known deck builds
 * Uses visible cards and remaining sizes to intelligently reconstruct game state
 */
export class DeckBuildDeterminizer implements Determinization<Controllers> {
    constructor(
        private cardRepository: CardRepository,
        private deckBuilds: Record<string, DeckDefinition>,
    ) {}

    /**
     * Create a full, playable game state from Pocket-TCG HandlerData
     * Infers opponent deck composition from visible cards and known deck builds
     */
    public determinize(handlerData: HandlerData, ourPlayerIndex: number = 0): ControllerState<Controllers> {
        // Determinize both deck and hand for each player
        const ourCards = this.determinizeOurCards(handlerData, ourPlayerIndex);

        const opponentIndex = 1 - ourPlayerIndex;
        const opponentCards = this.determinizeOpponentCards(handlerData, opponentIndex);

        const player0Cards = ourPlayerIndex === 0 ? ourCards : opponentCards;
        const player1Cards = ourPlayerIndex === 1 ? ourCards : opponentCards;

        const inferredState: string = 'ACTIONLOOP_IF_NOT_CHECKPENDINGSELECTIONS';

        const result = {
            ...handlerData,
            state: inferredState,
            deck: [ player0Cards.deck, player1Cards.deck ],
            hand: [ player0Cards.hand, player1Cards.hand ],
            players: undefined,
            data: [] as unknown,
        } as ControllerState<Controllers>;

        return result;
    }

    /**
     * Determinizes our cards (we know our hand, just shuffle remaining deck)
     */
    private determinizeOurCards(
        handlerData: HandlerData,
        playerIndex: number,
    ): { deck: GameCard[]; hand: GameCard[] } {
        const currentHand = handlerData.hand?.hand || [];

        // Use hand cards directly - they're from actual game state, not inferred
        // Don't filter them out even if repository lookup fails
        const hand = currentHand.map((card, index) => ({
            instanceId: card.instanceId || `hand-${playerIndex}-${index}`,
            type: card.type as 'creature' | 'supporter' | 'item' | 'tool',
            templateId: card.templateId,
        } as GameCard));

        // For our deck, only count field + discard as "seen" (not our hand, since we know it)
        const seenCardsExcludingHand = this.getSeenCardsExcludingHand(handlerData, playerIndex);

        const remainingCards = this.calculateRemainingFromSeen(seenCardsExcludingHand);
        const shuffledDeck = this.shuffleArray([ ...remainingCards ]);

        const deck = shuffledDeck
            .map((templateId: string, index: number) => this.createGameCard(templateId, `deck-${playerIndex}-${index}`))
            .filter((card): card is GameCard => card !== null);

        return { hand, deck };
    }

    /**
     * Gets seen cards excluding hand (for calculating remaining deck cards)
     */
    private getSeenCardsExcludingHand(handlerData: HandlerData, playerIndex: number): string[] {
        const seenCards: string[] = [];

        // Add cards from field (creatures in play)
        const fieldCreatures = handlerData.field?.creatures?.[playerIndex] || [];
        fieldCreatures.forEach((card) => {
            if (card) {
                seenCards.push(getCurrentTemplateId(card));
            }
        });

        // Add cards from discard pile
        const discardPile = handlerData.discard?.[playerIndex] || [];
        discardPile.forEach((card) => {
            if (card?.templateId) {
                seenCards.push(card.templateId);
            }
        });

        return seenCards;
    }

    /**
     * Determinizes opponent cards using known deck builds and visible cards
     */
    private determinizeOpponentCards(
        handlerData: HandlerData,
        playerIndex: number,
    ): { deck: GameCard[]; hand: GameCard[] } {
        // Get actual opponent hand size from controller
        const opponentHandSize = (handlerData.hand)?.sizes?.[playerIndex] ?? 5;

        // Get all visible cards for opponent
        const seenCards = this.getSeenCards(handlerData, playerIndex);

        // Try to identify opponent's deck from visible cards
        const identifiedDeck = this.identifyDeck(seenCards);

        // Infer what cards are still in opponent's deck
        const remainingCards = identifiedDeck
            ? this.inferRemainingFromDeckBuild(identifiedDeck, seenCards)
            : this.calculateRemainingFromSeen(seenCards);

        const shuffledCards = this.shuffleArray([ ...remainingCards ]);

        // Split into hand and deck based on known hand size
        const handCards = shuffledCards.slice(0, opponentHandSize);
        const deckCards = shuffledCards.slice(opponentHandSize);

        const hand = handCards
            .map((templateId: string, index: number) => this.createGameCard(templateId, `hand-${playerIndex}-${index}`))
            .filter((card): card is GameCard => card !== null);

        const deck = deckCards
            .map((templateId: string, index: number) => this.createGameCard(templateId, `deck-${playerIndex}-${index}`))
            .filter((card): card is GameCard => card !== null);

        return { hand, deck };
    }

    /**
     * Gets all visible cards for a player (field + discard + hand if ours)
     */
    private getSeenCards(handlerData: HandlerData, playerIndex: number): string[] {
        const seenCards: string[] = [];

        // Add cards from field
        const fieldCreatures = handlerData.field?.creatures?.[playerIndex] || [];
        fieldCreatures.forEach((card) => {
            if (card) {
                seenCards.push(getCurrentTemplateId(card));
            }
        });

        // Add cards from discard pile
        const discardPile = handlerData.discard?.[playerIndex] || [];
        discardPile.forEach((card) => {
            if (card?.templateId) {
                seenCards.push(card.templateId);
            }
        });

        // Only add hand if this is our player
        if (playerIndex === handlerData.players.position) {
            const currentHand = handlerData.hand?.hand || [];
            currentHand.forEach((card) => {
                if (card?.templateId) {
                    seenCards.push(card.templateId);
                }
            });
        }

        return seenCards;
    }

    /**
     * Tries to identify opponent deck from visible cards
     * Returns matching deck definition or null
     */
    private identifyDeck(seenCards: string[]): DeckDefinition | null {
        if (seenCards.length === 0) {
            return null;
        }

        let bestMatch: DeckDefinition | null = null;
        let bestScore = 0;

        for (const deckDef of Object.values(this.deckBuilds)) {
            let matches = 0;
            for (const cardId of seenCards) {
                if (deckDef.cards[cardId]) {
                    matches++;
                }
            }

            if (matches > bestScore) {
                bestScore = matches;
                bestMatch = deckDef;
            }
        }

        // Require at least one match to use deck build
        return bestScore > 0 ? bestMatch : null;
    }

    /**
     * Infers remaining cards based on deck build and seen cards
     * Respects 2-card deck limit
     */
    private inferRemainingFromDeckBuild(deckDef: DeckDefinition, seenCards: string[]): string[] {
        const cardCounts = new Map<string, number>();

        // Count seen cards
        for (const cardId of seenCards) {
            cardCounts.set(cardId, (cardCounts.get(cardId) || 0) + 1);
        }

        const remaining: string[] = [];

        // For each card in the deck build, infer how many are left
        for (const [ cardId, maxCount ] of Object.entries(deckDef.cards)) {
            const seenCount = cardCounts.get(cardId) || 0;
            const remainingCount = Math.max(0, maxCount - seenCount);
            for (let i = 0; i < remainingCount; i++) {
                remaining.push(cardId);
            }
        }

        // If we didn't fill the deck, add unseen cards from build
        if (remaining.length < 60) {
            for (const [ cardId, maxCount ] of Object.entries(deckDef.cards)) {
                if (!seenCards.includes(cardId)) {
                    // Add all copies we haven't seen yet
                    for (let i = 0; i < maxCount; i++) {
                        remaining.push(cardId);
                    }
                }
            }
        }

        return remaining.slice(0, 60);
    }

    /**
     * Calculates remaining cards based on 2-card deck limit (fallback when deck not identified)
     */
    private calculateRemainingFromSeen(seenCards: string[]): string[] {
        const cardCounts = new Map<string, number>();

        for (const cardId of seenCards) {
            cardCounts.set(cardId, (cardCounts.get(cardId) || 0) + 1);
        }

        const remaining: string[] = [];
        for (const [ cardId, seenCount ] of Array.from(cardCounts)) {
            const remainingCount = Math.max(0, 2 - seenCount);
            for (let i = 0; i < remainingCount; i++) {
                remaining.push(cardId);
            }
        }

        return remaining;
    }

    /**
     * Creates a GameCard object from template ID, returns null if card doesn't exist
     */
    private createGameCard(templateId: string, instanceId: string): GameCard | null {
        try {
            const { type } = this.cardRepository.getCard(templateId);

            return {
                instanceId,
                type: type as 'creature' | 'supporter' | 'item' | 'tool',
                templateId,
            } as GameCard;
        } catch (error) {
            // Card doesn't exist in repository, skip it
            const errorMsg = error instanceof Error ? error.message : String(error);
            console.warn(`[DECK_BUILD_DETERMINIZER] Skipping card "${templateId}": ${errorMsg}`);
            return null;
        }
    }

    /**
     * Shuffles array in place and returns it
     */
    private shuffleArray<T>(array: T[]): T[] {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [ array[i], array[j] ] = [ array[j], array[i] ];
        }
        return array;
    }
}
