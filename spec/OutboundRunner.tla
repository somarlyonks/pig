--------------------------- MODULE OutboundRunner ---------------------------
(***************************************************************************)
(* Formal model of PiG's outbound coding runner protocol                   *)
(* (src/durable/outbound-runner.ts + src/cloudflare/repo-do.ts +           *)
(*  src/runner/session.ts).                                                *)
(*                                                                         *)
(* Key safety invariants:                                                  *)
(* 1. Every call ID is executed at most once on the runner, because write, *)
(*    commit, and push are non-idempotent.                                 *)
(* 2. Once a call has been handed out (deliveredAt # null), it is never    *)
(*    dispatched again — even after a Durable Object restart.              *)
(* 3. A replacement DO instance drops any inherited call and lets the      *)
(*    retry phase issue a fresh call ID against a fresh checkout.          *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    CallIds,     \* Finite set of call IDs, e.g. {1, 2}
    MaxCrashes   \* Bound on DO restarts

VARIABLES
    \* Durable storage, modelled as one call at a time (the real queue is
    \* RunnerCallQueueDoc, whose per-call rules are these): "none" or
    \* [id |-> c, delivered |-> b]
    doc,
    \* In-memory waiter on the current DO instance: "none" or call ID
    waiter,
    \* Runner state: "idle", "executing", or "reporting"
    runnerState,
    \* Call ID currently held by the runner ("none" when idle)
    runnerCall,
    \* Number of times each call ID was ever executed by the runner
    execCount,
    \* Number of times each call ID was dispatched by the DO
    dispatchCount,
    \* Set of call IDs already started (each call ID is fresh)
    usedIds,
    \* Number of DO restarts so far
    crashes

vars == <<doc, waiter, runnerState, runnerCall, execCount, dispatchCount, usedIds, crashes>>

Init ==
    /\ doc = "none"
    /\ waiter = "none"
    /\ runnerState = "idle"
    /\ runnerCall = "none"
    /\ execCount = [c \in CallIds |-> 0]
    /\ dispatchCount = [c \in CallIds |-> 0]
    /\ usedIds = {}
    /\ crashes = 0

\* DO persists a new pending call (delivered = FALSE) and registers an in-memory waiter.
PersistCall(c) ==
    /\ c \in CallIds \ usedIds
    /\ doc = "none"
    /\ waiter = "none"
    /\ doc' = [id |-> c, delivered |-> FALSE]
    /\ waiter' = c
    /\ usedIds' = usedIds \cup {c}
    /\ UNCHANGED <<runnerState, runnerCall, execCount, dispatchCount, crashes>>

\* DO claims an undelivered call (deliveredAt := now) and hands it to an idle runner.
\* takeNextCallForDispatch refuses any call with delivered = TRUE.
ClaimAndDispatch ==
    /\ doc # "none"
    /\ doc.delivered = FALSE
    /\ runnerState = "idle"
    /\ LET c == doc.id IN
        /\ doc' = [id |-> c, delivered |-> TRUE]
        /\ runnerState' = "executing"
        /\ runnerCall' = c
        /\ dispatchCount' = [dispatchCount EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<waiter, execCount, usedIds, crashes>>

\* Runner executes the operation once and transitions to reporting.
\* Even if reporting fails, the runner NEVER re-executes the operation.
RunnerExecute ==
    /\ runnerState = "executing"
    /\ runnerCall \in CallIds
    /\ execCount' = [execCount EXCEPT ![runnerCall] = @ + 1]
    /\ runnerState' = "reporting"
    /\ UNCHANGED <<doc, waiter, runnerCall, dispatchCount, usedIds, crashes>>

\* Runner posts POST /runner/complete and the DO accepts it.
\* If the waiter still matches, the call settles; otherwise DO returns { ok: true, ignored: true }.
RunnerReportSuccess ==
    /\ runnerState = "reporting"
    /\ runnerCall \in CallIds
    /\ IF waiter = runnerCall
       THEN /\ waiter' = "none"
            /\ doc' = IF doc # "none" /\ doc.id = runnerCall THEN "none" ELSE doc
       ELSE UNCHANGED <<doc, waiter>>
    /\ runnerState' = "idle"
    /\ runnerCall' = "none"
    /\ UNCHANGED <<execCount, dispatchCount, usedIds, crashes>>

\* Runner exhausts its report retry window without reaching the DO; gives up without re-running.
RunnerReportTimeout ==
    /\ runnerState = "reporting"
    /\ runnerState' = "idle"
    /\ runnerCall' = "none"
    /\ UNCHANGED <<doc, waiter, execCount, dispatchCount, usedIds, crashes>>

\* DO attempt times out waiting for the runner, clears its slot, and fails the attempt.
DoWaitTimeout ==
    /\ waiter \in CallIds
    /\ waiter' = "none"
    /\ doc' = IF doc # "none" /\ doc.id = waiter THEN "none" ELSE doc
    /\ UNCHANGED <<runnerState, runnerCall, execCount, dispatchCount, usedIds, crashes>>

\* DO restarts: in-memory waiters vanish, and #dropInheritedRunnerCall clears any inherited doc
\* so a previously-delivered call is NEVER dispatched again.
DoRestart ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ waiter' = "none"
    /\ doc' = "none"
    /\ UNCHANGED <<runnerState, runnerCall, execCount, dispatchCount, usedIds>>

Next ==
    \/ \E c \in CallIds : PersistCall(c)
    \/ ClaimAndDispatch
    \/ RunnerExecute
    \/ RunnerReportSuccess
    \/ RunnerReportTimeout
    \/ DoWaitTimeout
    \/ DoRestart

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ (doc = "none" \/ (doc.id \in CallIds /\ doc.delivered \in BOOLEAN))
    /\ (waiter = "none" \/ waiter \in CallIds)
    /\ runnerState \in {"idle", "executing", "reporting"}
    /\ (runnerCall = "none" \/ runnerCall \in CallIds)
    /\ \A c \in CallIds : execCount[c] \in Nat /\ dispatchCount[c] \in Nat
    /\ usedIds \subseteq CallIds
    /\ crashes \in 0..MaxCrashes

\* Safety 1: Non-idempotent runner operations execute at most once per call ID.
AtMostOnceExecution ==
    \A c \in CallIds : execCount[c] <= 1

\* Safety 2: A call ID is handed to the runner at most once.
DeliveredNeverRedispatched ==
    \A c \in CallIds : dispatchCount[c] <= 1

\* Safety 3: Execution never happens without a prior dispatch.
NoPhantomExecution ==
    \A c \in CallIds : execCount[c] <= dispatchCount[c]

=============================================================================
