import * as fs from 'fs';
import * as path from 'path';
import { gameFactory, CardRepository } from '@cards-ts/pocket-tcg';
import { ControllerState, HandlerChain } from '@cards-ts/core';
import { GameParams } from '@cards-ts/pocket-tcg/dist/game-params.js';
import { Controllers } from '@cards-ts/pocket-tcg/dist/controllers/controllers.js';
import { DeckConfiguration, GameOutcome, GameResult, SimulationResult, SimulationStats } from './simulation-types.js';
import { MessageCaptureHandler } from './message-capture-handler.js';
import { SimulationTraceEvent } from './trace-types.js';

export type HandlerStrategy = 'default' | 'ismcts';
export type ISMCTSOptions = {
    iterations?: number;
    maxDepth?: number;
};

export type SimulationRunnerOptions = {
    traceEnabled?: boolean;
    traceDir?: string;
};

type GameFactoryInstance = ReturnType<typeof gameFactory>;
type PlayerHandlers = Parameters<GameFactoryInstance['getGameDriver']>[0];
type ISMCTSConfig = {
    iterations?: number;
    maxDepth?: number;
};
type ISMCTSModule = {
    ISMCTSDecisionStrategy: new (adapterConfig: unknown, config?: ISMCTSConfig) => unknown;
    PocketTCGHandler: new (strategy: unknown) => unknown;
    createPocketTCGAdapterConfig: (cardRepository: CardRepository) => unknown;
};
type CreatureInstance = {
    evolutionStack?: Array<{ templateId?: string }>;
    damageTaken?: number;
};
type FieldState = {
    creatures?: Array<CreatureInstance[] | undefined>;
};
type TurnCounterState = {
    turnNumber?: number;
    maxTurns?: number;
};
type CardInstanceLike = {
    templateId?: string;
};

export class SimulationRunner {
    private cardRepository: CardRepository;

    private messageLog: string[] = [];

    private messageCaptureHandlers: MessageCaptureHandler[] = [];

    private currentTraceEvents: SimulationTraceEvent[] = [];

    private traceEnabled: boolean;

    private traceDir: string;

    constructor(cardRepository?: CardRepository, options: SimulationRunnerOptions = {}) {
        this.cardRepository = cardRepository || new CardRepository();
        this.traceEnabled = options.traceEnabled ?? false;
        this.traceDir = options.traceDir ?? 'logs/traces';
    }

    /**
     * Create a bot handler chain for the given strategy
     */
    private async createHandlerChainAsync(strategy: HandlerStrategy, ismctsOptions?: ISMCTSOptions): Promise<PlayerHandlers> {
        if (strategy === 'ismcts') {
            // Dynamically import ismcts using the main entry point
            const ismctsModule = (await import('@cards-ts/ismcts-ai')) as unknown as ISMCTSModule;

            const adapterConfig = ismctsModule.createPocketTCGAdapterConfig(this.cardRepository);

            // Build ISMCTS config only with provided options (don't override defaults with empty object)
            let ismctsConfig: ISMCTSConfig | undefined;
            if (ismctsOptions?.iterations !== undefined || ismctsOptions?.maxDepth !== undefined) {
                ismctsConfig = {};
                if (ismctsOptions?.iterations !== undefined) {
                    ismctsConfig.iterations = ismctsOptions.iterations;
                }
                if (ismctsOptions?.maxDepth !== undefined) {
                    ismctsConfig.maxDepth = ismctsOptions.maxDepth;
                }
            }

            // Create a single message capture handler shared by both players
            const captureHandler = new MessageCaptureHandler(this.messageLog, event => this.currentTraceEvents.push(event));
            this.messageCaptureHandlers.push(captureHandler);

            const ismctsStrategy = new ismctsModule.ISMCTSDecisionStrategy(adapterConfig, ismctsConfig);
            const botHandler = new ismctsModule.PocketTCGHandler(ismctsStrategy);

             
            return Array.from({ length: 2 }, () => {
                // Add the same capture handler first in the chain for both players
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                return new HandlerChain([ captureHandler as any, botHandler as any ]);
            });
        }

        // For non-ISMCTS, use default strategy
        const factory = gameFactory(this.cardRepository);
        
        // Create a single message capture handler shared by both players
        const captureHandler = new MessageCaptureHandler(this.messageLog, event => this.currentTraceEvents.push(event));
        this.messageCaptureHandlers.push(captureHandler);
        
         
        const botHandler = factory.getDefaultBotHandler();
        return Array.from({ length: 2 }, () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return new HandlerChain([ captureHandler as any, botHandler as any ]);
        });
    }

    /**
     * Run a single game between two decks and return the outcome with points, along with
     * the captured message log and trace events. Does not write anything to disk — callers
     * decide how/where to persist the returned log and trace data.
     */
    public async runSingleGame(deck0: DeckConfiguration, deck1: DeckConfiguration, strategy: HandlerStrategy = 'default', ismctsOptions?: ISMCTSOptions, gameNumber = 1): Promise<{ result: GameResult; log: string; traceEvents: SimulationTraceEvent[] }> {
        const handlers = await this.createHandlerChainAsync(strategy, ismctsOptions);
        const result = this.runSingleGameInternal(deck0, deck1, handlers, gameNumber);
        return {
            result,
            log: this.messageLog.join('\n'),
            traceEvents: this.currentTraceEvents,
        };
    }

    /**
     * Run a single game between two decks and return the outcome with points
     */
    private runSingleGameInternal(deck0: DeckConfiguration, deck1: DeckConfiguration, handlers: PlayerHandlers, gameNumber: number): GameResult {
        // Reset message log and handlers for this game (don't create a new array!)
        this.messageLog.length = 0; // Clear array in-place
        this.currentTraceEvents = [];
        this.messageCaptureHandlers.forEach(h => h.resetForNewGame());
        this.messageCaptureHandlers.forEach(h => h.beginGame(gameNumber));
        
        // Randomly assign decks to player positions
        const deck0Position = Math.random() < 0.5 ? (0 as const) : (1 as const);
        const deck1Position = deck0Position === 0 ? (1 as const) : (0 as const);
        
        // Assign decks to their positions
        const decksByPosition = deck0Position === 0 
            ? [ deck0, deck1 ]
            : [ deck1, deck0 ];
        
        // Handlers are already wrapped with MessageCaptureHandler
        const handlersByPosition = deck0Position === 0 
            ? handlers
            : [ handlers[1], handlers[0] ];
        
        console.log(`[SIMULATION] Game setup: "${deck0.name}" → Player ${deck0Position}, "${deck1.name}" → Player ${deck1Position}`);
        
        const factory = gameFactory(this.cardRepository);
        
        const params: GameParams = {
            ...factory.getGameSetup().getDefaultParams(),
            initialDecks: [ decksByPosition[0].cardIds, decksByPosition[1].cardIds ],
            playerEnergyTypes: [ decksByPosition[0].energyTypes, decksByPosition[1].energyTypes ],
        };
        
        const names = [ decksByPosition[0].name, decksByPosition[1].name ];
        const driver = factory.getGameDriver(handlersByPosition, params, names);
        
        driver.resume();
        
        const maxSteps = 200;
        let stepCount = 0;
        
        while (!driver.getState().completed && stepCount < maxSteps) {
            driver.handleSyncResponses();
            driver.resume();
            stepCount++;
        }
        
        console.log(`[SIMULATION] Game completed after ${stepCount} steps. Game completed: ${driver.getState().completed}`);
        
        const finalState = driver.getState() as ControllerState<Controllers>;
        const result = this.determineWinner(finalState, deck0Position, deck1Position, stepCount);

        return result;
    }

    /**
     * Save a single game's captured message log to a local file
     */
    private saveGameLog(gameNumber: number, result: GameResult, log: string): void {
        const timestamp = new Date().toISOString();
        const gameDir = 'game_logs';

        if (!fs.existsSync(gameDir)) {
            fs.mkdirSync(gameDir, { recursive: true });
        }

        const fileName = `${gameDir}/game_${gameNumber}_${timestamp.replace(/[:.]/g, '-')}.log`;

        const logContent = [
            `=== GAME ${gameNumber} ===`,
            `Timestamp: ${timestamp}`,
            '',
            '=== OUTCOME ===',
            `Winner: ${result.outcome}`,
            `Player 1 Points: ${result.player0Points}`,
            `Player 2 Points: ${result.player1Points}`,
            '',
            '=== MESSAGES ===',
            log,
        ].join('\n');

        fs.writeFileSync(fileName, logContent);
    }

    private saveTraceLog(gameNumber: number, result: GameResult, traceEvents: SimulationTraceEvent[]): void {
        const timestamp = new Date().toISOString();
        const traceDir = path.resolve(process.cwd(), this.traceDir);

        if (!fs.existsSync(traceDir)) {
            fs.mkdirSync(traceDir, { recursive: true });
        }

        const fileName = `${traceDir}/game_${gameNumber}_${timestamp.replace(/[:.]/g, '-')}.trace.jsonl`;
        const header = JSON.stringify({ gameNumber, timestamp, result });
        const body = traceEvents.map(event => JSON.stringify(event)).join('\n');
        fs.writeFileSync(fileName, [ header, body ].filter(Boolean).join('\n'));
    }

    private determineWinner(state: ControllerState<Controllers>, deck0PlayerPosition: 0 | 1, deck1PlayerPosition: 0 | 1, stepCount: number): GameResult {
        const debug = process.env.DEBUG_SIMULATION === 'true';
        
        // Get points
        const points = (state as unknown as { points: Record<string, number> }).points;
        const player0Points = points?.[0] ?? points?.['0'] ?? 0;
        const player1Points = points?.[1] ?? points?.['1'] ?? 0;
        
        // Check turn counter
         
        const turnCounter = (state as unknown as { turnCounter?: TurnCounterState }).turnCounter;
        
        if (debug) {
            console.log('[DEBUG] Full state keys:', Object.keys(state as object));
            console.log('[DEBUG] turnCounter structure:', JSON.stringify(turnCounter));
        }
        console.log(`[SIMULATION] Turn counter: ${turnCounter?.turnNumber}/${turnCounter?.maxTurns}`);
        
        // Check creature field states
        const fieldState = (state as unknown as { field?: FieldState }).field;
        const p0Creatures = fieldState?.creatures?.[0] ?? [];
        const p1Creatures = fieldState?.creatures?.[1] ?? [];
        
        // Log creature HP details
        const formatCreatures = (creatures: CreatureInstance[]) => {
            if (creatures.length === 0) {
                return 'None';
            }
            return creatures
                .map(c => {
                    const evolutionStack = c?.evolutionStack ?? [];
                    if (evolutionStack.length === 0) {
                        return 'Unknown (N/A/N/A HP)';
                    }
                    
                    // Get the top of evolution stack (the current creature)
                    const topCard = evolutionStack[evolutionStack.length - 1];
                    const templateId = topCard?.templateId;
                    
                    if (!templateId) {
                        return 'Unknown (N/A/N/A HP)';
                    }
                    
                    try {
                        const card = this.cardRepository.getCard(templateId);
                        const name = card.data.name ?? 'Unknown';
                        const maxHp = (card.data as { maxHp?: number }).maxHp ?? 0;
                        const damageTaken = c?.damageTaken ?? 0;
                        const currentHp = Math.max(0, maxHp - damageTaken);
                        return `${name} (${currentHp}/${maxHp} HP)`;
                    } catch {
                        if (process.env.DEBUG_CREATURES === 'true') {
                            console.log(`[DEBUG] Card lookup failed for ${templateId}`);
                        }
                        return `${templateId} (N/A/N/A HP)`;
                    }
                })
                .join(', ');
        };
        
        console.log(`[SIMULATION] Final creatures - P1: ${formatCreatures(p0Creatures)}`);
        console.log(`[SIMULATION] Final creatures - P2: ${formatCreatures(p1Creatures)}`);
        console.log(`[SIMULATION] Points - P1: ${player0Points}, P2: ${player1Points}`);
        
        // Log game duration
        console.log(`[SIMULATION] Game duration: ${stepCount} steps`);
        
        // Log discards
        const discard = (state as unknown as { discard?: Array<CardInstanceLike[] | undefined> }).discard;
        const p0Discards = discard?.[0] ?? [];
        const p1Discards = discard?.[1] ?? [];

        const formatDiscards = (discardList: CardInstanceLike[]) => {
            if (discardList.length === 0) {
                return 'None';
            }
            return discardList
                .map(cardInstance => {
                    try {
                        // Card instance has templateId property
                        const templateId = cardInstance?.templateId;
                        if (!templateId) {
                            return 'Unknown';
                        }
                        const card = this.cardRepository.getCard(templateId);
                        return card.data.name ?? templateId;
                    } catch {
                        return cardInstance?.templateId ?? 'Unknown';
                    }
                })
                .join(', ');
        };
        
        console.log(`[SIMULATION] Discards - P1: ${formatDiscards(p0Discards)}`);
        console.log(`[SIMULATION] Discards - P2: ${formatDiscards(p1Discards)}`);
        
        // Log hands
        const hand = (state as unknown as { hand?: Array<CardInstanceLike[] | undefined> }).hand;
        const p0Hand = hand?.[0] ?? [];
        const p1Hand = hand?.[1] ?? [];

        const formatHand = (handList: CardInstanceLike[]) => {
            if (handList.length === 0) {
                return 'None';
            }
            return handList
                .map(cardInstance => {
                    try {
                        const templateId = cardInstance?.templateId;
                        if (!templateId) {
                            return 'Unknown';
                        }
                        const card = this.cardRepository.getCard(templateId);
                        return card.data.name ?? templateId;
                    } catch {
                        return cardInstance?.templateId ?? 'Unknown';
                    }
                })
                .join(', ');
        };
        
        console.log(`[SIMULATION] Hands - P1: ${formatHand(p0Hand)}`);
        console.log(`[SIMULATION] Hands - P2: ${formatHand(p1Hand)}`);

        let outcome: GameOutcome = 'tie';

        // Winner is determined by who still has creatures
        if (p0Creatures.length > 0 && p1Creatures.length === 0) {
            outcome = 'player1';
        } else if (p1Creatures.length > 0 && p0Creatures.length === 0) {
            outcome = 'player2';
        } else if (player0Points >= 3 && player0Points > player1Points) {
            outcome = 'player1';
        } else if (player1Points >= 3 && player1Points > player0Points) {
            outcome = 'player2';
        } else if (turnCounter && turnCounter.turnNumber !== undefined && turnCounter.maxTurns !== undefined && turnCounter.turnNumber >= turnCounter.maxTurns) {
            if (debug) {
                console.log(`[SIMULATION] Game reached max turns: ${turnCounter.turnNumber}/${turnCounter.maxTurns} - TIE`);
            }
            outcome = 'tie';
        }

        if (debug) {
            console.log(`[SIMULATION] Game outcome: ${outcome}, Points - P1: ${player0Points}, P2: ${player1Points}`);
        }

        return {
            outcome,
            player0Points,
            player1Points,
            deck0PlayerPosition,
            deck1PlayerPosition,
        };
    }

    /**
     * Run multiple games between two decks
     */
    async runSimulation(
        deck0: DeckConfiguration,
        deck1: DeckConfiguration,
        numGames: number,
        strategy: HandlerStrategy = 'default',
        ismctsOptions?: ISMCTSOptions,
    ): Promise<SimulationStats> {
        const outcomes = {
            player1Wins: 0,
            player2Wins: 0,
            ties: 0,
        };
        const gameResults: GameResult[] = [];

        for (let i = 0; i < numGames; i++) {
            const gameNumber = i + 1;
            const { result: gameResult, log, traceEvents } = await this.runSingleGame(deck0, deck1, strategy, ismctsOptions, gameNumber);
            gameResults.push(gameResult);

            this.saveGameLog(gameNumber, gameResult, log);
            if (this.traceEnabled) {
                this.saveTraceLog(gameNumber, gameResult, traceEvents);
            }

            if (gameResult.outcome === 'player1') {
                outcomes.player1Wins++;
            } else if (gameResult.outcome === 'player2') {
                outcomes.player2Wins++;
            } else {
                outcomes.ties++;
            }
        }
        
        // All games completed
        console.log('[SIMULATION] All games completed');

        const result: SimulationResult = {
            deck0,
            deck1,
            totalGames: numGames,
            outcomes,
            gameResults,
        };

        return {
            ...result,
            player1WinRate: outcomes.player1Wins / numGames,
            player2WinRate: outcomes.player2Wins / numGames,
            tieRate: outcomes.ties / numGames,
        };
    }
}
