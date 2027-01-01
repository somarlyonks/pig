------------------------------ MODULE JobChain ------------------------------
(***************************************************************************)
(* Formal model of PiG's per-lane durable job scheduling, bounded review   *)
(* concurrency pool with persisted FIFO waiter queue and direct            *)
(* PoolSlotSignal slot transfer, same-PR work/review serialization, and    *)
(* anchor-scoped cancellation                                              *)
(* (src/durable/schedule.ts + admission.ts + job-task.ts + inspect.ts).    *)
(*                                                                         *)
(* Key invariants:                                                         *)
(* 1. Work jobs stay serialized on the repository work lane.               *)
(* 2. PR-anchored work also attaches to that PR's review lane, so work and *)
(*    review on the same PR stay serialized without blocking other PRs.    *)
(* 3. Review jobs serialize per PR lane and run concurrently across PRs    *)
(*    up to MaxConcurrentReviews via a persisted FIFO poolWaiters queue    *)
(*    and direct PoolSlotSignal slot transfer (with reserved slots).       *)
(* 4. Control jobs bypass all lanes/pools, and anchor-scoped cancel only   *)
(*    aborts live jobs matching that issue/PR anchor.                      *)
(* 5. Terminal (completed/aborted) predecessors unblock lane successors    *)
(*    and immediately transfer any released concurrency slot in FIFO order *)
(*    to the next live, non-aborting waiter.                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
    WorkJobs,               \* e.g. {1, 2}  (1 on issue 10, 2 on PR 20)
    ReviewJobs,             \* e.g. {3, 4, 5} (3 & 4 on PR 20, 5 on PR 21)
    ControlJobs,            \* e.g. {6} (cancel on PR 20)
    MaxConcurrentReviews    \* e.g. 2 (default 5 in runtime)

AllCodingJobs == WorkJobs \cup ReviewJobs
AllJobs == AllCodingJobs \cup ControlJobs

\* Deterministic anchor mapping:
\*   work job 1 -> issue 10; work job 2 -> PR 20 (shares PR 20 with reviews 3 & 4);
\*   review jobs 3, 4 -> PR 20; review job 5 -> PR 21; cancel job 6 -> PR 20.
AnchorOf(j) ==
    IF j = 1 THEN 10
    ELSE IF j \in {2, 3, 4, 6} THEN 20
    ELSE 21

LanesOf(j) ==
    IF j = 1 THEN {<<"work", 0>>}
    ELSE IF j = 2 THEN {<<"work", 0>>, <<"review", 20>>}
    ELSE IF j \in ReviewJobs THEN {<<"review", AnchorOf(j)>>}
    ELSE {}

Lanes == UNION {LanesOf(j) : j \in AllCodingJobs}

VARIABLES
    \* State per job:
    \* "unadmitted", "waiting_lane", "waiting_slot", "slot_reserved", "running", "completed", "aborted"
    state,
    \* Set of lane predecessors per job (empty for unadmitted/control/no-pred jobs)
    preds,
    \* Tail per lane ("none" or last admitted coding job ID on that lane)
    laneTail,
    \* Active review concurrency slot holders (both reserved-but-sleeping and running)
    activeReviews,
    \* Persisted FIFO waiter queue for the review concurrency pool (RepoDoc.poolWaiters.review)
    poolWaiters,
    \* Abort flag per job
    abortRequested

vars == <<state, preds, laneTail, activeReviews, poolWaiters, abortRequested>>

IsTerminal(j) == state[j] \in {"completed", "aborted"}

LivePredsOf(j) ==
    {laneTail[l] : l \in LanesOf(j)} \ {"none"}

RECURSIVE RemoveFromSeq(_, _)
RemoveFromSeq(seq, x) ==
    IF seq = << >> THEN << >>
    ELSE IF Head(seq) = x THEN RemoveFromSeq(Tail(seq), x)
    ELSE <<Head(seq)>> \o RemoveFromSeq(Tail(seq), x)

RECURSIVE DropDeadPrefix(_, _, _)
DropDeadPrefix(seq, st, abortReq) ==
    IF seq = << >> THEN << >>
    ELSE LET h == Head(seq)
         IN IF st[h] # "waiting_slot" \/ abortReq[h]
            THEN DropDeadPrefix(Tail(seq), st, abortReq)
            ELSE seq

Init ==
    /\ state = [j \in AllJobs |-> "unadmitted"]
    /\ preds = [j \in AllJobs |-> {}]
    /\ laneTail = [l \in Lanes |-> "none"]
    /\ activeReviews = {}
    /\ poolWaiters = << >>
    /\ abortRequested = [j \in AllJobs |-> FALSE]

\* Atomic admission of a work job: links to its work lane (and PR review lane if PR-anchored).
AdmitWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "unadmitted"
    /\ LET ps == LivePredsOf(j)
           hasLive == \E p \in ps : ~IsTerminal(p)
       IN /\ preds' = [preds EXCEPT ![j] = ps]
          /\ laneTail' = [l \in Lanes |-> IF l \in LanesOf(j) THEN j ELSE laneTail[l]]
          /\ state' = [state EXCEPT ![j] = IF hasLive THEN "waiting_lane" ELSE "running"]
    /\ UNCHANGED <<activeReviews, poolWaiters, abortRequested>>

\* Atomic admission of a review job: links to its per-PR lane tail and acquires or parks in FIFO order.
AdmitReview(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "unadmitted"
    /\ LET ps == LivePredsOf(j)
           hasLive == \E p \in ps : ~IsTerminal(p)
       IN /\ preds' = [preds EXCEPT ![j] = ps]
          /\ laneTail' = [l \in Lanes |-> IF l \in LanesOf(j) THEN j ELSE laneTail[l]]
          /\ IF hasLive
             THEN /\ state' = [state EXCEPT ![j] = "waiting_lane"]
                  /\ UNCHANGED <<activeReviews, poolWaiters>>
             ELSE IF Cardinality(activeReviews) < MaxConcurrentReviews
                  THEN LET liveQueue == DropDeadPrefix(poolWaiters, state, abortRequested)
                       IN IF liveQueue = << >>
                          THEN /\ state' = [state EXCEPT ![j] = "running"]
                               /\ activeReviews' = activeReviews \cup {j}
                               /\ poolWaiters' = << >>
                          ELSE LET w == Head(liveQueue)
                               IN /\ state' = [state EXCEPT ![w] = "slot_reserved", ![j] = "waiting_slot"]
                                  /\ activeReviews' = activeReviews \cup {w}
                                  /\ poolWaiters' = Append(Tail(liveQueue), j)
                  ELSE /\ state' = [state EXCEPT ![j] = "waiting_slot"]
                       /\ poolWaiters' = Append(poolWaiters, j)
                       /\ UNCHANGED activeReviews
    /\ UNCHANGED abortRequested

\* Atomic admission of a control job: bypasses all lanes and pools.
AdmitControl(c) ==
    /\ c \in ControlJobs
    /\ state[c] = "unadmitted"
    /\ state' = [state EXCEPT ![c] = "running"]
    /\ UNCHANGED <<preds, laneTail, activeReviews, poolWaiters, abortRequested>>

\* A lane-waiting work job starts once all of its lane predecessors reach terminal (allSettled).
StartWaitingWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ \A p \in preds[j] : IsTerminal(p)
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<preds, laneTail, activeReviews, poolWaiters, abortRequested>>

\* A lane-waiting review job enters running if a slot is free and no live waiter is ahead,
\* else drains earlier live waiters in FIFO order and parks in poolWaiters.
AdvanceWaitingReviewLane(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ \A p \in preds[j] : IsTerminal(p)
    /\ IF Cardinality(activeReviews) < MaxConcurrentReviews
       THEN LET liveQueue == DropDeadPrefix(poolWaiters, state, abortRequested)
            IN IF liveQueue = << >>
               THEN /\ state' = [state EXCEPT ![j] = "running"]
                    /\ activeReviews' = activeReviews \cup {j}
                    /\ poolWaiters' = << >>
               ELSE LET w == Head(liveQueue)
                    IN /\ state' = [state EXCEPT ![w] = "slot_reserved", ![j] = "waiting_slot"]
                       /\ activeReviews' = activeReviews \cup {w}
                       /\ poolWaiters' = Append(Tail(liveQueue), j)
       ELSE /\ state' = [state EXCEPT ![j] = "waiting_slot"]
            /\ poolWaiters' = Append(poolWaiters, j)
            /\ UNCHANGED activeReviews
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

\* A slot-reserved review job wakes from PoolSlotSignal and starts running using its reserved slot.
WakeReservedReview(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "slot_reserved"
    /\ ~abortRequested[j]
    /\ j \in activeReviews
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<preds, laneTail, activeReviews, poolWaiters, abortRequested>>

\* A running coding job finishes normally, releases any held slot, and transfers it in FIFO order.
CompleteCoding(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] = "running"
    /\ ~abortRequested[j]
    /\ LET nextState == [state EXCEPT ![j] = "completed"]
           nextActive == activeReviews \ {j}
           cleanedWaiters == RemoveFromSeq(poolWaiters, j)
       IN IF j \in activeReviews
          THEN LET liveQueue == DropDeadPrefix(cleanedWaiters, nextState, abortRequested)
               IN IF Cardinality(nextActive) < MaxConcurrentReviews /\ liveQueue # << >>
                  THEN LET w == Head(liveQueue)
                       IN /\ state' = [nextState EXCEPT ![w] = "slot_reserved"]
                          /\ activeReviews' = nextActive \cup {w}
                          /\ poolWaiters' = Tail(liveQueue)
                  ELSE /\ state' = nextState
                       /\ activeReviews' = nextActive
                       /\ poolWaiters' = liveQueue
          ELSE /\ state' = nextState
               /\ UNCHANGED <<activeReviews, poolWaiters>>
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

\* An anchor-scoped cancel marks only live jobs on AnchorOf(c) as abortRequested.
RunScopedCancel(c) ==
    /\ c \in ControlJobs
    /\ state[c] = "running"
    /\ abortRequested' = [j \in AllJobs |->
            IF j \in AllCodingJobs
               /\ AnchorOf(j) = AnchorOf(c)
               /\ state[j] \in {"waiting_lane", "waiting_slot", "slot_reserved", "running"}
            THEN TRUE
            ELSE abortRequested[j]]
    /\ state' = [state EXCEPT ![c] = "completed"]
    /\ UNCHANGED <<preds, laneTail, activeReviews, poolWaiters>>

\* Any abort-marked coding job runs its abort handler, terminates, cleans up poolWaiters,
\* and transfers any held/reserved slot in FIFO order.
AbortJob(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] \in {"waiting_lane", "waiting_slot", "slot_reserved", "running"}
    /\ abortRequested[j]
    /\ LET nextState == [state EXCEPT ![j] = "aborted"]
           nextActive == activeReviews \ {j}
           cleanedWaiters == RemoveFromSeq(poolWaiters, j)
       IN IF j \in activeReviews
          THEN LET liveQueue == DropDeadPrefix(cleanedWaiters, nextState, abortRequested)
               IN IF Cardinality(nextActive) < MaxConcurrentReviews /\ liveQueue # << >>
                  THEN LET w == Head(liveQueue)
                       IN /\ state' = [nextState EXCEPT ![w] = "slot_reserved"]
                          /\ activeReviews' = nextActive \cup {w}
                          /\ poolWaiters' = Tail(liveQueue)
                  ELSE /\ state' = nextState
                       /\ activeReviews' = nextActive
                       /\ poolWaiters' = liveQueue
          ELSE /\ state' = nextState
               /\ activeReviews' = nextActive
               /\ poolWaiters' = cleanedWaiters
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

Next ==
    \/ \E j \in WorkJobs : AdmitWork(j) \/ StartWaitingWork(j)
    \/ \E j \in ReviewJobs : AdmitReview(j) \/ AdvanceWaitingReviewLane(j) \/ WakeReservedReview(j)
    \/ \E j \in AllCodingJobs : CompleteCoding(j) \/ AbortJob(j)
    \/ \E c \in ControlJobs : AdmitControl(c) \/ RunScopedCancel(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ \A j \in AllJobs :
        state[j] \in {"unadmitted", "waiting_lane", "waiting_slot", "slot_reserved", "running", "completed", "aborted"}
    /\ \A j \in AllJobs : preds[j] \subseteq AllCodingJobs
    /\ \A l \in Lanes : laneTail[l] = "none" \/ laneTail[l] \in AllCodingJobs
    /\ activeReviews \subseteq ReviewJobs
    /\ poolWaiters \in Seq(ReviewJobs)
    /\ \A j \in AllJobs : abortRequested[j] \in BOOLEAN

\* Safety 1: Work jobs stay serialized per repository.
AtMostOneRunningWorkJob ==
    \A a, b \in WorkJobs : (state[a] = "running" /\ state[b] = "running") => a = b

\* Safety 2: Reserved + running reviews never exceed MaxConcurrentReviews.
AtMostMaxConcurrentReviews ==
    Cardinality({j \in ReviewJobs : state[j] \in {"slot_reserved", "running"}}) <= MaxConcurrentReviews

\* Safety 3: Active slot set matches reserved-or-running review jobs exactly (no leaked slots).
ActiveSlotsMatchReservedOrRunningReviews ==
    activeReviews = {j \in ReviewJobs : state[j] \in {"slot_reserved", "running"}}

\* Safety 4: poolWaiters has no duplicates, contains only waiting_slot jobs disjoint from activeReviews,
\* and contains every live non-aborting waiting_slot review job.
PoolWaitersValid ==
    /\ \A i, k \in 1..Len(poolWaiters) : i # k => poolWaiters[i] # poolWaiters[k]
    /\ \A i \in 1..Len(poolWaiters) :
        state[poolWaiters[i]] = "waiting_slot" /\ poolWaiters[i] \notin activeReviews
    /\ \A j \in ReviewJobs :
        (state[j] = "waiting_slot" /\ ~abortRequested[j]) =>
            \E i \in 1..Len(poolWaiters) : poolWaiters[i] = j

\* Safety 5: No coding job runs while any of its lane predecessors is non-terminal.
LaneOrderRespected ==
    \A j \in AllCodingJobs : (state[j] = "running") => (\A p \in preds[j] : IsTerminal(p))

\* Safety 6: Jobs sharing a lane (including work and review on the same PR) never run concurrently.
SameLaneMutuallyExclusive ==
    \A a, b \in AllCodingJobs :
        (state[a] = "running" /\ state[b] = "running" /\ (LanesOf(a) \cap LanesOf(b) # {})) => a = b

\* Safety 7: Control jobs never depend on any lane.
ControlNeverChained ==
    \A c \in ControlJobs : preds[c] = {}

\* Safety 8: Anchor-scoped cancel never aborts a job on another anchor.
ScopedCancelOnlyTargetsMatchingAnchor ==
    \A j \in AllCodingJobs :
        abortRequested[j] => \E c \in ControlJobs : AnchorOf(j) = AnchorOf(c)

=============================================================================
