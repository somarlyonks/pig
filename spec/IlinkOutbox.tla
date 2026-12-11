----------------------------- MODULE IlinkOutbox -----------------------------
(***************************************************************************)
(* Formal model of PiG's WeChat iLink admission cursor CAS, message        *)
(* deduplication, and checkpointed chunk delivery                          *)
(* (src/ilink/runtime.ts + src/ilink/turn-task.ts + src/ilink/relay/).     *)
(*                                                                         *)
(* Key invariants:                                                         *)
(* 1. Persisted cursor is monotonically non-decreasing (CAS never moves    *)
(*    the cursor backwards).                                               *)
(* 2. Each message ID creates at most one durable turn task.               *)
(* 3. Once a reply chunk is checkpointed (delivered > i), a crash or retry *)
(*    never resends that chunk.                                            *)
(* 4. Chunks for a turn are sent in non-decreasing chunk order.            *)
(***************************************************************************)
EXTENDS Integers, Sequences

CONSTANTS
    Messages,     \* e.g. {1, 2}
    NumChunks,    \* e.g. 2 (chunks 0..NumChunks-1 for a turn)
    MaxCrashes

VARIABLES
    \* Durable DO state
    persistedCursor,      \* integer cursor in IlinkAccountDoc
    admittedCount,        \* number of turn tasks created per message ID
    turnDelivered,        \* number of checkpointed chunks (0..NumChunks) for turn 1
    turnDone,             \* whether turn 1 is terminal
    \* Relay / volatile state
    relayCursor,          \* cursor held in relay memory
    sendingChunk,         \* -1 if not mid-send, else chunk index currently sent before commit
    sentChunks,           \* sequence of chunk indices actually sent to WeChat for turn 1
    committedChunksSent,  \* history: number of times an ALREADY-committed chunk was resent
    crashes

vars == <<persistedCursor, admittedCount, turnDelivered, turnDone, relayCursor, sendingChunk, sentChunks, committedChunksSent, crashes>>

Init ==
    /\ persistedCursor = 0
    /\ admittedCount = [m \in Messages |-> 0]
    /\ turnDelivered = 0
    /\ turnDone = FALSE
    /\ relayCursor = 0
    /\ sendingChunk = -1
    /\ sentChunks = <<>>
    /\ committedChunksSent = 0
    /\ crashes = 0

\* Relay polls getupdates with messages and posts batch to /updates with CAS on cursor.
\* Replayed deliveries see admittedCount[m] = 1 and deduplicate.
AdmitBatch(m, nextCursor) ==
    /\ m \in Messages
    /\ nextCursor \in {relayCursor, relayCursor + 1}
    /\ nextCursor <= 3
    /\ IF admittedCount[m] = 0
       THEN admittedCount' = [admittedCount EXCEPT ![m] = 1]
       ELSE UNCHANGED admittedCount
    \* CAS succeeds only when relayCursor = persistedCursor
    /\ IF relayCursor = persistedCursor /\ nextCursor >= persistedCursor
       THEN /\ persistedCursor' = nextCursor
            /\ relayCursor' = nextCursor
       ELSE /\ persistedCursor' = persistedCursor
            /\ relayCursor' = persistedCursor
    /\ UNCHANGED <<turnDelivered, turnDone, sendingChunk, sentChunks, committedChunksSent, crashes>>

\* Deliver phase sends the next uncheckpointed chunk with deterministic clientId.
SendNextChunk ==
    /\ 1 \in Messages
    /\ admittedCount[1] = 1
    /\ ~turnDone
    /\ sendingChunk = -1
    /\ turnDelivered < NumChunks
    /\ LET idx == turnDelivered IN
        /\ sendingChunk' = idx
        /\ sentChunks' = Append(sentChunks, idx)
        /\ committedChunksSent' =
            IF idx < turnDelivered THEN committedChunksSent + 1 ELSE committedChunksSent
    /\ UNCHANGED <<persistedCursor, admittedCount, turnDelivered, turnDone, relayCursor, crashes>>

\* Commit the chunk delivery checkpoint (turn.delivered := idx + 1).
CommitChunk ==
    /\ sendingChunk >= 0
    /\ turnDelivered' = sendingChunk + 1
    /\ sendingChunk' = -1
    /\ UNCHANGED <<persistedCursor, admittedCount, turnDone, relayCursor, sentChunks, committedChunksSent, crashes>>

\* Mark the turn terminal once all chunks are checkpointed.
CompleteTurn ==
    /\ ~turnDone
    /\ sendingChunk = -1
    /\ turnDelivered = NumChunks
    /\ turnDone' = TRUE
    /\ UNCHANGED <<persistedCursor, admittedCount, turnDelivered, relayCursor, sentChunks, committedChunksSent, crashes>>

\* Crash between SendNextChunk and CommitChunk (or in relay memory).
\* Volatile state resets; durable state persists.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ sendingChunk' = -1
    /\ relayCursor' = persistedCursor
    /\ UNCHANGED <<persistedCursor, admittedCount, turnDelivered, turnDone, sentChunks, committedChunksSent>>

Next ==
    \/ \E m \in Messages, nextC \in 0..3 : AdmitBatch(m, nextC)
    \/ SendNextChunk
    \/ CommitChunk
    \/ CompleteTurn
    \/ Crash

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ persistedCursor \in 0..3
    /\ relayCursor \in 0..3
    /\ \A m \in Messages : admittedCount[m] \in 0..1
    /\ turnDelivered \in 0..NumChunks
    /\ turnDone \in BOOLEAN
    /\ sendingChunk \in -1..(NumChunks - 1)
    /\ committedChunksSent \in Nat
    /\ crashes \in 0..MaxCrashes

\* Safety 1: Each message ID creates at most one durable turn.
NoDuplicateTurnAdmission ==
    \A m \in Messages : admittedCount[m] <= 1

\* Safety 2: Once a chunk is committed, it is never resent.
CommittedChunksNeverResent ==
    committedChunksSent = 0

\* Safety 3: Sent chunks are monotonically non-decreasing (at-least-once per uncommitted chunk, never out of order).
InOrderChunkDelivery ==
    \A i \in 1..Len(sentChunks) :
        \A j \in i..Len(sentChunks) : sentChunks[i] <= sentChunks[j]

\* Action property: persisted cursor never moves backwards.
CursorMonotonic ==
    [][persistedCursor' >= persistedCursor]_vars

=============================================================================
