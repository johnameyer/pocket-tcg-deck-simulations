export type TraceMessageRole = 'response' | 'status' | 'other';

/**
 * The known, structurally-enriched actions get their own literal (for autocomplete/documentation
 * purposes); `(string & {})` additionally accepts any other message `type` string, since most
 * effect handlers broadcast a plain `{type, components}` object rather than one of the message
 * classes MessageCaptureHandler specifically recognizes - see its fallback branch. Keeping this a
 * closed union would mean every new effect-handler message type silently collapsed into
 * 'unknown' until someone remembered to add it here.
 */
export type TraceAction =
    | 'play-card'
    | 'evolve'
    | 'attack'
    | 'use-ability'
    | 'attach-energy'
    | 'card-played'
    | 'evolution-result'
    | 'attack-result'
    | 'energy-attached'
    | 'knocked-out'
    | 'turn-summary'
    | 'game-over'
    | 'unknown'
    | (string & {});

export type SimulationTraceEvent = {
    gameNumber: number;
    sequence: number;
    turnNumber: number | null;
    playerPosition: 0 | 1 | null;
    messageType: string;
    messageRole: TraceMessageRole;
    action: TraceAction;
    rendered: string | null;
    cardTemplateId?: string;
    cardName?: string;
    cardType?: string;
    attackIndex?: number;
    attackName?: string;
    evolutionTemplateId?: string;
    targetPlayerId?: number;
    targetFieldIndex?: number;
    fieldPosition?: number;
    energyType?: string;
    damage?: number;
    remainingHp?: number;
    sourceTemplateId?: string;
    sourceCardName?: string;
    sourcePlayerId?: number;
    targetCardName?: string;
};

export type SimulationTraceGame = {
    gameNumber: number;
    playerNames: [string, string];
    events: SimulationTraceEvent[];
};
